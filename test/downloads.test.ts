import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryAuditLog } from '../src/audit/audit.js';
import type { SettingsInput } from '../src/config/schema.js';
import type { OAuthSettings, Settings } from '../src/config/types.js';
import { ICloudError } from '../src/icloud/errors.js';
import {
  contentDisposition,
  isPreviewRequest,
  MAX_PARALLEL_DOWNLOADS,
} from '../src/server/downloads/route.js';
import {
  createDownloadStore,
  DOWNLOAD_LINK_MS,
  MAX_OPEN_DOWNLOADS,
  MAX_OPEN_DOWNLOADS_PER_PRINCIPAL,
} from '../src/server/downloads/store.js';
import {
  generateToken,
  hashToken,
  type RunningHttpServer,
  startHttpServer,
} from '../src/server/http.js';
import { createOAuthService } from '../src/server/oauth/service.js';
import { createOAuthStore } from '../src/server/oauth/store.js';
import { totpCode } from '../src/server/oauth/totp.js';
import { UPLOAD_FAILURE_LIMIT } from '../src/server/uploads/route.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';
import { mailTools } from '../src/tools/mail.js';
import { tempDir } from './helpers/cli.js';
import { fakeAccountClients, fakeAccounts, fakeSettings } from './helpers/fixtures.js';
import { buildServer } from './helpers/framework.js';
import { FakeMailStore } from './helpers/mail.js';
import { connect, textOf } from './helpers/mcp-harness.js';

/*
 * Download links for attachments (src/server/downloads/) through a real HTTP
 * server on 127.0.0.1 with a fake MailStore: icloud_attachment_link issues a
 * link, a raw GET takes the file once.
 */

const T = { owner: generateToken(), dated: generateToken() };
const START = Date.parse('2026-12-22T12:00:00Z');
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n', 'latin1'), randomBytes(3000)]);
const PUBLIC = 'https://icloud.example.test';

function withAttachment(name: string, content: Buffer = PDF, type = 'application/pdf'): Buffer {
  return Buffer.from(
    [
      'From: alice@example.org',
      'To: lab@icloud.com',
      'Subject: File',
      'Message-ID: <file@example.org>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="MIX"',
      '',
      '--MIX',
      'Content-Type: text/plain',
      '',
      'See file.',
      '--MIX',
      `Content-Type: ${type}`,
      `Content-Disposition: attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Content-Transfer-Encoding: base64',
      '',
      content.toString('base64').replace(/.{76}/g, '$&\r\n'),
      '--MIX--',
      '',
    ].join('\r\n'),
  );
}

interface Started {
  server: RunningHttpServer;
  audit: ReturnType<typeof memoryAuditLog>;
  logs: string[];
  clock: { now: number };
  store: FakeMailStore;
  settings: Settings;
}

let running: Started | undefined;
let temp: ReturnType<typeof tempDir> | undefined;
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
  await running?.server.close();
  running = undefined;
  temp?.cleanup();
  temp = undefined;
});

const settingsWith = (http: SettingsInput['http'] = {}, extra: Partial<SettingsInput> = {}) =>
  fakeSettings(['lab'], {
    http: {
      tokens: {
        owner: { hash: hashToken(T.owner) },
        dated: { hash: hashToken(T.dated), expires: '2026-12-22' },
      },
      uploads: { publicUrl: 'http://localhost' },
      ...http,
    },
    ...extra,
  });

async function start(settings = settingsWith(), oauthStateFile?: string): Promise<Started> {
  const audit = memoryAuditLog();
  const logs: string[] = [];
  const clock = { now: START };
  const store = new FakeMailStore();
  const server = await startHttpServer({
    settings,
    accounts: fakeAccounts(settings, {
      lab: fakeAccountClients('lab', { imap: async () => store }),
    }),
    tools: ALL_TOOLS,
    log: (m) => logs.push(m),
    audit,
    host: '127.0.0.1',
    port: 0,
    now: () => clock.now,
    ...(oauthStateFile !== undefined ? { oauthStateFile } : {}),
  });
  running = { server, audit, logs, clock, store, settings };
  return running;
}

async function client(s: Started, token: string): Promise<Client> {
  const c = new Client({ name: 'download-test', version: '0.0.0' }, { capabilities: {} });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(s.server.url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  clients.push(c);
  return c;
}

/** Calls a tool, the JSON of an untrusted result is the third line of its envelope. */
async function call(c: Client, name: string, args: Record<string, unknown>) {
  const r = (await c.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  const text = r.content[0]!.text;
  const json = text.startsWith('icloud-mcp:') ? text.split('\n')[2]! : '{}';
  return { isError: r.isError === true, text, data: JSON.parse(json) as Record<string, string> };
}

async function link(s: Started, token = T.owner, name = 'offer.pdf', content = PDF) {
  const id = s.store.add('INBOX', withAttachment(name, content));
  const r = await call(await client(s, token), 'icloud_attachment_link', { id, partId: '2' });
  expect(r.isError, r.text).toBe(false);
  return { id, data: r.data, path: new URL(r.data.url!).pathname };
}

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function get(
  s: Started,
  path: string,
  headers: Record<string, string> = {},
  method = 'GET',
): Promise<Raw> {
  return new Promise((resolve, reject) => {
    http
      .request(
        {
          host: '127.0.0.1',
          port: s.server.port,
          method,
          path,
          headers: { Host: 'localhost', 'User-Agent': 'curl/8.5.0', ...headers },
        },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (c: Buffer) => parts.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(parts),
            }),
          );
          res.on('error', reject);
        },
      )
      .on('error', reject)
      .end();
  });
}

const loads = (s: Started) => s.store.calls.filter((c) => c.startsWith('fetchPart')).length;

describe('download links', () => {
  it('hand the file out once, as a download, read from iCloud only then', async () => {
    const s = await start();
    const l = await link(s, T.owner, 'Übersicht "Q4".pdf');
    expect(l.data).toMatchObject({
      filename: 'Übersicht _Q4_.pdf',
      method: 'GET',
      expiresAt: new Date(START + DOWNLOAD_LINK_MS).toISOString(),
    });
    expect(l.data.url).toMatch(/^http:\/\/localhost\/download\/[A-Za-z0-9_-]{43}$/);
    expect(l.data.command).not.toContain('Q4');
    expect(loads(s)).toBe(0);

    const res = await get(s, l.path);
    expect(res.status).toBe(200);
    expect(res.body.equals(PDF)).toBe(true);
    expect(res.headers).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-length': String(PDF.length),
      'content-disposition':
        'attachment; filename="Ubersicht _Q4_.pdf"; ' +
        "filename*=UTF-8''%C3%9Cbersicht%20_Q4_.pdf",
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      'cross-origin-resource-policy': 'same-origin',
    });
    expect(res.headers['content-security-policy']).toContain('sandbox');
    expect(res.headers).not.toHaveProperty('access-control-allow-origin');

    const again = await get(s, l.path);
    expect(again.status).toBe(410);
    expect(again.body.toString()).toContain('used already');
    expect(loads(s)).toBe(1);
    expect(s.store.flagChanges).toEqual([]);

    // The audit log names link, client and account, never the token.
    const events = s.audit.entries.filter((e) => e.event === 'download');
    expect(events.map((e) => [e.result, e.client])).toEqual([
      ['ok', 'owner'],
      ['ok', 'owner'],
      ['refused', undefined],
    ]);
    const all = JSON.stringify(s.audit.entries) + s.logs.join('\n');
    expect(all).not.toContain(l.path.slice('/download/'.length));
  });

  it('keep their one use through HEAD, previews and other methods, which get no content', async () => {
    const s = await start();
    const { path } = await link(s);
    const head = await get(s, path, {}, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers).not.toHaveProperty('content-disposition');
    for (const headers of [
      { 'User-Agent': 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)' },
      { 'User-Agent': 'facebookexternalhit/1.1 Facebot Twitterbot/1.0' },
      { 'Sec-Purpose': 'prefetch;prerender' },
      { 'Sec-Fetch-Dest': 'image' },
      { 'Sec-Fetch-Dest': 'iframe' },
    ]) {
      const res = await get(s, path, headers as unknown as Record<string, string>);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(res.body.includes(PDF)).toBe(false);
    }
    expect((await get(s, path, {}, 'POST')).status).toBe(405);
    expect(loads(s)).toBe(0);
    const browser = {
      'User-Agent': 'Mozilla/5.0 (Macintosh) Safari/605.1.15',
      'Sec-Fetch-Dest': 'document',
    };
    expect((await get(s, path, browser)).status).toBe(200);
  });

  it('expire after ten minutes', async () => {
    const s = await start();
    const { path } = await link(s);
    s.clock.now += DOWNLOAD_LINK_MS;
    const res = await get(s, path);
    expect(res.status).toBe(410);
    expect(res.body.toString()).toContain('has expired');
    expect(loads(s)).toBe(0);
  });

  it('stay open when iCloud fails before anything was sent, and end when the message is gone', async () => {
    const s = await start();
    const first = await link(s);
    const real = s.store.fetchPart.bind(s.store);
    s.store.fetchPart = () =>
      Promise.reject(new ICloudError('secret detail', { service: 'imap', code: 'connection' }));
    const failed = await get(s, first.path);
    expect(failed.status).toBe(502);
    expect(failed.body.toString()).not.toContain('secret detail');
    s.store.fetchPart = real;
    expect((await get(s, first.path)).status).toBe(200);

    const second = await link(s);
    s.store.box('INBOX').messages = [];
    expect((await get(s, second.path)).status).toBe(410);
    expect((await get(s, second.path)).body.toString()).toContain('used already');
  });

  it('serve one of two requests at the same time, and few at once', async () => {
    const s = await start();
    const links = [];
    for (let i = 0; i <= MAX_PARALLEL_DOWNLOADS; i++) links.push(await link(s));
    const real = s.store.fetchPart.bind(s.store);
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let waiting = 0;
    s.store.fetchPart = async (...args) => {
      waiting++;
      await gate;
      return real(...args);
    };
    const running = links.slice(0, MAX_PARALLEL_DOWNLOADS).map((l) => get(s, l.path));
    while (waiting < MAX_PARALLEL_DOWNLOADS) await new Promise((r) => setTimeout(r, 5));
    expect((await get(s, links[0]!.path)).status).toBe(409);
    const last = links.at(-1)!;
    expect((await get(s, last.path)).status).toBe(503);
    release();
    expect((await Promise.all(running)).map((r) => r.status)).toEqual(running.map(() => 200));
    expect((await get(s, last.path)).status).toBe(200);
  });

  it('limit unknown links per address, a valid link still works', async () => {
    const s = await start();
    const { path } = await link(s);
    const unknown = () => get(s, `/download/${randomBytes(32).toString('base64url')}`);
    for (let i = 0; i < UPLOAD_FAILURE_LIMIT; i++) expect((await unknown()).status).toBe(404);
    expect((await unknown()).status).toBe(429);
    expect((await get(s, '/download/x')).status).toBe(429);
    expect((await get(s, path)).status).toBe(200);
  });
});

describe('access of the principal', () => {
  it('is checked again: an expired token ends its links', async () => {
    const s = await start();
    s.clock.now = Date.parse('2026-12-22T23:55:00Z');
    const late = await link(s, T.dated);
    s.clock.now = Date.parse('2026-12-23T00:00:01Z');
    const res = await get(s, late.path);
    expect(res.status).toBe(410);
    expect(res.body.toString()).toContain('no longer valid');
    expect(loads(s)).toBe(0);
  });

  it('is checked again: a mailbox that is no longer readable gives nothing', async () => {
    const s = await start();
    const { path } = await link(s);
    s.settings.accounts.lab!.mailboxes = { read: ['Archive'], write: [] };
    expect((await get(s, path)).status).toBe(410);
    expect(loads(s)).toBe(0);
  });

  it('is checked again: a revoked OAuth grant ends its links, also while the file is read', async () => {
    temp = tempDir();
    const file = temp.file('oauth-state.json');
    const oauth = { enabled: true, publicUrl: PUBLIC, registration: 'open' as const };
    const settings = settingsWith({ oauth, uploads: {} });
    const clock = { now: START };
    const service = createOAuthService({
      settings: { ...(settings.http.oauth as OAuthSettings), publicUrl: PUBLIC },
      httpPath: '/mcp',
      store: createOAuthStore(file),
      now: () => clock.now,
    });
    const password = 'correct horse battery staple';
    const { code: setupCode } = service.createSetupCode();
    const secret = (await service.startSetup(setupCode, password))!;
    expect(service.finishSetup(setupCode, totpCode(secret, clock.now)).status).toBe('ok');
    clock.now += 30_000;
    const registered = service.register({
      client_name: 'Claude',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
    });
    const verifier = randomBytes(32).toString('base64url');
    const request = service.checkRequest(
      {
        response_type: 'code',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      },
      service.checkClientAndRedirect({ client_id: registered.id }),
    );
    const code = await service.loginAndIssueCode(request, password, totpCode(secret, clock.now));
    const access = service.exchangeCode({
      code: code!,
      client_id: registered.id,
      code_verifier: verifier,
    }).access_token;
    const s = await start(settings, file);
    s.clock.now = clock.now;

    const first = await link(s, access);
    expect(first.data.url).toContain(`${PUBLIC}/download/`);
    const host = { Host: 'icloud.example.test' };
    expect((await get(s, first.path, host)).status).toBe(200);

    const second = await link(s, access);
    const third = await link(s, access);
    const real = s.store.fetchPart.bind(s.store);
    s.store.fetchPart = async (...args) => {
      const part = await real(...args);
      expect(service.revokeGrant(service.listGrants()[0]!.id)).toBe(true);
      return part;
    };
    const during = await get(s, second.path, host);
    expect(during.status).toBe(410);
    expect(during.body.includes(PDF)).toBe(false);
    const before = loads(s);
    expect((await get(s, third.path, host)).status).toBe(410);
    expect(loads(s)).toBe(before);
  });
});

describe('icloud_attachment_link', () => {
  it('refuses hidden mailboxes, the text of the message and files above the limit', async () => {
    const s = await start(settingsWith({}, { attachments: { maxDownloadBytes: 2000 } }));
    const c = await client(s, T.owner);
    s.settings.accounts.lab!.mailboxes = { read: ['INBOX'], write: [] };
    const hidden = s.store.add('Private', withAttachment('a.pdf'));
    const r = await call(c, 'icloud_attachment_link', { id: hidden, partId: '2' });
    expect(r.text).toMatch(/not found, or not readable/);
    const id = s.store.add('INBOX', withAttachment('a.pdf', Buffer.alloc(9000)));
    const large = await call(c, 'icloud_attachment_link', { id, partId: '2' });
    expect(large.text).toContain('maxDownloadBytes');
    const text = await call(c, 'icloud_attachment_link', { id, partId: '1' });
    expect(text.text).toContain('no attachment with this partId');
    // Small by its structure, too large when it is read.
    const lying = s.store.add('INBOX', withAttachment('b.pdf'));
    s.store.structures.set(`INBOX:${lying.split(':').at(-1)}:2`, {
      type: 'application/pdf', size: 10, encoding: 'base64', filename: 'b.pdf', multipart: false,
    }); // prettier-ignore
    const issued = await call(c, 'icloud_attachment_link', { id: lying, partId: '2' });
    const res = await get(s, new URL(issued.data.url!).pathname);
    expect(res.status).toBe(413);
  });

  it('names a file that can run code like a saved one', async () => {
    const s = await start();
    expect((await link(s, T.owner, 'invoice.pdf.exe')).data).toMatchObject({
      filename: 'invoice.pdf.exe.blocked',
      blocked: true,
    });
  });

  it('marks the session, and icloud_attachment_get points to it only where it works', async () => {
    const s = await start();
    const id = s.store.add('INBOX', withAttachment('a.pdf'));
    const c = await client(s, T.owner);
    const over = await call(c, 'icloud_attachment_get', { id, partId: '2' });
    expect(over.data.note).toContain('icloud_attachment_link');
    const linked = await call(c, 'icloud_attachment_link', { id, partId: '2' });
    expect(linked.text).toContain('<untrusted-data');

    const settings = fakeSettings(['lab']);
    const { server } = buildServer(mailTools, settings, {
      accounts: fakeAccounts(settings, {
        lab: fakeAccountClients('lab', { imap: async () => s.store }),
      }),
    });
    const h = await connect(server);
    const plain = textOf(await h.callTool('icloud_attachment_get', { id, partId: '2' }));
    expect(plain).not.toContain('icloud_attachment_link');
    const refused = await h.callTool('icloud_attachment_link', { id, partId: '2' });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/public URL/);
  });

  it('does not exist without a public URL', async () => {
    const s = await start(settingsWith({ uploads: {} }));
    const id = s.store.add('INBOX', withAttachment('a.pdf'));
    const r = await call(await client(s, T.owner), 'icloud_attachment_link', { id, partId: '2' });
    expect(r.isError).toBe(true);
    const path = `/download/${randomBytes(32).toString('base64url')}`;
    const res = await get(s, path, { Host: `127.0.0.1:${s.server.port}` });
    expect(res.status).toBe(404);
    expect(res.body.toString()).toContain('Not found');
    expect(() => settingsWith({ path: '/download/mcp' })).toThrow(/download/);
  });
});

describe('store and headers', () => {
  const target = {
    account: 'lab',
    ref: { mailbox: 'INBOX', uidValidity: '1', uid: 1 },
    partId: '2',
    filename: 'a.pdf',
  };
  const principal = (n: number) => ({ name: `t${n}`, profile: 'default', owner: `token:${n}` });

  it('limits open links per principal and in total, used ones do not count', () => {
    let now = START;
    const store = createDownloadStore({ now: () => now });
    const access = store.accessFor(principal(0), PUBLIC);
    const first = access.issue(target);
    for (let i = 1; i < MAX_OPEN_DOWNLOADS_PER_PRINCIPAL; i++) access.issue(target);
    expect(() => access.issue(target)).toThrow(/too many links/);
    const token = first.url.split('/').at(-1)!;
    expect(store.claim(token).kind).toBe('valid');
    expect(store.claim(token).kind).toBe('busy');
    store.settle(token, 'used');
    expect(store.lookup(token).kind).toBe('used');
    access.issue(target);
    for (let n = 1; n < MAX_OPEN_DOWNLOADS / MAX_OPEN_DOWNLOADS_PER_PRINCIPAL; n++) {
      const other = store.accessFor(principal(n), PUBLIC);
      for (let i = 0; i < MAX_OPEN_DOWNLOADS_PER_PRINCIPAL; i++) other.issue(target);
    }
    expect(() => store.accessFor(principal(99), PUBLIC).issue(target)).toThrow(/too many links/);
    now += DOWNLOAD_LINK_MS;
    store.accessFor(principal(99), PUBLIC).issue(target);
  });

  it('masks file names that would break the header', () => {
    expect(contentDisposition('a"; filename="x\\%41.exe')).toBe(
      'attachment; filename="a_; filename=_x__41.exe"; ' +
        "filename*=UTF-8''a%22%3B%20filename%3D%22x%5C%2541.exe",
    );
    for (const name of ['a\r\nSet-Cookie: x=1', '\ud83d', "it's (1)*.pdf", '请求.pdf', '🎉.png']) {
      const value = contentDisposition(name);
      expect(value, JSON.stringify(name)).toMatch(
        /^attachment; filename="[^"\\%\r\n]*"; filename\*=UTF-8''[A-Za-z0-9._~%-]+$/,
      );
      expect(value).toMatch(/^[\x20-\x7e]+$/);
    }
  });

  it('tells previews from downloads', () => {
    expect(isPreviewRequest({ 'user-agent': 'curl/8.5.0' })).toBe(false);
    expect(isPreviewRequest({ 'user-agent': 'python-requests/2.32' })).toBe(false);
    expect(isPreviewRequest({ 'sec-fetch-dest': 'empty' })).toBe(false);
    expect(isPreviewRequest({})).toBe(false);
    expect(isPreviewRequest({ purpose: 'prefetch' } as never)).toBe(true);
    expect(isPreviewRequest({ 'user-agent': 'WhatsApp/2.23.20.0' })).toBe(true);
    expect(isPreviewRequest({ 'sec-fetch-dest': 'object' })).toBe(true);
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any -- MCP payloads are asserted as loose JSON */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { simpleParser } from 'mailparser';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryAuditLog } from '../src/audit/audit.js';
import type { SettingsInput } from '../src/config/schema.js';
import type { Settings } from '../src/config/types.js';
import type { CardDavClient } from '../src/icloud/types.js';
import { protectedFilesOf } from '../src/policy/attachments.js';
import { createFileOwnDraftStore, OWN_DRAFTS_FILE } from '../src/safety/own-drafts.js';
import {
  generateToken,
  hashToken,
  type RunningHttpServer,
  startHttpServer,
} from '../src/server/http.js';
import { selectTools } from '../src/server/server.js';
import { UPLOAD_FAILURE_LIMIT } from '../src/server/uploads/route.js';
import {
  createUploadStore,
  ORPHAN_AGE_MS,
  UPLOAD_ID_PATTERN,
  UPLOADS_DIR,
  UPLOADS_FILE,
} from '../src/server/uploads/store.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';
import { mailTools } from '../src/tools/mail.js';
import { tempDir } from './helpers/cli.js';
import { fakeAccountClients, fakeAccounts, fakeSettings } from './helpers/fixtures.js';
import { buildServer } from './helpers/framework.js';
import { FakeMailSender, FakeMailStore } from './helpers/mail.js';
import { connect, textOf } from './helpers/mcp-harness.js';

/*
 * Upload links for draft attachments (src/server/uploads/) through a real
 * HTTP server on 127.0.0.1: icloud_draft_upload issues a link, a raw PUT
 * stores the file, icloud_draft_create and icloud_draft_update attach it by
 * its id against the fake MailStore.
 */

const T = { owner: generateToken(), other: generateToken() };
const START = Date.parse('2026-11-10T12:00:00Z');
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n', 'latin1'), randomBytes(3000)]);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

interface Started {
  server: RunningHttpServer;
  audit: ReturnType<typeof memoryAuditLog>;
  logs: string[];
  clock: { now: number };
  store: FakeMailStore;
  stateDir: string;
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

function settingsWith(
  uploads: Partial<NonNullable<NonNullable<SettingsInput['http']>['uploads']>> = {},
  extra: Partial<SettingsInput> = {},
): Settings {
  return fakeSettings(['lab'], {
    http: {
      tokens: {
        owner: { hash: hashToken(T.owner) },
        other: { hash: hashToken(T.other) },
      },
      uploads: { publicUrl: 'http://localhost', ...uploads },
    },
    ...extra,
  });
}

async function start(
  settings: Settings = settingsWith(),
  options: { uploadStateDir?: string | null } = {},
): Promise<Started> {
  temp ??= tempDir();
  const stateDir = path.join(temp.dir, 'state');
  const audit = memoryAuditLog();
  const logs: string[] = [];
  const clock = { now: START };
  const store = new FakeMailStore();
  const sender = new FakeMailSender();
  const carddav = { knownAddresses: async () => new Set<string>() } as unknown as CardDavClient;
  const accounts = fakeAccounts(settings, {
    lab: fakeAccountClients('lab', {
      imap: async () => store,
      smtp: async () => sender,
      carddav: async () => carddav,
    }),
  });
  const own = createFileOwnDraftStore({ path: path.join(stateDir, OWN_DRAFTS_FILE) });
  accounts.ownDrafts = () => own;
  const server = await startHttpServer({
    settings,
    accounts,
    tools: ALL_TOOLS,
    log: (m) => logs.push(m),
    audit,
    host: '127.0.0.1',
    port: 0,
    now: () => clock.now,
    ...(options.uploadStateDir === null
      ? {}
      : { uploadStateDir: options.uploadStateDir ?? stateDir }),
  });
  running = { server, audit, logs, clock, store, stateDir };
  return running;
}

async function client(server: RunningHttpServer, token: string): Promise<Client> {
  const c = new Client({ name: 'upload-test', version: '0.0.0' }, { capabilities: {} });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  clients.push(c);
  return c;
}

async function call(c: Client, name: string, args: Record<string, unknown>) {
  const r = (await c.callTool({ name, arguments: args })) as any;
  const text = r.content?.[0]?.text as string;
  return { isError: r.isError === true, text, json: r.isError ? undefined : JSON.parse(text) };
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A raw request to the server. `chunks` are written one by one without Content-Length. */
function raw(
  server: RunningHttpServer,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: Buffer;
    chunks?: Buffer[];
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.port,
        method: options.method ?? 'PUT',
        path: options.path,
        headers: { Host: 'localhost', ...(options.headers ?? {}) },
      },
      (res) => {
        answered = true;
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(parts).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    // A refused body ends the connection while the client may still be writing.
    req.on('error', (err) => {
      if (!answered) reject(err);
    });
    if (options.body !== undefined) req.write(options.body);
    for (const chunk of options.chunks ?? []) req.write(chunk);
    req.end();
  });
}

/** PUT `body` to the link, with Content-Length. */
function put(server: RunningHttpServer, url: string, body: Buffer, headers = {}) {
  return raw(server, {
    path: new URL(url).pathname,
    body,
    headers: { 'Content-Length': String(body.length), ...headers },
  });
}

async function link(c: Client, args: Record<string, unknown> = { filename: 'cv.pdf' }) {
  const r = await call(c, 'icloud_draft_upload', args);
  expect(r.isError, r.text).toBe(false);
  return r.json as {
    uploadId: string;
    url: string;
    method: string;
    expiresAt: string;
    maxBytes: number;
    command: string;
  };
}

function stagedFiles(started: Started): string[] {
  const dir = path.join(started.stateDir, UPLOADS_DIR);
  return existsSync(dir) ? readdirSync(dir) : [];
}

function uploadEvents(started: Started) {
  return started.audit.entries.filter((e) => e.event === 'upload');
}

function expectNoSecrets(started: Started, links: string[]): void {
  const all = JSON.stringify(started.audit.entries) + started.logs.join('\n');
  for (const l of links) expect(all).not.toContain(new URL(l).pathname.slice('/upload/'.length));
  for (const t of Object.values(T)) expect(all).not.toContain(t);
  expect(all).not.toContain(PDF.subarray(9, 40).toString('base64'));
}

const DRAFT = { to: ['hr@example.com'], subject: 'Application', body: 'Please find attached.' };

describe('upload links, the whole flow', () => {
  it('issues a link, takes the PUT once and attaches the upload to two drafts', async () => {
    const started = await start();
    const c = await client(started.server, T.owner);
    const l = await link(c, { filename: 'cv.pdf', sha256: sha(PDF), bytes: PDF.length });
    expect(l.uploadId).toMatch(UPLOAD_ID_PATTERN);
    expect(l.method).toBe('PUT');
    expect(l.url).toMatch(/^http:\/\/localhost\/upload\/[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(l.expiresAt) - START).toBe(15 * 60_000);
    expect(l.maxBytes).toBe(PDF.length);
    expect(l.command).toBe(`curl --fail-with-body -sS -T 'cv.pdf' '${l.url}'`);

    const res = await put(started.server, l.url, PDF);
    expect(res.status, res.body).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(res.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
    const answer = JSON.parse(res.body);
    expect(answer).toMatchObject({ uploadId: l.uploadId, bytes: PDF.length, sha256: sha(PDF) });

    // The file lies in the staging directory with private modes.
    const dir = path.join(started.stateDir, UPLOADS_DIR);
    expect(stagedFiles(started)).toEqual([l.uploadId]);
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(dir, l.uploadId)).mode & 0o777).toBe(0o600);
      expect(statSync(path.join(started.stateDir, UPLOADS_FILE)).mode & 0o777).toBe(0o600);
    }
    // The state keeps the hash of the link, never the link.
    const state = readFileSync(path.join(started.stateDir, UPLOADS_FILE), 'utf8');
    expect(state).not.toContain(new URL(l.url).pathname.slice(8));
    expect(state).toContain(sha(Buffer.from(new URL(l.url).pathname.slice(8))));

    // A second PUT on the same link is refused and changes nothing.
    const again = await put(started.server, l.url, Buffer.from('%PDF-other'));
    expect(again.status).toBe(410);
    expect(JSON.parse(again.body).error).toMatch(/used already/);
    expect(stagedFiles(started)).toEqual([l.uploadId]);

    // Two drafts with the same upload, the second one with another name.
    const first = await call(c, 'icloud_draft_create', { ...DRAFT, uploads: [l.uploadId] });
    expect(first.isError, first.text).toBe(false);
    const second = await call(c, 'icloud_draft_create', {
      ...DRAFT,
      uploads: [{ uploadId: l.uploadId, filename: 'Lebenslauf.pdf' }],
    });
    expect(second.isError, second.text).toBe(false);
    const drafts = started.store.box('Drafts').messages;
    expect(drafts).toHaveLength(2);
    const parsed = await Promise.all(drafts.map((m) => simpleParser(m.source)));
    expect(parsed.map((p) => p.attachments[0]!.filename)).toEqual(['cv.pdf', 'Lebenslauf.pdf']);
    for (const p of parsed) {
      expect(p.attachments[0]!.contentType).toBe('application/pdf');
      expect(Buffer.compare(p.attachments[0]!.content, PDF)).toBe(0);
    }

    // icloud_draft_update takes it as well.
    const updated = await call(c, 'icloud_draft_update', {
      id: first.json.id,
      uploads: [{ uploadId: l.uploadId, filename: 'cv-2.pdf' }],
    });
    expect(updated.isError, updated.text).toBe(false);
    expect(updated.json.attachments).toBe(2);

    // Audit: the link request and both drafts name the upload id, the PUT has id and size.
    const calls = started.audit.entries.filter((e) => e.event === 'tool_call');
    expect(calls.find((e) => e.tool === 'icloud_draft_upload')?.target?.uploadIds).toEqual([
      l.uploadId,
    ]);
    expect(
      calls.filter((e) => e.tool === 'icloud_draft_create').map((e) => e.target?.uploadIds),
    ).toEqual([[l.uploadId], [l.uploadId]]);
    expect(uploadEvents(started).map((e) => [e.result, e.detail])).toEqual([
      ['ok', `upload ${l.uploadId} bytes ${PDF.length} remote 127.0.0.1`],
      ['refused', 'remote 127.0.0.1 reason used'],
    ]);
    expectNoSecrets(started, [l.url]);
  });

  it('takes files above the 1 MiB body limit of the MCP path, which stays in place', async () => {
    const started = await start(settingsWith({ maxFileBytes: 4 * 1024 * 1024 }));
    const c = await client(started.server, T.owner);
    const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), randomBytes(2 * 1024 * 1024)]);
    const l = await link(c);
    const res = await put(started.server, l.url, big);
    expect(res.status, res.body).toBe(201);
    expect(JSON.parse(res.body).bytes).toBe(big.length);
    const mcp = await raw(started.server, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Authorization: `Bearer ${T.owner}`,
        'Content-Type': 'application/json',
        'Content-Length': String(big.length),
      },
      body: big,
    });
    expect(mcp.status).toBe(413);
  });

  it('refuses a link that expired, and an upload after its time', async () => {
    const started = await start(settingsWith({ linkMinutes: 5, keepHours: 2 }));
    const c = await client(started.server, T.owner);
    const late = await link(c);
    started.clock.now += 5 * 60_000;
    const res = await put(started.server, late.url, PDF);
    expect(res.status).toBe(410);
    expect(JSON.parse(res.body).error).toMatch(/expired/);
    expect(stagedFiles(started)).toEqual([]);

    const l = await link(c);
    expect((await put(started.server, l.url, PDF)).status).toBe(201);
    started.clock.now += 2 * 60 * 60_000;
    const r = await call(c, 'icloud_draft_create', { ...DRAFT, uploads: [l.uploadId] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/does not exist, has expired or belongs to another client/);
    expect(started.store.box('Drafts').messages).toHaveLength(0);
  });
});

describe('upload checks', () => {
  it('refuses a body above the limit, declared or counted, and keeps nothing', async () => {
    const started = await start(settingsWith({ maxFileBytes: 8192 }));
    const c = await client(started.server, T.owner);
    const l1 = await link(c, { filename: 'notes.txt' });
    expect(l1.maxBytes).toBe(8192);
    const declared = await put(started.server, l1.url, Buffer.alloc(9000, 'a'));
    expect(declared.status).toBe(413);
    expect(declared.headers.connection).toBe('close');

    const l2 = await link(c, { filename: 'notes.txt' });
    const chunked = await raw(started.server, {
      path: new URL(l2.url).pathname,
      chunks: [Buffer.alloc(4096, 'a'), Buffer.alloc(4096, 'b'), Buffer.alloc(4096, 'c')],
    });
    expect(chunked.status).toBe(413);
    // The link is used up either way.
    expect((await put(started.server, l2.url, Buffer.from('small'))).status).toBe(410);
    // Partial files are removed.
    expect(stagedFiles(started)).toEqual([]);

    // The expected size of the link is the limit of its upload.
    const l3 = await link(c, { filename: 'notes.txt', bytes: 10 });
    expect((await put(started.server, l3.url, Buffer.alloc(11, 'a'))).status).toBe(413);
    const l4 = await link(c, { filename: 'notes.txt', bytes: 10 });
    const short = await put(started.server, l4.url, Buffer.alloc(9, 'a'));
    expect(short.status).toBe(400);
    expect(JSON.parse(short.body).error).toMatch(/expects 10/);
    expect(stagedFiles(started)).toEqual([]);

    const refused = await call(c, 'icloud_draft_upload', { filename: 'big.pdf', bytes: 9000 });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/at most 8192/);
  });

  it('bounds the file size by attachments.maxUploadBytes as well', async () => {
    const started = await start(
      settingsWith(
        { maxFileBytes: 1024 * 1024 },
        { attachments: { maxUploadBytes: 2048 } as never },
      ),
    );
    const c = await client(started.server, T.owner);
    const l = await link(c, { filename: 'a.txt' });
    expect(l.maxBytes).toBe(2048);
    expect((await put(started.server, l.url, Buffer.alloc(2049, 'a'))).status).toBe(413);
  });

  it('refuses a file whose SHA-256 differs from the one of the link', async () => {
    const started = await start();
    const c = await client(started.server, T.owner);
    const l = await link(c, { filename: 'cv.pdf', sha256: sha(Buffer.from('another file')) });
    const res = await put(started.server, l.url, PDF);
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/SHA-256/);
    expect(stagedFiles(started)).toEqual([]);
    const r = await call(c, 'icloud_draft_create', { ...DRAFT, uploads: [l.uploadId] });
    expect(r.isError).toBe(true);
    expect(uploadEvents(started).at(-1)?.detail).toBe(
      `upload ${l.uploadId} remote 127.0.0.1 reason sha256-mismatch`,
    );
  });

  it('refuses a PDF without the PDF signature, also by type, and an empty file', async () => {
    const started = await start();
    const c = await client(started.server, T.owner);
    const byName = await link(c, { filename: 'cv.pdf' });
    const res = await put(started.server, byName.url, Buffer.from('<html>not a pdf</html>'));
    expect(res.status).toBe(415);
    expect(JSON.parse(res.body).error).toMatch(/%PDF-/);
    const byType = await link(c, { filename: 'document', contentType: 'application/pdf' });
    expect((await put(started.server, byType.url, Buffer.from('MZ\x90\x00'))).status).toBe(415);
    const tiny = await link(c, { filename: 'x.pdf' });
    expect((await put(started.server, tiny.url, Buffer.from('%PD'))).status).toBe(415);
    const empty = await link(c, { filename: 'empty.txt' });
    const e = await put(started.server, empty.url, Buffer.alloc(0));
    expect(e.status).toBe(400);
    expect(JSON.parse(e.body).error).toMatch(/empty/);
    expect(stagedFiles(started)).toEqual([]);
  });

  it('refuses names and types the draft rules refuse, before a link exists', async () => {
    const started = await start();
    const c = await client(started.server, T.owner);
    for (const args of [
      { filename: 'setup.exe' },
      { filename: 'invoice.pdf.js' },
      { filename: 'login.html' },
      { filename: 'image.svg' },
      { filename: 'mail.eml' },
      { filename: 'data.bin', contentType: 'text/html' },
      { filename: 'data.bin', contentType: 'message/rfc822' },
      { filename: 'data.bin', contentType: 'multipart/mixed' },
    ]) {
      const r = await call(c, 'icloud_draft_upload', args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
    }
    expect(existsSync(path.join(started.stateDir, UPLOADS_FILE))).toBe(false);
  });

  it('refuses a dangerous new name when attaching', async () => {
    const started = await start();
    const c = await client(started.server, T.owner);
    const l = await link(c, { filename: 'notes.txt' });
    expect((await put(started.server, l.url, Buffer.from('hello'))).status).toBe(201);
    for (const filename of ['notes.exe', 'notes.html', 'notes.pdf']) {
      const r = await call(c, 'icloud_draft_create', {
        ...DRAFT,
        uploads: [{ uploadId: l.uploadId, filename }],
      });
      expect(r.isError, filename).toBe(true);
    }
    expect(started.store.box('Drafts').messages).toHaveLength(0);
  });

  it('answers only PUT, without CORS headers, and does not need a bearer token', async () => {
    const started = await start();
    const c = await client(started.server, T.owner);
    const l = await link(c, { filename: 'a.txt' });
    const p = new URL(l.url).pathname;
    for (const method of ['GET', 'POST', 'OPTIONS', 'DELETE', 'HEAD']) {
      const r = await raw(started.server, { method, path: p });
      expect(r.status, method).toBe(405);
      expect(r.headers.allow).toBe('PUT');
      expect(Object.keys(r.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
    }
    // The link still works, a refused method does not use it.
    expect((await put(started.server, l.url, Buffer.from('hi'))).status).toBe(201);
    // A browser origin that is not allowed is refused like on every other path.
    const l2 = await link(c, { filename: 'a.txt' });
    const fromPage = await put(started.server, l2.url, Buffer.from('hi'), {
      Origin: 'https://evil.example',
    });
    expect(fromPage.status).toBe(403);
  });
});

describe('binding to the principal', () => {
  it('lets only the token that asked for the link attach the upload', async () => {
    const started = await start();
    const owner = await client(started.server, T.owner);
    const other = await client(started.server, T.other);
    const l = await link(owner);
    expect((await put(started.server, l.url, PDF)).status).toBe(201);
    const stolen = await call(other, 'icloud_draft_create', { ...DRAFT, uploads: [l.uploadId] });
    expect(stolen.isError).toBe(true);
    expect(stolen.text).toMatch(/does not exist, has expired or belongs to another client/);
    expect(started.store.box('Drafts').messages).toHaveLength(0);
    const ok = await call(owner, 'icloud_draft_create', { ...DRAFT, uploads: [l.uploadId] });
    expect(ok.isError, ok.text).toBe(false);
  });

  it('gives a new token under the same name none of the uploads of the old one', async () => {
    const started = await start();
    const c = await client(started.server, T.owner);
    const l = await link(c);
    expect((await put(started.server, l.url, PDF)).status).toBe(201);
    await running!.server.close();
    running = undefined;

    const renewed = generateToken();
    const settings = fakeSettings(['lab'], {
      http: {
        tokens: { owner: { hash: hashToken(renewed) } },
        uploads: { publicUrl: 'http://localhost' },
      },
    });
    const again = await start(settings);
    const c2 = await client(again.server, renewed);
    const r = await call(c2, 'icloud_draft_create', { ...DRAFT, uploads: [l.uploadId] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/belongs to another client/);
  });
});

describe('limits and cleanup', () => {
  it('limits open links and uploads together by maxFiles', async () => {
    const started = await start(settingsWith({ maxFiles: 2 }));
    const c = await client(started.server, T.owner);
    const a = await link(c, { filename: 'a.txt' });
    await link(c, { filename: 'b.txt' });
    const third = await call(c, 'icloud_draft_upload', { filename: 'c.txt' });
    expect(third.isError).toBe(true);
    expect(third.text).toMatch(/at most 2 open links and uploads/);
    // A used link frees its place for the upload it became.
    expect((await put(started.server, a.url, Buffer.from('a'))).status).toBe(201);
    expect((await call(c, 'icloud_draft_upload', { filename: 'c.txt' })).isError).toBe(true);
    // An expired link frees its place.
    started.clock.now += 15 * 60_000;
    await link(c, { filename: 'c.txt' });
  });

  it('limits the bytes kept by maxTotalBytes', async () => {
    const MiB = 1024 * 1024;
    const started = await start(settingsWith({ maxFileBytes: MiB, maxTotalBytes: MiB }));
    const c = await client(started.server, T.owner);
    const part = Buffer.alloc(700 * 1024, 'x');
    const a = await link(c, { filename: 'a.txt' });
    expect((await put(started.server, a.url, part)).status).toBe(201);
    const b = await link(c, { filename: 'b.txt' });
    const declared = await put(started.server, b.url, part);
    expect(declared.status).toBe(507);
    const d = await link(c, { filename: 'd.txt' });
    const counted = await raw(started.server, {
      path: new URL(d.url).pathname,
      chunks: [part.subarray(0, 400 * 1024), part.subarray(400 * 1024)],
    });
    expect(counted.status).toBe(507);
    expect(stagedFiles(started)).toEqual([a.uploadId]);
  });

  it('removes expired links, uploads and orphaned files at start and in the sweep', async () => {
    const started = await start(settingsWith({ keepHours: 1 }));
    const c = await client(started.server, T.owner);
    const l = await link(c, { filename: 'a.txt' });
    expect((await put(started.server, l.url, Buffer.from('a'))).status).toBe(201);
    const dir = path.join(started.stateDir, UPLOADS_DIR);
    writeFileSync(path.join(dir, '.up_AAAAAAAAAAAAAAAAAAAAAA.0123456789ab.part'), 'partial', {
      mode: 0o600,
    });
    await running!.server.close();
    running = undefined;

    // The store of a server that starts two hours later finds everything expired.
    const store = createUploadStore({
      dir: started.stateDir,
      settings: settingsWith().http.uploads,
      maxUploadBytes: 1024 * 1024,
      now: () => Date.now() + ORPHAN_AGE_MS + 2 * 60 * 60_000,
    });
    // Ages of files come from the file system, so the orphan counts as old with this clock.
    // The used link is forgotten after its grace time, the upload and the orphan are removed.
    expect(store.sweep()).toEqual({ links: 1, uploads: 1, files: 1 });
    expect(readdirSync(dir)).toEqual([]);
    const state = JSON.parse(readFileSync(path.join(started.stateDir, UPLOADS_FILE), 'utf8'));
    expect(state.uploads).toEqual([]);
  });

  it('keeps a partial file of a running upload and a young one of another process', () => {
    temp = tempDir();
    const store = createUploadStore({
      dir: temp.dir,
      settings: settingsWith().http.uploads,
      maxUploadBytes: 1024 * 1024,
    });
    store.sweep();
    const young = path.join(temp.dir, UPLOADS_DIR, '.up_BBBBBBBBBBBBBBBBBBBBBB.0123456789ab.part');
    writeFileSync(young, 'x', { mode: 0o600 });
    expect(store.sweep().files).toBe(0);
    expect(existsSync(young)).toBe(true);
    // A file named like an upload that the state does not know is removed at once.
    const stray = path.join(temp.dir, UPLOADS_DIR, 'up_CCCCCCCCCCCCCCCCCCCCCC');
    writeFileSync(stray, 'x', { mode: 0o600 });
    expect(store.sweep().files).toBe(1);
    expect(existsSync(stray)).toBe(false);
  });

  it('fails closed on a broken state file and never overwrites it', async () => {
    const started = await start();
    const c = await client(started.server, T.owner);
    const l = await link(c, { filename: 'a.txt' });
    const file = path.join(started.stateDir, UPLOADS_FILE);
    writeFileSync(file, '{"version":1,"links":[{"hash":"x"}],"uploads":[]}', { mode: 0o600 });
    const before = readFileSync(file, 'utf8');
    const r = await call(c, 'icloud_draft_upload', { filename: 'b.txt' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/upload state of the server cannot be read/);
    const res = await put(started.server, l.url, Buffer.from('a'));
    expect(res.status).toBe(503);
    const d = await call(c, 'icloud_draft_create', {
      ...DRAFT,
      uploads: ['up_AAAAAAAAAAAAAAAAAAAAAA'],
    });
    expect(d.isError).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(started.logs.join('\n')).toMatch(/upload state .* cannot be used \(broken link entry\)/);
  });

  it('refuses a staged file that changed after the upload', async () => {
    const started = await start();
    const c = await client(started.server, T.owner);
    const l = await link(c, { filename: 'a.txt' });
    expect((await put(started.server, l.url, Buffer.from('original'))).status).toBe(201);
    writeFileSync(path.join(started.stateDir, UPLOADS_DIR, l.uploadId), 'replaced');
    const r = await call(c, 'icloud_draft_create', { ...DRAFT, uploads: [l.uploadId] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/cannot be read on the server any more/);
  });

  it('counts uploaded attachments in attachments.maxUploadBytes of the draft', async () => {
    const started = await start(
      settingsWith({}, { attachments: { maxUploadBytes: 4096 } as never }),
    );
    const c = await client(started.server, T.owner);
    const l = await link(c, { filename: 'a.txt' });
    expect((await put(started.server, l.url, Buffer.alloc(3000, 'a'))).status).toBe(201);
    const r = await call(c, 'icloud_draft_create', {
      ...DRAFT,
      uploads: [l.uploadId],
      attachmentContent: [{ filename: 'b.txt', text: 'b'.repeat(2000) }],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/attachments.maxUploadBytes/);
  });

  it('puts uploads.json on the list of files that never leave as an attachment', () => {
    temp = tempDir();
    const files = protectedFilesOf(settingsWith(), { settingsDir: temp.dir, home: temp.dir });
    expect(files).toContain(path.join(temp.dir, UPLOADS_FILE));
  });
});

describe('failed attempts', () => {
  it('block unknown links of an address, never a valid link from the same address', async () => {
    const started = await start();
    const c = await client(started.server, T.owner);
    const valid = await link(c, { filename: 'a.txt' });
    for (let i = 0; i < UPLOAD_FAILURE_LIMIT; i++) {
      const r = await put(
        started.server,
        `http://localhost/upload/${randomBytes(32).toString('base64url')}`,
        Buffer.from('x'),
      );
      expect(r.status).toBe(404);
    }
    const blocked = await put(
      started.server,
      `http://localhost/upload/${randomBytes(32).toString('base64url')}`,
      Buffer.from('x'),
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    const malformed = await put(started.server, 'http://localhost/upload/short', Buffer.from('x'));
    expect(malformed.status).toBe(429);
    // The owner's link from the same address goes through.
    expect((await put(started.server, valid.url, Buffer.from('a'))).status).toBe(201);
    // Static token logins are not affected by the upload failures.
    const again = await call(c, 'icloud_draft_upload', { filename: 'b.txt' });
    expect(again.isError).toBe(false);
    expect(
      uploadEvents(started).some(
        (e) => e.detail === 'remote 127.0.0.1 reason blocked-for-15-minutes',
      ),
    ).toBe(true);
    expect((await put(started.server, again.json.url, Buffer.from('b'))).status).toBe(201);
    // After the block the address may try again.
    started.clock.now += 15 * 60_000;
    const later = await put(
      started.server,
      `http://localhost/upload/${randomBytes(32).toString('base64url')}`,
      Buffer.from('x'),
    );
    expect(later.status).toBe(404);
  });
});

describe('where the tool is offered', () => {
  it('is a draft tool of the drafts preset and needs write access', () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'icloud_draft_upload')!;
    expect(tool.access).toBe('write');
    expect(tool.outbound).toBeUndefined();
    const preset = fakeSettings(['lab'], { toolPreset: 'drafts' });
    expect(selectTools(ALL_TOOLS, preset).map((t) => t.name)).toContain('icloud_draft_upload');
    const readOnly = fakeSettings(['lab'], { readOnly: true });
    expect(selectTools(ALL_TOOLS, readOnly).map((t) => t.name)).not.toContain(
      'icloud_draft_upload',
    );
  });

  it('refuses over stdio, also the uploads argument of the draft tools', async () => {
    const settings = fakeSettings(['lab']);
    const { server } = buildServer(mailTools, settings);
    const h = await connect(server);
    const r = await h.callTool('icloud_draft_upload', { filename: 'cv.pdf' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/only over the HTTP transport of a server with a public URL/);
    const d = await h.callTool('icloud_draft_create', {
      ...DRAFT,
      uploads: ['up_AAAAAAAAAAAAAAAAAAAAAA'],
    });
    expect(d.isError).toBe(true);
    expect(textOf(d)).toMatch(/only over the HTTP transport/);
  });

  it('refuses over HTTP without a public URL or without a state directory', async () => {
    const started = await start(
      fakeSettings(['lab'], { http: { tokens: { owner: { hash: hashToken(T.owner) } } } }),
    );
    const c = await client(started.server, T.owner);
    const r = await call(c, 'icloud_draft_upload', { filename: 'cv.pdf' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/public URL/);
    const route = await raw(started.server, {
      path: `/upload/${randomBytes(32).toString('base64url')}`,
      headers: { Host: '127.0.0.1:' + started.server.port },
    });
    expect(route.status).toBe(404);
    await running!.server.close();
    running = undefined;

    const noDir = await start(settingsWith(), { uploadStateDir: null });
    const c2 = await client(noDir.server, T.owner);
    expect((await call(c2, 'icloud_draft_upload', { filename: 'cv.pdf' })).isError).toBe(true);
  });

  it('uses http.oauth.publicUrl when http.uploads.publicUrl is not set', async () => {
    temp = tempDir();
    const settings = fakeSettings(['lab'], {
      http: {
        tokens: { owner: { hash: hashToken(T.owner) } },
        oauth: { enabled: true, publicUrl: 'https://icloud.example.com' },
      },
    });
    const audit = memoryAuditLog();
    const server = await startHttpServer({
      settings,
      accounts: fakeAccounts(settings),
      tools: ALL_TOOLS,
      log: () => undefined,
      audit,
      host: '127.0.0.1',
      port: 0,
      oauthStateFile: path.join(temp.dir, 'oauth-state.json'),
      uploadStateDir: path.join(temp.dir, 'state'),
    });
    running = {
      server,
      audit,
      logs: [],
      clock: { now: START },
      store: new FakeMailStore(),
      stateDir: path.join(temp.dir, 'state'),
    };
    const c = await client(server, T.owner);
    const l = await link(c, { filename: 'a.txt' });
    expect(l.url).toMatch(/^https:\/\/icloud\.example\.com\/upload\//);
    // The public host reaches the route.
    const res = await raw(server, {
      path: new URL(l.url).pathname,
      headers: { Host: 'icloud.example.com', 'Content-Length': '1' },
      body: Buffer.from('a'),
    });
    expect(res.status).toBe(201);
  });
});

describe('settings', () => {
  it('refuses http.path under /upload and a file limit above the total', () => {
    expect(() => fakeSettings(['lab'], { http: { path: '/upload/mcp' } })).toThrow(/upload/);
    expect(() =>
      fakeSettings(['lab'], {
        http: { uploads: { maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 1024 * 1024 } },
      }),
    ).toThrow(/maxFileBytes/);
    expect(() =>
      fakeSettings(['lab'], { http: { uploads: { publicUrl: 'http://x.example' } } }),
    ).toThrow();
  });
});

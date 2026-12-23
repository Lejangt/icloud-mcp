/* eslint-disable @typescript-eslint/no-explicit-any -- MCP payloads are asserted as loose JSON */
import http from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { memoryAuditLog } from '../src/audit/audit.js';
import type { SettingsInput } from '../src/config/schema.js';
import type { OAuthSettings } from '../src/config/types.js';
import {
  APPROVAL_TTL_MS,
  createApprovalStore,
  MAX_APPROVALS_PER_PRINCIPAL,
} from '../src/server/approvals.js';
import { MAX_FORM_MESSAGE_CHARS, textPart } from '../src/server/confirm.js';
import {
  generateToken,
  hashToken,
  MAX_BODY_BYTES,
  MAX_REQUESTS_PER_PRINCIPAL,
  type RunningHttpServer,
  startHttpServer,
} from '../src/server/http.js';
import { APPROVE_TEXTS, approveLanguage } from '../src/server/oauth/approve-texts.js';
import { LOGIN_FAILURE_LIMIT, PAGE_SESSION_MS } from '../src/server/oauth/routes.js';
import { createOAuthService, type OAuthService } from '../src/server/oauth/service.js';
import { createOAuthStore } from '../src/server/oauth/store.js';
import { totpCode } from '../src/server/oauth/totp.js';
import { defineTool, type AnyToolDef } from '../src/server/registry.js';
import { mailTools } from '../src/tools/mail.js';
import { tempDir } from './helpers/cli.js';
import { approveWithoutForm, NO_ANSWERS } from './helpers/decision-form.js';
import { fakeAccountClients, fakeAccounts, fakeSettings } from './helpers/fixtures.js';
import { untrustedTool } from './helpers/framework.js';
import { FakeMailStore } from './helpers/mail.js';

/*
 * Protocol 2026-07-28 next to sessions, and the approval page, against a
 * real server on 127.0.0.1. Requests of the new protocol are written by
 * hand, so capabilities, answers and requestState are under the test's
 * control. The clock of the server is fake.
 */

const PUBLIC = 'https://icloud.example.test';
const PASSWORD = 'correct horse battery staple';
const START = Date.parse('2026-12-22T12:00:00Z');
const FORM = { elicitation: { form: {} } };
const LINK = { elicitation: { form: {}, url: {} } };
const T = { full: generateToken(), other: generateToken(), readonly: generateToken() };

let sent: string[] = [];
/** Calls of the hanging tool, each with the signal it got. */
let hanging: AbortSignal[] = [];

const readTool = defineTool({
  name: 'icloud_test_get',
  category: 'calendar',
  title: 'Get',
  description: 'read',
  access: 'read',
  input: {},
  handler: async (_a, ctx) => ({ account: ctx.account.alias }),
});
const sendTool = defineTool({
  name: 'icloud_test_send',
  category: 'mail',
  title: 'Send',
  description: 'send',
  access: 'destructive',
  outbound: true,
  input: { to: z.string(), body: z.string() },
  recipients: (a) => [a.to],
  confirmTarget: (a) => `mail\n  to ${JSON.stringify(a.to)}\n${textPart('body', a.body)}`,
  handler: async (a) => {
    sent.push(a.body);
    return { sent: true };
  },
});
const hangTool = defineTool({
  name: 'icloud_test_hang',
  category: 'calendar',
  title: 'Hang',
  description: 'waits until it is aborted',
  access: 'read',
  input: {},
  handler: (_a, ctx) =>
    new Promise((_resolve, reject) => {
      hanging.push(ctx.signal);
      ctx.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
});
const TOOLS: AnyToolDef[] = [
  readTool,
  sendTool,
  hangTool,
  untrustedTool(() => ({ text: 'hello' })),
];

interface Started {
  server: RunningHttpServer;
  audit: ReturnType<typeof memoryAuditLog>;
  logs: string[];
  clock: { now: number };
  requested: string[];
  cli: OAuthService;
  secret: string;
}

let tmp: ReturnType<typeof tempDir>;
let running: Started | undefined;
const clients: Client[] = [];

beforeEach(() => {
  tmp = tempDir();
  sent = [];
  hanging = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
  await running?.server.close();
  running = undefined;
  tmp.cleanup();
});

async function setUp(cli: OAuthService, clock: { now: number }): Promise<string> {
  const { code } = cli.createSetupCode();
  const secret = (await cli.startSetup(code, PASSWORD))!;
  expect(cli.finishSetup(code, totpCode(secret, clock.now)).status).toBe('ok');
  clock.now += 30_000;
  return secret;
}

async function start(
  options: {
    oauth?: boolean;
    approvals?: boolean;
    setup?: boolean;
    settings?: Partial<SettingsInput>;
    tools?: AnyToolDef[];
    clients?: Parameters<typeof fakeAccounts>[1];
  } = {},
): Promise<Started> {
  const oauth = options.oauth ?? true;
  const settings = fakeSettings(['personal'], {
    profiles: { readonly: { readOnly: true } },
    ...options.settings,
    http: {
      tokens: {
        full: { hash: hashToken(T.full) },
        other: { hash: hashToken(T.other) },
        readonly: { hash: hashToken(T.readonly), profile: 'readonly' },
      },
      allowedOrigins: ['https://app.example.com'],
      ...(oauth
        ? {
            oauth: {
              enabled: true,
              publicUrl: PUBLIC,
              ...(options.approvals !== undefined ? { approvals: options.approvals } : {}),
            },
          }
        : {}),
    },
  });
  const audit = memoryAuditLog();
  const logs: string[] = [];
  const clock = { now: START };
  const file = tmp.file('oauth-state.json');
  const accounts = fakeAccounts(settings, options.clients);
  const cli = createOAuthService({
    settings: { ...(settings.http.oauth as OAuthSettings), publicUrl: PUBLIC, redirectUris: [] },
    httpPath: '/mcp',
    store: createOAuthStore(file),
    now: () => clock.now,
  });
  const secret = oauth && options.setup !== false ? await setUp(cli, clock) : '';
  const server = await startHttpServer({
    settings,
    accounts,
    tools: options.tools ?? TOOLS,
    log: (m) => logs.push(m),
    audit,
    host: '127.0.0.1',
    port: 0,
    now: () => clock.now,
    oauthStateFile: file,
  });
  running = { server, audit, logs, clock, requested: accounts.requested, cli, secret };
  return running;
}

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function raw(
  s: Started,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: s.server.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers ?? {},
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/* ------------------------------------------------- protocol 2026-07-28 */

interface ModernOptions {
  token?: string | undefined;
  caps?: Record<string, unknown>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

function modern(
  s: Started,
  method: string,
  params: Record<string, unknown> = {},
  o: ModernOptions = {},
): Promise<Raw> {
  const token = 'token' in o ? o.token : T.full;
  return raw(s, {
    method: 'POST',
    path: '/mcp',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
      'Mcp-Method': method,
      ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}),
      ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
      ...o.headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
          'io.modelcontextprotocol/clientCapabilities': o.caps ?? {},
        },
      },
    }),
    ...(o.signal ? { signal: o.signal } : {}),
  });
}

const MAIL = { to: 'bob@example.com', body: 'Hello Bob' };

/** tools/call, answers the JSON-RPC message. */
async function call(
  s: Started,
  name: string,
  args: Record<string, unknown> = {},
  o: ModernOptions & { answer?: { state?: string; responses: Record<string, unknown> } } = {},
): Promise<any> {
  const res = await modern(
    s,
    'tools/call',
    {
      name,
      arguments: args,
      ...(o.answer
        ? {
            inputResponses: o.answer.responses,
            ...(o.answer.state !== undefined ? { requestState: o.answer.state } : {}),
          }
        : {}),
    },
    o,
  );
  return JSON.parse(res.body);
}

const send = (
  s: Started,
  args: Record<string, unknown> = MAIL,
  o: Parameters<typeof call>[3] = {},
) => call(s, 'icloud_test_send', args, o);

const textOf = (message: any): string =>
  (message.result?.content ?? []).map((c: { text: string }) => c.text).join('\n');

const yes = (state: string, content: unknown = { decision: 'allow' }, action = 'accept') => ({
  state,
  responses: { confirm: { action, content } },
});

/** The path of the approval page named in a text. */
function pathOf(text: string): string {
  const m = /https:\/\/icloud\.example\.test(\/approve\/[A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(
    text,
  );
  if (!m) throw new Error(`no approval link in: ${text}`);
  return m[1]!;
}

/* ------------------------------------------------------------- browser */

const csrfOf = (html: string): string => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
const cookiesOf = (res: Raw): string[] =>
  (res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!);

function form(
  s: Started,
  path: string,
  fields: Record<string, string>,
  cookies: string[],
  headers: Record<string, string> = {},
): Promise<Raw> {
  return raw(s, {
    method: 'POST',
    path,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: PUBLIC,
      'Sec-Fetch-Site': 'same-origin',
      Cookie: cookies.join('; '),
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

/** Signs in on the page and answers the cookies of the browser. */
async function signIn(s: Started, path: string): Promise<string[]> {
  const page = await raw(s, { path });
  expect(page.status).toBe(200);
  const csrfCookie = cookiesOf(page);
  const res = await form(
    s,
    path,
    {
      step: 'sign-in',
      csrf: csrfOf(page.body),
      password: PASSWORD,
      totp: totpCode(s.secret, s.clock.now),
    },
    csrfCookie,
  );
  expect(res.status).toBe(303);
  expect(res.headers.location).toBe(path);
  s.clock.now += 30_000;
  return [...csrfCookie, ...cookiesOf(res)];
}

const open = (s: Started, path: string, cookies: string[], headers: Record<string, string> = {}) =>
  raw(s, { path, headers: { Cookie: cookies.join('; '), ...headers } });

async function decide(
  s: Started,
  path: string,
  cookies: string[],
  decision: 'approve' | 'deny' = 'approve',
): Promise<void> {
  const page = await open(s, path, cookies);
  const res = await form(s, path, { csrf: csrfOf(page.body), decision }, cookies);
  expect(res.status).toBe(303);
}

const approvalSteps = (s: Started) =>
  s.audit.entries.filter((e) => e.event === 'approval').map((e) => e.detail!.split(' ')[0]);

/* --------------------------------------------------------------- tests */

describe('protocol 2026-07-28 next to sessions', () => {
  it('serves an old and a new client at the same time', async () => {
    const s = await start();
    const connect = async (mode: 'legacy' | 'auto') => {
      const client = new Client(
        { name: mode, version: '0' },
        { capabilities: {}, versionNegotiation: { mode } },
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(s.server.url), {
          requestInit: { headers: { Authorization: `Bearer ${T.full}` } },
        }),
      );
      clients.push(client);
      return client;
    };
    const [old, fresh] = await Promise.all([connect('legacy'), connect('auto')]);
    expect(s.server.sessionCount()).toBe(1);
    expect(fresh.getNegotiatedProtocolVersion()).toBe('2026-07-28');
    const results = await Promise.all(
      [old, fresh, old, fresh].map((c) => c.callTool({ name: 'icloud_test_get', arguments: {} })),
    );
    for (const r of results) expect(JSON.stringify(r.content)).toContain('personal');
    expect((await fresh.listTools()).tools.map((t) => t.name)).toEqual(
      (await old.listTools()).tools.map((t) => t.name),
    );
    expect(s.server.sessionCount()).toBe(1);
  });

  it('answers server/discover without iCloud access or session', async () => {
    const s = await start();
    const res = await modern(s, 'server/discover');
    expect(res.status).toBe(200);
    const { result } = JSON.parse(res.body);
    expect(result.supportedVersions).toContain('2026-07-28');
    expect(result.capabilities.tools).toEqual({ listChanged: false });
    expect(result.instructions).toContain('approve the call on a page');
    expect(s.requested).toEqual([]);
    expect(s.server.sessionCount()).toBe(0);
  });

  it('applies token, Host, Origin, body and profile checks', async () => {
    const s = await start();
    const status = async (o: ModernOptions) => (await modern(s, 'tools/list', {}, o)).status;
    expect(await status({ token: undefined })).toBe(401);
    expect(await status({ token: generateToken() })).toBe(401);
    expect(await status({ headers: { Host: 'evil.example' } })).toBe(403);
    expect(await status({ headers: { Origin: 'https://evil.example' } })).toBe(403);
    expect(await status({ headers: { 'Content-Type': 'text/plain' } })).toBe(415);
    expect(await status({})).toBe(200);
    const big = await call(s, 'icloud_test_get', { x: 'x'.repeat(MAX_BODY_BYTES) }).catch(() => ({
      error: { message: 'larger than 1 MB' },
    }));
    expect(big.error.message).toContain('larger than 1 MB');
    const tools = JSON.parse((await modern(s, 'tools/list', {}, { token: T.readonly })).body).result
      .tools as { name: string }[];
    expect(tools.map((t) => t.name)).not.toContain('icloud_test_send');
  });

  it('asks in one paragraph with one preselected choice and runs only on yes', async () => {
    const s = await start();
    const args = { ...MAIL, body: 'one\ntwo' };
    const asked = (await send(s, args, { caps: FORM })).result;
    expect(asked.resultType).toBe('input_required');
    const { params } = asked.inputRequests.confirm;
    expect(params.message).not.toContain('\n');
    expect(params.message).toContain('to "bob@example.com"');
    expect(params.message).toContain('| one | two');
    // The exact JSON on the wire, clients refuse a form with other keywords.
    expect(params.requestedSchema).toEqual({
      type: 'object',
      properties: {
        decision: {
          type: 'string',
          title: 'Decision',
          description: 'Allow runs this call once. Deny stops it, nothing is changed or sent.',
          oneOf: [
            { const: 'allow', title: 'Allow' },
            { const: 'deny', title: 'Deny' },
          ],
          default: 'allow',
        },
      },
      required: ['decision'],
    });
    const no = await send(s, args, { caps: FORM, answer: yes(asked.requestState, {}) });
    expect(no.result.isError).toBe(true);
    expect(sent).toEqual([]);

    const again = (await send(s, args, { caps: FORM })).result;
    const done = await send(s, args, { caps: FORM, answer: yes(again.requestState) });
    expect(done.result.isError).toBeUndefined();
    expect(sent).toEqual(['one\ntwo']);
    expect(s.audit.entries.at(-1)).toMatchObject({ confirmation: 'accepted', client: 'full' });
  });

  it('runs on the answer a client builds from its approve button alone', async () => {
    const s = await start();
    const asked = (await send(s, MAIL, { caps: FORM })).result;
    const answer = approveWithoutForm(asked.inputRequests.confirm.params.requestedSchema);
    expect(answer).toEqual({ action: 'accept', content: { decision: 'allow' } });
    const done = await send(s, MAIL, {
      caps: FORM,
      answer: { state: asked.requestState, responses: { confirm: answer } },
    });
    expect(done.result.isError).toBeUndefined();
    expect(sent).toEqual([MAIL.body]);
    expect(s.audit.entries.at(-1)).toMatchObject({ confirmation: 'accepted' });
  });

  it.each(NO_ANSWERS)(
    'sends nothing and uses the state up on $name',
    async ({ action, content }) => {
      const s = await start();
      const { requestState } = (await send(s, MAIL, { caps: FORM })).result;
      const refused = await send(s, MAIL, {
        caps: FORM,
        answer: {
          state: requestState,
          responses: { confirm: { action, ...(content !== undefined ? { content } : {}) } },
        },
      });
      expect(refused.result.isError).toBe(true);
      expect(textOf(refused)).toContain('not confirmed');
      expect(s.audit.entries.at(-1)).toMatchObject({ confirmation: 'declined' });
      const late = await send(s, MAIL, { caps: FORM, answer: yes(requestState) });
      expect(textOf(late)).toContain('already used');
      expect(sent).toEqual([]);
    },
  );

  it('refuses a decline, another principal, other arguments, a second use and an old question', async () => {
    const s = await start();
    const ask = async () => (await send(s, MAIL, { caps: FORM })).result.requestState as string;

    const declined = await send(s, MAIL, {
      caps: FORM,
      answer: yes(await ask(), undefined, 'decline'),
    });
    expect(textOf(declined)).toContain('not confirmed');

    const state = await ask();
    const foreign = await send(s, MAIL, { token: T.other, caps: FORM, answer: yes(state) });
    expect(foreign.error.message).toContain('requestState');
    const changed = await send(
      s,
      { ...MAIL, to: 'eve@example.com' },
      { caps: FORM, answer: yes(state) },
    );
    expect(textOf(changed)).toContain('different call');
    expect(sent).toEqual([]);

    expect(
      (await send(s, MAIL, { caps: FORM, answer: yes(state) })).result.isError,
    ).toBeUndefined();
    expect(textOf(await send(s, MAIL, { caps: FORM, answer: yes(state) }))).toContain(
      'already used',
    );
    expect(sent).toHaveLength(1);

    const old = await ask();
    const later = Date.now() + 11 * 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    const expired = await send(s, MAIL, { caps: FORM, answer: yes(old) });
    expect(expired.error.message).toContain('expired');
    expect(sent).toHaveLength(1);
  });

  it('keeps the untrusted mark of the client from one request to the next', async () => {
    const s = await start({
      oauth: false,
      settings: { safety: { outbound: { confirm: 'never' } } },
    });
    expect((await send(s)).result.isError).toBeUndefined();
    await call(s, 'icloud_test_read');
    expect(textOf(await send(s))).toContain('confirmAfterUntrustedContent');
    expect((await send(s, MAIL, { caps: FORM })).result.resultType).toBe('input_required');
    // Another client did not see the content.
    expect((await send(s, MAIL, { token: T.other })).result.isError).toBeUndefined();
    expect(sent).toHaveLength(2);
  });

  it('refuses a question that is too long for a form when there is no page, without cutting it', async () => {
    const s = await start({ oauth: false });
    const r = await send(s, { ...MAIL, body: 'x'.repeat(MAX_FORM_MESSAGE_CHARS) }, { caps: FORM });
    expect(r.result.isError).toBe(true);
    expect(textOf(r)).toContain('nothing is cut');
    const fits = await send(s, { ...MAIL, body: 'x'.repeat(3500) }, { caps: FORM });
    expect(fits.result.inputRequests.confirm.params.message.length).toBeLessThanOrEqual(
      MAX_FORM_MESSAGE_CHARS,
    );
  });

  it('limits requests in flight per principal and aborts the call when the client leaves', async () => {
    const s = await start();
    const gone = new AbortController();
    const waiting = Array.from({ length: MAX_REQUESTS_PER_PRINCIPAL }, () =>
      modern(
        s,
        'tools/call',
        { name: 'icloud_test_hang', arguments: {} },
        { signal: gone.signal },
      ).catch(() => undefined),
    );
    await vi.waitFor(() => expect(hanging).toHaveLength(MAX_REQUESTS_PER_PRINCIPAL), 20_000);
    expect((await modern(s, 'tools/list')).status).toBe(429);
    expect((await modern(s, 'tools/list', {}, { token: T.other })).status).toBe(200);
    gone.abort();
    await Promise.all(waiting);
    await vi.waitFor(() => expect(hanging.every((signal) => signal.aborted)).toBe(true), 20_000);
    await vi.waitFor(async () => expect((await modern(s, 'tools/list')).status).toBe(200), 20_000);
  });

  it('ends requests in flight when the server stops', async () => {
    const s = await start();
    const waiting = modern(s, 'tools/call', { name: 'icloud_test_hang', arguments: {} }).catch(
      () => undefined,
    );
    await vi.waitFor(() => expect(hanging).toHaveLength(1), 20_000);
    await s.server.close();
    await waiting;
    expect(hanging[0]!.aborted).toBe(true);
  });
});

describe('approval page', () => {
  it('auto asks on the page when the client cannot ask, and the approval runs the call once', async () => {
    const s = await start();
    const first = await send(s);
    expect(first.result.isError).toBeUndefined();
    expect(textOf(first)).toContain('was not run yet');
    const path = pathOf(textOf(first));

    const waiting = await send(s);
    expect(waiting.result.isError).toBe(true);
    expect(textOf(waiting)).toContain('not approved yet');
    expect(pathOf(textOf(waiting))).toBe(path);
    expect(sent).toEqual([]);

    const cookies = await signIn(s, path);
    await decide(s, path, cookies);
    expect((await open(s, path, cookies)).body).toContain('Go back to the conversation');
    expect((await send(s)).result.isError).toBeUndefined();
    expect(sent).toEqual([MAIL.body]);

    // Used up: the page is gone, and the same call needs a new approval.
    expect((await open(s, path, cookies)).status).toBe(404);
    expect(pathOf(textOf(await send(s)))).not.toBe(path);
    expect(sent).toHaveLength(1);
    expect(approvalSteps(s)).toEqual(['created', 'approved', 'created']);
    const all = JSON.stringify(s.audit.entries) + s.logs.join('\n');
    for (const secret of [
      MAIL.body,
      PASSWORD,
      path.slice(9),
      ...cookies.map((c) => c.split('=')[1]!),
    ]) {
      expect(all).not.toContain(secret);
    }
  });

  it('a denial refuses the call', async () => {
    const s = await start();
    const path = pathOf(textOf(await send(s)));
    const cookies = await signIn(s, path);
    await decide(s, path, cookies, 'deny');
    const r = await send(s);
    expect(r.result.isError).toBe(true);
    expect(textOf(r)).toContain('denied by the user');
    expect(sent).toEqual([]);
    expect(approvalSteps(s)).toEqual(['created', 'denied']);
  });

  it('an approval counts only for the same principal and the same arguments, for 15 minutes', async () => {
    const s = await start();
    const path = pathOf(textOf(await send(s)));
    const cookies = await signIn(s, path);
    await decide(s, path, cookies);
    expect(textOf(await send(s, MAIL, { token: T.other }))).toContain('was not run yet');
    expect(textOf(await send(s, { ...MAIL, body: 'Other' }))).toContain('was not run yet');
    expect(sent).toEqual([]);
    s.clock.now += APPROVAL_TTL_MS;
    expect((await open(s, path, cookies)).status).toBe(404);
    expect(textOf(await send(s))).toContain('was not run yet');
    expect(sent).toEqual([]);
    expect(approvalSteps(s)).toContain('expired');
  });

  it('hands the link over as a URL elicitation, once', async () => {
    const s = await start();
    const caps = { elicitation: { url: {} } };
    const asked = (await send(s, MAIL, { caps })).result;
    const { params } = asked.inputRequests.approve;
    expect(params.mode).toBe('url');
    const path = pathOf(params.url);
    const answer = (action: string) => ({ responses: { approve: { action } } });
    const early = await send(s, MAIL, { caps, answer: answer('accept') });
    expect(early.result.isError).toBe(true);
    expect(textOf(early)).toContain('not approved yet');
    await decide(s, path, await signIn(s, path));
    expect(
      (await send(s, MAIL, { caps, answer: answer('accept') })).result.isError,
    ).toBeUndefined();
    expect(sent).toHaveLength(1);

    const second = pathOf((await send(s, MAIL, { caps })).result.inputRequests.approve.params.url);
    expect(second).not.toBe(path);
    const declined = await send(s, MAIL, { caps, answer: answer('decline') });
    expect(textOf(declined)).toContain('not confirmed');
    expect(approvalSteps(s).at(-1)).toBe('denied');
    expect(sent).toHaveLength(1);
  });

  it('shows a long mail in full on the page, a short one stays a form', async () => {
    const s = await start();
    const body = `${'x'.repeat(6000)}\nTHE END`;
    expect((await send(s, MAIL, { caps: LINK })).result.inputRequests.confirm).toBeDefined();
    const asked = (await send(s, { ...MAIL, body }, { caps: LINK })).result;
    const path = pathOf(asked.inputRequests.approve.params.url);
    // Without URL mode the link comes as text.
    expect(textOf(await send(s, { ...MAIL, body: `${body}2` }, { caps: FORM }))).toContain(PUBLIC);
    const cookies = await signIn(s, path);
    const page = await open(s, path, cookies);
    expect(page.body).toContain('x'.repeat(6000));
    expect(page.body).toContain('| THE END');
    await decide(s, path, cookies);
    await send(s, { ...MAIL, body }, { caps: LINK });
    expect(sent).toEqual([body]);
  });

  it('works for a session of the old protocol, also after a reconnect', async () => {
    const s = await start();
    const connect = async () => {
      const client = new Client({ name: 'old', version: '0' }, { capabilities: {} });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(s.server.url), {
          requestInit: { headers: { Authorization: `Bearer ${T.full}` } },
        }),
      );
      clients.push(client);
      return client;
    };
    const request = { name: 'icloud_test_send', arguments: MAIL };
    const path = pathOf(JSON.stringify((await (await connect()).callTool(request)).content));
    await decide(s, path, await signIn(s, path));
    expect((await (await connect()).callTool(request)).isError).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  describe('sessions of the old protocol that declare elicitation', () => {
    const request = { name: 'icloud_test_send', arguments: MAIL };
    /** Connects a session client that says yes to every question and counts them. */
    const connect = async (s: Started, capabilities: Record<string, unknown>) => {
      const client = new Client(
        { name: 'old', version: '0' },
        { capabilities, versionNegotiation: { mode: 'legacy' } },
      );
      const asked: any[] = [];
      client.setRequestHandler('elicitation/create', async (r: any) => {
        asked.push(r.params);
        return r.params.mode === 'url'
          ? { action: 'accept' as const }
          : { action: 'accept' as const, content: { decision: 'allow' } };
      });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(s.server.url), {
          requestInit: { headers: { Authorization: `Bearer ${T.full}` } },
        }),
      );
      clients.push(client);
      return { client, asked };
    };

    it.each([
      ['form', FORM, 'auto'],
      ['form and url', LINK, 'auto'],
      ['url', { elicitation: { url: {} } }, 'auto'],
      ['a bare elicitation', { elicitation: {} }, 'auto'],
      ['form', FORM, 'always'],
    ] as const)('get the link at once instead of a question: %s, %#', async (_n, caps, confirm) => {
      const s = await start({ settings: { safety: { outbound: { confirm } } } });
      const { client, asked } = await connect(s, caps);
      const first = await client.callTool(request);
      expect(first.isError).toBeUndefined();
      expect(JSON.stringify(first.content)).toContain('was not run yet');
      const path = pathOf(JSON.stringify(first.content));
      const waiting = await client.callTool(request);
      expect(waiting.isError).toBe(true);
      expect(JSON.stringify(waiting.content)).toContain('not approved yet');
      expect(sent).toEqual([]);

      const cookies = await signIn(s, path);
      await decide(s, path, cookies);
      expect((await client.callTool(request)).isError).toBeUndefined();
      expect(sent).toEqual([MAIL.body]);

      // Used up, the next approval counts in a new session of the same client.
      const next = pathOf(JSON.stringify((await client.callTool(request)).content));
      expect(next).not.toBe(path);
      await decide(s, next, cookies);
      const later = await connect(s, caps);
      expect((await later.client.callTool(request)).isError).toBeUndefined();
      expect(sent).toHaveLength(2);
      expect([...asked, ...later.asked]).toEqual([]);
    });

    it.each([
      ['approvals: false', { approvals: false }],
      ['no sign-in set up', { setup: false }],
      ['no OAuth', { oauth: false }],
    ])('are still asked with a form when there is no page: %s', async (_n, options) => {
      const s = await start(options);
      const { client, asked } = await connect(s, FORM);
      expect((await client.callTool(request)).isError).toBeUndefined();
      expect(asked).toHaveLength(1);
      expect(asked[0].message).toContain('bob@example.com');
      expect(sent).toEqual([MAIL.body]);
      expect(s.audit.entries.at(-1)).toMatchObject({ confirmation: 'accepted' });
    });
  });

  it('tells nothing before the sign-in and escapes everything after it', async () => {
    const s = await start();
    const body = '<script>alert(1)</script> ‮ hidden';
    const path = pathOf(textOf(await send(s, { ...MAIL, body })));
    const unknown = `/approve/${'A'.repeat(43)}`;
    const strip = (html: string) =>
      html.replace(/(nonce|value|action)="[^"]*"/g, '').replace(/csrf.*/g, '');
    const before = await raw(s, { path });
    expect(strip(before.body)).toBe(strip((await raw(s, { path: unknown })).body));
    expect(before.body).not.toContain('icloud_test_send');

    const cookies = await signIn(s, path);
    const page = await open(s, path, cookies);
    for (const part of ['bob@example.com', 'icloud_test_send', 'personal', '<dd>full</dd>']) {
      expect(page.body).toContain(part);
    }
    expect(page.body).toContain('&lt;script&gt;');
    expect(page.body).toContain('\\u202e');
    expect(page.body).not.toContain('<script');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect((await open(s, unknown, cookies)).status).toBe(404);
  });

  it('says that a call cannot be undone unless its tool is reversible', async () => {
    const asks = (name: string, more: Partial<AnyToolDef>): AnyToolDef => ({
      ...readTool,
      name,
      access: 'write',
      alwaysConfirm: true,
      confirmTarget: () => 'the thing',
      ...more,
    });
    const s = await start({
      tools: [
        asks('icloud_test_final', {}),
        asks('icloud_test_undo', { reversible: true }),
        asks('icloud_test_wipe', { access: 'destructive' }),
      ],
    });
    const cookies = await signIn(s, pathOf(textOf(await call(s, 'icloud_test_final'))));
    for (const [name, key] of [
      ['icloud_test_final', 'effectDestructive'],
      ['icloud_test_undo', 'effectReversible'],
      ['icloud_test_wipe', 'effectDestructive'],
    ] as const) {
      const path = pathOf(textOf(await call(s, name)));
      for (const lang of ['en', 'de'] as const) {
        const page = await open(s, path, cookies, { 'Accept-Language': lang });
        expect(page.body, name).toContain(`<dd>${APPROVE_TEXTS[lang][key]}</dd>`);
      }
    }
    expect(APPROVE_TEXTS.en.effectDestructive).toContain('cannot be undone');
    expect(APPROVE_TEXTS.de.effectDestructive).toContain('nicht rückgängig');
  });

  it('refuses decisions without sign-in, form token or the own origin', async () => {
    const s = await start();
    const path = pathOf(textOf(await send(s)));
    const other = pathOf(textOf(await send(s, { ...MAIL, body: 'Other' })));
    const anonymous = await raw(s, { path });
    const cookies = await signIn(s, path);
    const csrf = csrfOf((await open(s, path, cookies)).body);
    const fields = { csrf, decision: 'approve' };

    const unsigned = await form(
      s,
      path,
      { ...fields, csrf: csrfOf(anonymous.body) },
      cookiesOf(anonymous),
    );
    expect(unsigned.status).toBe(401);
    expect(unsigned.body).toContain('name="password"');
    expect((await form(s, path, { decision: 'approve' }, cookies)).status).toBe(403);
    expect(
      (await form(s, path, { ...fields, csrf: `${csrf.slice(0, -2)}xx` }, cookies)).status,
    ).toBe(403);
    // The token of one approval does not decide another one.
    expect((await form(s, other, fields, cookies)).status).toBe(403);
    for (const Origin of ['https://evil.example', 'https://app.example.com', 'null']) {
      expect((await form(s, path, fields, cookies, { Origin })).status, Origin).toBe(403);
    }
    expect((await form(s, path, fields, cookies, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(
      403,
    );
    const noOrigin = await raw(s, {
      method: 'POST',
      path,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookies.join('; '),
      },
      body: new URLSearchParams(fields).toString(),
    });
    expect(noOrigin.status).toBe(403);
    // A GET never decides.
    await open(s, `${path}?decision=approve`, cookies);
    expect(textOf(await send(s))).toContain('not approved yet');
    expect(sent).toEqual([]);
    expect((await form(s, path, fields, cookies)).status).toBe(303);
    expect((await send(s)).result.isError).toBeUndefined();
  });

  it('uses a protected session cookie that ends after 12 hours, with revoke --all and with a new setup', async () => {
    const s = await start();
    const fresh = async () => pathOf(textOf(await send(s, { ...MAIL, body: String(s.clock.now) })));
    const signedIn = async (cookies: string[]) =>
      !(await open(s, await fresh(), cookies)).body.includes('name="password"');

    const path = await fresh();
    const page = await raw(s, { path });
    const res = await form(
      s,
      path,
      {
        step: 'sign-in',
        csrf: csrfOf(page.body),
        password: PASSWORD,
        totp: totpCode(s.secret, s.clock.now),
      },
      cookiesOf(page),
    );
    s.clock.now += 30_000;
    const cookie = res.headers['set-cookie']!.find((c) => c.startsWith('__Host-icmcp-session='))!;
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=43200']) {
      expect(cookie).toContain(attribute);
    }
    const first = [cookie.split(';')[0]!];
    expect(await signedIn(first)).toBe(true);
    s.clock.now += PAGE_SESSION_MS;
    expect(await signedIn(first)).toBe(false);

    const second = await signIn(s, await fresh());
    expect(await signedIn(second)).toBe(true);
    s.cli.revokeAll();
    expect(await signedIn(second)).toBe(false);

    const third = await signIn(s, await fresh());
    expect(await signedIn(third)).toBe(true);
    await setUp(s.cli, s.clock);
    expect(await signedIn(third)).toBe(false);
  });

  it('counts failed sign-ins with the limits of the consent page', async () => {
    const s = await start();
    const path = pathOf(textOf(await send(s)));
    const page = await raw(s, { path });
    const attempt = (password: string) =>
      form(
        s,
        path,
        {
          step: 'sign-in',
          csrf: csrfOf(page.body),
          password,
          totp: totpCode(s.secret, s.clock.now),
        },
        cookiesOf(page),
      );
    for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) {
      const res = await attempt('wrong password');
      expect(res.status).toBe(401);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect((await attempt(PASSWORD)).status).toBe(429);
  });

  it('is off with approvals: false and before the sign-in setup, then nobody can be asked', async () => {
    for (const options of [{ approvals: false }, { setup: false }]) {
      const strict = await start(options);
      expect((await send(strict)).result.isError).toBe(true);
      expect(sent).toHaveLength(0);
      await strict.server.close();
      tmp.cleanup();
      tmp = tempDir();
      const auto = { safety: { outbound: { confirm: 'auto' as const } } };
      const s = await start({ ...options, settings: auto });
      expect((await send(s)).result.isError).toBeUndefined();
      expect(sent).toHaveLength(1);
      expect((await raw(s, { path: `/approve/${'A'.repeat(43)}` })).status).not.toBe(200);
      await s.server.close();
      tmp.cleanup();
      tmp = tempDir();
      sent = [];
    }
  });

  it('limits the approvals of a principal', () => {
    const steps: string[] = [];
    const clock = { now: START };
    const store = createApprovalStore({
      publicUrl: PUBLIC,
      now: () => clock.now,
      available: () => true,
      record: (e) => steps.push(e.step),
    });
    const access = (owner: string) => store.accessFor({ owner, name: owner, label: () => owner });
    const content = { tool: 't', account: 'a', kind: 'outbound' as const };
    for (let i = 0; i < MAX_APPROVALS_PER_PRINCIPAL; i++) {
      expect(access('a').request(`b${i}`, content, 'shown')).toBeDefined();
    }
    expect(access('a').request('one more', content, 'shown')).toBeUndefined();
    // The same call gets its existing approval, another principal has room and sees nothing of it.
    expect(access('a').request('b0', content, 'shown')).toBeDefined();
    expect(access('b').take('b0')).toBeUndefined();
    expect(access('b').request('b0', content, 'shown')).toBeDefined();
    clock.now += APPROVAL_TTL_MS;
    store.sweep();
    expect(steps.filter((step) => step === 'expired')).toHaveLength(
      MAX_APPROVALS_PER_PRINCIPAL + 1,
    );
    expect(access('a').request('one more', content, 'shown')).toBeDefined();
  });
});

describe('an approval counts for what the page showed', () => {
  const eml = (n: number) => Buffer.from(`From: a@example.com\r\nSubject: m${n}\r\n\r\nx`);

  it('deletes no mailbox that was renamed or filled after the approval', async () => {
    const store = new FakeMailStore();
    const allowed = { icloud_message_move: 'allow', icloud_mailbox_rename: 'allow' } as const;
    const s = await start({
      tools: mailTools,
      settings: { categories: { mail: { tools: allowed } } } as never,
      clients: { personal: fakeAccountClients('personal', { imap: async () => store }) },
    });
    const remove = () => call(s, 'icloud_mailbox_delete', { path: 'Temp' });
    await store.createMailbox('Temp');
    const ids = [1, 2].map((n) => store.add('INBOX', eml(n)));
    store.add('Private', eml(3));

    const first = pathOf(textOf(await remove()));
    const cookies = await signIn(s, first);
    expect((await open(s, first, cookies)).body).toContain('with 0 messages');
    await decide(s, first, cookies);
    await call(s, 'icloud_message_move', { ids, target: 'Temp' });
    // Not run, the user is asked about the mailbox as it is now.
    const second = pathOf(textOf(await remove()));
    expect(second).not.toBe(first);
    expect((await open(s, second, cookies)).body).toContain('with 2 messages');
    await decide(s, second, cookies);
    await call(s, 'icloud_mailbox_rename', { path: 'Temp', newPath: 'Temp2' });
    await call(s, 'icloud_mailbox_rename', { path: 'Private', newPath: 'Temp' });
    pathOf(textOf(await remove()));
    expect(store.box('Temp').messages).toHaveLength(1);
    expect(store.calls.some((c) => c.startsWith('deleteMailbox'))).toBe(false);
  });

  it('is refused and used up when the text differs, then asked again', async () => {
    let target = 'three files';
    let runs = 0;
    const wipe = defineTool({
      name: 'icloud_test_wipe',
      category: 'mail',
      title: 'Wipe',
      description: 'pins nothing in its arguments',
      access: 'destructive',
      input: {},
      confirmTarget: () => target,
      handler: async () => (runs++, { ok: true }),
    });
    const s = await start({ tools: [wipe] });
    const path = pathOf(textOf(await call(s, 'icloud_test_wipe')));
    const cookies = await signIn(s, path);
    await decide(s, path, cookies);
    target = 'everything';
    const changed = await call(s, 'icloud_test_wipe');
    expect(changed.result.isError).toBe(true);
    expect(textOf(changed)).toContain('no longer what the call would do');
    // Back to the first text: the approval is gone, it does not count later either.
    target = 'three files';
    const again = pathOf(textOf(await call(s, 'icloud_test_wipe')));
    expect(again).not.toBe(path);
    expect(runs).toBe(0);
    await decide(s, again, cookies);
    expect((await call(s, 'icloud_test_wipe')).result.isError).toBeUndefined();
    expect(runs).toBe(1);
  });
});

describe('languages of the approval page', () => {
  it('has the same keys and placeholders in every language', () => {
    const placeholders = (text: string) => text.match(/\{\w+\}/g) ?? [];
    for (const texts of Object.values(APPROVE_TEXTS)) {
      expect(Object.keys(texts).sort()).toEqual(Object.keys(APPROVE_TEXTS.en).sort());
      for (const [key, text] of Object.entries(texts)) {
        expect(text.trim(), key).not.toBe('');
        expect(placeholders(text), key).toEqual(
          placeholders(APPROVE_TEXTS.en[key as keyof typeof APPROVE_TEXTS.en]),
        );
      }
    }
  });

  it('follows Accept-Language', async () => {
    expect(approveLanguage(undefined)).toBe('en');
    expect(approveLanguage('fr-FR, de-DE;q=0.8, en;q=0.5')).toBe('de');
    expect(approveLanguage('en-US,en;q=0.9,de;q=0.8')).toBe('en');
    expect(approveLanguage('de;q=0, *')).toBe('en');
    expect(approveLanguage('de;q=x')).toBe('en');
    const s = await start();
    const path = pathOf(textOf(await send(s)));
    const page = await raw(s, { path, headers: { 'Accept-Language': 'de-DE,de;q=0.9' } });
    expect(page.body).toContain('<html lang="de">');
    expect(page.body).toContain('Passwort');
    const signedIn = await open(s, path, await signIn(s, path), { 'Accept-Language': 'de' });
    expect(signedIn.body).toContain('Freigeben');
    expect(signedIn.body).toMatch(/Noch gültig: 1[45] Minuten/);
  });
});

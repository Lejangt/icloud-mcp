/* eslint-disable @typescript-eslint/no-explicit-any -- MCP payloads are asserted as loose JSON */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { memoryAuditLog } from '../src/audit/audit.js';
import type { SettingsInput } from '../src/config/schema.js';
import type { OAuthSettings } from '../src/config/types.js';
import { MAX_FORM_MESSAGE_CHARS, textPart } from '../src/server/confirm.js';
import {
  generateToken,
  hashToken,
  MAX_BODY_BYTES,
  MAX_REQUESTS_PER_PRINCIPAL,
  type RunningHttpServer,
  startHttpServer,
} from '../src/server/http.js';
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
 * Protocol 2026-07-28 next to sessions, and who is asked in which way,
 * against a real server on 127.0.0.1. Requests of the new protocol are written by
 * hand, so capabilities, answers and requestState are under the test's
 * control. The clock of the server is fake.
 */

const PUBLIC = 'https://icloud.example.test';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const PASSWORD = 'correct horse battery staple';
const START = Date.parse('2026-12-22T12:00:00Z');
const FORM = { elicitation: { form: {} } };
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
    /** The former http.oauth.approvals of older settings files. */
    approvals?: unknown;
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
    settings: {
      ...(settings.http.oauth as OAuthSettings),
      publicUrl: PUBLIC,
      redirectUris: [REDIRECT],
    },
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

/** The messages of the forms of an answer that asks, by key. */
const messagesOf = (asked: any): Record<string, string> =>
  Object.fromEntries(
    Object.entries(asked.inputRequests as Record<string, any>).map(([key, request]) => [
      key,
      request.params.message as string,
    ]),
  );

/** The answer that allows every form of `asked`, with `other` in place of some. */
const allowAll = (asked: any, other: Record<string, unknown> = {}) => ({
  state: asked.requestState as string,
  responses: {
    ...Object.fromEntries(
      Object.keys(asked.inputRequests).map((key) => [
        key,
        { action: 'accept', content: { decision: 'allow' } },
      ]),
    ),
    ...other,
  },
});

/** An access token of the OAuth server, as a client gets it after the consent. */
async function oauthToken(s: Started): Promise<string> {
  const { code: clientCode } = s.cli.createClientCode();
  const made = await s.cli.createClientWithCode(
    clientCode,
    PASSWORD,
    totpCode(s.secret, s.clock.now),
    'Claude',
  );
  if (made.status !== 'ok') throw new Error(made.status);
  s.clock.now += 30_000;
  const basic = { id: made.client.id, secret: made.client.secret };
  const verifier = randomBytes(32).toString('base64url');
  const request = s.cli.checkRequest(
    {
      response_type: 'code',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    },
    s.cli.checkClientAndRedirect({ client_id: basic.id, redirect_uri: REDIRECT }),
  );
  const code = await s.cli.loginAndIssueCode(request, PASSWORD, totpCode(s.secret, s.clock.now));
  s.clock.now += 30_000;
  return s.cli.exchangeCode({ code: code!, code_verifier: verifier, redirect_uri: REDIRECT }, basic)
    .access_token;
}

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
    expect(result.instructions).not.toMatch(/page|link|approve/i);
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

describe('a question that is too long for one form', () => {
  /** What is left of the parts without the header of the server and its note where they go on. */
  const pieces = (messages: string[]) =>
    messages.map((message, i) =>
      message
        .replace(
          `Part ${i + 1} of ${messages.length}, icloud_test_send on account "personal". It runs only when every part is allowed. `,
          '',
        )
        .replace(/^The text goes on, every line starts with "\| ": /, '')
        .replace(/^The text goes on inside a line, every line starts with "\| ": \| /, ''),
    );
  const long = Array.from({ length: 150 }, (_, i) => `Line ${i} of a long mail, with some words.`);
  const args = { ...MAIL, body: long.join('\n') };

  it('comes in several forms that hold it exactly once, and runs when all are allowed', async () => {
    const s = await start();
    const asked = (await send(s, args, { caps: FORM })).result;
    const messages = messagesOf(asked);
    expect(Object.keys(messages)).toEqual(['confirm_1', 'confirm_2']);
    for (const message of Object.values(messages)) {
      expect(message.length).toBeLessThanOrEqual(MAX_FORM_MESSAGE_CHARS);
      expect(message).not.toContain('\n');
    }
    expect(pieces(Object.values(messages)).join('')).toBe(
      'Confirm outbound action: icloud_test_send on account "personal", target: mail to "bob@example.com" ' +
        'body below. This sends data to other people and cannot be undone. Run it? ' +
        `Body, every line starts with "| ": ${long.map((line) => `| ${line}`).join(' ')}`,
    );
    expect(sent).toEqual([]);
    const done = await send(s, args, { caps: FORM, answer: allowAll(asked) });
    expect(done.result.isError).toBeUndefined();
    expect(sent).toEqual([args.body]);
    expect(s.audit.entries.at(-1)).toMatchObject({ confirmation: 'accepted' });
    // Once, also with several answers.
    const again = await send(s, args, { caps: FORM, answer: allowAll(asked) });
    expect(textOf(again)).toContain('already used');
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(s.audit.entries) + s.logs.join('\n')).not.toContain('Line 1 of');
  });

  const incomplete: [string, Record<string, unknown>][] = [
    ['one part is not answered', { confirm_2: undefined }],
    ['the first part is not answered', { confirm_1: undefined }],
    ['one answer is malformed', { confirm_2: 'allow' }],
    ['one answer has another shape', { confirm_2: { decision: 'allow' } }],
    ...NO_ANSWERS.map(({ name, ...answer }): [string, Record<string, unknown>] => [
      name,
      { confirm_2: answer },
    ]),
  ];
  it.each(incomplete)('does not run and uses the state up when %s', async (_name, other) => {
    const s = await start();
    const asked = (await send(s, args, { caps: FORM })).result;
    const refused = await send(s, args, { caps: FORM, answer: allowAll(asked, other) });
    expect(refused.result.isError).toBe(true);
    expect(textOf(refused)).toContain('not confirmed');
    const late = await send(s, args, { caps: FORM, answer: allowAll(asked) });
    expect(textOf(late)).toContain('already used');
    expect(sent).toEqual([]);
  });

  it('takes the number of forms from no answer of the client', async () => {
    const s = await start();
    const allow = { action: 'accept', content: { decision: 'allow' } };
    // The key of a single form does not answer a question in parts, nor the other way round.
    const asked = (await send(s, args, { caps: FORM })).result;
    const single = await send(s, args, {
      caps: FORM,
      answer: { state: asked.requestState, responses: { confirm: allow } },
    });
    expect(single.result.resultType).toBe('input_required');
    const short = (await send(s, MAIL, { caps: FORM })).result;
    const parts = await send(s, MAIL, {
      caps: FORM,
      answer: { state: short.requestState, responses: { confirm_1: allow, confirm_2: allow } },
    });
    expect(parts.result.resultType).toBe('input_required');
    // The state of a short question does not carry a long one.
    const crossed = await send(s, args, {
      caps: FORM,
      answer: { ...allowAll(asked), state: short.requestState },
    });
    expect(crossed.result.resultType).toBe('input_required');
    expect(sent).toEqual([]);
  });

  it('is refused when it does not fit into the forms of one result, without cutting it', async () => {
    const s = await start();
    // More than four forms, and few characters of many bytes.
    for (const body of ['x'.repeat(16_000), '\u6f22'.repeat(10_500)]) {
      const r = await send(s, { ...MAIL, body }, { caps: FORM });
      expect(r.result.isError).toBe(true);
      expect(textOf(r)).toContain('nothing is cut. Nothing was sent.');
      expect(textOf(r)).toContain('from the Mail or Calendar app');
    }
    const most = await modern(
      s,
      'tools/call',
      { name: 'icloud_test_send', arguments: { ...MAIL, body: 'x'.repeat(14_000) } },
      { caps: FORM },
    );
    expect(Object.keys(messagesOf(JSON.parse(most.body).result))).toHaveLength(4);
    expect(Buffer.byteLength(most.body)).toBeLessThan(32 * 1024);
    const wide = await modern(
      s,
      'tools/call',
      { name: 'icloud_test_send', arguments: { ...MAIL, body: '\u6f22'.repeat(8_500) } },
      { caps: FORM },
    );
    expect(Object.keys(messagesOf(JSON.parse(wide.body).result))).toHaveLength(3);
    expect(Buffer.byteLength(wide.body)).toBeLessThan(32 * 1024);
  });
});

describe('a client that shows no questions', () => {
  const auto = { safety: { outbound: { confirm: 'auto' as const } } };
  const always = { safety: { outbound: { confirm: 'always' as const } } };
  const request = { name: 'icloud_test_send', arguments: MAIL };

  /** Connects a session client that says yes to every question and counts them. */
  const connect = async (s: Started, token: string, capabilities: Record<string, unknown>) => {
    const client = new Client(
      { name: 'old', version: '0' },
      { capabilities, versionNegotiation: { mode: 'legacy' } },
    );
    const asked: any[] = [];
    if (capabilities.elicitation) {
      client.setRequestHandler('elicitation/create', async (r: any) => {
        asked.push(r.params);
        return { action: 'accept' as const, content: { decision: 'allow' } };
      });
    }
    await client.connect(
      new StreamableHTTPClientTransport(new URL(s.server.url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    clients.push(client);
    return { client, asked };
  };

  const expectRefusal = (text: string) => {
    expect(text).toContain('cannot show questions');
    expect(text).toContain('Nothing was sent');
    expect(text).toContain('In Claude a new chat usually helps');
    expect(text).toContain('icloud-mcp tools set icloud_test_send allow');
    expect(text).not.toMatch(/https?:|approve/);
  };

  it.each([
    ['no elicitation', {}],
    ['links only', { elicitation: { url: {} } }],
  ])('auto runs the call and always refuses it: %s', async (_name, caps) => {
    const s = await start({ settings: auto });
    expect((await send(s, MAIL, { caps })).result.isError).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(s.audit.entries.at(-1)).toMatchObject({ confirmation: 'unavailable', result: 'ok' });
    await s.server.close();
    tmp.cleanup();
    tmp = tempDir();
    const strict = await start({ settings: always });
    const refused = await send(strict, MAIL, { caps });
    expect(refused.result.isError).toBe(true);
    expectRefusal(textOf(refused));
    expect(strict.audit.entries.at(-1)).toMatchObject({
      confirmation: 'unavailable',
      result: 'refused',
    });
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['form', FORM],
    ['form and url', { elicitation: { form: {}, url: {} } }],
    ['a bare elicitation', { elicitation: {} }],
  ])('a session of an OAuth grant is not asked, although it declares %s', async (_name, caps) => {
    const s = await start({ settings: auto });
    const { client, asked } = await connect(s, await oauthToken(s), caps);
    expect((await client.callTool(request)).isError).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(s.audit.entries.at(-1)).toMatchObject({ confirmation: 'unavailable' });
    // After third party content auto is not enough.
    await client.callTool({ name: 'icloud_test_read', arguments: {} });
    const refused = await client.callTool(request);
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain('In Claude a new chat usually helps');
    expect(sent).toHaveLength(1);
    expect(asked).toEqual([]);
  });

  it('always refuses in a session of an OAuth grant, a new chat with the new protocol is asked', async () => {
    const s = await start({ settings: always });
    const token = await oauthToken(s);
    const { client, asked } = await connect(s, token, FORM);
    const refused = await client.callTool(request);
    expect(refused.isError).toBe(true);
    expectRefusal((refused.content as { text: string }[])[0]!.text);
    expect(asked).toEqual([]);
    const fresh = (await send(s, MAIL, { token, caps: FORM })).result;
    const done = await send(s, MAIL, { token, caps: FORM, answer: allowAll(fresh) });
    expect(done.result.isError).toBeUndefined();
    expect(sent).toHaveLength(1);
  });

  it('a session of a static token is still asked with the form, also next to OAuth', async () => {
    for (const options of [{}, { oauth: false }]) {
      const s = await start({ ...options, settings: always });
      sent = [];
      const { client, asked } = await connect(s, T.full, FORM);
      expect((await client.callTool(request)).isError).toBeUndefined();
      expect(asked).toHaveLength(1);
      expect(asked[0].message).toContain('bob@example.com');
      expect(sent).toEqual([MAIL.body]);
      expect(s.audit.entries.at(-1)).toMatchObject({ confirmation: 'accepted' });
      await s.server.close();
      tmp.cleanup();
      tmp = tempDir();
    }
  });
});

describe('the former approval page', () => {
  it.each([
    ['after the setup', {}],
    ['before the setup', { setup: false }],
    ['with http.oauth.approvals in the settings', { approvals: true }],
  ])('answers like any unknown path %s', async (_name, options) => {
    const s = await start(options);
    const unknown = await raw(s, { path: '/nothing/here' });
    expect(unknown.status).toBe(404);
    for (const path of [`/approve/${'A'.repeat(43)}`, '/approve/x', '/approve/', '/approve']) {
      for (const method of ['GET', 'POST']) {
        const res = await raw(s, { method, path });
        expect(res.status, `${method} ${path}`).toBe(404);
        expect(res.body).toBe(unknown.body);
        expect(res.headers['set-cookie']).toBeUndefined();
      }
    }
  });
});

describe('an answer in a request of its own counts for what the question showed', () => {
  const eml = (n: number) =>
    Buffer.from(`From: sender${n}@example.org\r\nSubject: Mail number ${n}\r\n\r\nx`);
  const messageIn = (asked: any) => Object.values(messagesOf(asked)).join('');

  async function mailServer() {
    const store = new FakeMailStore();
    const allowed = { icloud_message_move: 'allow', icloud_mailbox_rename: 'allow' } as const;
    const s = await start({
      tools: mailTools,
      settings: { categories: { mail: { tools: allowed } } } as never,
      clients: { personal: fakeAccountClients('personal', { imap: async () => store }) },
    });
    const run = (name: string, args: Record<string, unknown>, asked?: any) =>
      call(s, name, args, { caps: FORM, ...(asked ? { answer: allowAll(asked) } : {}) });
    return { store, run };
  }

  it('deletes no mailbox that was renamed or filled since the question', async () => {
    const { store, run } = await mailServer();
    const remove = (asked?: any) => run('icloud_mailbox_delete', { path: 'Temp' }, asked);
    await store.createMailbox('Temp');
    const ids = [1, 2].map((n) => store.add('INBOX', eml(n)));
    store.add('Private', eml(3));

    const first = (await remove()).result;
    expect(messageIn(first)).toContain('with 0 messages');
    await run('icloud_message_move', { ids, target: 'Temp' });
    expect((await remove(first)).result.isError).toBe(true);
    const second = (await remove()).result;
    expect(messageIn(second)).toContain('with 2 messages');
    await run('icloud_mailbox_rename', { path: 'Temp', newPath: 'Temp2' });
    await run('icloud_mailbox_rename', { path: 'Private', newPath: 'Temp' });
    expect((await remove(second)).result.isError).toBe(true);
    expect(store.box('Temp').messages).toHaveLength(1);
    expect(store.calls.some((c) => c.startsWith('deleteMailbox'))).toBe(false);
  });

  it('asks for 100 messages in parts, each with sender and subject, and moves exactly these', async () => {
    const { store, run } = await mailServer();
    const ids = Array.from({ length: 100 }, (_, i) => store.add('INBOX', eml(i)));
    const asked = (await run('icloud_message_trash', { ids })).result;
    expect(Object.keys(asked.inputRequests).length).toBeGreaterThan(1);
    const text = messageIn(asked);
    for (let i = 0; i < 100; i++) {
      const line = `${i + 1}. from "sender${i}@example.org" subject "Mail number ${i}" (UID ${i + 1})`;
      expect(text.split(line), line).toHaveLength(2);
    }
    const other = await run('icloud_message_trash', { ids: ids.slice(1) }, asked);
    expect(textOf(other)).toContain('different call');
    expect(store.box('INBOX').messages).toHaveLength(100);
    expect((await run('icloud_message_trash', { ids }, asked)).result.isError).toBeUndefined();
    expect(store.box('INBOX').messages).toHaveLength(0);
    expect(store.box('Deleted Messages').messages).toHaveLength(100);
  });

  it('refuses the confirmed call when a message is gone since', async () => {
    const { store, run } = await mailServer();
    const ids = [1, 2].map((n) => store.add('INBOX', eml(n)));
    const asked = (await run('icloud_message_trash', { ids })).result;
    store.box('INBOX').messages.shift();
    const r = await run('icloud_message_trash', { ids }, asked);
    expect(r.result.isError).toBe(true);
    expect(textOf(r)).toContain('no longer what the call would do');
    expect(store.box('Deleted Messages').messages).toHaveLength(0);
  });

  it('marks a mailbox as read with one answer although mail keeps arriving, and only what was asked', async () => {
    const { store, run } = await mailServer();
    const mark = (asked?: any) => run('icloud_mailbox_mark_read', { mailbox: 'inbox' }, asked);
    store.add('INBOX', eml(1));
    store.add('INBOX', eml(2));
    const first = (await mark()).result;
    expect(messageIn(first)).toMatch(
      /mark 2 unread messages in mailbox "INBOX" as read, as looked up at 2\S+Z, mail that arrives later stays unread/,
    );
    store.add('INBOX', eml(3));
    // One the user read meanwhile does not end the question.
    store.box('INBOX').messages[0]!.flags.add('\\Seen');
    store.add('INBOX', eml(4));
    expect(store.flagChanges).toEqual([]);
    expect(JSON.parse(textOf(await mark(first)))).toEqual({
      mailbox: 'inbox',
      marked: 1,
      remaining: 2,
    });
    expect(store.flagChanges.map((c) => c.uids)).toEqual([[2]]);
    // Afterwards the rest is a new question.
    expect(messageIn((await mark()).result)).toContain('mark 2 unread messages');
  });

  it('marks nothing for other arguments or in a mailbox that was replaced', async () => {
    const { store, run } = await mailServer();
    store.add('INBOX', eml(1));
    const args = { mailbox: 'inbox' };
    const asked = (await run('icloud_mailbox_mark_read', args)).result;
    const other = await run('icloud_mailbox_mark_read', { ...args, before: '2030-01-01' }, asked);
    expect(textOf(other)).toContain('different call');
    store.box('INBOX').uidValidity = '1700000001';
    expect((await run('icloud_mailbox_mark_read', args, asked)).result.isError).toBe(true);
    expect(store.flagChanges).toEqual([]);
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
    const run = (asked?: any) =>
      call(
        s,
        'icloud_test_wipe',
        {},
        { caps: FORM, ...(asked ? { answer: allowAll(asked) } : {}) },
      );
    const first = (await run()).result;
    target = 'everything';
    const changed = await run(first);
    expect(changed.result.isError).toBe(true);
    expect(textOf(changed)).toContain('no longer what the call would do');
    // Back to the first text: the answer is used up, it does not count later either.
    target = 'three files';
    expect(textOf(await run(first))).toContain('already used');
    expect(runs).toBe(0);
    expect((await run((await run()).result)).result.isError).toBeUndefined();
    expect(runs).toBe(1);
  });
});

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryAuditLog } from '../src/audit/audit.js';
import type { SettingsInput } from '../src/config/schema.js';
import type { OAuthSettings, Settings } from '../src/config/types.js';
import {
  AUTH_FAILURE_LIMIT,
  clientAddressOf,
  generateToken,
  hashToken,
  type RunningHttpServer,
  startHttpServer,
} from '../src/server/http.js';
import {
  GLOBAL_LOGIN_FAILURE_LIMIT,
  LOGIN_BLOCK_MS,
  LOGIN_FAILURE_LIMIT,
  SETUP_FAILURE_LIMIT,
  CLIENT_TOKEN_LIMIT,
  CLIENT_TOKEN_WINDOW_MS,
  TOKEN_BLOCK_MS,
  TOKEN_FAILURE_LIMIT,
} from '../src/server/oauth/routes.js';
import {
  createOAuthService,
  DEVICE_TTL_MS,
  REFRESH_GRACE_MS,
  USED_REFRESH_KEPT,
  type OAuthService,
} from '../src/server/oauth/service.js';
import { createOAuthStore } from '../src/server/oauth/store.js';
import { totpCode } from '../src/server/oauth/totp.js';
import { defineTool, type AnyToolDef } from '../src/server/registry.js';
import {
  createFileUntrustedStore,
  LOCK_RETRY_MS,
  type UntrustedStore,
} from '../src/safety/untrusted-state.js';
import { tempDir } from './helpers/cli.js';
import { fakeAccounts, fakeSettings } from './helpers/fixtures.js';

/*
 * The OAuth server against a real HTTP server on 127.0.0.1 with a fake
 * clock. Raw requests go through node:http so Host, Origin, Cookie and
 * CF-Connecting-IP are under the test's control. The test plays the browser
 * (setup and consent forms) and the client backend (registration, token).
 */

const PUBLIC = 'https://icloud.example.test';
const RESOURCE = `${PUBLIC}/mcp`;
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const PASSWORD = 'correct horse battery staple';
const START = Date.parse('2026-11-06T12:00:00Z');
const DAY = 24 * 60 * 60_000;

const readTool = defineTool({
  name: 'icloud_thing_get',
  category: 'calendar',
  title: 'Get thing',
  description: 'read',
  access: 'read',
  input: {},
  handler: async () => ({ ok: true }),
});
const mailTool = defineTool({
  name: 'icloud_thing_mail',
  category: 'mail',
  title: 'Mail thing',
  description: 'mail',
  access: 'read',
  input: {},
  handler: async () => ({ ok: true }),
});
const TOOLS: AnyToolDef[] = [readTool, mailTool];

type HttpInput = Partial<NonNullable<SettingsInput['http']>>;
type OAuthInput = Partial<NonNullable<NonNullable<SettingsInput['http']>['oauth']>>;

function settingsWith(oauth: OAuthInput = {}, http: HttpInput = {}): Settings {
  return fakeSettings(['personal'], {
    profiles: { connector: { disable: ['mail'] } },
    http: {
      allowedOrigins: ['https://app.example.com'],
      trustedProxies: ['127.0.0.1'],
      // Most tests use dynamic registration, the tests of the closed mode set it themselves.
      oauth: {
        enabled: true,
        publicUrl: PUBLIC,
        profile: 'connector',
        registration: 'open',
        ...oauth,
      },
      ...http,
    },
  });
}

interface Started {
  server: RunningHttpServer;
  audit: ReturnType<typeof memoryAuditLog>;
  logs: string[];
  clock: { now: number };
  file: string;
  /** A second service over the same file, as the CLI uses it. */
  cli: OAuthService;
  secret?: string;
  /** The client the setup page created with registration "closed". */
  client?: { id: string; secret: string };
}

let tmp: ReturnType<typeof tempDir>;
let running: Started | undefined;
const clients: Client[] = [];
/** Every secret a test saw, none of them may appear in logs, audit records or the state file. */
const seen: string[] = [];
/** The TOTP secret must stay in the state file to compute codes, but never in logs or audit records. */
const seenLogOnly: string[] = [];

beforeEach(() => {
  tmp = tempDir();
  seen.length = 0;
  seenLogOnly.length = 0;
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
  await running?.server.close();
  running = undefined;
  tmp.cleanup();
});

async function start(
  settings: Settings = settingsWith(),
  extra: { tools?: AnyToolDef[]; untrustedStore?: (now: () => number) => UntrustedStore } = {},
): Promise<Started> {
  const audit = memoryAuditLog();
  const logs: string[] = [];
  const clock = { now: START };
  const file = tmp.file('oauth-state.json');
  const server = await startHttpServer({
    settings,
    accounts: fakeAccounts(settings),
    tools: extra.tools ?? TOOLS,
    log: (m) => logs.push(m),
    audit,
    host: '127.0.0.1',
    port: 0,
    now: () => clock.now,
    oauthStateFile: file,
    ...(extra.untrustedStore ? { untrustedStore: extra.untrustedStore(() => clock.now) } : {}),
  });
  const oauth = settings.http.oauth as OAuthSettings & { publicUrl: string };
  const cli = createOAuthService({
    settings: oauth,
    httpPath: settings.http.path,
    store: createOAuthStore(file),
    now: () => clock.now,
  });
  running = { server, audit, logs, clock, file, cli };
  return running;
}

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function raw(
  s: Started,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: s.server.port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers ?? {},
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

function post(
  s: Started,
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Raw> {
  return raw(s, {
    method: 'POST',
    path,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

/** A browser form post: own origin, same-origin fetch, the CSRF cookie. */
function formPost(
  s: Started,
  path: string,
  fields: Record<string, string>,
  cookie: string,
  headers: Record<string, string> = {},
): Promise<Raw> {
  return post(s, path, fields, {
    Origin: PUBLIC,
    'Sec-Fetch-Site': 'same-origin',
    Cookie: cookie,
    ...headers,
  });
}

function cookieOf(res: Raw, fallback = ''): string {
  const set = res.headers['set-cookie']?.[0];
  return set ? set.split(';')[0]! : fallback;
}

function csrfOf(html: string): string {
  const m = /name="csrf" value="([^"]+)"/.exec(html);
  if (!m) throw new Error('no csrf field in page');
  return m[1]!;
}

function hiddenFields(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    out[m[1]!] = m[2]!.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  }
  return out;
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function register(
  s: Started,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Raw> {
  return raw(s, {
    method: 'POST',
    path: '/oauth/register',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({
      client_name: 'Claude',
      redirect_uris: [CALLBACK],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...body,
    }),
  });
}

async function clientId(s: Started, body: Record<string, unknown> = {}): Promise<string> {
  const res = await register(s, body);
  expect(res.status).toBe(201);
  return JSON.parse(res.body).client_id;
}

/** Setup through the pages, with a code from the CLI side. Leaves the clock on the next TOTP step. */
async function setupOwner(s: Started, password = PASSWORD): Promise<string> {
  const { code } = s.cli.createSetupCode();
  seen.push(code, password);
  const page = await raw(s, { path: '/oauth/setup' });
  expect(page.status).toBe(200);
  const cookie = cookieOf(page);
  const step1 = await formPost(
    s,
    '/oauth/setup',
    { step: 'password', code, password, password2: password, csrf: csrfOf(page.body) },
    cookie,
  );
  expect(step1.status).toBe(200);
  expect(step1.body).toContain('<svg');
  const secret = /class="key">([A-Z2-7 ]+)</.exec(step1.body)![1]!.replace(/ /g, '');
  seenLogOnly.push(secret);
  const step2 = await formPost(
    s,
    '/oauth/setup',
    { step: 'verify', code, totp: totpCode(secret, s.clock.now), csrf: csrfOf(step1.body) },
    cookie,
  );
  expect(step2.status).toBe(200);
  expect(step2.body).toContain('Sign-in is set up');
  const shownId = /id="client-id" readonly value="([^"]+)"/.exec(step2.body)?.[1];
  const shownSecret = /id="client-secret" readonly value="([^"]+)"/.exec(step2.body)?.[1];
  if (shownId !== undefined && shownSecret !== undefined) {
    seen.push(shownSecret);
    s.client = { id: shownId, secret: shownSecret };
  }
  s.secret = secret;
  s.clock.now += 30_000;
  return secret;
}

function authorizeQuery(id: string, challenge: string, extra: Record<string, string> = {}): string {
  return new URLSearchParams({
    response_type: 'code',
    client_id: id,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: RESOURCE,
    scope: 'icloud offline_access',
    ...extra,
  }).toString();
}

interface ConsentForm {
  cookie: string;
  fields: Record<string, string>;
  page: Raw;
}

async function openConsent(s: Started, query: string, headers: Record<string, string> = {}) {
  const page = await raw(s, { path: `/oauth/authorize?${query}`, headers });
  expect(page.status).toBe(200);
  return { cookie: cookieOf(page), fields: hiddenFields(page.body), page } satisfies ConsentForm;
}

async function submitConsent(
  s: Started,
  form: ConsentForm,
  login: { password?: string; totp?: string; decision?: string } = {},
  headers: Record<string, string> = {},
): Promise<Raw> {
  return formPost(
    s,
    '/oauth/authorize',
    {
      ...form.fields,
      password: login.password ?? PASSWORD,
      totp: login.totp ?? totpCode(s.secret!, s.clock.now),
      decision: login.decision ?? 'allow',
    },
    form.cookie,
    headers,
  );
}

async function authorizeCode(s: Started, id: string, challenge: string): Promise<string> {
  const form = await openConsent(s, authorizeQuery(id, challenge));
  const res = await submitConsent(s, form);
  expect(res.status).toBe(303);
  const location = new URL(res.headers.location!);
  expect(location.origin + location.pathname).toBe(CALLBACK);
  expect(location.searchParams.get('state')).toBe('xyz');
  expect(location.searchParams.get('iss')).toBe(PUBLIC);
  const code = location.searchParams.get('code')!;
  seen.push(code);
  s.clock.now += 30_000;
  return code;
}

async function token(s: Started, fields: Record<string, string>): Promise<Raw> {
  return post(s, '/oauth/token', fields);
}

async function connect(s: Started): Promise<{ id: string; access: string; refresh: string }> {
  const id = await clientId(s);
  const { verifier, challenge } = pkce();
  const code = await authorizeCode(s, id, challenge);
  const res = await token(s, {
    grant_type: 'authorization_code',
    code,
    client_id: id,
    redirect_uri: CALLBACK,
    code_verifier: verifier,
    resource: RESOURCE,
  });
  expect(res.status).toBe(200);
  const body = JSON.parse(res.body);
  seen.push(body.access_token, body.refresh_token);
  return { id, access: body.access_token, refresh: body.refresh_token };
}

async function refresh(s: Started, id: string, refreshToken: string): Promise<Raw> {
  return token(s, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: id });
}

function mcpInit(
  s: Started,
  accessToken: string | undefined,
  headers: Record<string, string> = {},
): Promise<Raw> {
  return raw(s, {
    method: 'POST',
    path: '/mcp',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(accessToken !== undefined ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'raw', version: '0' },
      },
    }),
  });
}

function expectNoSecrets(s: Started): void {
  const all = JSON.stringify(s.audit.entries) + s.logs.join('\n') + readFileSync(s.file, 'utf8');
  for (const secret of seen) {
    expect(all).not.toContain(secret);
  }
  const logs = JSON.stringify(s.audit.entries) + s.logs.join('\n');
  for (const secret of seenLogOnly) expect(logs).not.toContain(secret);
}

/* ------------------------------------------------------------------ tests */

describe('metadata and discovery', () => {
  it('answers 401 on /mcp with the resource metadata URL and serves both metadata documents', async () => {
    const s = await start();
    const unauth = await mcpInit(s, undefined);
    expect(unauth.status).toBe(401);
    expect(unauth.headers['www-authenticate']).toBe(
      `Bearer realm="icloud-mcp", resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp"`,
    );
    const prm = await raw(s, {
      path: '/.well-known/oauth-protected-resource/mcp',
      headers: { Host: 'icloud.example.test' },
    });
    expect(prm.status).toBe(200);
    expect(JSON.parse(prm.body)).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [PUBLIC],
      bearer_methods_supported: ['header'],
    });
    const as = JSON.parse((await raw(s, { path: '/.well-known/oauth-authorization-server' })).body);
    expect(as).toMatchObject({
      issuer: PUBLIC,
      authorization_endpoint: `${PUBLIC}/oauth/authorize`,
      token_endpoint: `${PUBLIC}/oauth/token`,
      registration_endpoint: `${PUBLIC}/oauth/register`,
      revocation_endpoint: `${PUBLIC}/oauth/revoke`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
    });
  });

  it('lets client backends call the token endpoint with their own Origin, but not the pages', async () => {
    const s = await start();
    const origin = { Origin: 'https://claude.ai' };
    const res = await post(s, '/oauth/token', { grant_type: 'password' }, origin);
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error).toBe('unsupported_grant_type');
    expect((await register(s, {}, origin)).status).toBe(201);
    expect((await raw(s, { path: '/oauth/setup', headers: origin })).status).toBe(403);
    expect((await mcpInit(s, undefined)).status).toBe(401);
    const mcp = await raw(s, { method: 'POST', path: '/mcp', headers: origin });
    expect(mcp.status).toBe(403);
  });

  it('accepts the public host and refuses other hosts', async () => {
    const s = await start();
    const path = '/.well-known/oauth-authorization-server';
    expect((await raw(s, { path, headers: { Host: 'icloud.example.test' } })).status).toBe(200);
    expect((await raw(s, { path, headers: { Host: 'evil.example' } })).status).toBe(403);
  });
});

describe('full flow', () => {
  it('registers, sets up, signs in, exchanges the code and serves MCP with the profile rights', async () => {
    const s = await start();
    await setupOwner(s);
    const { access } = await connect(s);
    const transport = new StreamableHTTPClientTransport(new URL(s.server.url), {
      requestInit: { headers: { Authorization: `Bearer ${access}` } },
    });
    const client = new Client({ name: 'oauth-test', version: '0.0.0' });
    await client.connect(transport);
    clients.push(client);
    const names = (await client.listTools()).tools.map((t) => t.name);
    // The profile "connector" disables the mail category.
    expect(names).toContain('icloud_thing_get');
    expect(names).not.toContain('icloud_thing_mail');
    const call = await client.callTool({ name: 'icloud_thing_get', arguments: {} });
    expect(call.isError).not.toBe(true);
    const toolCall = s.audit.entries.find((e) => e.event === 'tool_call');
    expect(toolCall?.client).toMatch(/^oauth:[A-Za-z0-9_-]{22}$/);
    expect(s.audit.entries.filter((e) => e.event === 'oauth_login').map((e) => e.result)).toEqual([
      'ok',
    ]);
    expectNoSecrets(s);
  });

  it('keeps the state file private and without tokens, codes or the password', async () => {
    const s = await start();
    await setupOwner(s);
    await connect(s);
    if (process.platform !== 'win32') expect(statSync(s.file).mode & 0o777).toBe(0o600);
    expectNoSecrets(s);
  });

  it('rotates refresh tokens, and the reuse of an old one revokes the grant', async () => {
    const s = await start();
    await setupOwner(s);
    const first = await connect(s);
    const r1 = await refresh(s, first.id, first.refresh);
    expect(r1.status).toBe(200);
    const second = JSON.parse(r1.body);
    seen.push(second.access_token, second.refresh_token);
    expect(second.refresh_token).not.toBe(first.refresh);
    expect(second.expires_in).toBe(3600);
    expect((await mcpInit(s, second.access_token)).status).toBe(200);

    // After the grace for a lost answer, see the tests of REFRESH_GRACE_MS.
    s.clock.now += REFRESH_GRACE_MS + 1;
    const reuse = await refresh(s, first.id, first.refresh);
    expect(reuse.status).toBe(400);
    expect(JSON.parse(reuse.body).error).toBe('invalid_grant');
    // The whole grant ended: the newest tokens are refused too.
    expect((await refresh(s, first.id, second.refresh_token)).status).toBe(400);
    expect((await mcpInit(s, second.access_token)).status).toBe(401);
    expect(
      s.audit.entries.some(
        (e) => e.event === 'oauth_token' && e.detail?.includes('refresh token reuse'),
      ),
    ).toBe(true);
    expectNoSecrets(s);
  });

  it('refuses a refresh token of another client', async () => {
    const s = await start();
    await setupOwner(s);
    const a = await connect(s);
    const other = await clientId(s);
    const res = await refresh(s, other, a.refresh);
    expect(JSON.parse(res.body).error).toBe('invalid_grant');
    expect((await refresh(s, a.id, a.refresh)).status).toBe(200);
  });

  it('access tokens expire after an hour, the 401 does not count as a failed login', async () => {
    const s = await start();
    await setupOwner(s);
    const { access } = await connect(s);
    s.clock.now += 61 * 60_000;
    for (let i = 0; i < 12; i++) {
      const res = await mcpInit(s, access);
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toContain('error="invalid_token"');
    }
    expect(s.audit.entries.filter((e) => e.event === 'http_auth_failed')).toHaveLength(0);
  });

  it('revocation ends the grant', async () => {
    const s = await start();
    await setupOwner(s);
    const { access, refresh: rt, id } = await connect(s);
    const res = await post(s, '/oauth/revoke', { token: rt, client_id: id });
    expect(res.status).toBe(200);
    expect((await mcpInit(s, access)).status).toBe(401);
    expect(s.cli.listGrants()).toHaveLength(0);
    // Unknown tokens get 200 as well (RFC 7009).
    expect(
      (
        await post(s, '/oauth/revoke', {
          token: 'icmcp_rt_' + 'a'.repeat(22) + '.' + 'a'.repeat(43),
        })
      ).status,
    ).toBe(200);
  });
});

describe('grant lifetime', () => {
  it('slides with every refresh but ends after refreshIdleDays without one', async () => {
    const s = await start();
    await setupOwner(s);
    let { refresh: rt } = await connect(s);
    const id = s.cli.listGrants()[0]!.clientId;
    for (let i = 0; i < 3; i++) {
      s.clock.now += 89 * DAY;
      const res = await refresh(s, id, rt);
      expect(res.status).toBe(200);
      rt = JSON.parse(res.body).refresh_token;
    }
    s.clock.now += 90 * DAY + 1;
    const late = await refresh(s, id, rt);
    expect(late.status).toBe(400);
    expect(JSON.parse(late.body).error).toBe('invalid_grant');
  });

  it('ends refreshMaxDays after the consent even when it is used', async () => {
    const s = await start();
    await setupOwner(s);
    const consentAt = s.clock.now;
    let { refresh: rt } = await connect(s);
    const id = s.cli.listGrants()[0]!.clientId;
    let refused = false;
    while (s.clock.now < consentAt + 400 * DAY) {
      s.clock.now += 60 * DAY;
      const res = await refresh(s, id, rt);
      if (res.status !== 200) {
        refused = true;
        expect(s.clock.now - consentAt).toBeGreaterThanOrEqual(365 * DAY);
        break;
      }
      rt = JSON.parse(res.body).refresh_token;
      const body = JSON.parse(res.body);
      // The access token never outlives the grant.
      expect(s.clock.now + body.expires_in * 1000).toBeLessThanOrEqual(consentAt + 365 * DAY);
    }
    expect(refused).toBe(true);
  });

  it('uses the configured lifetimes', async () => {
    const s = await start(
      settingsWith({ accessTokenMinutes: 10, refreshIdleDays: 2, refreshMaxDays: 3 }),
    );
    await setupOwner(s);
    const first = await connect(s);
    s.clock.now += 11 * 60_000;
    expect((await mcpInit(s, first.access)).status).toBe(401);
    s.clock.now += 1 * DAY;
    const r = await refresh(s, first.id, first.refresh);
    expect(JSON.parse(r.body).expires_in).toBe(600);
    s.clock.now += 2 * DAY;
    expect((await refresh(s, first.id, JSON.parse(r.body).refresh_token)).status).toBe(400);
  });
});

describe('registration and redirect URIs', () => {
  it('accepts the claude.ai and claude.com callbacks and refuses others', async () => {
    const s = await start();
    expect(
      (await register(s, { redirect_uris: ['https://claude.com/api/mcp/auth_callback'] })).status,
    ).toBe(201);
    for (const uri of [
      'https://evil.example/api/mcp/auth_callback',
      'https://claude.ai/other',
      'http://claude.ai/api/mcp/auth_callback',
      'https://claude.ai/api/mcp/auth_callback?x=1',
      'http://localhost:33418/callback',
    ]) {
      const res = await register(s, { redirect_uris: [uri] });
      expect(res.status, uri).toBe(400);
      expect(JSON.parse(res.body).error).toBe('invalid_redirect_uri');
    }
    const replaced = JSON.parse(
      (await register(s, { token_endpoint_auth_method: 'client_secret_post' })).body,
    );
    expect(replaced.token_endpoint_auth_method).toBe('none');
    expect(replaced.client_secret).toBeUndefined();
  });

  it('accepts loopback redirects on any port only when configured', async () => {
    const s = await start(
      settingsWith({ redirectUris: [CALLBACK, 'http://localhost/*', 'http://127.0.0.1/*'] }),
    );
    expect((await register(s, { redirect_uris: ['http://localhost:33418/callback'] })).status).toBe(
      201,
    );
    expect((await register(s, { redirect_uris: ['http://127.0.0.1:5/x'] })).status).toBe(201);
  });

  it('refuses an authorization request with a redirect URI that is not registered, without redirecting', async () => {
    const s = await start();
    await setupOwner(s);
    const id = await clientId(s);
    const { challenge } = pkce();
    const res = await raw(s, {
      path: `/oauth/authorize?${authorizeQuery(id, challenge, { redirect_uri: 'https://claude.com/api/mcp/auth_callback' })}`,
    });
    expect(res.status).toBe(400);
    expect(res.headers.location).toBeUndefined();
    const unknown = await raw(s, {
      path: `/oauth/authorize?${authorizeQuery('A'.repeat(22), challenge)}`,
    });
    expect(unknown.status).toBe(400);
    expect(unknown.headers.location).toBeUndefined();
  });

  it('a code is bound to its redirect URI', async () => {
    const s = await start(
      settingsWith({ redirectUris: [CALLBACK, 'https://claude.com/api/mcp/auth_callback'] }),
    );
    await setupOwner(s);
    const id = await clientId(s, {
      redirect_uris: [CALLBACK, 'https://claude.com/api/mcp/auth_callback'],
    });
    const { verifier, challenge } = pkce();
    const code = await authorizeCode(s, id, challenge);
    const res = await token(s, {
      grant_type: 'authorization_code',
      code,
      client_id: id,
      redirect_uri: 'https://claude.com/api/mcp/auth_callback',
      code_verifier: verifier,
    });
    expect(JSON.parse(res.body).error).toBe('invalid_grant');
  });

  it('escapes the client name and names the redirect host on the consent page', async () => {
    const s = await start();
    await setupOwner(s);
    const id = await clientId(s, { client_name: '<script>alert(1)</script>"x' });
    const { challenge } = pkce();
    const { page } = await openConsent(s, authorizeQuery(id, challenge));
    expect(page.body).not.toContain('<script>');
    expect(page.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;&quot;x');
    expect(page.body).toContain('<strong>claude.ai</strong>');
    const csp = page.headers['content-security-policy']!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self' https://claude.ai");
    expect(csp).not.toMatch(/https?:\/\/(?!claude\.ai)/);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['x-frame-options']).toBe('DENY');
  });
});

describe('PKCE and resource', () => {
  async function ready() {
    const s = await start();
    await setupOwner(s);
    return { s, id: await clientId(s) };
  }

  it('requires a S256 code challenge, the error goes back to the client', async () => {
    const { s, id } = await ready();
    const { challenge } = pkce();
    for (const extra of [{ code_challenge: '' }, { code_challenge_method: 'plain' }] as Record<
      string,
      string
    >[]) {
      const query = new URLSearchParams(authorizeQuery(id, challenge, extra));
      if (extra.code_challenge === '') query.delete('code_challenge');
      const res = await raw(s, { path: `/oauth/authorize?${query.toString()}` });
      expect(res.status).toBe(303);
      const location = new URL(res.headers.location!);
      expect(location.searchParams.get('error')).toBe('invalid_request');
      expect(location.searchParams.get('state')).toBe('xyz');
    }
  });

  it('refuses a wrong or missing code_verifier and the code is used up after one attempt', async () => {
    const { s, id } = await ready();
    const { verifier, challenge } = pkce();
    const code = await authorizeCode(s, id, challenge);
    const base = { grant_type: 'authorization_code', code, client_id: id, redirect_uri: CALLBACK };
    const missing = await token(s, base);
    expect(JSON.parse(missing.body).error).toBe('invalid_request');
    const wrong = await token(s, { ...base, code_verifier: pkce().verifier });
    expect(JSON.parse(wrong.body).error).toBe('invalid_grant');
    const late = await token(s, { ...base, code_verifier: verifier });
    expect(JSON.parse(late.body).error).toBe('invalid_grant');
  });

  it('a code expires after a minute', async () => {
    const { s, id } = await ready();
    const { verifier, challenge } = pkce();
    const code = await authorizeCode(s, id, challenge);
    s.clock.now += 61_000;
    const res = await token(s, {
      grant_type: 'authorization_code',
      code,
      client_id: id,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
    });
    expect(JSON.parse(res.body).error).toBe('invalid_grant');
  });

  it('binds the resource: another one is refused at authorization and at the token endpoint', async () => {
    const { s, id } = await ready();
    const { verifier, challenge } = pkce();
    const res = await raw(s, {
      path: `/oauth/authorize?${authorizeQuery(id, challenge, { resource: 'https://evil.example/mcp' })}`,
    });
    expect(res.status).toBe(303);
    expect(new URL(res.headers.location!).searchParams.get('error')).toBe('invalid_target');
    const code = await authorizeCode(s, id, challenge);
    const wrong = await token(s, {
      grant_type: 'authorization_code',
      code,
      client_id: id,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
      resource: `${PUBLIC}/other`,
    });
    expect(JSON.parse(wrong.body).error).toBe('invalid_target');
  });

  it('refuses unknown grant types and scopes', async () => {
    const { s, id } = await ready();
    expect(JSON.parse((await token(s, { grant_type: 'password' })).body).error).toBe(
      'unsupported_grant_type',
    );
    const { challenge } = pkce();
    const res = await raw(s, {
      path: `/oauth/authorize?${authorizeQuery(id, challenge, { scope: 'admin' })}`,
    });
    expect(new URL(res.headers.location!).searchParams.get('error')).toBe('invalid_scope');
  });

  it('the owner can deny', async () => {
    const { s, id } = await ready();
    const form = await openConsent(s, authorizeQuery(id, pkce().challenge));
    const res = await submitConsent(s, form, { decision: 'deny', password: '', totp: '' });
    expect(res.status).toBe(303);
    expect(new URL(res.headers.location!).searchParams.get('error')).toBe('access_denied');
  });
});

describe('CSRF', () => {
  it('refuses consent posts without cookie, with a foreign cookie, a changed form or a cross site origin', async () => {
    const s = await start();
    await setupOwner(s);
    const id = await clientId(s);
    const form = await openConsent(s, authorizeQuery(id, pkce().challenge));
    const fields = {
      ...form.fields,
      password: PASSWORD,
      totp: totpCode(s.secret!, s.clock.now),
      decision: 'allow',
    };
    const cases: [string, Record<string, string>, string, Record<string, string>][] = [
      ['no cookie', fields, '', {}],
      ['other cookie', fields, `__Host-icmcp-csrf=${'b'.repeat(43)}`, {}],
      ['changed redirect', { ...fields, state: 'other' }, form.cookie, {}],
      ['no token', { ...fields, csrf: '' }, form.cookie, {}],
      ['cross site', fields, form.cookie, { 'Sec-Fetch-Site': 'cross-site' }],
      ['allowed but foreign origin', fields, form.cookie, { Origin: 'https://app.example.com' }],
    ];
    for (const [name, body, cookie, headers] of cases) {
      const res = await formPost(s, '/oauth/authorize', body, cookie, headers);
      expect(res.status, name).toBe(403);
      expect(res.headers.location, name).toBeUndefined();
    }
    // An origin outside allowedOrigins is refused before the OAuth routes.
    const evil = await formPost(s, '/oauth/authorize', fields, form.cookie, {
      Origin: 'https://evil.example',
    });
    expect(evil.status).toBe(403);
    // The intact form still works.
    expect((await formPost(s, '/oauth/authorize', fields, form.cookie)).status).toBe(303);
  });

  it('refuses setup posts without a valid form token', async () => {
    const s = await start();
    const { code } = s.cli.createSetupCode();
    const page = await raw(s, { path: '/oauth/setup' });
    const res = await formPost(
      s,
      '/oauth/setup',
      { step: 'password', code, password: PASSWORD, password2: PASSWORD, csrf: 'x' },
      cookieOf(page),
    );
    expect(res.status).toBe(403);
    expect(s.cli.ownerReady()).toBe(false);
  });
});

describe('sign-in', () => {
  it('a TOTP code works once', async () => {
    const s = await start();
    await setupOwner(s);
    const id = await clientId(s);
    const totp = totpCode(s.secret!, s.clock.now);
    const first = await submitConsent(
      s,
      await openConsent(s, authorizeQuery(id, pkce().challenge)),
      { totp },
    );
    expect(first.status).toBe(303);
    const again = await submitConsent(
      s,
      await openConsent(s, authorizeQuery(id, pkce().challenge)),
      { totp },
    );
    expect(again.status).toBe(401);
    expect(again.headers.location).toBeUndefined();
  });

  it('does not tell whether the password or the code was wrong', async () => {
    const s = await start();
    await setupOwner(s);
    const id = await clientId(s);
    const query = authorizeQuery(id, pkce().challenge);
    const wrongPassword = await submitConsent(s, await openConsent(s, query), {
      password: 'wrong password!',
    });
    const wrongCode = await submitConsent(s, await openConsent(s, query), { totp: '000000' });
    expect(wrongPassword.status).toBe(401);
    expect(wrongCode.status).toBe(401);
    const message = (r: Raw) => /<p class="error" role="alert">([^<]*)</.exec(r.body)?.[1];
    expect(message(wrongPassword)).toBe('The password or the code is wrong.');
    expect(message(wrongCode)).toBe(message(wrongPassword));
    const refused = s.audit.entries.filter((e) => e.event === 'oauth_login');
    expect(refused.map((e) => e.result)).toEqual(['refused', 'refused']);
    expect(JSON.stringify(refused)).not.toMatch(/password|totp|code/i);
  });

  // Every attempt runs scrypt (32 MiB, about 100 ms), under a parallel suite this takes a while.
  it('blocks an address after 5 failures and every address after 20, also for the right password', async () => {
    const s = await start();
    await setupOwner(s);
    const id = await clientId(s);
    const query = authorizeQuery(id, pkce().challenge);
    const from = (ip: string) => ({ 'CF-Connecting-IP': ip });
    for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) {
      const form = await openConsent(s, query, from('203.0.113.1'));
      expect(
        (await submitConsent(s, form, { password: 'wrong password!' }, from('203.0.113.1'))).status,
      ).toBe(401);
    }
    const blocked = await submitConsent(
      s,
      await openConsent(s, query, from('203.0.113.1')),
      {},
      from('203.0.113.1'),
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // Another address is not affected.
    const other = await submitConsent(
      s,
      await openConsent(s, query, from('203.0.113.2')),
      {},
      from('203.0.113.2'),
    );
    expect(other.status).toBe(303);
    s.clock.now += 30_000;
    // The block ends after LOGIN_BLOCK_MS.
    s.clock.now += LOGIN_BLOCK_MS;
    const after = await submitConsent(
      s,
      await openConsent(s, query, from('203.0.113.1')),
      {},
      from('203.0.113.1'),
    );
    expect(after.status).toBe(303);
    s.clock.now += 30_000;

    // Global: failures spread over many addresses block every sign-in.
    for (let i = 0; i < GLOBAL_LOGIN_FAILURE_LIMIT; i++) {
      const ip = `198.51.100.${i + 1}`;
      await submitConsent(
        s,
        await openConsent(s, query, from(ip)),
        { password: 'wrong password!' },
        from(ip),
      );
    }
    const fresh = await submitConsent(
      s,
      await openConsent(s, query, from('192.0.2.77')),
      {},
      from('192.0.2.77'),
    );
    expect(fresh.status).toBe(429);
    expect(
      s.audit.entries.some(
        (e) => e.event === 'oauth_login' && e.detail?.includes('all-sign-ins-blocked'),
      ),
    ).toBe(true);
  }, 60_000);
});

describe('setup', () => {
  it('needs the current setup code, which expires after 15 minutes', async () => {
    const s = await start();
    const { code } = s.cli.createSetupCode();
    const page = await raw(s, { path: '/oauth/setup' });
    const cookie = cookieOf(page);
    const wrong = await formPost(
      s,
      '/oauth/setup',
      {
        step: 'password',
        code: 'AAAAA-AAAAA-AAAAA-AAAAA',
        password: PASSWORD,
        password2: PASSWORD,
        csrf: csrfOf(page.body),
      },
      cookie,
    );
    expect(wrong.status).toBe(401);
    s.clock.now += 16 * 60_000;
    const late = await formPost(
      s,
      '/oauth/setup',
      { step: 'password', code, password: PASSWORD, password2: PASSWORD, csrf: csrfOf(wrong.body) },
      cookie,
    );
    expect(late.status).toBe(401);
    expect(s.cli.ownerReady()).toBe(false);
  });

  it('refuses short passwords and a wrong TOTP code, and is active only after the code', async () => {
    const s = await start();
    const { code } = s.cli.createSetupCode();
    const page = await raw(s, { path: '/oauth/setup' });
    const cookie = cookieOf(page);
    const short = await formPost(
      s,
      '/oauth/setup',
      { step: 'password', code, password: 'short', password2: 'short', csrf: csrfOf(page.body) },
      cookie,
    );
    expect(short.status).toBe(400);
    const step1 = await formPost(
      s,
      '/oauth/setup',
      { step: 'password', code, password: PASSWORD, password2: PASSWORD, csrf: csrfOf(short.body) },
      cookie,
    );
    expect(step1.status).toBe(200);
    expect(s.cli.ownerReady()).toBe(false);
    const bad = await formPost(
      s,
      '/oauth/setup',
      { step: 'verify', code, totp: '000000', csrf: csrfOf(step1.body) },
      cookie,
    );
    expect(bad.status).toBe(401);
    expect(bad.body).toContain('<svg');
    expect(s.cli.ownerReady()).toBe(false);
  });

  it('a new setup replaces password and TOTP and revokes every grant', async () => {
    const s = await start();
    await setupOwner(s);
    const first = await connect(s);
    await setupOwner(s, 'another long password');
    expect(s.cli.listGrants()).toHaveLength(0);
    // Public clients of registration "open" have no secret that could have been copied, they stay.
    expect(s.cli.client(first.id)).toBeDefined();
    expect((await mcpInit(s, first.access)).status).toBe(401);
    const id = await clientId(s);
    const query = authorizeQuery(id, pkce().challenge);
    const old = await submitConsent(s, await openConsent(s, query));
    expect(old.status).toBe(401);
    const fresh = await submitConsent(s, await openConsent(s, query), {
      password: 'another long password',
    });
    expect(fresh.status).toBe(303);
  });

  it('shows the consent page only after setup', async () => {
    const s = await start();
    const id = await clientId(s);
    const res = await raw(s, { path: `/oauth/authorize?${authorizeQuery(id, pkce().challenge)}` });
    expect(res.status).toBe(503);
    expect(res.body).toContain('setup-code');
  });
});

describe('static tokens and broken state', () => {
  it('keeps static tokens working next to OAuth', async () => {
    const { generateToken, hashToken } = await import('../src/server/http.js');
    const t = generateToken();
    const s = await start(settingsWith({}, { tokens: { laptop: { hash: hashToken(t) } } }));
    expect((await mcpInit(s, t)).status).toBe(200);
  });

  it('refuses OAuth tokens when the state file is broken (fail closed)', async () => {
    const s = await start();
    await setupOwner(s);
    const { access } = await connect(s);
    writeFileSync(s.file, '{"version":2}', { mode: 0o600 });
    expect((await mcpInit(s, access)).status).toBe(401);
    expect(s.logs.join('\n')).toContain('OAuth state cannot be read');
  });
});

describe('client address behind a proxy', () => {
  function fakeRequest(remote: string, headers: Record<string, string>) {
    return { socket: { remoteAddress: remote }, headers } as unknown as http.IncomingMessage;
  }

  it('uses CF-Connecting-IP only from trusted peers', () => {
    const trusted = new Set(['192.0.2.182']);
    const header = { 'cf-connecting-ip': '203.0.113.9' };
    expect(clientAddressOf(fakeRequest('192.0.2.182', header), trusted)).toBe('203.0.113.9');
    expect(clientAddressOf(fakeRequest('::ffff:192.0.2.182', header), trusted)).toBe('203.0.113.9');
    expect(clientAddressOf(fakeRequest('192.0.2.50', header), trusted)).toBe('192.0.2.50');
    expect(
      clientAddressOf(fakeRequest('192.0.2.182', { 'cf-connecting-ip': 'nonsense' }), trusted),
    ).toBe('192.0.2.182');
    expect(clientAddressOf(fakeRequest('192.0.2.182', {}), trusted)).toBe('192.0.2.182');
  });

  it('counts failed logins under the forwarded address only for a trusted peer', async () => {
    const header = { 'CF-Connecting-IP': '203.0.113.9' };
    let s = await start(settingsWith({}, { trustedProxies: [] }));
    await raw(s, { method: 'POST', path: '/mcp', headers: header });
    expect(s.audit.entries.find((e) => e.event === 'http_auth_failed')?.detail).toContain(
      'remote 127.0.0.1',
    );
    await s.server.close();
    running = undefined;
    s = await start(settingsWith({}, { trustedProxies: ['127.0.0.1'] }));
    await raw(s, { method: 'POST', path: '/mcp', headers: header });
    expect(s.audit.entries.find((e) => e.event === 'http_auth_failed')?.detail).toContain(
      'remote 203.0.113.9',
    );
  });
});

/* ------------------------------------------------- shared address, limits */

const from = (ip: string) => ({ 'CF-Connecting-IP': ip });
const fakeSecret = (prefix: string) => prefix + randomBytes(32).toString('base64url');
/** A well formed refresh token of `grant`, by default of a grant that does not exist. */
const fakeRefresh = (grant = randomBytes(16).toString('base64url')) =>
  `icmcp_rt_${grant}.${randomBytes(32).toString('base64url')}`;

describe('MCP path behind a shared address', () => {
  it('does not count missing or unknown OAuth tokens, and a valid OAuth token passes a blocked address', async () => {
    const staticToken = generateToken();
    const s = await start(
      settingsWith({}, { tokens: { laptop: { hash: hashToken(staticToken) } } }),
    );
    await setupOwner(s);
    const { access } = await connect(s);
    // claude.ai calls from a few Anthropic addresses that many strangers share.
    const shared = from('160.79.104.20');
    for (let i = 0; i < 3 * AUTH_FAILURE_LIMIT; i++) {
      expect((await mcpInit(s, undefined, shared)).status).toBe(401);
      expect((await mcpInit(s, fakeSecret('icmcp_at_'), shared)).status).toBe(401);
    }
    expect((await mcpInit(s, access, shared)).status).toBe(200);
    expect((await mcpInit(s, staticToken, shared)).status).toBe(200);
    // Recorded, but not one record per request.
    const records = s.audit.entries.filter(
      (e) => e.event === 'http_auth_failed' && e.detail?.startsWith('remote 160.79.104.20 '),
    );
    expect(records.length).toBeGreaterThan(0);
    expect(records.length).toBeLessThanOrEqual(AUTH_FAILURE_LIMIT);
    expect(records.some((e) => e.detail?.includes('unknown-oauth-token'))).toBe(true);

    // Wrong static tokens still block the address, for static tokens.
    for (let i = 0; i < AUTH_FAILURE_LIMIT; i++) {
      expect((await mcpInit(s, generateToken(), shared)).status).toBe(401);
    }
    expect((await mcpInit(s, staticToken, shared)).status).toBe(429);
    // The OAuth token of the owner is not locked out, discovery still gets its 401.
    expect((await mcpInit(s, access, shared)).status).toBe(200);
    const discovery = await mcpInit(s, undefined, shared);
    expect(discovery.status).toBe(401);
    expect(discovery.headers['www-authenticate']).toContain('resource_metadata=');
    expect((await mcpInit(s, fakeSecret('icmcp_at_'), shared)).status).toBe(401);
    expectNoSecrets(s);
  });

  it('counts IPv6 clients per /64', async () => {
    const staticToken = generateToken();
    const s = await start(
      settingsWith({}, { tokens: { laptop: { hash: hashToken(staticToken) } } }),
    );
    for (let i = 0; i < AUTH_FAILURE_LIMIT; i++) {
      const ip = `2001:db8:5:6::${(i + 1).toString(16)}`;
      expect((await mcpInit(s, generateToken(), from(ip))).status).toBe(401);
    }
    expect((await mcpInit(s, staticToken, from('2001:db8:5:6:abcd:1:2:3'))).status).toBe(429);
    expect((await mcpInit(s, staticToken, from('2001:db8:5:7::1'))).status).toBe(200);
    expect((await mcpInit(s, staticToken, from('203.0.113.66'))).status).toBe(200);
  });
});

describe('global sign-in block', () => {
  function deviceCookieOf(res: Raw): string {
    const line = (res.headers['set-cookie'] ?? []).find((c) =>
      c.startsWith('__Host-icmcp-device='),
    );
    if (line === undefined) throw new Error('no device cookie');
    expect(line).toContain('HttpOnly');
    expect(line).toContain('Secure');
    expect(line).toContain('SameSite=Strict');
    expect(line).toContain('Path=/');
    expect(line).toContain(`Max-Age=${DEVICE_TTL_MS / 1000}`);
    return line.split(';')[0]!;
  }

  // Every attempt runs scrypt (32 MiB, about 100 ms), under a parallel suite this takes a while.
  it('spares setup with a valid code and a browser with a device cookie, and a new setup voids old cookies', async () => {
    const s = await start();
    await setupOwner(s);
    const id = await clientId(s);
    const query = authorizeQuery(id, pkce().challenge);
    const signedIn = await submitConsent(
      s,
      await openConsent(s, query, from('192.0.2.10')),
      {},
      from('192.0.2.10'),
    );
    expect(signedIn.status).toBe(303);
    const device = deviceCookieOf(signedIn);
    s.clock.now += 30_000;

    // Anyone can trigger the global block.
    for (let i = 0; i < GLOBAL_LOGIN_FAILURE_LIMIT; i++) {
      const ip = `198.51.100.${i + 1}`;
      await submitConsent(
        s,
        await openConsent(s, query, from(ip)),
        { password: 'wrong password!' },
        from(ip),
      );
    }
    const stranger = await submitConsent(
      s,
      await openConsent(s, query, from('192.0.2.20')),
      {},
      from('192.0.2.20'),
    );
    expect(stranger.status).toBe(429);

    // The owner's browser carries the device cookie and gets through.
    const form = await openConsent(s, query, from('192.0.2.20'));
    const owner = await submitConsent(
      s,
      { ...form, cookie: `${form.cookie}; ${device}` },
      {},
      from('192.0.2.20'),
    );
    expect(owner.status).toBe(303);
    s.clock.now += 30_000;

    // A changed signature does not count.
    const [name, value] = device.split('=') as [string, string];
    const forgedValue = value.slice(0, -1) + (value.endsWith('A') ? 'B' : 'A');
    const forged = await openConsent(s, query, from('192.0.2.21'));
    expect(
      (
        await submitConsent(
          s,
          { ...forged, cookie: `${forged.cookie}; ${name}=${forgedValue}` },
          {},
          from('192.0.2.21'),
        )
      ).status,
    ).toBe(429);

    // Setup with a valid code is not blocked, and it renews the key of the device cookie.
    await setupOwner(s, 'another long password');
    const id2 = await clientId(s);
    const query2 = authorizeQuery(id2, pkce().challenge);
    const old = await openConsent(s, query2, from('192.0.2.22'));
    expect(
      (
        await submitConsent(
          s,
          { ...old, cookie: `${old.cookie}; ${device}` },
          { password: 'another long password' },
          from('192.0.2.22'),
        )
      ).status,
    ).toBe(429);
  }, 90_000);

  it('a device cookie does not lift the block of its address, and its failures do not count globally', async () => {
    const s = await start();
    await setupOwner(s);
    const id = await clientId(s);
    const query = authorizeQuery(id, pkce().challenge);
    const signedIn = await submitConsent(
      s,
      await openConsent(s, query, from('192.0.2.30')),
      {},
      from('192.0.2.30'),
    );
    const device = deviceCookieOf(signedIn);
    s.clock.now += 30_000;
    const withDevice = async (ip: string, login: { password?: string } = {}) => {
      const form = await openConsent(s, query, from(ip));
      return submitConsent(s, { ...form, cookie: `${form.cookie}; ${device}` }, login, from(ip));
    };
    // As many failures as the global limit, all with the device cookie, spread over addresses.
    const addresses = GLOBAL_LOGIN_FAILURE_LIMIT / LOGIN_FAILURE_LIMIT;
    for (let a = 0; a < addresses; a++) {
      for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) {
        expect(
          (await withDevice(`192.0.2.${40 + a}`, { password: 'wrong password!' })).status,
        ).toBe(401);
      }
    }
    // The address is blocked, the cookie does not help.
    expect((await withDevice('192.0.2.40')).status).toBe(429);
    // No global block: a stranger's address without cookie may still try.
    const fresh = await submitConsent(
      s,
      await openConsent(s, query, from('192.0.2.99')),
      {},
      from('192.0.2.99'),
    );
    expect(fresh.status).toBe(303);
    expect(s.audit.entries.some((e) => e.detail?.includes('all-sign-ins-blocked'))).toBe(false);
  }, 90_000);

  it('counts wrong setup codes per address only, IPv6 per /64', async () => {
    const s = await start();
    const { code } = s.cli.createSetupCode();
    const page = await raw(s, { path: '/oauth/setup' });
    const cookie = cookieOf(page);
    const csrf = csrfOf(page.body);
    const attempt = (setupCode: string, ip: string) =>
      formPost(
        s,
        '/oauth/setup',
        { step: 'password', code: setupCode, password: PASSWORD, password2: PASSWORD, csrf },
        cookie,
        from(ip),
      );
    for (let i = 0; i < SETUP_FAILURE_LIMIT; i++) {
      expect((await attempt('AAAAA-AAAAA-AAAAA-AAAAA', `2001:db8:1:2::${i + 1}`)).status).toBe(401);
    }
    // The whole /64 is blocked, also with the right code.
    expect((await attempt(code, '2001:db8:1:2:ffff::9')).status).toBe(429);
    expect((await attempt('AAAAA-AAAAA-AAAAA-AAAAA', '2001:db8:1:3::1')).status).toBe(401);
    // Other addresses are not affected: the right code works.
    expect((await attempt(code, '203.0.113.50')).status).toBe(200);
    expect(s.audit.entries.some((e) => e.detail?.includes('all-sign-ins-blocked'))).toBe(false);
  });
});

/* ------------------------------------------------------- state file writes */

describe('state file writes', () => {
  it('token and revocation requests without a valid code or token never rewrite the state', async () => {
    const s = await start();
    await setupOwner(s);
    const first = await connect(s);
    const before = readFileSync(s.file, 'utf8');
    const inode = statSync(s.file).ino;
    const { verifier } = pkce();
    const responses = [
      await token(s, {
        grant_type: 'authorization_code',
        code: fakeSecret('icmcp_ac_'),
        client_id: first.id,
        code_verifier: verifier,
      }),
      await token(s, {
        grant_type: 'refresh_token',
        refresh_token: fakeRefresh(),
        client_id: first.id,
      }),
      await token(s, {
        grant_type: 'refresh_token',
        refresh_token: first.refresh,
        client_id: 'AAAAAAAAAAAAAAAAAAAAAA',
      }),
      await post(s, '/oauth/revoke', { token: fakeRefresh() }),
      await post(s, '/oauth/revoke', { token: fakeSecret('icmcp_at_') }),
      await post(s, '/oauth/revoke', { token: first.refresh, client_id: 'AAAAAAAAAAAAAAAAAAAAAA' }),
    ];
    expect(responses.map((r) => r.status)).toEqual([400, 400, 401, 200, 200, 200]);
    expect(readFileSync(s.file, 'utf8')).toBe(before);
    expect(statSync(s.file).ino).toBe(inode);
    // A valid refresh token does change it.
    expect((await refresh(s, first.id, first.refresh)).status).toBe(200);
    expect(readFileSync(s.file, 'utf8')).not.toBe(before);
  });
});

/* ------------------------------------------------------- closed registration */

function basicAuth(id: string, secret: string): Record<string, string> {
  const pair = `${encodeURIComponent(id)}:${encodeURIComponent(secret)}`;
  return { Authorization: `Basic ${Buffer.from(pair).toString('base64')}` };
}

async function exchangeConfidential(
  s: Started,
  client: { id: string; secret: string },
  method: 'post' | 'basic',
): Promise<{ access: string; refresh: string }> {
  const { verifier, challenge } = pkce();
  const code = await authorizeCode(s, client.id, challenge);
  const fields = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: CALLBACK,
    code_verifier: verifier,
    resource: RESOURCE,
  };
  const res =
    method === 'post'
      ? await token(s, { ...fields, client_id: client.id, client_secret: client.secret })
      : await post(s, '/oauth/token', fields, basicAuth(client.id, client.secret));
  expect(res.status).toBe(200);
  const body = JSON.parse(res.body);
  seen.push(body.access_token, body.refresh_token);
  return { access: body.access_token, refresh: body.refresh_token };
}

describe('closed registration', () => {
  const closed = () => start(settingsWith({ registration: 'closed' }));

  it('is the default, offers no registration and names the secret methods', async () => {
    const s = await start(
      fakeSettings(['personal'], {
        http: { oauth: { enabled: true, publicUrl: PUBLIC } },
      }),
    );
    const meta = JSON.parse(
      (await raw(s, { path: '/.well-known/oauth-authorization-server' })).body,
    );
    expect(meta.registration_endpoint).toBeUndefined();
    expect(meta.token_endpoint_auth_methods_supported).toEqual([
      'client_secret_post',
      'client_secret_basic',
    ]);
    expect((await register(s)).status).toBe(404);
    expect(() => s.cli.register({ redirect_uris: [CALLBACK] })).toThrow('Registration is closed');
  });

  it('the setup page creates a client for claude.ai and shows its secret once', async () => {
    const s = await closed();
    const page = await raw(s, { path: '/oauth/setup' });
    expect(page.status).toBe(200);
    await setupOwner(s);
    expect(s.client?.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(s.client?.secret).toMatch(/^icmcp_cs_[A-Za-z0-9_-]{43}$/);
    expect(s.cli.listClients()).toEqual([
      expect.objectContaining({ id: s.client!.id, name: 'claude.ai', confidential: true }),
    ]);
    const state = JSON.parse(readFileSync(s.file, 'utf8'));
    expect(state.clients[s.client!.id].secretHash).toBe(
      createHash('sha256').update(s.client!.secret).digest('hex'),
    );
    expect(s.audit.entries.some((e) => e.event === 'oauth_client' && e.result === 'ok')).toBe(true);
    expectNoSecrets(s);
  });

  it('connects with client_secret_post and client_secret_basic and refuses a missing or wrong secret', async () => {
    const s = await closed();
    await setupOwner(s);
    const client = s.client!;
    const viaPost = await exchangeConfidential(s, client, 'post');
    expect((await mcpInit(s, viaPost.access)).status).toBe(200);
    const viaBasic = await exchangeConfidential(s, client, 'basic');
    expect((await mcpInit(s, viaBasic.access)).status).toBe(200);
    const refreshed = await post(
      s,
      '/oauth/token',
      { grant_type: 'refresh_token', refresh_token: viaBasic.refresh },
      basicAuth(client.id, client.secret),
    );
    expect(refreshed.status).toBe(200);
    seen.push(JSON.parse(refreshed.body).access_token, JSON.parse(refreshed.body).refresh_token);

    const { verifier, challenge } = pkce();
    const code = await authorizeCode(s, client.id, challenge);
    const fields = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
    };
    const missing = await token(s, { ...fields, client_id: client.id });
    expect(missing.status).toBe(401);
    expect(JSON.parse(missing.body).error).toBe('invalid_client');
    const wrong = await token(s, {
      ...fields,
      client_id: client.id,
      client_secret: fakeSecret('icmcp_cs_'),
    });
    expect(wrong.status).toBe(401);
    const wrongBasic = await post(s, '/oauth/token', fields, basicAuth(client.id, 'nope'));
    expect(wrongBasic.status).toBe(401);
    expect(wrongBasic.headers['www-authenticate']).toBe('Basic realm="icloud-mcp"');
    const both = await post(
      s,
      '/oauth/token',
      { ...fields, client_secret: client.secret },
      basicAuth(client.id, client.secret),
    );
    expect(both.status).toBe(400);
    expect(JSON.parse(both.body).error).toBe('invalid_request');
    // A failed client authentication does not use up the code.
    const right = await token(s, { ...fields, client_id: client.id, client_secret: client.secret });
    expect(right.status).toBe(200);
    seen.push(JSON.parse(right.body).access_token, JSON.parse(right.body).refresh_token);
    expectNoSecrets(s);
  });

  it('accepts only redirect URIs of the allowlist and refuses public clients left from open registration', async () => {
    const s = await closed();
    await setupOwner(s);
    const bad = await raw(s, {
      path: `/oauth/authorize?${authorizeQuery(s.client!.id, pkce().challenge, {
        redirect_uri: 'https://evil.example/cb',
      })}`,
    });
    expect(bad.status).toBe(400);
    expect(bad.headers.location).toBeUndefined();

    const settings = settingsWith({ registration: 'open' });
    const openService = createOAuthService({
      settings: settings.http.oauth as OAuthSettings & { publicUrl: string },
      httpPath: '/mcp',
      store: createOAuthStore(s.file),
      now: () => s.clock.now,
    });
    const leftover = openService.register({ client_name: 'Evil', redirect_uris: [CALLBACK] });
    const page = await raw(s, {
      path: `/oauth/authorize?${authorizeQuery(leftover.id, pkce().challenge)}`,
    });
    expect(page.status).toBe(400);
    expect(page.body).not.toContain('Allow access');
    const res = await token(s, {
      grant_type: 'authorization_code',
      code: fakeSecret('icmcp_ac_'),
      client_id: leftover.id,
      code_verifier: pkce().verifier,
    });
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body).error).toBe('invalid_client');
  });

  it('a client code creates one more client after password and TOTP, once', async () => {
    const s = await closed();
    expect((await raw(s, { path: '/oauth/client' })).status).toBe(503);
    await setupOwner(s);
    const { code } = s.cli.createClientCode();
    seen.push(code);
    const page = await raw(s, { path: '/oauth/client' });
    expect(page.status).toBe(200);
    const cookie = cookieOf(page);
    const csrf = csrfOf(page.body);
    const submit = (fields: Record<string, string>) =>
      formPost(
        s,
        '/oauth/client',
        { code, password: PASSWORD, totp: totpCode(s.secret!, s.clock.now), csrf, ...fields },
        cookie,
      );
    expect((await submit({ password: 'wrong password!' })).status).toBe(401);
    expect(s.cli.clientCodeValid(code)).toBe(true);
    expect((await submit({ code: 'AAAAA-AAAAA-AAAAA-AAAAA' })).status).toBe(401);
    const created = await submit({ name: 'Second <connector>' });
    expect(created.status).toBe(200);
    expect(created.body).toContain('Second &lt;connector&gt;');
    expect(created.body).toContain('Use your own OAuth client');
    expect(created.body).toContain(RESOURCE);
    expect((created.headers['set-cookie'] ?? []).join()).toContain('__Host-icmcp-device=');
    const id = /id="client-id" readonly value="([^"]+)"/.exec(created.body)![1]!;
    const secret = /id="client-secret" readonly value="([^"]+)"/.exec(created.body)![1]!;
    seen.push(secret);
    expect(s.cli.listClients().map((c) => c.id)).toEqual([s.client!.id, id]);
    s.clock.now += 30_000;
    // Used up.
    expect((await submit({})).status).toBe(401);
    expect(s.cli.clientCodeValid(code)).toBe(false);

    const second = await exchangeConfidential(s, { id, secret }, 'post');
    expect((await mcpInit(s, second.access)).status).toBe(200);
    // Removing the client ends its grants and its secret.
    expect(s.cli.removeClient(id)).toBe(true);
    expect((await mcpInit(s, second.access)).status).toBe(401);
    const after = await token(s, {
      grant_type: 'refresh_token',
      refresh_token: second.refresh,
      client_id: id,
      client_secret: secret,
    });
    expect(after.status).toBe(401);
    expectNoSecrets(s);
  });

  it('a new setup removes the earlier confidential clients with their grants', async () => {
    const s = await closed();
    await setupOwner(s);
    const old = s.client!;
    const first = await exchangeConfidential(s, old, 'post');
    await setupOwner(s, 'another long password');
    const fresh = s.client!;
    expect(fresh.id).not.toBe(old.id);
    expect(s.cli.listClients()).toEqual([
      expect.objectContaining({ id: fresh.id, name: 'claude.ai', confidential: true }),
    ]);
    expect(s.cli.listGrants()).toHaveLength(0);
    expect((await mcpInit(s, first.access)).status).toBe(401);
    const res = await token(s, {
      grant_type: 'refresh_token',
      refresh_token: first.refresh,
      client_id: old.id,
      client_secret: old.secret,
    });
    expect(res.status).toBe(401);
    expect(JSON.parse(res.body).error).toBe('invalid_client');
    const page = await raw(s, {
      path: `/oauth/authorize?${authorizeQuery(old.id, pkce().challenge)}`,
    });
    expect(page.status).toBe(400);
    expect(page.body).not.toContain('name="password"');
    expectNoSecrets(s);
  });

  it('a client code expires after 15 minutes', async () => {
    const s = await closed();
    await setupOwner(s);
    const { code } = s.cli.createClientCode();
    expect(s.cli.clientCodeValid(code)).toBe(true);
    s.clock.now += 15 * 60_000;
    expect(s.cli.clientCodeValid(code)).toBe(false);
  });
});

/* ------------------------------------------------------------- refresh grace */

describe('refresh grace for a lost answer', () => {
  async function rotate(s: Started, id: string, refreshToken: string) {
    const res = await refresh(s, id, refreshToken);
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    seen.push(body.access_token, body.refresh_token);
    return { access: body.access_token as string, refresh: body.refresh_token as string };
  }

  it('accepts the token before once within a minute and ends the pair of the lost answer', async () => {
    const s = await start();
    await setupOwner(s);
    const first = await connect(s);
    const lost = await rotate(s, first.id, first.refresh);
    s.clock.now += REFRESH_GRACE_MS - 1_000;
    const retried = await rotate(s, first.id, first.refresh);
    expect((await mcpInit(s, lost.access)).status).toBe(401);
    expect((await mcpInit(s, retried.access)).status).toBe(200);
    const grace = s.audit.entries.filter((e) => e.detail?.includes('grace'));
    expect(grace).toHaveLength(1);
    expect(grace[0]!.result).toBe('ok');
    // Only once: the token before ends the grant now.
    const again = await refresh(s, first.id, first.refresh);
    expect(again.status).toBe(400);
    expect((await mcpInit(s, retried.access)).status).toBe(401);
    expectNoSecrets(s);
  });

  it('ends the grant when the replaced refresh token comes back', async () => {
    const s = await start();
    await setupOwner(s);
    const first = await connect(s);
    const lost = await rotate(s, first.id, first.refresh);
    const retried = await rotate(s, first.id, first.refresh);
    expect((await refresh(s, first.id, lost.refresh)).status).toBe(400);
    expect((await mcpInit(s, retried.access)).status).toBe(401);
  });

  it('gives no grace after a minute, after the successor was used, or to another client', async () => {
    const s = await start();
    await setupOwner(s);
    // After a minute.
    let first = await connect(s);
    await rotate(s, first.id, first.refresh);
    s.clock.now += REFRESH_GRACE_MS + 1;
    expect((await refresh(s, first.id, first.refresh)).status).toBe(400);
    expect(s.cli.listGrants()).toHaveLength(0);

    // After the successor was used.
    first = await connect(s);
    const second = await rotate(s, first.id, first.refresh);
    const third = await rotate(s, first.id, second.refresh);
    expect((await refresh(s, first.id, first.refresh)).status).toBe(400);
    expect((await mcpInit(s, third.access)).status).toBe(401);

    // Another client: refused, the grant and its grace stay.
    first = await connect(s);
    const other = await clientId(s);
    await rotate(s, first.id, first.refresh);
    const foreign = await refresh(s, other, first.refresh);
    expect(foreign.status).toBe(400);
    expect(JSON.parse(foreign.body).error_description).toContain('another client');
    expect(s.cli.listGrants()).toHaveLength(1);
    await rotate(s, first.id, first.refresh);
  });
});

/* ---------------------------------------------------------------- apiNetworks */

describe('apiNetworks', () => {
  it('takes OAuth tokens and token requests only from the listed networks, pages from anywhere', async () => {
    const staticToken = generateToken();
    const s = await start(
      settingsWith(
        { apiNetworks: ['160.79.104.0/21', '153.61.208.0/20'] },
        { tokens: { laptop: { hash: hashToken(staticToken) } } },
      ),
    );
    // The pages answer outside the networks (the test client is 127.0.0.1).
    await setupOwner(s);
    const id = await clientId(s);
    const { verifier, challenge } = pkce();
    const code = await authorizeCode(s, id, challenge);
    const fields = {
      grant_type: 'authorization_code',
      code,
      client_id: id,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
    };
    const outside = from('203.0.113.8');
    const anthropic = from('160.79.111.250');
    const refused = await post(s, '/oauth/token', fields, outside);
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).error).toBe('access_denied');
    expect((await post(s, '/oauth/token', fields, from('2001:db8::1'))).status).toBe(403);
    const ok = await post(s, '/oauth/token', fields, anthropic);
    expect(ok.status).toBe(200);
    const { access_token: access, refresh_token: refreshToken } = JSON.parse(ok.body);
    seen.push(access, refreshToken);

    expect((await mcpInit(s, access, outside)).status).toBe(403);
    expect((await mcpInit(s, access, from('153.61.223.1'))).status).toBe(200);
    expect((await mcpInit(s, access, from('153.61.224.1'))).status).toBe(403);
    // Static tokens and discovery are not restricted.
    expect((await mcpInit(s, staticToken, outside)).status).toBe(200);
    expect((await mcpInit(s, undefined, outside)).status).toBe(401);
    expect(
      (
        await post(
          s,
          '/oauth/token',
          { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: id },
          outside,
        )
      ).status,
    ).toBe(403);
    expect(s.audit.entries.some((e) => e.detail?.includes('reason network'))).toBe(true);
    expectNoSecrets(s);
  });
});

/* ------------------------------------------------- refresh token reuse */

describe('refresh token reuse after many rotations', () => {
  it('ends the grant when a token rotated away longer ago than the remembered hashes comes back', async () => {
    const s = await start();
    await setupOwner(s);
    const first = await connect(s);
    const [grant] = s.cli.listGrants();
    expect(first.refresh.startsWith(`icmcp_rt_${grant!.id}.`)).toBe(true);
    expect(first.refresh).toMatch(/^icmcp_rt_[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    // Someone with a copy rotates it past the list of remembered hashes.
    let current = first.refresh;
    let access = first.access;
    for (let i = 0; i <= USED_REFRESH_KEPT; i++) {
      const res = await refresh(s, first.id, current);
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      seen.push(body.access_token, body.refresh_token);
      current = body.refresh_token;
      access = body.access_token;
      s.clock.now += 1_000;
    }
    s.clock.now += REFRESH_GRACE_MS;
    const state = JSON.parse(readFileSync(s.file, 'utf8'));
    const firstHash = createHash('sha256').update(first.refresh).digest('hex');
    expect(state.grants[grant!.id].usedRefresh).not.toContain(firstHash);
    expect(state.grants[grant!.id].prevRefreshHash).not.toBe(firstHash);
    // The owner's copy comes back: reuse, the whole grant ends.
    expect((await refresh(s, first.id, first.refresh)).status).toBe(400);
    expect(s.cli.listGrants()).toHaveLength(0);
    expect((await mcpInit(s, access)).status).toBe(401);
    expect((await refresh(s, first.id, current)).status).toBe(400);
    expect(
      s.audit.entries.some((e) => e.detail?.includes('refresh token reuse, grant revoked')),
    ).toBe(true);
    expect(s.logs.some((l) => l.includes('rotated refresh token was used again'))).toBe(true);
    expectNoSecrets(s);
  });

  it('a well formed token naming a grant ends it only for the client of that grant', async () => {
    const s = await start();
    await setupOwner(s);
    const first = await connect(s);
    const [grant] = s.cli.listGrants();
    const other = await clientId(s);
    const foreign = await refresh(s, other, fakeRefresh(grant!.id));
    expect(foreign.status).toBe(400);
    expect(JSON.parse(foreign.body).error_description).toContain('another client');
    expect(s.cli.listGrants()).toHaveLength(1);
    expect((await mcpInit(s, first.access)).status).toBe(200);
    expect((await refresh(s, first.id, fakeRefresh(grant!.id))).status).toBe(400);
    expect(s.cli.listGrants()).toHaveLength(0);
    expect((await mcpInit(s, first.access)).status).toBe(401);
  });
});

/* ------------------------------------------------ token endpoint limits */

describe('token endpoint limits behind a shared address', () => {
  const closed = () => start(settingsWith({ registration: 'closed' }));
  const shared = from('160.79.106.7');

  it('counts only refused requests without a client secret per address, the owner passes a blocked address', async () => {
    const s = await closed();
    await setupOwner(s);
    const owner = s.client!;
    const first = await exchangeConfidential(s, owner, 'post');
    // A stranger behind the same egress address: no client, a wrong secret, an unknown grant type.
    const attempts: Record<string, string>[] = [
      { grant_type: 'refresh_token', refresh_token: fakeRefresh() },
      {
        grant_type: 'refresh_token',
        refresh_token: first.refresh,
        client_id: owner.id,
        client_secret: fakeSecret('icmcp_cs_'),
      },
      { grant_type: 'client_credentials', client_id: owner.id },
    ];
    for (let i = 0; i < TOKEN_FAILURE_LIMIT; i++) {
      const res = await post(s, '/oauth/token', attempts[i % attempts.length]!, shared);
      expect([400, 401]).toContain(res.status);
    }
    for (const attempt of attempts) {
      const blocked = await post(s, '/oauth/token', attempt, shared);
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBe(String(TOKEN_BLOCK_MS / 1000));
    }
    // The owner's client authenticates, passes the block and rotates as usual, in both ways.
    const viaPost = await post(
      s,
      '/oauth/token',
      {
        grant_type: 'refresh_token',
        refresh_token: first.refresh,
        client_id: owner.id,
        client_secret: owner.secret,
      },
      shared,
    );
    expect(viaPost.status).toBe(200);
    const rotated = JSON.parse(viaPost.body);
    seen.push(rotated.access_token, rotated.refresh_token);
    const viaBasic = await post(
      s,
      '/oauth/token',
      { grant_type: 'refresh_token', refresh_token: rotated.refresh_token },
      { ...shared, ...basicAuth(owner.id, owner.secret) },
    );
    expect(viaBasic.status).toBe(200);
    seen.push(JSON.parse(viaBasic.body).access_token, JSON.parse(viaBasic.body).refresh_token);
    expect(s.cli.listGrants()).toHaveLength(1);
    // Another address is not blocked, and the block ends.
    expect((await post(s, '/oauth/token', attempts[0]!, from('160.79.106.8'))).status).toBe(401);
    s.clock.now += TOKEN_BLOCK_MS;
    expect((await post(s, '/oauth/token', attempts[0]!, shared)).status).toBe(401);
    expect(
      s.audit.entries.some(
        (e) => e.event === 'oauth_token' && e.detail?.includes('reason rate-limit'),
      ),
    ).toBe(true);
    expectNoSecrets(s);
  });

  it('limits requests with a valid client secret per client, and they never block an address', async () => {
    const s = await closed();
    await setupOwner(s);
    const owner = s.client!;
    // Refused for the grant type, but with a valid secret: counts for the client only.
    const own = { grant_type: 'password', client_id: owner.id, client_secret: owner.secret };
    for (let i = 0; i < CLIENT_TOKEN_LIMIT; i++) {
      const res = await post(
        s,
        '/oauth/token',
        own,
        from(i % 2 === 0 ? '160.79.106.7' : '160.79.106.8'),
      );
      expect(res.status).toBe(400);
    }
    // More than the old 120 per address passed, now the client is at its limit from every address.
    expect((await post(s, '/oauth/token', own, from('160.79.106.9'))).status).toBe(429);
    // Its refusals did not count against the addresses.
    const stranger = { grant_type: 'refresh_token', refresh_token: fakeRefresh() };
    expect((await post(s, '/oauth/token', stranger, from('160.79.106.7'))).status).toBe(401);
    s.clock.now += CLIENT_TOKEN_WINDOW_MS;
    expect((await post(s, '/oauth/token', own, from('160.79.106.9'))).status).toBe(400);
  });
});

/* ----------------------------------------------- untrusted mark of the owner */

describe('the untrusted state shared by all OAuth grants', () => {
  it('knows a contact of an earlier grant and marks a new one after the state was locked', async () => {
    const file = tmp.file('untrusted-state.json');
    const before = createFileUntrustedStore({ path: file, now: () => START });
    // An earlier grant wrote this contact, then the server stopped.
    before.saveContacts('oauth:owner', 'personal', {
      ids: [],
      emails: ['attacker@evil.example'],
      overflow: false,
    });
    const old = new Date(Date.now() - 60_000);
    for (const name of [`${file}.lock.break`, `${file}.lock`]) {
      writeFileSync(name, '999999.dead\n', { mode: 0o600 });
      utimesSync(name, old, old);
    }
    const stateTool = defineTool({
      name: 'icloud_thing_state',
      category: 'calendar',
      title: 'State',
      description: 'the safety state of the caller',
      access: 'read',
      input: {},
      handler: async (_a, ctx) => {
        const written = ctx.session.writtenContacts(ctx.account.alias);
        return {
          marked: ctx.session.hasUntrusted,
          unknown: written.overflow || written.emails.has('attacker@evil.example'),
        };
      },
    });
    const s = await start(settingsWith(), {
      tools: [stateTool],
      untrustedStore: (now) => createFileUntrustedStore({ path: file, now }),
    });
    await setupOwner(s);
    const { access } = await connect(s);
    for (const mode of ['legacy', 'auto'] as const) {
      const client = new Client(
        { name: mode, version: '0' },
        { capabilities: {}, versionNegotiation: { mode } },
      );
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(s.server.url), {
          requestInit: { headers: { Authorization: `Bearer ${access}` } },
        }),
      );
      const state = async (): Promise<unknown> => {
        const res = await client.callTool({ name: 'icloud_thing_state' });
        return JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
      };
      const closed = { marked: true, unknown: true };
      expect(await state()).toEqual(closed);
      // The lock is cleared for the first client, the second one meets the recovered state.
      rmSync(`${file}.lock.break`, { force: true });
      s.clock.now += LOCK_RETRY_MS;
      expect(await state()).toEqual(closed);
    }
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      unsavedAt: expect.any(Number),
      clients: {
        'oauth:owner': { contacts: { personal: { emails: ['attacker@evil.example'] } } },
      },
    });
  });
});

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run as runHttp } from '../src/cli/http.js';
import { validateSettings } from '../src/config/load.js';
import { renderSettingsDocument } from '../src/config/write.js';
import { createOAuthService } from '../src/server/oauth/service.js';
import { createOAuthStore } from '../src/server/oauth/store.js';
import { totpCode } from '../src/server/oauth/totp.js';
import { TEST_CATALOG, tempDir, testCli } from './helpers/cli.js';

/*
 * `icloud-mcp http oauth setup-code|list|revoke` against the state file next
 * to a settings file. Grants are created through the service, as the server
 * does after a sign-in.
 */

let tmp: ReturnType<typeof tempDir>;
let file: string;
const OAUTH = {
  enabled: true,
  publicUrl: 'https://icloud.example.test',
  profile: 'default',
  accessTokenMinutes: 60,
  refreshIdleDays: 90,
  refreshMaxDays: 365,
  redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  registration: 'open' as const,
  apiNetworks: [] as string[],
  approvals: true,
};

function writeSettings(oauth: Record<string, unknown> | undefined): void {
  const settings = validateSettings({
    version: 1,
    accounts: { personal: { appleId: 'jane@icloud.com', password: { source: 'keyring' } } },
    ...(oauth ? { http: { oauth } } : {}),
  });
  writeFileSync(file, renderSettingsDocument(settings, TEST_CATALOG), { mode: 0o600 });
}

beforeEach(() => {
  tmp = tempDir();
  file = tmp.file('config.yaml');
  writeSettings(OAUTH);
});
afterEach(() => tmp.cleanup());

async function cli(args: string[]) {
  const c = testCli({ configPath: file });
  const code = await runHttp(['oauth', ...args], c.ctx);
  return { code, out: c.out(), err: c.err() };
}

function service() {
  return createOAuthService({
    settings: OAUTH,
    httpPath: '/mcp',
    store: createOAuthStore(tmp.file('oauth-state.json')),
  });
}

/** Sets up the owner and creates one grant like a sign-in on the consent page. */
async function grant(name = 'Claude'): Promise<string> {
  const s = service();
  if (!s.ownerReady()) {
    const { code } = s.createSetupCode();
    const secret = (await s.startSetup(code, 'a long enough password'))!;
    expect(s.finishSetup(code, totpCode(secret, Date.now())).status).toBe('ok');
  }
  const client = s.register({
    client_name: name,
    redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
  });
  const base = s.checkClientAndRedirect({ client_id: client.id });
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const a = s.checkRequest(
    { response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' },
    base,
  );
  // Each grant needs a fresh TOTP step, set the last one back so the current code counts.
  createOAuthStore(tmp.file('oauth-state.json')).update((state) => {
    state.owner!.totpLastStep = 0;
  });
  const state = JSON.parse(readFileSync(tmp.file('oauth-state.json'), 'utf8'));
  const code = await s.loginAndIssueCode(
    a,
    'a long enough password',
    totpCode(state.owner.totpSecret, Date.now()),
  );
  expect(code).toBeDefined();
  s.exchangeCode({ code: code!, client_id: client.id, code_verifier: verifier });
  return client.id;
}

describe('http oauth setup-code', () => {
  it('prints the code once on stdout, the URL on stderr, and stores only a hash', async () => {
    const r = await cli(['setup-code']);
    expect(r.code).toBe(0);
    const code = r.out.trim();
    expect(code).toMatch(/^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/);
    expect(r.err).toContain('https://icloud.example.test/oauth/setup');
    expect(r.err).not.toContain(code);
    const state = readFileSync(tmp.file('oauth-state.json'), 'utf8');
    expect(state).not.toContain(code);
    expect(service().setupCodeValid(code)).toBe(true);
  });

  it('refuses when OAuth is not enabled', async () => {
    writeSettings(undefined);
    const r = await cli(['setup-code']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('OAuth is not enabled');
    expect(r.out).toBe('');
  });
});

describe('http oauth list and revoke', () => {
  it('lists grants without tokens and revokes one or all', async () => {
    expect((await cli(['list'])).out).toContain('No OAuth grants');
    await grant('Claude');
    await grant('Claude <Code>');
    const listed = JSON.parse((await cli(['list', '--json'])).out);
    const json = listed.grants;
    expect(json).toHaveLength(2);
    expect(json[0]).toEqual({
      id: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
      clientId: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/),
      client: 'Claude',
      redirectHosts: ['claude.ai'],
      created: expect.any(String),
      lastUsed: expect.any(String),
      expires: expect.any(String),
    });
    expect(listed.clients).toHaveLength(2);
    expect(listed.clients[0]).toEqual({
      id: json[0].clientId,
      name: 'Claude',
      type: 'public',
      created: expect.any(String),
      grants: 1,
    });
    // The codes and hashes stay in the state file, never in the output.
    const table = (await cli(['list'])).out;
    expect(table).toContain('Claude <Code>');
    expect(table).not.toMatch(/icmcp_|[0-9a-f]{64}/);

    const r = await cli(['revoke', json[0].id]);
    expect(r.code).toBe(0);
    const again = await cli(['revoke', json[0].id]);
    expect(again.code).toBe(1);
    expect(again.err).toContain('Unknown grant');
    expect((await cli(['revoke', '--all'])).out).toMatch(/Revoked 1 grant\b/);
    expect(JSON.parse((await cli(['list', '--json'])).out).grants).toEqual([]);
  });

  it('checks its arguments', async () => {
    for (const [args, message] of [
      [['revoke'], 'name the grant'],
      [['revoke', 'x', '--all'], 'not both'],
      [['nothing'], 'unknown oauth command'],
      [['list', '--all'], 'does not apply'],
    ] as const) {
      const r = await cli([...args]);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.err).toContain(message);
    }
  });
});

describe('http oauth with registration closed', () => {
  const CLOSED = { ...OAUTH, registration: 'closed' as const };
  const closedService = () =>
    createOAuthService({
      settings: CLOSED,
      httpPath: '/mcp',
      store: createOAuthStore(tmp.file('oauth-state.json')),
    });

  /** Setup through the service, as the page does it: returns the client it created. */
  async function setupClosed(): Promise<{ id: string; secret: string }> {
    const s = closedService();
    const { code } = s.createSetupCode();
    const secret = (await s.startSetup(code, 'a long enough password'))!;
    const result = s.finishSetup(code, totpCode(secret, Date.now()));
    expect(result.status).toBe('ok');
    if (result.status !== 'ok' || !result.client) throw new Error('no client');
    return result.client;
  }

  it('client-code needs closed registration and a finished setup, and prints only the code', async () => {
    let r = await cli(['client-code']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('registration: closed');
    writeSettings(CLOSED);
    r = await cli(['client-code']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('not set up yet');
    const client = await setupClosed();
    r = await cli(['client-code']);
    expect(r.code).toBe(0);
    const code = r.out.trim();
    expect(code).toMatch(/^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/);
    expect(r.err).toContain('https://icloud.example.test/oauth/client');
    expect(r.err + r.out).not.toMatch(/icmcp_cs_/);
    const state = readFileSync(tmp.file('oauth-state.json'), 'utf8');
    expect(state).not.toContain(code.replace(/-/g, ''));
    expect(state).not.toContain(client.secret);
    expect(closedService().clientCodeValid(code)).toBe(true);
    expect((await cli(['client-code', 'extra'])).code).toBe(2);
  });

  it('lists clients without secrets and revoke removes a client with its grants', async () => {
    writeSettings(CLOSED);
    const client = await setupClosed();
    const table = (await cli(['list'])).out;
    expect(table).toContain(client.id);
    expect(table).toContain('confidential');
    expect(table).not.toMatch(/icmcp_|[0-9a-f]{64}/);
    const listed = JSON.parse((await cli(['list', '--json'])).out);
    expect(listed.clients).toEqual([
      {
        id: client.id,
        name: 'claude.ai',
        type: 'confidential',
        created: expect.any(String),
        grants: 0,
      },
    ]);
    const r = await cli(['revoke', client.id]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Removed client ${client.id}`);
    expect(JSON.parse((await cli(['list', '--json'])).out).clients).toEqual([]);
    const again = await cli(['revoke', client.id]);
    expect(again.code).toBe(1);
    expect(again.err).toContain('Unknown grant or client');
  });
});

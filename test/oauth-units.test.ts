import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { chmodSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { settingsSchema } from '../src/config/schema.js';
import { addressKey, ipBytes, networkContains, parseCidr } from '../src/server/ip.js';
import { hashPassword, verifyPassword } from '../src/server/oauth/password.js';
import { qrSvg } from '../src/server/oauth/qr.js';
import { basicCredentials } from '../src/server/oauth/routes.js';
import {
  DEFAULT_REDIRECT_URIS,
  matchesRegistered,
  parseRedirectPattern,
  redirectAllowed,
  redirectPatterns,
} from '../src/server/oauth/redirects.js';
import { cleanClientName, checkScope, createOAuthService } from '../src/server/oauth/service.js';
import { createOAuthStore, OAuthStateError } from '../src/server/oauth/store.js';
import {
  base32Decode,
  base32Encode,
  hotp,
  otpauthUri,
  totpCode,
  verifyTotp,
} from '../src/server/oauth/totp.js';
import { tempDir } from './helpers/cli.js';

describe('TOTP', () => {
  // RFC 6238 appendix B, SHA-1, 8 digits, secret "12345678901234567890".
  const secret = Buffer.from('12345678901234567890', 'ascii');
  it('matches the RFC 6238 test vectors', () => {
    expect(hotp(secret, Math.floor(59 / 30), 8)).toBe('94287082');
    expect(hotp(secret, Math.floor(1111111109 / 30), 8)).toBe('07081804');
    expect(hotp(secret, Math.floor(1234567890 / 30), 8)).toBe('89005924');
    expect(hotp(secret, Math.floor(20000000000 / 30), 8)).toBe('65353130');
  });

  it('round trips base32 and refuses other characters', () => {
    const b32 = base32Encode(secret);
    expect(b32).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(b32)?.equals(secret)).toBe(true);
    expect(base32Decode('0189')).toBeUndefined();
  });

  it('accepts one step either way and never a step at or before the last one', () => {
    const b32 = base32Encode(secret);
    const now = 1_800_000_000_000;
    const code = totpCode(b32, now);
    const step = Math.floor(now / 30_000);
    expect(verifyTotp(b32, code, now, undefined)).toBe(step);
    expect(verifyTotp(b32, code, now + 30_000, undefined)).toBe(step);
    expect(verifyTotp(b32, code, now + 60_000, undefined)).toBeUndefined();
    expect(verifyTotp(b32, code, now, step)).toBeUndefined();
    expect(verifyTotp(b32, code, now, step - 1)).toBe(step);
    expect(verifyTotp(b32, '12345', now, undefined)).toBeUndefined();
    expect(verifyTotp(b32, 'abcdef', now, undefined)).toBeUndefined();
  });

  it('builds an otpauth URI with issuer and label', () => {
    const uri = otpauthUri('iCloud MCP', 'icloud.example.test', 'ABCDEFGHIJKLMNOP');
    expect(uri).toMatch(/^otpauth:\/\/totp\/iCloud%20MCP:icloud\.example\.test\?/);
    const params = new URL(uri).searchParams;
    expect(params.get('secret')).toBe('ABCDEFGHIJKLMNOP');
    expect(params.get('digits')).toBe('6');
    expect(params.get('period')).toBe('30');
  });

  it('renders the QR code as inline SVG without external references', () => {
    const svg = qrSvg('otpauth://totp/x?secret=ABC', 'QR "code" <x>');
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).not.toMatch(/href|<script|<image/);
    expect(svg).toContain('aria-label="QR code x"');
  });
});

describe('password', () => {
  it('hashes with scrypt and verifies', async () => {
    const stored = await hashPassword('correct horse battery staple');
    expect(stored).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(await verifyPassword('correct horse battery staple', stored)).toBe(true);
    expect(await verifyPassword('correct horse battery stapl', stored)).toBe(false);
    expect(await verifyPassword('x', 'scrypt$3$8$1$aa$bb')).toBe(false);
    expect(await verifyPassword('x', 'plain')).toBe(false);
  });
});

describe('redirect allowlist', () => {
  const defaults = redirectPatterns(DEFAULT_REDIRECT_URIS);

  it('allows exactly the claude.ai and claude.com callbacks by default', () => {
    expect(redirectAllowed(defaults, 'https://claude.ai/api/mcp/auth_callback')).toBe(true);
    expect(redirectAllowed(defaults, 'https://claude.com/api/mcp/auth_callback')).toBe(true);
    for (const uri of [
      'https://claude.ai/api/mcp/auth_callback/',
      'https://claude.ai:8443/api/mcp/auth_callback',
      'https://claude.ai/api/mcp/auth_callback#x',
      'https://user@claude.ai/api/mcp/auth_callback',
      'https://claude.ai.evil.example/api/mcp/auth_callback',
      'http://localhost:1234/callback',
      'javascript:alert(1)',
    ]) {
      expect(redirectAllowed(defaults, uri), uri).toBe(false);
    }
  });

  it('loopback entries ignore the port and may allow any path', () => {
    const loop = redirectPatterns(['http://localhost/*', 'http://127.0.0.1/callback']);
    expect(redirectAllowed(loop, 'http://localhost:33418/anything')).toBe(true);
    expect(redirectAllowed(loop, 'http://127.0.0.1:5/callback')).toBe(true);
    expect(redirectAllowed(loop, 'http://127.0.0.1:5/other')).toBe(false);
    expect(redirectAllowed(loop, 'http://[::1]:5/callback')).toBe(false);
  });

  it('refuses bad entries', () => {
    expect(typeof parseRedirectPattern('https://example.com/*')).toBe('string');
    expect(typeof parseRedirectPattern('http://example.com/cb')).toBe('string');
    expect(typeof parseRedirectPattern('https://example.com/cb?x=1')).toBe('string');
    expect(typeof parseRedirectPattern('https://example.com/cb')).toBe('object');
  });

  it('matches a registered loopback URI on any port, others exactly', () => {
    expect(matchesRegistered('http://localhost:1/cb', 'http://localhost:2/cb')).toBe(true);
    expect(matchesRegistered('http://localhost:1/cb', 'http://localhost:2/other')).toBe(false);
    expect(matchesRegistered('https://claude.ai/a', 'https://claude.ai/a')).toBe(true);
    expect(matchesRegistered('https://claude.ai/a', 'https://claude.ai/b')).toBe(false);
  });
});

describe('client metadata', () => {
  it('cleans display names and scopes', () => {
    expect(cleanClientName('  Claude  ')).toBe('Claude');
    expect(cleanClientName('a\nb')).toBe('Unnamed client');
    expect(cleanClientName(`evil${String.fromCodePoint(0x202e)}gpj.exe`)).toBe('Unnamed client');
    expect(cleanClientName('x'.repeat(101))).toBe('Unnamed client');
    expect(cleanClientName(42)).toBe('Unnamed client');
    expect(checkScope(undefined)).toBe('icloud');
    expect(checkScope('offline_access')).toBe('icloud offline_access');
    expect(() => checkScope('admin')).toThrow();
  });
});

describe('state file', () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir();
  });
  afterEach(() => tmp.cleanup());

  const service = (file: string, now: () => number) =>
    createOAuthService({
      settings: {
        enabled: true,
        publicUrl: 'https://icloud.example.test',
        profile: 'default',
        accessTokenMinutes: 60,
        refreshIdleDays: 90,
        refreshMaxDays: 365,
        redirectUris: [...DEFAULT_REDIRECT_URIS],
        registration: 'open',
        apiNetworks: [],
        approvals: true,
      },
      httpPath: '/mcp',
      store: createOAuthStore(file),
      now,
    });

  it('stores the setup code as a hash in a file with mode 0600', () => {
    const file = tmp.file('oauth-state.json');
    const s = service(file, () => 1_800_000_000_000);
    const { code } = s.createSetupCode();
    expect(code).toMatch(/^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain(code);
    expect(text).not.toContain(code.replace(/-/g, ''));
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(s.setupCodeValid(code.toLowerCase().replace(/-/g, ' '))).toBe(true);
    expect(s.setupCodeValid('AAAAA-AAAAA-AAAAA-AAAAA')).toBe(false);
  });

  it('a newer setup code replaces the older one', () => {
    const s = service(tmp.file('oauth-state.json'), () => 1_800_000_000_000);
    const first = s.createSetupCode().code;
    const second = s.createSetupCode().code;
    expect(s.setupCodeValid(first)).toBe(false);
    expect(s.setupCodeValid(second)).toBe(true);
  });

  it('refuses a broken, foreign or linked file (fail closed)', () => {
    const file = tmp.file('oauth-state.json');
    writeFileSync(file, 'not json', { mode: 0o600 });
    expect(() => createOAuthStore(file).read()).toThrow(OAuthStateError);
    writeFileSync(file, JSON.stringify({ version: 1, clients: {}, codes: {}, grants: {}, x: 1 }));
    expect(() => createOAuthStore(file).read()).toThrow(OAuthStateError);
    if (process.platform !== 'win32') {
      writeFileSync(file, JSON.stringify({ version: 1, clients: {}, codes: {}, grants: {} }));
      chmodSync(file, 0o666);
      expect(() => createOAuthStore(file).read()).toThrow(/writable by group or others/);
      const link = tmp.file('linked.json');
      symlinkSync(file, link);
      expect(() => createOAuthStore(link).read()).toThrow(/symlink/);
    }
  });

  it('sees changes of another process at once', () => {
    const file = tmp.file('oauth-state.json');
    const a = createOAuthStore(file);
    const b = createOAuthStore(file);
    expect(Object.keys(a.read().clients)).toHaveLength(0);
    b.update((state) => {
      state.clients['A'.repeat(22)] = {
        name: 'x',
        redirectUris: ['https://claude.ai/x'],
        createdAt: 1,
      };
    });
    expect(Object.keys(a.read().clients)).toHaveLength(1);
  });

  it('an update that changes nothing writes nothing', () => {
    const file = tmp.file('oauth-state.json');
    const store = createOAuthStore(file);
    store.update((state) => {
      state.deviceKey = 'a'.repeat(64);
    });
    const inode = statSync(file).ino;
    const text = readFileSync(file, 'utf8');
    store.update((state) => {
      delete state.codes['b'.repeat(64)];
    });
    expect(statSync(file).ino).toBe(inode);
    expect(readFileSync(file, 'utf8')).toBe(text);
  });

  it('refuses unknown codes and tokens without the lock and without writing', () => {
    const file = tmp.file('oauth-state.json');
    const s = service(file, () => 1_800_000_000_000);
    const client = s.register({ redirect_uris: [DEFAULT_REDIRECT_URIS[0]] });
    const inode = statSync(file).ino;
    // Another process holds the lock: whoever takes it now waits and fails.
    writeFileSync(`${file}.lock`, `${process.pid}.held\n`, { mode: 0o600 });
    const fake = (prefix: string) => prefix + randomBytes(32).toString('base64url');
    // A well formed refresh token of a grant that does not exist.
    const fakeRefresh = () =>
      `icmcp_rt_${randomBytes(16).toString('base64url')}.${randomBytes(32).toString('base64url')}`;
    const started = Date.now();
    expect(() =>
      s.exchangeCode({
        code: fake('icmcp_ac_'),
        client_id: client.id,
        code_verifier: 'v'.repeat(43),
      }),
    ).toThrow('The code is invalid or expired.');
    expect(() => s.refresh({ refresh_token: fakeRefresh(), client_id: client.id })).toThrow(
      'The refresh token is invalid.',
    );
    expect(s.revoke({ token: fake('icmcp_at_') })).toBe(false);
    expect(s.revoke({ token: fakeRefresh(), client_id: client.id })).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(statSync(file).ino).toBe(inode);
    rmSync(`${file}.lock`);
  });

  it('revokeAll ends every grant and voids earlier device cookies, clients stay', () => {
    const file = tmp.file('oauth-state.json');
    const s = service(file, () => 1_800_000_000_000);
    const client = s.register({ redirect_uris: [DEFAULT_REDIRECT_URIS[0]] });
    const cookie = s.deviceToken();
    const keyBefore = JSON.parse(readFileSync(file, 'utf8')).deviceKey;
    expect(s.deviceTokenValid(cookie)).toBe(true);
    expect(s.revokeAll()).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8')).deviceKey).not.toBe(keyBefore);
    expect(s.deviceTokenValid(cookie)).toBe(false);
    expect(s.deviceTokenValid(s.deviceToken())).toBe(true);
    expect(s.client(client.id)).toBeDefined();
  });

  it('keeps client secrets as hashes and authenticates them in both ways', () => {
    const file = tmp.file('oauth-state.json');
    const s = createOAuthService({
      settings: {
        enabled: true,
        publicUrl: 'https://icloud.example.test',
        profile: 'default',
        accessTokenMinutes: 60,
        refreshIdleDays: 90,
        refreshMaxDays: 365,
        redirectUris: [...DEFAULT_REDIRECT_URIS],
        registration: 'closed',
        apiNetworks: [],
        approvals: true,
      },
      httpPath: '/mcp',
      store: createOAuthStore(file),
      now: () => 1_800_000_000_000,
    });
    expect(s.authorizationServerMetadata()).not.toHaveProperty('registration_endpoint');
    // A client code needs no owner to be created, the page asks for the sign-in.
    const { code } = s.createClientCode();
    expect(readFileSync(file, 'utf8')).not.toContain(code.replace(/-/g, ''));
    const store = createOAuthStore(file);
    const secret = 'icmcp_cs_' + randomBytes(32).toString('base64url');
    const id = 'C'.repeat(22);
    store.update((state) => {
      state.clients[id] = {
        name: 'claude.ai',
        redirectUris: [],
        createdAt: 1,
        secretHash: createHash('sha256').update(secret).digest('hex'),
      };
    });
    expect(readFileSync(file, 'utf8')).not.toContain(secret);
    expect(s.authenticateClient({ client_id: id, client_secret: secret }).id).toBe(id);
    expect(s.authenticateClient({}, { id, secret }).id).toBe(id);
    expect(() => s.authenticateClient({ client_id: id })).toThrow('Client authentication failed');
    expect(() =>
      s.authenticateClient({ client_id: id, client_secret: secret.slice(0, -1) + 'x' }),
    ).toThrow('Client authentication failed');
    expect(() => s.authenticateClient({ client_id: id }, { id: 'D'.repeat(22), secret })).toThrow(
      'Client authentication failed',
    );
    expect(() => s.authenticateClient({ client_secret: secret }, { id, secret })).toThrow(
      'one client authentication method',
    );
    expect(() =>
      s.authenticateClient({ client_id: 'E'.repeat(22), client_secret: secret }),
    ).toThrow('Client authentication failed');
    expect(s.client(id)?.confidential).toBe(true);
  });
});

describe('client address helpers', () => {
  it('parses IPv4 and IPv6 in every notation', () => {
    expect([...ipBytes('192.0.2.1')!]).toEqual([192, 0, 2, 1]);
    expect(ipBytes('::')).toEqual(new Uint8Array(16));
    expect(ipBytes('::1')![15]).toBe(1);
    const mapped = ipBytes('::ffff:192.0.2.1')!;
    expect([...mapped.slice(10)]).toEqual([0xff, 0xff, 192, 0, 2, 1]);
    expect(ipBytes('1:2:3:4:5:6:7:8')![15]).toBe(8);
    expect(ipBytes('2001:DB8::1%eth0')![1]).toBe(0x01);
    for (const bad of [':::', '1::2::3', '12345::', '1:2:3:4:5:6:7', 'x::1', '300.1.1.1', '']) {
      expect(ipBytes(bad), bad).toBeUndefined();
    }
  });

  it('counts IPv6 per /64 and IPv4 per address', () => {
    expect(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:0db8:0001:0002::1')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(addressKey('::1')).toBe('0:0:0:0::/64');
    expect(addressKey('203.0.113.5')).toBe('203.0.113.5');
    expect(addressKey('unknown')).toBe('unknown');
  });

  it('matches networks', () => {
    const v4 = parseCidr('160.79.104.0/21')!;
    expect(networkContains(v4, '160.79.104.0')).toBe(true);
    expect(networkContains(v4, '160.79.111.255')).toBe(true);
    expect(networkContains(v4, '160.79.112.0')).toBe(false);
    expect(networkContains(v4, '160.79.103.255')).toBe(false);
    expect(networkContains(v4, '2001:db8::1')).toBe(false);
    const v6 = parseCidr('2607:6bc0::/48')!;
    expect(networkContains(v6, '2607:6bc0:0:ffff::1')).toBe(true);
    expect(networkContains(v6, '2607:6bc0:1::1')).toBe(false);
    expect(networkContains(v6, '160.79.104.1')).toBe(false);
    expect(networkContains(parseCidr('192.0.2.7')!, '192.0.2.7')).toBe(true);
    expect(networkContains(parseCidr('192.0.2.7')!, '192.0.2.8')).toBe(false);
    expect(networkContains(parseCidr('0.0.0.0/0')!, '198.51.100.1')).toBe(true);
    for (const bad of [
      '10.0.0.0/33',
      '2001:db8::/129',
      '10.0.0.0/',
      '10.0.0.0/x',
      'fe80::1%eth0/64',
    ]) {
      expect(parseCidr(bad), bad).toBeUndefined();
    }
  });
});

describe('client_secret_basic', () => {
  const req = (authorization?: string) =>
    ({ headers: authorization === undefined ? {} : { authorization } }) as IncomingMessage;
  const b64 = (text: string) => Buffer.from(text).toString('base64');

  it('decodes form encoded id and secret and refuses malformed headers', () => {
    expect(basicCredentials(req())).toBeUndefined();
    expect(basicCredentials(req('Bearer x'))).toBeUndefined();
    expect(basicCredentials(req(`Basic ${b64('my%3Aid:a+b%2Bc')}`))).toEqual({
      id: 'my:id',
      secret: 'a b+c',
    });
    expect(basicCredentials(req(`basic ${b64('id:')}`))).toEqual({ id: 'id', secret: '' });
    for (const bad of [
      'Basic',
      'Basic !!!',
      `Basic ${b64('no-colon')}`,
      `Basic ${b64('a:%E0%A4%A')}`,
    ]) {
      expect(() => basicCredentials(req(bad)), bad).toThrow('Client authentication failed');
    }
  });
});

describe('settings schema for OAuth', () => {
  const base = (http: Record<string, unknown>, profiles: Record<string, unknown> = {}) => ({
    version: 1,
    http,
    profiles,
  });
  const ok = (input: unknown) => settingsSchema.safeParse(input).success;

  it('fills the defaults and normalizes publicUrl to its origin', () => {
    const s = settingsSchema.parse(
      base({ oauth: { enabled: true, publicUrl: 'https://ICLOUD.example.com/' } }),
    );
    expect(s.http.oauth).toEqual({
      enabled: true,
      publicUrl: 'https://icloud.example.com',
      profile: 'default',
      accessTokenMinutes: 60,
      refreshIdleDays: 90,
      refreshMaxDays: 365,
      redirectUris: [
        'https://claude.ai/api/mcp/auth_callback',
        'https://claude.com/api/mcp/auth_callback',
      ],
      registration: 'closed',
      apiNetworks: [],
      approvals: true,
    });
    expect(s.http.trustedProxies).toEqual([]);
  });

  it('validates publicUrl, profile, lifetimes, redirect URIs, proxies and the MCP path', () => {
    expect(ok(base({ oauth: { enabled: true } }))).toBe(false);
    expect(ok(base({ oauth: { enabled: false } }))).toBe(true);
    expect(ok(base({ oauth: { enabled: true, publicUrl: 'http://icloud.example.com' } }))).toBe(
      false,
    );
    expect(ok(base({ oauth: { enabled: true, publicUrl: 'https://icloud.example.com/x' } }))).toBe(
      false,
    );
    expect(
      ok(base({ oauth: { enabled: true, publicUrl: 'https://u:p@icloud.example.com' } })),
    ).toBe(false);
    expect(ok(base({ oauth: { enabled: true, publicUrl: 'http://127.0.0.1:7337' } }))).toBe(true);
    const url = 'https://icloud.example.com';
    expect(ok(base({ oauth: { enabled: true, publicUrl: url, profile: 'missing' } }))).toBe(false);
    expect(
      ok(
        base({ oauth: { enabled: true, publicUrl: url, profile: 'c' } }, { c: { readOnly: true } }),
      ),
    ).toBe(true);
    expect(
      ok(
        base({
          oauth: { enabled: true, publicUrl: url, refreshIdleDays: 400, refreshMaxDays: 365 },
        }),
      ),
    ).toBe(false);
    expect(ok(base({ oauth: { enabled: true, publicUrl: url, accessTokenMinutes: 1 } }))).toBe(
      false,
    );
    expect(ok(base({ oauth: { enabled: true, publicUrl: url, redirectUris: [] } }))).toBe(false);
    expect(
      ok(base({ oauth: { enabled: true, publicUrl: url, redirectUris: ['https://x.example/*'] } })),
    ).toBe(false);
    expect(
      ok(base({ oauth: { enabled: true, publicUrl: url, redirectUris: ['http://localhost/*'] } })),
    ).toBe(true);
    expect(ok(base({ oauth: { enabled: true, publicUrl: url, secret: 'x' } }))).toBe(false);
    expect(ok(base({ trustedProxies: ['192.0.2.182', '::1'] }))).toBe(true);
    expect(ok(base({ trustedProxies: ['192.0.2.0/24'] }))).toBe(false);
    expect(ok(base({ trustedProxies: ['proxy.example'] }))).toBe(false);
    expect(ok(base({ path: '/oauth/mcp', oauth: { enabled: true, publicUrl: url } }))).toBe(false);
    expect(ok(base({ oauth: { enabled: true, publicUrl: url, registration: 'open' } }))).toBe(true);
    expect(ok(base({ oauth: { enabled: true, publicUrl: url, registration: 'dynamic' } }))).toBe(
      false,
    );
    expect(
      ok(
        base({
          oauth: {
            enabled: true,
            publicUrl: url,
            apiNetworks: ['160.79.104.0/21', '153.61.208.0/20', '2607:6bc0::/48'],
          },
        }),
      ),
    ).toBe(true);
    for (const bad of ['160.79.104.0/33', 'anthropic', '160.79.104.0-160.79.111.255']) {
      expect(ok(base({ oauth: { enabled: true, publicUrl: url, apiNetworks: [bad] } })), bad).toBe(
        false,
      );
    }
  });
});

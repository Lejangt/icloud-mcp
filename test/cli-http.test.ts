import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run as runHttp } from '../src/cli/http.js';
import { parseSettingsText, validateSettings } from '../src/config/load.js';
import {
  addHttpTokenToDocument,
  removeHttpTokenFromDocument,
  renderSettingsDocument,
} from '../src/config/write.js';
import { hashToken, TOKEN_PATTERN } from '../src/server/http.js';
import { TEST_CATALOG, tempDir, testCli } from './helpers/cli.js';

let tmp: ReturnType<typeof tempDir>;
let file: string;

function text(): string {
  return readFileSync(file, 'utf8');
}

beforeEach(() => {
  tmp = tempDir();
  file = tmp.file('config.yaml');
  const settings = validateSettings({
    version: 1,
    accounts: { personal: { appleId: 'jane@icloud.com', password: { source: 'keyring' } } },
    profiles: { readonly: { readOnly: true } },
  });
  const rendered = renderSettingsDocument(settings, TEST_CATALOG).replace(
    /^version: 1$/m,
    'version: 1 # kept comment',
  );
  writeFileSync(file, rendered, { mode: 0o600 });
});
afterEach(() => tmp.cleanup());

async function add(args: string[]) {
  const cli = testCli({ configPath: file });
  const code = await runHttp(['token', 'add', ...args], cli.ctx);
  return { code, out: cli.out(), err: cli.err() };
}

describe('http token add', () => {
  it('prints the token once on stdout and stores only its hash', async () => {
    const before = text();
    const r = await add(['laptop', '--profile', 'readonly', '--expires', '2099-12-31']);
    expect(r.code).toBe(0);
    const token = r.out.trim();
    expect(token).toMatch(TOKEN_PATTERN);
    expect(r.err).toContain('cannot be shown again');
    expect(r.err).not.toContain(token);
    const after = text();
    expect(after).not.toContain(token);
    expect(after).not.toContain(token.slice(6));
    const expected = createHash('sha256').update(token).digest('hex');
    expect(after).toContain(`sha256:${expected}`);
    expect(after).toContain('# kept comment');
    expect(parseSettingsText(after).http.tokens.laptop).toEqual({
      hash: hashToken(token),
      profile: 'readonly',
      expires: '2099-12-31',
    });
    // Nothing else in the file changed.
    expect(after.split('\n').filter((l) => !before.includes(l))).toHaveLength(
      after.split('\n').length - before.split('\n').length,
    );
  });

  it('defaults to the profile default and two tokens differ', async () => {
    const a = await add(['a']);
    const b = await add(['b']);
    expect(a.out).not.toBe(b.out);
    const tokens = parseSettingsText(text()).http.tokens;
    expect(tokens.a).toEqual({ hash: hashToken(a.out.trim()), profile: 'default' });
    expect(tokens.b!.hash).not.toBe(tokens.a!.hash);
  });

  it('refuses unknown profiles, existing names, bad names and past dates without writing', async () => {
    await add(['laptop']);
    const before = text();
    const unknown = await add(['x', '--profile', 'nope']);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('Unknown profile "nope". Known profiles: default, readonly');
    const existing = await add(['laptop']);
    expect(existing.code).toBe(1);
    expect(existing.err).toContain('already exists');
    const badName = await add(['Bad Name']);
    expect(badName.code).toBe(2);
    const past = await add(['y', '--expires', '2020-01-01']);
    expect(past.code).toBe(2);
    expect(past.err).toContain('past');
    const badDate = await add(['y', '--expires', '2027-02-30']);
    expect(badDate.code).toBe(2);
    for (const r of [unknown, existing, badName, past, badDate]) expect(r.out).toBe('');
    expect(text()).toBe(before);
  });

  it('rejects options of other subcommands', async () => {
    const r = await add(['z', '--port', '1']);
    expect(r.code).toBe(2);
    expect(r.err).toContain('--port does not apply');
  });
});

describe('http token list and remove', () => {
  it('lists name, profile, expiry and expired state, never the hash', async () => {
    const a = await add(['laptop', '--profile', 'readonly', '--expires', '2099-01-01']);
    await add(['ci']);
    // An expired entry written by hand.
    writeFileSync(
      file,
      addHttpTokenToDocument(text(), 'old', {
        hash: `sha256:${'a'.repeat(64)}`,
        expires: '2020-01-01',
      }),
    );
    const cli = testCli({ configPath: file });
    expect(await runHttp(['token', 'list'], cli.ctx)).toBe(0);
    const out = cli.out();
    expect(out).toMatch(/laptop\s+readonly\s+2099-01-01\s+no/);
    expect(out).toMatch(/ci\s+default\s+never\s+no/);
    expect(out).toMatch(/old\s+default\s+2020-01-01\s+yes/);
    expect(out).not.toContain('sha256');
    expect(out).not.toContain(a.out.trim());

    const json = testCli({ configPath: file });
    expect(await runHttp(['token', 'list', '--json'], json.ctx)).toBe(0);
    const rows = JSON.parse(json.out()) as Array<Record<string, unknown>>;
    expect(rows).toContainEqual({
      name: 'old',
      profile: 'default',
      expires: '2020-01-01',
      expired: true,
    });
    expect(json.out()).not.toContain('sha256');
  });

  it('removes a token and refuses unknown names', async () => {
    await add(['laptop']);
    const cli = testCli({ configPath: file });
    expect(await runHttp(['token', 'remove', 'laptop'], cli.ctx)).toBe(0);
    expect(parseSettingsText(text()).http.tokens).toEqual({});
    expect(text()).toContain('# kept comment');
    const again = testCli({ configPath: file });
    expect(await runHttp(['token', 'remove', 'laptop'], again.ctx)).toBe(1);
    expect(again.err()).toContain('Unknown token "laptop"');
  });

  it('document helpers refuse duplicates and missing names', () => {
    const hash = `sha256:${'b'.repeat(64)}`;
    const once = addHttpTokenToDocument(text(), 't', { hash });
    expect(() => addHttpTokenToDocument(once, 't', { hash })).toThrow(/already exists/);
    expect(() => addHttpTokenToDocument(once, 'u', { hash: 'icmcp_plain' })).toThrow(/sha256/);
    expect(() => removeHttpTokenFromDocument(text(), 't')).toThrow(/not defined/);
  });
});

describe('http serve', () => {
  it('validates --host and --port', async () => {
    const port = testCli({ configPath: file });
    expect(await runHttp(['serve', '--port', '70000'], port.ctx)).toBe(2);
    const host = testCli({ configPath: file });
    expect(await runHttp(['serve', '--host', 'a/b'], host.ctx)).toBe(2);
  });

  it('starts, reports the address and stops on the signal', async () => {
    const r = await add(['laptop']);
    expect(r.code).toBe(0);
    const { cmdServe } = await import('../src/cli/http.js');
    const cli = testCli({ configPath: file, env: { ICLOUD_MCP_CONFIG: file } });
    const stop = new AbortController();
    const done = cmdServe(cli.ctx, { host: '127.0.0.1', port: 0 }, stop.signal);
    for (let i = 0; i < 100 && !cli.err().includes('ready on'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(cli.err()).toMatch(/ready on http:\/\/127\.0\.0\.1:\d+\/mcp/);
    stop.abort();
    expect(await done).toBe(0);
    expect(cli.err()).not.toContain(r.out.trim());
    const audit = readFileSync(tmp.file('audit.jsonl'), 'utf8');
    expect(audit).toContain('"event":"server_start"');
    expect(audit).toContain('"event":"server_stop"');
  });

  it('refuses to start without tokens', async () => {
    const cli = testCli({ configPath: file });
    expect(await runHttp(['serve', '--port', '1'], cli.ctx)).toBe(1);
    expect(cli.err()).toContain('http token add');
  });
});

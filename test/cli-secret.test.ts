import { readFileSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { looksLikeAppPassword, readFirstLine, run as runSecret } from '../src/cli/secret.js';
import { parseSettingsText, validateSettings } from '../src/config/load.js';
import { renderSettingsDocument } from '../src/config/write.js';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import { fakeKeyring, TEST_CATALOG, tempDir, testCli } from './helpers/cli.js';

const SECRET = 'abcd-efgh-ijkl-mnop';

let tmp: ReturnType<typeof tempDir>;
let file: string;

function current() {
  return parseSettingsText(readFileSync(file, 'utf8'));
}

beforeEach(() => {
  tmp = tempDir();
  file = tmp.file('config.yaml');
  const settings = validateSettings({
    version: 1,
    defaultAccount: 'personal',
    accounts: {
      personal: { appleId: 'jane@icloud.com', password: { source: 'keyring' } },
      work: {
        appleId: 'jd@example.com',
        password: { source: 'file', path: '/run/secrets/icloud' },
        mail: { address: 'jd@icloud.com' },
        readOnly: true,
      },
    },
  });
  writeFileSync(file, renderSettingsDocument(settings, TEST_CATALOG), { mode: 0o600 });
});
afterEach(() => {
  tmp.cleanup();
  clearRegisteredSecrets();
});

describe('secret set', () => {
  it('reads one line from stdin and stores it under service icloud-mcp and the alias', async () => {
    const cli = testCli({ configPath: file, stdin: `${SECRET}\nignored\n` });
    expect(await runSecret(['set', 'personal', '--stdin'], cli.ctx)).toBe(0);
    expect(cli.keyring.entries.get('icloud-mcp/personal')).toBe(SECRET);
    expect(cli.out()).not.toContain(SECRET);
    expect(cli.err()).not.toContain(SECRET);
    expect(cli.err()).not.toContain('warning');
  });

  it('warns when the value does not look like an app-specific password', async () => {
    const cli = testCli({ configPath: file, stdin: 'MyAppleIdPassword1!\n' });
    expect(await runSecret(['set', 'personal', '--stdin'], cli.ctx)).toBe(0);
    expect(cli.err()).toMatch(/does not look like an app-specific password/);
    expect(cli.err()).not.toContain('MyAppleIdPassword1!');
    expect(looksLikeAppPassword(SECRET)).toBe(true);
    expect(looksLikeAppPassword('ABCD-efgh-ijkl-mnop')).toBe(false);
  });

  it('switches another source to the keychain only with --use-keyring', async () => {
    const plain = testCli({ configPath: file, stdin: SECRET });
    expect(await runSecret(['set', 'work', '--stdin'], plain.ctx)).toBe(0);
    expect(current().accounts.work!.password).toEqual({
      source: 'file',
      path: '/run/secrets/icloud',
    });
    expect(plain.out()).toContain('--use-keyring');

    const cli = testCli({ configPath: file, stdin: `${SECRET}\r\n` });
    expect(await runSecret(['set', 'work', '--stdin', '--use-keyring'], cli.ctx)).toBe(0);
    expect(cli.keyring.entries.get('icloud-mcp/work')).toBe(SECRET);
    const work = current().accounts.work!;
    expect(work.password).toEqual({ source: 'keyring' });
    expect(work.readOnly).toBe(true);
    expect(work.mail.address).toBe('jd@icloud.com');
    expect(readFileSync(file, 'utf8')).not.toContain(SECRET);
  });

  it('never takes the password as an argument and does not echo it', async () => {
    const cli = testCli({ configPath: file });
    expect(await runSecret(['set', 'personal', SECRET], cli.ctx)).toBe(2);
    expect(cli.err()).not.toContain(SECRET);
    expect(cli.err()).toMatch(/no value argument/);
    expect(cli.keyring.entries.size).toBe(0);
  });

  it('refuses --stdin from a terminal and a missing terminal without --stdin', async () => {
    const tty = Object.assign(Readable.from([]), { isTTY: true });
    const cli = testCli({ configPath: file, stdin: tty });
    expect(await runSecret(['set', 'personal', '--stdin'], cli.ctx)).toBe(2);
    const noTty = testCli({ configPath: file });
    expect(await runSecret(['set', 'personal'], noTty.ctx)).toBe(2);
  });

  it('uses the hidden prompt in a terminal', async () => {
    const cli = testCli({ configPath: file, interactive: true, answers: [SECRET] });
    expect(await runSecret(['set', 'personal'], cli.ctx)).toBe(0);
    expect(cli.keyring.entries.get('icloud-mcp/personal')).toBe(SECRET);
    expect(cli.prompter.messages[0]).toMatch(/^password: App-specific password for personal/);
  });

  it('rejects empty or invalid input, unknown accounts and a missing keychain', async () => {
    const empty = testCli({ configPath: file, stdin: '\n' });
    expect(await runSecret(['set', 'personal', '--stdin'], empty.ctx)).toBe(1);
    expect(empty.err()).toMatch(/empty/);
    const spaced = testCli({ configPath: file, stdin: 'a b c d\n' });
    expect(await runSecret(['set', 'personal', '--stdin'], spaced.ctx)).toBe(1);
    const unknown = testCli({ configPath: file, stdin: SECRET });
    expect(await runSecret(['set', 'nope', '--stdin'], unknown.ctx)).toBe(1);
    expect(unknown.err()).toMatch(/Unknown account "nope". Known accounts: personal, work/);
    const noKeyring = testCli({ configPath: file, stdin: SECRET, keyring: fakeKeyring(false) });
    expect(await runSecret(['set', 'personal', '--stdin'], noKeyring.ctx)).toBe(1);
    expect(noKeyring.err()).toMatch(/keychain is not available/);
  });

  it('readFirstLine stops at the newline and limits the size', async () => {
    expect(await readFirstLine(Readable.from([Buffer.from('ab'), Buffer.from('c\nrest')]))).toBe(
      'abc',
    );
    await expect(readFirstLine(Readable.from([Buffer.alloc(5000, 0x61)]))).rejects.toThrow(/4 KiB/);
  });
});

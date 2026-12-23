import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { run as runAccount } from '../src/cli/account.js';
import { parseSettingsText, validateSettings } from '../src/config/load.js';
import { renderSettingsDocument } from '../src/config/write.js';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import { mockAccounts, tempDir, testCli, TEST_CATALOG } from './helpers/cli.js';
import { FakeMailSender, FakeMailStore } from './helpers/mail.js';
import { startMockDav, type MockDav } from './helpers/mock-dav.js';

const SECRET = 'mnop-qrst-uvwx-abcd';
const NEW_SECRET = 'efgh-ijkl-mnop-qrst';

let pki: TestPki;
let dav: MockDav;
let tmp: ReturnType<typeof tempDir>;
let file: string;

beforeAll(async () => {
  pki = createTestPki();
  dav = await startMockDav(pki.leaf);
  dav.addCalendar('work', { name: 'Work' });
});
afterAll(async () => {
  await dav.close();
  pki.cleanup();
});
beforeEach(() => {
  tmp = tempDir();
  file = tmp.file('config.yaml');
  const settings = validateSettings({
    version: 1,
    defaultAccount: 'personal',
    accounts: {
      personal: {
        appleId: 'jane@icloud.com',
        password: { source: 'keyring' },
        description: 'Home',
      },
      work: {
        appleId: 'jd@example.com',
        password: { source: 'env', name: 'WORK_PW' },
        mail: { address: 'jd@icloud.com' },
      },
    },
  });
  writeFileSync(file, renderSettingsDocument(settings, TEST_CATALOG), { mode: 0o600 });
});
afterEach(() => {
  tmp.cleanup();
  clearRegisteredSecrets();
});

function accounts() {
  return mockAccounts({
    davUrl: dav.url,
    caFile: pki.caFile,
    store: () => new FakeMailStore(),
    sender: () => new FakeMailSender(),
  });
}

const current = () => parseSettingsText(readFileSync(file, 'utf8'));

describe('account list', () => {
  it('shows accounts with the password source, never a value', async () => {
    const cli = testCli({ configPath: file, env: { WORK_PW: SECRET } });
    expect(await runAccount(['list'], cli.ctx)).toBe(0);
    expect(cli.out()).toMatch(
      /personal\s+jane@icloud.com\s+jane@icloud.com\s+yes \(global\)\s+keyring\s+yes/,
    );
    expect(cli.out()).toMatch(
      /work\s+jd@example.com\s+jd@icloud.com\s+yes \(global\)\s+env WORK_PW/,
    );
    expect(cli.out()).not.toContain(SECRET);

    const json = testCli({ configPath: file });
    expect(await runAccount(['list', '--json'], json.ctx)).toBe(0);
    const rows = JSON.parse(json.out()) as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.alias)).toEqual(['personal', 'work']);
    expect(rows[0]).toMatchObject({ password: 'keyring', default: true, description: 'Home' });
  });
});

describe('account test', () => {
  it('tests every service and exits 0 when all work', async () => {
    const cli = testCli({
      configPath: file,
      env: { WORK_PW: SECRET },
      createAccounts: accounts(),
    });
    expect(await runAccount(['test', 'work'], cli.ctx)).toBe(0);
    const out = cli.out();
    expect(out).toMatch(/ok\s+Password\s+read from env WORK_PW \(value not shown\)/);
    expect(out).toMatch(/ok\s+CalDAV/);
    expect(out).toMatch(/ok\s+CardDAV\s+login works, address book found/);
    expect(out).toMatch(/ok\s+IMAP\s+login works as jd@icloud.com/);
    expect(out).toMatch(/ok\s+SMTP/);
    expect(out).not.toContain(SECRET);
  });

  it('fails when the password cannot be read and skips the services', async () => {
    const cli = testCli({ configPath: file, env: {}, createAccounts: accounts() });
    expect(await runAccount(['test', 'work'], cli.ctx)).toBe(1);
    expect(cli.out()).toMatch(/FAIL\s+Password/);
    expect(cli.out()).toMatch(/skip\s+CalDAV\s+the password could not be read/);
  });

  it('warns when the value looks like an Apple ID password', async () => {
    const cli = testCli({
      configPath: file,
      env: { WORK_PW: 'Hunter2-Apple!' },
      createAccounts: accounts(),
    });
    expect(await runAccount(['test', 'work'], cli.ctx)).toBe(0);
    expect(cli.out()).toMatch(/warn\s+Password\s+This does not look like an app-specific password/);
    expect(cli.out()).not.toContain('Hunter2-Apple!');
  });

  it('refuses an unknown alias', async () => {
    const cli = testCli({ configPath: file });
    expect(await runAccount(['test', 'nope'], cli.ctx)).toBe(1);
    expect(cli.err()).toContain('Unknown account "nope". Known accounts: personal, work');
  });
});

describe('account remove', () => {
  it('needs --yes without a terminal and keeps the keychain entry by default', async () => {
    const batch = testCli({ configPath: file });
    expect(await runAccount(['remove', 'personal'], batch.ctx)).toBe(2);

    const cli = testCli({ configPath: file });
    cli.keyring.entries.set('icloud-mcp/personal', SECRET);
    expect(await runAccount(['remove', 'personal', '--yes'], cli.ctx)).toBe(0);
    expect(Object.keys(current().accounts)).toEqual(['work']);
    expect(current().defaultAccount).toBeUndefined();
    expect(cli.out()).toContain('defaultAccount was removed');
    expect(cli.out()).toContain('stays in the OS keychain');
    expect(cli.keyring.entries.has('icloud-mcp/personal')).toBe(true);
  });

  it('deletes the keychain entry with --delete-secret', async () => {
    const cli = testCli({ configPath: file });
    cli.keyring.entries.set('icloud-mcp/personal', SECRET);
    expect(await runAccount(['rm', 'personal', '--yes', '--delete-secret'], cli.ctx)).toBe(0);
    expect(cli.keyring.entries.has('icloud-mcp/personal')).toBe(false);
  });
});

describe('account remove with a shared keychain entry', () => {
  beforeEach(() => {
    const settings = validateSettings({
      version: 1,
      accounts: {
        personal: { appleId: 'jane@icloud.com', password: { source: 'keyring' } },
        shared: {
          appleId: 'jane@icloud.com',
          password: { source: 'keyring', account: 'personal' },
          readOnly: true,
        },
      },
    });
    writeFileSync(file, renderSettingsDocument(settings, TEST_CATALOG), { mode: 0o600 });
  });

  it('keeps the entry with --delete-secret while another account uses it', async () => {
    const cli = testCli({ configPath: file });
    cli.keyring.entries.set('icloud-mcp/personal', SECRET);
    expect(await runAccount(['rm', 'personal', '--yes', '--delete-secret'], cli.ctx)).toBe(0);
    expect(Object.keys(current().accounts)).toEqual(['shared']);
    expect(cli.keyring.entries.get('icloud-mcp/personal')).toBe(SECRET);
    expect(cli.out()).toContain('The keychain entry icloud-mcp/personal was kept');
    expect(cli.out()).toContain('"shared" still uses it');
  });

  it('keeps the entry when account edit moves one of its users to another source', async () => {
    const cli = testCli({
      configPath: file,
      interactive: true,
      env: { NEW_PW: NEW_SECRET },
      // No answer for a delete question: one would be taken as the next field and fail the edit.
      answers: ['secret', 'env', 'NEW_PW', 'save'],
    });
    cli.keyring.entries.set('icloud-mcp/personal', SECRET);
    expect(await runAccount(['edit', 'shared'], cli.ctx)).toBe(0);
    expect(current().accounts.shared!.password).toEqual({ source: 'env', name: 'NEW_PW' });
    expect(cli.keyring.entries.get('icloud-mcp/personal')).toBe(SECRET);
    const shown = cli.prompter.messages.join('\n');
    expect(shown).toContain('The keychain entry icloud-mcp/personal was kept');
    expect(shown).toContain('"personal" still uses it');
    expect(shown).not.toContain('Delete it?');
  });

  it('does not offer to delete it interactively', async () => {
    const cli = testCli({ configPath: file, interactive: true, answers: [true] });
    cli.keyring.entries.set('icloud-mcp/personal', SECRET);
    expect(await runAccount(['rm', 'shared'], cli.ctx)).toBe(0);
    expect(cli.keyring.entries.get('icloud-mcp/personal')).toBe(SECRET);
    expect(cli.out()).toContain('"personal" still uses it');
  });
});

describe('account edit and add', () => {
  it('replaces the password in the keychain and changes read-only', async () => {
    const cli = testCli({
      configPath: file,
      interactive: true,
      createAccounts: accounts(),
      answers: ['secret', 'keyring', NEW_SECRET, 'readOnly', true, 'test', 'save'],
    });
    cli.keyring.entries.set('icloud-mcp/personal', SECRET);
    expect(await runAccount(['edit', 'personal'], cli.ctx)).toBe(0);
    expect(cli.keyring.entries.get('icloud-mcp/personal')).toBe(NEW_SECRET);
    const personal = current().accounts.personal!;
    expect(personal.readOnly).toBe(true);
    expect(personal.password).toEqual({ source: 'keyring' });
    expect(personal.description).toBe('Home');
    const all = `${cli.out()}${cli.err()}${cli.prompter.messages.join('\n')}`;
    expect(all).toMatch(/ok\s+IMAP/);
    expect(all).not.toContain(NEW_SECRET);
    expect(readFileSync(file, 'utf8')).not.toContain(NEW_SECRET);
  });

  it('asks before deleting the old keychain entry when the source changes', async () => {
    const cli = testCli({
      configPath: file,
      interactive: true,
      env: { NEW_PW: NEW_SECRET },
      answers: ['secret', 'env', 'NEW_PW', 'save', true],
    });
    cli.keyring.entries.set('icloud-mcp/personal', SECRET);
    expect(await runAccount(['edit', 'personal'], cli.ctx)).toBe(0);
    expect(current().accounts.personal!.password).toEqual({ source: 'env', name: 'NEW_PW' });
    expect(cli.keyring.entries.has('icloud-mcp/personal')).toBe(false);
  });

  it('exits without saving on cancel', async () => {
    const before = readFileSync(file, 'utf8');
    const cli = testCli({
      configPath: file,
      interactive: true,
      answers: ['readOnly', true, 'cancel'],
    });
    expect(await runAccount(['edit', 'work'], cli.ctx)).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('adds an account interactively and refuses without a terminal', async () => {
    const batch = testCli({ configPath: file });
    expect(await runAccount(['add'], batch.ctx)).toBe(1);
    expect(batch.err()).toContain('needs an interactive terminal');

    const cli = testCli({
      configPath: file,
      interactive: true,
      createAccounts: accounts(),
      answers: ['kim@mac.com', 'kim@mac.com', 'kim', 'keyring', SECRET, '', false, false],
    });
    expect(await runAccount(['add'], cli.ctx)).toBe(0);
    const kim = current().accounts.kim!;
    expect(kim.appleId).toBe('kim@mac.com');
    expect(kim.readOnly).toBe(false);
    expect(current().defaultAccount).toBe('personal');
    expect(cli.keyring.entries.get('icloud-mcp/kim')).toBe(SECRET);
  });
});

import { chmodSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { messageIdOf } from '../src/cli/checks.js';
import { run as runDoctor } from '../src/cli/doctor.js';
import type { SettingsInput } from '../src/config/schema.js';
import { validateSettings } from '../src/config/load.js';
import { renderSettingsDocument } from '../src/config/write.js';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import { mockAccounts, tempDir, testCli, TEST_CATALOG } from './helpers/cli.js';
import { FakeMailSender, FakeMailStore } from './helpers/mail.js';
import { startMockDav, type MockDav } from './helpers/mock-dav.js';

const SECRET = 'qrst-uvwx-abcd-efgh';
const POSIX = process.platform !== 'win32';

let pki: TestPki;
let dav: MockDav;
let tmp: ReturnType<typeof tempDir>;
let file: string;
let store: FakeMailStore;

beforeAll(async () => {
  pki = createTestPki();
  dav = await startMockDav(pki.leaf);
});
afterAll(async () => {
  await dav.close();
  pki.cleanup();
});
beforeEach(() => {
  tmp = tempDir();
  if (POSIX) chmodSync(tmp.dir, 0o700);
  file = tmp.file('config.yaml');
  store = new FakeMailStore();
  dav.calendars.clear();
  dav.addCalendar('work', { name: 'Work' });
  dav.addCalendar('tasks', { name: 'Tasks', components: ['VTODO'] });
});
afterEach(() => {
  tmp.cleanup();
  clearRegisteredSecrets();
});

function write(extra: Partial<SettingsInput> = {}, account: Record<string, unknown> = {}): void {
  const settings = validateSettings({
    version: 1,
    accounts: {
      personal: {
        appleId: 'jane@icloud.com',
        password: { source: 'env', name: 'PERSONAL_PW' },
        ...account,
      },
    },
    ...extra,
  });
  writeFileSync(file, renderSettingsDocument(settings, TEST_CATALOG), { mode: 0o600 });
}

function doctor(env: NodeJS.ProcessEnv = { PERSONAL_PW: SECRET }) {
  return testCli({
    configPath: file,
    env,
    home: tmp.dir,
    createAccounts: mockAccounts({
      davUrl: dav.url,
      caFile: pki.caFile,
      store: () => store,
      sender: () => new FakeMailSender(),
    }),
  });
}

function sent(id: string): Buffer {
  return Buffer.from(
    `From: jane@icloud.com\r\nTo: bob@example.com\r\nSubject: hi\r\nMessage-ID:\r\n ${id}\r\n\r\nbody\r\n`,
  );
}

describe('doctor', () => {
  it('warns once about http.oauth.approvals, which has no effect any more', async () => {
    write({
      http: { oauth: { enabled: true, publicUrl: 'https://icloud.example.test', approvals: true } },
    });
    const t = doctor();
    expect(await runDoctor([], t.ctx)).toBe(0);
    expect(t.out().match(/http\.oauth\.approvals has no effect/g)).toHaveLength(1);
  });

  it('passes a healthy setup and never prints the password', async () => {
    write();
    store.add('Sent Messages', sent('<a@icloud.com>'));
    store.add('Sent Messages', sent('<b@icloud.com>'));
    const cli = doctor();
    expect(await runDoctor([], cli.ctx)).toBe(0);
    const out = cli.out();
    expect(out).toMatch(/ok\s+Settings\s+.*config\.yaml is valid/);
    if (POSIX) expect(out).toMatch(/ok\s+File trust/);
    expect(out).toMatch(/ok\s+Password\s+read from env PERSONAL_PW \(value not shown\)/);
    for (const svc of ['CalDAV', 'CardDAV', 'IMAP', 'SMTP']) {
      expect(out).toMatch(new RegExp(`ok\\s+${svc}\\s`));
    }
    expect(out).toMatch(/ok\s+Policy\s+every allowlist pattern matches something/);
    expect(out).toMatch(/ok\s+Reminders\s+1 reminder list/);
    expect(out).toMatch(/ok\s+Sent\s+no duplicates among the newest 2 messages/);
    expect(out).toMatch(/ok\s+Audit log\s+.*audit\.jsonl, created on the first server start/);
    expect(out).toMatch(/ok\s+Untrusted\s+.*untrusted-state\.json, created when/);
    expect(out).toMatch(/ok\s+Own drafts\s+.*own-drafts\.json, created with the first draft/);
    expect(out).toMatch(/skip\s+HTTP\s+no tokens/);
    expect(out).toContain('All checks passed');
    expect(out + cli.err()).not.toContain(SECRET);
  });

  it('reports duplicates in Sent, the new Reminders app and dead allowlist patterns', async () => {
    write(
      {},
      { calendars: { read: ['Work', 'Holidays*'] }, mailboxes: { write: ['Archive', 'Old/**'] } },
    );
    dav.calendars.clear();
    dav.addCalendar('work', { name: 'Work' });
    store.add('Sent Messages', sent('<same@icloud.com>'));
    store.add('Sent Messages', sent('<same@icloud.com>'));
    const cli = doctor();
    expect(await runDoctor(['personal'], cli.ctx)).toBe(0);
    const out = cli.out();
    expect(out).toMatch(/warn\s+Policy\s+calendars.read pattern "Holidays\*" matches no calendar/);
    expect(out).toMatch(/warn\s+Policy\s+mailboxes.write pattern "Old\/\*\*" matches no mailbox/);
    expect(out).not.toMatch(/pattern "Work"/);
    expect(out).toMatch(/warn\s+Reminders\s+no reminder lists \(VTODO\) found.*new Reminders/);
    expect(out).toMatch(
      /warn\s+Sent\s+1 message id appear more than once.*mail\.saveToSent: false/,
    );
  });

  it('warns about a value that is not an app-specific password, without showing it', async () => {
    write();
    const cli = doctor({ PERSONAL_PW: 'Correct-Horse-1' });
    expect(await runDoctor([], cli.ctx)).toBe(0);
    expect(cli.out()).toMatch(/warn\s+Password\s+This does not look like an app-specific password/);
    expect(cli.out()).not.toContain('Correct-Horse-1');
  });

  it('fails when the password cannot be read', async () => {
    write();
    const cli = doctor({});
    expect(await runDoctor([], cli.ctx)).toBe(1);
    expect(cli.out()).toMatch(/FAIL\s+Password\s+.*PERSONAL_PW/);
    expect(cli.out()).toMatch(/check(s)? failed/);
  });

  it.skipIf(!POSIX)('fails on a settings file others can write', async () => {
    write();
    chmodSync(file, 0o666);
    const cli = doctor();
    expect(await runDoctor([], cli.ctx)).toBe(1);
    expect(cli.out()).toMatch(
      /FAIL\s+File trust\s+Settings file .* is writable by group or others/,
    );
  });

  it('checks HTTP: plain HTTP on a public address and expired tokens', async () => {
    write({
      http: {
        host: '0.0.0.0',
        tokens: {
          old: { hash: `sha256:${'0'.repeat(64)}`, expires: '2020-01-31' },
          laptop: { hash: `sha256:${'1'.repeat(64)}` },
        },
      },
    } as Partial<SettingsInput>);
    const cli = doctor();
    expect(await runDoctor([], cli.ctx)).toBe(0);
    const out = cli.out();
    expect(out).toMatch(/ok\s+HTTP\s+2 tokens, bind 0\.0\.0\.0:7337\/mcp, TLS off/);
    expect(out).toMatch(/warn\s+HTTP\s+HTTP without TLS on 0\.0\.0\.0/);
    expect(out).toMatch(/warn\s+HTTP\s+expired token: old\./);
    expect(out).not.toMatch(/expired token.*laptop/);
  });

  it('checks untrusted-state.json without changing it', async () => {
    write();
    const state = tmp.file('untrusted-state.json');
    writeFileSync(
      state,
      JSON.stringify({
        version: 1,
        clients: { stdio: { seenAt: Date.now() }, old: { seenAt: 1 } },
      }),
      { mode: 0o600 },
    );
    const ok = doctor();
    expect(await runDoctor([], ok.ctx)).toBe(0);
    expect(ok.out()).toMatch(/ok\s+Untrusted\s+.*1 client received third party content/);

    // Marks of a process that could not write were lost: they hold for every client.
    writeFileSync(state, JSON.stringify({ version: 1, unsavedAt: Date.now(), clients: {} }), {
      mode: 0o600,
    });
    const unsaved = doctor();
    expect(await runDoctor([], unsaved.ctx)).toBe(0);
    expect(unsaved.out()).toMatch(/ok\s+Untrusted\s+.*every client counts as having received/);

    // A file the server would not use is reported as such.
    writeFileSync(state, JSON.stringify({ version: 1, unsavedAt: 'yesterday', clients: {} }), {
      mode: 0o600,
    });
    const invalid = doctor();
    expect(await runDoctor([], invalid.ctx)).toBe(1);
    expect(invalid.out()).toMatch(/FAIL\s+Untrusted\s+.*cannot be used \(broken time\)/);

    // The trace of a server that could not save marks, also without a state file.
    rmSync(state);
    writeFileSync(`${state}.unsaved`, '', { mode: 0o600 });
    const traced = doctor();
    expect(await runDoctor([], traced.ctx)).toBe(0);
    expect(traced.out()).toMatch(
      /warn\s+Untrusted\s+.*\.unsaved: a server could not save marks.*every client.*24 hours/,
    );
    rmSync(`${state}.unsaved`);
    writeFileSync(state, JSON.stringify({ version: 1, clients: {} }), { mode: 0o600 });

    writeFileSync(state, '{broken', { mode: 0o600 });
    const broken = doctor();
    expect(await runDoctor([], broken.ctx)).toBe(1);
    expect(broken.out()).toMatch(
      /FAIL\s+Untrusted\s+.*not valid JSON.*confirms every outbound call/,
    );
  });

  it('checks own-drafts.json without changing it', async () => {
    write();
    const list = tmp.file('own-drafts.json');
    const hash = 'a'.repeat(64);
    const content = JSON.stringify({
      version: 1,
      drafts: [
        { account: 'personal', id: hash, at: Date.now() },
        { account: 'personal', id: 'b'.repeat(64), at: 1 },
      ],
    });
    writeFileSync(list, content, { mode: 0o600 });
    const ok = doctor();
    expect(await runDoctor([], ok.ctx)).toBe(0);
    expect(ok.out()).toMatch(/ok\s+Own drafts\s+.*own-drafts\.json, 1 draft the server stored/);
    expect(ok.out()).not.toContain(hash);
    expect(readFileSync(list, 'utf8')).toBe(content);

    writeFileSync(list, JSON.stringify({ version: 1, drafts: [{ account: 'personal' }] }), {
      mode: 0o600,
    });
    const broken = doctor();
    expect(await runDoctor([], broken.ctx)).toBe(1);
    expect(broken.out()).toMatch(
      /FAIL\s+Own drafts\s+.*cannot be used \(broken entry\).*refuse every draft/,
    );

    if (POSIX) {
      writeFileSync(list, content, { mode: 0o600 });
      chmodSync(list, 0o622);
      const open = doctor();
      expect(await runDoctor([], open.ctx)).toBe(1);
      expect(open.out()).toMatch(/FAIL\s+Own drafts/);
      chmodSync(list, 0o600);
    }

    const old = new Date(Date.now() - 60_000);
    writeFileSync(`${list}.lock.break`, '999999.dead\n', { mode: 0o600 });
    utimesSync(`${list}.lock.break`, old, old);
    writeFileSync(list, content, { mode: 0o600 });
    const locked = doctor();
    expect(await runDoctor([], locked.ctx)).toBe(1);
    expect(locked.out()).toMatch(
      /FAIL\s+Own drafts\s+.*\.lock\.break was left by a process that stopped: new drafts are not recorded/,
    );
  });

  it('reports lock files of the state left by a stopped process', async () => {
    write();
    const state = tmp.file('untrusted-state.json');
    writeFileSync(state, JSON.stringify({ version: 1, clients: {} }), { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    for (const name of [`${state}.lock.break`, `${state}.lock`]) {
      writeFileSync(name, '999999.dead\n', { mode: 0o600 });
      utimesSync(name, old, old);
    }
    const cli = doctor();
    expect(await runDoctor([], cli.ctx)).toBe(1);
    expect(cli.out()).toMatch(
      /FAIL\s+Untrusted\s+.*\.lock\.break was left by a process that stopped: .*Delete it.*no restart/,
    );
    expect(cli.out()).toMatch(/FAIL\s+Untrusted\s+.*\.lock was left by a process that stopped/);
    // A fresh lock is a server at work, not a problem.
    rmSync(`${state}.lock.break`);
    writeFileSync(`${state}.lock`, '1.x\n', { mode: 0o600 });
    const fresh = doctor();
    expect(await runDoctor([], fresh.ctx)).toBe(0);
    expect(fresh.out()).not.toMatch(/\.lock/);
  });

  it('reports a broken settings file and an unknown alias', async () => {
    writeFileSync(file, 'version: 1\nreadonly: true\n', { mode: 0o600 });
    const cli = doctor();
    expect(await runDoctor([], cli.ctx)).toBe(1);
    expect(cli.out()).toMatch(/FAIL\s+Settings/);

    write();
    const unknown = doctor();
    expect(await runDoctor(['nope'], unknown.ctx)).toBe(1);
    expect(unknown.err()).toContain('Unknown account "nope"');
  });
});

describe('messageIdOf', () => {
  it('reads a folded Message-ID header and stops at the body', () => {
    expect(messageIdOf(sent('<x@y>'))).toBe('<x@y>');
    expect(messageIdOf(Buffer.from('Subject: a\n\nMessage-ID: <body@x>\n'))).toBeUndefined();
  });
});

import {
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { OFF_WITHOUT_ENTRY } from '../src/config/levels.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DRAFT_TOOL_PREFIX,
  isDraftTool,
  profileSettings,
  promptProfile,
  UPLOAD_DENIED_HOME_DIRS,
  uploadDirProblem,
} from '../src/cli/account-wizard.js';
import { run as runSetup } from '../src/cli/setup.js';
import {
  checkToolNames,
  loadSettings,
  parseSettingsText,
  validateSettings,
} from '../src/config/load.js';
import { renderSettingsDocument } from '../src/config/write.js';
import { clearRegisteredSecrets, ICloudError } from '../src/icloud/errors.js';
import { deniedUploadReason } from '../src/policy/attachments.js';
import { createPolicy } from '../src/policy/policy.js';
import { selectTools } from '../src/server/server.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import { mockAccounts, scriptedPrompter, tempDir, testCli, TEST_CATALOG } from './helpers/cli.js';
import { FakeMailSender, FakeMailStore } from './helpers/mail.js';
import { startMockDav, type MockDav } from './helpers/mock-dav.js';
import { startServer, type TestServer } from './helpers/server.js';

const SECRET = 'wxyz-abcd-efgh-ijkl';
const APPLE_ID_PASSWORD = 'MyAppleIdPassword1!';

let pki: TestPki;
let dav: MockDav;
let denied: TestServer;
let tmp: ReturnType<typeof tempDir>;
let file: string;

beforeAll(async () => {
  pki = createTestPki();
  dav = await startMockDav(pki.leaf);
  dav.addCalendar('work', { name: 'Work' });
  dav.addCalendar('tasks', { name: 'Tasks', components: ['VTODO'] });
  denied = await startServer(pki.leaf, (_req, res) => {
    res.statusCode = 401;
    res.end();
  });
});
afterAll(async () => {
  await dav.close();
  await denied.close();
  pki.cleanup();
});
beforeEach(() => {
  tmp = tempDir();
  file = tmp.file('config.yaml');
});
afterEach(() => {
  tmp.cleanup();
  clearRegisteredSecrets();
});

function accounts(store = new FakeMailStore(), sender = new FakeMailSender(), davUrl = dav.url) {
  return mockAccounts({ davUrl, caFile: pki.caFile, store: () => store, sender: () => sender });
}

function everything(cli: ReturnType<typeof testCli>): string {
  return `${cli.out()}\n${cli.err()}\n${cli.prompter.messages.join('\n')}`;
}

/** Answers for a first setup with the keychain, up to the profile question. */
/** Draft tools of the real catalog, derived by prefix as the drafts profile does. */
const DRAFT_TOOLS = ALL_TOOLS.filter(
  (t) => t.category === 'mail' && t.name.startsWith('icloud_draft_') && t.outbound === undefined,
).map((t) => t.name);

function identity(password = SECRET): unknown[] {
  return ['jane@icloud.com', 'jane@icloud.com', 'personal', 'keyring', password];
}

describe('setup', () => {
  it('writes a complete read-only file, stores the password in the keychain only', async () => {
    const factory = accounts();
    const cli = testCli({
      configPath: file,
      interactive: true,
      catalog: ALL_TOOLS,
      createAccounts: factory,
      answers: [...identity(), '', 'readonly', 'skip'],
    });
    expect(await runSetup([], cli.ctx)).toBe(0);

    expect(cli.keyring.entries.get('icloud-mcp/personal')).toBe(SECRET);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain(SECRET);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);

    const settings = parseSettingsText(text);
    checkToolNames(settings, ALL_TOOLS);
    expect(settings.readOnly).toBe(true);
    expect(settings.defaultAccount).toBe('personal');
    expect(settings.accounts.personal!.password).toEqual({ source: 'keyring' });
    expect(settings.accounts.personal!.mail.address).toBe('jane@icloud.com');
    expect(settings.categories.mail!.tools.icloud_message_delete).toBe('ask');
    for (const tool of ALL_TOOLS) expect(text).toMatch(new RegExp(`${tool.name}: \\w+ # \\[`));

    // The login test used the typed value through the private environment, not the keychain.
    expect(factory.seen).toHaveLength(1);
    expect(JSON.stringify(factory.seen[0]!.settings)).not.toContain(SECRET);

    const all = everything(cli);
    expect(all).toContain('appleid.apple.com');
    expect(all).toContain('App-Specific Passwords');
    expect(all).toMatch(/CalDAV\s+login works, 1 calendar, 1 reminder list/);
    expect(all).toMatch(/SMTP\s+login works, nothing was sent/);
    expect(all).toContain('Work');
    expect(all).toContain('Sent Messages');
    expect(all).not.toContain(SECRET);
  });

  it('warns about a value that is not an app-specific password and asks again', async () => {
    const cli = testCli({
      configPath: file,
      interactive: true,
      createAccounts: accounts(),
      answers: [...identity(APPLE_ID_PASSWORD), false, SECRET, '', 'readonly', 'skip'],
    });
    expect(await runSetup([], cli.ctx)).toBe(0);
    expect(cli.keyring.entries.get('icloud-mcp/personal')).toBe(SECRET);
    const all = everything(cli);
    expect(all).toMatch(/does not look like an app-specific password/);
    expect(all).toMatch(/Apple ID password does not work/);
    expect(all).not.toContain(APPLE_ID_PASSWORD);
    expect(all).not.toContain(SECRET);
  });

  it('everyday switches off the deleting tools and keeps upload directories', async () => {
    const outbox = tmp.file('outbox');
    const cli = testCli({
      configPath: file,
      interactive: true,
      catalog: ALL_TOOLS,
      createAccounts: accounts(),
      answers: [...identity(), 'Home', 'everyday', outbox, 'skip'],
    });
    expect(await runSetup([], cli.ctx)).toBe(0);
    const settings = parseSettingsText(readFileSync(file, 'utf8'));
    expect(settings.readOnly).toBe(false);
    expect(settings.accounts.personal!.description).toBe('Home');
    expect(settings.attachments.uploadDirs).toEqual([outbox]);
    expect(settings.categories.calendar!.tools.icloud_calendar_delete).toBe('off');
    expect(settings.categories.mail!.tools.icloud_mailbox_delete).toBe('off');
    expect(settings.categories.mail!.tools.icloud_message_delete).toBe('off');
    expect(settings.categories.mail!.tools.icloud_mail_send).toBe('ask');
    expect(settings.categories.mail!.tools.icloud_message_trash).toBe('ask');
    expect(settings.categories.calendar!.tools.icloud_event_delete).toBe('off');
  });

  it('read and drafts loads with only the reads and the draft tools active', async () => {
    const outbox = tmp.file('outbox');
    const cli = testCli({
      configPath: file,
      interactive: true,
      catalog: ALL_TOOLS,
      createAccounts: accounts(),
      answers: [...identity(), '', 'drafts', outbox, 'skip'],
    });
    expect(await runSetup([], cli.ctx)).toBe(0);
    expect(everything(cli)).toContain('Only read tools and the mail draft tools are active');

    const loaded = await loadSettings({ configPath: file, env: {}, catalog: ALL_TOOLS });
    const { settings } = loaded;
    expect(settings.readOnly).toBe(false);
    // The profile itself is stored, the server evaluates it at run time.
    expect(settings.toolPreset).toBe('drafts');
    expect(settings.attachments.uploadDirs).toEqual([outbox]);
    expect(settings.categories.mail!.tools.icloud_message_delete).toBe('off');
    expect(DRAFT_TOOLS).toContain('icloud_draft_create');
    for (const name of DRAFT_TOOLS) {
      expect(settings.categories.mail!.tools[name], name).toBeOneOf([true, 'allow']);
      expect(createPolicy(settings).levelText(ALL_TOOLS.find((t) => t.name === name)!)).toMatch(
        /^allow/,
      );
    }

    // The tools a server started with this file registers.
    const policy = createPolicy(settings);
    expect(policy.accountReadOnly('personal')).toBe(false);
    const active = selectTools(ALL_TOOLS, settings, policy).map((t) => t.name);
    const expected = ALL_TOOLS.filter(
      (t) => t.access === 'read' || DRAFT_TOOLS.includes(t.name),
    ).map((t) => t.name);
    expect(active.sort()).toEqual(expected.sort());
    expect(active).toContain('icloud_attachment_save');
    for (const name of [
      'icloud_mail_send',
      'icloud_mail_reply',
      'icloud_mail_forward',
      'icloud_message_move',
      'icloud_message_trash',
      'icloud_message_flag',
      'icloud_message_delete',
      'icloud_event_create',
      'icloud_contact_update',
    ]) {
      expect(active).not.toContain(name);
    }
  });

  it('shows failing logins without the password and saves on request', async () => {
    const store = new FakeMailStore();
    store.listMailboxes = async () => {
      // A library that quotes the login line, the CLI must scrub it.
      throw new ICloudError(`IMAP login failed: LOGIN jane@icloud.com ${SECRET}`, {
        service: 'imap',
        code: 'auth',
      });
    };
    const sender = new FakeMailSender();
    sender.verify = async () => {
      throw new Error(`535 auth failed for ${SECRET.replace(/-/g, '')}`);
    };
    const cli = testCli({
      configPath: file,
      interactive: true,
      createAccounts: accounts(store, sender, denied.url),
      answers: [...identity(), 'save', '', 'readonly', 'skip'],
    });
    expect(await runSetup([], cli.ctx)).toBe(0);
    const all = everything(cli);
    expect(all).toContain('spin error: The login test found problems.');
    expect(all).toMatch(/FAIL\s+CalDAV/);
    expect(all).toMatch(/FAIL\s+IMAP\s+IMAP login failed/);
    expect(all).toMatch(/FAIL\s+SMTP/);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(SECRET.replace(/-/g, ''));
    expect(cli.keyring.entries.get('icloud-mcp/personal')).toBe(SECRET);
  });

  it('reads another source once to test it and stores nothing in the keychain', async () => {
    const env = { MY_ICLOUD_PW: SECRET };
    const cli = testCli({
      configPath: file,
      interactive: true,
      env,
      createAccounts: accounts(),
      answers: [
        'jd@example.com',
        'jd@icloud.com',
        'work',
        'env',
        'MY_ICLOUD_PW',
        '',
        'full',
        '',
        'skip',
      ],
    });
    expect(await runSetup([], cli.ctx)).toBe(0);
    expect(cli.keyring.entries.size).toBe(0);
    const settings = parseSettingsText(readFileSync(file, 'utf8'));
    expect(settings.readOnly).toBe(false);
    expect(settings.accounts.work!.password).toEqual({ source: 'env', name: 'MY_ICLOUD_PW' });
    expect(settings.accounts.work!.mail.address).toBe('jd@icloud.com');
    expect(settings.categories.mail!.tools.icloud_message_delete).toBe('ask');
    expect(everything(cli)).toContain('spin ok: The password could be read.');
    expect(everything(cli)).not.toContain(SECRET);
  });

  it('adds a second account to an existing file', async () => {
    const existing = validateSettings({
      version: 1,
      defaultAccount: 'personal',
      accounts: { personal: { appleId: 'jane@icloud.com', password: { source: 'keyring' } } },
    });
    writeFileSync(file, renderSettingsDocument(existing, TEST_CATALOG), { mode: 0o600 });
    const cli = testCli({
      configPath: file,
      interactive: true,
      createAccounts: accounts(),
      answers: [
        'add',
        'kim@me.com',
        'kim@me.com',
        'kim',
        'keyring',
        SECRET,
        '',
        true,
        true,
        'skip',
      ],
    });
    expect(await runSetup([], cli.ctx)).toBe(0);
    const settings = parseSettingsText(readFileSync(file, 'utf8'));
    expect(Object.keys(settings.accounts)).toEqual(['personal', 'kim']);
    expect(settings.accounts.kim!.readOnly).toBe(true);
    expect(settings.defaultAccount).toBe('kim');
    expect(cli.keyring.entries.get('icloud-mcp/kim')).toBe(SECRET);
  });

  it('leaves an existing file alone on exit and needs a terminal', async () => {
    writeFileSync(file, 'version: 1\n', { mode: 0o600 });
    const cli = testCli({ configPath: file, interactive: true, answers: ['exit'] });
    expect(await runSetup([], cli.ctx)).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('version: 1\n');

    const batch = testCli({ configPath: file });
    expect(await runSetup([], batch.ctx)).toBe(1);
    expect(batch.err()).toContain('needs an interactive terminal');
  });
});

describe('setup helpers', () => {
  it('everyday switches off every destructive tool of the real catalog that is not purely outbound, and opening calendars', () => {
    const everyday = profileSettings('everyday', ALL_TOOLS);
    const off = new Set(Object.values(everyday.categories).flatMap((c) => Object.keys(c.tools)));
    const destructive = ALL_TOOLS.filter((t) => t.access === 'destructive');
    const onlyOutbound = destructive.filter((t) => t.outbound === true).map((t) => t.name);
    const expected = [
      ...new Set([
        ...destructive.filter((t) => t.outbound !== true).map((t) => t.name),
        ...OFF_WITHOUT_ENTRY,
      ]),
    ];
    expect(expected).toContain('icloud_event_delete');
    expect([...off].sort()).toEqual([...expected].sort());
    for (const name of onlyOutbound) {
      expect(off.has(name), name).toBe(OFF_WITHOUT_ENTRY.has(name));
    }
    for (const tool of ALL_TOOLS) {
      if (tool.access !== 'destructive' && !OFF_WITHOUT_ENTRY.has(tool.name))
        expect(off.has(tool.name)).toBe(false);
    }
  });

  it('drafts switches off every tool of the real catalog that is not a read, except the draft tools', () => {
    expect(DRAFT_TOOL_PREFIX).toBe('icloud_draft_');
    expect(ALL_TOOLS.filter(isDraftTool).map((t) => t.name)).toEqual(DRAFT_TOOLS);
    const drafts = profileSettings('drafts', ALL_TOOLS);
    expect(drafts.readOnly).toBe(false);
    expect(drafts.toolPreset).toBe('drafts');
    for (const other of ['readonly', 'everyday', 'full'] as const) {
      expect(profileSettings(other, ALL_TOOLS).toolPreset, other).toBeUndefined();
    }
    const switches = Object.entries(drafts.categories).flatMap(([category, c]) =>
      Object.entries(c.tools).map(([name, value]) => ({ category, name, value })),
    );
    expect(switches.every((s) => s.value === 'off')).toBe(true);
    for (const s of switches) {
      expect(ALL_TOOLS.find((t) => t.name === s.name)?.category, s.name).toBe(s.category);
    }
    const off = switches.map((s) => s.name).sort();
    const expected = ALL_TOOLS.filter(
      (t) => t.access !== 'read' && !DRAFT_TOOLS.includes(t.name),
    ).map((t) => t.name);
    expect(off).toEqual(expected.sort());
    for (const name of DRAFT_TOOLS) expect(off).not.toContain(name);
    expect(off).toContain('icloud_message_delete');
    expect(off).toContain('icloud_mail_send');
    expect(off).not.toContain('icloud_draft_create');
    expect(off).not.toContain('icloud_attachment_save');
    expect(ALL_TOOLS.find((t) => t.name === 'icloud_draft_create')?.access).toBe('write');
  });

  it('offers read and drafts between read only and everyday, read only stays preselected', async () => {
    const p = scriptedPrompter(['drafts']);
    let seen: { options: { value: unknown }[]; initialValue?: unknown } | undefined;
    const select = p.select.bind(p);
    p.select = async (o) => {
      seen = o as typeof seen;
      return select(o);
    };
    expect(await promptProfile(p)).toBe('drafts');
    expect(seen?.options.map((o) => o.value)).toEqual(['readonly', 'drafts', 'everyday', 'full']);
    expect(seen?.initialValue).toBe('readonly');
  });

  it('drafts derives its switches from the catalog by the draft prefix', () => {
    const catalog = [
      ...ALL_TOOLS,
      { name: 'icloud_future_write', category: 'mail', access: 'write' },
      { name: 'icloud_future_read', category: 'contacts', access: 'read' },
      { name: 'icloud_draft_update', category: 'mail', access: 'write' },
      { name: 'icloud_draft_delete', category: 'mail', access: 'destructive' },
      // Outbound or outside mail: never a draft tool, whatever the name.
      { name: 'icloud_draft_send', category: 'mail', access: 'destructive', outbound: true },
      { name: 'icloud_draft_maybe', category: 'mail', access: 'write', outbound: () => true },
      { name: 'icloud_draft_note', category: 'contacts', access: 'write' },
    ] as typeof ALL_TOOLS;
    const drafts = profileSettings('drafts', catalog);
    const mail = drafts.categories.mail!.tools;
    expect(mail.icloud_future_write).toBe('off');
    expect(drafts.categories.contacts!.tools.icloud_future_read).toBeUndefined();
    expect(mail.icloud_draft_update).toBeUndefined();
    expect(mail.icloud_draft_delete).toBeUndefined();
    expect(mail.icloud_draft_create).toBeUndefined();
    expect(mail.icloud_draft_send).toBe('off');
    expect(mail.icloud_draft_maybe).toBe('off');
    expect(drafts.categories.contacts!.tools.icloud_draft_note).toBe('off');
  });

  it('upload directories are judged by their real path', () => {
    const dir = tempDir();
    try {
      const home = realpathSync(dir.dir);
      const settingsDir = path.join(home, '.config', 'icloud-mcp');
      mkdirSync(settingsDir, { recursive: true });
      mkdirSync(path.join(home, '.ssh'));
      mkdirSync(path.join(home, 'docs'));
      symlinkSync(path.join(home, '.ssh'), path.join(home, 'outbox'));
      symlinkSync(home, path.join(home, 'all'));
      symlinkSync(settingsDir, path.join(home, 'cfg'));
      expect(uploadDirProblem('~/docs', home, settingsDir)).toBeUndefined();
      expect(uploadDirProblem('~/outbox', home, settingsDir)).toMatch(/credentials directory/);
      expect(uploadDirProblem('~/outbox/sub', home, settingsDir)).toBeUndefined();
      expect(uploadDirProblem('~/all', home, settingsDir)).toMatch(/whole home directory/);
      expect(uploadDirProblem('~/cfg', home, settingsDir)).toMatch(/settings directory/);
      expect(uploadDirProblem('~/not-yet/out', home, settingsDir)).toBeUndefined();
    } finally {
      dir.cleanup();
    }
  });

  it('refuses the credentials directories of the attachment deny list and their parents', () => {
    const home = '/home/jane';
    const settingsDir = '/srv/icloud-mcp-settings';
    for (const name of UPLOAD_DENIED_HOME_DIRS) {
      const denied = path.join(home, name);
      expect(uploadDirProblem(denied, home, settingsDir), name).toMatch(/credentials directory/);
      expect(uploadDirProblem(path.dirname(denied), home, settingsDir), name).toBeDefined();
      // The CLI list must stay in line with src/policy/attachments.ts.
      expect(
        deniedUploadReason(path.join(denied, 'file.txt'), 'file.txt', { home, platform: 'linux' }),
        name,
      ).toBeDefined();
    }
    expect(uploadDirProblem('~/.ssh', home, settingsDir)).toMatch(/credentials directory/);
    expect(uploadDirProblem('~/.gnupg', home, settingsDir)).toMatch(/credentials directory/);
    expect(uploadDirProblem('~/.config', home, settingsDir)).toMatch(/credentials directory/);
    expect(uploadDirProblem('/backup/.aws', home, settingsDir)).toMatch(/credentials directory/);
    expect(uploadDirProblem('/srv', home, settingsDir)).toMatch(/settings directory/);
    expect(uploadDirProblem('/home', home, settingsDir)).toMatch(/credentials directory/);
    expect(uploadDirProblem('~/Documents', home, settingsDir)).toBeUndefined();
  });

  it('refuses upload directories that expose the settings or the whole home', () => {
    const home = '/home/jane';
    const settingsDir = '/home/jane/.config/icloud-mcp';
    expect(uploadDirProblem('~/outbox', home, settingsDir)).toBeUndefined();
    expect(uploadDirProblem('/srv/share/out', home, settingsDir)).toBeUndefined();
    expect(uploadDirProblem('relative/dir', home, settingsDir)).toMatch(/not an absolute path/);
    expect(uploadDirProblem('/', home, settingsDir)).toMatch(/root directory/);
    expect(uploadDirProblem('~', home, settingsDir)).toMatch(/whole home directory/);
    expect(uploadDirProblem('~/.config', home, settingsDir)).toMatch(/settings directory/);
    expect(uploadDirProblem(settingsDir, home, settingsDir)).toMatch(/settings directory/);
    expect(uploadDirProblem(path.join(settingsDir, 'x'), home, settingsDir)).toBeUndefined();
  });

  it('profiles only switch off tools, read only is global', () => {
    // Named so that a new file asks for them: without an entry they are off.
    const asks = {
      mail: { tools: { icloud_message_delete: 'ask' } },
      calendar: {
        tools: {
          icloud_calendar_share: 'ask',
          icloud_calendar_unshare: 'ask',
          icloud_calendar_publish: 'ask',
        },
      },
    };
    expect(profileSettings('readonly', ALL_TOOLS)).toEqual({ readOnly: true, categories: asks });
    expect(profileSettings('full', ALL_TOOLS)).toEqual({ readOnly: false, categories: asks });
    const everyday = profileSettings('everyday', ALL_TOOLS);
    const off = Object.values(everyday.categories).flatMap((c) => Object.keys(c.tools));
    expect(off).toContain('icloud_contact_delete');
    expect(off).not.toContain('icloud_mail_send');
    // Deletes in every case, it only sometimes mails a cancellation.
    expect(off).toContain('icloud_event_delete');
    expect(
      Object.values(everyday.categories).every((c) =>
        Object.values(c.tools).every((v) => v === 'off'),
      ),
    ).toBe(true);
  });
});

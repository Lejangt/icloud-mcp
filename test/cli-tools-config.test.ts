import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { editorCommand, run as runConfig, splitCommandLine } from '../src/cli/config.js';
import { computeToolStates, run as runTools } from '../src/cli/tools.js';
import { validateSettings } from '../src/config/load.js';
import { renderSettingsDocument } from '../src/config/write.js';
import { defineTool, type AnyToolDef } from '../src/server/registry.js';
import { selectTools } from '../src/server/server.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';
import { TEST_CATALOG, tempDir, testCli } from './helpers/cli.js';

const ACCOUNT = {
  appleId: 'jane@icloud.com',
  password: { source: 'keyring' as const },
};

let tmp: ReturnType<typeof tempDir>;
beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

/* The real catalog only has core tools so far, these stand in for the other categories. */
const STAND_INS: AnyToolDef[] = TEST_CATALOG.filter((t) => t.category !== 'core').map((t) =>
  defineTool({ ...t, description: t.title, input: {}, handler: async () => null }),
);

describe('computeToolStates', () => {
  it('marks tools off with the reason', () => {
    const settings = validateSettings({
      version: 1,
      readOnly: false,
      accounts: { personal: ACCOUNT },
      categories: {
        mail: { enabled: true, tools: { icloud_message_delete: false } },
        core: { enabled: false },
      },
    });
    const states = computeToolStates(settings, TEST_CATALOG);
    const by = Object.fromEntries(states.map((s) => [s.name, s]));
    expect(by.icloud_accounts_list!.active).toBe(true); // core cannot be disabled
    expect(by.icloud_message_delete).toMatchObject({ active: false, reason: 'tool' });
    expect(by.icloud_message_flag!.active).toBe(true);

    const ro = computeToolStates({ ...settings, readOnly: true }, TEST_CATALOG);
    expect(ro.find((s) => s.name === 'icloud_message_flag')).toMatchObject({
      active: false,
      reason: 'read-only',
    });
    const off = computeToolStates(
      { ...settings, categories: { mail: { enabled: false, tools: {} } } },
      TEST_CATALOG,
    );
    expect(off.find((s) => s.name === 'icloud_mailbox_list')?.reason).toBe('category');
    const allRo = computeToolStates(
      { ...settings, accounts: { personal: { ...settings.accounts.personal!, readOnly: true } } },
      TEST_CATALOG,
    );
    expect(allRo.find((s) => s.name === 'icloud_message_flag')?.reason).toBe(
      'all-accounts-read-only',
    );
  });

  it('agrees with the server tool selection', () => {
    const variants = [
      validateSettings({ version: 1, readOnly: false, accounts: { personal: ACCOUNT } }),
      validateSettings({ version: 1, accounts: { personal: ACCOUNT } }),
      validateSettings({
        version: 1,
        readOnly: false,
        accounts: { personal: { ...ACCOUNT, readOnly: true } },
      }),
      validateSettings({
        version: 1,
        readOnly: false,
        accounts: { personal: ACCOUNT },
        categories: { mail: { enabled: false }, core: { enabled: false } },
      }),
      validateSettings({
        version: 1,
        readOnly: false,
        accounts: { personal: ACCOUNT },
        categories: { mail: { tools: { icloud_message_delete: false } } },
      }),
    ];
    const tools = [...ALL_TOOLS, ...STAND_INS];
    for (const settings of variants) {
      const expected = selectTools(tools, settings).map((t) => t.name);
      const actual = computeToolStates(settings, tools)
        .filter((s) => s.active)
        .map((s) => s.name);
      expect(actual).toEqual(expected);
    }
  });
});

describe('tools command', () => {
  it('shows defaults (read-only) when there is no settings file', async () => {
    const cli = testCli({ configPath: tmp.file('missing.yaml') });
    expect(await runTools([], cli.ctx)).toBe(0);
    expect(cli.out()).toContain('icloud_message_delete');
    expect(cli.out()).toContain('2 of 4 tools active');
    expect(cli.out()).toContain('global read-only');
    expect(cli.err()).toContain('defaults');
  });

  it('prints JSON with states from the settings file', async () => {
    const file = tmp.file('config.yaml');
    const settings = validateSettings({
      version: 1,
      readOnly: false,
      accounts: { personal: ACCOUNT },
    });
    writeFileSync(file, renderSettingsDocument(settings, TEST_CATALOG), { mode: 0o600 });
    const cli = testCli({ configPath: file });
    expect(await runTools(['--json'], cli.ctx)).toBe(0);
    const states = JSON.parse(cli.out()) as { name: string; active: boolean; reason?: string }[];
    // A fresh file switches permanent deletion off.
    expect(states.find((s) => s.name === 'icloud_message_delete')).toMatchObject({
      active: false,
      reason: 'tool',
    });
    expect(states.find((s) => s.name === 'icloud_message_flag')?.active).toBe(true);
    expect(states).toHaveLength(4);
  });

  it('applies ICLOUD_MCP_DISABLE even without a file', async () => {
    const cli = testCli({
      configPath: tmp.file('missing.yaml'),
      env: { ICLOUD_MCP_DISABLE: 'mail' },
    });
    expect(await runTools(['--json'], cli.ctx)).toBe(0);
    const states = JSON.parse(cli.out()) as { name: string; active: boolean }[];
    expect(states.filter((s) => s.active).map((s) => s.name)).toEqual(['icloud_accounts_list']);
  });

  it('uses env-only settings when ICLOUD_APPLE_ID is set', async () => {
    const cli = testCli({
      configPath: undefined,
      env: {
        XDG_CONFIG_HOME: tmp.dir,
        APPDATA: tmp.dir,
        ICLOUD_APPLE_ID: 'jane@icloud.com',
        ICLOUD_APP_PASSWORD: 'abcd-efgh-ijkl-mnop',
        ICLOUD_MCP_ALLOW_WRITE: '1',
      },
      home: tmp.dir,
    });
    expect(await runTools(['--json'], cli.ctx)).toBe(0);
    const states = JSON.parse(cli.out()) as { name: string; active: boolean }[];
    expect(states.find((s) => s.name === 'icloud_message_flag')?.active).toBe(true);
    expect(cli.out() + cli.err()).not.toContain('abcd-efgh-ijkl-mnop');
    const text = testCli({ env: cli.ctx.env, home: tmp.dir });
    expect(await runTools([], text.ctx)).toBe(0);
    expect(text.err()).toContain('Settings: environment');
  });
});

describe('config command', () => {
  function writeConfig(text: string): string {
    const file = tmp.file('config.yaml');
    writeFileSync(file, text, { mode: 0o600 });
    return file;
  }

  it('path prints the resolved path', async () => {
    const cli = testCli({ configPath: tmp.file('x.yaml') });
    expect(await runConfig(['path'], cli.ctx)).toBe(0);
    expect(cli.out().trim()).toBe(tmp.file('x.yaml'));
  });

  it('validate accepts a valid file and reports unlisted tools', async () => {
    const file = writeConfig('version: 1\naccounts: {}\n');
    const cli = testCli({ configPath: file });
    expect(await runConfig(['validate'], cli.ctx)).toBe(0);
    expect(cli.out()).toContain('valid');
    expect(cli.out()).toContain('0 accounts');
    expect(cli.out()).toMatch(/config sync/);
  });

  it('validate fails on unknown keys and unknown tools without a stack trace', async () => {
    const cli = testCli({ configPath: writeConfig('version: 1\nreadonly: true\n') });
    expect(await runConfig(['validate'], cli.ctx)).toBe(1);
    expect(cli.err()).toMatch(/readonly/);
    expect(cli.err()).not.toMatch(/\n\s+at /);

    const cli2 = testCli({
      configPath: writeConfig(
        'version: 1\ncategories:\n  mail:\n    tools:\n      icloud_mail_nuke: false\n',
      ),
    });
    expect(await runConfig(['validate'], cli2.ctx)).toBe(1);
    expect(cli2.err()).toMatch(/icloud_mail_nuke: unknown tool/);
  });

  it('sync adds missing categories and tools and keeps comments and values', async () => {
    const file = writeConfig(
      '# my comment\nversion: 1\nreadOnly: true # keep me\ncategories:\n  mail:\n    enabled: false\n    tools:\n      icloud_mailbox_list: false\n',
    );
    const dry = testCli({ configPath: file });
    expect(await runConfig(['sync', '--dry-run'], dry.ctx)).toBe(0);
    expect(dry.out()).toContain('Would add');
    expect(readFileSync(file, 'utf8')).not.toContain('icloud_message_delete');

    const cli = testCli({ configPath: file });
    expect(await runConfig(['sync'], cli.ctx)).toBe(0);
    expect(cli.out()).toContain('mail.icloud_message_delete');
    expect(cli.out()).toContain('core');
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('# my comment');
    expect(text).toContain('readOnly: true # keep me');
    expect(text).toMatch(/icloud_mailbox_list: false/);
    // Permanent delete is added switched off, the user of the older file never allowed it.
    expect(text).toMatch(/icloud_message_delete: off # \[D\] Permanently delete messages/);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);

    const again = testCli({ configPath: file });
    expect(await runConfig(['sync'], again.ctx)).toBe(0);
    expect(again.out()).toContain('already lists every category and tool');
  });

  it('sync refuses an invalid file and leaves it alone', async () => {
    const file = writeConfig('version: 1\nbogus: 1\n');
    const cli = testCli({ configPath: file });
    expect(await runConfig(['sync'], cli.ctx)).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('version: 1\nbogus: 1\n');
  });

  it('edit needs a terminal and subcommands are checked', async () => {
    const cli = testCli({ configPath: writeConfig('version: 1\n') });
    expect(await runConfig(['edit'], cli.ctx)).toBe(1);
    expect(cli.err()).toMatch(/interactive terminal/);
    expect(await runConfig(['frob'], testCli().ctx)).toBe(2);
    expect(await runConfig([], testCli().ctx)).toBe(2);
  });
});

describe('editor command line', () => {
  it('splits without a shell', () => {
    expect(splitCommandLine('code --wait', 'linux')).toEqual(['code', '--wait']);
    expect(splitCommandLine(`"/opt/my editor/bin" -n 'a b'`, 'linux')).toEqual([
      '/opt/my editor/bin',
      '-n',
      'a b',
    ]);
    expect(splitCommandLine('vim\\ x', 'linux')).toEqual(['vim x']);
    expect(splitCommandLine('C:\\Tools\\ed.exe /x', 'win32')).toEqual(['C:\\Tools\\ed.exe', '/x']);
    expect(splitCommandLine('nano; rm -rf /', 'linux')).toEqual(['nano;', 'rm', '-rf', '/']);
    expect(() => splitCommandLine('"open', 'linux')).toThrow(/unterminated/);
  });

  it('prefers VISUAL over EDITOR and has a default', () => {
    expect(editorCommand({ VISUAL: 'code -w', EDITOR: 'nano' }, 'linux')).toEqual(['code', '-w']);
    expect(editorCommand({ EDITOR: 'nano' }, 'linux')).toEqual(['nano']);
    expect(editorCommand({}, 'linux')).toEqual(['vi']);
    expect(editorCommand({}, 'win32')).toEqual(['notepad']);
  });
});

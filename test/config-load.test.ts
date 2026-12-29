import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { untrustedDirProblem, untrustedFileProblem } from '../src/config/file-trust.js';
import { loadSettings, parseSettingsText, validateSettings } from '../src/config/load.js';
import { defaultConfigPath, expandHome, resolveConfigPath } from '../src/config/paths.js';
import type { CatalogEntry } from '../src/config/schema.js';
import { renderSettingsDocument } from '../src/config/write.js';
import { ConfigError } from '../src/icloud/errors.js';

const catalog: CatalogEntry[] = [
  { name: 'icloud_mailbox_list', category: 'mail', access: 'read', title: 'List mailboxes' },
  {
    name: 'icloud_message_delete',
    category: 'mail',
    access: 'destructive',
    title: 'Permanently delete messages',
  },
];

const YAML = `version: 1
readOnly: false
accounts:
  personal:
    appleId: jane@icloud.com
    password:
      source: keyring
profiles:
  limited:
    disable: [icloud_message_delete]
categories:
  mail:
    enabled: true
    tools:
      icloud_message_delete: false
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'icloud-mcp-load-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

function writeConfig(text: string, mode = 0o600): string {
  const file = path.join(dir, 'config.yaml');
  writeFileSync(file, text);
  chmodSync(file, mode);
  return file;
}

describe('config paths', () => {
  it('uses XDG_CONFIG_HOME, then ~/.config, and APPDATA on Windows', () => {
    expect(
      defaultConfigPath({ env: { XDG_CONFIG_HOME: '/x' }, platform: 'linux', home: '/h' }),
    ).toBe('/x/icloud-mcp/config.yaml');
    expect(
      defaultConfigPath({ env: { XDG_CONFIG_HOME: 'rel' }, platform: 'linux', home: '/h' }),
    ).toBe('/h/.config/icloud-mcp/config.yaml');
    expect(defaultConfigPath({ env: {}, platform: 'darwin', home: '/h' })).toBe(
      '/h/.config/icloud-mcp/config.yaml',
    );
    expect(
      defaultConfigPath({
        env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' },
        platform: 'win32',
        home: 'C:\\Users\\u',
      }),
    ).toBe('C:\\Users\\u\\AppData\\Roaming\\icloud-mcp\\config.yaml');
  });

  it('prefers --config over ICLOUD_MCP_CONFIG and expands ~', () => {
    expect(
      resolveConfigPath({
        configPath: '~/a.yaml',
        env: { ICLOUD_MCP_CONFIG: '/b.yaml' },
        home: '/h',
      }),
    ).toEqual({ path: path.resolve('/h/a.yaml'), explicit: true });
    expect(resolveConfigPath({ env: { ICLOUD_MCP_CONFIG: '/b.yaml' }, home: '/h' }).path).toBe(
      path.resolve('/b.yaml'),
    );
    expect(expandHome('~', '/h')).toBe('/h');
    expect(expandHome('a/~', '/h')).toBe('a/~');
  });
});

describe('loadSettings from a file', () => {
  it('loads and validates the file', async () => {
    const file = writeConfig(YAML);
    const result = await loadSettings({ configPath: file, env: {}, catalog });
    expect(result.source).toBe('file');
    expect(result.path).toBe(file);
    expect(result.settings.accounts.personal!.appleId).toBe('jane@icloud.com');
    expect(result.settings.readOnly).toBe(false);
    expect(result.warnings).toEqual([]);
  });

  it('is read-only when the file does not say otherwise', async () => {
    const file = writeConfig(YAML.replace('readOnly: false\n', ''));
    const result = await loadSettings({ configPath: file, env: {}, catalog });
    expect(result.settings.readOnly).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('warns when the file is readable by others', async () => {
    const file = writeConfig(YAML, 0o644);
    const result = await loadSettings({ configPath: file, env: {}, catalog });
    expect(result.warnings.join('\n')).toMatch(/chmod 600/);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a file that group or others can write',
    async () => {
      for (const mode of [0o620, 0o602, 0o660, 0o666]) {
        const file = writeConfig(YAML, mode);
        await expect(loadSettings({ configPath: file, env: {}, catalog })).rejects.toThrow(
          /writable by group or others .*chmod go-w/,
        );
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a directory that group or others can write without the sticky bit',
    async () => {
      const file = writeConfig(YAML);
      chmodSync(dir, 0o770);
      await expect(loadSettings({ configPath: file, env: {}, catalog })).rejects.toThrow(
        /directory .* writable by group or others .*sticky bit.*chmod go-w/,
      );
      chmodSync(dir, 0o1777);
      await expect(loadSettings({ configPath: file, env: {}, catalog })).resolves.toMatchObject({
        source: 'file',
      });
      chmodSync(dir, 0o700);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'checks the directory of the real file behind a symlink',
    async () => {
      const shared = path.join(dir, 'shared');
      mkdirSync(shared);
      chmodSync(shared, 0o777);
      const real = path.join(shared, 'config.yaml');
      writeFileSync(real, YAML, { mode: 0o600 });
      chmodSync(real, 0o600);
      const link = path.join(dir, 'link.yaml');
      symlinkSync(real, link);
      await expect(loadSettings({ configPath: link, env: {}, catalog })).rejects.toThrow(
        /shared.* writable by group or others/,
      );
    },
  );

  it('refuses files of other users and accepts own and root files', () => {
    const me = 1000;
    expect(
      untrustedFileProblem('Settings file', { path: '/x', mode: 0o100600, uid: 1234 }, me),
    ).toMatch(/owned by another user \(uid 1234\).*chown 1000/);
    expect(
      untrustedFileProblem('Settings file', { path: '/x', mode: 0o100644, uid: me }, me),
    ).toBeUndefined();
    expect(
      untrustedFileProblem('endpoints.tls.caFile', { path: '/x', mode: 0o100644, uid: 0 }, me),
    ).toBeUndefined();
    expect(untrustedDirProblem('settings file', { path: '/etc', mode: 0o40755, uid: 0 })).toBe(
      undefined,
    );
    expect(
      untrustedDirProblem('settings file', { path: '/tmp', mode: 0o41777, uid: 0 }),
    ).toBeUndefined();
    expect(untrustedDirProblem('settings file', { path: '/d', mode: 0o40775, uid: me })).toMatch(
      /chmod go-w/,
    );
  });

  it('errors for unknown keys, duplicate keys and unknown tools', async () => {
    await expect(
      loadSettings({
        configPath: writeConfig(YAML.replace('readOnly: false', 'readonly: true')),
        env: {},
        catalog,
      }),
    ).rejects.toThrow(/readonly|Unrecognized/i);
    await expect(
      loadSettings({ configPath: writeConfig(`${YAML}readOnly: true\n`), env: {}, catalog }),
    ).rejects.toBeInstanceOf(ConfigError);
    await expect(
      loadSettings({
        configPath: writeConfig(
          YAML.replace('icloud_message_delete: false', 'icloud_message_delet: false'),
        ),
        env: {},
        catalog,
      }),
    ).rejects.toThrow(/unknown tool/);
    await expect(
      loadSettings({
        configPath: writeConfig(
          YAML.replace('disable: [icloud_message_delete]', 'disable: [icloud_message_delet]'),
        ),
        env: {},
        catalog,
      }),
    ).rejects.toThrow(/profiles\.limited\.disable: unknown category or tool/);
  });

  it('does not echo values in schema errors', () => {
    const text = YAML.replace('source: keyring', 'source: plaintext\n      value: hunter2-secret');
    expect(() => parseSettingsText(text)).toThrow(ConfigError);
    try {
      parseSettingsText(text);
    } catch (err) {
      expect(String(err)).not.toContain('hunter2-secret');
    }
  });

  it('wins over ICLOUD_APPLE_ID with a warning', async () => {
    const file = writeConfig(YAML);
    const result = await loadSettings({
      configPath: file,
      env: { ICLOUD_APPLE_ID: 'other@icloud.com', ICLOUD_APP_PASSWORD: 'abcd-efgh-ijkl-mnop' },
      catalog,
    });
    expect(result.source).toBe('file');
    expect(result.settings.accounts.personal!.appleId).toBe('jane@icloud.com');
    expect(result.warnings.join('\n')).toMatch(/settings file wins/);
  });

  it('warns when an account has no mail address and the mail category is on', async () => {
    const file = writeConfig(YAML.replace('jane@icloud.com', 'jane@example.com'));
    const result = await loadSettings({ configPath: file, env: {}, catalog });
    expect(result.warnings.join('\n')).toMatch(/Account "personal".*mail\.address/);
    const off = writeConfig(
      YAML.replace('jane@icloud.com', 'jane@example.com').replace(
        'mail:\n    enabled: true',
        'mail:\n    enabled: false',
      ),
    );
    expect((await loadSettings({ configPath: off, env: {}, catalog })).warnings).toEqual([]);
  });

  it('fails clearly when an explicit file is missing', async () => {
    await expect(
      loadSettings({
        configPath: path.join(dir, 'missing.yaml'),
        env: { ICLOUD_APPLE_ID: 'jane@icloud.com' },
        catalog,
      }),
    ).rejects.toThrow(/does not exist/);
  });

  it('fails with a setup hint when neither file nor env exist', async () => {
    await expect(
      loadSettings({ env: { XDG_CONFIG_HOME: dir, APPDATA: dir }, catalog }),
    ).rejects.toThrow(/icloud-mcp setup.*ICLOUD_APPLE_ID/s);
  });
});

describe('env tightening', () => {
  it('ICLOUD_MCP_READ_ONLY forces read-only and cannot loosen', async () => {
    const file = writeConfig(YAML.replace('readOnly: false', 'readOnly: true'));
    const loose = await loadSettings({
      configPath: file,
      env: { ICLOUD_MCP_READ_ONLY: '0' },
      catalog,
    });
    expect(loose.settings.readOnly).toBe(true);
    const file2 = writeConfig(YAML);
    const tight = await loadSettings({
      configPath: file2,
      env: { ICLOUD_MCP_READ_ONLY: '1' },
      catalog,
    });
    expect(tight.settings.readOnly).toBe(true);
    await expect(
      loadSettings({ configPath: file2, env: { ICLOUD_MCP_READ_ONLY: 'maybe' }, catalog }),
    ).rejects.toBeInstanceOf(ConfigError);
  });

  it('ICLOUD_MCP_DISABLE disables categories and tools and rejects unknown names', async () => {
    const file = writeConfig(
      YAML.replace('icloud_message_delete: false', 'icloud_message_delete: true'),
    );
    const result = await loadSettings({
      configPath: file,
      env: { ICLOUD_MCP_DISABLE: 'calendar, icloud_message_delete' },
      catalog,
    });
    expect(result.settings.categories.calendar).toEqual({ enabled: false, tools: {} });
    expect(result.settings.categories.mail!.tools.icloud_message_delete).toBe(false);
    expect(result.settings.categories.mail!.enabled).toBe(true);
    await expect(
      loadSettings({
        configPath: file,
        env: { ICLOUD_MCP_DISABLE: 'icloud_message_delet' },
        catalog,
      }),
    ).rejects.toThrow(/unknown/);
  });

  it('ICLOUD_MCP_ALLOW_WRITE does not loosen a settings file', async () => {
    const file = writeConfig(YAML.replace('readOnly: false', 'readOnly: true'));
    const result = await loadSettings({
      configPath: file,
      env: { ICLOUD_MCP_ALLOW_WRITE: '1' },
      catalog,
    });
    expect(result.settings.readOnly).toBe(true);
  });
});

describe('env-only mode', () => {
  const env = {
    XDG_CONFIG_HOME: '/nonexistent-for-test',
    APPDATA: 'C:\\nonexistent-for-test',
    ICLOUD_APPLE_ID: 'jane@icloud.com',
    ICLOUD_APP_PASSWORD: 'abcd-efgh-ijkl-mnop',
  };

  it('builds one read-only default account that references the env password', async () => {
    const result = await loadSettings({ env, catalog });
    expect(result.source).toBe('env');
    expect(result.path).toBeUndefined();
    expect(result.settings.defaultAccount).toBe('default');
    expect(result.settings.readOnly).toBe(true);
    const account = result.settings.accounts.default!;
    expect(account.password).toEqual({ source: 'env', name: 'ICLOUD_APP_PASSWORD' });
    expect(JSON.stringify(result.settings)).not.toContain('abcd-efgh-ijkl-mnop');
    expect(result.warnings).toEqual([]);
  });

  it('supports the password file, the mail address and ICLOUD_MCP_ALLOW_WRITE', async () => {
    const result = await loadSettings({
      env: {
        ...env,
        ICLOUD_APPLE_ID: 'jane@example.com',
        ICLOUD_APP_PASSWORD: undefined,
        ICLOUD_APP_PASSWORD_FILE: '/run/secrets/icloud',
        ICLOUD_MAIL_ADDRESS: 'jane@icloud.com',
        ICLOUD_MCP_ALLOW_WRITE: '1',
      },
      catalog,
    });
    const account = result.settings.accounts.default!;
    expect(account.password).toEqual({ source: 'file', path: '/run/secrets/icloud' });
    expect(account.mail.address).toBe('jane@icloud.com');
    expect(result.settings.readOnly).toBe(false);
  });

  it('ICLOUD_MCP_READ_ONLY wins over ICLOUD_MCP_ALLOW_WRITE', async () => {
    const result = await loadSettings({
      env: { ...env, ICLOUD_MCP_ALLOW_WRITE: '1', ICLOUD_MCP_READ_ONLY: '1' },
      catalog,
    });
    expect(result.settings.readOnly).toBe(true);
  });

  it('accepts the 0.1 variable with a deprecation warning', async () => {
    const result = await loadSettings({
      env: {
        ...env,
        ICLOUD_APP_PASSWORD: undefined,
        ICLOUD_APP_SPECIFIC_PASSWORD: 'abcd-efgh-ijkl-mnop',
      },
      catalog,
    });
    expect(result.settings.accounts.default!.password).toEqual({
      source: 'env',
      name: 'ICLOUD_APP_SPECIFIC_PASSWORD',
    });
    expect(result.warnings.join('\n')).toMatch(/ICLOUD_APP_SPECIFIC_PASSWORD is deprecated/);
  });

  it('rejects several password variables, a missing password and an invalid Apple ID', async () => {
    await expect(
      loadSettings({ env: { ...env, ICLOUD_APP_PASSWORD_FILE: '/x' }, catalog }),
    ).rejects.toThrow(/only one of/);
    await expect(
      loadSettings({ env: { ...env, ICLOUD_APP_SPECIFIC_PASSWORD: 'x' }, catalog }),
    ).rejects.toThrow(/only one of/);
    await expect(
      loadSettings({ env: { ...env, ICLOUD_APP_PASSWORD: undefined }, catalog }),
    ).rejects.toThrow(/ICLOUD_APP_PASSWORD/);
    await expect(
      loadSettings({ env: { ...env, ICLOUD_APPLE_ID: 'not an address' }, catalog }),
    ).rejects.toThrow(/appleId/);
    await expect(
      loadSettings({ env: { ...env, ICLOUD_MCP_ALLOW_WRITE: 'perhaps' }, catalog }),
    ).rejects.toBeInstanceOf(ConfigError);
  });
});

describe('http.oauth.approvals of older settings files', () => {
  it('is accepted with any value, ignored, and named once in the warnings', async () => {
    const load = async (line: string) => {
      const configPath = writeConfig(
        `${YAML}http:\n  oauth:\n    enabled: true\n    publicUrl: https://icloud.example.test\n${line}`,
      );
      const { warnings } = await loadSettings({ configPath, env: {}, catalog });
      return warnings.filter((w) => w.includes('http.oauth.approvals'));
    };
    for (const value of ['true', 'false', 'maybe', '', '[1]']) {
      const warnings = await load(`    approvals: ${value}\n`);
      expect(warnings, value).toHaveLength(1);
      expect(warnings[0]).toMatch(/has no effect.*Remove it/);
    }
    expect(await load('')).toEqual([]);
    // Only this key, a typo is still an error.
    await expect(load('    approval: true\n')).rejects.toThrow(/approval/);
  });

  it('is written into no new file', () => {
    const settings = validateSettings({
      version: 1,
      http: { oauth: { enabled: true, publicUrl: 'https://icloud.example.test' } },
    });
    expect(renderSettingsDocument(settings, catalog)).not.toContain('approvals');
  });
});

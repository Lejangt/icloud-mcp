import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseSettingsText } from '../src/config/load.js';
import { type CatalogEntry, settingsSchema } from '../src/config/schema.js';
import {
  removeAccountFromDocument,
  renderSettingsDocument,
  SETTINGS_SCHEMA_URL,
  setDefaultAccountInDocument,
  syncSettingsDocument,
  upsertAccountInDocument,
  writeSettingsFile,
} from '../src/config/write.js';
import { ConfigError } from '../src/icloud/errors.js';
import { CATEGORIES } from '../src/server/registry.js';

const catalog: CatalogEntry[] = [
  { name: 'icloud_accounts_list', category: 'core', access: 'read', title: 'List iCloud accounts' },
  { name: 'icloud_mailbox_list', category: 'mail', access: 'read', title: 'List mailboxes' },
  { name: 'icloud_message_flag', category: 'mail', access: 'write', title: 'Flag messages' },
  {
    name: 'icloud_message_delete',
    category: 'mail',
    access: 'destructive',
    title: 'Permanently delete messages',
  },
];

const settings = settingsSchema.parse({
  version: 1,
  defaultAccount: 'personal',
  accounts: {
    personal: {
      description: 'Personal iCloud',
      appleId: 'jane@icloud.com',
      password: { source: 'keyring' },
      calendars: { write: ['Work', 'Family'] },
      mail: { senders: ['jane@icloud.com', 'jane.doe@icloud.com'] },
    },
  },
  attachments: { uploadDirs: ['~/Outbox'] },
  http: { tokens: { laptop: { hash: `sha256:${'0'.repeat(64)}`, profile: 'readonly' } } },
  profiles: { readonly: { readOnly: true } },
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'icloud-mcp-write-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

describe('renderSettingsDocument', () => {
  const text = renderSettingsDocument(settings, catalog);

  it('starts with the schema comment and round-trips through the loader', () => {
    expect(text.startsWith(`# yaml-language-server: $schema=${SETTINGS_SCHEMA_URL}`)).toBe(true);
    const parsed = parseSettingsText(text);
    expect(parsed.accounts).toEqual(settings.accounts);
    expect(parsed.attachments).toEqual(settings.attachments);
    expect(parsed.safety).toEqual(settings.safety);
    expect(parsed.audit).toEqual(settings.audit);
    expect(parsed.limits).toEqual(settings.limits);
    expect(parsed.http).toEqual(settings.http);
    expect(parsed.profiles).toEqual(settings.profiles);
    expect(parsed.readOnly).toBe(true);
    expect(parsed.defaultAccount).toBe('personal');
  });

  it('lists every category and every tool with access and title', () => {
    for (const category of CATEGORIES) {
      expect(text).toContain(`  ${category.id}:\n    enabled: true`);
    }
    expect(text).toContain('icloud_mailbox_list: allow # [R] List mailboxes');
    expect(text).toContain('icloud_message_flag: ask # [W] Flag messages');
    expect(text).toMatch(/readOnly: true # true: only read tools exist/);
    expect(text).toMatch(/confirmDestructive: always # /);
  });

  it('leaves icloud_message_delete off when the settings do not name it, and only that tool', () => {
    expect(text).toContain('icloud_message_delete: off # [D] Permanently delete messages');
    const parsed = parseSettingsText(text);
    const off = Object.values(parsed.categories).flatMap((c) =>
      Object.entries(c.tools)
        .filter(([, v]) => v === 'off')
        .map(([k]) => k),
    );
    expect(off).toEqual(['icloud_message_delete']);
  });

  it('keeps an explicit value of icloud_message_delete', () => {
    const on = settingsSchema.parse({
      version: 1,
      categories: { mail: { tools: { icloud_message_delete: true } } },
    });
    expect(renderSettingsDocument(on, catalog)).toContain('icloud_message_delete: true # [D]');
  });

  it('writes lists in flow style with comments, as in the docs', () => {
    expect(text).toContain('write: [ Work, Family ]');
    expect(text).toContain('appleId: jane@icloud.com # Apple ID, used for CalDAV and CardDAV');
    expect(text).toMatch(/# Where the app-specific password lives/);
    expect(text).toContain('uploadDirs: [ ~/Outbox ] # empty: outbound attachments are refused');
  });

  it('never contains a password value and is plain ASCII', () => {
    expect(text).not.toMatch(/[a-z]{4}-[a-z]{4}-[a-z]{4}-[a-z]{4}/);
    expect([...text].every((c) => c === '\n' || (c >= ' ' && c <= '~'))).toBe(true);
  });
});

describe('syncSettingsDocument', () => {
  it('adds new tools and categories without touching values or comments', () => {
    const original = renderSettingsDocument(settings, catalog.slice(0, 2))
      .replace(
        'icloud_mailbox_list: allow # [R] List mailboxes',
        'icloud_mailbox_list: false # my own note',
      )
      .replace(
        /\n {2}# Contacts:[^\n]*\n {2}contacts:\n {4}enabled: true\n {4}tools: \{\}\n/,
        '\n',
      );
    expect(original).not.toContain('  contacts:');
    const { text, added } = syncSettingsDocument(original, catalog);
    expect(added).toEqual(['contacts', 'mail.icloud_message_flag', 'mail.icloud_message_delete']);
    expect(text).toContain('icloud_mailbox_list: false # my own note');
    expect(text).toContain('icloud_message_flag: ask # [W] Flag messages');
    // Permanent delete is added switched off, the user of the older file never allowed it.
    expect(text).toContain('icloud_message_delete: off # [D] Permanently delete messages');
    expect(parseSettingsText(text).categories.mail!.tools.icloud_message_delete).toBe('off');
    expect(text).toContain('  contacts:');
    expect(text.startsWith('# yaml-language-server')).toBe(true);
    expect(syncSettingsDocument(text, catalog)).toEqual({ text, added: [] });
    expect(parseSettingsText(text).categories.mail!.tools.icloud_mailbox_list).toBe(false);
  });

  it('creates categories in a minimal file', () => {
    const { text } = syncSettingsDocument('version: 1 # keep me\naccounts: {}\n', catalog);
    expect(text).toContain('version: 1 # keep me');
    expect(parseSettingsText(text).categories.core!.tools.icloud_accounts_list).toBe('allow');
  });

  it('rejects invalid YAML', () => {
    expect(() => syncSettingsDocument('a: [', catalog)).toThrow(ConfigError);
  });
});

describe('account editing', () => {
  const text = renderSettingsDocument(settings, catalog).replace(
    'timeoutSeconds: 30 # per request',
    'timeoutSeconds: 30 # my timeout',
  );

  it('adds an account', () => {
    const out = upsertAccountInDocument(text, 'work', {
      appleId: 'jd@example.com',
      password: { source: 'bws', secretId: '00000000-0000-0000-0000-000000000000' },
      mail: { address: 'jd@icloud.com' },
      readOnly: true,
    });
    const parsed = parseSettingsText(out);
    expect(parsed.accounts.work).toMatchObject({
      readOnly: true,
      mail: { address: 'jd@icloud.com', recipients: ['*'] },
    });
    expect(parsed.accounts.personal).toEqual(settings.accounts.personal);
  });

  it('edits an account and keeps comments on unchanged keys', () => {
    const out = upsertAccountInDocument(text, 'personal', {
      appleId: 'jane@icloud.com',
      password: { source: 'file', path: '~/icloud.secret' },
      mailboxes: { write: ['INBOX'] },
    });
    expect(out).toContain('timeoutSeconds: 30 # my timeout');
    const account = parseSettingsText(out).accounts.personal!;
    expect(account.password).toEqual({ source: 'file', path: '~/icloud.secret' });
    expect(account.mailboxes.write).toEqual(['INBOX']);
    expect(account.description).toBeUndefined();
    expect(account.mail.senders).toBeUndefined();
  });

  it('validates accounts before writing', () => {
    expect(() =>
      upsertAccountInDocument(text, 'x', { appleId: 'nope', password: { source: 'keyring' } }),
    ).toThrow(ConfigError);
  });

  it('removes an account and its defaultAccount entry', () => {
    const out = removeAccountFromDocument(text, 'personal');
    const parsed = parseSettingsText(out);
    expect(parsed.accounts).toEqual({});
    expect(parsed.defaultAccount).toBeUndefined();
    expect(() => removeAccountFromDocument(text, 'missing')).toThrow(ConfigError);
  });

  it('sets the default account only to existing accounts', () => {
    expect(() => setDefaultAccountInDocument(text, 'missing')).toThrow(ConfigError);
    expect(
      parseSettingsText(setDefaultAccountInDocument(text, undefined)).defaultAccount,
    ).toBeUndefined();
  });
});

describe('writeSettingsFile', () => {
  it.skipIf(process.platform === 'win32')(
    'writes atomically with 0600 and creates the directory with 0700',
    async () => {
      const file = path.join(dir, 'nested', 'icloud-mcp', 'config.yaml');
      await writeSettingsFile(file, 'version: 1\n');
      expect(readFileSync(file, 'utf8')).toBe('version: 1\n');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      writeFileSync(file, 'old', { mode: 0o644 });
      await writeSettingsFile(file, 'version: 1\n# new\n');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readdirSync(path.dirname(file))).toEqual(['config.yaml']);
    },
  );

  it('writes the file and leaves no temp file behind', async () => {
    const file = path.join(dir, 'config.yaml');
    await writeSettingsFile(file, 'version: 1\n');
    expect(readFileSync(file, 'utf8')).toBe('version: 1\n');
    expect(readdirSync(dir)).toEqual(['config.yaml']);
  });
});

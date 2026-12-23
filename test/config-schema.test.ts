import { describe, expect, it } from 'vitest';
import {
  mailAddressOf,
  sendersOf,
  settingsJsonSchema,
  settingsSchema,
} from '../src/config/schema.js';

function account(extra: Record<string, unknown> = {}) {
  return { appleId: 'jane@icloud.com', password: { source: 'keyring' }, ...extra };
}

function base(acc: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return { version: 1, accounts: { personal: account(acc) }, ...extra };
}

const ok = (input: unknown) => settingsSchema.safeParse(input).success;

describe('settings schema', () => {
  it('fills the documented defaults', () => {
    const s = settingsSchema.parse(base());
    expect(s.readOnly).toBe(true);
    expect(s.confirmChanges).toBe('always');
    expect(s.confirmDestructive).toBe('always');
    expect(s.accounts.personal).toEqual({
      appleId: 'jane@icloud.com',
      password: { source: 'keyring' },
      readOnly: false,
      calendars: { read: ['*'], write: ['*'] },
      // ** reaches subfolders, * stops at the first /.
      mailboxes: { read: ['**'], write: ['**'] },
      mail: { recipients: ['*'], saveToSent: true },
      timeoutSeconds: 30,
    });
    expect(s.attachments).toEqual({
      downloadDir: '~/Downloads/icloud-mcp',
      uploadDirs: [],
      maxDownloadBytes: 26214400,
      maxUploadBytes: 20971520,
      keepDangerousExtensions: false,
    });
    expect(s.safety).toEqual({
      untrustedContent: {
        stripInvisible: true,
        removeHiddenHtml: true,
        detectInjection: true,
        maxBodyChars: 20000,
      },
      outbound: {
        confirm: 'always',
        confirmAfterUntrustedContent: true,
        maxPerHour: 10,
        maxRecipients: 20,
        flagUnknownRecipients: true,
      },
      drafts: { maxPerHour: 30, maxBytesPerHour: 104857600 },
    });
    // No preset unless setup wrote one.
    expect(s.toolPreset).toBeUndefined();
    expect(s.audit).toEqual({ enabled: true, level: 'all', maxBytes: 10485760, keep: 5 });
    expect(s.limits).toEqual({ maxOutputChars: 60000, maxResponseBytes: 20971520, maxItems: 500 });
    expect(s.http).toEqual({
      host: '127.0.0.1',
      port: 7337,
      path: '/mcp',
      allowedHosts: [],
      allowedOrigins: [],
      trustedProxies: [],
      maxSessions: 16,
      sessionIdleMinutes: 30,
      tokens: {},
      uploads: {
        linkMinutes: 15,
        keepHours: 24,
        maxFileBytes: 10485760,
        maxFiles: 50,
        maxTotalBytes: 209715200,
      },
    });
    expect(s.profiles).toEqual({});
    expect(s.categories).toEqual({});
  });

  it('parses the example of docs/architecture.md', () => {
    const s = settingsSchema.parse({
      version: 1,
      readOnly: true,
      confirmDestructive: 'auto',
      defaultAccount: 'personal',
      accounts: {
        personal: {
          description: 'Personal iCloud',
          appleId: 'jane@icloud.com',
          password: { source: 'keyring' },
          readOnly: false,
          calendars: { read: ['*'], write: ['Work', 'Family'] },
          mailboxes: { read: ['*'], write: ['INBOX', 'Archive', 'Drafts', 'Deleted Messages'] },
          mail: {
            address: 'jane@icloud.com',
            senders: ['jane@icloud.com', 'jane.doe@icloud.com'],
            recipients: ['*'],
            saveToSent: true,
          },
          timeoutSeconds: 30,
        },
      },
      http: {
        tls: { certFile: '~/.config/icloud-mcp/tls/cert.pem', keyFile: '~/k.pem' },
        tokens: {
          laptop: { hash: `sha256:${'0'.repeat(64)}`, profile: 'full', expires: '2027-06-30' },
          desktop: { hash: `sha256:${'1'.repeat(64)}`, profile: 'readonly' },
        },
      },
      profiles: {
        readonly: { readOnly: true },
        full: {},
        'calendar-only': { accounts: ['personal'], disable: ['mail', 'contacts'] },
      },
      categories: { mail: { enabled: true, tools: { icloud_message_delete: false } } },
    });
    expect(s.http.tokens.laptop!.expires).toBe('2027-06-30');
    expect(s.profiles['calendar-only']!.disable).toEqual(['mail', 'contacts']);
  });

  it('rejects unknown keys everywhere', () => {
    expect(ok({ ...base(), readonly: true })).toBe(false);
    expect(ok(base({ readonly: true }))).toBe(false);
    expect(ok(base({ mail: { adress: 'x@icloud.com' } }))).toBe(false);
    expect(ok(base({ calendars: { reed: ['*'] } }))).toBe(false);
    expect(ok(base({ endpoints: { caldavURL: 'https://x.example' } }))).toBe(false);
    expect(ok(base({ password: { source: 'keyring', acount: 'x' } }))).toBe(false);
    expect(ok(base({}, { limits: { maxOutputChar: 10 } }))).toBe(false);
    expect(ok(base({}, { safety: { outbound: { confrim: 'never' } } }))).toBe(false);
    expect(ok(base({}, { attachments: { uploadDir: [] } }))).toBe(false);
    expect(ok(base({}, { audit: { enable: false } }))).toBe(false);
    expect(ok(base({}, { http: { token: {} } }))).toBe(false);
    expect(ok(base({}, { profiles: { p: { readonly: true } } }))).toBe(false);
    expect(ok(base({}, { categories: { mail: { enable: false } } }))).toBe(false);
    expect(ok(base({}, { categories: { guests: {} } }))).toBe(false);
  });

  it('requires version 1', () => {
    expect(ok({ ...base(), version: 2 })).toBe(false);
  });

  it('validates appleId, mail addresses and senders as plain addresses', () => {
    for (const bad of [
      'jane',
      'jane@',
      '@icloud.com',
      'Jane <jane@icloud.com>',
      'a b@icloud.com',
      'jane@icloud',
      `j${String.fromCodePoint(0xe4)}ne@icloud.com`,
    ]) {
      expect(ok(base({ appleId: bad })), bad).toBe(false);
    }
    expect(ok(base({ appleId: 'Jane.Doe+mcp@iCloud.com' }))).toBe(true);
    expect(ok(base({ mail: { address: 'not an address' } }))).toBe(false);
    expect(ok(base({ mail: { senders: ['jane@icloud.com', 'x'] } }))).toBe(false);
    expect(ok(base({ mail: { senders: [] } }))).toBe(false);
  });

  it('accepts glob patterns and refuses control characters and empty patterns', () => {
    expect(ok(base({ calendars: { read: ['Work*', '**'], write: [] } }))).toBe(true);
    expect(ok(base({ mailboxes: { read: ['INBOX\n'] } }))).toBe(false);
    expect(ok(base({ mailboxes: { write: [''] } }))).toBe(false);
    expect(ok(base({ mail: { recipients: ['*@example.com', 'x\u0000'] } }))).toBe(false);
    expect(ok(base({ calendars: { read: ['x'.repeat(257)] } }))).toBe(false);
  });

  it('validates endpoints: https only, no credentials, query or fragment', () => {
    expect(
      ok(
        base({
          endpoints: {
            caldavUrl: 'https://dav.example.com/dav/',
            allowHosts: ['p1.example.com', 'b.example.com:8443'],
          },
        }),
      ),
    ).toBe(true);
    expect(ok(base({ endpoints: { caldavUrl: 'http://dav.example.com' } }))).toBe(false);
    expect(ok(base({ endpoints: { caldavUrl: 'https://u:p@dav.example.com' } }))).toBe(false);
    expect(ok(base({ endpoints: { carddavUrl: 'https://dav.example.com/?x=1' } }))).toBe(false);
    expect(ok(base({ endpoints: { carddavUrl: 'https://dav.example.com/#x' } }))).toBe(false);
    expect(ok(base({ endpoints: { allowHosts: ['https://x.example.com'] } }))).toBe(false);
    expect(ok(base({ endpoints: { allowHosts: ['x.example.com/path'] } }))).toBe(false);
    expect(ok(base({ endpoints: { imap: { host: 'imap.example.com:993' } } }))).toBe(false);
    expect(ok(base({ endpoints: { tls: { verify: false } } }))).toBe(false);
  });

  it('defaults the IMAP and SMTP ports from the security mode', () => {
    const s = settingsSchema.parse(
      base({
        endpoints: {
          imap: { host: 'IMAP.example.com' },
          smtp: { host: 'smtp.example.com', security: 'tls' },
        },
      }),
    );
    expect(s.accounts.personal!.endpoints!.imap).toEqual({ host: 'imap.example.com', port: 993 });
    expect(s.accounts.personal!.endpoints!.smtp).toEqual({
      host: 'smtp.example.com',
      port: 465,
      security: 'tls',
    });
    const starttls = settingsSchema.parse(
      base({ endpoints: { smtp: { host: 'smtp.example.com' } } }),
    );
    expect(starttls.accounts.personal!.endpoints!.smtp).toMatchObject({
      port: 587,
      security: 'starttls',
    });
  });

  it('validates account aliases and defaultAccount', () => {
    const acc = account();
    expect(ok({ version: 1, accounts: { Personal: acc } })).toBe(false);
    expect(ok({ version: 1, accounts: { '-p': acc } })).toBe(false);
    expect(ok({ version: 1, accounts: { ['a'.repeat(33)]: acc } })).toBe(false);
    expect(ok({ ...base(), defaultAccount: 'work' })).toBe(false);
    expect(ok({ ...base(), defaultAccount: 'personal' })).toBe(true);
  });

  it('validates tokens: hash format, existing profile, expiry date', () => {
    const hash = `sha256:${'ab'.repeat(32)}`;
    const withToken = (token: Record<string, unknown>, profiles: Record<string, unknown> = {}) =>
      base({}, { http: { tokens: { laptop: token } }, profiles });
    expect(ok(withToken({ hash }))).toBe(true);
    expect(
      settingsSchema.parse(withToken({ hash: hash.toUpperCase().replace('SHA256', 'sha256') })).http
        .tokens.laptop!.hash,
    ).toBe(hash);
    expect(ok(withToken({ hash: 'ab'.repeat(32) }))).toBe(false);
    expect(ok(withToken({ hash: `sha256:${'ab'.repeat(31)}` }))).toBe(false);
    expect(ok(withToken({ hash, profile: 'missing' }))).toBe(false);
    expect(ok(withToken({ hash, profile: 'default' }))).toBe(true);
    expect(ok(withToken({ hash, profile: 'ro' }, { ro: { readOnly: true } }))).toBe(true);
    expect(ok(withToken({ hash, expires: '2027-02-30' }))).toBe(false);
    expect(ok(withToken({ hash, expires: '30.06.2027' }))).toBe(false);
    expect(ok(withToken({ hash, token: 'icmcp_x' }))).toBe(false);
  });

  it('validates profiles: reserved name, known accounts, disable entries', () => {
    expect(ok(base({}, { profiles: { default: {} } }))).toBe(false);
    expect(ok(base({}, { profiles: { p: { accounts: ['work'] } } }))).toBe(false);
    expect(ok(base({}, { profiles: { p: { accounts: ['personal'] } } }))).toBe(true);
    expect(ok(base({}, { profiles: { p: { disable: ['mail', 'icloud_mail_send'] } } }))).toBe(true);
    expect(ok(base({}, { profiles: { p: { disable: ['guests'] } } }))).toBe(false);
    expect(ok(base({}, { profiles: { p: { outboundConfirm: 'sometimes' } } }))).toBe(false);
  });

  it('validates http host, path and origins', () => {
    expect(ok(base({}, { http: { path: 'mcp' } }))).toBe(false);
    expect(ok(base({}, { http: { host: '0.0.0.0', port: 8443, path: '/x/mcp' } }))).toBe(true);
    expect(ok(base({}, { http: { allowedOrigins: ['https://app.example.com'] } }))).toBe(true);
    expect(ok(base({}, { http: { allowedOrigins: ['https://app.example.com/path'] } }))).toBe(
      false,
    );
    expect(ok(base({}, { http: { tls: { certFile: '/c.pem' } } }))).toBe(false);
  });

  it('accepts every secret source and validates them', () => {
    const good = [
      { source: 'env', name: 'ICLOUD_APP_PASSWORD' },
      { source: 'file', path: '~/secret' },
      { source: 'keyring', service: 's', account: 'a' },
      {
        source: 'bws',
        secretId: '00000000-0000-0000-0000-000000000000',
        serverUrl: 'https://vault.bitwarden.eu',
        accessToken: { source: 'keyring', account: 'bws' },
      },
      { source: '1password', ref: 'op://vault/item/field', account: 'my' },
      {
        source: 'vault',
        path: 'icloud/personal',
        field: 'password',
        mount: 'kv',
        address: 'http://127.0.0.1:8200',
        token: { source: 'env', name: 'VT' },
      },
      { source: 'pass', name: 'icloud/personal' },
      { source: 'command', command: ['/usr/bin/printf', 'x'], timeoutSeconds: 5 },
    ];
    for (const ref of good) expect(ok(base({ password: ref })), ref.source).toBe(true);
    const bad = [
      'abcd-efgh-ijkl-mnop',
      { source: 'plain', value: 'x' },
      { source: 'env', name: 'A-B' },
      { source: 'bws', secretId: 'not-a-uuid' },
      {
        source: 'bws',
        secretId: '00000000-0000-0000-0000-000000000000',
        accessToken: { source: 'bws', secretId: '00000000-0000-0000-0000-000000000000' },
      },
      { source: 'vault', path: 'p', field: 'f', token: { source: 'vault', path: 'p', field: 'f' } },
      {
        source: 'bws',
        secretId: '00000000-0000-0000-0000-000000000000',
        accessToken: { source: 'keyring' },
      },
      { source: '1password', ref: 'vault/item' },
      { source: 'vault', path: '-field=x', field: 'f' },
      { source: 'pass', name: '../x' },
      { source: 'command', command: [] },
      { source: 'env', name: 'X', extra: 1 },
    ];
    for (const ref of bad) expect(ok(base({ password: ref })), JSON.stringify(ref)).toBe(false);
  });

  it('validates tool names and limits', () => {
    expect(ok(base({}, { categories: { mail: { tools: { 'Bad Name': true } } } }))).toBe(false);
    expect(ok(base({}, { categories: { mail: { tools: { other_guest_list: true } } } }))).toBe(
      false,
    );
    expect(ok(base({}, { limits: { maxOutputChars: 1 } }))).toBe(false);
    expect(ok(base({}, { safety: { outbound: { maxPerHour: 0 } } }))).toBe(false);
  });
});

describe('mail address defaults', () => {
  const s = (appleId: string, mail: Record<string, unknown> = {}) =>
    settingsSchema.parse(base({ appleId, mail })).accounts.personal!;

  it('uses the Apple ID for icloud.com, me.com and mac.com only', () => {
    expect(mailAddressOf(s('jane@icloud.com'))).toBe('jane@icloud.com');
    expect(mailAddressOf(s('jane@ME.com'))).toBe('jane@ME.com');
    expect(mailAddressOf(s('jane@mac.com'))).toBe('jane@mac.com');
    expect(mailAddressOf(s('jane@example.com'))).toBeUndefined();
    expect(mailAddressOf(s('jane@example.com', { address: 'jd@icloud.com' }))).toBe(
      'jd@icloud.com',
    );
  });

  it('senders default to the mail address', () => {
    expect(sendersOf(s('jane@icloud.com'))).toEqual(['jane@icloud.com']);
    expect(sendersOf(s('jane@example.com'))).toEqual([]);
    expect(sendersOf(s('jane@icloud.com', { senders: ['a@icloud.com'] }))).toEqual([
      'a@icloud.com',
    ]);
  });
});

describe('settingsJsonSchema', () => {
  it('produces a JSON schema with categories and catalog tools', () => {
    const schema = settingsJsonSchema([
      { name: 'icloud_mailbox_list', category: 'mail', access: 'read', title: 'List mailboxes' },
    ]) as {
      title: string;
      properties: {
        categories: {
          properties: Record<string, { properties: { tools: { properties: object } } }>;
          additionalProperties: boolean;
        };
      };
      additionalProperties: boolean;
    };
    expect(schema.title).toBe('icloud-mcp settings');
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties.categories.properties)).toEqual([
      'core',
      'calendar',
      'reminders',
      'contacts',
      'mail',
    ]);
    expect(schema.properties.categories.additionalProperties).toBe(false);
    expect(
      schema.properties.categories.properties.mail!.properties.tools.properties,
    ).toHaveProperty('icloud_mailbox_list');
    expect(() => JSON.stringify(schema)).not.toThrow();
  });
});

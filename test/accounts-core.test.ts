/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are asserted as loose JSON */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ImapFlow } from 'imapflow';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Settings } from '../src/config/types.js';
import { createAccountRegistry } from '../src/icloud/accounts.js';
import { clearRegisteredSecrets, ConfigError, ICloudError } from '../src/icloud/errors.js';
import type { SmtpTransportLike } from '../src/icloud/smtp-connection.js';
import type { MailStore } from '../src/icloud/types.js';
import { createPolicy } from '../src/policy/policy.js';
import { createServer } from '../src/server/server.js';
import { coreTools } from '../src/tools/core.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import { FAKE_PASSWORD, settingsFrom } from './helpers/fixtures.js';
import { connect, textOf } from './helpers/mcp-harness.js';
import { startServer, type TestServer } from './helpers/server.js';

let pki: TestPki;
let dav: TestServer;
let davStatus = 207;

const PRINCIPAL = `<?xml version="1.0"?><multistatus xmlns="DAV:"><response><href>/</href><propstat><prop><current-user-principal><href>/123/principal/</href></current-user-principal></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`;

beforeAll(async () => {
  pki = createTestPki();
  dav = await startServer(pki.leaf, (_req, res) => {
    res.writeHead(davStatus, { 'Content-Type': 'application/xml' });
    res.end(davStatus === 207 ? PRINCIPAL : '');
  });
});
afterAll(async () => {
  await dav.close();
  pki.cleanup();
});
afterEach(() => {
  davStatus = 207;
  dav.requests.length = 0;
  clearRegisteredSecrets();
});

function settings(extra: Record<string, unknown> = {}): Settings {
  const caFile = path.join(pki.dir, 'ca-copy.pem');
  writeFileSync(caFile, pki.caPem, { mode: 0o644 });
  return settingsFrom({
    defaultAccount: 'personal',
    accounts: {
      personal: {
        appleId: 'jane@icloud.com',
        password: { source: 'env', name: 'TEST_ICLOUD_PASSWORD' },
        endpoints: {
          caldavUrl: `${dav.url}/`,
          carddavUrl: `${dav.url}/`,
          tls: { caFile },
        },
      },
      work: {
        appleId: 'jd@example.com',
        password: { source: 'env', name: 'TEST_WORK_PASSWORD' },
        readOnly: true,
        mail: { imapUser: 'jd-imap@icloud.com' },
      },
    },
    ...extra,
  });
}

const env = { TEST_ICLOUD_PASSWORD: FAKE_PASSWORD };

class FakeImap {
  usable = false;
  capabilities = new Map<string, boolean>([['QUOTA', true]]);
  constructor(readonly options: { auth?: { user: string } }) {}
  on() {
    return this;
  }
  async connect() {
    this.usable = true;
  }
  async getQuota() {
    return { path: 'INBOX', storage: { usage: 1024, limit: 5 * 1024 ** 3 } };
  }
  async logout() {
    this.usable = false;
  }
  close() {
    this.usable = false;
  }
}

describe('AccountRegistry', () => {
  it('lists accounts with mail address, read-only state and the default', () => {
    const registry = createAccountRegistry(settings(), { env });
    expect(registry.aliases()).toEqual(['personal', 'work']);
    expect(registry.defaultAlias()).toBe('personal');
    expect(registry.list()).toEqual([
      {
        alias: 'personal',
        appleId: 'jane@icloud.com',
        mailAddress: 'jane@icloud.com',
        readOnly: false,
        isDefault: true,
      },
      { alias: 'work', appleId: 'jd@example.com', readOnly: true, isDefault: false },
    ]);
  });

  it('names the known aliases for unknown accounts and a missing default', async () => {
    const registry = createAccountRegistry(settings(), { env });
    await expect(registry.get('nope')).rejects.toThrow(
      /Unknown account "nope". Known accounts: personal, work/,
    );
    const noDefault = createAccountRegistry({ ...settings(), defaultAccount: undefined }, { env });
    await expect(noDefault.get()).rejects.toThrow(/No account given and no defaultAccount/);
    const empty = createAccountRegistry(settingsFrom({}), { env });
    await expect(empty.get()).rejects.toThrow(/No iCloud accounts are configured/);
  });

  it('resolves the password lazily, does not cache a failure, and uses endpoints.tls.caFile', async () => {
    const live: NodeJS.ProcessEnv = {};
    const registry = createAccountRegistry(settings(), { env: live });
    const account = await registry.get('personal');
    const caldav = await account.caldav();
    expect(dav.requests).toHaveLength(0);
    await expect(caldav.http.request({ method: 'GET', url: caldav.serverUrl })).rejects.toThrow(
      /TEST_ICLOUD_PASSWORD is not set/,
    );
    live.TEST_ICLOUD_PASSWORD = FAKE_PASSWORD;
    const res = await caldav.http.request({ method: 'GET', url: caldav.serverUrl });
    expect(res.status).toBe(207);
    expect(dav.requests[0]!.headers.authorization).toBe(
      `Basic ${Buffer.from(`jane@icloud.com:${FAKE_PASSWORD}`).toString('base64')}`,
    );
    // The resolved password is registered for redaction.
    expect(new ICloudError(`x ${FAKE_PASSWORD}`, { service: 'imap', code: 'auth' }).message).toBe(
      'x [REDACTED]',
    );
    await registry.close();
  });

  it('mail services default to IMAP and SMTP without connecting, a factory replaces them', async () => {
    let created = 0;
    const registry = createAccountRegistry(settings(), {
      env,
      createImapClient: (options) => (created++, new FakeImap(options) as unknown as ImapFlow),
    });
    const account = await registry.get('personal');
    const imap = await account.imap();
    expect(typeof imap.listMailboxes).toBe('function');
    expect(await account.imap()).toBe(imap);
    expect(typeof (await account.smtp()).send).toBe('function');
    expect(created).toBe(0);
    await registry.close();
    const store = {} as MailStore;
    const withMail = createAccountRegistry(settings(), {
      env,
      services: { mailStore: (ctx) => (expect(ctx.alias).toBe('personal'), store) },
    });
    expect(await (await withMail.get('personal')).imap()).toBe(store);
  });

  it('uses mail.imapUser for IMAP and refuses accounts without a mail address', async () => {
    const users: string[] = [];
    const registry = createAccountRegistry(settings(), {
      env: { ...env, TEST_WORK_PASSWORD: FAKE_PASSWORD },
      createImapClient: (options) => {
        users.push(options.auth!.user);
        return new FakeImap(options) as unknown as ImapFlow;
      },
    });
    const work = await registry.get('work');
    await (await work.imapConnection()).withClient('check', async () => undefined);
    expect(users).toEqual(['jd-imap@icloud.com']);
    const noMail = createAccountRegistry(
      settingsFrom({
        accounts: { x: { appleId: 'x@example.com', password: { source: 'env', name: 'X' } } },
      }),
    );
    await expect((await noMail.get('x')).smtpConnection()).rejects.toThrow(ConfigError);
    await registry.close();
  });
});

describe('core tools', () => {
  async function harness(s: Settings = settings(), profile?: string, smtpFail?: unknown) {
    const transports: string[] = [];
    const accounts = createAccountRegistry(s, {
      env,
      createImapClient: (options) => new FakeImap(options) as unknown as ImapFlow,
      createSmtpTransport: (options) => {
        transports.push(String(options.host));
        const t: SmtpTransportLike = {
          verify: async () => {
            if (smtpFail) throw smtpFail;
            return true;
          },
          sendMail: async () => {
            throw new Error('the check must never send');
          },
          close: () => undefined,
        };
        return t;
      },
    });
    const server = createServer({
      settings: s,
      accounts,
      tools: coreTools,
      log: () => undefined,
      ...(profile ? { policy: createPolicy(s, profile) } : {}),
    });
    return { h: await connect(server), accounts, transports };
  }

  it('icloud_accounts_list shows only the accounts of the session', async () => {
    const s = settings({ profiles: { w: { accounts: ['work'] } } });
    const { h } = await harness(s, 'w');
    const data = JSON.parse(textOf(await h.callTool('icloud_accounts_list'))) as any;
    expect(data.accounts.map((a: any) => a.alias)).toEqual(['work']);
    expect(data.defaultAccount).toBe('work');
    expect(data.globalReadOnly).toBe(false);
  });

  it('icloud_policy shows the effective policy without secret references', async () => {
    const { h } = await harness();
    const text = textOf(await h.callTool('icloud_policy'));
    const data = JSON.parse(text) as any;
    expect(data.profile).toBe('default');
    expect(data.accounts[1]).toMatchObject({ alias: 'work', readOnly: true });
    expect(text).not.toContain('TEST_ICLOUD_PASSWORD');
    expect(text).not.toContain(FAKE_PASSWORD);
  });

  it('icloud_account_check reports each service and the quota', async () => {
    const { h, transports } = await harness();
    const result = await h.callTool('icloud_account_check', {});
    const data = JSON.parse(textOf(result)) as any;
    expect(data).toEqual({
      account: 'personal',
      caldav: { ok: true },
      carddav: { ok: true },
      imap: { ok: true, quota: { storage: { usage: 1024, limit: 5 * 1024 ** 3 } } },
      smtp: { ok: true },
    });
    expect(dav.requests.map((r) => [r.method, r.headers.depth])).toEqual([
      ['PROPFIND', '0'],
      ['PROPFIND', '0'],
    ]);
    expect(transports).toEqual(['smtp.mail.me.com']);
  });

  it('icloud_account_check reports scrubbed errors and skips what is off or missing', async () => {
    davStatus = 401;
    const s = settings({ categories: { contacts: { enabled: false } } });
    const { h } = await harness(
      s,
      undefined,
      Object.assign(new Error(`535 ${FAKE_PASSWORD}`), { code: 'EAUTH' }),
    );
    const data = JSON.parse(textOf(await h.callTool('icloud_account_check', {}))) as any;
    expect(data.caldav.ok).toBe(false);
    expect(data.caldav.error).toMatch(/login failed \(HTTP 401\)/);
    expect(data.carddav).toEqual({ skipped: 'the contacts category is disabled' });
    expect(data.smtp.ok).toBe(false);
    expect(data.smtp.error).toMatch(/login refused/);
    expect(JSON.stringify(data)).not.toContain(FAKE_PASSWORD);

    const noMail = settingsFrom({
      accounts: {
        x: {
          appleId: 'x@example.com',
          password: { source: 'env', name: 'TEST_ICLOUD_PASSWORD' },
          endpoints: {
            caldavUrl: `${dav.url}/`,
            carddavUrl: `${dav.url}/`,
            tls: { caFile: path.join(pki.dir, 'ca-copy.pem') },
          },
        },
      },
    });
    davStatus = 207;
    const { h: h2 } = await harness(noMail);
    const d2 = JSON.parse(textOf(await h2.callTool('icloud_account_check', {}))) as any;
    expect(d2.imap).toEqual({ skipped: 'no mail address configured (mail.address)' });
    expect(d2.smtp).toEqual({ skipped: 'no mail address configured (mail.address)' });
    expect(d2.caldav).toEqual({ ok: true });
  });
});

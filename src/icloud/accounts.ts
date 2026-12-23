import path from 'node:path';
import { CONFIG_FILE_NAME } from '../config/paths.js';
import { mailAddressOf } from '../config/schema.js';
import type { AccountSettings, Settings } from '../config/types.js';
import {
  type AttachmentStore,
  createAttachmentStore,
  protectedFilesOf,
} from '../policy/attachments.js';
import {
  createFileOwnDraftStore,
  ownDraftsPath,
  type OwnDraftStore,
} from '../safety/own-drafts.js';
import { resolveSecret } from '../secrets/resolve.js';
import { CalDavService } from './caldav.js';
import { CardDavService } from './carddav.js';
import { WebDav } from './dav.js';
import { isAppleDavHost, resolveEndpoints, type ResolvedEndpoints } from './endpoints.js';
import { ConfigError, PolicyError } from './errors.js';
import { GATEWAY_HOST, GATEWAY_MAX_BYTES, GatewayClient, isGatewayUrl } from './gateway.js';
import { DavHttp } from './http.js';
import { createImapMailStore } from './imap.js';
import { ImapConnection } from './imap-connection.js';
import { createSmtpMailSender } from './smtp.js';
import { SmtpConnection } from './smtp-connection.js';
import { readCaFile } from './tls.js';
import type { CalDavClient, CardDavClient, MailSender, MailStore } from './types.js';

/*
 * AccountRegistry, docs/architecture.md, "Accounts and endpoints". Service
 * clients are created on first use. The app-specific password is resolved
 * on the first request that needs it, kept in memory only and registered
 * for redaction. A failed resolution is not cached, so fixing the secret
 * source needs no restart, and it only affects that account.
 */

export interface AccountInfo {
  alias: string;
  description?: string;
  appleId: string;
  mailAddress?: string;
  readOnly: boolean;
  isDefault: boolean;
}

export interface AccountClients {
  alias: string;
  /** Account read-only or global read-only. */
  readOnly: boolean;
  /** Resolved endpoints and the host allowlist of the account. */
  endpoints: ResolvedEndpoints;
  caldav(): Promise<CalDavClient>;
  carddav(): Promise<CardDavClient>;
  imap(): Promise<MailStore>;
  smtp(): Promise<MailSender>;
  /**
   * Reads contact photos and managed attachments of events (gateway.ts).
   * Throws a PolicyError for an account on another server than iCloud, its
   * password must not go to Apple. Optional so test fakes can leave it out.
   */
  gateway?(): Promise<GatewayClient>;
  /** The shared IMAP connection, for MailStore implementations and the account check. */
  imapConnection(): Promise<ImapConnection>;
  /** The SMTP connection, for MailSender implementations and the account check. */
  smtpConnection(): Promise<SmtpConnection>;
  /**
   * Download and upload directories (attachments.*) with the settings
   * directory on the upload deny list. Optional so test fakes can leave it
   * out, the mail tools then build a store from the settings alone.
   */
  attachments?(): AttachmentStore;
}

export interface AccountRegistry {
  list(): AccountInfo[];
  aliases(): string[];
  defaultAlias(): string | undefined;
  /** Throws a helpful error listing the aliases. */
  get(alias?: string): Promise<AccountClients>;
  /**
   * The list of drafts this server stored (src/safety/own-drafts.ts), one
   * per process. Optional so test fakes can leave it out, the draft tools
   * then count no draft as their own.
   */
  ownDrafts?(): OwnDraftStore;
}

/** Everything a service factory gets to build a client for one account. */
export interface AccountServiceContext {
  alias: string;
  settings: AccountSettings;
  endpoints: ResolvedEndpoints;
  limits: Settings['limits'];
  imap: ImapConnection;
  smtp: SmtpConnection;
}

/**
 * Builders of the service clients, for tests. Mail defaults to the IMAP and
 * SMTP implementations of src/icloud/imap.ts and smtp.ts.
 */
export interface ServiceFactories {
  mailStore?(ctx: AccountServiceContext): MailStore;
  mailSender?(ctx: AccountServiceContext): MailSender;
}

export interface AccountRegistryOptions {
  /** Receives warnings, never secrets. Defaults to stderr. */
  log?: (msg: string) => void;
  /** Environment used for secret resolution. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  services?: ServiceFactories;
  /** Directory of the settings file, refused as an upload source. */
  settingsDir?: string;
  /** Only for tests: passed to every DavHttp, see DavHttpOptions.lookup. */
  davLookup?: ConstructorParameters<typeof DavHttp>[0]['lookup'];
  /** Only for tests: the https origin that stands in for gateway.icloud.com. */
  gatewayOrigin?: URL;
  /** Only for tests: passed to the IMAP and SMTP connections. */
  createImapClient?: ConstructorParameters<typeof ImapConnection>[0]['createClient'];
  createSmtpTransport?: ConstructorParameters<typeof SmtpConnection>[0]['createTransport'];
}

/** AccountRegistry plus lifecycle control of the created connections. */
export interface ClosableAccountRegistry extends AccountRegistry {
  close(): Promise<void>;
}

function formatAliases(aliases: string[]): string {
  return aliases.length > 0 ? aliases.join(', ') : 'none configured';
}

export function createAccountRegistry(
  settings: Settings,
  options: AccountRegistryOptions = {},
): ClosableAccountRegistry {
  const accounts = new Map<string, AccountSettings>(Object.entries(settings.accounts));
  const aliases = [...accounts.keys()];
  const clients = new Map<string, AccountClients & { close(): Promise<void> }>();

  const defaultAlias = (): string | undefined => {
    if (settings.defaultAccount !== undefined && accounts.has(settings.defaultAccount)) {
      return settings.defaultAccount;
    }
    return aliases.length === 1 ? aliases[0] : undefined;
  };

  const effectiveReadOnly = (account: AccountSettings) => settings.readOnly || account.readOnly;

  function makeClients(alias: string, account: AccountSettings) {
    const endpoints = resolveEndpoints(account);
    const timeoutMs = account.timeoutSeconds * 1000;

    let pending: Promise<string> | undefined;
    const password = (): Promise<string> => {
      pending ??= resolveSecret(account.password, {
        account: alias,
        ...(options.env !== undefined ? { env: options.env } : {}),
      }).catch((err: unknown) => {
        pending = undefined;
        throw err;
      });
      return pending;
    };

    let caPending: Promise<string | undefined> | undefined;
    const ca = (): Promise<string | undefined> => {
      caPending ??= (
        endpoints.caFile !== undefined
          ? readCaFile(endpoints.caFile, alias)
          : Promise.resolve(undefined)
      ).catch((err: unknown) => {
        caPending = undefined;
        throw err;
      });
      return caPending;
    };

    const mailUser = (): string => {
      const address = account.mail.imapUser ?? mailAddressOf(account);
      if (address === undefined) {
        throw new ConfigError(
          `Account "${alias}" has no mail address: set mail.address in the settings file (the Apple ID ${account.appleId} is not an iCloud Mail address).`,
        );
      }
      return address;
    };

    const davClients = new Map<'caldav' | 'carddav', Promise<{ http: DavHttp; dav: WebDav }>>();
    const davFor = (service: 'caldav' | 'carddav') => {
      let p = davClients.get(service);
      if (!p) {
        p = ca().then((extra) => {
          const http = new DavHttp({
            service,
            username: account.appleId,
            password,
            isAllowed: endpoints.isAllowed,
            timeoutMs,
            maxResponseBytes: settings.limits.maxResponseBytes,
            ...(extra !== undefined ? { ca: extra } : {}),
            ...(options.davLookup ? { lookup: options.davLookup } : {}),
          });
          return { http, dav: new WebDav(http, { service, isAllowed: endpoints.isAllowed }) };
        });
        p.catch(() => davClients.delete(service));
        davClients.set(service, p);
      }
      return p;
    };

    // One client per account, so discovery results and the contact list are cached across calls.
    let caldavClient: Promise<CalDavClient> | undefined;
    let carddavClient: Promise<CardDavClient> | undefined;

    let gatewayClient: Promise<GatewayClient> | undefined;
    const gateway = (): Promise<GatewayClient> => {
      const standIn = options.gatewayOrigin;
      const apple =
        isAppleDavHost(endpoints.caldavUrl.hostname) &&
        isAppleDavHost(endpoints.carddavUrl.hostname);
      if (!apple && standIn === undefined) {
        return Promise.reject(
          new PolicyError(
            `Files on ${GATEWAY_HOST} are only loaded for accounts on the servers of iCloud.`,
          ),
        );
      }
      gatewayClient ??= ca()
        .then(
          (extra) =>
            new GatewayClient(
              new DavHttp({
                service: 'dav',
                username: account.appleId,
                password,
                isAllowed: standIn ? (url) => url.origin === standIn.origin : isGatewayUrl,
                maxRedirects: 0,
                timeoutMs,
                maxResponseBytes: Math.min(GATEWAY_MAX_BYTES, settings.limits.maxResponseBytes),
                ...(extra !== undefined ? { ca: extra } : {}),
                ...(options.davLookup ? { lookup: options.davLookup } : {}),
              }),
              standIn,
            ),
        )
        .catch((err: unknown) => {
          gatewayClient = undefined;
          throw err;
        });
      return gatewayClient;
    };

    let imapConn: Promise<ImapConnection> | undefined;
    const imapConnection = (): Promise<ImapConnection> => {
      imapConn ??= ca()
        .then(
          (extra) =>
            new ImapConnection({
              alias,
              host: endpoints.imap.host,
              port: endpoints.imap.port,
              user: mailUser(),
              password,
              timeoutMs,
              maxLiteralBytes: Math.max(
                settings.limits.maxResponseBytes,
                settings.attachments.maxDownloadBytes,
              ),
              ...(extra !== undefined ? { ca: extra } : {}),
              ...(options.createImapClient ? { createClient: options.createImapClient } : {}),
            }),
        )
        .catch((err: unknown) => {
          imapConn = undefined;
          throw err;
        });
      return imapConn;
    };

    let smtpConn: Promise<SmtpConnection> | undefined;
    const smtpConnection = (): Promise<SmtpConnection> => {
      smtpConn ??= ca()
        .then(
          (extra) =>
            new SmtpConnection({
              alias,
              host: endpoints.smtp.host,
              port: endpoints.smtp.port,
              security: endpoints.smtp.security,
              user: mailUser(),
              password,
              timeoutMs,
              ...(extra !== undefined ? { ca: extra } : {}),
              ...(options.createSmtpTransport
                ? { createTransport: options.createSmtpTransport }
                : {}),
            }),
        )
        .catch((err: unknown) => {
          smtpConn = undefined;
          throw err;
        });
      return smtpConn;
    };

    const serviceContext = async (): Promise<AccountServiceContext> => ({
      alias,
      settings: account,
      endpoints,
      limits: settings.limits,
      imap: await imapConnection(),
      smtp: await smtpConnection(),
    });

    let mailStore: MailStore | undefined;
    let mailSender: MailSender | undefined;

    return {
      alias,
      readOnly: effectiveReadOnly(account),
      endpoints,
      caldav(): Promise<CalDavClient> {
        caldavClient ??= davFor('caldav').then(
          ({ http, dav }) =>
            new CalDavService({
              http,
              dav,
              serverUrl: new URL(endpoints.caldavUrl.href),
              isAllowed: endpoints.isAllowed,
            }),
        );
        caldavClient.catch(() => {
          caldavClient = undefined;
        });
        return caldavClient;
      },
      carddav(): Promise<CardDavClient> {
        carddavClient ??= davFor('carddav').then(
          ({ http, dav }) =>
            new CardDavService({
              http,
              dav,
              serverUrl: new URL(endpoints.carddavUrl.href),
              isAllowed: endpoints.isAllowed,
            }),
        );
        carddavClient.catch(() => {
          carddavClient = undefined;
        });
        return carddavClient;
      },
      async imap(): Promise<MailStore> {
        if (!mailStore) {
          const factory = options.services?.mailStore;
          mailStore = factory
            ? factory(await serviceContext())
            : createImapMailStore(await imapConnection());
        }
        return mailStore;
      },
      async smtp(): Promise<MailSender> {
        if (!mailSender) {
          const factory = options.services?.mailSender;
          mailSender = factory
            ? factory(await serviceContext())
            : createSmtpMailSender(await smtpConnection());
        }
        return mailSender;
      },
      attachments: () =>
        createAttachmentStore(settings.attachments, {
          ...(options.settingsDir !== undefined ? { settingsDir: options.settingsDir } : {}),
          protectedFiles: protectedFilesOf(settings, {
            ...(options.settingsDir !== undefined ? { settingsDir: options.settingsDir } : {}),
            ...(options.env !== undefined ? { env: options.env } : {}),
          }),
        }),
      gateway,
      imapConnection,
      smtpConnection,
      async close() {
        await gatewayClient?.then(
          (c) => c.close(),
          () => undefined,
        );
        for (const p of davClients.values()) {
          await p.then(
            ({ http }) => http.close(),
            () => undefined,
          );
        }
        await imapConn?.then(
          (c) => c.close(),
          () => undefined,
        );
        await smtpConn?.then(
          (c) => c.close(),
          () => undefined,
        );
      },
    };
  }

  let ownDrafts: OwnDraftStore | undefined;

  return {
    list(): AccountInfo[] {
      const def = defaultAlias();
      return aliases.map((alias) => {
        const account = accounts.get(alias)!;
        const mailAddress = mailAddressOf(account);
        return {
          alias,
          ...(account.description !== undefined ? { description: account.description } : {}),
          appleId: account.appleId,
          ...(mailAddress !== undefined ? { mailAddress } : {}),
          readOnly: effectiveReadOnly(account),
          isDefault: alias === def,
        };
      });
    },
    aliases: () => [...aliases],
    defaultAlias,
    async get(alias?: string): Promise<AccountClients> {
      const name = alias ?? defaultAlias();
      if (name === undefined) {
        throw new ConfigError(
          aliases.length === 0
            ? 'No iCloud accounts are configured. Add one to the settings file or set ICLOUD_APPLE_ID.'
            : `No account given and no defaultAccount configured. Known accounts: ${formatAliases(aliases)}`,
        );
      }
      const account = accounts.get(name);
      if (!account) {
        throw new ConfigError(
          `Unknown account ${JSON.stringify(name.slice(0, 64))}. Known accounts: ${formatAliases(aliases)}`,
        );
      }
      let client = clients.get(name);
      if (!client) {
        client = makeClients(name, account);
        clients.set(name, client);
      }
      return client;
    },
    ownDrafts() {
      ownDrafts ??= createFileOwnDraftStore({
        path: ownDraftsPath(
          {
            settings,
            ...(options.settingsDir !== undefined
              ? { path: path.join(options.settingsDir, CONFIG_FILE_NAME) }
              : {}),
          },
          options.env,
        ),
        log: options.log ?? ((m) => process.stderr.write(`${m}\n`)),
      });
      return ownDrafts;
    },
    async close() {
      for (const client of clients.values()) await client.close();
      clients.clear();
    },
  };
}

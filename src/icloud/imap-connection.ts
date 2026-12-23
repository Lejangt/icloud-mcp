import { ImapFlow, type ImapFlowOptions, type MailboxObject } from 'imapflow';
import { ICloudError, libraryFailure } from './errors.js';

/** IMAP response codes (RFC 5530 and RFC 3501) with a fixed text, the server's own text is not shown. */
const RESPONSE_TEXT: Record<string, string> = {
  NONEXISTENT: 'the mailbox does not exist',
  TRYCREATE: 'the mailbox does not exist',
  ALREADYEXISTS: 'the mailbox exists already',
  OVERQUOTA: 'the account is over its quota',
  LIMIT: 'a server limit was reached',
  NOPERM: 'the account may not do this',
  INUSE: 'the mailbox is in use, try again later',
  UNAVAILABLE: 'the server is temporarily unavailable',
  SERVERBUG: 'the server reported an internal error',
  CANNOT: 'the server cannot do this',
  EXPUNGEISSUED: 'some messages were deleted meanwhile, list them again',
  CORRUPTION: 'the server reported corrupt data',
  CLIENTBUG: 'the server rejected the command',
  PRIVACYREQUIRED: 'the server requires an encrypted connection',
  CONTACTADMIN: 'the server asks to contact its administrator',
};
/** Other response codes, shown as they are. */
const SAFE_RESPONSE = /^[A-Z][A-Z-]{1,31}$/;
import { clientTlsOptions, isCertificateError } from './tls.js';

/*
 * One ImapFlow connection per account, docs/architecture.md, "IMAP and
 * SMTP": opened lazily on first use, reused while usable, closed after 60
 * seconds without an operation. Implicit TLS, certificate verified, minimum
 * TLS 1.2, ImapFlow's own logger off (it would write protocol lines to
 * stdout, which carries the MCP protocol). Every error that leaves this
 * module is an ICloudError whose message is scrubbed of the password and
 * of every other registered secret.
 *
 * src/icloud/imap.ts implements MailStore on top of withMailbox and
 * withClient.
 */

export interface ImapConnectionOptions {
  alias: string;
  host: string;
  port: number;
  /** Login name: mail.imapUser or the mail address. */
  user: string;
  /** Resolves the app-specific password, called when a connection is opened. */
  password: () => Promise<string>;
  /** Extra CA certificates (PEM) trusted next to the system CAs. */
  ca?: string;
  timeoutMs: number;
  /** Close the connection after this long without an operation. Default 60 s. */
  idleMs?: number;
  /** Largest single literal (message or part) the server may send. */
  maxLiteralBytes?: number;
  /** Only for tests: builds the client instead of `new ImapFlow`. */
  createClient?: (options: ImapFlowOptions) => ImapFlow;
}

export interface MailboxLockOptions {
  /** false selects the mailbox read-only (EXAMINE), so nothing in it can change. */
  write: boolean;
}

const DEFAULT_IDLE_MS = 60_000;

export class ImapConnection {
  private client: ImapFlow | undefined;
  private connecting: Promise<ImapFlow> | undefined;
  private active = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private password: string | undefined;

  constructor(private readonly options: ImapConnectionOptions) {}

  /** The ImapFlow options this connection uses, without the password. */
  clientOptions(pass: string): ImapFlowOptions {
    const o = this.options;
    const literal = o.maxLiteralBytes ?? 64 * 1024 * 1024;
    return {
      host: o.host,
      port: o.port,
      secure: true,
      auth: { user: o.user, pass },
      tls: clientTlsOptions(o.host, o.ca),
      logger: false,
      emitLogs: false,
      logRaw: false,
      disableAutoIdle: true,
      connectionTimeout: o.timeoutMs,
      greetingTimeout: o.timeoutMs,
      socketTimeout: Math.max(o.timeoutMs * 4, 60_000),
      maxLiteralSize: literal,
      maxResponseSize: literal + 1024 * 1024,
      clientInfo: { name: 'icloud-mcp' },
    };
  }

  /** Maps any error to an ICloudError with a scrubbed message. */
  scrub(err: unknown, action: string): ICloudError {
    if (err instanceof ICloudError) return err;
    const where = `IMAP ${action} for account "${this.options.alias}"`;
    const e = err as {
      authenticationFailed?: boolean;
      code?: string;
      responseText?: string;
      serverResponseCode?: string;
    };
    if (e?.authenticationFailed === true || e?.serverResponseCode === 'AUTHENTICATIONFAILED') {
      return new ICloudError(
        `${where} failed: login refused. Check mail.address (or mail.imapUser) and the app-specific password.`,
        { service: 'imap', code: 'auth' },
      );
    }
    if (isCertificateError(err)) {
      return new ICloudError(
        `${where} failed: the TLS certificate was not accepted (${e.code}). Nothing was sent.`,
        { service: 'imap', code: 'tls' },
      );
    }
    if (
      e?.code === 'CONNECT_TIMEOUT' ||
      e?.code === 'ETIMEDOUT' ||
      e?.code === 'GREETING_TIMEOUT'
    ) {
      return new ICloudError(`${where} timed out.`, { service: 'imap', code: 'timeout' });
    }
    /*
     * Fixed texts per kind of error, the text of a NO or BAD answer is never
     * quoted: it can name a mailbox (text from iCloud) or echo an argument.
     * The response code of RFC 5530 stays.
     */
    const response = e?.serverResponseCode?.toUpperCase();
    const known = response !== undefined ? RESPONSE_TEXT[response] : undefined;
    if (known !== undefined) {
      return new ICloudError(`${where} failed: ${known} (${response}).`, {
        service: 'imap',
        code: 'protocol',
      });
    }
    const library = libraryFailure(e?.code);
    if (library !== undefined) {
      return new ICloudError(`${where} failed: ${library.text}.`, {
        service: 'imap',
        code: library.code,
      });
    }
    const shown = response !== undefined && SAFE_RESPONSE.test(response) ? ` (${response})` : '';
    return new ICloudError(`${where} failed: the server answered with an error${shown}.`, {
      service: 'imap',
      code: 'protocol',
    });
  }

  private async open(): Promise<ImapFlow> {
    const pass = await this.options.password();
    this.password = pass;
    const opts = this.clientOptions(pass);
    const client = this.options.createClient ? this.options.createClient(opts) : new ImapFlow(opts);
    // Without a listener an 'error' event would crash the process.
    client.on('error', () => {
      if (this.client === client) this.client = undefined;
    });
    client.on('close', () => {
      if (this.client === client) this.client = undefined;
    });
    try {
      await client.connect();
    } catch (err) {
      client.close();
      throw this.scrub(err, 'login');
    }
    return client;
  }

  /** The connected client, opened on first use and reused while usable. */
  private async acquire(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client;
    this.client = undefined;
    this.connecting ??= this.open().then(
      (client) => {
        this.client = client;
        this.connecting = undefined;
        return client;
      },
      (err: unknown) => {
        this.connecting = undefined;
        throw err;
      },
    );
    return this.connecting;
  }

  private begin(): void {
    this.active++;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private end(): void {
    this.active = Math.max(0, this.active - 1);
    if (this.active > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.active === 0) void this.close();
    }, this.options.idleMs ?? DEFAULT_IDLE_MS);
    this.idleTimer.unref?.();
  }

  /**
   * Runs `fn` with the connected client, for operations without a selected
   * mailbox (LIST, STATUS, CREATE, RENAME, DELETE, QUOTA, APPEND).
   */
  async withClient<T>(action: string, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    this.begin();
    try {
      const client = await this.acquire();
      return await fn(client);
    } catch (err) {
      throw this.scrub(err, action);
    } finally {
      this.end();
    }
  }

  /**
   * Selects `path` under imapflow's mailbox lock and runs `fn`. Calls on the
   * same connection are serialized by the lock. With `write: false` the
   * mailbox is opened read-only (EXAMINE). The lock is released when `fn`
   * settles.
   */
  async withMailbox<T>(
    path: string,
    options: MailboxLockOptions,
    fn: (client: ImapFlow, mailbox: MailboxObject) => Promise<T>,
  ): Promise<T> {
    return this.withClient(`access to a mailbox`, async (client) => {
      const lock = await client.getMailboxLock(path, { readOnly: !options.write });
      try {
        const mailbox = client.mailbox;
        if (!mailbox) {
          throw new ICloudError('The mailbox could not be selected.', {
            service: 'imap',
            code: 'protocol',
          });
        }
        return await fn(client, mailbox);
      } finally {
        lock.release();
      }
    });
  }

  /** Logs out and drops the connection. The next operation opens a new one. */
  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const client = this.client;
    this.client = undefined;
    if (!client) return;
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

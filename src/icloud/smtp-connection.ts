import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import type { SmtpSecurity } from '../config/types.js';
import { ICloudError, libraryFailure } from './errors.js';

/** Error codes of nodemailer and Node, shown as they are. */
const SAFE_CODE = /^[A-Z][A-Z_]{1,39}$/;
import { clientTlsOptions, isCertificateError } from './tls.js';

/*
 * SMTP transport per account, docs/architecture.md, "IMAP and SMTP":
 * STARTTLS required on the submission port (or implicit TLS when the
 * endpoint says so), certificates verified, minimum TLS 1.2, nodemailer's
 * logger off. File and URL access of nodemailer is switched off, so an
 * attachment or body can never be read from a local path or fetched from a
 * URL: content is always passed as a buffer. Errors are scrubbed of the
 * password and every other registered secret.
 *
 * src/icloud/smtp.ts implements MailSender on top of this.
 */

export interface SmtpConnectionOptions {
  alias: string;
  host: string;
  port: number;
  security: SmtpSecurity;
  /** Login name: mail.imapUser or the mail address. */
  user: string;
  /** Resolves the app-specific password, called when the transport is created. */
  password: () => Promise<string>;
  /** Extra CA certificates (PEM) trusted next to the system CAs. */
  ca?: string;
  timeoutMs: number;
  /** Only for tests: builds the transport instead of nodemailer.createTransport. */
  createTransport?: (options: SMTPTransport.Options) => SmtpTransportLike;
}

/** The part of a nodemailer transporter this module uses. */
export interface SmtpTransportLike {
  verify(): Promise<true>;
  sendMail(mail: SmtpEnvelopeMail): Promise<SMTPTransport.SentMessageInfo>;
  close(): void;
}

/** A prepared message: the raw source and the envelope recipients (Bcc included). */
export interface SmtpEnvelopeMail {
  envelope: { from: string; to: string[] };
  raw: Buffer;
}

export class SmtpConnection {
  private transport: Promise<SmtpTransportLike> | undefined;
  private password: string | undefined;

  constructor(private readonly options: SmtpConnectionOptions) {}

  /** The nodemailer options of this connection. */
  transportOptions(pass: string): SMTPTransport.Options {
    const o = this.options;
    return {
      host: o.host,
      port: o.port,
      secure: o.security === 'tls',
      requireTLS: o.security === 'starttls',
      ignoreTLS: false,
      auth: { user: o.user, pass },
      tls: clientTlsOptions(o.host, o.ca),
      logger: false,
      debug: false,
      disableFileAccess: true,
      disableUrlAccess: true,
      connectionTimeout: o.timeoutMs,
      greetingTimeout: o.timeoutMs,
      socketTimeout: Math.max(o.timeoutMs * 2, 60_000),
    };
  }

  /** Maps any error to an ICloudError with a scrubbed message. */
  scrub(err: unknown, action: string): ICloudError {
    if (err instanceof ICloudError) return err;
    const where = `SMTP ${action} for account "${this.options.alias}"`;
    const e = err as { code?: string; responseCode?: number; response?: string; command?: string };
    if (e?.code === 'EAUTH' || e?.responseCode === 535) {
      return new ICloudError(
        `${where} failed: login refused. Check mail.address (or mail.imapUser) and the app-specific password.`,
        { service: 'smtp', code: 'auth' },
      );
    }
    if (
      isCertificateError(err) ||
      (e?.code === 'ESOCKET' && isCertificateError((err as { cause?: unknown }).cause))
    ) {
      return new ICloudError(
        `${where} failed: the TLS certificate was not accepted. Nothing was sent.`,
        {
          service: 'smtp',
          code: 'tls',
        },
      );
    }
    if (e?.code === 'ETIMEDOUT' || (e?.code === 'ETLS' && /timeout/i.test(String(e.response)))) {
      return new ICloudError(`${where} timed out.`, { service: 'smtp', code: 'timeout' });
    }
    /*
     * Fixed texts per kind of error, the reply of the server is never quoted:
     * a RCPT TO answer names the refused address, which in a reply comes from
     * a third party message (Reply-To), and other answers can echo headers.
     * The status code stays.
     */
    const status =
      typeof e?.responseCode === 'number' && Number.isInteger(e.responseCode)
        ? ` (SMTP ${e.responseCode})`
        : SAFE_CODE.test(String(e?.code))
          ? ` (${e!.code})`
          : '';
    if (e?.code === 'EENVELOPE') {
      // nodemailer raises it for a refused MAIL FROM, every RCPT TO refused or a DATA refused
      // before 354, the content is sent only after 354, so nothing left in any case.
      const command = String(e.command ?? '').toUpperCase();
      const what =
        command === 'MAIL FROM'
          ? 'the server refused the sender'
          : command === 'DATA'
            ? 'the server refused the message before it was sent'
            : command === 'RCPT TO'
              ? 'every recipient was rejected'
              : 'the server refused the envelope';
      return new ICloudError(`${where} failed: ${what}${status}, nothing was sent.`, {
        service: 'smtp',
        code: 'not-allowed',
      });
    }
    if (e?.code === 'EMESSAGE') {
      return new ICloudError(`${where} failed: the server refused the message${status}.`, {
        service: 'smtp',
        code: 'protocol',
      });
    }
    if (typeof e?.responseCode !== 'number') {
      const library = libraryFailure(e?.code);
      if (library !== undefined) {
        return new ICloudError(`${where} failed: ${library.text}.`, {
          service: 'smtp',
          code: library.code,
        });
      }
    }
    return new ICloudError(`${where} failed: the server answered with an error${status}.`, {
      service: 'smtp',
      code: e?.code === 'ECONNECTION' || e?.code === 'ESOCKET' ? 'connection' : 'protocol',
    });
  }

  private getTransport(): Promise<SmtpTransportLike> {
    this.transport ??= this.options.password().then(
      (pass) => {
        this.password = pass;
        const opts = this.transportOptions(pass);
        return this.options.createTransport
          ? this.options.createTransport(opts)
          : (nodemailer.createTransport(opts) as unknown as SmtpTransportLike);
      },
      (err: unknown) => {
        this.transport = undefined;
        throw err;
      },
    );
    return this.transport;
  }

  /** Connects and logs in without sending anything. */
  async verify(): Promise<void> {
    try {
      await (await this.getTransport()).verify();
    } catch (err) {
      throw this.scrub(err, 'login check');
    }
  }

  /**
   * Sends a prepared message. The envelope carries every recipient (Bcc
   * included), the raw source must not contain a Bcc header.
   */
  async send(
    mail: SmtpEnvelopeMail,
  ): Promise<{ messageId?: string; accepted: string[]; rejected: string[] }> {
    try {
      const info = await (await this.getTransport()).sendMail(mail);
      const list = (v: unknown) =>
        (Array.isArray(v) ? v : []).map((a) =>
          typeof a === 'string' ? a : String((a as { address?: string }).address ?? ''),
        );
      return {
        ...(typeof info.messageId === 'string' ? { messageId: info.messageId } : {}),
        accepted: list(info.accepted),
        rejected: list(info.rejected),
      };
    } catch (err) {
      throw this.scrub(err, 'send');
    }
  }

  close(): void {
    const pending = this.transport;
    this.transport = undefined;
    void pending?.then(
      (t) => t.close(),
      () => undefined,
    );
  }
}

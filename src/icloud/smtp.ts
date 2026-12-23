import { randomBytes } from 'node:crypto';
import MailComposer from 'nodemailer/lib/mail-composer';
import { normalizeAddress } from '../policy/glob.js';
import { ICloudError, markNotSent } from './errors.js';
import type { SmtpConnection } from './smtp-connection.js';
import type { MailAddress, MailSender, OutgoingMessage, SentMessage } from './types.js';

/*
 * MailSender over one SmtpConnection, docs/architecture.md, "IMAP and SMTP".
 * Messages are built here with nodemailer's MailComposer and handed to the
 * connection as raw source plus envelope, so:
 *
 * - Bcc recipients are only in the envelope, never in a header of what is
 *   sent or stored in Sent.
 * - Every address is the normalized addr-spec the policy checked
 *   (src/policy/glob.ts), never a display name the mailer could read as
 *   another address.
 * - File and URL access of MailComposer is off: content is always a buffer,
 *   an attachment can never name a local path or a URL.
 * - The Message-ID carries the domain of the From address, as Apple Mail does.
 * - Header values that could break the header block (line breaks, other
 *   control characters) are refused before anything is built.
 */

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/;
/** Display names longer than this are refused, a name is a few words. */
const MAX_NAME_CHARS = 200;
const MAX_SUBJECT_CHARS = 998;

function invalid(message: string): ICloudError {
  return markNotSent(new ICloudError(message, { service: 'smtp', code: 'invalid' }));
}

function address(a: MailAddress, field: string): { name: string; address: string } {
  const normalized = normalizeAddress(a.address);
  if (normalized === undefined) throw invalid(`${field} is not a plain mail address.`);
  const name = a.name ?? '';
  if (CONTROL.test(name) || name.length > MAX_NAME_CHARS) {
    throw invalid(`The display name of ${field} contains control characters or is too long.`);
  }
  return { name, address: normalized };
}

function addresses(list: MailAddress[] | undefined, field: string) {
  return (list ?? []).map((a) => address(a, field));
}

/** A Message-ID `<random@domain>` with the domain of the sender. */
export function newMessageId(from: string): string {
  const domain = from.slice(from.lastIndexOf('@') + 1);
  return `<${randomBytes(16).toString('hex')}@${domain}>`;
}

const MESSAGE_ID = /^<[\x21-\x3b\x3d\x3f-\x7e]+@[\x21-\x3b\x3d\x3f-\x7e]+>$/;

/**
 * Whether `value` can go into In-Reply-To or References: `<left@right>` of
 * printable ASCII. A reply drops other ids of the original instead of
 * failing on them (src/tools/mail/outbound.ts, threading()).
 */
export function isThreadingId(value: string): boolean {
  return value.length <= 998 && MESSAGE_ID.test(value);
}

function threadingId(value: string, field: string): string {
  if (!isThreadingId(value)) throw invalid(`${field} is not a valid Message-ID.`);
  return value;
}

export interface BuiltMessage {
  source: Buffer;
  messageId: string;
  /** Envelope sender and every recipient, Bcc included, normalized. */
  envelope: { from: string; to: string[] };
}

/**
 * Builds the RFC 5322 source of `message`. Throws an ICloudError marked as
 * not sent for values that cannot be put into a header safely. The
 * Message-ID is always made here from random bytes (newMessageId), no field
 * of `message` sets it: src/safety/own-drafts.ts relies on that.
 */
export async function buildMessage(
  message: OutgoingMessage,
  options: { keepBcc?: boolean; date?: Date } = {},
): Promise<BuiltMessage> {
  const from = address(message.from, 'The From address');
  const to = addresses(message.to, 'A To address');
  const cc = addresses(message.cc, 'A Cc address');
  const bcc = addresses(message.bcc, 'A Bcc address');
  const replyTo = addresses(message.replyTo, 'A Reply-To address');
  if (to.length + cc.length + bcc.length === 0 && !options.keepBcc) {
    throw invalid('The message has no recipient.');
  }
  if (CONTROL.test(message.subject) || message.subject.length > MAX_SUBJECT_CHARS) {
    throw invalid('The subject contains line breaks or control characters, or is too long.');
  }
  const inReplyTo =
    message.inReplyTo !== undefined ? threadingId(message.inReplyTo, 'In-Reply-To') : undefined;
  const references = (message.references ?? []).map((r) => threadingId(r, 'References'));
  const messageId = newMessageId(from.address);

  const composer = new MailComposer({
    from,
    to,
    cc,
    ...(options.keepBcc ? { bcc } : {}),
    ...(replyTo.length > 0 ? { replyTo } : {}),
    subject: message.subject,
    text: message.text,
    messageId,
    date: options.date ?? new Date(),
    ...(inReplyTo !== undefined ? { inReplyTo } : {}),
    ...(references.length > 0 ? { references } : {}),
    attachments: (message.attachments ?? []).map((a) => ({
      filename: a.filename,
      content: a.content,
      ...(a.contentType !== undefined ? { contentType: a.contentType } : {}),
    })),
    textEncoding: 'quoted-printable',
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  const node = composer.compile();
  // A draft keeps its Bcc header so the user sees the recipients when opening it.
  node.keepBcc = options.keepBcc === true;
  const source = await node.build();
  return {
    source,
    messageId,
    envelope: {
      from: from.address,
      to: [...new Set([...to, ...cc, ...bcc].map((a) => a.address))],
    },
  };
}

export function createSmtpMailSender(conn: SmtpConnection): MailSender {
  return {
    async build(message, options = {}) {
      return (await buildMessage(message, options)).source;
    },

    async send(message): Promise<SentMessage> {
      const built = await buildMessage(message);
      try {
        const info = await conn.send({ envelope: built.envelope, raw: built.source });
        return {
          messageId: built.messageId,
          accepted: info.accepted,
          rejected: info.rejected,
          source: built.source,
        };
      } catch (err) {
        // A refused login or certificate, or every recipient refused, fails before the message is handed over.
        if (
          err instanceof ICloudError &&
          (err.code === 'auth' || err.code === 'tls' || err.code === 'not-allowed')
        ) {
          throw markNotSent(err);
        }
        throw err;
      }
    },

    verify: () => conn.verify(),
  };
}

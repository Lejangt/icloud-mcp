import { z } from 'zod';
import { markNotSent, PolicyError } from '../../icloud/errors.js';
import { isThreadingId } from '../../icloud/smtp.js';
import { MAX_REFERENCES, type ParsedMessage } from '../../icloud/message.js';
import type { MailAddress, OutgoingAttachment, OutgoingMessage } from '../../icloud/types.js';
import { sanitizeFileName } from '../../policy/attachments.js';
import { normalizeAddress } from '../../policy/glob.js';
import type { ToolContext } from '../../server/registry.js';
import { bodyPart, describeRecipients, quote, quoteText } from '../targets.js';
import { alias } from './access.js';
import { MAX_SUBJECT_CHARS, headerText, formatAddresses } from './output.js';
import { CONTENT_TYPE } from './attachments.js';
import type { Original } from './original.js';

/*
 * Building, describing and sending outbound messages: new ones, replies and forwards.
 */

const MAX_ADDRESSES = 100;

/** Longest body accepted at all. The confirmation question refuses more than 20000 escaped characters. */
const MAX_BODY_CHARS = 200_000;

// eslint-disable-next-line no-control-regex
const HEADER_BREAKING_CHAR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export const addressList = z
  .array(z.string().max(320))
  .max(MAX_ADDRESSES)
  .describe('Plain mail addresses (local@domain) without display names.');

export const subjectArg = z
  .string()
  .max(MAX_SUBJECT_CHARS)
  .refine((s) => !HEADER_BREAKING_CHAR.test(s), 'no line breaks or control characters');

export const bodyArg = z
  .string()
  .max(MAX_BODY_CHARS)
  .describe('Plain text body. HTML is never sent.');

/** Runs `fn` and marks every failure as raised before anything was sent. */
export async function beforeSending<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw markNotSent(err instanceof Error ? err : new Error(String(err)));
  }
}

export function plain(addresses: readonly string[]): MailAddress[] {
  // The framework checked these as plain addresses, the normalized form is what is sent.
  return addresses.map((a) => ({ address: normalizeAddress(a) ?? a }));
}

/** The normalized addresses among every string of the call's arguments. */
function givenAddresses(args: unknown, into = new Set<string>(), depth = 0): Set<string> {
  if (typeof args === 'string') {
    const a = normalizeAddress(args);
    if (a !== undefined) into.add(a);
  } else if (depth < 8 && args !== null && typeof args === 'object') {
    for (const v of Object.values(args)) givenAddresses(v, into, depth + 1);
  }
  return into;
}

/**
 * The accepted and rejected recipients of a sent message. An address the
 * call's arguments contain is named, one the tool took from the original
 * message (Reply-To, To, Cc of a received mail) is text from a third party:
 * accepted ones are counted, rejected ones named by their position in the
 * order to, cc, bcc, as in the refusals of the framework.
 */
function deliveryReport(
  message: OutgoingMessage,
  sent: { accepted: string[]; rejected: string[] },
  args: unknown,
): Record<string, unknown> {
  const given = givenAddresses(args);
  const order = [...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])].map(
    (a) => normalizeAddress(a.address) ?? a.address,
  );
  const split = (list: string[]) => {
    const named: string[] = [];
    const others: string[] = [];
    for (const raw of list) {
      const a = normalizeAddress(raw) ?? raw;
      if (given.has(a)) named.push(a);
      else others.push(a);
    }
    return { named, others };
  };
  const accepted = split(sent.accepted);
  const rejected = split(sent.rejected);
  const positions = rejected.others.map((a) => order.indexOf(a) + 1).filter((p) => p > 0);
  const hidden = accepted.others.length > 0 || rejected.others.length > 0;
  return {
    accepted: accepted.named,
    rejected: rejected.named,
    ...(accepted.others.length > 0 ? { acceptedFromOriginal: accepted.others.length } : {}),
    ...(rejected.others.length > 0
      ? { rejectedFromOriginal: rejected.others.length, rejectedPositions: positions }
      : {}),
    ...(hidden
      ? {
          recipientsNote:
            'Addresses taken from the original message are not named: accepted ones are counted, ' +
            'rejected ones given by their position in the order to, cc, bcc.',
        }
      : {}),
  };
}

/** Sends and stores the copy in Sent. A failed copy never fails the call, the mail is out. */
export async function sendAndStore(ctx: ToolContext, message: OutgoingMessage, args: unknown) {
  const sender = await beforeSending(() => ctx.account.smtp());
  const sent = await sender.send(message);
  const result: Record<string, unknown> = {
    sent: true,
    messageId: sent.messageId,
    ...deliveryReport(message, sent, args),
  };
  const account = ctx.settings.accounts[alias(ctx)];
  if (account?.mail.saveToSent === false) return { ...result, savedToSent: false };
  try {
    const store = await ctx.account.imap();
    const sentBox = await store.resolveMailbox('sent');
    if (!ctx.policy.canWriteMailbox(alias(ctx), sentBox)) {
      return {
        ...result,
        savedToSent: false,
        note: 'The Sent mailbox is not in mailboxes.write, no copy was stored.',
      };
    }
    await store.append(sentBox, sent.source, { flags: ['\\Seen'] });
    return { ...result, savedToSent: true };
  } catch (err) {
    ctx.log(
      `mail sent, but the copy in Sent failed: ${err instanceof Error ? err.message : 'error'}`,
    );
    return {
      ...result,
      savedToSent: false,
      note: 'The message was sent, but storing the copy in Sent failed. Do not send it again.',
    };
  }
}

/*
 * The question has one line for everything but the body: confirmMessage
 * (src/server/confirm.ts) shows hidden and misleading characters there as
 * \uXXXX. Parts are separated with "; " and list entries with
 * ", ". The body follows at the end with its line breaks, every line
 * behind "| " (bodyPart).
 */
async function recipientList(ctx: ToolContext, label: string, addresses: string[]) {
  const entries = (await describeRecipients(ctx, addresses)).split('\n').map((l) => l.trim());
  return `${label} ${entries.join(', ')}`;
}

export async function outboundTarget(
  ctx: ToolContext,
  parts: {
    from: string;
    to: string[];
    cc?: string[];
    bcc?: string[];
    subject: string;
    body: string;
    attachments: string[];
    context?: string;
  },
): Promise<string> {
  const lines = [`from ${quote(parts.from)}`];
  if (parts.context) lines.push(parts.context);
  lines.push(await recipientList(ctx, 'to', parts.to));
  if (parts.cc && parts.cc.length > 0) lines.push(await recipientList(ctx, 'cc', parts.cc));
  if (parts.bcc && parts.bcc.length > 0) lines.push(await recipientList(ctx, 'bcc', parts.bcc));
  lines.push(`subject ${quoteText(parts.subject)}`);
  lines.push(
    parts.attachments.length > 0 ? `attachments ${parts.attachments.join(', ')}` : 'no attachments',
  );
  lines.push(bodyPart(parts.body));
  return lines.join('; ');
}

/* ----------------------------------------------------------- reply logic */

/**
 * Recipients of a reply: Reply-To, else From. Reply all adds To and Cc of
 * the original. The account's own addresses are left out, except when that
 * leaves nobody (a reply to a message the account sent goes to its
 * recipients).
 */
export function replyRecipients(
  message: ParsedMessage,
  own: ReadonlySet<string>,
  all: boolean,
): { to: string[]; cc: string[] } {
  const key = (a: MailAddress) => normalizeAddress(a.address) ?? a.address;
  const isOwn = (a: MailAddress) => own.has(key(a));
  const primary = message.replyTo.length > 0 ? message.replyTo : message.from;
  let to = primary.filter((a) => !isOwn(a));
  if (to.length === 0 && primary.some(isOwn)) to = message.to.filter((a) => !isOwn(a));
  const toKeys = new Set(to.map(key));
  const cc = all
    ? [...message.to, ...message.cc].filter((a) => !isOwn(a) && !toKeys.has(key(a)))
    : [];
  const unique = (list: MailAddress[]) => [...new Set(list.map(key))];
  return { to: unique(to), cc: unique(cc).filter((a) => !toKeys.has(a)) };
}

/**
 * Threading headers of a reply. Ids of the original that cannot go into a
 * header (src/icloud/smtp.ts, isThreadingId) are dropped: a third party
 * could otherwise make every reply to its thread fail, after the user
 * confirmed it.
 */
export function threading(message: ParsedMessage): { inReplyTo?: string; references?: string[] } {
  const id =
    message.messageId !== undefined && isThreadingId(message.messageId)
      ? message.messageId
      : undefined;
  const references = [...message.references.filter(isThreadingId), ...(id ? [id] : [])].slice(
    -MAX_REFERENCES,
  );
  return {
    ...(id !== undefined ? { inReplyTo: id } : {}),
    ...(references.length > 0 ? { references } : {}),
  };
}

/** The text of a forward: the note, a header block of the original and its visible text. */
export function forwardText(note: string | undefined, message: ParsedMessage): string {
  const header = [
    '---------- Forwarded message ----------',
    `From: ${formatAddresses(message.from)}`,
    ...(message.date ? [`Date: ${message.date.toUTCString()}`] : []),
    `Subject: ${headerText(message.subject)}`,
    `To: ${formatAddresses(message.to)}`,
    ...(message.cc.length > 0 ? [`Cc: ${formatAddresses(message.cc)}`] : []),
  ].join('\n');
  const start = note !== undefined && note.trim() !== '' ? `${note}\n\n` : '';
  return `${start}${header}\n\n${message.text}`;
}

export function forwardAttachments(ctx: ToolContext, original: Original): OutgoingAttachment[] {
  const out: OutgoingAttachment[] = [];
  let total = 0;
  for (const a of original.message.attachments) {
    if (a.inline) continue;
    const content = original.contents.get(a.partId);
    if (!content) continue;
    total += content.length;
    if (total > ctx.settings.attachments.maxUploadBytes) {
      throw new PolicyError(
        `The attachments of the original have more than attachments.maxUploadBytes (${ctx.settings.attachments.maxUploadBytes}) bytes. Forward without attachments (includeAttachments false), or from the Mail app.`,
        'too-large',
      );
    }
    out.push({
      filename: sanitizeFileName(a.filename ?? `attachment-${a.partId}`),
      content,
      contentType: CONTENT_TYPE.test(a.contentType) ? a.contentType : 'application/octet-stream',
    });
  }
  return out;
}

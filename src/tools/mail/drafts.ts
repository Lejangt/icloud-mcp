import { createHash } from 'node:crypto';
import { ICloudError, PolicyError } from '../../icloud/errors.js';
import { headerValuesOf } from '../../icloud/imap.js';
import { isThreadingId } from '../../icloud/smtp.js';
import {
  MAX_REFERENCES,
  type ParsedMessage,
  parseMessageWithAttachments,
} from '../../icloud/message.js';
import type { MailAddress, MailStore, MessageRef, OutgoingAttachment } from '../../icloud/types.js';
import { attachmentName, draftAttachmentType } from '../../policy/draft-attachments.js';
import { normalizeAddress } from '../../policy/glob.js';
import { CLOSED_OWN_DRAFTS, type OwnDraftStore } from '../../safety/own-drafts.js';
import { sanitizeText } from '../../safety/untrusted.js';
import type { ToolContext } from '../../server/registry.js';
import { type Field, longField, plainField, quote, quoteText, textField } from '../targets.js';
import { formatMessageId, parseMessageId } from './ids.js';
import { alias, readableMailbox, writableMailbox, fromOf, maxFetchBytes } from './access.js';
import { headerText } from './output.js';
import { CONTENT_TYPE } from './attachments.js';

/*
 * Drafts: the checks of their addresses, the drafts this server stored, and what a new
 * version of a draft keeps and loses.
 */

/**
 * The checks of an outbound message for a draft, which is not sent and so
 * not checked by the framework: the From address against mail.senders, the
 * recipients against mail.recipients and safety.outbound.maxRecipients. A
 * draft is one click away from being sent. Returns the normalized sender.
 */
export function checkDraft(
  ctx: ToolContext,
  args: {
    from?: string | undefined;
    to: string[];
    cc?: string[] | undefined;
    bcc?: string[] | undefined;
  },
): string {
  const sender = ctx.policy.checkSender(alias(ctx), fromOf(ctx, args.from));
  if (!sender.ok) throw new PolicyError(`The draft was not stored: ${sender.reason}.`);
  const all = [...args.to, ...(args.cc ?? []), ...(args.bcc ?? [])];
  if (all.some((a) => normalizeAddress(a) === undefined)) {
    throw new PolicyError('A recipient is not a plain mail address (local@domain).', 'invalid');
  }
  const denied = [
    ...new Set(ctx.policy.checkRecipients(alias(ctx), all).map((a) => normalizeAddress(a) ?? a)),
  ];
  if (denied.length > 0) {
    throw new PolicyError(
      `The draft was not stored: mail.recipients of account "${alias(ctx)}" does not allow ` +
        `${denied.map((a) => quote(a)).join(', ')}. Only the user can allow more recipients, in the settings file.`,
    );
  }
  const count = new Set(all.map((a) => normalizeAddress(a))).size;
  const max = ctx.settings.safety.outbound.maxRecipients;
  if (count > max) {
    throw new PolicyError(
      `The draft was not stored: ${count} recipients, safety.outbound.maxRecipients allows at most ${max} per message.`,
    );
  }
  return sender.address;
}

export function hasDraftFlag(flags: readonly string[]): boolean {
  // IMAP flags are case insensitive (RFC 3501, 2.3.2).
  return flags.some((f) => f.toLowerCase() === '\\draft');
}

/*
 * Only drafts this server stored can be changed or trashed by the draft
 * tools: icloud_draft_create and icloud_draft_update record the Message-ID
 * of every draft they store in the list of src/safety/own-drafts.ts (as a
 * SHA-256, in own-drafts.json next to untrusted-state.json), and
 * icloud_draft_update and icloud_draft_delete refuse a draft whose
 * Message-ID is not in it, before any content of the draft is loaded. The
 * user's own drafts are the user's to edit, an agent that read a message
 * with hidden instructions must not rewrite or remove them.
 *
 * The draft carries no mark of its own, so nothing of this server reaches a
 * recipient when the user sends it from the Mail app. The Message-ID is
 * made by buildMessage (src/icloud/smtp.ts) from 16 random bytes, no tool
 * argument sets it. Only messages in the Drafts mailbox with the \Draft
 * flag are taken. Into Drafts with \Draft only the user's mail clients and
 * this server put messages: incoming mail lands in the inbox and never
 * carries \Draft, which no sender can set, so a third party that reuses a
 * known Message-ID gets nothing. The "Read and drafts" profile has no tool
 * that moves, copies or flags messages. With every tool on,
 * icloud_message_move can move mail into Drafts, but icloud_message_flag
 * cannot set \Draft (only seen, flagged, answered and keywords).
 *
 * When the user edits such a draft in the Mail app, the app may keep its
 * Message-ID, and the draft then holds what the user wrote. So the content
 * is compared with the digest of the list (isAsStored). A draft that is as
 * this server stored it changes without a question, any other one, also one
 * recorded without a digest by an older version, only after the user saw
 * its content and confirmed.
 *
 * When the list cannot be read (broken, untrusted, a registry without one),
 * no draft counts as this server's (fail closed).
 */

/** The list of drafts this server stored, closed when the registry has none. */
export function ownDraftsOf(ctx: ToolContext): OwnDraftStore {
  return ctx.accounts.ownDrafts?.() ?? CLOSED_OWN_DRAFTS;
}

/** Refusal for a draft whose Message-ID is not in the list of drafts this server stored. */
function notOwnDraft(id: string): PolicyError {
  return new PolicyError(
    `Draft ${quote(id)} was not created by this server (it is not in the server's list of drafts it ` +
      'stored), so the draft tools do not change, delete or send it: the user edits and sends their own ' +
      'drafts in the Mail app. Nothing was changed. To suggest a change, tell the user, or create a new draft with ' +
      'icloud_draft_create.',
  );
}

/**
 * The Message-ID of each UID, refused unless every UID is in `mailbox`, has
 * exactly one Message-ID and that one is in the list of drafts this server
 * stored. Loads only the Message-ID header field.
 */
export async function checkOwnDrafts(
  ctx: ToolContext,
  store: MailStore,
  mailbox: string,
  uidValidity: string,
  uids: number[],
  ids: string[],
): Promise<string[]> {
  const values = await store.headerValues(mailbox, uidValidity, uids, 'Message-ID');
  const own = ownDraftsOf(ctx);
  const out: string[] = [];
  for (const [i, uid] of uids.entries()) {
    const found = values.get(uid);
    if (found === undefined) throw draftNotFound(ids[i]!);
    const messageId = found.length === 1 ? found[0]! : undefined;
    if (messageId === undefined || !isThreadingId(messageId) || !own.isOwn(alias(ctx), messageId)) {
      throw notOwnDraft(ids[i]!);
    }
    out.push(messageId);
  }
  return out;
}

/** The Message-ID buildMessage wrote into `source`, read back from its header block. */
export function builtMessageId(source: Buffer): string {
  const text = source.subarray(0, 256 * 1024).toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const values = headerValuesOf(
    Buffer.from(end === -1 ? text : text.slice(0, end), 'latin1'),
    'Message-ID',
  );
  if (values.length !== 1 || !isThreadingId(values[0]!)) {
    throw new ICloudError('The draft could not be built with a Message-ID, nothing was stored.', {
      service: 'imap',
      code: 'protocol',
    });
  }
  return values[0]!;
}

/**
 * Digest of everything a draft says: its Message-ID, addresses with names,
 * subject, threading headers, text and attachments. Of the parsed message
 * and not of its source, so a mail server may fold headers, encode anew or
 * add headers of its own without making the draft look edited. Every part
 * that a mail client can change and that a recipient could see is in it, an
 * HTML part shows in textSource.
 */
export function draftDigest(message: ParsedMessage, contents: ReadonlyMap<string, Buffer>): string {
  const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
  const people = (list: MailAddress[]) => list.map((a) => [a.name ?? '', a.address]);
  return sha256(
    JSON.stringify([
      'icloud-mcp draft v1',
      message.messageId ?? null,
      message.inReplyTo ?? null,
      message.references,
      ...[message.from, message.sender, message.replyTo].map(people),
      ...[message.to, message.cc, message.bcc].map(people),
      message.subject ?? '',
      message.textSource,
      sha256(message.text),
      message.attachments.map((a) => [
        a.filename ?? null,
        a.contentType,
        a.inline,
        sha256(contents.get(a.partId) ?? Buffer.alloc(0)),
      ]),
    ]),
  );
}

/** True when a draft is still what this server stored, so nothing the user wrote is in it. */
export function isAsStored(
  ctx: ToolContext,
  draft: Pick<LoadedDraft, 'messageId' | 'digest'>,
): boolean {
  const stored = ownDraftsOf(ctx).digestOf(alias(ctx), draft.messageId);
  return stored !== undefined && stored === draft.digest;
}

/** Why a draft that is not as stored needs the user, for a refusal and for the question. */
export const NOT_AS_STORED =
  'it is no longer what this server stored, the user or a mail app changed it, or an older version of this ' +
  'server stored it';

/** The same for a draft over the read limit, whose content cannot be compared. */
export const TOO_LARGE_TO_CHECK =
  'it is too large to be read here, so it cannot be checked whether it is still what this server stored';

/** The content of a draft for a question about what the user may have written, in full. */
export function draftFields(message: ParsedMessage, sizeOf: (partId: string) => number): Field[] {
  const people = (label: string, list: MailAddress[]) =>
    list.map((a) =>
      plainField(label, quote(a.address) + (a.name ? ` named ${quoteText(a.name)}` : '')),
    );
  const hidden = message.findings.hiddenRemoved;
  return [
    ...people('from', message.from),
    ...people('reply to', message.replyTo),
    ...people('to', message.to),
    ...people('cc', message.cc),
    ...people('bcc', message.bcc),
    textField('subject', message.subject ?? ''),
    ...message.attachments.map((a) =>
      plainField('attachment', `${quoteText(a.filename ?? '')} (${sizeOf(a.partId)} bytes)`),
    ),
    ...(hidden > 0
      ? [plainField('hidden text', `(${hidden} hidden parts of the HTML text, not shown here)`)]
      : []),
    longField(message.textSource === 'html' ? 'text without its formatting' : 'text', message.text),
  ];
}

/** What the list of own drafts gets for a draft built by this server. */
export async function ownDraftEntry(source: Buffer): Promise<{ add: string; digest: string }> {
  const { message, contents } = await parseMessageWithAttachments(source, {
    maxBodyChars: Number.MAX_SAFE_INTEGER,
    removeHidden: true,
  });
  return { add: builtMessageId(source), digest: draftDigest(message, contents) };
}

/** Note for a result when a stored draft could not be put on the list of own drafts. */
export const NOT_RECORDED =
  'The draft is stored, but the server could not record it as its own (its list of drafts cannot ' +
  'be written, see the server log or icloud-mcp doctor), so icloud_draft_update and ' +
  'icloud_draft_delete refuse it, and icloud_draft_send does too. Tell the user, who can change, ' +
  'send or delete it in the Mail app.';

function draftNotFound(id: string): PolicyError {
  return new PolicyError(
    `Draft ${quote(id)} was not found, it may have been sent, moved or deleted. Nothing was changed, list the drafts again.`,
    'not-found',
  );
}

export function notADraft(id: string): PolicyError {
  return new PolicyError(
    `Message ${quote(id)} is not a draft: only messages in the Drafts mailbox with the \\Draft flag can be ` +
      'changed or deleted with the draft tools. Nothing was changed.',
    'invalid',
  );
}

export interface LoadedDraft {
  /** The server's path of the Drafts mailbox. */
  drafts: string;
  ref: MessageRef;
  /** The id with the server's path, for the audit log. */
  id: string;
  /** Its Message-ID, checked against the list of drafts this server stored. */
  messageId: string;
  message: ParsedMessage;
  contents: Map<string, Buffer>;
  /** The names of the header fields of the old draft, lower case, in order, without repeats. */
  headerNames: string[];
  /** SHA-256 of the message as fetched, hex. */
  sha256: string;
  /** draftDigest of the message. */
  digest: string;
}

/** The field names of the header block of a message source, lower case and unique. */
function headerNamesOf(source: Buffer): string[] {
  const text = source.subarray(0, 256 * 1024).toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const names = new Set<string>();
  for (const line of (end === -1 ? text : text.slice(0, end)).split(/\r?\n/)) {
    if (line === '' || line.startsWith(' ') || line.startsWith('\t')) continue;
    const colon = line.indexOf(':');
    if (colon > 0) names.add(line.slice(0, colon).trim().toLowerCase());
  }
  return [...names];
}

/** The parsed content of a draft, fetched in full with BODY.PEEK. */
export async function readDraft(ctx: ToolContext, store: MailStore, ref: MessageRef) {
  const fetched = await store.fetchMessage(ref, { maxBytes: maxFetchBytes(ctx) });
  const { message, contents } = await parseMessageWithAttachments(fetched.source, {
    maxBodyChars: Number.MAX_SAFE_INTEGER,
    removeHidden: ctx.settings.safety.untrustedContent.removeHiddenHtml,
  });
  return { fetched, message, contents, digest: draftDigest(message, contents) };
}

const loadedDrafts = new WeakMap<ToolContext, Map<string, Promise<LoadedDraft>>>();

/**
 * A draft by its id, loaded once per call context (confirmation question and
 * handler see the same draft). Refused unless the message is in the Drafts
 * mailbox, which must be writable, its Message-ID is on the list of drafts
 * this server stored, and it carries \Draft. Fetched with
 * BODY.PEEK, so \Seen is not set, and in full: a cut draft cannot be rebuilt.
 */
export function loadDraft(ctx: ToolContext, id: string): Promise<LoadedDraft> {
  let perCall = loadedDrafts.get(ctx);
  if (!perCall) {
    perCall = new Map();
    loadedDrafts.set(ctx, perCall);
  }
  let pending = perCall.get(id);
  if (!pending) {
    pending = (async () => {
      const store = await ctx.account.imap();
      const parsed = parseMessageId(id);
      const mailbox = await readableMailbox(ctx, store, parsed.mailbox);
      const drafts = await writableMailbox(ctx, store, 'drafts');
      if (mailbox !== drafts) throw notADraft(id);
      const ref = { ...parsed, mailbox };
      // The list first, so a draft of the user is refused before its content is loaded.
      const [messageId] = await checkOwnDrafts(
        ctx,
        store,
        drafts,
        ref.uidValidity,
        [ref.uid],
        [id],
      );
      const { fetched, message, contents, digest } = await readDraft(ctx, store, ref);
      if (!hasDraftFlag(fetched.flags)) throw notADraft(id);
      return {
        drafts,
        ref,
        id: formatMessageId(ref),
        messageId: messageId!,
        message,
        contents,
        headerNames: headerNamesOf(fetched.source),
        sha256: createHash('sha256').update(fetched.source).digest('hex'),
        digest,
      };
    })();
    perCall.set(id, pending);
  }
  return pending;
}

interface DraftFields {
  from?: string | undefined;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
}

/** The fields of the new version: each given argument, else the value of the old draft. */
export function mergedDraft(
  draft: LoadedDraft,
  args: {
    from?: string | undefined;
    to?: string[] | undefined;
    cc?: string[] | undefined;
    bcc?: string[] | undefined;
    subject?: string | undefined;
    body?: string | undefined;
  },
): DraftFields {
  const m = draft.message;
  if (args.body === undefined && m.textSource === 'html') {
    throw new PolicyError(
      'The draft has formatted (HTML) text, and this server writes plain text drafts only. Give the ' +
        'complete new text in body (the formatting is lost), or change the draft in the Mail app. ' +
        'Nothing was changed.',
      'invalid',
    );
  }
  const addresses = (list: MailAddress[]) => list.map((a) => a.address);
  const from = args.from ?? m.from[0]?.address;
  return {
    ...(from !== undefined ? { from } : {}),
    to: args.to ?? addresses(m.to),
    cc: args.cc ?? addresses(m.cc),
    bcc: args.bcc ?? addresses(m.bcc),
    subject: args.subject ?? headerText(m.subject),
    body: args.body ?? m.text,
  };
}

/**
 * The attachments the new version keeps: all of the old draft except those
 * named in `remove`, by partId or by file name as icloud_message_get shows
 * them. A name that matches nothing, or several attachments, is refused.
 * Every kept attachment passes the checks of name and type that new ones
 * pass: the parser shows the parts of an embedded message as attachments
 * of the draft, and a draft from an older version of this server may hold
 * a type that is refused now.
 */
export function keptAttachments(
  draft: LoadedDraft,
  remove: string[] | undefined,
): OutgoingAttachment[] {
  const drop = removedParts(draft, remove);
  const kept: OutgoingAttachment[] = [];
  for (const a of draft.message.attachments) {
    if (drop.has(a.partId)) continue;
    const content = draft.contents.get(a.partId);
    if (!content) {
      throw new ICloudError('An attachment of the draft could not be read, nothing was changed.', {
        service: 'imap',
        code: 'protocol',
      });
    }
    // The name may come from a third party (an embedded message), the refusals name the part.
    const label = `Attachment ${a.partId} of the draft`;
    let filename: string;
    let contentType: string;
    try {
      filename = attachmentName(a.filename ?? `attachment-${a.partId}`, label);
      contentType = draftAttachmentType(
        CONTENT_TYPE.test(a.contentType) ? a.contentType : 'application/octet-stream',
        filename,
        label,
      );
    } catch (err) {
      if (!(err instanceof PolicyError)) throw err;
      throw new PolicyError(
        `${err.message} Leave it out with removeAttachments (partId ${a.partId}), or change the draft ` +
          'in the Mail app.',
        'invalid',
      );
    }
    kept.push({ filename, content, contentType });
  }
  return kept;
}

/**
 * The partIds of the old draft that `remove` names, by partId or by file
 * name. A name that matches nothing, or several attachments, is refused.
 */
export function removedParts(draft: LoadedDraft, remove: string[] | undefined): Set<string> {
  const list = draft.message.attachments;
  const drop = new Set<string>();
  for (const entry of remove ?? []) {
    let matches = list.filter((a) => a.partId === entry);
    if (matches.length === 0) {
      // icloud_message_get shows names after the text normalization of the safety layer.
      matches = list.filter(
        (a) =>
          a.filename !== undefined &&
          (a.filename === entry || sanitizeText(a.filename).text === entry),
      );
    }
    if (matches.length === 0) {
      throw new PolicyError(
        `The draft has no attachment ${quote(entry)}. Give a partId or a file name as icloud_message_get lists them.`,
        'not-found',
      );
    }
    if (matches.length > 1) {
      throw new PolicyError(
        `The draft has several attachments named ${quote(entry)}, give the partId instead (icloud_message_get lists it).`,
        'invalid',
      );
    }
    drop.add(matches[0]!.partId);
  }
  return drop;
}

/** The threading headers of the old draft that can go into a header again. */
export function keptThreading(message: ParsedMessage): {
  inReplyTo?: string;
  references?: string[];
} {
  const inReplyTo =
    message.inReplyTo !== undefined && isThreadingId(message.inReplyTo)
      ? message.inReplyTo
      : undefined;
  const references = message.references.filter(isThreadingId).slice(-MAX_REFERENCES);
  return {
    ...(inReplyTo !== undefined ? { inReplyTo } : {}),
    ...(references.length > 0 ? { references } : {}),
  };
}

/** Header fields icloud_draft_update writes again, or names in the list of what was lost on its own. */
const REBUILT_HEADERS: ReadonlySet<string> = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'date',
  'message-id',
  'in-reply-to',
  'references',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'reply-to',
  'sender',
]);
const SHOWN_HEADER_NAME = /^[a-z0-9-]{1,64}$/;
const MAX_SHOWN_HEADERS = 20;

/**
 * What the new version of a draft no longer has, as short English phrases
 * for the user: the rebuild keeps addresses, subject, plain text, threading
 * headers and attachments, nothing else. Fields the call replaced are not
 * listed. Header names and part ids only, no values, the draft content does
 * not reach the result.
 */
export function lostInRebuild(
  draft: LoadedDraft,
  args: {
    from?: string | undefined;
    to?: string[] | undefined;
    cc?: string[] | undefined;
    bcc?: string[] | undefined;
    inReplyTo?: string | undefined;
    removeAttachments?: string[] | undefined;
  },
  removed: ReadonlySet<string>,
): string[] {
  const m = draft.message;
  const lost: string[] = [];
  const named = (list: MailAddress[]) => list.some((a) => (a.name ?? '').trim() !== '');
  const names = (
    [
      ['From', m.from, args.from],
      ['To', m.to, args.to],
      ['Cc', m.cc, args.cc],
      ['Bcc', m.bcc, args.bcc],
    ] as const
  )
    .filter(([, list, given]) => given === undefined && named(list))
    .map(([field]) => field);
  if (names.length > 0) {
    lost.push(`display names in ${names.join(', ')} (only the addresses are kept)`);
  }
  if (args.from === undefined && m.from.length > 1) lost.push('From addresses after the first');
  if (m.replyTo.length > 0) lost.push('the Reply-To header');
  if (m.sender.length > 0) lost.push('the Sender header');
  if (args.inReplyTo === undefined) {
    if (m.inReplyTo !== undefined && !isThreadingId(m.inReplyTo))
      lost.push('the In-Reply-To header');
    const kept = m.references.filter(isThreadingId).slice(-MAX_REFERENCES);
    if (kept.length < m.references.length) lost.push('entries of the References header');
  }
  if (m.textSource === 'html')
    lost.push('the formatting of the text (HTML), the new text is plain');
  const other = draft.headerNames.filter((n) => !REBUILT_HEADERS.has(n));
  if (other.length > 0) {
    const shown = other.filter((n) => SHOWN_HEADER_NAME.test(n)).slice(0, MAX_SHOWN_HEADERS);
    const rest = other.length - shown.length;
    lost.push(
      `other header fields: ${[...shown, ...(rest > 0 ? [`${rest} more`] : [])].join(', ')}`,
    );
  }
  const inline = m.attachments.filter((a) => a.inline && !removed.has(a.partId));
  if (inline.length > 0) {
    lost.push(
      `inline placement of parts ${inline.map((a) => a.partId).join(', ')}, they are normal attachments now`,
    );
  }
  return lost;
}

export function draftIdOf(res: { uidValidity?: string; uid?: number }): string | undefined {
  return res.uid !== undefined && res.uidValidity !== undefined
    ? formatMessageId({ mailbox: 'drafts', uidValidity: res.uidValidity, uid: res.uid })
    : undefined;
}

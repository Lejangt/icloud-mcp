import { z } from 'zod';
import { ICloudError, PolicyError } from '../../icloud/errors.js';
import type { MessageRef, OutgoingAttachment, PartStructure } from '../../icloud/types.js';
import { sanitizeFileName, type UploadFile } from '../../policy/attachments.js';
import { attachmentName, draftAttachmentType } from '../../policy/draft-attachments.js';
import { hasPdfMagic, needsPdfMagic, UPLOAD_ID_PATTERN } from '../../server/uploads/store.js';
import type { ToolContext } from '../../server/registry.js';
import { quote } from '../targets.js';
import { formatMessageId, parseMessageId } from './ids.js';
import { readableMailbox } from './access.js';
import { CONTENT_TYPE, attachmentStore, readAttachments } from './attachments.js';
import { countDownload, draftByteRoom, draftBytesRefusalFor } from './draft-limits.js';

/*
 * A draft can carry attachments from three sources besides the ones an
 * updated draft keeps:
 *
 * - `attachments`, files from attachments.uploadDirs. Local files leave the
 *   machine for the mailbox, so a draft with them is confirmed by the user.
 * - `attachmentContent`, content the caller gives in the call (base64 or
 *   text). The caller has it already, nothing leaves the machine, no question.
 *   A remote server (HTTP transport) has no files of the agent, this is how
 *   the agent attaches what it wrote.
 * - `forwardAttachments`, attachments of messages in readable mailboxes.
 *   Third party content moves only from one mailbox of the account into
 *   another, no question either.
 *
 * Every name is sanitized like a saved attachment, and a name with an
 * extension of DANGEROUS_EXTENSIONS is refused, whatever
 * keepDangerousExtensions says: that switch is about files saved here, a
 * draft is one click away from being sent to someone else. Web pages, SVG
 * images, XML and XSLT are refused as well (DRAFT_REFUSED_EXTENSIONS,
 * DRAFT_REFUSED_TYPES), and so are mail messages and multipart containers
 * (eml, msg, message/*, multipart/*): a mail parser opens an attached
 * message/rfc822 part and shows its attachments as if they were the
 * draft's own, so an embedded message would carry names and types past
 * every check here (an .exe or a login page in a forwarded .eml). The type
 * checked is the type written: the given one, else the one nodemailer
 * derives from the name (detectMimeType), which is then set explicitly.
 * The attachments an updated draft keeps pass the same checks of name and
 * type, so nothing a draft got in another way survives an update.
 * All attachments of the draft together, kept ones included, stay within
 * attachments.maxUploadBytes, and the planned draft within the hourly
 * byte budget of safety.drafts.
 * Sizes of content and upload files are checked before anything is decoded
 * or read, base64 content by the length of the string, attachments of other
 * messages by their BODYSTRUCTURE entry before only the part is loaded.
 */

const MAX_CONTENT_ATTACHMENTS = 10;
const MAX_FORWARDED_ATTACHMENTS = 10;
export const MAX_REMOVED_ATTACHMENTS = 50;
/**
 * Largest attachment given as content, whatever attachments.maxUploadBytes
 * allows. It bounds the string the schema accepts, the HTTP transport takes
 * far less (MAX_BODY_BYTES in src/server/http.ts, 1 MiB per request).
 */
const MAX_CONTENT_BYTES = 20 * 1024 * 1024;
const MAX_BASE64_CHARS = 4 * Math.ceil(MAX_CONTENT_BYTES / 3);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const PART_ID = /^[0-9]{1,5}(\.[0-9]{1,5}){0,15}$/;

/** One attachment given as content, also for attachments of events. */
export const contentAttachmentItem = z.strictObject({
  filename: z
    .string()
    .min(1)
    .max(255)
    .describe(
      'File name in the message, for example "summary.pdf". Sanitized like a saved attachment. ' +
        'Names with an extension that can run code (exe, js, docm and more), web pages, SVG ' +
        'images and XML (html, htm, xhtml, xht, shtml, mht, mhtml, svg, svgz, xml, xsl, xslt) and ' +
        'mail messages (eml, msg) are refused.',
    ),
  contentBase64: z
    .string()
    .max(MAX_BASE64_CHARS)
    .optional()
    .describe(
      'The content in standard base64 (A-Z, a-z, 0-9, +, /, padded with =), without line breaks. ' +
        'Give exactly one of contentBase64 and text.',
    ),
  text: z
    .string()
    .max(MAX_CONTENT_BYTES)
    .optional()
    .describe(
      'The content as text, stored as UTF-8, for .txt, .csv, .md, .ics, .vcf and the like.',
    ),
  contentType: z
    .string()
    .regex(CONTENT_TYPE)
    .optional()
    .describe(
      'MIME type such as application/pdf. Default: derived from the file name. Web pages, SVG, ' +
        'XML and XSLT (text/html, application/xhtml+xml, image/svg+xml, text/xml, application/xml, ' +
        'application/xslt+xml), mail messages (message/*) and multipart types are refused.',
    ),
});

export const contentAttachmentsArg = z
  .array(contentAttachmentItem)
  .max(MAX_CONTENT_ATTACHMENTS)
  .optional()
  .describe(
    'Attachments whose content is given in this call, for files the agent wrote or converted itself. ' +
      'No confirmation is asked, nothing leaves the machine of the server. All attachments of the draft ' +
      'together are limited by attachments.maxUploadBytes. Over the HTTP transport one request is at most ' +
      '1 MiB, which leaves roughly 780 KB of base64 content (or about 1 MB of text) per call, less the ' +
      'other arguments. Larger files: attach them in the Mail app.',
  );

/** An attachment of a message in a readable mailbox, also for attachments of events. */
export const messageAttachmentItem = z.strictObject({
  messageId: z
    .string()
    .min(3)
    .max(1100)
    .describe(
      'Id of the message that has the attachment, as icloud_message_list or icloud_message_search return it.',
    ),
  partId: z
    .string()
    .regex(PART_ID)
    .describe('partId of the attachment as icloud_message_get lists it.'),
});

export const forwardAttachmentsArg = z
  .array(messageAttachmentItem)
  .max(MAX_FORWARDED_ATTACHMENTS)
  .optional()
  .describe(
    'Attachments to copy from messages in readable mailboxes, for example to pass on a document that ' +
      'arrived by mail. Nothing leaves the account. Same name, type and size rules as attachmentContent. ' +
      'Only the attachment is loaded, its size is checked before.',
  );

export interface ContentAttachmentArg {
  filename: string;
  contentBase64?: string | undefined;
  text?: string | undefined;
  contentType?: string | undefined;
}

export interface ForwardAttachmentArg {
  messageId: string;
  partId: string;
}

export type UploadRefArg = string | { uploadId: string; filename?: string | undefined };

interface DraftAttachmentArgs {
  attachments?: string[] | undefined;
  attachmentSha256?: string[] | undefined;
  attachmentContent?: ContentAttachmentArg[] | undefined;
  forwardAttachments?: ForwardAttachmentArg[] | undefined;
  uploads?: UploadRefArg[] | undefined;
}

const MAX_UPLOADED_ATTACHMENTS = 10;
export const SHA256_ARG = /^[0-9a-fA-F]{64}$/;

/** A file uploaded over a link of icloud_draft_upload, also for attachments of events. */
export const uploadItem = z.union([
  z.string().regex(UPLOAD_ID_PATTERN).describe('uploadId as icloud_draft_upload returned it.'),
  z.strictObject({
    uploadId: z
      .string()
      .regex(UPLOAD_ID_PATTERN)
      .describe('uploadId as icloud_draft_upload returned it.'),
    filename: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe('File name in the message instead of the one given for the link.'),
  }),
]);

export const uploadsArg = z
  .array(uploadItem)
  .max(MAX_UPLOADED_ATTACHMENTS)
  .optional()
  .describe(
    'Files uploaded over a link of icloud_draft_upload, by uploadId. An upload can be attached to ' +
      'several drafts until it expires (http.uploads.keepHours after the upload), only by the client ' +
      'that requested the link. Same name, type and size rules as attachmentContent, no confirmation.',
  );

/**
 * Files uploaded over links of icloud_draft_upload, read from the staging
 * directory and checked against their recorded size and SHA-256
 * (UploadAccess.take). A new name passes the same checks as the name of the
 * link, a PDF by name or type must start with the PDF signature.
 */
export function linkedUploads(
  ctx: ToolContext,
  refs: UploadRefArg[] | undefined,
  entryName: (index: number) => string = (i) => `uploads entry ${i + 1}`,
): PendingContent[] {
  if (!refs || refs.length === 0) return [];
  const access = ctx.uploads;
  if (!access) throw uploadsUnavailable();
  const ids = refs.map((r) => (typeof r === 'string' ? r : r.uploadId));
  const files = access.take(ids);
  ctx.audit({ uploadIds: [...new Set(ids)] });
  return files.map((f, i) => {
    const ref = refs[i]!;
    const entry = entryName(i);
    const rename = typeof ref === 'string' ? undefined : ref.filename;
    const name = rename ?? f.filename;
    // The name of the link passed these checks already, they run again for a new name and as a
    // second line behind the upload state.
    const filename = attachmentName(name, `The attachment ${quote(sanitizeFileName(name))}`);
    const contentType = draftAttachmentType(f.contentType, filename, entry);
    if (needsPdfMagic(filename, contentType) && !hasPdfMagic(f.content)) {
      throw new PolicyError(
        `${entry} is named or typed as PDF but does not start with %PDF-. Nothing was stored.`,
        'invalid',
      );
    }
    return { filename, size: f.content.length, contentType, read: () => f.content };
  });
}

/** Refuses `uploads` before anything is loaded when this transport has no upload links. */
export function checkUploadsAvailable(ctx: ToolContext, args: DraftAttachmentArgs): void {
  if ((args.uploads?.length ?? 0) > 0 && !ctx.uploads) throw uploadsUnavailable();
}

export function uploadsUnavailable(): PolicyError {
  return new PolicyError(
    'Upload links work only over the HTTP transport of a server with a public URL ' +
      '(http.uploads.publicUrl or http.oauth.publicUrl). Attach the file with attachmentContent, or ' +
      'from attachments.uploadDirs, instead.',
    'not-allowed',
  );
}

/** Decoded bytes of a checked base64 string, from its length alone. */
function base64Bytes(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

export interface PendingContent {
  filename: string;
  size: number;
  /** The checked type the attachment is written with. */
  contentType: string;
  /** Decodes the content, called only after every size check passed. */
  read(): Buffer;
}

/** Checks the attachments given as content without decoding any of them. */
export function pendingContent(
  list: ContentAttachmentArg[] | undefined,
  entryName: (index: number) => string = (i) => `attachmentContent entry ${i + 1}`,
): PendingContent[] {
  return (list ?? []).map((a, i) => {
    const entry = entryName(i);
    if ((a.contentBase64 === undefined) === (a.text === undefined)) {
      throw new PolicyError(`${entry} needs exactly one of contentBase64 and text.`, 'invalid');
    }
    const label = `The attachment ${quote(sanitizeFileName(a.filename))}`;
    const filename = attachmentName(a.filename, label);
    const contentType = draftAttachmentType(a.contentType, filename, label);
    if (a.contentBase64 !== undefined) {
      const b64 = a.contentBase64;
      if (b64.length % 4 !== 0 || !BASE64.test(b64)) {
        throw new PolicyError(
          `${entry} is not valid base64: use the standard alphabet (A-Z, a-z, 0-9, +, /) padded with =, ` +
            'without line breaks or spaces.',
          'invalid',
        );
      }
      return {
        filename,
        size: base64Bytes(b64),
        contentType,
        read: () => Buffer.from(b64, 'base64'),
      };
    }
    const text = a.text!;
    return {
      filename,
      size: Buffer.byteLength(text, 'utf8'),
      contentType,
      read: () => Buffer.from(text, 'utf8'),
    };
  });
}

interface AttachmentPlan {
  kept: OutgoingAttachment[];
  content: PendingContent[];
  /** Files uploaded over links of icloud_draft_upload. */
  linked: PendingContent[];
  uploads: UploadFile[];
  forwarded: Array<OutgoingAttachment & { from: string }>;
}

function tooLargeDraft(ctx: ToolContext, kept: boolean): PolicyError {
  return new PolicyError(
    `The attachments of the draft${kept ? ', the ones it keeps included,' : ''} have more than ` +
      `attachments.maxUploadBytes (${ctx.settings.attachments.maxUploadBytes}) bytes together. ` +
      'The draft was not stored. Attach large files in the Mail app.',
    'too-large',
  );
}

/**
 * Checks every attachment of a draft and its size, in the order that costs
 * least: names and the sizes of content (no decoding), the sizes of upload
 * files (no reading), then the attachments of other messages. Nothing is
 * decoded or read from the upload directories here. `textBytes` is the size
 * of subject and text: with the attachments it must fit into what is left
 * of safety.drafts.maxBytesPerHour, and attachments of other messages are
 * downloaded only within that room (draftByteRoom).
 */
export async function planAttachments(
  ctx: ToolContext,
  args: DraftAttachmentArgs,
  textBytes: number,
  kept: OutgoingAttachment[] = [],
): Promise<AttachmentPlan> {
  const max = ctx.settings.attachments.maxUploadBytes;
  const hourRoom = draftByteRoom(ctx) - textBytes;
  let total = 0;
  /** The refusal for a draft of `planned` attachment bytes: over maxUploadBytes, else over the hour. */
  const tooLarge = (planned: number): PolicyError =>
    planned > max
      ? tooLargeDraft(ctx, kept.length > 0)
      : draftBytesRefusalFor(ctx, planned + textBytes);
  const add = (bytes: number) => {
    total += bytes;
    if (total > max || total > hourRoom) throw tooLarge(total);
  };
  if (hourRoom < 0) throw tooLarge(0);
  for (const a of kept) add(a.content.length);
  const content = pendingContent(args.attachmentContent);
  for (const c of content) add(c.size);
  const linked = linkedUploads(ctx, args.uploads);
  for (const c of linked) add(c.size);
  const uploads: UploadFile[] = [];
  if (args.attachments && args.attachments.length > 0) {
    const store = attachmentStore(ctx);
    for (const p of args.attachments) {
      const file = await store.resolveUploadFile(p);
      add(file.size);
      uploads.push(file);
    }
  }
  const before = total;
  const forwarded = await forwardedAttachments(
    ctx,
    args.forwardAttachments ?? [],
    Math.min(max, hourRoom) - before,
    (needed) => tooLarge(before + needed),
  );
  for (const a of forwarded) add(a.content.length);
  return { kept, content, linked, uploads, forwarded };
}

/**
 * The smallest decoded size a part of `size` stored bytes can have. Base64
 * stores 3 bytes in 4 characters plus line breaks, and RFC 2045 sets no
 * shortest line, so half the stored size is the bound that never refuses a
 * part that would fit. Quoted-printable stores a byte in at most 3. The
 * download is capped at the remaining budget anyway, this only saves the
 * download of a part that cannot fit.
 */
export function minimumDecodedBytes(part: PartStructure): number {
  if (part.encoding === 'base64') return Math.floor(part.size / 2);
  if (part.encoding === 'quoted-printable') return Math.floor(part.size / 3);
  return part.size;
}

/**
 * True when the part is something a mail client shows as an attachment:
 * not a multipart node and not the text of the message (text/plain or
 * text/html without a name and without disposition attachment).
 */
export function isAttachmentPart(part: PartStructure): boolean {
  if (part.multipart) return false;
  const isText = part.type === 'text/plain' || part.type === 'text/html';
  return !(isText && part.disposition !== 'attachment' && part.filename === undefined);
}

/** Downloaded parts per call context: the confirmation question and the handler share them. */
const fetchedParts = new WeakMap<ToolContext, Map<string, Promise<Buffer>>>();

/**
 * Attachments of other messages for a draft. Every entry is checked first
 * by its BODYSTRUCTURE entry (readable mailbox, an attachment part, name,
 * content type and the smallest size it can have), without loading any
 * content. Then only the parts are downloaded, never the whole message,
 * each capped at what is left of `budget`. Every download counts in
 * safety.drafts.maxBytesPerHour at once (countDownload), stored or not, so
 * a loop of calls that fail after the download cannot load without limit.
 * `tooLarge` gets the bytes that did not fit. An attachment of an event
 * passes `options` of its own: it is no draft and does not count as one.
 */
export async function forwardedAttachments(
  ctx: ToolContext,
  entries: ForwardAttachmentArg[],
  budget: number,
  tooLarge: (needed: number) => PolicyError,
  options: { entryName?: (index: number) => string; countAsDraft?: boolean } = {},
): Promise<Array<OutgoingAttachment & { from: string }>> {
  if (entries.length === 0) return [];
  if (budget <= 0) throw tooLarge(1);
  const store = await ctx.account.imap();
  const planned: Array<{
    ref: MessageRef;
    id: string;
    partId: string;
    filename: string;
    contentType: string;
    minimum: number;
  }> = [];
  let reserved = 0;
  for (const [i, f] of entries.entries()) {
    const entry = options.entryName?.(i) ?? `forwardAttachments entry ${i + 1}`;
    const parsed = parseMessageId(f.messageId);
    const mailbox = await readableMailbox(ctx, store, parsed.mailbox);
    const ref = { ...parsed, mailbox };
    const part = await store.partStructure(ref, f.partId);
    if (!part || !isAttachmentPart(part)) {
      throw new PolicyError(
        `${entry}: the message has no attachment with this partId. Call icloud_message_get for the part ids.`,
        'not-found',
      );
    }
    // The name is text from a third party, the refusals name the entry instead.
    const filename = attachmentName(part.filename ?? `attachment-${f.partId}`, entry);
    const contentType = draftAttachmentType(
      CONTENT_TYPE.test(part.type) ? part.type : 'application/octet-stream',
      filename,
      entry,
    );
    const minimum = minimumDecodedBytes(part);
    reserved += minimum;
    if (reserved > budget) throw tooLarge(reserved);
    planned.push({
      ref,
      id: formatMessageId(ref),
      partId: f.partId,
      filename,
      contentType,
      minimum,
    });
  }
  let perCall = fetchedParts.get(ctx);
  if (!perCall) {
    perCall = new Map();
    fetchedParts.set(ctx, perCall);
  }
  const out: Array<OutgoingAttachment & { from: string }> = [];
  let used = 0;
  for (const p of planned) {
    reserved -= p.minimum;
    // What is left after the parts loaded so far and the smallest sizes of the ones still to come.
    const maxBytes = budget - used - reserved;
    const key = `${p.id}#${p.partId}`;
    let pending = perCall.get(key);
    if (!pending) {
      if (maxBytes <= 0) throw tooLarge(used + reserved + 1);
      pending = store.fetchPart(p.ref, p.partId, { maxBytes }).then((r) => {
        if (options.countAsDraft !== false) countDownload(ctx, r.content.length);
        return r.content;
      });
      perCall.set(key, pending);
    }
    let content: Buffer;
    try {
      content = await pending;
    } catch (err) {
      if (err instanceof ICloudError && err.code === 'too-large') {
        throw tooLarge(used + reserved + maxBytes + 1);
      }
      throw err;
    }
    used += content.length;
    if (used + reserved > budget) throw tooLarge(used + reserved);
    out.push({ filename: p.filename, content, contentType: p.contentType, from: p.id });
  }
  return out;
}

/** Lines of the confirmation question, one per attachment of the draft. */
export function describePlan(plan: AttachmentPlan): string[] {
  return [
    ...plan.kept.map((a) => `${quote(a.filename)} kept from the draft (${a.content.length} bytes)`),
    ...plan.uploads.map((f) => `${quote(f.name)} from ${quote(f.path)} (${f.size} bytes)`),
    ...plan.content.map((c) => `${quote(c.filename)} given in the call (${c.size} bytes)`),
    ...plan.linked.map((c) => `${quote(c.filename)} uploaded over a link (${c.size} bytes)`),
    ...plan.forwarded.map(
      (a) => `${quote(a.filename)} from message ${quote(a.from)} (${a.content.length} bytes)`,
    ),
  ];
}

/**
 * The attachments of the draft: kept ones, upload files (read now, pinned
 * by attachmentSha256), decoded content and attachments of other messages.
 * The upload files may have changed since they were planned, so the total is
 * checked again with what was read.
 */
export async function draftAttachments(
  ctx: ToolContext,
  plan: AttachmentPlan,
  args: DraftAttachmentArgs,
): Promise<OutgoingAttachment[]> {
  const uploads = await readAttachments(ctx, args.attachments, args.attachmentSha256);
  const content = [...plan.content, ...plan.linked].map((c) => ({
    filename: c.filename,
    content: c.read(),
    contentType: c.contentType,
  }));
  const forwarded = plan.forwarded.map((a) => ({
    filename: a.filename,
    content: a.content,
    ...(a.contentType !== undefined ? { contentType: a.contentType } : {}),
  }));
  const all = [...plan.kept, ...uploads, ...content, ...forwarded];
  const total = all.reduce((n, a) => n + a.content.length, 0);
  if (total > ctx.settings.attachments.maxUploadBytes)
    throw tooLargeDraft(ctx, plan.kept.length > 0);
  return all;
}

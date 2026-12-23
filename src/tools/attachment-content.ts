import { cutText } from '../icloud/message.js';
import { extensionOf } from '../policy/draft-attachments.js';
import { htmlToVisibleText } from '../safety/html.js';
import { withToolSafety } from '../safety/untrusted.js';
import { MAX_IMAGE_BYTES, sniffImage, withToolImage } from '../server/images.js';
import type { ToolContext } from '../server/registry.js';

/*
 * The content of an attachment in the answer itself, shared by the
 * attachments of messages (icloud_attachment_get) and of events
 * (icloud_event_attachment_get). What comes back is decided by the content:
 * a picture by its signature, HTML as its visible text like the body of a
 * message, text decoded. Everything else is only described, nothing is
 * unpacked or converted. Only for tools with `untrusted: true`.
 */

/** Largest content loaded, the limit of an image. Text is cut far below it. */
export const MAX_READ_BYTES = MAX_IMAGE_BYTES;

const TEXT_TYPES =
  /^(?:text\/.+|application\/(?:json|xml|csv|yaml|x-yaml|toml|ics|x-ndjson|.+\+(?:json|xml)))$/;
/** Names of text files that mail programs often send as application/octet-stream. */
const TEXT_EXTENSIONS = new Set([
  'txt', 'csv', 'tsv', 'md', 'log', 'json', 'xml', 'yaml', 'yml', 'toml', 'ini', 'ics', 'vcf',
]); // prettier-ignore
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const HTML_EXTENSIONS = new Set(['html', 'htm', 'xhtml', 'xht', 'shtml']);

/** The text of `content`, undefined when it is not text. */
export function decodeText(content: Buffer, charset?: string): string | undefined {
  const bom =
    content[0] === 0xff && content[1] === 0xfe
      ? 'utf-16le'
      : content[0] === 0xfe && content[1] === 0xff
        ? 'utf-16be'
        : undefined;
  // A declared us-ascii says nothing when there are other bytes, windows-1252 takes any byte.
  const declared =
    charset !== undefined && !/^(?:us-?)?ascii$/i.test(charset) ? charset : undefined;
  for (const label of [bom, declared, 'utf-8', 'windows-1252']) {
    if (label === undefined) continue;
    let text: string;
    try {
      text = new TextDecoder(label, { fatal: true }).decode(content);
    } catch {
      // An unknown charset or bytes that do not fit it.
      continue;
    }
    return text.includes('\0') ? undefined : text;
  }
  return undefined;
}

function isHtml(type: string, extension: string | undefined, text: string): boolean {
  return (
    HTML_TYPES.has(type) ||
    (extension !== undefined && HTML_EXTENSIONS.has(extension)) ||
    /^\s*<(?:!doctype\s+html|html)[\s>]/i.test(text.slice(0, 1000))
  );
}

export interface AttachmentContent {
  content: Buffer;
  /** Lower case MIME type as declared, only a hint. */
  type: string;
  charset?: string;
  filename?: string;
}

/**
 * The result of a tool that read an attachment: `info` with size, kind and
 * the text or the image. `otherNote` says what to do with a format that
 * cannot be shown.
 */
export function attachmentResult(
  ctx: ToolContext,
  info: object,
  source: AttachmentContent,
  otherNote: string,
): object {
  const { content, charset, filename, type } = source;
  const size = content.length;

  const imageType = sniffImage(content);
  if (imageType !== undefined) {
    return withToolImage({ ...info, size, kind: 'image', imageType }, content);
  }

  const extension = filename !== undefined ? extensionOf(filename) : undefined;
  const looksLikeText =
    TEXT_TYPES.test(type) ||
    HTML_TYPES.has(type) ||
    (extension !== undefined && (TEXT_EXTENSIONS.has(extension) || HTML_EXTENSIONS.has(extension)));
  const decoded = looksLikeText ? decodeText(content, charset) : undefined;
  if (decoded === undefined) {
    return {
      ...info,
      size,
      kind: 'other',
      note: otherNote,
    };
  }
  const { maxBodyChars, removeHiddenHtml } = ctx.settings.safety.untrustedContent;
  const html = isHtml(type, extension, decoded)
    ? htmlToVisibleText(decoded, { removeHidden: removeHiddenHtml })
    : undefined;
  const text = html?.text ?? decoded;
  const cut = cutText(text, maxBodyChars);
  const result = {
    ...info,
    size,
    kind: 'text',
    text: cut.text,
    ...(html ? { textSource: 'html' } : {}),
    ...(cut.truncated
      ? {
          textTruncated: true,
          textLength: text.length,
          note: `The text was cut at ${maxBodyChars} characters.`,
        }
      : {}),
  };
  if (!html) return result;
  return withToolSafety(result, {
    ...(html.hiddenRemoved > 0 ? { hiddenRemoved: html.hiddenRemoved } : {}),
    ...(html.warnings && html.warnings.length > 0 ? { warnings: html.warnings } : {}),
  });
}

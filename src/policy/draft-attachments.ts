import { detectMimeType } from 'nodemailer/lib/mime-funcs';
import { PolicyError } from '../icloud/errors.js';
import { isDangerousName, sanitizeFileName } from './attachments.js';

/*
 * Name and type rules for attachments of a draft, shared by the draft tools
 * (src/tools/mail/), the attachments of events (src/tools/
 * calendar-attachments.ts) and the upload links (src/server/uploads/), so a file
 * that arrives over an upload link meets exactly the rules of content given
 * in a call. See the comment at the top of src/tools/mail/draft-parts.ts.
 */

/**
 * Extensions refused for attachments of a draft, besides
 * DANGEROUS_EXTENSIONS: a web page, web archive, SVG image or XML file with
 * a stylesheet runs script when a browser opens it and can show a fake
 * login form, and a draft is one click away from being sent. A mail
 * message (eml, Outlook msg) carries attachments of its own that a mail
 * client shows as the draft's. A list of its own, so the names of saved
 * downloads (DANGEROUS_EXTENSIONS, keepDangerousExtensions) do not change.
 * The content types of the same formats are refused as well, a name
 * without an extension would otherwise carry them.
 */
export const DRAFT_REFUSED_EXTENSIONS: ReadonlySet<string> = new Set([
  'html',
  'htm',
  'xhtml',
  'xht',
  'shtml',
  'mht',
  'mhtml',
  'svg',
  'svgz',
  'xml',
  'xsl',
  'xslt',
  'eml',
  'msg',
]);
export const DRAFT_REFUSED_TYPES: ReadonlySet<string> = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/xml',
  'application/xml',
  'application/xslt+xml',
  'application/vnd.ms-outlook',
]);
/** Type prefixes refused for draft attachments: embedded messages and multipart containers. */
const DRAFT_REFUSED_TYPE_PREFIXES = ['message/', 'multipart/'];

export function extensionOf(name: string): string | undefined {
  const trimmed = name.replace(/[. ]+$/, '');
  const dot = trimmed.lastIndexOf('.');
  return dot > 0 ? trimmed.slice(dot + 1).toLowerCase() : undefined;
}

function isRefusedInDraft(name: string): boolean {
  const ext = extensionOf(name);
  return ext !== undefined && DRAFT_REFUSED_EXTENSIONS.has(ext);
}

function webContentRefusal(label: string): PolicyError {
  return new PolicyError(
    `${label} is a web page, SVG image, XML file or mail message (html, htm, xhtml, xht, shtml, mht, ` +
      'mhtml, svg, svgz, xml, xsl, xslt, eml, msg, message or multipart types), which can run script ' +
      'or carry attachments of its own, so it is not attached and nothing was stored. Use ' +
      'another format, for example PDF or plain text.',
    'invalid',
  );
}

/**
 * The content type an attachment is written with: `contentType`, else the
 * type nodemailer derives from the name. Refuses DRAFT_REFUSED_TYPES and
 * DRAFT_REFUSED_TYPE_PREFIXES, `label` names the entry.
 */
export function draftAttachmentType(
  contentType: string | undefined,
  filename: string,
  label: string,
): string {
  const effective = contentType ?? detectMimeType(filename);
  const type = effective.split(';')[0]!.trim().toLowerCase();
  if (
    DRAFT_REFUSED_TYPES.has(type) ||
    DRAFT_REFUSED_TYPE_PREFIXES.some((p) => type.startsWith(p))
  ) {
    throw webContentRefusal(label);
  }
  return effective;
}

/**
 * A sanitized attachment name. Refuses names that can run code and the
 * names of DRAFT_REFUSED_EXTENSIONS, `label` names the entry.
 */
export function attachmentName(raw: string, label: string): string {
  const name = sanitizeFileName(raw);
  if (isDangerousName(name) || isDangerousName(raw)) {
    throw new PolicyError(
      `${label} has a file extension that can run code when it is opened or that mail programs block, ` +
        'so it is not attached and nothing was stored. Use another format, for example PDF.',
      'invalid',
    );
  }
  if (isRefusedInDraft(name) || isRefusedInDraft(raw)) throw webContentRefusal(label);
  return name;
}

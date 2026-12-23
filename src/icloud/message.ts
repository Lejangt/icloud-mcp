import { type AddressObject, type ParsedMail, simpleParser } from 'mailparser';
import { isDangerousName } from '../policy/attachments.js';
import { normalizeAddress } from '../policy/glob.js';
import { compareAlternatives, htmlToVisibleText } from '../safety/html.js';
import { ICloudError } from './errors.js';
import type { MailAddress } from './types.js';

/*
 * Message parsing, docs/architecture.md, "Content returned to the agent":
 * headers, the authentication results iCloud reported, the text the user
 * sees and the attachments as metadata. Raw HTML never leaves this module,
 * the text of an HTML part is the visible text of src/safety/html.ts.
 *
 * Everything here is third party content. The tools return it from tools
 * with `untrusted: true`, so the framework normalizes and scans every string.
 */

export interface AuthResult {
  result: string;
  /** The domain the result is about: smtp.mailfrom for SPF, header.d for DKIM, header.from for DMARC. */
  domain?: string;
}

export interface AuthenticationResults {
  /** True when iCloud reported at least one SPF, DKIM or DMARC result for the message. */
  reportedByIcloud: boolean;
  spf?: AuthResult;
  dkim?: AuthResult[];
  dmarc?: AuthResult;
  /**
   * Authentication-Results headers outside the block iCloud wrote when it
   * received the message: they came with the message, from the sender or a
   * relay, whatever name they carry. Their claims are worthless.
   */
  ignoredHeaders: number;
}

export interface AttachmentInfo {
  /** IMAP style part number, the id icloud_attachment_save takes. */
  partId: string;
  filename?: string;
  contentType: string;
  size: number;
  /** Shown inside the message (an embedded image) rather than as an attachment. */
  inline: boolean;
}

/** How to leave a mailing list, as the message states it. Never acted on here. */
export interface ListUnsubscribe {
  /** Addresses a mail to unsubscribe goes to, with the subject the list asks for. */
  mailto: Array<{ address: string; subject?: string }>;
  /** http and https links. */
  urls: string[];
  /** The https link takes a POST without further questions (RFC 8058). */
  oneClick: boolean;
}

export interface ParsedMessage {
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  date?: Date;
  from: MailAddress[];
  sender: MailAddress[];
  replyTo: MailAddress[];
  to: MailAddress[];
  cc: MailAddress[];
  /** Only present in messages this account sent or drafted. */
  bcc: MailAddress[];
  subject?: string;
  authentication: AuthenticationResults;
  listUnsubscribe?: ListUnsubscribe;
  /** Only with ParseOptions.headers: the headers in their order, unfolded, not decoded. */
  headers?: { list: Array<{ name: string; value: string }>; omitted: number };
  /** The text the user sees: the visible text of the HTML part, else the plain text part. */
  text: string;
  textSource: 'html' | 'plain' | 'none';
  /** Characters of the text before it was cut to maxBodyChars. */
  textLength: number;
  textTruncated: boolean;
  attachments: AttachmentInfo[];
  /** Findings for the tool safety report (withToolSafety). */
  findings: { hiddenRemoved: number; alternativeMismatch: boolean; warnings: string[] };
}

export interface ParseOptions {
  /** safety.untrustedContent.maxBodyChars, the text is cut after this many characters. */
  maxBodyChars: number;
  /** safety.untrustedContent.removeHiddenHtml. */
  removeHidden: boolean;
  /** Fill ParsedMessage.headers. */
  headers?: boolean;
}

/** Characters of a list preview. */
export const PREVIEW_CHARS = 200;

const MAX_MESSAGE_ID_CHARS = 998;
/** References kept when replying, the oldest are dropped beyond this. */
export const MAX_REFERENCES = 30;
const MAX_HEADER_SCAN_CHARS = 4000;
/*
 * Limits of ParsedMessage.headers: a real message has 30 to 80 headers, a
 * signature or token header can be thousands of characters of no use to a
 * reader, and all of them together must not push the text out of the result.
 */
const MAX_SHOWN_HEADERS = 150;
const MAX_SHOWN_HEADER_CHARS = 1000;
const MAX_SHOWN_HEADERS_CHARS = 30_000;
/** Entries of a List-Unsubscribe header looked at, real ones have one or two. */
const MAX_UNSUBSCRIBE_ENTRIES = 10;
const MAX_UNSUBSCRIBE_SUBJECT_CHARS = 200;

const PARSER_OPTIONS = {
  // Text is built locally from the HTML, never by mailparser's converter.
  skipHtmlToText: true,
  skipTextToHtml: true,
  skipTextLinks: true,
  skipImageLinks: true,
  keepCidLinks: true,
  checksumAlgo: false,
} as const;

/**
 * mailparser with a fixed error text: a parser error can quote a header or
 * a part of the message, text from a third party.
 */
async function parse(source: Buffer): Promise<ParsedMail> {
  try {
    return await simpleParser(source, PARSER_OPTIONS);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    const shown = typeof code === 'string' && /^[A-Z][A-Z_]{1,39}$/.test(code) ? ` (${code})` : '';
    throw new ICloudError(`The message could not be parsed${shown}.`, {
      service: 'imap',
      code: 'protocol',
    });
  }
}

/* ------------------------------------------------------------- addresses */

function addressList(value: AddressObject | AddressObject[] | undefined): MailAddress[] {
  const out: MailAddress[] = [];
  const objects = value === undefined ? [] : Array.isArray(value) ? value : [value];
  const visit = (entries: AddressObject['value'], depth: number): void => {
    for (const e of entries) {
      if (e.group && depth < 2) visit(e.group, depth + 1);
      else if (typeof e.address === 'string' && e.address !== '') {
        out.push({ ...(e.name ? { name: e.name } : {}), address: e.address });
      }
    }
  };
  for (const o of objects) visit(o.value, 0);
  return out;
}

/** A Message-ID as `<...>` without white space or control characters, else undefined. */
export function cleanMessageId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  if (v.length > MAX_MESSAGE_ID_CHARS) return undefined;
  // eslint-disable-next-line no-control-regex
  return /^<[^<>\s\u0000-\u001f\u007f]+>$/.test(v) ? v : undefined;
}

function referencesOf(value: string | string[] | undefined): string[] {
  const raw = value === undefined ? [] : Array.isArray(value) ? value : value.split(/\s+/);
  return raw.map(cleanMessageId).filter((v): v is string => v !== undefined);
}

/* ---------------------------------------------------- authentication results */

const ICLOUD_HOST = /(?:^|\.)(?:icloud\.com|me\.com|mac\.com|apple\.com)$/i;

export function isIcloudHost(host: string | undefined): boolean {
  return host !== undefined && ICLOUD_HOST.test(host.replace(/\.$/, ''));
}

/** Header value of a raw header line, unfolded. */
function headerValue(line: string): string {
  const colon = line.indexOf(':');
  return (colon === -1 ? '' : line.slice(colon + 1))
    .slice(0, MAX_HEADER_SCAN_CHARS)
    .replace(/\r?\n[ \t]+/g, ' ')
    .trim();
}

/** Removes RFC 5322 comments (nested parentheses), in one pass. */
function withoutComments(text: string): string {
  let depth = 0;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\\' && depth > 0) {
      i++;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (depth === 0) out += ch;
  }
  return out;
}

/**
 * The `by` host of a Received header, the server that wrote it. The `from`
 * host is the HELO name the sending client chose, so it is never read. A
 * header with more than one `by` has no answer: one of them could be part
 * of a name the client chose.
 */
export function receivedBy(value: string): string | undefined {
  const found = [...` ${withoutComments(value)}`.matchAll(/\sby\s+([^\s;]+)/gi)];
  return found.length === 1 ? found[0]![1] : undefined;
}

interface ParsedAuthHeader {
  authservId: string;
  results: Array<{ method: string; result: string; props: Map<string, string> }>;
}

const RESULT_TOKEN = /^[a-z]{1,20}$/;
const DOMAIN_TOKEN = /^[a-z0-9._@+-]{1,253}$/i;

export function parseAuthenticationResults(value: string): ParsedAuthHeader | undefined {
  const parts = withoutComments(value)
    .split(';')
    .map((p) => p.trim());
  const authservId = parts[0]?.split(/\s+/)[0]?.toLowerCase();
  if (!authservId) return undefined;
  const results: ParsedAuthHeader['results'] = [];
  for (const part of parts.slice(1)) {
    const tokens = part.split(/\s+/).filter((t) => t !== '');
    const first = tokens[0];
    if (!first || first.toLowerCase() === 'none') continue;
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const method = first.slice(0, eq).split('/')[0]!.toLowerCase();
    const result = first.slice(eq + 1).toLowerCase();
    if (!RESULT_TOKEN.test(method) || !RESULT_TOKEN.test(result)) continue;
    const props = new Map<string, string>();
    const seen = new Set<string>();
    for (const token of tokens.slice(1)) {
      const i = token.indexOf('=');
      if (i <= 0) continue;
      const key = token.slice(0, i).toLowerCase();
      const v = token.slice(i + 1).replace(/^"|"$/g, '');
      // A quoted local part can hold ` smtp.mailfrom=x@bank.example `, so a property given twice is unknown.
      if (seen.has(key)) props.delete(key);
      else if (DOMAIN_TOKEN.test(v)) props.set(key, v.toLowerCase());
      seen.add(key);
    }
    results.push({ method, result, props });
  }
  return { authservId, results };
}

function domainOf(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const at = value.lastIndexOf('@');
  return at === -1 ? value : value.slice(at + 1);
}

export interface HeaderLine {
  /** Lower case header name. */
  key: string;
  /** The raw line with its continuation lines. */
  line: string;
}

/** The kind of iCloud mail server that wrote a Received header. */
export type IcloudHop = 'mailgateway' | 'smtpin' | 'bulkin' | 'asmtp';

/*
 * iCloud's receiving servers name themselves without a domain, for example
 * p00-icloudmta-smtpin-<region>. The names are not secret, a sender can put
 * them into Received headers of its own: only the position of a header says
 * that iCloud wrote it.
 */
const ICLOUD_HOP =
  /^p[0-9]{1,4}-(?:(mailgateway)|icloudmta-(smtpin|bulkin|asmtp))-[a-z0-9][a-z0-9-]*$/i;

/** The kind of iCloud server a raw Received line names in `by`, undefined for any other host. */
export function icloudHop(line: string): IcloudHop | undefined {
  const m = ICLOUD_HOP.exec(receivedBy(headerValue(line)) ?? '');
  return (m?.[1] ?? m?.[2])?.toLowerCase() as IcloudHop | undefined;
}

/**
 * The authserv-ids of iCloud in the order it writes their headers. Each
 * one is only believed about its own method.
 */
const AUTHSERV_RANK: Readonly<Record<string, number>> = {
  'bimi.icloud.com': 0,
  'arc.icloud.com': 1,
  'dmarc.icloud.com': 2,
  'dkim-verifier.icloud.com': 3,
  'spf.icloud.com': 4,
};
const DKIM_RANK = 3;
const SPF_RANK = 4;
/** iCloud always writes these three, also for the results none and fail. */
const REQUIRED_RESULTS: ReadonlyArray<readonly [authservId: string, method: string]> = [
  ['dmarc.icloud.com', 'dmarc'],
  ['dkim-verifier.icloud.com', 'dkim'],
  ['spf.icloud.com', 'spf'],
];

export interface IcloudAuthBlock {
  /** Index of the Received header iCloud wrote when it took the message from the sending server. */
  entry: number;
  /** Index after the last header of the block, the message as the sender wrote it starts there at the latest. */
  end: number;
  /** The Authentication-Results headers of the block, in their order. */
  results: Array<{ index: number; parsed: ParsedAuthHeader }>;
}

/**
 * The headers iCloud itself wrote when a message arrived from outside.
 *
 * iCloud neither removes nor renames Authentication-Results and Received
 * headers a sender puts into a message, also not those with iCloud's names.
 * What tells them apart is the position. From the top iCloud writes:
 *
 *     Received (by pNN-mailgateway-...)
 *     Received (by pNN-icloudmta-smtpin-... or -bulkin-...)
 *     x-icl-*, x-spam-* and the like
 *     Authentication-Results: bimi, arc, dmarc, dkim-verifier, spf.icloud.com
 *     (with bimi-*, x-* and Received-SPF headers between them)
 *
 * and directly below starts the message of the sender. So the first two
 * Received headers must be exactly these, and the block runs from the
 * second one down to the spf.icloud.com header, which iCloud writes last.
 * It ends earlier at anything iCloud does not write there: another kind of
 * header, another authserv-id, or one that is out of order or repeated
 * (only DKIM has one header per signature, directly after each other).
 * It counts only when it is complete, with a DMARC, a DKIM and an SPF
 * result: a part of it could have been continued by the sender.
 *
 * For some messages iCloud writes its block above the second Received
 * header. Below that header the message of the sender starts at once then,
 * so with any Authentication-Results above it nothing is read at all.
 *
 * Undefined for mail from one iCloud account to another (second hop
 * icloudmta-asmtp): iCloud reports no results for it, every such header in
 * it comes from the sender. Also undefined for a message stored by a client
 * and for any other layout. A result that is not reported is better than a
 * forged one.
 *
 * What the position cannot tell: if iCloud wrote no result at all for a
 * message from outside, a complete block at the very start of the message
 * would be taken for its own. That was not seen in real mail.
 */
export function icloudAuthBlock(lines: readonly HeaderLine[]): IcloudAuthBlock | undefined {
  const top = lines.findIndex((l) => l.key === 'received');
  if (top === -1 || icloudHop(lines[top]!.line) !== 'mailgateway') return undefined;
  const entry = lines.findIndex((l, i) => i > top && l.key === 'received');
  const hop = entry === -1 ? undefined : icloudHop(lines[entry]!.line);
  if (hop !== 'smtpin' && hop !== 'bulkin') return undefined;
  if (lines.some((l, i) => i < entry && l.key === 'authentication-results')) return undefined;
  const results: IcloudAuthBlock['results'] = [];
  let rank = -1;
  let i = entry + 1;
  for (; i < lines.length; i++) {
    const { key, line } = lines[i]!;
    if (key !== 'authentication-results') {
      if (key === 'received-spf' || /^(?:x|bimi)-/.test(key)) continue;
      break;
    }
    const parsed = parseAuthenticationResults(headerValue(line));
    const own =
      parsed && Object.hasOwn(AUTHSERV_RANK, parsed.authservId)
        ? AUTHSERV_RANK[parsed.authservId]!
        : -1;
    const nextSignature =
      own === DKIM_RANK && rank === DKIM_RANK && results.at(-1)?.index === i - 1;
    if (!parsed || !(own > rank || nextSignature)) break;
    results.push({ index: i, parsed });
    rank = own;
    if (own === SPF_RANK) {
      i++;
      break;
    }
  }
  const complete = REQUIRED_RESULTS.every(([id, method]) =>
    results.some(
      ({ parsed }) => parsed.authservId === id && parsed.results.some((r) => r.method === method),
    ),
  );
  return complete ? { entry, end: i, results } : undefined;
}

/**
 * The SPF, DKIM and DMARC results iCloud reported for the message, taken
 * only from the block iCloud wrote (icloudAuthBlock). A method counts only
 * in the header of its own authserv-id, and only the first result there:
 * what follows it can quote addresses and domains the sender chose.
 */
export function authenticationResults(lines: readonly HeaderLine[]): AuthenticationResults {
  const block = icloudAuthBlock(lines);
  const total = lines.filter((l) => l.key === 'authentication-results').length;
  const out: AuthenticationResults = {
    reportedByIcloud: false,
    ignoredHeaders: total - (block?.results.length ?? 0),
  };
  for (const { parsed } of block?.results ?? []) {
    const own = (method: string) => parsed.results.find((r) => r.method === method);
    if (parsed.authservId === 'spf.icloud.com') {
      const r = own('spf');
      if (!r) continue;
      const domain = domainOf(r.props.get('smtp.mailfrom') ?? r.props.get('smtp.helo'));
      out.spf = { result: r.result, ...(domain ? { domain } : {}) };
    } else if (parsed.authservId === 'dkim-verifier.icloud.com') {
      const r = own('dkim');
      if (!r) continue;
      const domain = r.props.get('header.d') ?? domainOf(r.props.get('header.i'));
      out.dkim = [...(out.dkim ?? []), { result: r.result, ...(domain ? { domain } : {}) }];
    } else if (parsed.authservId === 'dmarc.icloud.com') {
      const r = own('dmarc');
      if (!r) continue;
      const domain = r.props.get('header.from');
      out.dmarc = { result: r.result, ...(domain ? { domain } : {}) };
    }
  }
  out.reportedByIcloud = out.spf !== undefined || out.dkim !== undefined || out.dmarc !== undefined;
  return out;
}

/* ------------------------------------------------------- headers as data */

function shownHeaders(lines: readonly HeaderLine[]): NonNullable<ParsedMessage['headers']> {
  const list: Array<{ name: string; value: string }> = [];
  let chars = 0;
  for (const { line } of lines) {
    if (list.length >= MAX_SHOWN_HEADERS) break;
    const colon = line.indexOf(':');
    const name = line.slice(0, Math.max(0, colon)).trim();
    const cut = cutText(headerValue(line), MAX_SHOWN_HEADER_CHARS);
    chars += name.length + cut.text.length;
    if (chars > MAX_SHOWN_HEADERS_CHARS) break;
    list.push({ name, value: cut.truncated ? `${cut.text}...[cut]` : cut.text });
  }
  return { list, omitted: lines.length - list.length };
}

function mailtoOf(entry: string): ListUnsubscribe['mailto'][number] | undefined {
  const [to = '', query = ''] = entry.slice('mailto:'.length).split('?');
  let address: string | undefined;
  try {
    address = normalizeAddress(decodeURIComponent(to));
  } catch {
    return undefined;
  }
  if (address === undefined) return undefined;
  const subject = new URLSearchParams(query.replaceAll('+', '%2B')).get('subject');
  return {
    address,
    ...(subject ? { subject: cutText(subject, MAX_UNSUBSCRIBE_SUBJECT_CHARS).text } : {}),
  };
}

/**
 * List-Unsubscribe and List-Unsubscribe-Post (RFC 2369, RFC 8058), read from
 * the raw header lines: what mailparser makes of list headers differs
 * between its versions. The first header of each name counts. Anything that
 * is neither mailto nor http(s) is left out.
 */
export function listUnsubscribeOf(lines: readonly HeaderLine[]): ListUnsubscribe | undefined {
  const first = (key: string) => {
    const found = lines.find((l) => l.key === key);
    return found && headerValue(found.line);
  };
  const out: ListUnsubscribe = { mailto: [], urls: [], oneClick: false };
  const entries = [...(first('list-unsubscribe') ?? '').matchAll(/<([^<>]*)>/g)];
  for (const m of entries.slice(0, MAX_UNSUBSCRIBE_ENTRIES)) {
    // White space inside the brackets comes from folding.
    const entry = m[1]!.replace(/\s+/g, '');
    if (/^mailto:/i.test(entry)) {
      const mailto = mailtoOf(entry);
      if (mailto) out.mailto.push(mailto);
    } else if (/^https?:/i.test(entry) && URL.canParse(entry)) {
      out.urls.push(new URL(entry).href);
    }
  }
  if (out.mailto.length === 0 && out.urls.length === 0) return undefined;
  out.oneClick =
    /^List-Unsubscribe=One-Click$/i.test(first('list-unsubscribe-post') ?? '') &&
    out.urls.some((u) => u.startsWith('https:'));
  return out;
}

/* ------------------------------------------------------------------ text */

export function cutText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  let end = max;
  const code = text.charCodeAt(end - 1);
  // Never split a surrogate pair.
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return { text: text.slice(0, end), truncated: true };
}

interface BodyText {
  text: string;
  source: 'html' | 'plain' | 'none';
  hiddenRemoved: number;
  alternativeMismatch: boolean;
  warnings: string[];
}

function bodyText(mail: ParsedMail, removeHidden: boolean): BodyText {
  const html = typeof mail.html === 'string' && mail.html.trim() !== '' ? mail.html : undefined;
  const plain = typeof mail.text === 'string' ? mail.text : undefined;
  if (html !== undefined) {
    // The HTML part is what Apple Mail shows, so its visible text is what the user reads.
    const visible = htmlToVisibleText(html, { removeHidden });
    return {
      text: visible.text,
      source: 'html',
      hiddenRemoved: visible.hiddenRemoved,
      alternativeMismatch: plain !== undefined && compareAlternatives(plain, visible.text),
      warnings: [...(visible.warnings ?? [])],
    };
  }
  if (plain !== undefined) {
    return {
      text: plain.trim(),
      source: 'plain',
      hiddenRemoved: 0,
      alternativeMismatch: false,
      warnings: [],
    };
  }
  return { text: '', source: 'none', hiddenRemoved: 0, alternativeMismatch: false, warnings: [] };
}

function attachmentsOf(mail: ParsedMail): Array<AttachmentInfo & { content: Buffer }> {
  return mail.attachments.map((a) => ({
    // A message that is one single non text part has no part number in mailparser, IMAP calls it 1.
    partId: a.partId ?? '1',
    ...(a.filename ? { filename: a.filename } : {}),
    contentType: a.contentType,
    size: a.size,
    inline: a.related === true || a.contentDisposition === 'inline',
    content: a.content,
  }));
}

function dateOf(mail: ParsedMail): Date | undefined {
  // mailparser answers the current time for a Date header it cannot read.
  const raw = mail.headerLines.find((l) => l.key === 'date');
  if (!raw || Number.isNaN(Date.parse(headerValue(raw.line)))) return undefined;
  return mail.date instanceof Date && !Number.isNaN(mail.date.getTime()) ? mail.date : undefined;
}

function build(
  mail: ParsedMail,
  options: ParseOptions,
): {
  message: ParsedMessage;
  contents: Map<string, Buffer>;
} {
  const body = bodyText(mail, options.removeHidden);
  const cut = cutText(body.text, options.maxBodyChars);
  const attachments = attachmentsOf(mail);
  const warnings = [...body.warnings];
  for (const a of attachments) {
    if (a.filename !== undefined && isDangerousName(a.filename)) {
      warnings.push(
        `attachment ${JSON.stringify(a.filename)} has a file extension that runs code when it is opened`,
      );
    }
  }
  const auth = authenticationResults(mail.headerLines);
  if (auth.ignoredHeaders > 0 && !auth.reportedByIcloud) {
    warnings.push('the message carries Authentication-Results headers that iCloud did not write');
  }
  const messageId = cleanMessageId(mail.messageId);
  const inReplyTo = cleanMessageId(mail.inReplyTo);
  const date = dateOf(mail);
  const listUnsubscribe = listUnsubscribeOf(mail.headerLines);
  const message: ParsedMessage = {
    ...(messageId !== undefined ? { messageId } : {}),
    ...(inReplyTo !== undefined ? { inReplyTo } : {}),
    references: referencesOf(mail.references),
    ...(date !== undefined ? { date } : {}),
    from: addressList(mail.from),
    sender: addressList(mail.headers.get('sender') as AddressObject | undefined),
    replyTo: addressList(mail.replyTo),
    to: addressList(mail.to),
    cc: addressList(mail.cc),
    bcc: addressList(mail.bcc),
    ...(mail.subject !== undefined ? { subject: mail.subject } : {}),
    authentication: auth,
    ...(listUnsubscribe !== undefined ? { listUnsubscribe } : {}),
    ...(options.headers === true ? { headers: shownHeaders(mail.headerLines) } : {}),
    text: cut.text,
    textSource: body.source,
    textLength: body.text.length,
    textTruncated: cut.truncated,
    attachments: attachments.map((a) => ({
      partId: a.partId,
      ...(a.filename !== undefined ? { filename: a.filename } : {}),
      contentType: a.contentType,
      size: a.size,
      inline: a.inline,
    })),
    findings: {
      hiddenRemoved: body.hiddenRemoved,
      alternativeMismatch: body.alternativeMismatch,
      warnings,
    },
  };
  return { message, contents: new Map(attachments.map((a) => [a.partId, a.content])) };
}

/** Parses a message source into what the tools return. */
export async function parseMessage(source: Buffer, options: ParseOptions): Promise<ParsedMessage> {
  return build(await parse(source), options).message;
}

/** parseMessage plus the decoded content of every attachment, by part id. */
export async function parseMessageWithAttachments(
  source: Buffer,
  options: ParseOptions,
): Promise<{ message: ParsedMessage; contents: Map<string, Buffer> }> {
  return build(await parse(source), options);
}

/**
 * The first PREVIEW_CHARS characters of the text a user sees, white space
 * collapsed, from the start of a message (it may be cut anywhere). Hidden
 * HTML content is always removed here. Undefined when there is no text or
 * the start cannot be parsed.
 */
export async function messagePreview(source: Buffer): Promise<string | undefined> {
  try {
    const mail = await parse(source);
    const text = bodyText(mail, true).text.replace(/\s+/g, ' ').trim();
    if (text === '') return undefined;
    return cutText(text, PREVIEW_CHARS).text;
  } catch {
    return undefined;
  }
}

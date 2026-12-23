import type {
  FetchMessageObject,
  FetchQueryObject,
  ImapFlow,
  ListResponse,
  MailboxObject,
  MessageAddressObject,
  MessageStructureObject,
  SearchObject,
} from 'imapflow';
import { ICloudError } from './errors.js';
import type { ImapConnection } from './imap-connection.js';
import { messagePreview } from './message.js';
import type {
  CopyResult,
  FetchedMessage,
  FetchedPart,
  FlagChange,
  MailAddress,
  MailboxAlias,
  MailboxInfo,
  MailStore,
  MessagePage,
  MessageRef,
  MessageSearch,
  MessageSummary,
  PageOptions,
  PartStructure,
  QuotaInfo,
  SpecialUse,
} from './types.js';

/*
 * MailStore over one ImapConnection, docs/architecture.md, "IMAP and SMTP".
 *
 * - Mailboxes are named by their full path with `/` as delimiter. Only paths
 *   the server lists are accepted, so a path from an agent cannot address a
 *   mailbox through another spelling. A server with another delimiter has
 *   it mapped to `/`, a mailbox whose name contains `/` there is left out.
 * - Reading selects the mailbox read-only (EXAMINE) and fetches with
 *   BODY.PEEK, so neither can set \Seen. Only setFlags changes flags.
 * - Every operation on UIDs compares the UIDVALIDITY the ids were issued
 *   with to the current one first.
 * - expunge and move without the MOVE extension need UIDPLUS: a plain
 *   EXPUNGE removes every message flagged \Deleted in the mailbox, also
 *   messages this call never named.
 */

/** Mailbox aliases, their special use flag and the iCloud name used when no mailbox has the flag. */
const ALIASES: Record<MailboxAlias, { flag: SpecialUse; icloud: string }> = {
  inbox: { flag: '\\Inbox', icloud: 'INBOX' },
  sent: { flag: '\\Sent', icloud: 'Sent Messages' },
  drafts: { flag: '\\Drafts', icloud: 'Drafts' },
  trash: { flag: '\\Trash', icloud: 'Deleted Messages' },
  junk: { flag: '\\Junk', icloud: 'Junk' },
  archive: { flag: '\\Archive', icloud: 'Archive' },
};

const SPECIAL_USE_FLAGS = new Set<string>([
  '\\Inbox', '\\Sent', '\\Drafts', '\\Trash', '\\Junk', '\\Archive', '\\All', '\\Flagged',
]); // prettier-ignore

/** Bytes of each message fetched for the preview of a list: headers plus the start of the body. */
const PREVIEW_BYTES = 24 * 1024;
/** Mailbox list cache, saves a LIST per call while an agent works through messages. */
const LIST_CACHE_MS = 30_000;
/** UIDs in one FETCH or STORE, keeps the command line below the 8000 bytes servers have to take (RFC 2683). */
export const MAX_UIDS_PER_COMMAND = 500;
/** Matches whose INTERNALDATE is fetched to order a search by date, the ones with the highest UIDs. */
const MAX_DATE_ORDERED = 1000;
const MAX_UID = 4_294_967_295;
const MAX_PATH_CHARS = 1000;
/** Control characters, and the LIST wildcards * and %. */
// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_CHAR = /[\u0000-\u001f\u007f-\u009f*%]/;

export function isMailboxAlias(value: string): value is MailboxAlias {
  return Object.hasOwn(ALIASES, value);
}

/** The iCloud name of an alias, for messages and tests. */
export function icloudNameOf(alias: MailboxAlias): string {
  return ALIASES[alias].icloud;
}

interface MailboxEntry {
  info: MailboxInfo;
  /** The path as the server knows it. */
  server: string;
  specialUseSource?: string;
}

export interface ImapMailStoreOptions {
  /** Clock for the list cache, for tests. */
  now?: () => number;
}

/** Names no mailbox: the server's name of an alias is text from iCloud, the caller knows its ids. */
function changedError(): ICloudError {
  return new ICloudError(
    'Mailbox changed, list it again: its UIDVALIDITY differs, so the message ids are no longer valid.',
    { service: 'imap', code: 'changed' },
  );
}

function notFound(what: string): ICloudError {
  return new ICloudError(what, { service: 'imap', code: 'not-found' });
}

function failed(what: string): ICloudError {
  return new ICloudError(`${what} failed on the server.`, { service: 'imap', code: 'protocol' });
}

/** A UID set as IMAP takes it. Every UID is checked, so nothing else can reach the command. */
function uidSet(uids: readonly number[]): string {
  if (uids.length === 0)
    throw new ICloudError('No message ids given.', { service: 'imap', code: 'invalid' });
  for (const uid of uids) {
    if (!Number.isInteger(uid) || uid < 1 || uid > MAX_UID) {
      throw new ICloudError('A message UID is out of range.', { service: 'imap', code: 'invalid' });
    }
  }
  return [...new Set(uids)].join(',');
}

function checkValidity(box: MailboxObject, uidValidity: string): void {
  if (String(box.uidValidity) !== uidValidity) throw changedError();
}

function addresses(list: MessageAddressObject[] | undefined): MailAddress[] {
  return (list ?? [])
    .filter((a) => typeof a.address === 'string' && a.address !== '')
    .map((a) => ({ ...(a.name ? { name: a.name } : {}), address: a.address! }));
}

/** True when the structure has a part a mail client shows as an attachment. */
export function hasAttachmentPart(node: MessageStructureObject | undefined, depth = 0): boolean {
  if (!node || depth > 32) return false;
  if (node.childNodes && node.childNodes.length > 0) {
    return node.childNodes.some((child) => hasAttachmentPart(child, depth + 1));
  }
  const disposition = node.disposition?.toLowerCase();
  if (disposition === 'attachment') return true;
  const named =
    node.dispositionParameters?.filename !== undefined || node.parameters?.name !== undefined;
  return named && !node.type.toLowerCase().startsWith('text/');
}

const PART_PATTERN = /^[1-9][0-9]{0,4}(\.[1-9][0-9]{0,4}){0,15}$/;
/** A header field name that can go into HEADER.FIELDS without quoting. */
const HEADER_NAME = /^[A-Za-z0-9-]{1,76}$/;

function invalidPart(): ICloudError {
  return new ICloudError('Invalid part id.', { service: 'imap', code: 'invalid' });
}

/**
 * The node of `part` in a BODYSTRUCTURE, depth first. A message/rfc822 part
 * and the message inside it share the number, the outer node comes first.
 * A message that is one single part has no part number, IMAP calls it 1.
 */
export function findPart(
  root: MessageStructureObject | undefined,
  part: string,
): MessageStructureObject | undefined {
  if (!root) return undefined;
  if (part === '1' && !root.part && !(root.childNodes && root.childNodes.length > 0)) return root;
  const walk = (
    node: MessageStructureObject,
    depth: number,
  ): MessageStructureObject | undefined => {
    if (depth > 32) return undefined;
    if (node.part === part) return node;
    for (const child of node.childNodes ?? []) {
      const found = walk(child, depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  return walk(root, 0);
}

export function partStructureOf(node: MessageStructureObject): PartStructure {
  const type = (node.type || 'application/octet-stream').toLowerCase();
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
  return {
    type,
    size: Number.isFinite(node.size) && node.size! >= 0 ? node.size! : 0,
    encoding: (node.encoding || '7bit').toLowerCase(),
    ...(node.disposition ? { disposition: node.disposition.toLowerCase() } : {}),
    ...(filename ? { filename } : {}),
    multipart: type.startsWith('multipart/'),
  };
}

/** The values of header `name` in a header block, unfolded and trimmed. */
export function headerValuesOf(raw: Buffer | undefined, name: string): string[] {
  if (!raw) return [];
  const wanted = name.toLowerCase();
  const out: string[] = [];
  for (const line of raw
    .toString('latin1')
    .replace(/\r?\n[ \t]+/g, ' ')
    .split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() === wanted)
      out.push(line.slice(colon + 1).trim());
  }
  return out;
}

function dateOf(value: Date | string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

async function summaryOf(
  msg: FetchMessageObject,
  mailbox: string,
  uidValidity: string,
): Promise<MessageSummary> {
  const env = msg.envelope;
  const received = dateOf(msg.internalDate);
  const date = dateOf(env?.date) ?? received;
  const summary: MessageSummary = {
    ref: { mailbox, uidValidity, uid: msg.uid },
    from: addresses(env?.from),
    to: addresses(env?.to),
    cc: addresses(env?.cc),
    flags: [...(msg.flags ?? [])],
    hasAttachments: hasAttachmentPart(msg.bodyStructure),
    ...(date !== undefined ? { date } : {}),
    ...(env?.subject !== undefined ? { subject: env.subject } : {}),
    ...(msg.size !== undefined ? { size: msg.size } : {}),
    ...(received !== undefined ? { received } : {}),
    ...(env?.messageId ? { messageId: env.messageId } : {}),
    ...(env?.inReplyTo ? { inReplyTo: env.inReplyTo } : {}),
  };
  if (msg.source) {
    const preview = await messagePreview(msg.source);
    if (preview !== undefined) summary.preview = preview;
  }
  return summary;
}

function summaryQuery(preview: boolean): FetchQueryObject {
  return {
    uid: true,
    flags: true,
    envelope: true,
    size: true,
    bodyStructure: true,
    internalDate: true,
    ...(preview ? { source: { maxLength: PREVIEW_BYTES } } : {}),
  };
}

function searchQuery(search: MessageSearch): SearchObject {
  const query: SearchObject = {};
  for (const key of ['from', 'to', 'cc', 'subject', 'text', 'body', 'keyword'] as const) {
    const value = search[key];
    if (value !== undefined) query[key] = value;
  }
  for (const key of ['seen', 'flagged', 'answered', 'draft'] as const) {
    const value = search[key];
    if (value !== undefined) query[key] = value;
  }
  if (search.since) query.since = search.since;
  if (search.before) query.before = search.before;
  if (search.larger !== undefined) query.larger = search.larger;
  if (search.smaller !== undefined) query.smaller = search.smaller;
  if (search.thread) {
    const { messageIds, subject } = search.thread;
    const either: SearchObject[] = messageIds.map((id) => ({ header: { 'message-id': id } }));
    if (subject !== undefined) either.push({ subject });
    // An empty OR would be left out and the search would match everything.
    if (either.length === 0) {
      throw new ICloudError('Nothing to search for.', { service: 'imap', code: 'invalid' });
    }
    query.or = either;
  }
  if (Object.keys(query).length === 0) query.all = true;
  return query;
}

/** UIDs of the matches in the selected mailbox, highest first. */
async function matchingUids(client: ImapFlow, search: MessageSearch): Promise<number[]> {
  const found = await client.search(searchQuery(search), { uid: true });
  return (Array.isArray(found) ? found : []).sort((a, b) => b - a);
}

/** The first MAX_DATE_ORDERED of `uids`, newest INTERNALDATE first. */
async function byReceived(client: ImapFlow, uids: number[]): Promise<number[]> {
  const head = uids.slice(0, MAX_DATE_ORDERED);
  const received = new Map<number, number>();
  for (let i = 0; i < head.length; i += MAX_UIDS_PER_COMMAND) {
    const rows = await client.fetchAll(
      uidSet(head.slice(i, i + MAX_UIDS_PER_COMMAND)),
      { uid: true, internalDate: true },
      { uid: true },
    );
    for (const row of rows) received.set(row.uid, dateOf(row.internalDate)?.getTime() ?? 0);
  }
  return head.sort((a, b) => (received.get(b) ?? 0) - (received.get(a) ?? 0) || b - a);
}

/** Rejects names IMAP would read as wildcards or that cannot be shown safely. */
function checkNewPath(path: string): string {
  const clean = path.trim().replace(/\/+$/, '');
  if (clean === '' || clean.length > MAX_PATH_CHARS || UNSAFE_PATH_CHAR.test(clean)) {
    throw new ICloudError(
      'The mailbox path is empty, too long or contains control characters, * or %.',
      { service: 'imap', code: 'invalid' },
    );
  }
  if (
    clean.split('/').some((segment) => segment.trim() === '' || segment === '.' || segment === '..')
  ) {
    throw new ICloudError('The mailbox path has an empty, . or .. segment.', {
      service: 'imap',
      code: 'invalid',
    });
  }
  return clean;
}

export function createImapMailStore(
  conn: ImapConnection,
  options: ImapMailStoreOptions = {},
): MailStore {
  const now = options.now ?? Date.now;
  let cache: { at: number; entries: MailboxEntry[] } | undefined;

  function entryOf(item: ListResponse): MailboxEntry | undefined {
    const delimiter = item.delimiter || '/';
    let shown = item.path;
    if (delimiter !== '/') {
      const segments = item.path.split(delimiter);
      // A `/` inside a name would make the shown path ambiguous.
      if (segments.some((s) => s.includes('/'))) return undefined;
      shown = segments.join('/');
    }
    const specialUse =
      item.specialUse !== undefined && SPECIAL_USE_FLAGS.has(item.specialUse)
        ? (item.specialUse as SpecialUse)
        : undefined;
    const status = item.status;
    const info: MailboxInfo = {
      path: shown,
      name: shown.split('/').pop() ?? shown,
      delimiter,
      flags: [...item.flags],
      subscribed: item.subscribed,
      ...(specialUse !== undefined ? { specialUse } : {}),
      ...(status?.messages !== undefined ? { messages: status.messages } : {}),
      ...(status?.unseen !== undefined ? { unseen: status.unseen } : {}),
      ...(status?.uidValidity !== undefined ? { uidValidity: String(status.uidValidity) } : {}),
      ...(status?.uidNext !== undefined ? { uidNext: status.uidNext } : {}),
    };
    return {
      info,
      server: item.path,
      ...(item.specialUseSource !== undefined ? { specialUseSource: item.specialUseSource } : {}),
    };
  }

  async function list(status: boolean, fresh = false): Promise<MailboxEntry[]> {
    if (!status && !fresh && cache && now() - cache.at < LIST_CACHE_MS) return cache.entries;
    const items = await conn.withClient('mailbox list', (client) =>
      client.list(
        status
          ? { statusQuery: { messages: true, unseen: true, uidValidity: true, uidNext: true } }
          : {},
      ),
    );
    const entries = items
      .map(entryOf)
      .filter((e): e is MailboxEntry => e !== undefined && !e.info.flags.includes('\\NonExistent'));
    cache = { at: now(), entries };
    return entries;
  }

  function find(entries: MailboxEntry[], path: string): MailboxEntry | undefined {
    const clean = path.replace(/\/+$/, '');
    if (clean.toUpperCase() === 'INBOX') {
      return entries.find((e) => e.info.path.toUpperCase() === 'INBOX');
    }
    return entries.find((e) => e.info.path === clean);
  }

  function byAlias(entries: MailboxEntry[], alias: MailboxAlias): MailboxEntry | undefined {
    const { flag, icloud } = ALIASES[alias];
    return (
      entries.find((e) => e.info.specialUse === flag && e.specialUseSource !== 'name') ??
      find(entries, icloud) ??
      entries.find((e) => e.info.specialUse === flag)
    );
  }

  /** The entry of a listed mailbox, the list is read again once when the path is not in the cache. */
  async function entry(path: string): Promise<MailboxEntry> {
    if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_CHARS) {
      throw notFound('Mailbox not found. Call icloud_mailbox_list for the paths.');
    }
    let found = find(await list(false), path);
    if (!found) found = find(await list(false, true), path);
    if (!found) {
      throw notFound(
        `Mailbox ${JSON.stringify(path.slice(0, 200))} not found. Call icloud_mailbox_list for the paths.`,
      );
    }
    if (found.info.flags.includes('\\Noselect')) {
      // The given path, the server's spelling of it is untrusted data.
      throw new ICloudError(`Mailbox ${JSON.stringify(path.slice(0, 200))} cannot hold messages.`, {
        service: 'imap',
        code: 'invalid',
      });
    }
    return found;
  }

  /** Server path of a new mailbox: the delimiter of the account, `/` mapped to it. */
  async function newServerPath(shown: string): Promise<string> {
    const entries = await list(false);
    const delimiter = find(entries, 'INBOX')?.info.delimiter ?? entries[0]?.info.delimiter ?? '/';
    const segments = shown.split('/');
    if (delimiter !== '/' && segments.some((s) => s.includes(delimiter))) {
      throw new ICloudError(
        `A mailbox name cannot contain ${JSON.stringify(delimiter)} on this server.`,
        {
          service: 'imap',
          code: 'invalid',
        },
      );
    }
    return segments.join(delimiter);
  }

  async function inMailbox<T>(
    shown: string,
    write: boolean,
    fn: (client: ImapFlow, box: MailboxObject, path: string) => Promise<T>,
  ): Promise<T> {
    const e = await entry(shown);
    return conn.withMailbox(e.server, { write }, (client, box) => fn(client, box, e.info.path));
  }

  async function page(
    client: ImapFlow,
    uids: number[],
    mailbox: string,
    uidValidity: string,
    preview: boolean,
  ): Promise<MessageSummary[]> {
    if (uids.length === 0) return [];
    const rows = await client.fetchAll(uidSet(uids), summaryQuery(preview), { uid: true });
    return Promise.all(
      rows.sort((a, b) => b.uid - a.uid).map((row) => summaryOf(row, mailbox, uidValidity)),
    );
  }

  const store: MailStore = {
    async listMailboxes(opts = {}) {
      return (await list(opts.status === true, true)).map((e) => e.info);
    },

    async resolveMailbox(nameOrAlias) {
      const value = nameOrAlias.trim();
      const alias = value.toLowerCase();
      if (isMailboxAlias(alias)) {
        let found = byAlias(await list(false), alias);
        found ??= byAlias(await list(false, true), alias);
        if (!found) {
          throw notFound(
            `This account has no ${alias} mailbox. Call icloud_mailbox_list for the paths.`,
          );
        }
        return found.info.path;
      }
      return (await entry(value)).info.path;
    },

    async createMailbox(path) {
      const shown = checkNewPath(path);
      const server = await newServerPath(shown);
      const res = await conn.withClient('mailbox create', (client) => client.mailboxCreate(server));
      cache = undefined;
      return { path: shown, created: res.created };
    },

    async renameMailbox(path, newPath) {
      const from = await entry(path);
      const shown = checkNewPath(newPath);
      const server = await newServerPath(shown);
      await conn.withClient('mailbox rename', (client) =>
        client.mailboxRename(from.server, server),
      );
      cache = undefined;
      return { path: shown };
    },

    async deleteMailbox(path) {
      const e = await entry(path);
      await conn.withClient('mailbox delete', (client) => client.mailboxDelete(e.server));
      cache = undefined;
    },

    async listMessages(mailbox, opts: PageOptions): Promise<MessagePage> {
      return inMailbox(mailbox, false, async (client, box, shown) => {
        const uidValidity = String(box.uidValidity);
        const total = box.exists;
        const hi = total - opts.offset;
        if (hi < 1 || opts.limit < 1) return { mailbox: shown, uidValidity, total, messages: [] };
        const lo = Math.max(1, hi - opts.limit + 1);
        const rows = await client.fetchAll(`${lo}:${hi}`, summaryQuery(opts.preview === true));
        const messages = await Promise.all(
          rows.sort((a, b) => b.seq - a.seq).map((row) => summaryOf(row, shown, uidValidity)),
        );
        return { mailbox: shown, uidValidity, total, messages };
      });
    },

    async searchMessages(mailbox, search: MessageSearch, opts: PageOptions): Promise<MessagePage> {
      return inMailbox(mailbox, false, async (client, box, shown) => {
        const uidValidity = String(box.uidValidity);
        const uids = await matchingUids(client, search);
        const ordered = opts.byDate === true ? await byReceived(client, uids) : uids;
        const slice = ordered.slice(opts.offset, opts.offset + Math.max(0, opts.limit));
        const messages = await page(client, slice, shown, uidValidity, opts.preview === true);
        return { mailbox: shown, uidValidity, total: uids.length, messages };
      });
    },

    async searchUids(mailbox, search) {
      return inMailbox(mailbox, false, async (client, box) => {
        const found = await client.search(searchQuery(search), { uid: true });
        // A caller changes every match, a failed search must not look like nothing to do.
        if (!Array.isArray(found)) throw failed('Searching');
        return { uidValidity: String(box.uidValidity), uids: found.sort((x, y) => y - x) };
      });
    },

    async fetchMessage(ref: MessageRef, opts): Promise<FetchedMessage> {
      return inMailbox(ref.mailbox, false, async (client, box, shown) => {
        checkValidity(box, ref.uidValidity);
        const uid = uidSet([ref.uid]);
        const meta = await client.fetchOne(
          uid,
          { uid: true, flags: true, size: true, internalDate: true },
          { uid: true },
        );
        if (!meta) throw notFound('The message was not found, it may have been moved or deleted.');
        const size = meta.size ?? 0;
        const truncated = size > opts.maxBytes;
        if (truncated && opts.allowPartial !== true) {
          throw new ICloudError(
            `The message has ${size} bytes, more than the ${opts.maxBytes} this call may fetch.`,
            { service: 'imap', code: 'too-large' },
          );
        }
        const body = await client.fetchOne(
          uid,
          { uid: true, source: truncated ? { maxLength: opts.maxBytes } : true },
          { uid: true },
        );
        if (!body || !body.source) throw notFound('The message source could not be fetched.');
        let source = body.source;
        // The size the server announced is what was checked, a longer answer is cut to the limit.
        if (source.length > opts.maxBytes) source = source.subarray(0, opts.maxBytes);
        const internalDate = dateOf(meta.internalDate);
        return {
          ref: { mailbox: shown, uidValidity: ref.uidValidity, uid: ref.uid },
          source,
          flags: [...(meta.flags ?? [])],
          size,
          ...(internalDate !== undefined ? { internalDate } : {}),
          ...(truncated || source.length < body.source.length ? { truncated: true } : {}),
        };
      });
    },

    async summaries(mailbox, uidValidity, uids, opts = {}) {
      return inMailbox(mailbox, false, async (client, box, shown) => {
        checkValidity(box, uidValidity);
        return page(client, [...uids], shown, uidValidity, opts.preview === true);
      });
    },

    async fetchPart(ref, part, opts): Promise<FetchedPart> {
      if (!PART_PATTERN.test(part)) throw invalidPart();
      return inMailbox(ref.mailbox, false, async (client, box) => {
        checkValidity(box, ref.uidValidity);
        const res = await client.download(uidSet([ref.uid]), part, {
          uid: true,
          maxBytes: opts.maxBytes + 1,
          // The bytes as stored: an attachment keeps its charset, only the transfer encoding is undone.
          decodeText: false,
        });
        if (!res.content || !res.meta) throw notFound('The message part was not found.');
        // expectedSize is the encoded size, base64 grows a part by a third.
        if ((res.meta.expectedSize ?? 0) > opts.maxBytes * 2) {
          res.content.destroy();
          throw new ICloudError('The part is larger than this call may fetch.', {
            service: 'imap',
            code: 'too-large',
          });
        }
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of res.content as AsyncIterable<Buffer>) {
          length += chunk.length;
          if (length > opts.maxBytes) {
            res.content.destroy();
            throw new ICloudError('The part is larger than this call may fetch.', {
              service: 'imap',
              code: 'too-large',
            });
          }
          chunks.push(chunk);
        }
        return {
          content: Buffer.concat(chunks),
          ...(res.meta.contentType ? { contentType: res.meta.contentType } : {}),
          ...(res.meta.charset ? { charset: res.meta.charset } : {}),
          ...(res.meta.filename ? { filename: res.meta.filename } : {}),
        };
      });
    },

    async partStructure(ref, part): Promise<PartStructure | undefined> {
      if (!PART_PATTERN.test(part)) throw invalidPart();
      return inMailbox(ref.mailbox, false, async (client, box) => {
        checkValidity(box, ref.uidValidity);
        const msg = await client.fetchOne(
          uidSet([ref.uid]),
          { uid: true, bodyStructure: true },
          { uid: true },
        );
        if (!msg) throw notFound('The message was not found, it may have been moved or deleted.');
        const node = findPart(msg.bodyStructure, part);
        return node ? partStructureOf(node) : undefined;
      });
    },

    async headerValues(mailbox, uidValidity, uids, name) {
      if (!HEADER_NAME.test(name)) {
        throw new ICloudError('Invalid header name.', { service: 'imap', code: 'invalid' });
      }
      const range = uidSet(uids);
      return inMailbox(mailbox, false, async (client, box) => {
        checkValidity(box, uidValidity);
        const rows = await client.fetchAll(range, { uid: true, headers: [name] }, { uid: true });
        const out = new Map<number, string[]>();
        for (const row of rows) out.set(row.uid, headerValuesOf(row.headers, name));
        return out;
      });
    },

    async setFlags(mailbox, uidValidity, uids, change: FlagChange) {
      const range = uidSet(uids);
      await inMailbox(mailbox, true, async (client, box) => {
        checkValidity(box, uidValidity);
        if (change.add && change.add.length > 0) {
          if (!(await client.messageFlagsAdd(range, change.add, { uid: true }))) {
            throw failed('Setting flags');
          }
        }
        if (change.remove && change.remove.length > 0) {
          if (!(await client.messageFlagsRemove(range, change.remove, { uid: true }))) {
            throw failed('Clearing flags');
          }
        }
      });
    },

    async move(mailbox, uidValidity, uids, target): Promise<CopyResult> {
      const range = uidSet(uids);
      const to = await entry(target);
      return inMailbox(mailbox, true, async (client, box) => {
        checkValidity(box, uidValidity);
        if (!client.capabilities.has('MOVE') && !client.capabilities.has('UIDPLUS')) {
          throw new ICloudError(
            'The server supports neither MOVE nor UIDPLUS, so a move could expunge other deleted messages. Nothing was moved.',
            { service: 'imap', code: 'unavailable' },
          );
        }
        const res = await client.messageMove(range, to.server, { uid: true });
        if (!res) throw failed('Moving messages');
        return copyResult(res);
      });
    },

    async copy(mailbox, uidValidity, uids, target): Promise<CopyResult> {
      const range = uidSet(uids);
      const to = await entry(target);
      return inMailbox(mailbox, false, async (client, box) => {
        checkValidity(box, uidValidity);
        const res = await client.messageCopy(range, to.server, { uid: true });
        if (!res) throw failed('Copying messages');
        return copyResult(res);
      });
    },

    async expunge(mailbox, uidValidity, uids) {
      const range = uidSet(uids);
      await inMailbox(mailbox, true, async (client, box) => {
        checkValidity(box, uidValidity);
        if (!client.capabilities.has('UIDPLUS')) {
          throw new ICloudError(
            'The server does not support UIDPLUS, so deleting could also remove other messages marked as deleted. Nothing was deleted.',
            { service: 'imap', code: 'unavailable' },
          );
        }
        if (!(await client.messageDelete(range, { uid: true }))) throw failed('Deleting messages');
      });
    },

    async append(mailbox, source, opts = {}) {
      const e = await entry(mailbox);
      const res = await conn.withClient('append', (client) =>
        client.append(e.server, source, opts.flags ?? [], opts.date),
      );
      if (!res) throw failed('Storing the message');
      return {
        ...(res.uidValidity !== undefined ? { uidValidity: String(res.uidValidity) } : {}),
        ...(res.uid !== undefined ? { uid: res.uid } : {}),
      };
    },

    async quota(): Promise<QuotaInfo | undefined> {
      return conn.withClient('quota', async (client) => {
        if (!client.capabilities.has('QUOTA')) return undefined;
        const q = await client.getQuota();
        if (q === false) return undefined;
        const info: QuotaInfo = {};
        if (q.storage?.usage !== undefined && q.storage.limit !== undefined) {
          info.storage = { usage: q.storage.usage, limit: q.storage.limit };
        }
        if (q.message?.usage !== undefined && q.message.limit !== undefined) {
          info.messages = { usage: q.message.usage, limit: q.message.limit };
        }
        return info;
      });
    },
  };
  return store;
}

function copyResult(res: { uidValidity?: bigint; uidMap?: Map<number, number> }): CopyResult {
  return {
    ...(res.uidValidity !== undefined ? { targetUidValidity: String(res.uidValidity) } : {}),
    ...(res.uidMap !== undefined ? { uidMap: res.uidMap } : {}),
  };
}

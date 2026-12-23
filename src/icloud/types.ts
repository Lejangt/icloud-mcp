/*
 * Contracts between the tools and the service implementations. The mail
 * tools of docs/architecture.md ("Categories and tools") work against
 * MailStore and MailSender only, so tests use fakes and the IMAP and SMTP
 * code stays replaceable.
 *
 * Every string in these types that comes from iCloud is untrusted third
 * party content: tools must pass it through the safety layer
 * (src/safety/untrusted.ts) before it reaches the agent.
 */

/* ------------------------------------------------------------------- mail */

/**
 * A message id as tools show and accept it: the mailbox path plus
 * `<uidvalidity>:<uid>`. A changed UIDVALIDITY means the ids of the
 * mailbox are no longer valid ("mailbox changed, list it again").
 */
export interface MessageRef {
  mailbox: string;
  uidValidity: string;
  uid: number;
}

export interface MailAddress {
  name?: string;
  address: string;
}

/** Special use of a mailbox (RFC 6154) as returned by the store. */
export type SpecialUse =
  '\\Inbox' | '\\Sent' | '\\Drafts' | '\\Trash' | '\\Junk' | '\\Archive' | '\\All' | '\\Flagged';

/** The names agents may use instead of a path, resolved through special use. */
export type MailboxAlias = 'inbox' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive';

export interface MailboxInfo {
  /** Full path with `/` as delimiter, the name tools show and accept. */
  path: string;
  /** Last path element. */
  name: string;
  /** Delimiter the server uses, mapped to `/` in `path`. */
  delimiter: string;
  specialUse?: SpecialUse;
  /** IMAP mailbox flags such as \HasChildren or \Noselect. */
  flags: string[];
  subscribed?: boolean;
  /** STATUS values when requested. */
  messages?: number;
  unseen?: number;
  uidValidity?: string;
  /** The UID the next message gets, grows with every message that is added. */
  uidNext?: number;
}

export interface QuotaInfo {
  /** Bytes used and the limit, when the server reports STORAGE. */
  storage?: { usage: number; limit: number };
  messages?: { usage: number; limit: number };
}

export interface MessageSummary {
  ref: MessageRef;
  date?: Date;
  from: MailAddress[];
  to: MailAddress[];
  cc: MailAddress[];
  subject?: string;
  flags: string[];
  size?: number;
  hasAttachments: boolean;
  /** When the server stored the message (INTERNALDATE), a sender cannot choose it like `date`. */
  received?: Date;
  /** Message-ID and In-Reply-To of the envelope, as written. */
  messageId?: string;
  inReplyTo?: string;
  /** Start of the text body, at most 200 characters, when the store fetched it. */
  preview?: string;
}

export interface MessagePage {
  mailbox: string;
  uidValidity: string;
  /** Messages matching in the mailbox, not only on this page. */
  total: number;
  /** Newest first. */
  messages: MessageSummary[];
}

export interface PageOptions {
  offset: number;
  limit: number;
  /** Fetch the start of each message for MessageSummary.preview. */
  preview?: boolean;
  /**
   * searchMessages only: newest by the time received instead of by UID. A
   * message moved into a mailbox gets a new UID, so the two differ. Looks at
   * the matches with the highest UIDs only, up to a fixed number.
   */
  byDate?: boolean;
}

/** Search criteria, combined with AND. Text values are matched by the server. */
export interface MessageSearch {
  from?: string;
  to?: string;
  cc?: string;
  subject?: string;
  /** Header and body text. */
  text?: string;
  body?: string;
  since?: Date;
  before?: Date;
  seen?: boolean;
  flagged?: boolean;
  answered?: boolean;
  draft?: boolean;
  keyword?: string;
  larger?: number;
  smaller?: number;
  /** Messages with one of these Message-IDs (with angle brackets) or this text in the subject. */
  thread?: { messageIds: string[]; subject?: string };
}

export interface FetchedMessage {
  ref: MessageRef;
  /** Raw RFC 5322 source, fetched with BODY.PEEK so \Seen is not set. */
  source: Buffer;
  flags: string[];
  /** Size of the whole message on the server. */
  size: number;
  internalDate?: Date;
  /** True when only the first `maxBytes` of a larger message were fetched (allowPartial). */
  truncated?: boolean;
}

export interface FetchedPart {
  content: Buffer;
  contentType?: string;
  /** Charset parameter of the content type, lower case, as the sender declared it. */
  charset?: string;
  filename?: string;
}

/** One MIME part as BODYSTRUCTURE describes it, nothing of its content. */
export interface PartStructure {
  /** Content type, lower case, without parameters. */
  type: string;
  /** Size of the part as stored, in its transfer encoding. */
  size: number;
  /** Transfer encoding, lower case, `7bit` when the server names none. */
  encoding: string;
  disposition?: string;
  /** File name from Content-Disposition or the name parameter of Content-Type, decoded. */
  filename?: string;
  /** True for multipart nodes. A message/rfc822 part is not multipart. */
  multipart: boolean;
}

export interface FlagChange {
  add?: string[];
  remove?: string[];
}

export interface CopyResult {
  /** UIDVALIDITY of the target mailbox and the new UIDs (UIDPLUS), when the server reports them. */
  targetUidValidity?: string;
  uidMap?: Map<number, number>;
}

/**
 * IMAP operations the mail tools need. Mailbox arguments are paths as
 * MailboxInfo.path shows them. Every operation that takes UIDs also takes
 * the UIDVALIDITY they belong to and must refuse with "mailbox changed,
 * list it again" when it differs. Policy checks (allowlists, read-only)
 * happen in the tools before these are called.
 */
export interface MailStore {
  /** Mailboxes, with STATUS (messages, unseen, uidValidity, uidNext) when `status` is true. */
  listMailboxes(options?: { status?: boolean }): Promise<MailboxInfo[]>;
  /** Path of a mailbox alias (inbox, sent, ...) through special use, or the path itself. */
  resolveMailbox(nameOrAlias: string): Promise<string>;
  createMailbox(path: string): Promise<{ path: string; created: boolean }>;
  renameMailbox(path: string, newPath: string): Promise<{ path: string }>;
  deleteMailbox(path: string): Promise<void>;
  /** Messages of a mailbox, newest first. */
  listMessages(mailbox: string, page: PageOptions): Promise<MessagePage>;
  searchMessages(mailbox: string, search: MessageSearch, page: PageOptions): Promise<MessagePage>;
  /** UIDs of every match, newest first, nothing fetched. */
  searchUids(
    mailbox: string,
    search: MessageSearch,
  ): Promise<{ uidValidity: string; uids: number[] }>;
  /**
   * Full source with BODY.PEEK[], refused above `maxBytes`. With
   * `allowPartial` a larger message is fetched up to `maxBytes` instead and
   * marked as truncated.
   */
  fetchMessage(
    ref: MessageRef,
    options: { maxBytes: number; allowPartial?: boolean },
  ): Promise<FetchedMessage>;
  /** Summaries (envelope, flags, size) of these UIDs, by default without preview. Missing UIDs are left out. */
  summaries(
    mailbox: string,
    uidValidity: string,
    uids: number[],
    options?: { preview?: boolean },
  ): Promise<MessageSummary[]>;
  /**
   * One MIME part (BODY.PEEK[<part>]), transfer decoding undone, the bytes
   * otherwise as stored (no charset conversion), refused above `maxBytes`.
   */
  fetchPart(ref: MessageRef, part: string, options: { maxBytes: number }): Promise<FetchedPart>;
  /**
   * The BODYSTRUCTURE entry of one part, undefined when the message has no
   * such part. Fetches no content.
   */
  partStructure(ref: MessageRef, part: string): Promise<PartStructure | undefined>;
  /**
   * The values of one header field per UID (BODY.PEEK[HEADER.FIELDS (name)]),
   * unfolded and trimmed. Missing UIDs are left out, a message without the
   * field maps to [].
   */
  headerValues(
    mailbox: string,
    uidValidity: string,
    uids: number[],
    name: string,
  ): Promise<Map<number, string[]>>;
  setFlags(mailbox: string, uidValidity: string, uids: number[], change: FlagChange): Promise<void>;
  move(mailbox: string, uidValidity: string, uids: number[], target: string): Promise<CopyResult>;
  copy(mailbox: string, uidValidity: string, uids: number[], target: string): Promise<CopyResult>;
  /** Sets \Deleted and expunges exactly these UIDs (UID EXPUNGE, RFC 4315). */
  expunge(mailbox: string, uidValidity: string, uids: number[]): Promise<void>;
  append(
    mailbox: string,
    source: Buffer,
    options?: { flags?: string[]; date?: Date },
  ): Promise<{ uidValidity?: string; uid?: number }>;
  /** Quota of the account root, undefined when the server has no QUOTA extension. */
  quota(): Promise<QuotaInfo | undefined>;
}

export interface OutgoingAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

/** A message to build or send. Addresses are plain addr-specs, already checked by the policy. */
export interface OutgoingMessage {
  from: MailAddress;
  to: MailAddress[];
  cc?: MailAddress[];
  /** Envelope only, never in the headers. */
  bcc?: MailAddress[];
  replyTo?: MailAddress[];
  subject: string;
  /** Plain text body. HTML is never sent. */
  text: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: OutgoingAttachment[];
}

export interface SentMessage {
  messageId: string;
  accepted: string[];
  rejected: string[];
  /** The source as sent (without Bcc), for the copy in the Sent mailbox. */
  source: Buffer;
}

/** SMTP submission and MIME building. */
export interface MailSender {
  /**
   * Builds the RFC 5322 source, used for drafts and the Sent copy. Bcc is
   * left out of the headers unless `keepBcc` is set (drafts keep it, so the
   * user sees the Bcc recipients when opening the draft). The Message-ID
   * is random and made by the builder, never taken from `message`.
   */
  build(message: OutgoingMessage, options?: { keepBcc?: boolean }): Promise<Buffer>;
  send(message: OutgoingMessage): Promise<SentMessage>;
  /** Login check without sending. */
  verify(): Promise<void>;
}

/* -------------------------------------------------------------- CalDAV etc */

/*
 * The CalDAV and CardDAV client contracts live next to their implementations
 * (src/icloud/caldav.ts and carddav.ts). They are re-exported here so every
 * contract of the services can be imported from one place.
 */
export type { CalDavClient } from './caldav.js';
export type { CardDavClient } from './carddav.js';

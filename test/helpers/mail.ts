import { readFileSync } from 'node:fs';
import { simpleParser } from 'mailparser';
import { ICloudError } from '../../src/icloud/errors.js';
import { headerValuesOf } from '../../src/icloud/imap.js';
import { parseMessage } from '../../src/icloud/message.js';
import { buildMessage } from '../../src/icloud/smtp.js';
import type {
  CopyResult,
  FetchedMessage,
  FetchedPart,
  FlagChange,
  MailboxInfo,
  MailSender,
  MailStore,
  MessagePage,
  MessageRef,
  MessageSearch,
  MessageSummary,
  OutgoingMessage,
  PageOptions,
  PartStructure,
  SentMessage,
  SpecialUse,
} from '../../src/icloud/types.js';

/*
 * Fakes of MailStore and MailSender for the mail tools, docs/architecture.md,
 * "Testing". The store keeps messages in memory, refuses stale UIDVALIDITY
 * like the IMAP store and records every call, so a test can check that
 * reading never changed a flag.
 */

export function fixture(name: string): Buffer {
  return readFileSync(new URL(`../fixtures/mail/${name}`, import.meta.url));
}

interface FakeMessage {
  uid: number;
  source: Buffer;
  flags: Set<string>;
  /** INTERNALDATE, the time of the server and not of the sender. */
  received?: Date;
}

interface FakeBox {
  path: string;
  specialUse?: SpecialUse;
  uidValidity: string;
  nextUid: number;
  messages: FakeMessage[];
}

const ALIAS_FLAGS: Record<string, SpecialUse> = {
  inbox: '\\Inbox',
  sent: '\\Sent',
  drafts: '\\Drafts',
  trash: '\\Trash',
  junk: '\\Junk',
  archive: '\\Archive',
};

export class FakeMailStore implements MailStore {
  readonly boxes = new Map<string, FakeBox>();
  /** Every call as `<method> <mailbox>`. */
  readonly calls: string[] = [];
  readonly appended: Array<{ mailbox: string; source: Buffer; flags: string[] }> = [];
  /** Flag changes through setFlags, the only way a flag may change. */
  readonly flagChanges: Array<{ mailbox: string; uids: number[]; change: FlagChange }> = [];
  /** Set to make every move fail with this error, as a server that refuses MOVE would. */
  failMove: Error | undefined;
  /**
   * BODYSTRUCTURE entries that replace the derived ones, by
   * `<mailbox>:<uid>:<part>`, for parts the derivation does not cover (body
   * text) or sizes a test sets. A value of undefined means no such part.
   */
  readonly structures = new Map<string, PartStructure | undefined>();

  constructor(
    boxes: Array<{ path: string; specialUse?: SpecialUse; uidValidity?: string }> = [
      { path: 'INBOX', specialUse: '\\Inbox' },
      { path: 'Sent Messages', specialUse: '\\Sent' },
      { path: 'Drafts', specialUse: '\\Drafts' },
      { path: 'Deleted Messages', specialUse: '\\Trash' },
      { path: 'Archive', specialUse: '\\Archive' },
      { path: 'Private' },
      { path: 'Work/Projects' },
    ],
  ) {
    for (const b of boxes) {
      this.boxes.set(b.path, {
        path: b.path,
        ...(b.specialUse ? { specialUse: b.specialUse } : {}),
        uidValidity: b.uidValidity ?? '1700000000',
        nextUid: 1,
        messages: [],
      });
    }
  }

  /** Adds a message and returns its tool id. */
  add(mailbox: string, source: Buffer, flags: string[] = [], received?: Date): string {
    const box = this.box(mailbox);
    const uid = box.nextUid++;
    box.messages.push({
      uid,
      source,
      flags: new Set(flags),
      ...(received ? { received } : {}),
    });
    return `${box.path}/${box.uidValidity}:${uid}`;
  }

  flagsOf(mailbox: string, uid: number): string[] {
    return [...(this.box(mailbox).messages.find((m) => m.uid === uid)?.flags ?? [])];
  }

  box(path: string): FakeBox {
    const box = this.boxes.get(path);
    if (!box) throw new ICloudError('Mailbox not found.', { service: 'imap', code: 'not-found' });
    return box;
  }

  private checked(mailbox: string, uidValidity: string): FakeBox {
    const box = this.box(mailbox);
    if (box.uidValidity !== uidValidity) {
      throw new ICloudError('mailbox changed, list it again', { service: 'imap', code: 'changed' });
    }
    return box;
  }

  private async summary(box: FakeBox, m: FakeMessage): Promise<MessageSummary> {
    const p = await parseMessage(m.source, { maxBodyChars: 200, removeHidden: true });
    return {
      ref: { mailbox: box.path, uidValidity: box.uidValidity, uid: m.uid },
      ...(p.date ? { date: p.date } : {}),
      from: p.from,
      to: p.to,
      cc: p.cc,
      ...(p.subject !== undefined ? { subject: p.subject } : {}),
      flags: [...m.flags],
      size: m.source.length,
      hasAttachments: p.attachments.length > 0,
      preview: p.text.slice(0, 200),
      ...(m.received ? { received: m.received } : {}),
      ...(p.messageId !== undefined ? { messageId: p.messageId } : {}),
      ...(p.inReplyTo !== undefined ? { inReplyTo: p.inReplyTo } : {}),
    };
  }

  async listMailboxes(options: { status?: boolean } = {}): Promise<MailboxInfo[]> {
    this.calls.push('listMailboxes');
    return [...this.boxes.values()].map((b) => ({
      path: b.path,
      name: b.path.split('/').pop()!,
      delimiter: '/',
      flags: [],
      ...(b.specialUse ? { specialUse: b.specialUse } : {}),
      ...(options.status
        ? {
            messages: b.messages.length,
            unseen: b.messages.filter((m) => !m.flags.has('\\Seen')).length,
            uidValidity: b.uidValidity,
            uidNext: b.nextUid,
          }
        : {}),
    }));
  }

  async resolveMailbox(nameOrAlias: string): Promise<string> {
    this.calls.push(`resolveMailbox ${nameOrAlias}`);
    const flag = ALIAS_FLAGS[nameOrAlias.toLowerCase()];
    if (flag) {
      const found = [...this.boxes.values()].find((b) => b.specialUse === flag);
      if (found) return found.path;
    }
    if (nameOrAlias.toUpperCase() === 'INBOX') return 'INBOX';
    return this.box(nameOrAlias).path;
  }

  async createMailbox(path: string) {
    this.calls.push(`createMailbox ${path}`);
    if (this.boxes.has(path)) return { path, created: false };
    this.boxes.set(path, { path, uidValidity: '1800000000', nextUid: 1, messages: [] });
    return { path, created: true };
  }

  async renameMailbox(path: string, newPath: string) {
    this.calls.push(`renameMailbox ${path}`);
    const box = this.box(path);
    this.boxes.delete(path);
    this.boxes.set(newPath, { ...box, path: newPath });
    return { path: newPath };
  }

  async deleteMailbox(path: string) {
    this.calls.push(`deleteMailbox ${path}`);
    this.box(path);
    this.boxes.delete(path);
  }

  async listMessages(
    mailbox: string,
    page: { offset: number; limit: number },
  ): Promise<MessagePage> {
    this.calls.push(`listMessages ${mailbox}`);
    const box = this.box(mailbox);
    const newest = [...box.messages].reverse().slice(page.offset, page.offset + page.limit);
    return {
      mailbox: box.path,
      uidValidity: box.uidValidity,
      total: box.messages.length,
      messages: await Promise.all(newest.map((m) => this.summary(box, m))),
    };
  }

  async searchMessages(
    mailbox: string,
    search: MessageSearch,
    page: PageOptions,
  ): Promise<MessagePage> {
    this.calls.push(`searchMessages ${mailbox}`);
    const box = this.box(mailbox);
    const found = await this.matches(box, search);
    if (page.byDate) {
      const time = (s: MessageSummary) => (s.received ?? s.date)?.getTime() ?? 0;
      found.sort((a, b) => time(b) - time(a));
    }
    return {
      mailbox: box.path,
      uidValidity: box.uidValidity,
      total: found.length,
      messages: found.slice(page.offset, page.offset + page.limit),
    };
  }

  /** Subject, thread, seen and before, the criteria the tests use. */
  private async matches(box: FakeBox, search: MessageSearch): Promise<MessageSummary[]> {
    const all = await Promise.all([...box.messages].reverse().map((m) => this.summary(box, m)));
    const subject = (s: MessageSummary, part: string) =>
      (s.subject ?? '').toLowerCase().includes(part.toLowerCase());
    const { thread, before, seen } = search;
    return all.filter(
      (s) =>
        (search.subject === undefined || subject(s, search.subject)) &&
        (seen === undefined || s.flags.includes('\\Seen') === seen) &&
        (before === undefined || (s.received ?? s.date ?? new Date(0)) < before) &&
        (thread === undefined ||
          thread.messageIds.includes(s.messageId ?? '') ||
          (thread.subject !== undefined && subject(s, thread.subject))),
    );
  }

  async searchUids(mailbox: string, search: MessageSearch) {
    this.calls.push(`searchUids ${mailbox}`);
    const box = this.box(mailbox);
    const found = await this.matches(box, search);
    return { uidValidity: box.uidValidity, uids: found.map((s) => s.ref.uid) };
  }

  async fetchMessage(
    ref: MessageRef,
    options: { maxBytes: number; allowPartial?: boolean },
  ): Promise<FetchedMessage> {
    this.calls.push(`fetchMessage ${ref.mailbox}`);
    const box = this.checked(ref.mailbox, ref.uidValidity);
    const m = box.messages.find((x) => x.uid === ref.uid);
    if (!m) throw new ICloudError('not found', { service: 'imap', code: 'not-found' });
    const truncated = m.source.length > options.maxBytes;
    if (truncated && !options.allowPartial) {
      throw new ICloudError('too large', { service: 'imap', code: 'too-large' });
    }
    // Like BODY.PEEK: no flag changes.
    return {
      ref: { ...ref, mailbox: box.path },
      source: truncated ? m.source.subarray(0, options.maxBytes) : m.source,
      flags: [...m.flags],
      size: m.source.length,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  async summaries(mailbox: string, uidValidity: string, uids: number[]) {
    this.calls.push(`summaries ${mailbox}`);
    const box = this.checked(mailbox, uidValidity);
    const found = box.messages.filter((m) => uids.includes(m.uid));
    return Promise.all(found.map((m) => this.summary(box, m)));
  }

  private async attachment(ref: MessageRef, part: string) {
    const box = this.checked(ref.mailbox, ref.uidValidity);
    const m = box.messages.find((x) => x.uid === ref.uid);
    if (!m) throw new ICloudError('not found', { service: 'imap', code: 'not-found' });
    const parsed = await simpleParser(m.source);
    return parsed.attachments.find((a) => (a.partId ?? '1') === part);
  }

  /** Like BODYSTRUCTURE: the attachments mailparser finds, base64 sizes as stored with line breaks. */
  async partStructure(ref: MessageRef, part: string): Promise<PartStructure | undefined> {
    this.calls.push(`partStructure ${ref.mailbox}`);
    const key = `${ref.mailbox}:${ref.uid}:${part}`;
    if (this.structures.has(key)) {
      this.checked(ref.mailbox, ref.uidValidity);
      return this.structures.get(key);
    }
    const a = await this.attachment(ref, part);
    if (!a) return undefined;
    const encoded = Math.ceil(a.content.length / 3) * 4;
    return {
      type: a.contentType.toLowerCase(),
      size: encoded + Math.ceil(encoded / 76) * 2,
      encoding: 'base64',
      ...(a.contentDisposition ? { disposition: a.contentDisposition } : {}),
      ...(a.filename ? { filename: a.filename } : {}),
      multipart: false,
    };
  }

  async fetchPart(
    ref: MessageRef,
    part: string,
    options: { maxBytes: number },
  ): Promise<FetchedPart> {
    this.calls.push(`fetchPart ${ref.mailbox}`);
    const a = await this.attachment(ref, part);
    if (!a)
      throw new ICloudError('The message part was not found.', {
        service: 'imap',
        code: 'not-found',
      });
    if (a.content.length > options.maxBytes) {
      throw new ICloudError('The part is larger than this call may fetch.', {
        service: 'imap',
        code: 'too-large',
      });
    }
    const type = a.headers.get('content-type') as { params?: { charset?: string } } | undefined;
    const charset = type?.params?.charset;
    return {
      content: a.content,
      contentType: a.contentType,
      ...(charset ? { charset: charset.toLowerCase() } : {}),
      ...(a.filename ? { filename: a.filename } : {}),
    };
  }

  async headerValues(mailbox: string, uidValidity: string, uids: number[], name: string) {
    this.calls.push(`headerValues ${mailbox}`);
    const box = this.checked(mailbox, uidValidity);
    const out = new Map<number, string[]>();
    for (const m of box.messages.filter((x) => uids.includes(x.uid))) {
      const text = m.source.toString('latin1');
      const end = text.search(/\r?\n\r?\n/);
      out.set(
        m.uid,
        headerValuesOf(Buffer.from(end === -1 ? text : text.slice(0, end), 'latin1'), name),
      );
    }
    return out;
  }

  async setFlags(mailbox: string, uidValidity: string, uids: number[], change: FlagChange) {
    this.calls.push(`setFlags ${mailbox}`);
    const box = this.checked(mailbox, uidValidity);
    this.flagChanges.push({ mailbox, uids, change });
    for (const m of box.messages.filter((x) => uids.includes(x.uid))) {
      for (const f of change.add ?? []) m.flags.add(f);
      for (const f of change.remove ?? []) m.flags.delete(f);
    }
  }

  private transfer(
    mailbox: string,
    uidValidity: string,
    uids: number[],
    target: string,
    remove: boolean,
  ): CopyResult {
    const box = this.checked(mailbox, uidValidity);
    const to = this.box(target);
    const uidMap = new Map<number, number>();
    for (const m of box.messages.filter((x) => uids.includes(x.uid))) {
      const uid = to.nextUid++;
      to.messages.push({ uid, source: m.source, flags: new Set(m.flags) });
      uidMap.set(m.uid, uid);
    }
    if (remove) box.messages = box.messages.filter((x) => !uids.includes(x.uid));
    return { targetUidValidity: to.uidValidity, uidMap };
  }

  async move(mailbox: string, uidValidity: string, uids: number[], target: string) {
    this.calls.push(`move ${mailbox} -> ${target}`);
    if (this.failMove) throw this.failMove;
    return this.transfer(mailbox, uidValidity, uids, target, true);
  }

  async copy(mailbox: string, uidValidity: string, uids: number[], target: string) {
    this.calls.push(`copy ${mailbox} -> ${target}`);
    return this.transfer(mailbox, uidValidity, uids, target, false);
  }

  async expunge(mailbox: string, uidValidity: string, uids: number[]) {
    this.calls.push(`expunge ${mailbox}`);
    const box = this.checked(mailbox, uidValidity);
    box.messages = box.messages.filter((x) => !uids.includes(x.uid));
  }

  async append(mailbox: string, source: Buffer, options: { flags?: string[] } = {}) {
    this.calls.push(`append ${mailbox}`);
    this.appended.push({ mailbox, source, flags: options.flags ?? [] });
    const box = this.box(mailbox);
    const uid = box.nextUid++;
    box.messages.push({ uid, source, flags: new Set(options.flags ?? []) });
    return { uidValidity: box.uidValidity, uid };
  }

  async quota() {
    return { storage: { usage: 1024, limit: 5 * 1024 * 1024 } };
  }
}

/** MailSender that builds real MIME source and records what would have been sent. */
export class FakeMailSender implements MailSender {
  readonly sent: Array<{ message: OutgoingMessage; source: Buffer; envelope: string[] }> = [];
  failWith: Error | undefined;

  async build(message: OutgoingMessage, options?: { keepBcc?: boolean }): Promise<Buffer> {
    return (await buildMessage(message, options)).source;
  }

  async send(message: OutgoingMessage): Promise<SentMessage> {
    const built = await buildMessage(message);
    if (this.failWith) throw this.failWith;
    this.sent.push({ message, source: built.source, envelope: built.envelope.to });
    return {
      messageId: built.messageId,
      accepted: built.envelope.to,
      rejected: [],
      source: built.source,
    };
  }

  async verify(): Promise<void> {}
}

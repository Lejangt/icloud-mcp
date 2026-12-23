import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { ImapFlow, ImapFlowOptions } from 'imapflow';
import { describe, expect, it } from 'vitest';
import { ICloudError } from '../src/icloud/errors.js';
import { createImapMailStore, findPart, headerValuesOf } from '../src/icloud/imap.js';
import { ImapConnection } from '../src/icloud/imap-connection.js';
import { FAKE_PASSWORD } from './helpers/fixtures.js';
import { fixture } from './helpers/mail.js';

/*
 * The IMAP MailStore against a stand-in for ImapFlow that records every
 * command. No network.
 */

interface ListItem {
  path: string;
  delimiter?: string;
  specialUse?: string;
  specialUseSource?: string;
  flags?: string[];
}

class FakeImapFlow extends EventEmitter {
  usable = false;
  capabilities = new Set(['IMAP4rev1', 'UIDPLUS', 'MOVE', 'QUOTA']);
  mailbox: { path: string; uidValidity: bigint; exists: number } | false = false;
  readonly log: Array<{ op: string; args: unknown[] }> = [];
  readonly locks: Array<{ path: string; readOnly: boolean }> = [];
  uidValidity = 1700000000n;
  messages = [
    { uid: 3, seq: 1, source: fixture('hidden-html.eml') },
    { uid: 7, seq: 2, source: fixture('rfc2047.eml') },
  ];

  constructor(
    readonly options: ImapFlowOptions,
    readonly listing: ListItem[],
  ) {
    super();
  }
  async connect() {
    this.usable = true;
  }
  async logout() {
    this.usable = false;
  }
  close() {
    this.usable = false;
  }
  async list(opts: unknown) {
    this.log.push({ op: 'list', args: [opts] });
    return this.listing.map((l) => ({
      path: l.path,
      delimiter: l.delimiter ?? '/',
      flags: new Set(l.flags ?? []),
      specialUse: l.specialUse,
      specialUseSource: l.specialUseSource,
      subscribed: true,
      ...(opts && (opts as { statusQuery?: unknown }).statusQuery
        ? { status: { path: l.path, messages: 2, unseen: 1, uidValidity: this.uidValidity } }
        : {}),
    }));
  }
  async getMailboxLock(path: string, opts: { readOnly?: boolean }) {
    this.locks.push({ path, readOnly: opts.readOnly === true });
    this.mailbox = { path, uidValidity: this.uidValidity, exists: this.messages.length };
    return { path, release: () => undefined };
  }
  private row(m: { uid: number; seq: number; source: Buffer }, query: Record<string, unknown>) {
    const source = query.source;
    return {
      uid: m.uid,
      seq: m.seq,
      flags: new Set(['\\Recent']),
      size: m.source.length,
      ...(this.received.has(m.uid) ? { internalDate: this.received.get(m.uid) } : {}),
      envelope: { subject: `subject ${m.uid}`, from: [{ name: 'A', address: 'a@example.org' }] },
      ...(query.bodyStructure ? { bodyStructure: this.structure } : {}),
      ...(Array.isArray(query.headers)
        ? { headers: Buffer.from(`${this.headerBlock.get(m.uid) ?? ''}\r\n`) }
        : {}),
      ...(source
        ? {
            source:
              typeof source === 'object'
                ? m.source.subarray(0, (source as { maxLength: number }).maxLength)
                : m.source,
          }
        : {}),
    };
  }
  async fetchAll(range: string, query: Record<string, unknown>, opts?: { uid?: boolean }) {
    this.log.push({ op: 'fetchAll', args: [range, query, opts] });
    const pick = (n: number) =>
      opts?.uid ? range.split(',').map(Number).includes(n) : n >= Number(range.split(':')[0]);
    return this.messages
      .filter((m) => pick(opts?.uid ? m.uid : m.seq))
      .map((m) => this.row(m, query));
  }
  async fetchOne(uid: string, query: Record<string, unknown>, opts?: { uid?: boolean }) {
    this.log.push({ op: 'fetchOne', args: [uid, query, opts] });
    const m = this.messages.find((x) => String(x.uid) === uid);
    return m ? this.row(m, query) : false;
  }
  /** INTERNALDATE per UID. */
  readonly received = new Map<number, Date>();
  /** The answer of search, false as imapflow gives it for a failed one. */
  found: number[] | false = [3, 7];
  /** BODYSTRUCTURE of every message, as imapflow parses it. */
  structure: unknown = undefined;
  /** What the server answers for HEADER.FIELDS, per UID. */
  readonly headerBlock = new Map<number, string>();
  async download(range: string, part: string, opts: unknown) {
    this.log.push({ op: 'download', args: [range, part, opts] });
    return {
      meta: { expectedSize: 4, contentType: 'text/plain', charset: 'iso-8859-1' },
      content: Readable.from([Buffer.from('caf\xe9', 'latin1')]),
    };
  }
  async search(query: unknown, opts: unknown) {
    this.log.push({ op: 'search', args: [query, opts] });
    return this.found;
  }
  async messageFlagsAdd(...args: unknown[]) {
    this.log.push({ op: 'flagsAdd', args });
    return true;
  }
  async messageFlagsRemove(...args: unknown[]) {
    this.log.push({ op: 'flagsRemove', args });
    return true;
  }
  async messageMove(...args: unknown[]) {
    this.log.push({ op: 'move', args });
    return { path: 'INBOX', destination: 'Archive', uidValidity: 42n, uidMap: new Map([[3, 10]]) };
  }
  async messageCopy(...args: unknown[]) {
    this.log.push({ op: 'copy', args });
    return { path: 'INBOX', destination: 'Archive' };
  }
  async messageDelete(...args: unknown[]) {
    this.log.push({ op: 'delete', args });
    return true;
  }
  async append(...args: unknown[]) {
    this.log.push({ op: 'append', args: args.slice(0, 1) });
    return { destination: args[0], uidValidity: 9n, uid: 5 };
  }
  async mailboxCreate(path: string) {
    this.log.push({ op: 'create', args: [path] });
    return { path, created: true };
  }
  async getQuota() {
    return { path: 'INBOX', storage: { usage: 100, limit: 1000 } };
  }
}

const ICLOUD_LISTING: ListItem[] = [
  { path: 'INBOX', specialUse: '\\Inbox', specialUseSource: 'name' },
  // iCloud names without SPECIAL-USE flags, as a server without the extension lists them.
  { path: 'Sent Messages' },
  { path: 'Deleted Messages' },
  { path: 'Drafts', specialUse: '\\Drafts', specialUseSource: 'name' },
  { path: 'Archive' },
  { path: 'Junk' },
  { path: 'Work', flags: ['\\Noselect', '\\HasChildren'] },
  { path: 'Work/Projects' },
];

function store(listing: ListItem[] = ICLOUD_LISTING) {
  const clients: FakeImapFlow[] = [];
  const conn = new ImapConnection({
    alias: 'lab',
    host: 'imap.mail.me.com',
    port: 993,
    user: 'lab@icloud.com',
    password: async () => FAKE_PASSWORD,
    timeoutMs: 1000,
    createClient: (options) => {
      const c = new FakeImapFlow(options, listing);
      clients.push(c);
      return c as unknown as ImapFlow;
    },
  });
  const s = createImapMailStore(conn);
  return { store: s, client: () => clients[0]!, conn };
}

async function code(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ICloudError);
  return (err as ICloudError).code;
}

describe('IMAP mail store', () => {
  it('searches for a conversation with one OR of Message-IDs and subject', async () => {
    const { store: s, client } = store();
    const messageIds = ['<a@example.org>', '<b@example.org>'];
    await s.searchUids('INBOX', { thread: { messageIds, subject: 'Numbers' } });
    expect(client().log.find((l) => l.op === 'search')!.args[0]).toEqual({
      or: [
        { header: { 'message-id': '<a@example.org>' } },
        { header: { 'message-id': '<b@example.org>' } },
        { subject: 'Numbers' },
      ],
    });
    // Without a term the OR would vanish and every message would match.
    expect(await code(s.searchUids('INBOX', { thread: { messageIds: [] } }))).toBe('invalid');
  });

  it('orders a search by the time received when asked, else by UID', async () => {
    const { store: s, client } = store();
    const page = { offset: 0, limit: 1 };
    const byUid = await s.searchMessages('INBOX', {}, page);
    expect(byUid.messages.map((m) => m.ref.uid)).toEqual([7]);
    client().received.set(3, new Date('2026-11-05T00:00:00Z'));
    client().received.set(7, new Date('2026-11-01T00:00:00Z'));
    const byDate = await s.searchMessages('INBOX', {}, { ...page, byDate: true });
    expect(byDate.messages.map((m) => m.ref.uid)).toEqual([3]);
    expect(byDate.messages[0]!.received).toEqual(new Date('2026-11-05T00:00:00Z'));
    expect(byDate.total).toBe(2);
  });

  it('lists the UIDs of a search and fails when the server did not answer it', async () => {
    const { store: s, client } = store();
    expect(await s.searchUids('INBOX', { seen: false })).toEqual({
      uidValidity: '1700000000',
      uids: [7, 3],
    });
    client().found = false;
    expect(await code(s.searchUids('INBOX', { seen: false }))).toBe('protocol');
  });

  it('resolves aliases through special use with the iCloud names as fallback', async () => {
    const { store: s, conn } = store();
    expect(await s.resolveMailbox('inbox')).toBe('INBOX');
    expect(await s.resolveMailbox('Sent')).toBe('Sent Messages');
    expect(await s.resolveMailbox('trash')).toBe('Deleted Messages');
    expect(await s.resolveMailbox('drafts')).toBe('Drafts');
    expect(await s.resolveMailbox('junk')).toBe('Junk');
    expect(await s.resolveMailbox('archive')).toBe('Archive');
    expect(await s.resolveMailbox('Work/Projects')).toBe('Work/Projects');
    expect(await code(s.resolveMailbox('Nope'))).toBe('not-found');
    // A mailbox that cannot hold messages is refused.
    expect(await code(s.resolveMailbox('Work'))).toBe('invalid');
    await conn.close();
  });

  it('prefers a SPECIAL-USE flag of the server over the iCloud name', async () => {
    const { store: s, conn } = store([
      { path: 'INBOX' },
      { path: 'Sent Messages' },
      { path: 'Gesendet', specialUse: '\\Sent', specialUseSource: 'extension' },
    ]);
    expect(await s.resolveMailbox('sent')).toBe('Gesendet');
    await conn.close();
  });

  it('shows paths with / and leaves out names that contain / on a server with another delimiter', async () => {
    const { store: s, conn } = store([
      { path: 'INBOX', delimiter: '.' },
      { path: 'Work.Projects', delimiter: '.' },
      { path: 'a/b', delimiter: '.' },
    ]);
    const boxes = await s.listMailboxes({ status: true });
    expect(boxes.map((b) => b.path)).toEqual(['INBOX', 'Work/Projects']);
    expect(boxes[1]).toMatchObject({ messages: 2, unseen: 1, uidValidity: '1700000000' });
    await conn.close();
  });

  it('reads with EXAMINE and BODY.PEEK and never touches flags', async () => {
    const { store: s, client, conn } = store();
    const ref = { mailbox: 'INBOX', uidValidity: '1700000000', uid: 3 };
    const msg = await s.fetchMessage(ref, { maxBytes: 1_000_000 });
    expect(msg.source.equals(fixture('hidden-html.eml'))).toBe(true);
    expect(client().locks).toEqual([{ path: 'INBOX', readOnly: true }]);
    const ops = client().log.map((l) => l.op);
    expect(ops.filter((op) => op.startsWith('flags'))).toEqual([]);
    const sourceFetch = client().log.find(
      (l) => l.op === 'fetchOne' && (l.args[1] as { source?: unknown }).source !== undefined,
    );
    // imapflow sends `source` as BODY.PEEK[], the uid flag makes the range a UID set.
    expect(sourceFetch?.args).toEqual(['3', { uid: true, source: true }, { uid: true }]);
    await conn.close();
  });

  it('refuses a stale UIDVALIDITY with "list it again"', async () => {
    const { store: s, conn } = store();
    const err = await s
      .fetchMessage({ mailbox: 'INBOX', uidValidity: '1', uid: 3 }, { maxBytes: 1000 })
      .catch((e: unknown) => e as ICloudError);
    expect(err).toBeInstanceOf(ICloudError);
    expect((err as ICloudError).code).toBe('changed');
    expect((err as ICloudError).message).toMatch(/list it again/);
    // The server's name of a mailbox is text from iCloud, the refusal does not quote it.
    expect((err as ICloudError).message).not.toContain('INBOX');
    expect(await code(s.setFlags('INBOX', '1', [3], { add: ['\\Seen'] }))).toBe('changed');
    await conn.close();
  });

  it('refuses a message above maxBytes, or fetches its start when partial is allowed', async () => {
    const { store: s, client, conn } = store();
    const ref = { mailbox: 'INBOX', uidValidity: '1700000000', uid: 3 };
    expect(await code(s.fetchMessage(ref, { maxBytes: 100 }))).toBe('too-large');
    const partial = await s.fetchMessage(ref, { maxBytes: 100, allowPartial: true });
    expect(partial.truncated).toBe(true);
    expect(partial.source.length).toBe(100);
    expect(client().log.at(-1)?.args[1]).toEqual({ uid: true, source: { maxLength: 100 } });
    await conn.close();
  });

  it('lists newest first with a preview from the start of each message', async () => {
    const { store: s, conn } = store();
    const page = await s.listMessages('INBOX', { offset: 0, limit: 10, preview: true });
    expect(page.total).toBe(2);
    expect(page.messages.map((m) => m.ref.uid)).toEqual([7, 3]);
    expect(page.messages[1]!.preview).toBe(
      'Hello, the quarterly report is attached in the portal.',
    );
    expect(page.messages[0]!.ref).toEqual({ mailbox: 'INBOX', uidValidity: '1700000000', uid: 7 });
    await conn.close();
  });

  it('searches with UIDs and pages the result', async () => {
    const { store: s, client, conn } = store();
    const page = await s.searchMessages('INBOX', { from: 'alice' }, { offset: 1, limit: 1 });
    expect(page.total).toBe(2);
    expect(page.messages.map((m) => m.ref.uid)).toEqual([3]);
    expect(client().log.find((l) => l.op === 'search')?.args).toEqual([
      { from: 'alice' },
      { uid: true },
    ]);
    await conn.close();
  });

  it('expunges only with UIDPLUS, so other deleted messages stay', async () => {
    const { store: s, client, conn } = store();
    await s.expunge('INBOX', '1700000000', [3]);
    expect(client().log.at(-1)).toEqual({ op: 'delete', args: ['3', { uid: true }] });
    client().capabilities.delete('UIDPLUS');
    expect(await code(s.expunge('INBOX', '1700000000', [3]))).toBe('unavailable');
    expect(client().log.filter((l) => l.op === 'delete')).toHaveLength(1);
    await conn.close();
  });

  it('moves with MOVE or UIDPLUS only and reports the new UIDs', async () => {
    const { store: s, client, conn } = store();
    const res = await s.move('INBOX', '1700000000', [3], 'Archive');
    expect(res).toEqual({ targetUidValidity: '42', uidMap: new Map([[3, 10]]) });
    expect(client().locks.at(-1)).toEqual({ path: 'INBOX', readOnly: false });
    client().capabilities.delete('MOVE');
    client().capabilities.delete('UIDPLUS');
    expect(await code(s.move('INBOX', '1700000000', [3], 'Archive'))).toBe('unavailable');
    await conn.close();
  });

  it('checks UIDs and new mailbox names before anything is sent', async () => {
    const { store: s, conn } = store();
    expect(await code(s.setFlags('INBOX', '1700000000', [0], { add: ['\\Seen'] }))).toBe('invalid');
    expect(await code(s.createMailbox('Work/*'))).toBe('invalid');
    expect(await code(s.createMailbox('a/../b'))).toBe('invalid');
    expect(await code(s.createMailbox('bad\nname'))).toBe('invalid');
    expect(await s.createMailbox('Work/New/')).toEqual({ path: 'Work/New', created: true });
    await conn.close();
  });

  it('reads one part entry of BODYSTRUCTURE without content, and the part with transfer decoding only', async () => {
    const { store: s, client, conn } = store();
    const ref = { mailbox: 'INBOX', uidValidity: '1700000000', uid: 3 };
    await s.listMailboxes();
    client().structure = {
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain', encoding: '7bit', size: 12 },
        {
          part: '2',
          type: 'APPLICATION/PDF',
          encoding: 'BASE64',
          size: 4000,
          disposition: 'ATTACHMENT',
          dispositionParameters: { filename: 'Rechnung ä.pdf' },
        },
        { part: '3', type: 'image/png', size: 10, parameters: { name: 'logo.png' } },
      ],
    };
    expect(await s.partStructure(ref, '2')).toEqual({
      type: 'application/pdf',
      size: 4000,
      encoding: 'base64',
      disposition: 'attachment',
      filename: 'Rechnung ä.pdf',
      multipart: false,
    });
    expect(await s.partStructure(ref, '3')).toMatchObject({
      filename: 'logo.png',
      encoding: '7bit',
    });
    expect(await s.partStructure(ref, '4')).toBeUndefined();
    const fetches = client().log.filter((l) => l.op === 'fetchOne');
    expect(fetches.at(-1)?.args).toEqual(['3', { uid: true, bodyStructure: true }, { uid: true }]);
    expect(fetches.some((l) => (l.args[1] as { source?: unknown }).source !== undefined)).toBe(
      false,
    );
    expect(await code(s.partStructure(ref, '2 BODY[]'))).toBe('invalid');

    const part = await s.fetchPart(ref, '2', { maxBytes: 100 });
    // No charset conversion: the bytes stay as stored.
    expect(part.content.equals(Buffer.from('caf\xe9', 'latin1'))).toBe(true);
    expect(client().log.at(-1)).toEqual({
      op: 'download',
      args: ['3', '2', { uid: true, maxBytes: 101, decodeText: false }],
    });
    expect(client().locks.every((l) => l.readOnly)).toBe(true);
    await conn.close();
  });

  it('finds parts depth first, a single part message as 1', () => {
    const single = { type: 'application/pdf', size: 9 };
    expect(findPart(single as never, '1')).toBe(single);
    expect(findPart(single as never, '2')).toBeUndefined();
    const inner = { part: '2', type: 'text/plain', size: 5 };
    const wrapper = { part: '2', type: 'message/rfc822', size: 50, childNodes: [inner] };
    const tree = {
      type: 'multipart/mixed',
      childNodes: [{ part: '1', type: 'text/plain' }, wrapper],
    };
    expect(findPart(tree as never, '2')).toBe(wrapper);
    expect(findPart(tree as never, '1')).toEqual({ part: '1', type: 'text/plain' });
  });

  it('fetches one header field per UID with HEADER.FIELDS, unfolded', async () => {
    const { store: s, client, conn } = store();
    await s.listMailboxes();
    client().headerBlock.set(3, 'X-iCloud-MCP-Draft: 1');
    client().headerBlock.set(7, '');
    const values = await s.headerValues('INBOX', '1700000000', [3, 7], 'X-iCloud-MCP-Draft');
    expect(values).toEqual(
      new Map([
        [3, ['1']],
        [7, []],
      ]),
    );
    const fetch = client().log.find((l) => l.op === 'fetchAll');
    expect(fetch?.args).toEqual([
      '3,7',
      { uid: true, headers: ['X-iCloud-MCP-Draft'] },
      { uid: true },
    ]);
    expect(await code(s.headerValues('INBOX', '1700000000', [3], 'X-A)] BODY[]'))).toBe('invalid');
    expect(
      headerValuesOf(
        Buffer.from('x-icloud-mcp-draft:\r\n  1\r\nX-Other: 2\r\n\r\n'),
        'X-iCloud-MCP-Draft',
      ),
    ).toEqual(['1']);
    await conn.close();
  });

  it('appends to a listed mailbox and reads the quota', async () => {
    const { store: s, conn } = store();
    expect(await s.append('Sent Messages', Buffer.from('x'), { flags: ['\\Seen'] })).toEqual({
      uidValidity: '9',
      uid: 5,
    });
    expect(await s.quota()).toEqual({ storage: { usage: 100, limit: 1000 } });
    await conn.close();
  });
});

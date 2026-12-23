import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { simpleParser } from 'mailparser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryAuditLog } from '../src/audit/audit.js';
import { isDraftTool, profileSettings } from '../src/cli/account-wizard.js';
import { computeToolStates } from '../src/cli/tools.js';
import { renderSettingsDocument, syncSettingsDocument } from '../src/config/write.js';
import { ICloudError } from '../src/icloud/errors.js';
import type { CardDavClient } from '../src/icloud/types.js';
import { DANGEROUS_EXTENSIONS, isDangerousName } from '../src/policy/attachments.js';
import { createSlidingWindowLimiter } from '../src/policy/ratelimit.js';
import {
  createFileOwnDraftStore,
  messageIdHash,
  OWN_DRAFTS_FILE,
  type OwnDraftStore,
} from '../src/safety/own-drafts.js';
import { selectTools } from '../src/server/server.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';
import { mailTools } from '../src/tools/mail.js';
import { ownDraftEntry } from '../src/tools/mail/drafts.js';
import { fakeAccountClients, fakeAccounts, fakeSettings } from './helpers/fixtures.js';
import { accept, buildServer, elicitation } from './helpers/framework.js';
import { FakeMailSender, FakeMailStore, fixture } from './helpers/mail.js';
import { connect, textOf } from './helpers/mcp-harness.js';

/*
 * icloud_draft_create, icloud_draft_update and icloud_draft_delete through
 * the real server (policy, confirmation, audit) against the fake MailStore:
 * changing drafts, attachments given as content or taken from other
 * messages, and the read and drafts profile of setup.
 */

let dir: string;
let uploads: string;
/** The list of drafts the server of the current test stored, a real file in `dir`. */
let ownList: OwnDraftStore;
let ownFile: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'icloud-mcp-drafts-'));
  uploads = path.join(dir, 'uploads');
  mkdirSync(uploads);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

interface SetupOptions {
  maxUploadBytes?: number;
  mailboxes?: { read: string[]; write: string[] };
  recipients?: string[];
  drafts?: { maxPerHour?: number; maxBytesPerHour?: number };
}

function setup(options: SetupOptions = {}) {
  const settings = fakeSettings(['lab'], {
    attachments: {
      uploadDirs: [uploads],
      downloadDir: path.join(dir, 'downloads'),
      ...(options.maxUploadBytes !== undefined ? { maxUploadBytes: options.maxUploadBytes } : {}),
    } as never,
    ...(options.drafts ? { safety: { drafts: options.drafts } as never } : {}),
  });
  const lab = settings.accounts.lab!;
  if (options.mailboxes) lab.mailboxes = options.mailboxes;
  if (options.recipients) lab.mail.recipients = options.recipients;
  const store = new FakeMailStore();
  const sender = new FakeMailSender();
  const carddav = {
    knownAddresses: async () => new Set<string>(),
  } as unknown as CardDavClient;
  const accounts = fakeAccounts(settings, {
    lab: fakeAccountClients('lab', {
      imap: async () => store,
      smtp: async () => sender,
      carddav: async () => carddav,
    }),
  });
  ownFile = path.join(dir, 'state', OWN_DRAFTS_FILE);
  ownList = createFileOwnDraftStore({ path: ownFile });
  const list = ownList;
  accounts.ownDrafts = () => list;
  const audit = memoryAuditLog();
  const { server } = buildServer(mailTools, settings, {
    accounts,
    outboundLimiter: createSlidingWindowLimiter(10),
    audit,
  });
  return { server, store, sender, settings, audit, accounts };
}

function payload(result: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(textOf(result)) as Record<string, unknown>;
}

/** The parsed source of the message with this tool id in the fake store. */
async function stored(store: FakeMailStore, id: string) {
  const m = /^(.+)\/([0-9]+):([0-9]+)$/.exec(id)!;
  const box = store.box(m[1] === 'drafts' ? 'Drafts' : m[1]!);
  const msg = box.messages.find((x) => x.uid === Number(m[3]))!;
  expect(msg, id).toBeDefined();
  return { parsed: await simpleParser(msg.source), flags: [...msg.flags] };
}

/** `source` with a new random Message-ID instead of its own. */
function withMessageId(source: Buffer): { source: Buffer; messageId: string } {
  const messageId = `<${randomBytes(16).toString('hex')}@example.com>`;
  const text = source.toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const header = text.slice(0, end).replace(/^Message-ID:.*(\r?\n[ \t].*)*(\r?\n|$)/gim, '');
  return {
    source: Buffer.from(`Message-ID: ${messageId}\r\n${header}${text.slice(end)}`, 'latin1'),
    messageId,
  };
}

/**
 * A draft in Drafts with \Draft and a new Message-ID. `own` (default) puts
 * the Message-ID and the digest of its content on the list of drafts this server stored, without it the
 * draft is one the user wrote in the Mail app. Returns its id.
 */
async function addDraft(
  store: FakeMailStore,
  source: Buffer,
  flags = ['\\Draft', '\\Seen'],
  own = true,
): Promise<string> {
  const draft = withMessageId(source);
  if (own) expect(ownList.record('lab', await ownDraftEntry(draft.source))).toBe(true);
  return store.add('Drafts', draft.source, flags);
}

const base64 = (text: string) => Buffer.from(text).toString('base64');

describe('icloud_draft_update', () => {
  it('changes only the given fields, keeps recipients, text, threading and attachments, trashes the old draft', async () => {
    const { server, store, sender } = setup();
    const original = store.add('INBOX', fixture('rfc2047.eml'));
    const h = await connect(server);
    const created = payload(
      await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        cc: ['carol@example.com'],
        bcc: ['hidden@example.org'],
        subject: 'First subject',
        body: 'Line one\nLine two',
        inReplyTo: original,
        attachmentContent: [{ filename: 'notes.txt', text: 'meeting notes' }],
      }),
    );
    const oldId = created.id as string;
    const before = await stored(store, oldId);

    const r = await h.callTool('icloud_draft_update', { id: oldId, subject: 'Better subject' });
    expect(r.isError).toBeUndefined();
    const result = payload(r);
    expect(result).toMatchObject({
      updated: true,
      previousId: oldId,
      previousTrashed: true,
      attachments: 1,
    });
    const newId = result.id as string;
    expect(newId).not.toBe(oldId);

    const after = await stored(store, newId);
    expect(after.flags.sort()).toEqual(['\\Draft', '\\Seen']);
    expect(after.parsed.subject).toBe('Better subject');
    expect(after.parsed.text?.trim()).toBe('Line one\nLine two');
    expect(after.parsed.to).toEqual(before.parsed.to);
    expect(after.parsed.cc).toEqual(before.parsed.cc);
    expect(after.parsed.bcc).toEqual(before.parsed.bcc);
    expect(after.parsed.from).toEqual(before.parsed.from);
    expect(after.parsed.inReplyTo).toBe(before.parsed.inReplyTo);
    expect(after.parsed.inReplyTo).toBeDefined();
    expect(after.parsed.references).toEqual(before.parsed.references);
    expect(after.parsed.attachments.map((a) => [a.filename, a.content.toString()])).toEqual([
      ['notes.txt', 'meeting notes'],
    ]);

    // The old draft is in the trash, not expunged, and kept its flags.
    expect(store.box('Drafts').messages).toHaveLength(1);
    const trashed = store.box('Deleted Messages').messages;
    expect(trashed).toHaveLength(1);
    expect(trashed[0]!.flags.has('\\Draft')).toBe(true);
    expect(store.calls).not.toContain('expunge Drafts');
    expect(sender.sent).toEqual([]);
    // Loading the old draft never set \Seen through a flag change.
    expect(store.flagChanges).toEqual([]);
  });

  it('replaces recipients and body when given, [] clears a list', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    const { id } = payload(
      await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        cc: ['carol@example.com'],
        subject: 'S',
        body: 'old',
      }),
    );
    const r = payload(
      await h.callTool('icloud_draft_update', {
        id,
        to: ['dave@example.com'],
        cc: [],
        body: 'new text',
      }),
    );
    const { parsed } = await stored(store, r.id as string);
    expect(parsed.to).toMatchObject({ value: [{ address: 'dave@example.com' }] });
    expect(parsed.cc).toBeUndefined();
    expect(parsed.text?.trim()).toBe('new text');
    expect(parsed.subject).toBe('S');
  });

  it('keeps the old attachments unless removed by file name or partId, refuses unknown ones', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    const { id } = payload(
      await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        attachmentContent: [
          { filename: 'a.txt', text: 'A' },
          { filename: 'b.txt', text: 'B' },
          { filename: 'c.txt', text: 'C' },
        ],
      }),
    );
    const get = await h.callTool('icloud_message_get', { id });
    const listed = JSON.parse(textOf(get).split('\n')[2]!) as {
      attachments: Array<{ partId: string; filename: string }>;
    };
    const partOfC = listed.attachments.find((a) => a.filename === 'c.txt')!.partId;

    const unknown = await h.callTool('icloud_draft_update', {
      id,
      removeAttachments: ['nope.txt'],
    });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain('no attachment "nope.txt"');
    expect(store.appended).toHaveLength(1);

    const r = payload(
      await h.callTool('icloud_draft_update', {
        id,
        removeAttachments: ['a.txt', partOfC],
        attachmentContent: [{ filename: 'd.txt', text: 'D' }],
      }),
    );
    expect(r.attachments).toBe(2);
    const { parsed } = await stored(store, r.id as string);
    expect(parsed.attachments.map((a) => a.filename)).toEqual(['b.txt', 'd.txt']);
  });

  it('refuses messages outside Drafts and messages without the \\Draft flag', async () => {
    const { server, store } = setup();
    const inbox = store.add('INBOX', fixture('rfc2047.eml'), ['\\Draft']);
    const unflagged = await addDraft(store, fixture('rfc2047.eml'), ['\\Seen']);
    const h = await connect(server);
    for (const id of [inbox, unflagged]) {
      const r = await h.callTool('icloud_draft_update', { id, subject: 'X' });
      expect(r.isError, id).toBe(true);
      expect(textOf(r)).toContain('is not a draft');
      const d = await h.callTool('icloud_draft_delete', { ids: [id] });
      expect(d.isError, id).toBe(true);
      expect(textOf(d)).toContain('is not a draft');
    }
    expect(store.appended).toEqual([]);
    expect(store.calls.filter((c) => c.startsWith('move'))).toEqual([]);
    expect(store.box('Deleted Messages').messages).toEqual([]);
  });

  it('refuses a draft with HTML text without a new body, accepts it with one as plain text', async () => {
    const { server, store } = setup();
    const id = await addDraft(store, fixture('hidden-html.eml'));
    const h = await connect(server);
    const refused = await h.callTool('icloud_draft_update', { id, subject: 'Shorter' });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('formatted (HTML) text');
    expect(textOf(refused)).toContain('body');
    expect(store.appended).toEqual([]);
    expect(store.box('Drafts').messages).toHaveLength(1);

    const r = payload(
      await h.callTool('icloud_draft_update', {
        id,
        body: 'Plain text now',
        // The Mail app draft names a From address outside mail.senders, the draft checks still apply.
        from: 'lab@icloud.com',
      }),
    );
    const { parsed } = await stored(store, r.id as string);
    expect(parsed.html).toBe(false);
    expect(parsed.text?.trim()).toBe('Plain text now');
  });

  it('names both ids when the old draft cannot be moved to the trash', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    const { id } = payload(
      await h.callTool('icloud_draft_create', { to: ['bob@example.com'], subject: 'S', body: 'B' }),
    );
    store.failMove = new ICloudError('Moving messages failed.', {
      service: 'imap',
      code: 'protocol',
    });
    const r = await h.callTool('icloud_draft_update', { id, body: 'Fixed' });
    expect(r.isError).toBeUndefined();
    const result = payload(r);
    expect(result.previousTrashed).toBe(false);
    expect(result.previousId).toBe(id);
    expect(result.id).toMatch(/^drafts\/[0-9]+:2$/);
    expect(result.warning).toContain('icloud_draft_delete');
    expect(store.box('Drafts').messages).toHaveLength(2);
    // Both versions stay on the list, so the old one can still be trashed as the warning says.
    store.failMove = undefined;
    const del = await h.callTool('icloud_draft_delete', { ids: [id] });
    expect(del.isError).toBeUndefined();
    const next = await h.callTool('icloud_draft_update', { id: result.id, body: 'Again' });
    expect(next.isError).toBeUndefined();
  });

  it('runs the draft checks on the merged draft', async () => {
    const { server, store } = setup({ recipients: ['*@example.com'] });
    const h = await connect(server);
    const { id } = payload(
      await h.callTool('icloud_draft_create', { to: ['bob@example.com'], subject: 'S', body: 'B' }),
    );
    const r = await h.callTool('icloud_draft_update', { id, cc: ['x@attacker.example'] });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('does not allow "x@attacker.example"');
    expect(store.appended).toHaveLength(1);
  });
});

describe('icloud_draft_delete', () => {
  it('moves drafts to the trash, all or nothing, never expunges', async () => {
    const { server, store, audit } = setup();
    const a = await addDraft(store, fixture('rfc2047.eml'));
    const b = await addDraft(store, fixture('rfc2047.eml'));
    const plain = await addDraft(store, fixture('rfc2047.eml'), []);
    const h = await connect(server);

    const mixed = await h.callTool('icloud_draft_delete', { ids: [a, plain] });
    expect(textOf(mixed)).toContain('is not a draft');
    const missing = await h.callTool('icloud_draft_delete', { ids: [a, 'Drafts/1700000000:99'] });
    expect(textOf(missing)).toContain('was not found');
    expect(store.box('Deleted Messages').messages).toEqual([]);

    const r = payload(await h.callTool('icloud_draft_delete', { ids: [a, b] }));
    expect(r).toEqual({ trashed: [a, b], trash: 'trash' });
    expect(store.box('Drafts').messages).toHaveLength(1);
    expect(store.box('Deleted Messages').messages).toHaveLength(2);
    expect(store.calls.filter((c) => c.startsWith('expunge'))).toEqual([]);
    const entry = audit.entries.find((e) => e.tool === 'icloud_draft_delete' && e.result === 'ok')!;
    expect(entry.target).toMatchObject({ mailbox: 'Drafts', targetMailbox: 'Deleted Messages' });
  });

  it('refuses ids of another mailbox and does not ask the user', async () => {
    const { server, store } = setup();
    const inbox = store.add('INBOX', fixture('rfc2047.eml'), ['\\Draft']);
    const h = await connect(server, { capabilities: elicitation, onRequest: accept });
    expect(textOf(await h.callTool('icloud_draft_delete', { ids: [inbox] }))).toContain(
      'is not a draft',
    );
    const d = await addDraft(store, fixture('rfc2047.eml'));
    expect((await h.callTool('icloud_draft_delete', { ids: [d] })).isError).toBeUndefined();
    expect(h.incoming).toEqual([]);
  });
});

describe('attachments given as content', () => {
  it('stores base64 and text content without a question', async () => {
    const { server, store } = setup();
    const h = await connect(server, { capabilities: elicitation, onRequest: accept });
    const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10]);
    const r = payload(
      await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        attachmentContent: [
          { filename: 'summary.pdf', contentBase64: pdf.toString('base64') },
          { filename: 'table.csv', text: 'a;b\n1;2\n', contentType: 'text/csv' },
        ],
      }),
    );
    expect(h.incoming).toEqual([]);
    const { parsed } = await stored(store, r.id as string);
    const [first, second] = parsed.attachments;
    expect(first!.filename).toBe('summary.pdf');
    expect(first!.content.equals(pdf)).toBe(true);
    expect(second!.filename).toBe('table.csv');
    expect(second!.contentType).toBe('text/csv');
    expect(second!.content.toString()).toBe('a;b\n1;2\n');
  });

  it('limits all attachments together by attachments.maxUploadBytes, kept ones included', async () => {
    const { server, store } = setup({ maxUploadBytes: 100 });
    const h = await connect(server);
    const call = (attachmentContent: unknown[]) =>
      h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        attachmentContent,
      });
    const exact = await call([{ filename: 'a.txt', text: 'x'.repeat(100) }]);
    expect(exact.isError).toBeUndefined();
    const over = await call([
      { filename: 'a.txt', text: 'x'.repeat(60) },
      { filename: 'b.txt', contentBase64: base64('y'.repeat(41)) },
    ]);
    expect(over.isError).toBe(true);
    expect(textOf(over)).toContain('attachments.maxUploadBytes (100)');
    // UTF-8 bytes count, not characters.
    expect((await call([{ filename: 'u.txt', text: 'ä'.repeat(51) }])).isError).toBe(true);

    const id = payload(exact).id as string;
    const update = await h.callTool('icloud_draft_update', {
      id,
      attachmentContent: [{ filename: 'c.txt', text: 'z' }],
    });
    expect(textOf(update)).toContain('the ones it keeps included');
    expect(store.appended).toHaveLength(1);
  });

  it('refuses too long base64 by its length, before decoding it', async () => {
    const { server, store } = setup({ maxUploadBytes: 1000 });
    const h = await connect(server);
    const big = base64('q'.repeat(1001));
    const from = vi.spyOn(Buffer, 'from');
    const r = await h.callTool('icloud_draft_create', {
      to: ['bob@example.com'],
      subject: 'S',
      body: 'B',
      attachmentContent: [{ filename: 'big.bin', contentBase64: big }],
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('attachments.maxUploadBytes (1000)');
    expect(from.mock.calls.filter((c) => c[0] === big)).toEqual([]);
    expect(store.appended).toEqual([]);
  });

  it('refuses invalid base64 and entries with both or neither content', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    const call = (entry: Record<string, unknown>) =>
      h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        attachmentContent: [{ filename: 'a.bin', ...entry }],
      });
    expect(textOf(await call({ contentBase64: 'QUJD\nREVG' }))).toContain('not valid base64');
    expect(textOf(await call({ contentBase64: 'QUJ' }))).toContain('not valid base64');
    expect(textOf(await call({ contentBase64: 'QUJD', text: 'ABC' }))).toContain('exactly one');
    expect(textOf(await call({}))).toContain('exactly one');
    expect(store.appended).toEqual([]);
  });

  it('refuses names with a dangerous extension and sanitizes the others', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    const call = (filename: string) =>
      h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        attachmentContent: [{ filename, text: 'x' }],
      });
    for (const name of ['run.exe', 'invoice.pdf.js', 'macro.docm', 'trick.exe.', 'a/b.lnk']) {
      const r = await call(name);
      expect(r.isError, name).toBe(true);
      expect(textOf(r)).toContain('can run code');
    }
    expect(store.appended).toEqual([]);
    const ok = payload(await call('../../etc/passwd'));
    const { parsed } = await stored(store, ok.id as string);
    expect(parsed.attachments[0]!.filename).toBe('_.._etc_passwd');
  });

  it('keeps contents out of the audit log', async () => {
    const { server, audit } = setup();
    const h = await connect(server);
    const secretText = 'confidential table content';
    const secretB64 = base64('binary secret payload');
    const { id } = payload(
      await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'Private subject',
        body: 'Private body',
        attachmentContent: [
          { filename: 'table.txt', text: secretText },
          { filename: 'blob.bin', contentBase64: secretB64 },
        ],
      }),
    );
    await h.callTool('icloud_draft_update', {
      id,
      body: 'Another private body',
      attachmentContent: [{ filename: 'more.txt', text: secretText }],
    });
    const records = JSON.stringify(audit.entries);
    for (const text of [
      secretText,
      secretB64,
      'Private subject',
      'Private body',
      'Another private body',
    ]) {
      expect(records).not.toContain(text);
    }
    const update = audit.entries.find(
      (e) => e.tool === 'icloud_draft_update' && e.result === 'ok',
    )!;
    expect(update.target?.attachments).toEqual(['table.txt', 'blob.bin', 'more.txt']);
    expect(update.target?.messageIds?.[0]).toMatch(/^Drafts\/[0-9]+:1$/);
  });
});

describe('attachments of other messages', () => {
  it('copies an attachment of a readable message, refuses unreadable mailboxes, unknown parts and dangerous names', async () => {
    const { server, store, audit } = setup({
      mailboxes: {
        read: ['INBOX', 'Drafts', 'Deleted Messages'],
        write: ['Drafts', 'Deleted Messages'],
      },
    });
    const invoice = store.add('INBOX', fixture('attachment-exe.eml'));
    const hidden = store.add('Private', fixture('attachment-exe.eml'));
    const h = await connect(server, { capabilities: elicitation, onRequest: accept });
    const get = JSON.parse(
      textOf(await h.callTool('icloud_message_get', { id: invoice })).split('\n')[2]!,
    ) as {
      attachments: Array<{ partId: string; filename: string }>;
    };
    const notes = get.attachments.find((a) => a.filename === 'notes.txt')!.partId;
    const exe = get.attachments.find((a) => a.filename === 'invoice.pdf.exe')!.partId;
    const call = (messageId: string, partId: string) =>
      h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        forwardAttachments: [{ messageId, partId }],
      });

    const dangerous = await call(invoice, exe);
    expect(textOf(dangerous)).toContain(
      'forwardAttachments entry 1 has a file extension that can run code',
    );
    // The third party name is not repeated in the refusal.
    expect(textOf(dangerous)).not.toContain('invoice.pdf.exe');
    expect(textOf(await call(hidden, notes))).toContain('not readable under mailboxes.read');
    expect(textOf(await call(invoice, '9'))).toContain('no attachment with this partId');
    expect(store.appended).toEqual([]);

    const r = payload(await call(invoice, notes));
    expect(h.incoming).toEqual([]);
    const { parsed } = await stored(store, r.id as string);
    expect(parsed.attachments.map((a) => [a.filename, a.content.toString().trim()])).toEqual([
      ['notes.txt', 'plain notes'],
    ]);
    const entry = audit.entries.find((e) => e.tool === 'icloud_draft_create' && e.result === 'ok')!;
    expect(entry.target).toMatchObject({ messageIds: [invoice], attachments: ['notes.txt'] });
    // Reading the source message never changed its flags.
    expect(store.flagChanges).toEqual([]);
  });
});

describe('confirmation', () => {
  it('asks for files from attachments.uploadDirs on update, with the path, not for content of the call', async () => {
    const { server, store } = setup();
    const file = path.join(uploads, 'report.txt');
    writeFileSync(file, 'numbers');
    const h = await connect(server, { capabilities: elicitation, onRequest: accept });
    const { id } = payload(
      await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        attachmentContent: [{ filename: 'kept.txt', text: 'kept' }],
      }),
    );
    expect(h.incoming).toEqual([]);
    const r = await h.callTool('icloud_draft_update', {
      id,
      attachments: [file],
      attachmentContent: [{ filename: 'inline.txt', text: 'inline' }],
    });
    expect(r.isError).toBeUndefined();
    expect(h.incoming).toHaveLength(1);
    const question = h.incoming[0]!.params.message as string;
    expect(question).toContain('icloud_draft_update');
    expect(question).not.toContain('cannot be undone');
    expect(question).toContain(`"report.txt" from ${JSON.stringify(realpathSync(file))} (7 bytes)`);
    expect(question).toContain('"kept.txt" kept from the draft (4 bytes)');
    expect(question).toContain('"inline.txt" given in the call (6 bytes)');
    const { parsed } = await stored(store, payload(r).id as string);
    expect(parsed.attachments.map((a) => a.filename)).toEqual([
      'kept.txt',
      'report.txt',
      'inline.txt',
    ]);
  });
});

describe('read and drafts profile', () => {
  it('switches on the new draft tools and nothing else that is not a read', async () => {
    const drafts = ALL_TOOLS.filter(isDraftTool).map((t) => t.name);
    expect(drafts.sort()).toEqual([
      'icloud_draft_create',
      'icloud_draft_delete',
      'icloud_draft_update',
      'icloud_draft_upload',
    ]);
    for (const name of drafts) {
      const tool = ALL_TOOLS.find((t) => t.name === name)!;
      expect(tool.access, name).toBe('write');
      expect(tool.outbound, name).toBeUndefined();
    }

    // It has the prefix of the draft tools but sends, so the preset must not take it for one.
    const send = ALL_TOOLS.find((t) => t.name === 'icloud_draft_send')!;
    expect([send.access, send.outbound]).toEqual(['destructive', true]);
    expect(isDraftTool(send)).toBe(false);

    const profile = profileSettings('drafts', ALL_TOOLS);
    const settings = fakeSettings(['lab'], {
      readOnly: profile.readOnly,
      categories: profile.categories as never,
    });
    const active = selectTools(ALL_TOOLS, settings).filter((t) => t.access !== 'read');
    expect(active.map((t) => t.name).sort()).toEqual(drafts);
  });
});

/** A message with the attachments given as [name, content type, content]. */
function messageWith(parts: Array<[string, string, string]>): Buffer {
  const lines = [
    'From: Sender <sender@example.com>',
    'To: lab@icloud.com',
    'Subject: Files',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="MIX"',
    '',
    '--MIX',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'See the files.',
  ];
  for (const [name, type, content] of parts) {
    lines.push(
      '--MIX',
      `Content-Type: ${type}; name="${name}"`,
      `Content-Disposition: attachment; filename="${name}"`,
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(content).toString('base64'),
    );
  }
  lines.push('--MIX--', '');
  return Buffer.from(lines.join('\r\n'));
}

/** The Message-ID header of the message with this tool id in the fake store. */
async function messageIdOf(store: FakeMailStore, id: string): Promise<string> {
  const { parsed } = await stored(store, id);
  expect(parsed.messageId).toMatch(/^<[^<>]+>$/);
  return parsed.messageId!;
}

describe('only drafts of this server', () => {
  it('records create and update in the list by the hash of the Message-ID, nothing in the draft', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    const { id } = payload(
      await h.callTool('icloud_draft_create', { to: ['bob@example.com'], subject: 'S', body: 'B' }),
    );
    const first = await messageIdOf(store, id as string);
    // A random id the server made, with the domain of the sender.
    expect(first).toMatch(/^<[0-9a-f]{32}@icloud\.com>$/);
    const source = store.box('Drafts').messages.at(-1)!.source.toString('latin1');
    expect(source.toLowerCase()).not.toContain('x-icloud-mcp');
    expect(ownList.isOwn('lab', first)).toBe(true);
    // Another account does not share the entry.
    expect(ownList.isOwn('other', first)).toBe(false);

    const raw = readFileSync(ownFile, 'utf8');
    expect(raw).toContain(messageIdHash(first));
    expect(raw).not.toContain(first.slice(1, -1));
    if (process.platform !== 'win32') {
      const { statSync } = await import('node:fs');
      expect(statSync(ownFile).mode & 0o777).toBe(0o600);
    }

    const updated = payload(await h.callTool('icloud_draft_update', { id, body: 'B2' }));
    expect(updated.recorded).toBeUndefined();
    const second = await messageIdOf(store, updated.id as string);
    expect(second).not.toBe(first);
    expect(ownList.isOwn('lab', second)).toBe(true);
    // The new version takes the place of the old one.
    expect(ownList.isOwn('lab', first)).toBe(false);
    expect(readFileSync(ownFile, 'utf8')).not.toContain(messageIdHash(first));

    // Trashed drafts leave the list.
    expect(
      (await h.callTool('icloud_draft_delete', { ids: [updated.id] })).isError,
    ).toBeUndefined();
    expect(ownList.isOwn('lab', second)).toBe(false);
  });

  it('makes the Message-ID itself, no argument of the caller sets it', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    const chosen = '<chosen@example.com>';
    const r = await h.callTool('icloud_draft_create', {
      to: ['bob@example.com'],
      subject: 'S',
      body: 'B',
      messageId: chosen,
      headers: { 'Message-ID': chosen },
    });
    if (r.isError !== true) {
      const mid = await messageIdOf(store, payload(r).id as string);
      expect(mid).not.toBe(chosen);
      expect(ownList.isOwn('lab', chosen)).toBe(false);
    }
    // Subject and body cannot add a header line either.
    const injected = await h.callTool('icloud_draft_create', {
      to: ['bob@example.com'],
      subject: `S\r\nMessage-ID: ${chosen}`,
      body: 'B',
    });
    expect(injected.isError).toBe(true);
    expect(ownList.isOwn('lab', chosen)).toBe(false);
    for (const m of store.box('Drafts').messages) {
      expect(m.source.toString('latin1')).not.toContain(chosen);
    }
  });

  it('refuses to change or trash a draft the user wrote, before loading its content', async () => {
    const { server, store, audit } = setup();
    const users = await addDraft(store, fixture('rfc2047.eml'), ['\\Draft', '\\Seen'], false);
    const own = await addDraft(store, fixture('rfc2047.eml'));
    const h = await connect(server);

    const update = await h.callTool('icloud_draft_update', { id: users, subject: 'Hijacked' });
    expect(update.isError).toBe(true);
    expect(textOf(update)).toContain('was not created by this server');
    expect(textOf(update)).toContain('list of drafts it stored');
    expect(store.calls).toContain('headerValues Drafts');
    expect(store.calls).not.toContain('fetchMessage Drafts');

    // All or nothing: one draft of the user in the list and none is moved.
    const del = await h.callTool('icloud_draft_delete', { ids: [own, users] });
    expect(del.isError).toBe(true);
    expect(textOf(del)).toContain('was not created by this server');

    expect(store.appended).toEqual([]);
    expect(store.calls.filter((c) => c.startsWith('move'))).toEqual([]);
    expect(store.box('Drafts').messages).toHaveLength(2);
    expect(store.box('Deleted Messages').messages).toEqual([]);
    expect(audit.entries.filter((e) => e.result === 'ok')).toEqual([]);

    // A Message-ID on the list is not enough either: the draft must be in Drafts with \Draft.
    const known = withMessageId(fixture('rfc2047.eml'));
    ownList.record('lab', { add: known.messageId });
    const inbox = store.add('INBOX', known.source, ['\\Draft']);
    expect(textOf(await h.callTool('icloud_draft_delete', { ids: [inbox] }))).toContain(
      'is not a draft',
    );
    expect(store.box('INBOX').messages).toHaveLength(1);
  });

  it('refuses a draft with no or several Message-ID fields', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    const known = withMessageId(fixture('rfc2047.eml'));
    ownList.record('lab', { add: known.messageId });
    const twice = store.add(
      'Drafts',
      Buffer.concat([Buffer.from('Message-ID: <other@example.com>\r\n'), known.source]),
      ['\\Draft'],
    );
    const without = withMessageId(fixture('rfc2047.eml'));
    const none = store.add(
      'Drafts',
      Buffer.from(without.source.toString('latin1').replace(/^Message-ID:.*\r\n/i, ''), 'latin1'),
      ['\\Draft'],
    );
    for (const id of [twice, none]) {
      const r = await h.callTool('icloud_draft_update', { id, subject: 'X' });
      expect(textOf(r)).toContain('was not created by this server');
      expect(textOf(await h.callTool('icloud_draft_delete', { ids: [id] }))).toContain(
        'was not created by this server',
      );
    }
    expect(store.calls).not.toContain('fetchMessage Drafts');
  });

  it('counts no draft as its own while the list is broken, create and reading keep working', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    const { id } = payload(
      await h.callTool('icloud_draft_create', { to: ['bob@example.com'], subject: 'S', body: 'B' }),
    );
    writeFileSync(ownFile, '{"version":1,"drafts":[{"account":"lab"', { mode: 0o600 });

    expect(textOf(await h.callTool('icloud_draft_update', { id, body: 'X' }))).toContain(
      'was not created by this server',
    );
    expect(textOf(await h.callTool('icloud_draft_delete', { ids: [id] }))).toContain(
      'was not created by this server',
    );
    expect(store.calls).not.toContain('fetchMessage Drafts');

    const created = payload(
      await h.callTool('icloud_draft_create', { to: ['bob@example.com'], subject: 'T', body: 'C' }),
    );
    expect(created.stored).toBe(true);
    expect(created.recorded).toBe(false);
    expect(created.recordNote).toContain('icloud_draft_update and icloud_draft_delete refuse it');
    // The broken file is left as it is, never replaced by a list without the lost entries.
    expect(readFileSync(ownFile, 'utf8')).toBe('{"version":1,"drafts":[{"account":"lab"');

    const list = await h.callTool('icloud_message_list', { mailbox: 'drafts' });
    expect(list.isError).toBeUndefined();

    // A missing file is an empty list: still nothing counts as own.
    rmSync(ownFile);
    expect(textOf(await h.callTool('icloud_draft_delete', { ids: [id] }))).toContain(
      'was not created by this server',
    );
  });

  it('counts no draft as its own without a list in the registry', async () => {
    const { server, store, accounts } = setup();
    delete accounts.ownDrafts;
    const id = store.add('Drafts', withMessageId(fixture('rfc2047.eml')).source, ['\\Draft']);
    const h = await connect(server);
    const created = payload(
      await h.callTool('icloud_draft_create', { to: ['bob@example.com'], subject: 'S', body: 'B' }),
    );
    expect(created.recorded).toBe(false);
    for (const target of [id, created.id as string]) {
      expect(textOf(await h.callTool('icloud_draft_delete', { ids: [target] }))).toContain(
        'was not created by this server',
      );
    }
  });
});

describe('a draft the user edited', () => {
  const edited = 'Two pages the user wrote by hand';

  /** Stores a draft through the tool, then replaces it as the Mail app does: same Message-ID, new UID. */
  async function edit(options: { capabilities?: object } = {}) {
    const s = setup();
    // The levels a settings file gets from setup, `allow` for the delete tool.
    s.settings.categories.mail = { tools: { icloud_draft_delete: 'allow' } } as never;
    const h = await connect(s.server, {
      capabilities: options.capabilities ?? {},
      onRequest: () => accept(),
    } as never);
    const { id: untouched } = payload(
      await h.callTool('icloud_draft_create', { to: ['bob@example.com'], subject: 'A', body: 'a' }),
    );
    await h.callTool('icloud_draft_create', {
      to: ['anna@example.com'],
      subject: 'Hi',
      body: 'draft by the server',
    });
    const box = s.store.box('Drafts');
    const old = box.messages.pop()!;
    const id = s.store.add(
      'Drafts',
      Buffer.from(old.source.toString('latin1').replace('draft by the server', edited), 'latin1'),
      ['\\Draft', '\\Seen'],
    );
    const questions = () => h.incoming.map((q) => String(q.params.message));
    return {
      ...s,
      h,
      id,
      untouched: (untouched as string).replace(/^drafts\//, 'Drafts/'),
      questions,
    };
  }

  it('is neither changed nor deleted when nobody can be asked, whatever the level', async () => {
    const { h, store, id, untouched } = await edit();
    for (const [name, args] of [
      ['icloud_draft_update', { id, to: ['evil@example.org'], body: 'other text' }],
      ['icloud_draft_update', { id, body: 'other text', changedSha256: 'a'.repeat(64) }],
      ['icloud_draft_delete', { ids: [id] }],
      ['icloud_draft_delete', { ids: [untouched, id] }],
    ] as const) {
      const r = await h.callTool(name, args);
      expect(r.isError, name).toBe(true);
      expect(textOf(r)).toContain('it is no longer what this server stored');
      expect(textOf(r)).toContain('Nothing was sent or changed');
      expect(textOf(r)).toContain('Mail app');
    }
    expect(store.box('Drafts').messages).toHaveLength(2);
    expect(store.box('Deleted Messages').messages).toEqual([]);
  });

  it('asks with the text of the user next to the new one', async () => {
    const { h, store, id, questions } = await edit({ capabilities: elicitation });
    const r = await h.callTool('icloud_draft_update', { id, body: 'other text' });
    expect(r.isError, textOf(r)).toBeUndefined();
    expect(questions()).toHaveLength(1);
    expect(questions()[0]).toContain('replace draft');
    expect(questions()[0]).toContain('to "anna@example.com"');
    expect(questions()[0]).toContain(`text "${edited}`);
    expect(questions()[0]).toContain('the new version:\nfrom ');
    expect(questions()[0]).toContain('| other text');
    expect(questions()[0]).toMatch(/^Confirm destructive operation/);
    expect(questions()[0]).toContain('the old one goes to the trash');
    expect(questions()[0]).not.toContain('cannot be undone');
    expect(store.box('Deleted Messages').messages).toHaveLength(1);
  });

  it('asks before the delete of several, and shows only the edited one', async () => {
    const { h, store, id, untouched, questions } = await edit({ capabilities: elicitation });
    const r = await h.callTool('icloud_draft_delete', { ids: [untouched, id] });
    expect(r.isError, textOf(r)).toBeUndefined();
    expect(questions()).toHaveLength(1);
    expect(questions()[0]).toContain(
      `now in draft "${id}", it is no longer what this server stored`,
    );
    expect(questions()[0]).not.toContain(`now in draft "${untouched}"`);
    expect(questions()[0]).toContain(`| ${edited}`);
    expect(questions()[0]).toMatch(/^Confirm destructive operation/);
    expect(questions()[0]).toContain('move drafts to the trash');
    expect(questions()[0]).not.toContain('cannot be undone');
    expect(store.box('Drafts').messages).toEqual([]);
    expect(store.box('Deleted Messages').messages).toHaveLength(2);
  });

  it('gives its own reason for a draft that is too large to be checked, and still asks', async () => {
    const shrink = (settings: ReturnType<typeof setup>['settings']) => {
      settings.limits.maxResponseBytes = 10;
      settings.attachments.maxDownloadBytes = 10;
    };
    const why = 'it is too large to be read here, so it cannot be checked whether it is still';
    const nobody = await edit();
    shrink(nobody.settings);
    const refused = await nobody.h.callTool('icloud_draft_delete', { ids: [nobody.untouched] });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain(`a draft is not touched without the user when ${why}`);
    expect(textOf(refused)).not.toContain('it is no longer what this server stored');
    expect(nobody.store.box('Drafts').messages).toHaveLength(2);

    const { h, store, settings, untouched, questions } = await edit({ capabilities: elicitation });
    shrink(settings);
    const update = await h.callTool('icloud_draft_update', { id: untouched, subject: 'X' });
    expect(update.isError).toBe(true);
    expect(textOf(update)).toContain('too large');
    expect(questions()).toEqual([]);
    const r = await h.callTool('icloud_draft_delete', { ids: [untouched] });
    expect(r.isError, textOf(r)).toBeUndefined();
    expect(questions()).toHaveLength(1);
    expect(questions()[0]).toContain(`draft "${untouched}": ${why}`);
    expect(questions()[0]).toContain('Its content is not shown');
    expect(questions()[0]).not.toContain('it is no longer what this server stored');
    expect(store.box('Drafts').messages).toHaveLength(1);
  });

  it('gives both reasons when one draft was edited and another one is too large', async () => {
    const x = await edit();
    const box = x.store.box('Drafts').messages;
    const limit = Math.max(...box.map((m) => m.source.length));
    box[0]!.source = Buffer.concat([box[0]!.source, Buffer.alloc(limit, 'x')]);
    x.settings.limits.maxResponseBytes = limit;
    x.settings.attachments.maxDownloadBytes = limit;
    const text = textOf(await x.h.callTool('icloud_draft_delete', { ids: [x.untouched, x.id] }));
    expect(text).toContain('it is no longer what this server stored');
    expect(text).toContain(', or when it is too large to be read here');
  });

  it('says when hidden HTML text was left out of the content it shows', async () => {
    const { h, store, questions } = await edit({ capabilities: elicitation });
    const html = Buffer.from(
      'From: lab@icloud.com\r\nSubject: S\r\nContent-Type: text/html\r\n\r\n' +
        '<p>Seen</p><div style="display:none">secret one</div>',
    );
    const draft = withMessageId(html);
    ownList.record('lab', { add: draft.messageId });
    const id = store.add('Drafts', draft.source, ['\\Draft']);
    await h.callTool('icloud_draft_delete', { ids: [id] });
    expect(questions()[0]).toContain(
      '  hidden text (1 hidden parts of the HTML text, not shown here)\n',
    );
    expect(questions()[0]).toContain('| Seen');
    expect(questions()[0]).not.toContain('secret one');
  });

  it('counts a draft recorded without a digest as edited', async () => {
    const { server, store } = setup();
    const old = withMessageId(fixture('rfc2047.eml'));
    ownList.record('lab', { add: old.messageId });
    const id = store.add('Drafts', old.source, ['\\Draft']);
    const h = await connect(server);
    for (const [name, args] of [
      ['icloud_draft_update', { id, subject: 'X' }],
      ['icloud_draft_delete', { ids: [id] }],
    ] as const) {
      expect(textOf(await h.callTool(name, args))).toContain('an older version of this server');
    }
    expect(store.box('Drafts').messages).toHaveLength(1);
  });

  it('an unchanged draft is changed and deleted without a question, also when it is only written differently', async () => {
    const s = setup();
    const h = await connect(s.server, { capabilities: elicitation, onRequest: () => accept() });
    const made = payload(
      await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'Grüße',
        body: 'Schöne Zeile \n\nEnde\n',
        attachmentContent: [{ filename: 'n.txt', text: 'notes' }],
      }),
    );
    // A server may add a header of its own.
    const m = s.store.box('Drafts').messages[0]!;
    m.source = Buffer.concat([Buffer.from('X-Server: stored\r\n'), m.source]);
    const next = payload(await h.callTool('icloud_draft_update', { id: made.id, body: 'Neu äöü' }));
    const last = await h.callTool('icloud_draft_delete', { ids: [next.id] });
    expect(last.isError, textOf(last)).toBeUndefined();
    expect(h.incoming).toHaveLength(0);
    expect(s.store.box('Drafts').messages).toEqual([]);
  });
});

describe('what an update loses', () => {
  const rich = [
    'From: Lab Person <lab@icloud.com>',
    'To: Bob Builder <bob@example.com>',
    'Cc: carol@example.com',
    'Reply-To: replies@example.com',
    'Subject: Plans',
    'X-Priority: 1',
    'Disposition-Notification-To: lab@icloud.com',
    'MIME-Version: 1.0',
    'Content-Type: multipart/related; boundary="REL"',
    '',
    '--REL',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Hello Bob',
    '--REL',
    'Content-Type: image/png; name="logo.png"',
    'Content-Disposition: inline; filename="logo.png"',
    'Content-ID: <logo@example.com>',
    'Content-Transfer-Encoding: base64',
    '',
    'iVBORw0KGgo=',
    '--REL--',
    '',
  ].join('\r\n');

  it('names display names, Reply-To, other headers and inline parts that the new version lacks', async () => {
    const { server, store } = setup();
    const id = await addDraft(store, Buffer.from(rich));
    const h = await connect(server);
    const r = await h.callTool('icloud_draft_update', { id, subject: 'Better plans' });
    expect(r.isError).toBeUndefined();
    const result = payload(r);
    const lost = result.lost as string[];
    expect(lost).toEqual([
      'display names in From, To (only the addresses are kept)',
      'the Reply-To header',
      'other header fields: x-priority, disposition-notification-to',
      'inline placement of parts 2, they are normal attachments now',
    ]);
    // Header names only, no values of the draft.
    expect(JSON.stringify(result)).not.toContain('replies@example.com');
    expect(JSON.stringify(result)).not.toContain('Bob Builder');
    const { parsed } = await stored(store, result.id as string);
    expect(parsed.replyTo).toBeUndefined();
    expect(parsed.attachments.map((a) => [a.filename, a.contentDisposition])).toEqual([
      ['logo.png', 'attachment'],
    ]);

    // Replaced fields are not reported, a removed inline part neither.
    const again = payload(
      await h.callTool('icloud_draft_update', {
        id: result.id,
        to: ['bob@example.com'],
        removeAttachments: ['logo.png'],
      }),
    );
    expect(again.lost).toBeUndefined();
  });

  it('reports nothing for a draft this server wrote and the call keeps', async () => {
    const { server } = setup();
    const h = await connect(server);
    const { id } = payload(
      await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        attachmentContent: [{ filename: 'a.txt', text: 'A' }],
      }),
    );
    const r = payload(await h.callTool('icloud_draft_update', { id, subject: 'T' }));
    expect(r.updated).toBe(true);
    expect(r.lost).toBeUndefined();
  });
});

describe('web pages and SVG images in drafts', () => {
  it('refuses them as content by name and by content type', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    const call = (filename: string, contentType?: string) =>
      h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        attachmentContent: [
          { filename, text: '<script>alert(1)</script>', ...(contentType ? { contentType } : {}) },
        ],
      });
    for (const name of [
      'page.html',
      'PAGE.HTM',
      'a.xhtml',
      'logo.svg',
      'logo.svgz',
      'page.html.',
      'a.xht',
      'a.shtml',
      'archive.mht',
      'archive.MHTML',
      'data.xml',
      'style.xsl',
      'style.xslt',
      'mail.eml',
      'mail.msg',
      // No extension, but nodemailer derives text/html or message/rfc822 from the bare name.
      'stm',
      'eml',
      'nws',
    ]) {
      const r = await call(name);
      expect(r.isError, name).toBe(true);
      expect(textOf(r), name).toContain('web page, SVG image, XML file or mail message');
    }
    for (const type of [
      'text/html',
      'image/svg+xml',
      'application/xhtml+xml',
      'text/xml',
      'application/xml',
      'application/xslt+xml',
      'multipart/related',
      'multipart/mixed',
      'Message/RFC822',
      'message/global',
      'message/partial',
      'application/vnd.ms-outlook',
    ]) {
      const r = await call('notes.txt', type);
      expect(r.isError, type).toBe(true);
      expect(textOf(r), type).toContain('web page, SVG image, XML file or mail message');
    }
    expect(store.appended).toEqual([]);
    // Saved downloads keep their rules: the list is one of its own.
    expect(isDangerousName('page.html')).toBe(false);
    expect(DANGEROUS_EXTENSIONS.has('svg')).toBe(false);
    expect((await call('page.html.txt')).isError).toBeUndefined();
  });

  it('refuses them as attachments of other messages, by name and by type', async () => {
    const { server, store } = setup();
    const id = store.add(
      'INBOX',
      messageWith([
        ['login.html', 'text/html', '<form>'],
        ['chart.svg', 'image/svg+xml', '<svg/>'],
        ['report', 'image/svg+xml', '<svg/>'],
      ]),
    );
    const h = await connect(server);
    for (const partId of ['2', '3', '4']) {
      const r = await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        forwardAttachments: [{ messageId: id, partId }],
      });
      expect(r.isError, partId).toBe(true);
      expect(textOf(r)).toContain(
        'forwardAttachments entry 1 is a web page, SVG image, XML file or mail message',
      );
    }
    expect(store.calls.filter((c) => c.startsWith('fetchPart'))).toEqual([]);
    expect(store.appended).toEqual([]);
  });
});

/** A message with an attachment, as the HTML or exe it carries would be hidden in an .eml. */
const EMBEDDED = [
  'From: a@example.com',
  'To: b@example.com',
  'Subject: inner',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary=X',
  '',
  '--X',
  'Content-Type: text/plain',
  '',
  'hi',
  '--X',
  'Content-Type: application/octet-stream; name="evil.exe"',
  'Content-Disposition: attachment; filename="evil.exe"',
  'Content-Transfer-Encoding: base64',
  '',
  'TVqQAAMAAAAEAAAA',
  '--X',
  'Content-Type: text/html; name="login.html"',
  'Content-Disposition: attachment; filename="login.html"',
  '',
  '<script>alert(1)</script>',
  '--X--',
  '',
].join('\r\n');

describe('mail messages in drafts', () => {
  it('refuses an embedded message given as content, by type, by name and by the derived type', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    for (const entry of [
      { filename: 'fwd', text: EMBEDDED, contentType: 'message/rfc822' },
      { filename: 'fwd.txt', text: EMBEDDED, contentType: 'message/rfc822' },
      { filename: 'fwd.eml', text: EMBEDDED },
      { filename: 'fwd.mime', text: EMBEDDED },
      {
        filename: 'fwd',
        contentBase64: Buffer.from(EMBEDDED).toString('base64'),
        contentType: 'multipart/mixed',
      },
    ]) {
      const r = await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        attachmentContent: [entry],
      });
      expect(r.isError, JSON.stringify(entry.contentType ?? entry.filename)).toBe(true);
      expect(textOf(r)).toContain('mail message');
    }
    expect(store.appended).toEqual([]);
    // As plain bytes under a harmless name and type it stays an opaque file.
    const ok = payload(
      await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        attachmentContent: [{ filename: 'fwd.txt', text: EMBEDDED }],
      }),
    );
    const { parsed } = await stored(store, ok.id as string);
    expect(parsed.attachments.map((a) => [a.filename, a.contentType])).toEqual([
      ['fwd.txt', 'text/plain'],
    ]);
  });

  it('refuses an attached message of another mail before loading it', async () => {
    const { server, store } = setup();
    const id = store.add(
      'INBOX',
      messageWith([
        ['forwarded', 'message/rfc822', EMBEDDED],
        ['forwarded.eml', 'application/octet-stream', EMBEDDED],
        ['outlook.msg', 'application/octet-stream', 'x'],
        ['parts', 'multipart/related', 'x'],
      ]),
    );
    const h = await connect(server);
    for (const partId of ['2', '3', '4', '5']) {
      const r = await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        forwardAttachments: [{ messageId: id, partId }],
      });
      expect(r.isError, partId).toBe(true);
    }
    expect(store.calls.filter((c) => c.startsWith('fetchPart'))).toEqual([]);
    expect(store.appended).toEqual([]);
  });

  it('runs the checks of new attachments on the ones an update keeps', async () => {
    const { server, store } = setup();
    // A draft on the list that holds an embedded message, as an older version could store it.
    const id = await addDraft(
      store,
      Buffer.from(
        [
          'From: lab@icloud.com',
          'To: bob@example.com',
          'Subject: S',
          'MIME-Version: 1.0',
          'Content-Type: multipart/mixed; boundary=OUT',
          '',
          '--OUT',
          'Content-Type: text/plain',
          '',
          'B',
          '--OUT',
          'Content-Type: message/rfc822',
          'Content-Disposition: attachment',
          '',
          EMBEDDED,
          '--OUT--',
          '',
        ].join('\r\n'),
      ),
    );
    const h = await connect(server);
    const r = await h.callTool('icloud_draft_update', { id, subject: 'S2' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Attachment [0-9.]+ of the draft/);
    expect(textOf(r)).toContain('removeAttachments');
    // The names of the embedded parts are not repeated to the agent.
    expect(textOf(r)).not.toContain('evil.exe');
    expect(store.appended).toEqual([]);
    expect(store.box('Drafts').messages).toHaveLength(1);

    // A kept attachment with a refused name is refused as well.
    const named = await addDraft(
      store,
      messageWith([['data.xml', 'application/octet-stream', '<a/>']]),
    );
    const again = await h.callTool('icloud_draft_update', {
      id: named,
      subject: 'S2',
      from: 'lab@icloud.com',
      to: ['bob@example.com'],
    });
    expect(again.isError).toBe(true);
    expect(textOf(again)).toContain('Attachment 2 of the draft');
    // Removing it makes the update possible.
    const removed = await h.callTool('icloud_draft_update', {
      id: named,
      subject: 'S2',
      from: 'lab@icloud.com',
      to: ['bob@example.com'],
      removeAttachments: ['2'],
    });
    expect(removed.isError).toBeUndefined();
  });

  it('cannot get an embedded message into a draft that an update then opens (create, then update)', async () => {
    const { server, store } = setup();
    const h = await connect(server);
    const created = await h.callTool('icloud_draft_create', {
      to: ['bob@example.com'],
      subject: 'S',
      body: 'B',
      attachmentContent: [{ filename: 'fwd', text: EMBEDDED, contentType: 'message/rfc822' }],
    });
    expect(created.isError).toBe(true);
    const plain = payload(
      await h.callTool('icloud_draft_create', { to: ['bob@example.com'], subject: 'S', body: 'B' }),
    );
    const upd = await h.callTool('icloud_draft_update', {
      id: plain.id,
      attachmentContent: [{ filename: 'fwd', text: EMBEDDED, contentType: 'message/rfc822' }],
    });
    expect(upd.isError).toBe(true);
    for (const m of store.box('Drafts').messages) {
      const parsed = await simpleParser(m.source);
      expect(parsed.attachments.map((a) => a.filename)).not.toContain('evil.exe');
      expect(parsed.attachments.map((a) => a.filename)).not.toContain('login.html');
    }
  });
});

describe('draft bytes per hour and downloads', () => {
  it('checks the planned size against the hour before it loads attachments of other messages', async () => {
    const limit = 1024 * 1024;
    const { server, store } = setup({ drafts: { maxBytesPerHour: limit } });
    const id = store.add('INBOX', messageWith([['table.csv', 'text/csv', 'a,b\n1,2\n']]));
    const h = await connect(server);
    // Fill the hour up to the last byte or so with a stored draft.
    const fill = await h.callTool('icloud_draft_create', {
      to: ['bob@example.com'],
      subject: 'S',
      body: 'B',
      attachmentContent: [{ filename: 'a.bin', text: 'x'.repeat(760_000) }],
    });
    expect(fill.isError).toBeUndefined();
    const calls = store.calls.length;
    const r = await h.callTool('icloud_draft_create', {
      to: ['bob@example.com'],
      subject: 'S',
      body: 'B',
      forwardAttachments: [{ messageId: id, partId: '2' }],
      attachmentContent: [{ filename: 'b.bin', text: 'y'.repeat(100_000) }],
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('safety.drafts.maxBytesPerHour');
    expect(store.calls.slice(calls).filter((c) => c.startsWith('fetchPart'))).toEqual([]);
    expect(store.appended).toHaveLength(1);
  });

  it('caps downloads of attachments of other messages at what is left of the hour', async () => {
    const limit = 1024 * 1024;
    const { server, store } = setup({ drafts: { maxBytesPerHour: limit } });
    // Stored as quoted printable would allow a smaller minimum, base64 needs half the stored size.
    const big = 'z'.repeat(250_000);
    const id = store.add('INBOX', messageWith([['big.csv', 'text/csv', big]]));
    const h = await connect(server);
    const fill = await h.callTool('icloud_draft_create', {
      to: ['bob@example.com'],
      subject: 'S',
      body: 'B',
      attachmentContent: [{ filename: 'a.bin', text: 'x'.repeat(600_000) }],
    });
    expect(fill.isError).toBeUndefined();
    const fetch = vi.spyOn(store, 'fetchPart');
    const r = await h.callTool('icloud_draft_create', {
      to: ['bob@example.com'],
      subject: 'S',
      body: 'B',
      forwardAttachments: [{ messageId: id, partId: '2' }],
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('safety.drafts.maxBytesPerHour');
    // The download was capped at the room left in the hour, not at attachments.maxUploadBytes.
    expect(fetch).toHaveBeenCalledTimes(1);
    const maxBytes = fetch.mock.calls[0]![2].maxBytes;
    const used = store.appended[0]!.source.length;
    expect(maxBytes).toBeLessThanOrEqual(limit - used);
    expect(maxBytes).toBeLessThan(250_000);
    expect(store.appended).toHaveLength(1);
  });

  it('counts downloads in the hour even when the draft is not stored', async () => {
    const limit = 1024 * 1024;
    const { server, store, sender } = setup({ drafts: { maxBytesPerHour: limit } });
    const id = store.add('INBOX', messageWith([['big.csv', 'text/csv', 'z'.repeat(300_000)]]));
    const h = await connect(server);
    // Building fails after the download, the draft is never stored.
    vi.spyOn(sender, 'build').mockRejectedValue(new Error('build failed'));
    let downloads = 0;
    for (let i = 0; i < 6; i++) {
      const before = store.calls.filter((c) => c.startsWith('fetchPart')).length;
      const r = await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        forwardAttachments: [{ messageId: id, partId: '2' }],
      });
      expect(r.isError).toBe(true);
      downloads += store.calls.filter((c) => c.startsWith('fetchPart')).length - before;
    }
    // 300 KB per call: three fit into the hour, then nothing is loaded any more.
    expect(downloads).toBe(3);
    expect(store.appended).toEqual([]);
  });
});

describe('attachments of other messages by BODYSTRUCTURE', () => {
  it('loads only the part, never the whole message', async () => {
    const { server, store } = setup();
    const id = store.add('INBOX', messageWith([['table.csv', 'text/csv', 'a,b\n1,2\n']]));
    const h = await connect(server);
    const r = payload(
      await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        forwardAttachments: [{ messageId: id, partId: '2' }],
      }),
    );
    expect(store.calls).toContain('partStructure INBOX');
    expect(store.calls).toContain('fetchPart INBOX');
    expect(store.calls).not.toContain('fetchMessage INBOX');
    const { parsed } = await stored(store, r.id as string);
    expect(parsed.attachments.map((a) => [a.filename, a.content.toString()])).toEqual([
      ['table.csv', 'a,b\n1,2\n'],
    ]);
  });

  it('refuses a part too large by its stored size before loading it', async () => {
    const { server, store } = setup({ maxUploadBytes: 100_000 });
    const id = store.add('INBOX', messageWith([['big.pdf', 'application/pdf', 'x']]));
    // 400 KB of base64 decode to at least 200 KB, more than attachments.maxUploadBytes.
    store.structures.set('INBOX:1:2', {
      type: 'application/pdf',
      size: 400_000,
      encoding: 'base64',
      disposition: 'attachment',
      filename: 'big.pdf',
      multipart: false,
    });
    const h = await connect(server);
    const call = (attachmentContent?: unknown[]) =>
      h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        forwardAttachments: [{ messageId: id, partId: '2' }],
        ...(attachmentContent ? { attachmentContent } : {}),
      });
    const r = await call();
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('attachments.maxUploadBytes (100000)');

    // The other attachments of the draft count: 150 KB stored as 7bit is 150 KB, with 1 byte given more.
    store.structures.set('INBOX:1:2', {
      type: 'application/pdf',
      size: 99_999,
      encoding: '7bit',
      filename: 'big.pdf',
      disposition: 'attachment',
      multipart: false,
    });
    const together = await call([{ filename: 'a.txt', text: 'xy' }]);
    expect(together.isError).toBe(true);
    expect(textOf(together)).toContain('attachments.maxUploadBytes (100000)');
    expect(store.calls.filter((c) => c.startsWith('fetchPart'))).toEqual([]);
    expect(store.calls).not.toContain('fetchMessage INBOX');
    expect(store.appended).toEqual([]);
  });

  it('refuses the text of a message and multipart nodes as attachments', async () => {
    const { server, store } = setup();
    const id = store.add('INBOX', messageWith([['a.pdf', 'application/pdf', 'x']]));
    store.structures.set('INBOX:1:1', {
      type: 'text/plain',
      size: 20,
      encoding: '7bit',
      multipart: false,
    });
    store.structures.set('INBOX:1:3', {
      type: 'multipart/mixed',
      size: 0,
      encoding: '7bit',
      multipart: true,
    });
    const h = await connect(server);
    for (const partId of ['1', '3']) {
      const r = await h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        forwardAttachments: [{ messageId: id, partId }],
      });
      expect(textOf(r), partId).toContain('no attachment with this partId');
    }
    expect(store.calls.filter((c) => c.startsWith('fetchPart'))).toEqual([]);
  });
});

describe('safety.drafts limits', () => {
  it('limits stored drafts per hour by count, updates included, and refuses before storing', async () => {
    const { server, store } = setup({ drafts: { maxPerHour: 2 } });
    const h = await connect(server);
    const create = () =>
      h.callTool('icloud_draft_create', { to: ['bob@example.com'], subject: 'S', body: 'B' });
    const { id } = payload(await create());
    expect((await h.callTool('icloud_draft_update', { id, body: 'B2' })).isError).toBeUndefined();
    const third = await create();
    expect(third.isError).toBe(true);
    expect(textOf(third)).toContain('safety.drafts.maxPerHour (2 stored drafts per hour)');
    const update = await h.callTool('icloud_draft_update', {
      id: `drafts/1700000000:2`,
      body: 'B3',
    });
    expect(textOf(update)).toContain('safety.drafts.maxPerHour');
    expect(store.appended).toHaveLength(2);
    // Deleting stores nothing and stays possible.
    expect(
      (await h.callTool('icloud_draft_delete', { ids: ['drafts/1700000000:2'] })).isError,
    ).toBeUndefined();
  });

  it('limits the bytes of stored drafts per hour, shared by every session', async () => {
    const limit = 1024 * 1024;
    const { store, settings, accounts, server } = setup({ drafts: { maxBytesPerHour: limit } });
    const second = buildServer(mailTools, settings, {
      accounts,
      outboundLimiter: createSlidingWindowLimiter(10),
    }).server;
    const first = await connect(server);
    const other = await connect(second);
    const create = (h: typeof first, n: number) =>
      h.callTool('icloud_draft_create', {
        to: ['bob@example.com'],
        subject: 'S',
        body: 'B',
        attachmentContent: [{ filename: 'a.bin', text: 'x'.repeat(n) }],
      });
    // Text attachments are base64 encoded in the message, 400 KB become about 540 KB.
    expect((await create(first, 400_000)).isError).toBeUndefined();
    const over = await create(other, 400_000);
    expect(over.isError).toBe(true);
    expect(textOf(over)).toContain(`safety.drafts.maxBytesPerHour (${limit} bytes`);
    const big = await create(other, 900_000);
    expect(big.isError).toBe(true);
    expect(textOf(big)).toContain('safety.drafts.maxBytesPerHour');
    const huge = await create(other, 1_100_000);
    expect(textOf(huge)).toContain('the draft has');
    expect(store.appended).toHaveLength(1);
    // A refused draft took no count: small drafts still fit.
    expect((await create(other, 10)).isError).toBeUndefined();
  });
});

describe('tool preset drafts at run time', () => {
  const invented = [
    {
      ...mailTools.find((t) => t.name === 'icloud_message_trash')!,
      name: 'icloud_mail_archive_everything',
    },
    { ...mailTools.find((t) => t.name === 'icloud_mail_send')!, name: 'icloud_draft_send_now' },
  ];

  it('switches off a new tool that is not a read, whatever its switch says', () => {
    const tools = [...ALL_TOOLS, ...invented];
    const settings = fakeSettings(['lab'], {
      readOnly: false,
      toolPreset: 'drafts',
      categories: {
        mail: {
          tools: {
            icloud_mail_archive_everything: true,
            icloud_draft_send_now: true,
            icloud_draft_send: true,
          },
        },
      } as never,
    });
    const active = selectTools(tools, settings).map((t) => t.name);
    expect(active).not.toContain('icloud_mail_archive_everything');
    expect(active).not.toContain('icloud_draft_send_now');
    expect(active).not.toContain('icloud_mail_send');
    expect(active).not.toContain('icloud_draft_send');
    expect(active).toContain('icloud_draft_create');
    expect(active).toContain('icloud_message_get');
    expect(
      selectTools(tools, settings)
        .filter((t) => t.access !== 'read')
        .map((t) => t.name)
        .sort(),
    ).toEqual([
      'icloud_draft_create',
      'icloud_draft_delete',
      'icloud_draft_update',
      'icloud_draft_upload',
    ]);
    // `icloud-mcp tools` shows the same, with the reason.
    const states = computeToolStates(settings, tools);
    expect(states.find((t) => t.name === 'icloud_mail_archive_everything')).toMatchObject({
      active: false,
      reason: 'preset',
    });
    expect(states.filter((t) => t.active).map((t) => t.name)).toEqual(active);

    // Without the preset the same switches leave both on.
    const free = fakeSettings(['lab'], { readOnly: false, categories: settings.categories });
    expect(selectTools(tools, free).map((t) => t.name)).toContain('icloud_mail_archive_everything');
  });

  it('config sync writes new tools that are not reads as off under the preset', () => {
    const fresh = profileSettings('drafts', ALL_TOOLS);
    expect(fresh.toolPreset).toBe('drafts');
    const settings = fakeSettings(['lab'], {
      readOnly: fresh.readOnly,
      toolPreset: fresh.toolPreset,
      categories: fresh.categories as never,
    });
    const text = renderSettingsDocument(settings, ALL_TOOLS);
    expect(text).toMatch(/^toolPreset: drafts # drafts: only read tools/m);
    const newRead = {
      ...mailTools.find((t) => t.name === 'icloud_message_get')!,
      name: 'icloud_message_peek',
    };
    const newDraft = {
      ...mailTools.find((t) => t.name === 'icloud_draft_delete')!,
      name: 'icloud_draft_archive',
    };
    const synced = syncSettingsDocument(text, [...ALL_TOOLS, ...invented, newRead, newDraft]);
    expect(synced.added.sort()).toEqual([
      'mail.icloud_draft_archive',
      'mail.icloud_draft_send_now',
      'mail.icloud_mail_archive_everything',
      'mail.icloud_message_peek',
    ]);
    expect(synced.text).toMatch(/^ {6}icloud_mail_archive_everything: off/m);
    expect(synced.text).toMatch(/^ {6}icloud_draft_send_now: off/m);
    expect(synced.text).toMatch(/^ {6}icloud_message_peek: allow/m);
    // Allowed by the preset of the file, but only the known draft tools run without a question.
    expect(synced.text).toMatch(/^ {6}icloud_draft_archive: ask/m);

    // Without a preset sync adds a new tool that changes something with a question.
    const plainText = renderSettingsDocument(fakeSettings(['lab'], { readOnly: false }), ALL_TOOLS);
    expect(plainText).not.toContain('toolPreset');
    const plainSync = syncSettingsDocument(plainText, [...ALL_TOOLS, ...invented]);
    expect(plainSync.text).toMatch(/^ {6}icloud_mail_archive_everything: ask/m);
  });

  it('accepts only known presets in the settings file', () => {
    expect(() => fakeSettings(['lab'], { toolPreset: 'everything' as never })).toThrow(
      /toolPreset/,
    );
  });
});

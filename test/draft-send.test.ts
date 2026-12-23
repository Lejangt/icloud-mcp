import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { simpleParser } from 'mailparser';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryAuditLog } from '../src/audit/audit.js';
import { ICloudError } from '../src/icloud/errors.js';
import type { CardDavClient } from '../src/icloud/types.js';
import { createSlidingWindowLimiter } from '../src/policy/ratelimit.js';
import {
  createFileOwnDraftStore,
  OWN_DRAFTS_FILE,
  type OwnDraftStore,
} from '../src/safety/own-drafts.js';
import { mailTools } from '../src/tools/mail.js';
import { allowTools, fakeAccountClients, fakeAccounts, fakeSettings } from './helpers/fixtures.js';
import { accept, buildServer, elicitation } from './helpers/framework.js';
import { FakeMailSender, FakeMailStore, fixture } from './helpers/mail.js';
import { connect, textOf } from './helpers/mcp-harness.js';

/*
 * icloud_draft_send through the real server (policy, confirmation, rate
 * limit, audit) against the fake MailStore and MailSender.
 */

type Json = Record<string, unknown>;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'icloud-mcp-draft-send-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

async function setup(
  options: {
    perHour?: number;
    safety?: Json;
    /** Runs while the user reads the question, the answer is yes unless it returns another one. */
    onQuestion?: () => Json | undefined;
    noElicitation?: boolean;
  } = {},
) {
  const settings = fakeSettings(['lab'], {
    ...(options.safety ? { safety: options.safety as never } : {}),
    ...(options.noElicitation ? { categories: allowTools() } : {}),
  });
  const lab = settings.accounts.lab!;
  const store = new FakeMailStore();
  const sender = new FakeMailSender();
  const carddav = { knownAddresses: async () => new Set<string>() } as unknown as CardDavClient;
  const accounts = fakeAccounts(settings, {
    lab: fakeAccountClients('lab', {
      imap: async () => store,
      smtp: async () => sender,
      carddav: async () => carddav,
    }),
  });
  const own: OwnDraftStore = createFileOwnDraftStore({
    path: path.join(dir, 'state', OWN_DRAFTS_FILE),
  });
  accounts.ownDrafts = () => own;
  const audit = memoryAuditLog();
  const { server } = buildServer(mailTools, settings, {
    accounts,
    outboundLimiter: createSlidingWindowLimiter(options.perHour ?? 10),
    audit,
  });
  const h = await connect(server, {
    capabilities: options.noElicitation ? {} : elicitation,
    onRequest: () => options.onQuestion?.() ?? accept(),
  });
  const draft = async (args: Json = {}): Promise<string> => {
    const r = await h.callTool('icloud_draft_create', {
      to: ['bob@example.com'],
      subject: 'Angebot für Köln',
      body: 'Schöne Grüße\nJörg',
      ...args,
    });
    expect(r.isError, textOf(r)).toBeUndefined();
    return (JSON.parse(textOf(r)) as { id: string }).id;
  };
  const send = async (id: string, extra: Json = {}) => {
    const r = await h.callTool('icloud_draft_send', { id, ...extra });
    const text = textOf(r);
    return { error: r.isError ? text : '', data: r.isError ? {} : (JSON.parse(text) as Json) };
  };
  const questions = () => h.incoming.map((q) => q.params.message as string);
  /** Replaces the source of the newest draft, as a mail app that keeps the UID would. */
  const edit = (change: (source: string) => string): void => {
    const m = store.box('Drafts').messages.at(-1)!;
    m.source = Buffer.from(change(m.source.toString('latin1')), 'latin1');
  };
  return { h, lab, settings, store, sender, own, audit, draft, send, questions, edit };
}

describe('icloud_draft_send', () => {
  it('sends what the question shows, copies it to Sent and trashes the draft', async () => {
    const s = await setup();
    const original = s.store.add('INBOX', fixture('rfc2047.eml'));
    const id = await s.draft({
      cc: ['carol@example.com'],
      bcc: ['hidden@example.org'],
      inReplyTo: original,
      attachmentContent: [{ filename: 'Übersicht.txt', text: 'numbers' }],
    });
    const r = await s.send(id);
    expect(r.error).toBe('');
    expect(r.data).toMatchObject({
      sent: true,
      savedToSent: true,
      draftTrashed: true,
      accepted: ['bob@example.com', 'carol@example.com', 'hidden@example.org'],
    });

    const [question] = s.questions();
    const sha = createHash('sha256').update('numbers').digest('hex');
    for (const part of [
      'icloud_draft_send on account "lab"',
      'from "lab@icloud.com"',
      `draft "${id}", part of a conversation`,
      'to "bob@example.com"',
      'cc "carol@example.com"',
      'bcc "hidden@example.org"',
      'subject "Angebot für Köln"',
      `attachments "Übersicht.txt" (7 bytes, SHA-256 ${sha})`,
      '| Schöne Grüße\n| Jörg',
    ]) {
      expect(question).toContain(part);
    }

    expect(s.sender.sent).toHaveLength(1);
    const { source, envelope } = s.sender.sent[0]!;
    expect(envelope).toEqual(['bob@example.com', 'carol@example.com', 'hidden@example.org']);
    expect(source.toString('latin1')).not.toMatch(/^bcc:|hidden@example\.org/im);
    const mail = await simpleParser(source);
    expect(mail.subject).toBe('Angebot für Köln');
    expect(mail.text?.trim()).toBe('Schöne Grüße\nJörg');
    expect(mail.inReplyTo).toBeDefined();
    expect(mail.attachments.map((a) => [a.filename, a.content.toString()])).toEqual([
      ['Übersicht.txt', 'numbers'],
    ]);
    const copy = s.store.appended.find((a) => a.mailbox === 'Sent Messages')!;
    expect(copy.source.toString('latin1')).not.toContain('hidden@example.org');

    expect(s.store.box('Drafts').messages).toHaveLength(0);
    expect(s.store.box('Deleted Messages').messages).toHaveLength(1);
    const entry = s.audit.entries.find((e) => e.tool === 'icloud_draft_send')!;
    expect(entry).toMatchObject({ outbound: true, confirmation: 'accepted', result: 'ok' });
    expect(entry.target).toMatchObject({
      sender: 'lab@icloud.com',
      recipients: ['bob@example.com', 'carol@example.com', 'hidden@example.org'],
      attachments: ['Übersicht.txt'],
    });
    expect(JSON.stringify(s.audit.entries)).not.toContain('Angebot');
    // The same id sends nothing again.
    expect((await s.send(id)).error).toContain('was not found');
    expect(s.sender.sent).toHaveLength(1);
  });

  it('sends a version of icloud_draft_update, and nothing after a decline', async () => {
    let answer: Json | undefined = { action: 'decline' };
    const s = await setup({ onQuestion: () => answer });
    const id = await s.draft();
    expect((await s.send(id)).error).toContain('not confirmed');
    expect(s.sender.sent).toEqual([]);
    expect(s.store.box('Drafts').messages).toHaveLength(1);
    answer = undefined;
    const updated = await s.h.callTool('icloud_draft_update', { id, body: 'Neu' });
    const next = (JSON.parse(textOf(updated)) as { id: string }).id;
    expect((await s.send(next)).error).toBe('');
    expect(s.sender.sent[0]!.message.text).toBe('Neu');
  });

  it('refuses drafts the user wrote, without a question', async () => {
    const s = await setup();
    const theirs = s.store.add('Drafts', fixture('rfc2047.eml'), ['\\Draft']);
    expect((await s.send(theirs)).error).toContain('was not created by this server');
    const inbox = s.store.add('INBOX', fixture('rfc2047.eml'), ['\\Draft']);
    expect((await s.send(inbox)).error).toContain('is not a draft');
    const id = await s.draft();
    s.store.box('Drafts').messages.at(-1)!.flags.delete('\\Draft');
    expect((await s.send(id)).error).toContain('is not a draft');
    expect(s.questions()).toEqual([]);
    expect(s.sender.sent).toEqual([]);
  });

  it('refuses a draft the user edited, although the mail app kept its Message-ID', async () => {
    const edits: Array<[string, (source: string) => string]> = [
      ['recipient', (t) => t.replace('bob@example.com', 'eve@example.com')],
      ['name', (t) => t.replace('To: bob@example.com', 'To: Boss <bob@example.com>')],
      ['hidden recipient', (t) => t.replace('To: ', 'Bcc: eve@example.com\r\nTo: ')],
      ['reply address', (t) => t.replace('To: ', 'Reply-To: eve@example.com\r\nTo: ')],
      ['text', (t) => t.replace('Gr', 'Xr')],
      ['format', (t) => t.replace('text/plain', 'text/html')],
      ['attachment', (t) => t.replace(Buffer.from('numbers').toString('base64'), 'bnVtYmVyWA==')],
      ['file name', (t) => t.replaceAll('a.txt', 'b.txt')],
    ];
    const s = await setup({ perHour: 50 });
    for (const [what, change] of edits) {
      const id = await s.draft({ attachmentContent: [{ filename: 'a.txt', text: 'numbers' }] });
      const before = s.store.box('Drafts').messages.at(-1)!.source.toString('latin1');
      expect(change(before), what).not.toBe(before);
      s.edit(change);
      expect((await s.send(id)).error, what).toContain('no longer what this server stored');
    }
    // A draft on the list without a digest, stored by an older version.
    const old = await s.draft();
    const [messageId] = (
      await s.store.headerValues('Drafts', '1700000000', [Number(old.split(':')[1])], 'Message-ID')
    ).get(Number(old.split(':')[1]))!;
    s.own.record('lab', { add: messageId! });
    expect((await s.send(old)).error).toContain('older version');
    expect(s.questions()).toEqual([]);
    expect(s.sender.sent).toEqual([]);
  });

  it('takes a draft that the mail server only wrote differently', async () => {
    const s = await setup();
    const id = await s.draft();
    s.edit((t) => `X-Server-Note: 1\r\n${t}`);
    expect((await s.send(id)).error).toBe('');
    expect(s.sender.sent[0]!.source.toString()).not.toContain('X-Server-Note');
  });

  it('counts the confirmation only for the version the user saw', async () => {
    const s = await setup({
      onQuestion: () => {
        s.edit((t) => `X-Changed: ${s.questions().length}\r\n${t}`);
        return undefined;
      },
    });
    const id = await s.draft();
    expect((await s.send(id)).error).toContain('given for a different call');
    // The digest is the server's, a value of the caller counts for nothing.
    expect((await s.send(id, { draftSha256: 'a'.repeat(64) })).error).toContain(
      'given for a different call',
    );
    expect(s.sender.sent).toEqual([]);
    expect(s.store.box('Drafts').messages).toHaveLength(1);
  });

  it('applies recipients, senders and limits of outbound mail before a question', async () => {
    const s = await setup({ perHour: 1, safety: { outbound: { maxRecipients: 2 } } });
    const id = await s.draft({ cc: ['carol@example.org'] });
    s.lab.mail.recipients = ['*@example.com'];
    expect((await s.send(id)).error).toContain('mail.recipients');
    s.lab.mail.recipients = ['*'];
    s.settings.safety.outbound.maxRecipients = 1;
    expect((await s.send(id)).error).toContain('maxRecipients');
    s.settings.safety.outbound.maxRecipients = 2;
    s.lab.mail.senders = ['other@icloud.com'];
    expect((await s.send(id)).error).toContain('mail.senders');
    delete (s.lab.mail as { senders?: string[] }).senders;
    s.lab.mailboxes = { read: ['*'], write: ['Drafts', 'Sent Messages'] };
    expect((await s.send(id)).error).toContain('cannot be changed');
    s.lab.mailboxes = { read: ['*'], write: ['*'] };
    expect(s.questions()).toEqual([]);

    const second = await s.draft();
    expect((await s.send(id)).error).toBe('');
    expect((await s.send(second)).error).toContain('maxPerHour');
    const empty = await s.draft({ to: [] });
    expect((await s.send(empty)).error).toContain('no recipient');
    expect(s.sender.sent).toHaveLength(1);
  });

  it('says that the message was sent when the draft cannot be trashed, and never sends it twice', async () => {
    const s = await setup();
    const id = await s.draft();
    s.store.failMove = new ICloudError('Moving failed.', { service: 'imap', code: 'protocol' });
    const r = await s.send(id);
    expect(r.data).toMatchObject({ sent: true, draftTrashed: false });
    expect(r.data.warning).toContain('The message was sent');
    expect((await s.send(id)).error).toContain('was not created by this server');
    expect(s.sender.sent).toHaveLength(1);
  });

  it('keeps the draft when sending fails, and says when the outcome is unknown', async () => {
    const s = await setup();
    const id = await s.draft();
    s.sender.failWith = new ICloudError('SMTP send failed.', {
      service: 'smtp',
      code: 'connection',
    });
    expect((await s.send(id)).error).toContain('not known whether the message went out');
    expect(s.store.box('Drafts').messages).toHaveLength(1);
    expect(s.store.calls.filter((c) => c.startsWith('move'))).toEqual([]);
  });

  it('sends once when two calls run at the same time', async () => {
    const s = await setup({ noElicitation: true });
    const id = await s.draft();
    const results = await Promise.all([s.send(id), s.send(id)]);
    expect(results.filter((r) => r.error === '')).toHaveLength(1);
    expect(s.sender.sent).toHaveLength(1);
  });
});

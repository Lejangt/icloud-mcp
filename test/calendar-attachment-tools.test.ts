import { describe, expect, it } from 'vitest';
import { attachmentDisposition } from '../src/icloud/caldav.js';
import type { UploadAccess } from '../src/server/uploads/store.js';
import { asciiFileName, calendarAttachmentTools } from '../src/tools/calendar-attachments.js';
import { davSuite, PNG, questions, storedText } from './helpers/dav-suite.js';
import { ics, isEnveloped, parseResult, textOf } from './helpers/dav-tools.js';
import { fakeContext } from './helpers/fixtures.js';
import { FakeMailStore } from './helpers/mail.js';

/* The attachments of events: managed ones (RFC 8607), inline ones and links. */

const suite = davSuite();
const GATEWAY = 'https://gateway.icloud.com/calendar/file';
const posts = () => suite.dav.calls('POST');
const note = { filename: 'notes.txt', text: 'hello' };
type Listed = Array<Record<string, unknown>>;

function eventWith(lines: string[], calendar = suite.s.work) {
  return suite.dav.put(
    calendar,
    'attached.ics',
    ics('5EED0000-0000-4000-8000-0000000000AA', [
      'DTSTART:20260310T090000Z',
      'DTEND:20260310T093000Z',
      'SUMMARY:Attached',
      ...lines,
    ]),
  );
}

function mailWith(name: string, type: string, content: Buffer) {
  const store = new FakeMailStore();
  const id = store.add(
    'INBOX',
    Buffer.from(
      [
        'From: a@example.com',
        'To: lab@icloud.com',
        'Subject: file',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary=b',
        '',
        '--b',
        'Content-Type: text/plain',
        '',
        'see file',
        '--b',
        `Content-Type: ${type}; name="${name}"`,
        `Content-Disposition: attachment; filename="${name}"`,
        'Content-Transfer-Encoding: base64',
        '',
        content.toString('base64'),
        '--b--',
        '',
      ].join('\r\n'),
    ),
  );
  return { id, registry: { services: { mailStore: () => store } } };
}

describe('the name of an attachment', () => {
  it('is always a quoted string with quotes and backslashes escaped', () => {
    expect(attachmentDisposition('test.txt')).toBe('attachment; filename="test.txt"');
    expect(attachmentDisposition('a"; x="b\\.txt')).toBe(
      'attachment; filename="a\\"; x=\\"b\\\\.txt"',
    );
    for (const bad of ['a\r\nX-Evil: 1', 'ä.txt', '', 'a\u0000']) {
      expect(() => attachmentDisposition(bad), JSON.stringify(bad)).toThrow(/ASCII/);
    }
  });

  it('is folded to ASCII and checked again after it', () => {
    expect(asciiFileName('Übersicht größer.pdf')).toBe('Uebersicht groesser.pdf');
    expect(asciiFileName('café 日.txt')).toBe('cafe _.txt');
    // Full width letters fold to "exe".
    expect(() => asciiFileName('setup.ｅｘｅ')).toThrow(/can run code/);
  });
});

describe('icloud_event_attachment_add', () => {
  it('posts the file with a quoted name and the ETag, and returns the managedId', async () => {
    const x = await suite.session({ unasked: true });
    const r = await x.data('icloud_event_attachment_add', {
      id: suite.s.plain,
      content: { filename: 'Prüfung.txt', text: 'hello' },
    });
    const [p] = posts();
    expect(p!.url).toMatch(/plain\.ics\?action=attachment-add$/);
    expect(p!.headers['content-disposition']).toBe('attachment; filename="Pruefung.txt"');
    expect(p!.headers['if-match']).toMatch(/^"e\d+"$/);
    expect(p!.body).toBe('hello');
    expect(r).toMatchObject({ added: true, filename: 'Pruefung.txt', size: 5 });
    expect(storedText(suite.dav, suite.s.plain)).toContain(`MANAGED-ID=${String(r.managedId)}`);
    expect(questions(x)).toHaveLength(0);
  });

  it('sends binary content unchanged', async () => {
    const x = await suite.session({ unasked: true });
    await x.data('icloud_event_attachment_add', {
      id: suite.s.plain,
      content: { filename: 'p.png', contentBase64: PNG.toString('base64') },
    });
    expect(posts()[0]!.raw.equals(PNG)).toBe(true);
    expect(posts()[0]!.headers['content-type']).toBe('image/png');
  });

  it('takes an attachment of a readable message and an upload, one source per call', async () => {
    const mail = mailWith('offer.pdf', 'application/pdf', Buffer.from('%PDF-1.4 x'));
    const x = await suite.session({ unasked: true, registry: mail.registry });
    const fromMessage = { messageId: mail.id, partId: '2' };
    const r = await x.data('icloud_event_attachment_add', { id: suite.s.plain, fromMessage });
    expect(posts()[0]!.headers['content-disposition']).toBe('attachment; filename="offer.pdf"');
    // Name and type from a mail are not returned outside the envelope.
    expect(r).toMatchObject({ added: true, size: 10 });
    expect(r).not.toHaveProperty('filename');
    expect(r).not.toHaveProperty('contentType');

    for (const args of [{}, { fromMessage, content: note }]) {
      const bad = await x.call('icloud_event_attachment_add', { id: suite.s.plain, ...args });
      expect(textOf(bad)).toContain('exactly one of content, upload and fromMessage');
    }
    const upload = 'up_AAAAAAAAAAAAAAAAAAAAAA';
    const none = await x.call('icloud_event_attachment_add', { id: suite.s.plain, upload });
    expect(textOf(none)).toContain('Upload links work only over the HTTP transport');

    // Through the handler with an upload store, as the HTTP transport passes one.
    const uploads = {
      take: () => [
        { uploadId: upload, filename: 'cv.pdf', contentType: 'application/pdf', content: note },
      ],
    } as unknown as UploadAccess;
    const file = Buffer.from('%PDF-1.7');
    uploads.take = () => [
      { uploadId: upload, filename: 'cv.pdf', contentType: 'application/pdf', content: file },
    ];
    const settings = fakeContext().settings;
    const account = await x.registry.get('lab');
    const add = calendarAttachmentTools.find((t) => t.name === 'icloud_event_attachment_add')!;
    const ctx = fakeContext(
      { ...settings, accounts: { lab: settings.accounts.personal! } },
      {
        account,
        uploads,
      },
    );
    const args = await add.prepare!({ id: suite.s.focus, upload }, ctx);
    expect(await add.handler(args, ctx)).toMatchObject({
      added: true,
      filename: 'cv.pdf',
      contentType: 'application/pdf',
    });
    expect(posts().at(-1)!.body).toBe('%PDF-1.7');
  });

  it('applies the name and type rules of drafts and the limits before anything is sent', async () => {
    suite.dav.calendars.get(new URL(suite.s.work).pathname)!.maxAttachmentSize = 10;
    const x = await suite.session();
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ filename: 'run.exe', text: 'x' }, /can run code/],
      [{ filename: 'page.html', text: 'x' }, /web page/],
      [{ filename: 'a.txt', text: 'x', contentType: 'text/html' }, /web page/],
      [{ filename: 'a.bin', contentBase64: 'not base64' }, /not valid base64/],
      [{ filename: 'a.txt', text: 'more than ten' }, /larger than the 10 bytes/],
      [{ filename: 'a.txt', text: '' }, /empty/],
    ];
    for (const [content, why] of cases) {
      const r = await x.call('icloud_event_attachment_add', { id: suite.s.plain, content });
      expect(r.isError, String(why)).toBe(true);
      expect(textOf(r)).toMatch(why);
    }
    expect(posts()).toHaveLength(0);
  });

  it('is outbound for an event with attendees: asks, shows file and event, checks recipients', async () => {
    const args = { id: suite.s.meeting, content: note };
    const x = await suite.session({ answer: true });
    await x.data('icloud_event_attachment_add', args);
    const [q] = questions(x);
    expect(q).toContain('attach "notes.txt" ("text/plain", 5 bytes, given in the call) to event');
    expect(q).toContain('title "Planning"');
    expect(q).toContain('Content, every line starts with "| ":\n| hello');
    expect(q).toContain('"anna@example.com"');
    expect(posts()).toHaveLength(1);

    const strict = await suite.session({
      answer: true,
      account: { mail: { recipients: ['anna@example.com'] } },
    });
    const r = await strict.call('icloud_event_attachment_add', args);
    expect(textOf(r)).toContain('mail.recipients');
    expect(posts()).toHaveLength(1);
  });

  it('says in the question when the content cannot be shown', async () => {
    const x = await suite.session({ answer: false });
    const ask = (content: Record<string, unknown>) =>
      x.call('icloud_event_attachment_add', { id: suite.s.meeting, content });
    await ask({ filename: 'p.png', contentBase64: PNG.toString('base64') });
    expect(questions(x).at(-1)).toContain('its content is not text and cannot be shown here');
    // Text given as base64 is shown like text.
    await ask({ filename: 'p.bin', contentBase64: Buffer.from('private data').toString('base64') });
    expect(questions(x).at(-1)).toContain('| private data');
    await ask({ filename: 'long.txt', text: 'x'.repeat(20_001) });
    expect(questions(x).at(-1)).toContain('its content is too long to be shown here');
    expect(posts()).toHaveLength(0);
  });

  it('is outbound in a shared calendar and refused in a published one', async () => {
    const c = suite.dav.calendars.get(new URL(suite.s.work).pathname)!;
    c.sharedOwner = true;
    c.invite = { users: ['mailto:friend@example.com'] };
    const x = await suite.session({
      answer: true,
      onAsk: () => c.invite!.users.push('mailto:mallory@evil.example'),
    });
    const r = await x.call('icloud_event_attachment_add', { id: suite.s.plain, content: note });
    expect(questions(x)[0]).toContain('"friend@example.com"');
    expect(r.isError).toBe(true);
    delete c.invite;
    delete c.sharedOwner;
    c.publishUrl = 'webcal://p01-caldav.icloud.com/published/2/abc';
    const y = await suite.session({ answer: true });
    const p = await y.call('icloud_event_attachment_add', { id: suite.s.plain, content: note });
    expect(textOf(p)).toContain('This calendar is published');
    expect(posts()).toHaveLength(0);
  });

  it('refuses a changed event and calendars outside calendars.write', async () => {
    const x = await suite.session({ unasked: true });
    const stale = await x.call('icloud_event_attachment_add', {
      id: suite.s.plain,
      content: note,
      etag: '"old"',
    });
    expect(textOf(stale)).toContain('changed meanwhile');
    suite.dav.beforePost = () => 412;
    const raced = await x.call('icloud_event_attachment_add', { id: suite.s.plain, content: note });
    expect(textOf(raced)).toContain('changed meanwhile');
    const count = posts().length;
    for (const id of [suite.s.dinner, suite.s.secret]) {
      const r = await x.call('icloud_event_attachment_add', { id, content: note });
      expect(r.isError).toBe(true);
    }
    expect(posts()).toHaveLength(count);
  });
});

describe('icloud_event_attachment_get', () => {
  it('lists the kinds and shows no gateway URL', async () => {
    const id = eventWith([
      `ATTACH;FMTTYPE=text/plain;SIZE=5;FILENAME=a.txt;MANAGED-ID=M-1:${GATEWAY}`,
      'ATTACH;FMTTYPE=text/plain;ENCODING=BASE64;VALUE=BINARY:aGVsbG8=',
      'ATTACH:https://evil.example/x.pdf',
    ]);
    const x = await suite.session();
    const r = await x.call('icloud_event_attachment_get', { id });
    expect(isEnveloped(textOf(r))).toBe(true);
    const list = parseResult(textOf(r)).attachments as Listed;
    expect(list).toEqual([
      expect.objectContaining({ index: 0, kind: 'managed', managedId: 'M-1', filename: 'a.txt' }),
      expect.objectContaining({ index: 1, kind: 'inline', size: 5 }),
      expect.objectContaining({ index: 2, kind: 'link', url: 'https://evil.example/x.pdf' }),
    ]);
    expect(textOf(r)).not.toContain('gateway.icloud.com');
  });

  it('reads managed text and images through the gateway, inline ones from the event', async () => {
    const id = eventWith([
      `ATTACH;FMTTYPE=text/plain;FILENAME=a.txt;MANAGED-ID=M-1:${GATEWAY}/1`,
      `ATTACH;FMTTYPE=image/png;FILENAME=b.png;MANAGED-ID=M-2:${GATEWAY}/2`,
      `ATTACH;FMTTYPE=application/pdf;FILENAME=c.pdf;MANAGED-ID=M-3:${GATEWAY}/3`,
      'ATTACH;FMTTYPE=text/plain;ENCODING=BASE64;VALUE=BINARY:aGVsbG8=',
    ]);
    suite.onGateway = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(req.url.endsWith('/2') ? PNG : req.url.endsWith('/3') ? '%PDF-1.4' : 'stored text');
    };
    const x = await suite.session();
    const get = (args: Record<string, unknown>) =>
      x.call('icloud_event_attachment_get', { id, ...args });
    expect(parseResult(textOf(await get({ managedId: 'M-1' })))).toMatchObject({
      kind: 'text',
      text: 'stored text',
    });
    const image = await get({ managedId: 'M-2' });
    expect((image.content as Array<{ type: string }>).map((c) => c.type)).toContain('image');
    const pdf = parseResult(textOf(await get({ managedId: 'M-3' })));
    expect(pdf).toMatchObject({ kind: 'other', size: 8 });
    expect(pdf.note).toContain('cannot be shown here');
    const requests = suite.gateway.requests.length;
    expect(parseResult(textOf(await get({ index: 3 })))).toMatchObject({ text: 'hello' });
    expect(suite.gateway.requests).toHaveLength(requests);
  });

  it('never requests a URL that iCloud did not make, also when it claims a MANAGED-ID', async () => {
    const id = eventWith([
      `ATTACH;MANAGED-ID=M-1:${suite.gateway.url}/steal`,
      'ATTACH;MANAGED-ID=M-2:https://gateway.icloud.com.evil.example/steal',
      'ATTACH:https://gateway.icloud.com/calendar/unmanaged',
    ]);
    const connections = suite.gateway.tcpConnections;
    const x = await suite.session();
    for (const managedId of ['M-1', 'M-2']) {
      const r = await x.call('icloud_event_attachment_get', { id, managedId });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('sent to no other host');
    }
    const link = parseResult(textOf(await x.call('icloud_event_attachment_get', { id, index: 2 })));
    expect(link.note).toContain('does not open it');
    expect(suite.gateway.tcpConnections).toBe(connections);
  });

  it('reads nothing from a calendar outside calendars.read', async () => {
    const id = eventWith([`ATTACH;MANAGED-ID=M-1:${GATEWAY}`], suite.s.privateCal);
    const x = await suite.session();
    const r = await x.call('icloud_event_attachment_get', { id, managedId: 'M-1' });
    expect(textOf(r)).toContain('No event with this id');
    expect(suite.gateway.requests).toHaveLength(0);
  });
});

describe('icloud_event_attachment_remove', () => {
  it('removes a managed attachment by its id and refuses an unknown one', async () => {
    const id = eventWith([`ATTACH;FILENAME=a.txt;MANAGED-ID=M 1&x:${GATEWAY}`]);
    const x = await suite.session({ unasked: true });
    const bad = await x.call('icloud_event_attachment_remove', { id, managedId: 'other' });
    expect(textOf(bad)).toContain('no attachment stored by iCloud');
    expect(posts()).toHaveLength(0);
    const r = await x.data('icloud_event_attachment_remove', { id, managedId: 'M 1&x' });
    expect(posts()[0]!.url).toMatch(/\?action=attachment-remove&managed-id=M%201%26x$/);
    expect(posts()[0]!.headers['if-match']).toBeDefined();
    expect(r).toMatchObject({ removed: true });
    expect(storedText(suite.dav, id)).not.toContain('ATTACH');
  });

  it('asks when the event has attendees', async () => {
    const id = eventWith([
      'ORGANIZER:mailto:lab@icloud.com',
      'ATTENDEE:mailto:anna@example.com',
      `ATTACH;FILENAME=a.txt;MANAGED-ID=M-1:${GATEWAY}`,
    ]);
    const x = await suite.session({ answer: false });
    const r = await x.call('icloud_event_attachment_remove', { id, managedId: 'M-1' });
    expect(questions(x)[0]).toContain('remove the attachment "a.txt" from event "Attached"');
    expect(r.isError).toBe(true);
    expect(posts()).toHaveLength(0);
  });
});

describe('the ETag of an attachment action', () => {
  it('is read right before, as iCloud ignores If-Match there', async () => {
    const x = await suite.session({ unasked: true });
    const add = { id: suite.s.plain, content: { filename: 'a.txt', text: 'hello' } };
    await x.data('icloud_event_attachment_add', add);
    const list = await x.data('icloud_event_attachment_get', { id: suite.s.plain });
    const [first] = list.attachments as Array<{ managedId: string }>;
    const sent = posts().length;
    for (const [tool, args] of [
      ['icloud_event_attachment_add', add],
      ['icloud_event_attachment_remove', { id: suite.s.plain, managedId: first!.managedId }],
    ] as const) {
      let reads = 0;
      suite.dav.beforeRequest = (method, path) => {
        if (method !== 'GET' || path !== new URL(suite.s.plain).pathname) return;
        if (++reads === 2) suite.dav.touch(suite.s.plain);
      };
      expect(textOf(await x.call(tool, args)), tool).toContain('changed meanwhile');
    }
    expect(posts()).toHaveLength(sent);
  });
});

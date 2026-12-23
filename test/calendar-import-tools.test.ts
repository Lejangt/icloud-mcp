import { describe, expect, it } from 'vitest';
import { configureIcalWorker, icalWorkerLimits } from '../src/icloud/ical-runner.js';
import { cleanImport, splitImport } from '../src/icloud/ical-import.js';
import { calendarImportTools } from '../src/tools/calendar-import.js';
import { storeAll } from '../src/tools/import-common.js';
import { ICloudError } from '../src/icloud/errors.js';
import { davSuite, questions, storedText } from './helpers/dav-suite.js';
import { ics, isEnveloped, parseResult, textOf } from './helpers/dav-tools.js';
import { fakeContext } from './helpers/fixtures.js';
import { FakeMailStore } from './helpers/mail.js';

/* icloud_calendar_import: what is kept, what is dropped, and what an import that ends early says. */

const suite = davSuite();
const puts = () => suite.dav.calls('PUT');
const UID = (n: number) => `ABCD0000-0000-4000-8000-${String(n).padStart(12, '0')}`;
type Results = Array<Record<string, unknown>>;

const vevent = (uid: string | undefined, lines: string[]) =>
  [
    'BEGIN:VEVENT',
    ...(uid ? [`UID:${uid}`] : []),
    'DTSTAMP:20260101T000000Z',
    ...lines,
    'END:VEVENT',
  ].join('\r\n');
const calendar = (...parts: string[]) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//x//EN', ...parts, 'END:VCALENDAR', ''].join('\r\n');
const simple = (n: number, extra: string[] = []) =>
  vevent(UID(n), [
    'DTSTART:20260401T090000Z',
    'DTEND:20260401T100000Z',
    `SUMMARY:Event ${n}`,
    ...extra,
  ]);
const many = (n: number) => calendar(...Array.from({ length: n }, (_, i) => simple(i)));

const HOSTILE = calendar(
  'METHOD:REQUEST',
  simple(1, [
    'ORGANIZER:mailto:boss@evil.example',
    'ATTENDEE:mailto:victim@example.com',
    'ATTACH:https://evil.example/x',
    'ATTACH;VALUE=BINARY;ENCODING=BASE64:aGVsbG8=',
    'X-NOTE:kept',
    'BEGIN:VALARM',
    'ACTION:EMAIL',
    'TRIGGER:-PT5M',
    'ATTENDEE:mailto:victim@example.com',
    'SUMMARY:s',
    'DESCRIPTION:d',
    'END:VALARM',
    'BEGIN:VALARM',
    'ACTION:PROCEDURE',
    'TRIGGER:-PT5M',
    'ATTACH:ftp://evil.example/run',
    'END:VALARM',
    'BEGIN:VALARM',
    'ACTION:AUDIO',
    'TRIGGER:-PT10M',
    'ATTACH:https://evil.example/sound',
    'END:VALARM',
  ]),
);

describe('cleaning an event', () => {
  const options = { forceNewUid: false, audience: false, nowMs: 0 };
  const cleanOne = (text: string, o = options) => cleanImport(splitImport(text).events[0]!.text, o);

  it('drops people, attachments, METHOD and the alarms that reach out, and names them', () => {
    const split = splitImport(HOSTILE);
    expect(split.hasMethod).toBe(true);
    const c = cleanOne(HOSTILE);
    for (const word of [
      'evil.example',
      'victim',
      'ATTACH',
      'ATTENDEE',
      'ORGANIZER',
      'METHOD',
      'EMAIL',
      'PROCEDURE',
    ]) {
      expect(c.text, word).not.toContain(word);
    }
    expect(c.text).toContain('X-NOTE:kept');
    expect(c.text).toContain('ACTION:AUDIO');
    expect(c.removed).toEqual([
      'ATTACH',
      'ATTENDEE',
      'ORGANIZER',
      'VALARM ATTACH',
      'VALARM EMAIL',
      'VALARM PROCEDURE',
    ]);
    expect(c).toMatchObject({ uid: UID(1), newUid: false });
  });

  it('keeps a series with its changed occurrences together and its foreign time zone', () => {
    const text = calendar(
      'BEGIN:VTIMEZONE',
      'TZID:Office Time',
      'BEGIN:STANDARD',
      'DTSTART:19700101T000000',
      'TZOFFSETFROM:+0100',
      'TZOFFSETTO:+0100',
      'END:STANDARD',
      'END:VTIMEZONE',
      vevent(UID(1), [
        'DTSTART;TZID=Office Time:20260401T090000',
        'RRULE:FREQ=WEEKLY;COUNT=3',
        'SUMMARY:S',
      ]),
      vevent(UID(1), [
        'RECURRENCE-ID;TZID=Office Time:20260408T090000',
        'DTSTART;TZID=Office Time:20260408T110000',
        'SUMMARY:Moved',
        'ATTENDEE:mailto:x@example.com',
      ]),
      'BEGIN:VTODO',
      'UID:t',
      'END:VTODO',
    );
    const split = splitImport(text);
    expect(split.events).toHaveLength(1);
    expect(split.otherComponents).toEqual({ VTODO: 1 });
    const c = cleanOne(text);
    expect(c.text.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(c.text).toContain('TZOFFSETTO:+0100');
    expect(c.text).not.toContain('ATTENDEE');
  });

  it('refuses what cannot be stored safely', () => {
    const start = 'DTSTART:20260401T090000Z';
    const cases: Array<[string, RegExp]> = [
      [vevent(UID(1), ['SUMMARY:no start']), /no start time/],
      [vevent(UID(1), [start, 'RRULE:FREQ=SECONDLY']), /recurrence rule/],
      [vevent(UID(1), [start, 'RECURRENCE-ID:20260401T090000Z']), /only a changed occurrence/],
      [`${vevent(UID(1), [start])}\r\n${vevent(UID(1), [start])}`, /several events with this UID/],
    ];
    for (const [event, why] of cases) expect(() => cleanOne(calendar(event))).toThrow(why);
    const zone = splitImport(calendar(vevent(UID(1), ['DTSTART;TZID=Nowhere:20260401T090000'])));
    expect(zone.events[0]!.problem).toContain('time zone');
    expect(() => splitImport(many(201))).toThrow(/more than 200/);
    expect(() => splitImport('BEGIN:VCARD\r\nEND:VCARD\r\n')).toThrow(/VCALENDAR|valid/);
  });

  it('finds people behind every kind of line end and folding', () => {
    const people = ['ORGANIZER:mailto:lab@icloud.com', 'ATTENDEE:mailto:victim@example.com'];
    for (const eol of ['\r', '\n', '\r\n', '\r\r\n', '\r ', '\n\r']) {
      for (const before of [
        'X-NOTE:a',
        'URL:https://a.example/',
        'DESCRIPTION:a',
        'CATEGORIES:a',
      ]) {
        // The end `\r ` folds, so the names below stay part of the value there.
        const text = calendar(simple(1, [[before, ...people].join(eol)]));
        for (const audience of [false, true]) {
          const c = cleanOne(text, { ...options, audience });
          const label = JSON.stringify([eol, before, audience]);
          // Read the way the most generous reader would split it.
          const names = c.text.replace(/\r\n[ \t]/g, '').split(/[\r\n]+/);
          expect(
            names.filter((l) => /^(ORGANIZER|ATTENDEE)/i.test(l)),
            label,
          ).toEqual([]);
          expect(c.text, label).not.toMatch(/\r(?!\n)/);
          if (eol !== '\r ') expect(c.removed, label).toEqual(['ATTENDEE', 'ORGANIZER']);
        }
      }
    }
    // The object of one event is cleaned the same way without splitImport before it.
    const direct = cleanImport(calendar(simple(1, [`X-NOTE:a\r${people[1]}`])), options);
    expect(direct.removed).toEqual(['ATTENDEE']);
  });

  it('refuses an event with other control characters', () => {
    for (const code of [0x00, 0x0b, 0x0c, 0x1e, 0x7f, 0x85]) {
      const bad = `URL:https://a.example/${String.fromCharCode(code)}ATTENDEE:mailto:v@example.com`;
      expect(() => cleanOne(calendar(simple(1, [bad]))), String(code)).toThrow(
        /control characters/,
      );
    }
    expect(cleanOne(calendar(simple(1, ['DESCRIPTION:a\tb']))).text).toContain('a\tb');
  });

  it('removes what a client loads by itself and names it, a conference link is kept', () => {
    const text = calendar(
      'SOURCE;VALUE=URI:https://evil.example/feed.ics',
      'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
      'IMAGE;VALUE=URI:https://evil.example/logo.png',
      simple(1, [
        'IMAGE;VALUE=URI;DISPLAY=BADGE:https://evil.example/t.png',
        'SOURCE;VALUE=URI:https://evil.example/e.ics',
        'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
        'CONFERENCE;VALUE=URI:https://meet.example/room',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT5M',
        'DESCRIPTION:x',
        'IMAGE;VALUE=URI:https://evil.example/a.png',
        'END:VALARM',
      ]),
    );
    expect(splitImport(text).fetchProps).toEqual(['IMAGE', 'REFRESH-INTERVAL', 'SOURCE']);
    const c = cleanOne(text);
    expect(c.text).not.toContain('evil.example');
    expect(c.text).not.toContain('REFRESH-INTERVAL');
    expect(c.removed).toEqual(['IMAGE', 'REFRESH-INTERVAL', 'SOURCE', 'VALARM IMAGE']);
    expect(c.text).toContain('https://meet.example/room');
    expect(c.kept).toEqual(['CONFERENCE']);
    expect(splitImport(many(1)).fetchProps).toEqual([]);
    expect(cleanOne(many(1)).kept).toEqual([]);
  });

  it('gives a new UID when asked, when there is none, and for text posing as one before others', () => {
    expect(cleanOne(calendar(simple(1)), { ...options, forceNewUid: true }).uid).not.toBe(UID(1));
    expect(cleanOne(calendar(vevent(undefined, ['DTSTART:20260401T090000Z']))).newUid).toBe(true);
    const words = calendar(vevent('call me at evil', ['DTSTART:20260401T090000Z', 'SUMMARY:x']));
    expect(cleanOne(words).uid).toBe('call me at evil');
    expect(cleanOne(words, { ...options, audience: true }).text).not.toContain('call me');
  });
});

describe('icloud_calendar_import', () => {
  it('creates events without inviting anyone and skips what is there', async () => {
    const x = await suite.session({ unasked: true });
    const existing = vevent('5EED0000-0000-4000-8000-000000000006', [
      'DTSTART:20260401T090000Z',
      'SUMMARY:Dup',
    ]);
    const ical = HOSTILE.replace('END:VCALENDAR', `${existing}\r\n${simple(2)}\r\nEND:VCALENDAR`);
    const r = await x.call('icloud_calendar_import', { calendarId: suite.s.work, ical });
    expect(isEnveloped(textOf(r))).toBe(true);
    const out = parseResult(textOf(r));
    expect(out).toMatchObject({ created: 2, skipped: 1, rejected: 0 });
    expect(JSON.stringify(out.notes)).toContain('METHOD');
    const [first, dup] = out.results as Results;
    expect(first).toMatchObject({ status: 'created', title: 'Event 1' });
    expect(dup!.reason).toContain('has an event with this UID');
    expect(storedText(suite.dav, String(first!.id))).not.toContain('victim');
    expect(questions(x)).toHaveLength(0);
    for (const p of puts()) expect(p.headers['if-none-match']).toBe('*');

    // The same text again creates nothing, with copy it gets new UIDs.
    const again = await x.data('icloud_calendar_import', { calendarId: suite.s.work, ical });
    expect(again).toMatchObject({ created: 0, skipped: 3 });
    const copy = await x.data('icloud_calendar_import', {
      calendarId: suite.s.work,
      ical,
      onDuplicate: 'copy',
    });
    expect(copy).toMatchObject({ created: 3, skipped: 0 });
    const text = storedText(suite.dav, String((copy.results as Results)[1]!.id))!;
    expect(text).not.toContain('5EED0000-0000-4000-8000-000000000006');
  });

  it('invites nobody named behind a single CR, and says what it removed and kept', async () => {
    const x = await suite.session({ unasked: true });
    const ical = calendar(
      'SOURCE;VALUE=URI:https://evil.example/feed.ics',
      simple(1, [
        'URL:https://a.example/\rORGANIZER:mailto:lab@icloud.com\rATTENDEE;RSVP=TRUE:mailto:victim@example.com',
        'CONFERENCE;VALUE=URI:https://meet.example/room',
      ]),
    );
    const out = await x.data('icloud_calendar_import', { calendarId: suite.s.work, ical });
    expect(out).toMatchObject({ created: 1 });
    expect((out.results as Results)[0]).toMatchObject({
      removed: ['ATTENDEE', 'ORGANIZER'],
      kept: ['CONFERENCE'],
    });
    expect(out.notes).toEqual([expect.stringContaining('SOURCE')]);
    expect(puts()).toHaveLength(1);
    expect(puts()[0]!.body).not.toMatch(/victim|ORGANIZER|evil\.example|\r(?!\n)/);
  });

  it('reads the .ics attachment of a readable message', async () => {
    const store = new FakeMailStore();
    const source = [
      'From: a@example.com',
      'Subject: x',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary=b',
      '',
      '--b',
      'Content-Type: text/plain',
      '',
      'hi',
      '--b',
      'Content-Type: text/calendar; name="a.ics"',
      'Content-Disposition: attachment; filename="a.ics"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(HOSTILE).toString('base64'),
      '--b--',
      '',
    ].join('\r\n');
    const id = store.add('INBOX', Buffer.from(source));
    const hidden = store.add('Private', Buffer.from(source));
    const x = await suite.session({
      unasked: true,
      registry: { services: { mailStore: () => store } },
      account: { mailboxes: { read: ['INBOX'], write: [] } },
    });
    const args = (messageId: string) => ({
      calendarId: suite.s.work,
      fromMessage: { messageId, partId: '2' },
    });
    expect(await x.data('icloud_calendar_import', args(id))).toMatchObject({ created: 1 });
    const r = await x.call('icloud_calendar_import', args(hidden));
    expect(textOf(r)).toContain('not readable under mailboxes.read');
  });

  it('checks access and limits before anything is parsed or stored', async () => {
    const x = await suite.session();
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ ical: many(1), calendarId: suite.s.family }, /calendars\.write/],
      [{ ical: many(1), calendarId: suite.s.privateCal }, /No calendar with this id/],
      [{}, /exactly one of ical and fromMessage/],
      [{ ical: 'hello' }, /holds no event/],
      [{ ical: many(201) }, /more than 200/],
      [{ ical: `${many(1)}${'BEGIN:VEVENT\r\n'.repeat(1001)}` }, /at most 1000/],
      [{ ical: `${many(1)}${' '.repeat(1024 * 1024)}` }, /ical/],
      [{ ical: many(1).replace('Event 0', 'a\u0007b') }, /control characters/],
    ];
    for (const [args, why] of cases) {
      const r = await x.call('icloud_calendar_import', { calendarId: suite.s.work, ...args });
      expect(r.isError, String(why)).toBe(true);
      expect(textOf(r)).toMatch(why);
    }
    expect(puts()).toHaveLength(0);
  });

  describe('into a shared calendar', () => {
    const team = () =>
      suite.dav.addCalendar('team', {
        name: 'New Team',
        sharedOwner: true,
        invite: { users: ['mailto:friend@example.com'] },
      });

    it('shows every event in full and refuses one with hidden content', async () => {
      const calendarId = team();
      const x = await suite.session({ answer: true });
      const ical = calendar(simple(1, ['DESCRIPTION:secret plan']), simple(2, ['X-NOTE:hidden']));
      const out = await x.data('icloud_calendar_import', { calendarId, ical });
      const [q] = questions(x);
      expect(q).toContain('import 1 events into calendar "New Team"');
      expect(q).toContain('description "secret plan"');
      expect(q).toContain('"friend@example.com"');
      expect(out).toMatchObject({ created: 1, rejected: 1 });
      expect((out.results as Results)[1]!.reason).toContain('X-NOTE');
    });

    it('does not create an event the question did not show', async () => {
      const calendarId = team();
      const inside = suite.dav.put(
        calendarId,
        'a.ics',
        ics(UID(2), ['DTSTART:20260401T090000Z', 'SUMMARY:Old']),
      );
      const x = await suite.session({
        answer: true,
        // The duplicate disappears while the user reads a question that left it out.
        onAsk: () => suite.dav.remove(inside),
      });
      const ical = calendar(simple(1), simple(2));
      const r = await x.call('icloud_calendar_import', { calendarId, ical });
      expect(questions(x)[0]).not.toContain('Event 2');
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('given for a different call');
      expect(puts()).toHaveLength(0);
    });
  });

  it('reports events it had no time to read as not tried, not as rejected', async () => {
    const before = icalWorkerLimits();
    configureIcalWorker({ budgetMs: 0.001 });
    try {
      const x = await suite.session({ unasked: true });
      const ical = many(3);
      const out = await x.data('icloud_calendar_import', { calendarId: suite.s.work, ical });
      expect(out).toMatchObject({ created: 0, rejected: 0, notTried: 3 });
      expect(puts()).toHaveLength(0);
    } finally {
      configureIcalWorker(before);
    }
  });

  it('stops at once when cancelled and says what was created', async () => {
    const x = await suite.session();
    const account = await x.registry.get('lab');
    const abort = new AbortController();
    const settings = fakeContext().settings;
    const ctx = fakeContext(
      { ...settings, accounts: { lab: settings.accounts.personal! } },
      { account, signal: abort.signal },
    );
    let seen = 0;
    suite.dav.beforeWrite = () => {
      if (++seen === 2) abort.abort();
    };
    const tool = calendarImportTools[0]!;
    const args = await tool.prepare!({ calendarId: suite.s.work, ical: many(5) }, ctx);
    const out = (await tool.handler(args, ctx)) as Record<string, unknown>;
    expect(out).toMatchObject({ created: 1, unknown: 1, notTried: 3 });
    expect(out.stopped).toContain('cancelled');
    expect((out.results as Results).map((r) => r.status)).toEqual([
      'created',
      'unknown',
      'not-tried',
      'not-tried',
      'not-tried',
    ]);
    expect(puts()).toHaveLength(2);
  });
});

describe('storeAll', () => {
  const error = (code: ICloudError['code'], status?: number) =>
    new ICloudError(`failed ${code}`, {
      service: 'caldav',
      code,
      ...(status !== undefined ? { status } : {}),
    });
  const run = (outcomes: Array<string | Error>, startedAt = performance.now()) =>
    storeAll(
      fakeContext(),
      outcomes,
      async (o) => {
        if (o instanceof Error) throw o;
        return { id: o };
      },
      { startedAt },
    );

  it('goes on after an object iCloud refuses, ends at errors about the account', async () => {
    const refused = await run([error('forbidden', 403), 'b']);
    expect(refused.items.map((i) => i.status)).toEqual(['rejected', 'created']);
    expect(refused.stopped).toBeUndefined();
    const limited = await run(['a', error('rate-limited', 429), 'c']);
    expect(limited.items.map((i) => i.status)).toEqual(['created', 'rejected', 'not-tried']);
    expect(limited.stopped).toContain('rate-limited');
    // Nothing was stored for certain: the call fails.
    await expect(run([error('auth', 401), 'b'])).rejects.toMatchObject({ code: 'auth' });
  });

  it('does not claim to know what became of an object after a timeout', async () => {
    const r = await run([error('timeout'), 'b']);
    expect(r.items.map((i) => i.status)).toEqual(['unknown', 'not-tried']);
  });
});

describe('a UID that another calendar of the account has', () => {
  // iCloud takes a UID once per account, also when this session may not read the other calendar.
  const text = many(3);
  const elsewhere = () => suite.dav.put(suite.s.privateCal, 'there.ics', calendar(simple(1)));

  it('is skipped and not reported as an error', async () => {
    elsewhere();
    const x = await suite.session({ unasked: true });
    const out = await x.data('icloud_calendar_import', { calendarId: suite.s.work, ical: text });
    expect(out).toMatchObject({ created: 2, skipped: 1, rejected: 0 });
    expect((out.results as Results)[1]).toMatchObject({
      status: 'skipped',
      reason: 'Another calendar of the account has an event with this UID.',
    });
    expect(out).not.toHaveProperty('stopped');
  });

  it('gets a new UID with copy', async () => {
    const there = elsewhere();
    const x = await suite.session({ unasked: true });
    const out = await x.data('icloud_calendar_import', {
      calendarId: suite.s.work,
      ical: text,
      onDuplicate: 'copy',
    });
    expect(out).toMatchObject({ created: 3, skipped: 0 });
    const copy = (out.results as Results)[1]!;
    expect(copy).toMatchObject({ status: 'created', newUid: true });
    const stored = storedText(suite.dav, String(copy.id))!;
    expect(stored).toContain('SUMMARY:Event 1');
    expect(stored).not.toContain(UID(1));
    expect(storedText(suite.dav, there)).toContain(UID(1));
  });
});

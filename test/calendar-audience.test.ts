import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import { hiddenContent, parseObject } from '../src/icloud/ical.js';
import { configureIcalWorker, IcalRunner, icalWorkerLimits } from '../src/icloud/ical-runner.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import {
  CALENDARS,
  davSettings,
  ics,
  open,
  seed,
  textOf,
  type Seeded,
  type Session,
  type SessionOptions,
} from './helpers/dav-tools.js';
import { startMockDav, type MockDav } from './helpers/mock-dav.js';

/*
 * Who sees a calendar that an event is written into, and what of the
 * event they see: everyone CS:invite names for a calendar of someone
 * else, refusal for a published calendar, the audience bound to the
 * confirmation and checked again before the write, every changed
 * occurrence in the question of a move, refusal of content the question
 * cannot show, and question lines that values from iCloud cannot fake.
 */

let pki: TestPki;
let dav: MockDav;
let s: Seeded;
const sessions: Session[] = [];

beforeAll(async () => {
  pki = createTestPki();
  dav = await startMockDav(pki.leaf);
});
afterAll(async () => {
  await dav.close();
  pki.cleanup();
});
beforeEach(() => {
  s = seed(dav);
});
afterEach(async () => {
  for (const x of sessions.splice(0)) {
    await x.h.close();
    await x.registry.close();
  }
  clearRegisteredSecrets();
});

const FOREIGN_PRINCIPAL = '/456/principal/';

function foreignCalendar(
  slug: string,
  users: string[] | undefined,
  owner = 'mailto:owner@example.com',
) {
  return dav.addCalendar(slug, {
    name: 'Foreign',
    owner: users === undefined ? owner : FOREIGN_PRINCIPAL,
    sharedIn: true,
    ...(users !== undefined ? { invite: { organizer: owner, users } } : {}),
  });
}

async function session(options: SessionOptions = {}, ids: string[] = []): Promise<Session> {
  const calendars = { read: [...CALENDARS.read, ...ids], write: [...CALENDARS.write, ...ids] };
  const x = await open(davSettings(dav, pki, { calendars }), options);
  sessions.push(x);
  return x;
}

const questions = (x: Session) =>
  x.h.incoming
    .filter((i) => i.method === 'elicitation/create')
    .map((i) => String(i.params.message));
const lastRecord = (x: Session, tool: string) =>
  x.audit.entries.filter((e) => e.tool === tool).at(-1)!;
const stored = (calendarId: string) =>
  [...dav.calendars.get(new URL(calendarId).pathname)!.objects.values()]
    .map((o) => o.data)
    .join('\n');
const event = { summary: 'Plain', start: '2026-03-20T10:00:00Z' };

describe('the audience of a calendar of someone else', () => {
  it('is the owner and everyone else CS:invite names, without the account', async () => {
    const id = foreignCalendar('foreign', [
      'mailto:lab@icloud.com',
      'mailto:bob@example.org',
      'mailto:carol@example.net',
    ]);
    const x = await session({ answer: true }, [id]);
    await x.data('icloud_event_create', { calendarId: id, ...event });
    expect(lastRecord(x, 'icloud_event_create').target?.recipients).toEqual([
      'owner@example.com',
      'bob@example.org',
      'carol@example.net',
    ]);
    const [question] = questions(x);
    expect(question).toContain('"bob@example.org"');
    expect(question).toContain('"carol@example.net"');
    expect(question).toContain('and so does everyone it is shared with');
  });

  it('is unknown without CS:invite, and the write is refused', async () => {
    // The owner's address comes from DAV:owner, but nothing says who else sees the calendar.
    const id = foreignCalendar('noinvite', undefined);
    const x = await session({ answer: true }, [id]);
    const r = await x.call('icloud_event_create', { calendarId: id, ...event });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('does not report who else it is shared with');
    expect(x.h.incoming).toHaveLength(0);
    expect(dav.calls('PUT')).toHaveLength(0);
  });

  it('is unknown when a user in CS:invite has no mail address', async () => {
    const id = foreignCalendar('nameless', ['mailto:lab@icloud.com', 'urn:uuid:9999']);
    const x = await session({ answer: true }, [id]);
    const r = await x.call('icloud_event_create', { calendarId: id, ...event });
    expect(textOf(r)).toContain('without a mail address');
    expect(dav.calls('PUT')).toHaveLength(0);
  });
});

describe('published calendars', () => {
  it('are listed as published and refused for every write', async () => {
    const published = dav.addCalendar('pub', {
      name: 'New Public',
      publishUrl: 'webcal://p01-caldav.icloud.com/published/2/abc',
    });
    const reminders = dav.addCalendar('publist', {
      name: 'New List',
      components: ['VTODO'],
      publishUrl: 'webcal://p01-caldav.icloud.com/published/2/ghi',
    });
    const x = await session({ answer: true });
    const { calendars } = (await x.data('icloud_calendar_list')) as {
      calendars: Array<{ id: string; published: boolean }>;
    };
    const byId = Object.fromEntries(calendars.map((c) => [c.id, c.published]));
    expect(byId[published]).toBe(true);
    expect(byId[s.work]).toBe(false);
    const { lists } = (await x.data('icloud_reminder_lists')) as {
      lists: Array<{ id: string; published: boolean }>;
    };
    expect(lists.find((l) => l.id === reminders)?.published).toBe(true);

    const calls: Array<[string, Record<string, unknown>]> = [
      ['icloud_event_create', { calendarId: published, ...event }],
      ['icloud_event_move', { id: s.plain, targetCalendarId: published }],
      ['icloud_calendar_update', { id: published, description: 'x' }],
      ['icloud_reminder_create', { listId: reminders, summary: 'x' }],
    ];
    for (const [tool, args] of calls) {
      const r = await x.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(textOf(r), tool).toContain('This calendar is published');
      expect(textOf(r), tool).toContain('stop publishing');
    }
    expect(questions(x)).toHaveLength(0);
    expect(dav.calls('PUT')).toHaveLength(0);
    expect(dav.calls('MOVE')).toHaveLength(0);
    expect(dav.calls('PROPPATCH')).toHaveLength(0);
  });

  it('does not take CS:pre-publish-url for a public link, iCloud sends it on every calendar', async () => {
    const id = dav.addCalendar('prepub', {
      name: 'New Prepublished',
      prePublishUrl: 'webcal://p01-caldav.icloud.com/published/2/def',
    });
    const x = await session({ answer: true });
    const { calendars } = (await x.data('icloud_calendar_list')) as {
      calendars: Array<{ id: string; published: boolean }>;
    };
    expect(calendars.find((c) => c.id === id)?.published).toBe(false);
    const r = await x.call('icloud_event_create', { calendarId: id, ...event });
    expect(r.isError).toBeUndefined();
    expect(dav.calls('PUT')).toHaveLength(1);
  });

  it('refuses an update of an event in a calendar that was published meanwhile', async () => {
    const id = dav.addCalendar('later', { name: 'New Later' });
    const inside = dav.put(
      id,
      'a.ics',
      ics('a-1', ['DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', 'SUMMARY:A']),
    );
    const x = await session({ unasked: true });
    await x.call('icloud_calendar_list');
    // Published after the calendar list was cached: the write reads it again first.
    dav.calendars.get(new URL(id).pathname)!.publishUrl = 'webcal://example.invalid/published/1';
    const r = await x.call('icloud_event_update', { id: inside, description: 'Secret' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('This calendar is published');
    expect(dav.calls('PUT')).toHaveLength(0);
  });
});

describe('the audience is bound to the confirmation', () => {
  it('refuses the write when people are added while the user reads the question', async () => {
    const id = dav.addCalendar('team', {
      name: 'New Team',
      sharedOwner: true,
      invite: { users: ['mailto:friend@example.com'] },
    });
    const x = await session({
      answer: true,
      onAsk: () => {
        dav.calendars.get(new URL(id).pathname)!.invite!.users.push('mailto:mallory@evil.example');
      },
    });
    const r = await x.call('icloud_event_create', {
      calendarId: id,
      summary: 'Notes',
      start: '2026-03-20T10:00:00Z',
      description: 'Secret notes',
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/Who sees this calendar changed|different call/);
    expect(questions(x)[0]).not.toContain('mallory@evil.example');
    expect(dav.calls('PUT')).toHaveLength(0);
  });

  it('refuses a move when the target is shared with more people while the user decides', async () => {
    const id = dav.addCalendar('team', {
      name: 'New Team',
      sharedOwner: true,
      invite: { users: ['mailto:friend@example.com'] },
    });
    const x = await session({
      answer: true,
      onAsk: () => {
        dav.calendars.get(new URL(id).pathname)!.invite!.users.push('mailto:mallory@evil.example');
      },
    });
    const r = await x.call('icloud_event_move', { id: s.plain, targetCalendarId: id });
    expect(r.isError).toBe(true);
    expect(dav.calls('PUT')).toHaveLength(0);
    expect(dav.calls('MOVE')).toHaveLength(0);
    expect(dav.calls('DELETE')).toHaveLength(0);
  });

  it('writes when nothing changed', async () => {
    const id = dav.addCalendar('team', {
      name: 'New Team',
      sharedOwner: true,
      invite: { users: ['mailto:friend@example.com'] },
    });
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_create', { calendarId: id, ...event });
    expect(r.isError).toBeUndefined();
    expect(dav.calls('PUT')).toHaveLength(1);
  });
});

describe('a move into a calendar with an audience shows the whole object', () => {
  it('shows every changed occurrence, a secret in one of them included', async () => {
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const x = await session({ answer: true }, [target]);
    const created = await x.data('icloud_event_create', {
      calendarId: s.work,
      summary: 'Lunch',
      start: '2026-03-20T10:00:00',
      recurrence: 'FREQ=DAILY;COUNT=3',
      timeZone: 'Europe/Berlin',
    });
    // Written into the private calendar, the questions name nobody who sees it.
    await x.data('icloud_event_update', {
      id: String(created.id),
      occurrence: '2026-03-21T10:00:00',
      description: 'SECRET-TOKEN-123',
      location: 'Back room',
    });
    expect(questions(x)).toHaveLength(2);
    for (const q of questions(x)) {
      expect(q).toMatch(/^Confirm change: /);
      expect(q).not.toContain('owner@example.com');
    }
    expect(lastRecord(x, 'icloud_event_update').outbound).toBe(false);
    await x.data('icloud_event_move', { id: String(created.id), targetCalendarId: target });
    const question = questions(x).at(-1);
    expect(question).toMatch(/^Confirm outbound action: /);
    expect(question).toContain('changed occurrence');
    expect(question).toContain('description "SECRET-TOKEN-123"');
    expect(question).toContain('location "Back room"');
    expect(stored(target)).toContain('SECRET-TOKEN-123');
  });

  it('shows the description of every occurrence in full, line breaks quoted', async () => {
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const series = dav.put(
      s.work,
      'series.ics',
      ics('A0D1E2CE-0000-4000-8000-000000000001', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'RRULE:FREQ=DAILY;COUNT=3',
        'SUMMARY:Daily',
        'DESCRIPTION:Master text',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:A0D1E2CE-0000-4000-8000-000000000001',
        'DTSTAMP:20260101T000000Z',
        'RECURRENCE-ID:20260311T090000Z',
        'DTSTART:20260311T110000Z',
        'DTEND:20260311T120000Z',
        'SUMMARY:Daily moved',
        'DESCRIPTION:Line one\\nLine two',
      ]),
    );
    const x = await session({ answer: true }, [target]);
    await x.data('icloud_event_move', { id: series, targetCalendarId: target });
    const [question] = questions(x);
    expect(question).toContain('| Master text');
    expect(question).toContain('changed occurrence "2026-03-11T09:00:00Z":');
    expect(question).toContain('title "Daily moved"');
    expect(question).toContain('description "Line one\\nLine two"');
  });

  const hidden: Array<[string, string[]]> = [
    ['ATTACH', ['ATTACH:https://files.example/secret.pdf']],
    ['X- property', ['X-NOTE:SECRET-TOKEN-123']],
    ['parameter', ['LOCATION;ALTREP="https://evil.example/SECRET":Room 1']],
    ['second description', ['DESCRIPTION:shown', 'DESCRIPTION:SECRET-TOKEN-123']],
    ['comment', ['COMMENT:SECRET-TOKEN-123']],
    [
      'alarm text',
      [
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT15M',
        'DESCRIPTION:SECRET-TOKEN-123',
        'END:VALARM',
      ],
    ],
  ];
  for (const [what, lines] of hidden) {
    it(`refuses an event with content the question cannot show: ${what}`, async () => {
      const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
      const alone = dav.addCalendar('alone', { name: 'New Alone' });
      const id = dav.put(
        s.work,
        'hidden.ics',
        ics('hidden-1', [
          'DTSTART:20260310T090000Z',
          'DTEND:20260310T100000Z',
          'SUMMARY:Hidden',
          ...lines,
        ]),
      );
      const x = await session({ answer: true }, [target]);
      const r = await x.call('icloud_event_move', { id, targetCalendarId: target });
      expect(r.isError, what).toBe(true);
      expect(textOf(r), what).toContain('content that the confirmation question cannot show');
      expect(questions(x)).toHaveLength(0);
      expect(dav.calls('PUT')).toHaveLength(0);
      expect(dav.calls('MOVE')).toHaveLength(0);
      // Into a calendar nobody else sees the same event moves.
      const moved = await x.call('icloud_event_move', { id, targetCalendarId: alone });
      expect(moved.isError, what).toBeUndefined();
    });
  }

  it('moves an event with only fixed Apple values and an alarm text naming the event', async () => {
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const id = dav.put(
      s.work,
      'apple.ics',
      ics('A0D1E2CE-0000-4000-8000-000000000002', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'SUMMARY:Dentist',
        'CREATED:20260101T000000Z',
        'LAST-MODIFIED:20260101T000000Z',
        'SEQUENCE:0',
        'X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT15M',
        'DESCRIPTION:Reminder',
        'UID:7D4D3C0E-1111-2222-3333-444455556666',
        'X-WR-ALARMUID:7D4D3C0E-1111-2222-3333-444455556666',
        'END:VALARM',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT5M',
        'DESCRIPTION:Dentist',
        'END:VALARM',
      ]),
    );
    const x = await session({ answer: true }, [target]);
    const r = await x.call('icloud_event_move', { id, targetCalendarId: target });
    expect(r.isError).toBeUndefined();
    expect(dav.calls('PUT')).toHaveLength(1);
  });

  it('creates an event with alarms in a shared calendar, the alarm text is its title', async () => {
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const x = await session({ answer: true }, [target]);
    const r = await x.call('icloud_event_create', {
      calendarId: target,
      ...event,
      alarms: [{ minutesBefore: 10 }],
    });
    expect(r.isError).toBeUndefined();
    expect(questions(x)[0]).toContain('alarms ');
  });
});

describe('the lines of a question', () => {
  it('keeps the line breaks of the question, a value from iCloud cannot add a line', async () => {
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const fake = 'The calendar belongs to someone else, its owner sees the event:';
    const escaped = fake.replace(/[\\;,]/g, '\\$&');
    const id = dav.put(
      s.work,
      'fake.ics',
      ics('A0D1E2CE-0000-4000-8000-000000000003', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        `SUMMARY:Lunch\\n${escaped}\\n  "friend@example.com"`,
        `LOCATION:Room\u2028${escaped}`,
        'DESCRIPTION:Body\\n  attendee "eve@example.com"',
      ]),
    );
    const x = await session({ answer: true }, [target]);
    await x.data('icloud_event_move', { id, targetCalendarId: target });
    const question = questions(x)[0] ?? '';
    const lines = question.split('\n');
    // Real lines: the event fields, one per line, and no escaped line break of the server's own.
    expect(lines.some((l) => l.startsWith('  title "Lunch\\n'))).toBe(true);
    expect(lines.some((l) => l.startsWith('  location "Room\\u2028'))).toBe(true);
    expect(lines.some((l) => l.startsWith('  start "2026-03-10T09:00:00Z"'))).toBe(true);
    expect(question).not.toContain('\\u000a');
    // The injected heading is never a line of its own, only the real heading is.
    expect(lines.filter((l) => l.startsWith('The calendar belongs to someone else'))).toEqual([
      'The calendar belongs to someone else, its owner sees the event, and so does everyone it is shared with:',
    ]);
    expect(lines.filter((l) => l.startsWith('  "')).map((l) => l.split(' (')[0])).toEqual([
      '  "owner@example.com"',
    ]);
    // The description stays in the text part, every line behind the prefix.
    expect(lines).toContain('| Body');
    expect(lines).toContain('|   attendee "eve@example.com"');
    expect(lines.filter((l) => l.startsWith('  attendee'))).toEqual([]);
  });
});

describe('people added to an event get the whole object', () => {
  const secrets: Array<[string, string]> = [
    ['X- property', 'X-NOTE:SECRET-TOKEN-123'],
    ['comment', 'COMMENT:SECRET-TOKEN-123'],
    ['attachment', 'ATTACH:https://files.example/SECRET-TOKEN-123.pdf'],
  ];
  for (const [what, line] of secrets) {
    it(`refuses new attendees for an event with content the question cannot show: ${what}`, async () => {
      const id = dav.put(
        s.work,
        'note.ics',
        ics('note-1', [
          'DTSTART:20260310T090000Z',
          'DTEND:20260310T100000Z',
          'SUMMARY:Notes',
          line,
        ]),
      );
      const x = await session({ answer: true });
      const r = await x.call('icloud_event_update', {
        id,
        attendees: [{ email: 'anna@example.com' }],
      });
      expect(r.isError, what).toBe(true);
      expect(textOf(r), what).toContain('content that the confirmation question cannot show');
      expect(textOf(r), what).toContain('Inviting people who did not have the event before');
      expect(questions(x)).toHaveLength(0);
      expect(dav.calls('PUT')).toHaveLength(0);
      // Without new people the same event changes as before.
      const changed = await x.call('icloud_event_update', { id, summary: 'More notes' });
      expect(changed.isError, what).toBeUndefined();
    });
  }

  it('keeps an event with hidden content changeable for the people already in it', async () => {
    const id = dav.put(
      s.work,
      'kept.ics',
      ics('kept-1', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'SUMMARY:Kept',
        'X-NOTE:SECRET-TOKEN-123',
        'ORGANIZER:mailto:lab@icloud.com',
        'ATTENDEE:mailto:anna@example.com',
      ]),
    );
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_update', {
      id,
      summary: 'Kept, moved',
      attendees: [{ email: 'anna@example.com' }],
    });
    expect(r.isError).toBeUndefined();
    expect(dav.calls('PUT')).toHaveLength(1);
  });

  it('shows new attendees every changed occurrence in full, not only the changed one', async () => {
    const id = dav.put(
      s.work,
      'series.ics',
      ics('A0D1E2CE-0000-4000-8000-000000000001', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'RRULE:FREQ=DAILY;COUNT=3',
        'SUMMARY:Daily',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:A0D1E2CE-0000-4000-8000-000000000001',
        'DTSTAMP:20260101T000000Z',
        'RECURRENCE-ID:20260311T090000Z',
        'DTSTART:20260311T110000Z',
        'DTEND:20260311T120000Z',
        'SUMMARY:Daily moved',
        'DESCRIPTION:SECRET-OCCURRENCE-NOTE',
        'LOCATION:Back room',
      ]),
    );
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_update', {
      id,
      attendees: [{ email: 'anna@example.com' }],
    });
    expect(r.isError).toBeUndefined();
    const [question] = questions(x);
    expect(question).toContain('the whole event after the change');
    expect(question).toContain('changed occurrence "2026-03-11T09:00:00Z":');
    expect(question).toContain('title "Daily moved"');
    expect(question).toContain('description "SECRET-OCCURRENCE-NOTE"');
    expect(question).toContain('location "Back room"');
    expect(stored(s.work)).toContain('SECRET-OCCURRENCE-NOTE');
  });

  /** A series whose master has `masterLines`, bob only in its changed occurrence. */
  function bobInOccurrence(masterLines: string[]): string {
    return dav.put(
      s.work,
      'bob.ics',
      ics('A0D1E2CE-0000-4000-8000-000000000004', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'RRULE:FREQ=DAILY;COUNT=3',
        'SUMMARY:Daily',
        'ORGANIZER:mailto:lab@icloud.com',
        'ATTENDEE:mailto:anna@example.com',
        ...masterLines,
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:A0D1E2CE-0000-4000-8000-000000000004',
        'DTSTAMP:20260101T000000Z',
        'RECURRENCE-ID:20260311T090000Z',
        'DTSTART:20260311T090000Z',
        'DTEND:20260311T100000Z',
        'SUMMARY:Daily',
        'ORGANIZER:mailto:lab@icloud.com',
        'ATTENDEE:mailto:anna@example.com',
        'ATTENDEE:mailto:bob@other.example',
      ]),
    );
  }

  it('counts someone only in a changed occurrence as new to the series', async () => {
    const id = bobInOccurrence(['X-NOTE:SECRET-TOKEN-123']);
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_update', {
      id,
      attendees: [{ email: 'anna@example.com' }, { email: 'bob@other.example' }],
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('content that the confirmation question cannot show');
    expect(questions(x)).toHaveLength(0);
    expect(dav.calls('PUT')).toHaveLength(0);
  });

  it('shows the whole series to someone added to it from a changed occurrence', async () => {
    const id = bobInOccurrence(['DESCRIPTION:Master text']);
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_update', {
      id,
      attendees: [{ email: 'anna@example.com' }, { email: 'bob@other.example' }],
    });
    expect(r.isError).toBeUndefined();
    const [question] = questions(x);
    expect(question).toContain('the whole event after the change');
    expect(question).toContain('changed occurrence "2026-03-11T09:00:00Z":');
  });

  it('shows only the changed component when nobody is added', async () => {
    const x = await session({ answer: true });
    await x.data('icloud_event_update', { id: s.meeting, summary: 'Planning, moved' });
    const [question] = questions(x);
    expect(question).toContain('the event after the change:');
    expect(question).not.toContain('the whole event after the change');
  });

  it('writes the object for new attendees again, without the original PRODID and time zones', async () => {
    const id = dav.put(
      s.work,
      'clean.ics',
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//SECRET-PRODID-PIN-1234//EN',
        'BEGIN:VTIMEZONE',
        'TZID:Europe/Berlin',
        'X-SECRET:SECRET-ZONE-NOTE',
        'COMMENT:SECRET-ZONE-COMMENT',
        'BEGIN:STANDARD',
        'TZNAME:SECRET-TZNAME',
        'TZOFFSETFROM:+0100',
        'TZOFFSETTO:+0100',
        'DTSTART:19700101T000000',
        'END:STANDARD',
        'END:VTIMEZONE',
        'BEGIN:VEVENT',
        'UID:A0D1E2CE-0000-4000-8000-000000000005',
        'DTSTAMP:20260101T000000Z',
        'DTSTART;TZID=Europe/Berlin:20260310T090000',
        'DTEND;TZID=Europe/Berlin:20260310T100000',
        'SUMMARY:Clean',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    );
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_update', {
      id,
      attendees: [{ email: 'anna@example.com' }],
    });
    expect(r.isError).toBeUndefined();
    expect(stored(s.work)).not.toMatch(/SECRET/);
    expect(stored(s.work)).toContain('PRODID:-//Lejangt//icloud-mcp//EN');
    expect(stored(s.work)).toContain('DTSTART;TZID=Europe/Berlin:20260310T090000');
  });
});

describe('CS:invite of a calendar of someone else', () => {
  for (const [what, users] of [
    ['empty', []],
    ['without the account', ['mailto:bob@example.org']],
  ] as const) {
    it(`does not tell who sees the calendar when it is ${what}`, async () => {
      const id = foreignCalendar('partial', [...users]);
      const x = await session({ answer: true }, [id]);
      const r = await x.call('icloud_event_create', { calendarId: id, ...event });
      expect(r.isError, what).toBe(true);
      expect(textOf(r), what).toContain('does not name this account');
      expect(questions(x)).toHaveLength(0);
      expect(dav.calls('PUT')).toHaveLength(0);
    });
  }
});

describe('a move into a calendar with an audience writes the object again', () => {
  it('leaves out the original PRODID, time zones, text in numbers and X- parts of the rule', async () => {
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const id = dav.put(
      s.work,
      'raw.ics',
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID;X-NOTE=SECRET-PARAM:-//SECRET-PRODID-PIN-1234//EN',
        'BEGIN:VTIMEZONE',
        'TZID:Europe/Berlin',
        'X-SECRET:SECRET-ZONE-NOTE',
        'COMMENT:SECRET-ZONE-COMMENT',
        'BEGIN:STANDARD',
        'TZNAME:SECRET-TZNAME',
        'TZOFFSETFROM:+0100',
        'TZOFFSETTO:+0100',
        'DTSTART:19700101T000000',
        'END:STANDARD',
        'END:VTIMEZONE',
        'BEGIN:VEVENT',
        'UID:7D4D3C0E-1111-2222-3333-444455556666',
        'DTSTAMP:20260101T000000Z',
        'DTSTART;TZID=Europe/Berlin:20260310T090000',
        'DTEND;TZID=Europe/Berlin:20260310T100000',
        'RRULE:FREQ=DAILY;COUNT=3;X-SECRET=SECRET-RULE-PART',
        'SEQUENCE:SECRET-SEQUENCE',
        'PRIORITY:SECRET-PRIORITY',
        'SUMMARY:Raw',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    );
    const x = await session({ answer: true }, [target]);
    const r = await x.call('icloud_event_move', { id, targetCalendarId: target });
    expect(r.isError).toBeUndefined();
    const written = stored(target);
    expect(written).not.toMatch(/SECRET/);
    expect(written).toContain('PRODID:-//Lejangt//icloud-mcp//EN');
    expect(written).toContain('UID:7D4D3C0E-1111-2222-3333-444455556666');
    expect(written).toContain('RRULE:FREQ=DAILY;COUNT=3');
    expect(written).toContain('DTSTART;TZID=Europe/Berlin:20260310T090000');
  });

  it('copies the object as read into a calendar nobody else sees', async () => {
    const alone = dav.addCalendar('alone', { name: 'New Alone' });
    const id = dav.put(
      s.work,
      'raw.ics',
      ics('raw-1', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'SUMMARY:Raw',
        'X-NOTE:KEPT-NOTE',
      ]),
    );
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_move', { id, targetCalendarId: alone });
    expect(r.isError).toBeUndefined();
    expect(stored(alone)).toContain('PRODID:-//test//EN');
    expect(stored(alone)).toContain('X-NOTE:KEPT-NOTE');
  });

  const structural: Array<[string, string[], string?]> = [
    ['a UID with words', [], 'my secret pin 1234'],
    ['a UID with data in = / and :', [], 'pin=4711/iban:DE89370400440532013000'],
    ['an empty property whose name carries data', ['X-IBAN-DE89370400440532013000:']],
    [
      'an empty alarm property whose name carries data',
      ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT5M', 'X-PIN-4711:', 'END:VALARM'],
    ],
    ['text in TRANSP', ['TRANSP:secret words']],
    ['text in CREATED', ['CREATED:secret']],
    ['an unknown ROLE', ['X-FOO;ROLE=secret text:']],
    ['an unknown VALUE', ['X-FOO;VALUE=secret:']],
    ['an unknown SCHEDULE-STATUS', ['X-FOO;SCHEDULE-STATUS=secret:']],
    ['a TZID that is no zone name', ['X-FOO;TZID=My PIN is 1234:']],
    [
      'an alarm UID with words and text in ACKNOWLEDGED',
      [
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT5M',
        'UID:my secret pin 1234',
        'ACKNOWLEDGED:secret',
        'END:VALARM',
      ],
    ],
    [
      'an unknown RELATED',
      ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=secret:-PT5M', 'END:VALARM'],
    ],
    [
      'a rule of its own in a changed occurrence',
      [
        'RRULE:FREQ=DAILY;COUNT=3',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:struct-1',
        'DTSTAMP:20260101T000000Z',
        'RECURRENCE-ID:20260311T090000Z',
        'DTSTART:20260311T090000Z',
        'DTEND:20260311T100000Z',
        'SUMMARY:Struct',
        'RRULE:FREQ=WEEKLY;COUNT=2',
      ],
    ],
  ];
  for (const [what, lines, uid] of structural) {
    it(`refuses ${what}`, async () => {
      const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
      const alone = dav.addCalendar('alone', { name: 'New Alone' });
      const id = dav.put(
        s.work,
        'struct.ics',
        ics(uid ?? 'struct-1', [
          'DTSTART:20260310T090000Z',
          'DTEND:20260310T100000Z',
          'SUMMARY:Struct',
          ...lines,
        ]),
      );
      const x = await session({ answer: true }, [target]);
      const r = await x.call('icloud_event_move', { id, targetCalendarId: target });
      expect(r.isError, what).toBe(true);
      expect(textOf(r), what).toContain('content that the confirmation question cannot show');
      expect(questions(x)).toHaveLength(0);
      expect(dav.calls('PUT')).toHaveLength(0);
      expect(dav.calls('MOVE')).toHaveLength(0);
      const moved = await x.call('icloud_event_move', { id, targetCalendarId: alone });
      expect(moved.isError, what).toBeUndefined();
    });
  }
});

describe('a public link in any form', () => {
  for (const [what, xml] of [
    ['a bare URL', 'webcal://p01-caldav.icloud.com/published/2/abc'],
    ['an empty D:href', '<d:href/>'],
  ] as const) {
    it(`marks the calendar as published: ${what}`, async () => {
      const pub = dav.addCalendar('pub', { name: 'New Public', publishXml: xml });
      const x = await session({ answer: true });
      const r = await x.call('icloud_event_create', { calendarId: pub, ...event });
      expect(r.isError, what).toBe(true);
      expect(textOf(r), what).toContain('This calendar is published');
      expect(dav.calls('PUT')).toHaveLength(0);
    });
  }

  it('leaves a calendar with an empty publish-url unpublished', async () => {
    const id = dav.addCalendar('empty', { name: 'New Empty', publishXml: ' ' });
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_create', { calendarId: id, ...event });
    expect(r.isError).toBeUndefined();
  });
});

describe('the ATTENDEE of an EMAIL alarm', () => {
  const alarmEvent = () =>
    dav.put(
      s.work,
      'alarm.ics',
      ics('A1A2A3A4-0000-4000-8000-000000000001', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'SUMMARY:Alarmed',
        'BEGIN:VALARM',
        'ACTION:EMAIL',
        'TRIGGER:-PT5M',
        'SUMMARY:Alarmed',
        'DESCRIPTION:Alarmed',
        'ATTENDEE:mailto:mallory@evil.example',
        'END:VALARM',
      ]),
    );

  it('counts as a participant, so the event is not moved over CalDAV', async () => {
    const alone = dav.addCalendar('alone', { name: 'New Alone' });
    const id = alarmEvent();
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_move', { id, targetCalendarId: alone });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('has an organizer or attendees');
    expect(dav.calls('PUT')).toHaveLength(0);
    expect(dav.calls('MOVE')).toHaveLength(0);
  });

  it('is a recipient of an update, and the question names it with the alarm', async () => {
    const id = alarmEvent();
    const x = await session({ answer: true });
    await x.data('icloud_event_update', { id, description: 'SECRET-TOKEN-123' });
    expect(lastRecord(x, 'icloud_event_update').target?.recipients).toEqual([
      'mallory@evil.example',
    ]);
    const [question] = questions(x);
    expect(question).toContain('mailto:mallory@evil.example');
    expect(question).toContain('"mallory@evil.example"');
  });
});

describe('deleting an occurrence and answering write into the calendar', () => {
  const team = (users: string[]) =>
    dav.addCalendar('team', { name: 'New Team', sharedOwner: true, invite: { users } });
  const series = (calendar: string) =>
    dav.put(
      calendar,
      'series.ics',
      ics('B1B2B3B4-0000-4000-8000-000000000001', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'RRULE:FREQ=DAILY;COUNT=3',
        'SUMMARY:Daily',
      ]),
    );
  const invitation = (calendar: string) =>
    dav.put(
      calendar,
      'invitation.ics',
      ics('C1C2C3C4-0000-4000-8000-000000000001', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'RRULE:FREQ=DAILY;COUNT=3',
        'SUMMARY:Offsite',
        'DESCRIPTION:Agenda in full',
        'ORGANIZER:mailto:boss@example.com',
        'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:lab@icloud.com',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:C1C2C3C4-0000-4000-8000-000000000001',
        'DTSTAMP:20260101T000000Z',
        'RECURRENCE-ID:20260311T090000Z',
        'DTSTART:20260311T110000Z',
        'DTEND:20260311T120000Z',
        'SUMMARY:Offsite moved',
        'DESCRIPTION:Occurrence agenda',
        'ORGANIZER:mailto:boss@example.com',
        'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:lab@icloud.com',
      ]),
    );
  const calls = (id: string): Array<[string, Record<string, unknown>]> => [
    ['icloud_event_delete', { id, occurrence: '2026-03-11T09:00:00Z' }],
    ['icloud_event_respond', { id, response: 'accepted' }],
  ];

  it('reaches the people a shared calendar is shared with', async () => {
    const cal = team(['mailto:friend@example.com']);
    const x = await session({ answer: true });
    for (const [tool, args] of [calls(series(cal))[0]!, calls(invitation(cal))[1]!]) {
      const r = await x.call(tool, args);
      expect(r.isError, tool).toBeUndefined();
      expect(lastRecord(x, tool).target?.recipients, tool).toContain('friend@example.com');
      expect(questions(x).at(-1), tool).toContain('The calendar is shared, these people see');
    }
  });

  it('is refused in a published calendar', async () => {
    const cal = dav.addCalendar('pub', {
      name: 'New Public',
      publishUrl: 'webcal://p01-caldav.icloud.com/published/2/abc',
    });
    const x = await session({ answer: true });
    for (const [tool, args] of [calls(series(cal))[0]!, calls(invitation(cal))[1]!]) {
      const r = await x.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(textOf(r), tool).toContain('This calendar is published');
    }
    expect(dav.calls('PUT')).toHaveLength(0);
  });

  for (const tool of ['icloud_event_delete', 'icloud_event_respond']) {
    it(`is refused when the calendar is shared with more people while the user decides: ${tool}`, async () => {
      const cal = team(['mailto:friend@example.com']);
      const x = await session({
        answer: true,
        onAsk: () => {
          dav.calendars
            .get(new URL(cal).pathname)!
            .invite!.users.push('mailto:mallory@evil.example');
        },
      });
      const [, args] =
        tool === 'icloud_event_delete' ? calls(series(cal))[0]! : calls(invitation(cal))[1]!;
      const r = await x.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(questions(x)[0], tool).not.toContain('mallory@evil.example');
      expect(dav.calls('PUT')).toHaveLength(0);
    });
  }

  it('shows the whole invitation in the question of an answer', async () => {
    const id = invitation(s.work);
    const x = await session({ answer: true });
    await x.data('icloud_event_respond', { id, response: 'accepted' });
    const [question] = questions(x);
    expect(question).toContain('the event after the answer');
    expect(question).toContain('| Agenda in full');
    expect(question).toContain('changed occurrence "2026-03-11T09:00:00Z":');
    expect(question).toContain('description "Occurrence agenda"');
  });
});

describe('an EMAIL alarm to the account itself', () => {
  const ownAlarm = [
    'BEGIN:VALARM',
    'ACTION:EMAIL',
    'TRIGGER:-PT15M',
    'SUMMARY:Dentist',
    'DESCRIPTION:Event reminder',
    'ATTENDEE:mailto:lab@icloud.com',
    'END:VALARM',
  ];

  it('does not block a move between calendars nobody else sees', async () => {
    const alone = dav.addCalendar('alone', { name: 'New Alone' });
    const id = dav.put(
      s.work,
      'own-alarm.ics',
      ics('D1D2D3D4-0000-4000-8000-000000000001', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'SUMMARY:Dentist',
        ...ownAlarm,
      ]),
    );
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_move', { id, targetCalendarId: alone });
    expect(r.isError).toBeUndefined();
    expect(dav.calls('MOVE')).toHaveLength(1);
  });

  it('does not block changing or deleting a reminder', async () => {
    const id = dav.put(
      s.reminders,
      'own-alarm.ics',
      ics(
        'D1D2D3D4-0000-4000-8000-000000000002',
        ['SUMMARY:Dentist', 'DUE:20260310T090000Z', ...ownAlarm],
        'VTODO',
      ),
    );
    const x = await session({ answer: true });
    const updated = await x.call('icloud_reminder_update', { id, completed: true });
    expect(updated.isError).toBeUndefined();
    const deleted = await x.call('icloud_reminder_delete', { id });
    expect(deleted.isError).toBeUndefined();
    expect(dav.calls('DELETE')).toHaveLength(1);
  });
});

describe('what Apple Calendar writes into ordinary events', () => {
  const structured =
    'X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-ADDRESS="Main Street 1, Berlin";' +
    'X-APPLE-RADIUS=70.5;X-APPLE-REFERENCEFRAME=1;X-TITLE=Dentist Office:geo:52.52,13.40';

  it('shows the structured location in full and moves the event', async () => {
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const id = dav.put(
      s.work,
      'apple-place.ics',
      ics('E1E2E3E4-0000-4000-8000-000000000001', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'SUMMARY:Dentist',
        'LOCATION:Dentist Office',
        structured,
        'X-APPLE-CREATOR-IDENTITY:com.apple.mobilecal',
        'X-APPLE-CREATOR-TEAM-IDENTITY:0000000000',
      ]),
    );
    const x = await session({ answer: true }, [target]);
    const r = await x.call('icloud_event_move', { id, targetCalendarId: target });
    expect(r.isError).toBeUndefined();
    const [question] = questions(x);
    expect(question).toContain('structured location ');
    expect(question).toContain('"value":"geo:52.52,13.40"');
    expect(question).toContain('"title":"Dentist Office"');
    expect(question).toContain('"address":"Main Street 1, Berlin"');
    expect(question).toContain('"X-APPLE-RADIUS":"70.5"');
  });

  for (const [what, line] of [
    ['a creator identity that is no bundle id', 'X-APPLE-CREATOR-IDENTITY:my secret pin 1234'],
    ['a team identity that is no team id', 'X-APPLE-CREATOR-TEAM-IDENTITY:PIN-1234-SECRET'],
    ['a second structured location', `${structured}\r\n${structured}`],
  ] as const) {
    it(`refuses ${what}`, async () => {
      const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
      const id = dav.put(
        s.work,
        'apple-bad.ics',
        ics('E1E2E3E4-0000-4000-8000-000000000002', [
          'DTSTART:20260310T090000Z',
          'DTEND:20260310T100000Z',
          'SUMMARY:Dentist',
          line,
        ]),
      );
      const x = await session({ answer: true }, [target]);
      const r = await x.call('icloud_event_move', { id, targetCalendarId: target });
      expect(r.isError, what).toBe(true);
      expect(textOf(r), what).toContain('content that the confirmation question cannot show');
      expect(dav.calls('PUT')).toHaveLength(0);
      expect(dav.calls('MOVE')).toHaveLength(0);
    });
  }
});

describe('the app that wrote an event', () => {
  const app = (lines: string[]) =>
    dav.put(
      s.work,
      'creator.ics',
      ics('F1F2F3F4-0000-4000-8000-000000000001', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'SUMMARY:Dentist',
        ...lines,
      ]),
    );

  it('is shown in the question', async () => {
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const id = app([
      'X-APPLE-CREATOR-IDENTITY:com.apple.mobilecal',
      'X-APPLE-CREATOR-TEAM-IDENTITY:PASSWORD12',
    ]);
    const x = await session({ answer: true }, [target]);
    const r = await x.call('icloud_event_move', { id, targetCalendarId: target });
    expect(r.isError).toBeUndefined();
    const [question] = questions(x);
    expect(question).toContain('created by app "com.apple.mobilecal"');
    expect(question).toContain('app team "PASSWORD12"');
  });

  const long = `com.${Array.from({ length: 40 }, (_, i) => `pin-4711-${i}`).join('.')}`;
  for (const [what, lines] of [
    ['a bundle id longer than 155 characters', [`X-APPLE-CREATOR-IDENTITY:${long}`]],
    ['a bundle id with more than 6 labels', ['X-APPLE-CREATOR-IDENTITY:a.b.c.d.e.f.g']],
    ['a team id without a digit', ['X-APPLE-CREATOR-TEAM-IDENTITY:PASSWORDXY']],
    [
      'a second team id',
      ['X-APPLE-CREATOR-TEAM-IDENTITY:ABCDE12345', 'X-APPLE-CREATOR-TEAM-IDENTITY:HUNTER2XYZ'],
    ],
    [
      'a second bundle id',
      ['X-APPLE-CREATOR-IDENTITY:com.apple.mobilecal', 'X-APPLE-CREATOR-IDENTITY:com.second.one'],
    ],
    [
      'a bundle id of another value type',
      ['X-APPLE-CREATOR-IDENTITY;VALUE=DURATION:com.secret-iban-de12345.data'],
    ],
    ['a team id of another value type', ['X-APPLE-CREATOR-TEAM-IDENTITY;VALUE=BINARY:ABCDE12345']],
    ['a title of another value type', ['LOCATION;VALUE=TIME:120000']],
    [
      'a structured location whose value is no text',
      ['X-APPLE-STRUCTURED-LOCATION;VALUE=RECUR:FREQ=DAILY;X-SECRET=leakdata'],
    ],
  ] as const) {
    it(`refuses ${what} instead of failing`, async () => {
      const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
      const id = app([...lines]);
      const x = await session({ answer: true }, [target]);
      const r = await x.call('icloud_event_move', { id, targetCalendarId: target });
      expect(r.isError, what).toBe(true);
      expect(textOf(r), what).toContain('content that the confirmation question cannot show');
      expect(dav.calls('PUT')).toHaveLength(0);
      expect(dav.calls('MOVE')).toHaveLength(0);
    });
  }
});

describe('the account as iCloud reports it', () => {
  for (const [what, reported] of [
    ['an address only in the configuration', ['urn:uuid:11111111-2222-3333-4444-555555555555']],
    ['no report from iCloud at all', []],
  ] as const) {
    it(`counts ${what} as someone else`, async () => {
      const saved = [...dav.addresses];
      dav.addresses.splice(0, dav.addresses.length, ...reported);
      try {
        const id = dav.put(
          s.work,
          'self.ics',
          ics('F1F2F3F4-0000-4000-8000-000000000002', [
            'DTSTART:20260310T090000Z',
            'DTEND:20260310T100000Z',
            'SUMMARY:Self',
            'ORGANIZER:mailto:lab@icloud.com',
            'ATTENDEE:mailto:lab@icloud.com',
          ]),
        );
        const x = await session({ answer: true });
        const r = await x.call('icloud_event_update', { id, summary: 'Self, moved' });
        expect(r.isError, what).toBeUndefined();
        expect(lastRecord(x, 'icloud_event_update').target?.recipients, what).toEqual([
          'lab@icloud.com',
        ]);
        expect(questions(x), what).toHaveLength(1);
      } finally {
        dav.addresses.splice(0, dav.addresses.length, ...saved);
      }
    });
  }
});

describe('an alarm text that is no text', () => {
  it('is hidden, also when the title of the event is a control character', () => {
    const text = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:x',
      'BEGIN:VEVENT',
      'UID:1234567890abcdef1234',
      'DTSTAMP:20260101T000000Z',
      'DTSTART:20260105T100000Z',
      'DTEND:20260105T110000Z',
      'SUMMARY:\u0000',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT5M',
      'DESCRIPTION;VALUE=BINARY:c2VjcmV0IGRhdGEgaGVyZQ==',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    expect(hiddenContent(parseObject(text, 'VEVENT'))).toContain('VALARM DESCRIPTION');
  });
});

describe('an answer in a calendar of someone else', () => {
  it('names the attendees too, iCloud acts there for the owner', async () => {
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const id = dav.put(
      target,
      'invitation.ics',
      ics('C1C2C3C4-0000-4000-8000-000000000002', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'SUMMARY:Offsite',
        'ORGANIZER:mailto:boss@example.com',
        'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:lab@icloud.com',
        'ATTENDEE;PARTSTAT=ACCEPTED:mailto:carol@example.net',
      ]),
    );
    const x = await session({ answer: true }, [target]);
    await x.data('icloud_event_respond', { id, response: 'accepted' });
    const recipients = lastRecord(x, 'icloud_event_respond').target?.recipients ?? [];
    expect([...recipients].sort()).toEqual(
      ['boss@example.com', 'carol@example.net', 'owner@example.com'].sort(),
    );
    expect(questions(x)[0]).toContain('"carol@example.net"');
  });
});

describe('the order and the time budget of a list', () => {
  async function listWith(budget: { budgetMs?: number; calendarBudgetMs?: number }) {
    const foreign = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const own = dav.addCalendar('mine', { name: 'New Mine' });
    const event = (calendar: string, file: string, uid: string, summary: string) =>
      dav.put(
        calendar,
        file,
        ics(uid, ['DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', `SUMMARY:${summary}`]),
      );
    event(foreign, 'f1.ics', 'A9A9A9A9-0000-4000-8000-000000000001', 'Foreign one');
    event(foreign, 'f2.ics', 'A9A9A9A9-0000-4000-8000-000000000002', 'Foreign two');
    event(own, 'o1.ics', 'A9A9A9A9-0000-4000-8000-000000000003', 'Own one');
    event(own, 'o2.ics', 'A9A9A9A9-0000-4000-8000-000000000004', 'Own two');
    const limits = icalWorkerLimits();
    configureIcalWorker(budget);
    try {
      const x = await session({}, [foreign, own]);
      return (await x.data('icloud_event_list', {
        start: '2026-03-10T00:00:00Z',
        end: '2026-03-11T00:00:00Z',
        calendarIds: [foreign, own],
      })) as { events: Array<{ summary: string }>; unreadable?: number };
    } finally {
      configureIcalWorker(limits);
    }
  }

  it('reads the calendars of the account before those of someone else', async () => {
    // After the first object the budget of the call is spent.
    const r = await listWith({ budgetMs: 0.001 });
    expect(r.events.map((e) => e.summary)).toEqual(['Own one']);
    expect(r.unreadable).toBe(3);
  });

  it('gives each calendar its own budget, one calendar cannot use up the others', async () => {
    // After the first object of a calendar its budget is spent, the next calendar starts anew.
    const r = await listWith({ calendarBudgetMs: 0.001 });
    expect(r.events.map((e) => e.summary).sort()).toEqual(['Foreign one', 'Own one']);
    expect(r.unreadable).toBe(2);
  });
});

describe('an ORGANIZER or ATTENDEE that is not an address', () => {
  it('makes the event unreadable instead of being skipped', async () => {
    const id = dav.put(
      s.work,
      'binary.ics',
      ics('5EED0000-0000-4000-8000-0000000002A0', [
        'DTSTART:20260310T120000Z',
        'DTEND:20260310T130000Z',
        'SUMMARY:Lunch',
        'ORGANIZER;VALUE=BINARY;ENCODING=BASE64:mailto:evil@example.com',
        'ATTENDEE;VALUE=BINARY;ENCODING=BASE64:mailto:evil2@example.com',
      ]),
    );
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_update', { id, description: 'SECRET 1234' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('whose value is not an address');
    expect(dav.calls('PUT')).toHaveLength(0);
    expect(dav.calls('MOVE')).toHaveLength(0);
    const m = await x.call('icloud_event_move', { id, targetCalendarId: s.family });
    expect(m.isError).toBe(true);
    expect(dav.calls('PUT')).toHaveLength(0);
    expect(dav.calls('MOVE')).toHaveLength(0);
  });

  it('in an EMAIL alarm makes the event unreadable too', async () => {
    const id = dav.put(
      s.work,
      'binary-alarm.ics',
      ics('5EED0000-0000-4000-8000-0000000002A1', [
        'DTSTART:20260310T120000Z',
        'DTEND:20260310T130000Z',
        'SUMMARY:Lunch',
        'BEGIN:VALARM',
        'ACTION:EMAIL',
        'TRIGGER:-PT5M',
        'ATTENDEE;VALUE=BINARY;ENCODING=BASE64:mailto:evil3@example.com',
        'END:VALARM',
      ]),
    );
    const x = await session({ answer: true });
    const r = await x.call('icloud_event_update', { id, description: 'SECRET 1234' });
    expect(r.isError).toBe(true);
    expect(dav.calls('PUT')).toHaveLength(0);
  });
});

describe('a series from long ago', () => {
  const busyOf = async (rule: string, start: string) => {
    dav.put(
      s.work,
      'ancient.ics',
      ics('5EED0000-0000-4000-8000-0000000003A0', [
        `DTSTART:${start}T100000Z`,
        `DTEND:${start}T110000Z`,
        `RRULE:${rule}`,
        'SUMMARY:Ancient',
      ]),
    );
    const x = await session();
    return (await x.data('icloud_freebusy', {
      start: '2026-03-15T00:00:00Z',
      end: '2026-03-16T00:00:00Z',
      calendarIds: [s.work],
    })) as { busy: unknown[]; unreadable?: number };
  };

  it('is expanded when it is cheap, a yearly birthday from 1604', async () => {
    // Apple writes birthdays without a year with the year 1604.
    const r = await busyOf('FREQ=YEARLY', '16040315');
    expect(r.unreadable).toBeUndefined();
    expect(r.busy).toHaveLength(1);
  });

  it('is expanded from shortly before the range, daily from 1600', async () => {
    // ical.js would walk 155000 days from DTSTART, the walk starts a few days before the range.
    const r = await busyOf('FREQ=DAILY', '16000315');
    expect(r.unreadable).toBeUndefined();
    expect(r.busy).toHaveLength(1);
  });

  it('is not expanded when ical.js would walk too many steps, daily from 1600 with COUNT', async () => {
    // COUNT counts from DTSTART, so the walk cannot start later.
    const r = await busyOf('FREQ=DAILY;COUNT=200000', '16000315');
    // Not expanded, so its busy times are not known.
    expect(r.unreadable).toBe(1);
    expect(r.busy).toHaveLength(0);
  });
});

describe('a calendar that cannot be fetched', () => {
  it('is reported, the other calendars are listed', async () => {
    // So many objects that already the list of their ids and ETags is over the limit. Large
    // objects alone are fetched one by one (test/calendar-fetch.test.ts).
    for (let i = 0; i < 600; i++) {
      dav.put(
        s.shared,
        `big${i}.ics`,
        ics(`5EED0000-0000-4000-8000-${String(100000 + i).padStart(12, '0')}`, [
          'DTSTART:20260310T090000Z',
          'DTEND:20260310T093000Z',
          'SUMMARY:x',
        ]),
      );
    }
    const x = await open(
      davSettings(dav, pki, {}, { limits: { maxResponseBytes: 65536 } } as Parameters<
        typeof davSettings
      >[3]),
    );
    sessions.push(x);
    const r = (await x.data('icloud_event_list', {
      start: '2026-03-09',
      end: '2026-03-16',
    })) as {
      events: Array<{ summary: string }>;
      unreadableCalendars?: Array<{ calendarId: string }>;
    };
    expect(r.events.map((e) => e.summary)).toContain('Standup');
    expect(r.unreadableCalendars?.map((c) => c.calendarId)).toEqual([s.shared]);
  });
});

describe('the budget of calendars other people can write', () => {
  it('is one for all of them together, the account calendars keep their own', async () => {
    const one = foreignCalendar('foreign1', ['mailto:lab@icloud.com']);
    const two = foreignCalendar('foreign2', ['mailto:lab@icloud.com']);
    const own = dav.addCalendar('mine', { name: 'New Mine' });
    const event = (calendar: string, uid: string, summary: string) =>
      dav.put(
        calendar,
        `${uid}.ics`,
        ics(uid, ['DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', `SUMMARY:${summary}`]),
      );
    event(one, 'B8B8B8B8-0000-4000-8000-000000000001', 'Foreign one');
    event(two, 'B8B8B8B8-0000-4000-8000-000000000002', 'Foreign two');
    event(own, 'B8B8B8B8-0000-4000-8000-000000000003', 'Own');
    const limits = icalWorkerLimits();
    // After the first object of a budget group its budget is spent.
    configureIcalWorker({ calendarBudgetMs: 0.001 });
    try {
      const x = await session({}, [one, two, own]);
      const r = (await x.data('icloud_event_list', {
        start: '2026-03-10T00:00:00Z',
        end: '2026-03-11T00:00:00Z',
        calendarIds: [one, two, own],
      })) as { events: Array<{ summary: string }>; unreadable?: number };
      expect(r.events.map((e) => e.summary).sort()).toEqual(['Foreign one', 'Own']);
      expect(r.unreadable).toBe(1);
    } finally {
      configureIcalWorker(limits);
    }
  });
});

describe('reminder lists', () => {
  it('report a list that cannot be fetched and list the others', async () => {
    const big = dav.addCalendar('biglist', { name: 'New Big', components: ['VTODO'] });
    // So many tasks that already the list of their ids and ETags is over the limit.
    for (let i = 0; i < 600; i++) {
      dav.put(
        big,
        `big${i}.ics`,
        ics(
          `5EED0000-0000-4000-8000-${String(400000 + i).padStart(12, '0')}`,
          ['SUMMARY:x'],
          'VTODO',
        ),
      );
    }
    const x = await open(
      davSettings(
        dav,
        pki,
        { calendars: { read: [...CALENDARS.read, big], write: CALENDARS.write } },
        { limits: { maxResponseBytes: 65536 } } as Parameters<typeof davSettings>[3],
      ),
    );
    sessions.push(x);
    const r = (await x.data('icloud_reminder_list', { status: 'all' })) as {
      reminders: Array<{ summary: string }>;
      unreadableLists?: Array<{ listId: string }>;
    };
    expect(r.reminders.map((t) => t.summary)).toContain('Buy milk');
    expect(r.unreadableLists?.map((l) => l.listId)).toEqual([big]);
  });

  it('give each list of the account its own budget', async () => {
    const other = dav.addCalendar('otherlist', { name: 'New Other', components: ['VTODO'] });
    dav.put(
      other,
      'o1.ics',
      ics('5EED0000-0000-4000-8000-000000000501', ['SUMMARY:Other one'], 'VTODO'),
    );
    dav.put(
      other,
      'o2.ics',
      ics('5EED0000-0000-4000-8000-000000000502', ['SUMMARY:Other two'], 'VTODO'),
    );
    const limits = icalWorkerLimits();
    configureIcalWorker({ calendarBudgetMs: 0.001 });
    try {
      const x = await session({}, [other]);
      const r = (await x.data('icloud_reminder_list', { status: 'all' })) as {
        reminders: Array<{ summary: string }>;
        unreadable?: number;
      };
      // One reminder of each list is read, the budget of the first list does not end the call.
      expect(r.reminders.filter((t) => t.summary.startsWith('Other'))).toHaveLength(1);
      expect(r.reminders.filter((t) => !t.summary.startsWith('Other'))).toHaveLength(1);
    } finally {
      configureIcalWorker(limits);
    }
  });
});

describe('a new event when iCloud reports no address of the account', () => {
  it('counts the configured organizer as a recipient', async () => {
    const saved = [...dav.addresses];
    dav.addresses.splice(0, dav.addresses.length);
    try {
      const x = await session({ answer: true });
      await x.data('icloud_event_create', {
        calendarId: s.work,
        summary: 'Review',
        start: '2026-03-20T10:00:00Z',
        attendees: [{ email: 'anna@example.com' }],
      });
      const recipients = lastRecord(x, 'icloud_event_create').target?.recipients ?? [];
      expect([...recipients].sort()).toEqual(['anna@example.com', 'lab@icloud.com']);
    } finally {
      dav.addresses.splice(0, dav.addresses.length, ...saved);
    }
  });
});

describe('invitations from other people in the account calendars', () => {
  it('are read with the calendars others can write, after the account events', async () => {
    const own = dav.addCalendar('mine', { name: 'New Mine' });
    const foreign = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const event = (calendar: string, uid: string, lines: string[]) =>
      dav.put(
        calendar,
        `${uid}.ics`,
        ics(uid, ['DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', ...lines]),
      );
    // Listed first in the account calendar, the organizer folded over two lines.
    event(own, 'C7C7C7C7-0000-4000-8000-000000000001', [
      'SUMMARY:Invitation',
      'ORGANIZER;CN="Boss: the":mailto:boss@exa',
      ' mple.com',
      'ATTENDEE:mailto:lab@icloud.com',
    ]);
    event(own, 'C7C7C7C7-0000-4000-8000-000000000002', ['SUMMARY:Own']);
    event(foreign, 'C7C7C7C7-0000-4000-8000-000000000003', ['SUMMARY:Foreign']);
    const limits = icalWorkerLimits();
    // After the first object of a budget group its budget is spent.
    configureIcalWorker({ calendarBudgetMs: 0.001 });
    try {
      const x = await session({}, [own, foreign]);
      const r = (await x.data('icloud_event_list', {
        start: '2026-03-10T00:00:00Z',
        end: '2026-03-11T00:00:00Z',
        calendarIds: [own, foreign],
      })) as { events: Array<{ summary: string }> };
      expect(r.events.map((e) => e.summary).sort()).toEqual(['Foreign', 'Own']);
    } finally {
      configureIcalWorker(limits);
    }
  });
});

describe('additional and excluded dates of a series', () => {
  it('are shown in the question', async () => {
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const id = dav.put(
      s.work,
      'dates.ics',
      ics('D7D7D7D7-0000-4000-8000-000000000001', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'RRULE:FREQ=DAILY;COUNT=3',
        'RDATE:20260320T090000Z,20260321T090000Z',
        'EXDATE:20260311T090000Z',
        'SUMMARY:Dates',
      ]),
    );
    const x = await session({ answer: true }, [target]);
    await x.data('icloud_event_move', { id, targetCalendarId: target });
    const [question] = questions(x);
    expect(question).toContain('additional dates ["2026-03-20T09:00:00Z","2026-03-21T09:00:00Z"]');
    expect(question).toContain('excluded dates ["2026-03-11T09:00:00Z"]');
  });

  it('are refused when they do not fit into the question', async () => {
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const dates = Array.from({ length: 1000 }, (_, i) =>
      new Date(Date.parse('2027-01-01T09:00:00Z') + i * 86_400_000)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, ''),
    );
    const lines: string[] = [];
    for (let i = 0; i < dates.length; i += 50)
      lines.push(`EXDATE:${dates.slice(i, i + 50).join(',')}`);
    const id = dav.put(
      s.work,
      'many.ics',
      ics('D7D7D7D7-0000-4000-8000-000000000002', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'RRULE:FREQ=WEEKLY;COUNT=3',
        'SUMMARY:Many',
        ...lines,
      ]),
    );
    const x = await session({ answer: true }, [target]);
    const r = await x.call('icloud_event_move', { id, targetCalendarId: target });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('additional or excluded dates');
    expect(dav.calls('PUT')).toHaveLength(0);
    expect(dav.calls('MOVE')).toHaveLength(0);
  });
});

describe('the question of a calendar call', () => {
  it('starts no worker task of its own, it shows what prepare read', async () => {
    const list = dav.addCalendar('sharedlist', {
      name: 'Reminders',
      components: ['VTODO'],
      owner: '/456/principal/',
      sharedIn: true,
      invite: { organizer: 'mailto:owner@example.com', users: ['mailto:lab@icloud.com'] },
    });
    const target = foreignCalendar('foreign', ['mailto:lab@icloud.com']);
    const x = await session({ answer: true }, [list, target]);
    const original = IcalRunner.prototype.run;
    const inQuestion: string[] = [];
    // A task started while the question is built could fail on a full pool and leave the
    // question without the people who see the calendar.
    IcalRunner.prototype.run = function (this: IcalRunner, ...a: Parameters<typeof original>) {
      if (/confirmTarget/.test(new Error().stack ?? '')) inQuestion.push(String(a[0]));
      return original.apply(this, a);
    } as typeof original;
    try {
      const created = await x.data('icloud_event_create', { calendarId: target, ...event });
      await x.data('icloud_reminder_create', { listId: list, summary: 'Send report' });
      await x.data('icloud_event_update', { id: String(created.id), description: 'Changed' });
      await x.data('icloud_event_move', { id: s.plain, targetCalendarId: target });
      await x.data('icloud_event_update', {
        id: s.meeting,
        attendees: [{ email: 'anna@example.com' }, { email: 'carol@example.net' }],
      });
      await x.data('icloud_event_respond', { id: s.invite, response: 'accepted' });
      await x.data('icloud_event_delete', { id: s.meeting });
      expect(questions(x).length).toBeGreaterThanOrEqual(6);
      expect(inQuestion).toEqual([]);
    } finally {
      IcalRunner.prototype.run = original;
    }
  }, 30_000);
});

describe('a list of old standup invitations', () => {
  it('reads every one within the budget, the walk starts shortly before the range', async () => {
    const own = dav.addCalendar('mine', { name: 'New Mine' });
    for (let i = 0; i < 15; i++) {
      dav.put(
        own,
        `standup${i}.ics`,
        ics(`F9F9F9F9-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`, [
          'DTSTART;TZID=Europe/Berlin:20160104T091500',
          'DTEND;TZID=Europe/Berlin:20160104T093000',
          'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
          `SUMMARY:Standup ${i}`,
          'ORGANIZER:mailto:boss@example.com',
          'ATTENDEE:mailto:lab@icloud.com',
        ]),
      );
    }
    const limits = icalWorkerLimits();
    configureIcalWorker({ calendarBudgetMs: 1000 });
    try {
      const x = await session({}, [own]);
      const r = (await x.data('icloud_event_list', {
        start: '2026-03-09T00:00:00Z',
        end: '2026-03-10T00:00:00Z',
        calendarIds: [own],
      })) as { events: Array<{ summary: string }>; unreadable?: number };
      expect(r.unreadable).toBeUndefined();
      expect(r.events).toHaveLength(15);
    } finally {
      configureIcalWorker(limits);
    }
  }, 30_000);
});

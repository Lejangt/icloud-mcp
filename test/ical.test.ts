import ICAL from 'ical.js';
import { describe, expect, it } from 'vitest';
import {
  buildEvent,
  buildTodo,
  deleteOccurrence,
  describeEvent,
  describeTodo,
  expandEvent,
  normalizeRrule,
  parseObject,
  parseWhen,
  respondToEvent,
  updateEvent,
  updateTodo,
} from '../src/icloud/ical.js';
import {
  buildVTimezone,
  formatInZone,
  instantOfLocal,
  offsetMinutes,
} from '../src/icloud/timezone.js';

const NOW = new Date('2026-01-05T12:00:00Z');
const ME = { addresses: ['jane@icloud.com'], name: 'Jane' };

const unfold = (text: string) => text.replace(/\r\n[ \t]/g, '');
const ms = (iso: string) => Date.parse(iso);

describe('time zones from Intl', () => {
  it('converts local times across the Europe/Berlin switches', () => {
    expect(offsetMinutes(ms('2026-03-28T12:00:00Z'), 'Europe/Berlin')).toBe(60);
    expect(offsetMinutes(ms('2026-03-30T12:00:00Z'), 'Europe/Berlin')).toBe(120);
    expect(offsetMinutes(ms('2026-10-24T12:00:00Z'), 'Europe/Berlin')).toBe(120);
    expect(offsetMinutes(ms('2026-10-26T12:00:00Z'), 'Europe/Berlin')).toBe(60);
    const f = (day: number, hour: number) => ({
      year: 2026,
      month: 3,
      day,
      hour,
      minute: 0,
      second: 0,
    });
    expect(new Date(instantOfLocal(f(28, 10), 'Europe/Berlin')).toISOString()).toBe(
      '2026-03-28T09:00:00.000Z',
    );
    expect(new Date(instantOfLocal(f(30, 10), 'Europe/Berlin')).toISOString()).toBe(
      '2026-03-30T08:00:00.000Z',
    );
    // 02:30 on 2026-03-29 does not exist, the offset from before the gap applies.
    const gap = { ...f(29, 2), minute: 30 };
    expect(new Date(instantOfLocal(gap, 'Europe/Berlin')).toISOString()).toBe(
      '2026-03-29T01:30:00.000Z',
    );
    // 02:30 on 2026-10-25 happens twice, the first one (still summer time) wins.
    const twice = { year: 2026, month: 10, day: 25, hour: 2, minute: 30, second: 0 };
    expect(new Date(instantOfLocal(twice, 'Europe/Berlin')).toISOString()).toBe(
      '2026-10-25T00:30:00.000Z',
    );
    expect(formatInZone(ms('2026-03-29T01:00:00Z'), 'Europe/Berlin')).toBe(
      '2026-03-29T03:00:00+02:00',
    );
  });

  it('generates a VTIMEZONE with the yearly rules of Europe/Berlin', () => {
    const vtz = unfold(buildVTimezone('Europe/Berlin', 2025, 2027));
    expect(vtz).toContain('TZID:Europe/Berlin');
    expect(vtz).toMatch(
      /BEGIN:DAYLIGHT[\s\S]*TZOFFSETFROM:\+0100\r\nTZOFFSETTO:\+0200\r\nDTSTART:20250330T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU\r\nEND:DAYLIGHT/,
    );
    expect(vtz).toMatch(
      /BEGIN:STANDARD[\s\S]*TZOFFSETFROM:\+0200\r\nTZOFFSETTO:\+0100\r\nDTSTART:20251026T030000\r\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU\r\nEND:STANDARD/,
    );
  });

  it('gives ical.js the same offsets as Intl on both sides of both switches', () => {
    const comp = ICAL.Component.fromString(buildVTimezone('Europe/Berlin', 2025, 2027));
    const zone = new ICAL.Timezone({ component: comp, tzid: 'Europe/Berlin' });
    const probes = [
      '2026-03-28T10:00:00Z',
      '2026-03-29T00:59:00Z',
      '2026-03-29T01:01:00Z',
      '2026-07-01T10:00:00Z',
      '2026-10-24T23:00:00Z',
      '2026-10-25T03:00:00Z',
      '2026-12-24T10:00:00Z',
      '2027-03-28T00:59:00Z',
      '2027-03-28T01:01:00Z',
    ];
    for (const iso of probes) {
      const t = ICAL.Time.fromJSDate(new Date(iso), true).convertToZone(zone);
      expect(t.utcOffset() / 60, iso).toBe(offsetMinutes(ms(iso), 'Europe/Berlin'));
    }
  });

  it('lists the changes explicitly when they follow no yearly rule, and one observance without DST', () => {
    const tokyo = unfold(buildVTimezone('Asia/Tokyo', 2026, 2027));
    expect(tokyo).toContain('TZOFFSETTO:+0900');
    expect(tokyo).not.toContain('DAYLIGHT');
    const comp = ICAL.Component.fromString(buildVTimezone('America/New_York', 2026, 2028));
    const zone = new ICAL.Timezone({ component: comp, tzid: 'America/New_York' });
    const t = ICAL.Time.fromJSDate(new Date('2027-07-01T12:00:00Z'), true).convertToZone(zone);
    expect(t.utcOffset() / 3600).toBe(-4);
  });
});

describe('parseWhen', () => {
  it('reads dates, offsets and local times with a zone', () => {
    expect(parseWhen('2026-03-28')).toEqual({ kind: 'date', year: 2026, month: 3, day: 28 });
    expect(parseWhen('2026-03-28T10:00:00+01:00')).toMatchObject({
      kind: 'utc',
      ms: ms('2026-03-28T09:00:00Z'),
    });
    expect(parseWhen('2026-03-28T10:00', 'Europe/Berlin')).toMatchObject({
      kind: 'zoned',
      zone: 'Europe/Berlin',
      ms: ms('2026-03-28T09:00:00Z'),
    });
    expect(parseWhen('2026-03-28T10:00:00Z', 'Europe/Berlin')).toMatchObject({
      kind: 'zoned',
      fields: { hour: 11 },
    });
  });

  it('refuses a local time without zone, bad dates and unknown zones', () => {
    expect(() => parseWhen('2026-03-28T10:00:00')).toThrow(/no UTC offset/);
    expect(() => parseWhen('2026-02-30')).toThrow(/valid calendar date/);
    expect(() => parseWhen('tomorrow')).toThrow(/ISO 8601/);
    expect(() => parseWhen('2026-03-28T10:00', 'Mars/Base')).toThrow(/IANA/);
    expect(() => parseWhen('2026-03-28T10:00', '+02:00')).toThrow(/IANA/);
  });
});

describe('normalizeRrule', () => {
  const start = parseWhen('2026-03-30T10:00', 'Europe/Berlin');
  it('accepts and normalizes common rules', () => {
    expect(normalizeRrule('RRULE:FREQ=WEEKLY;BYDAY=mo,we;COUNT=10', start)).toBe(
      'FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10',
    );
    expect(normalizeRrule('FREQ=MONTHLY;BYDAY=-1FR', start)).toBe('FREQ=MONTHLY;BYDAY=-1FR');
  });
  it('turns UNTIL into UTC for a zoned start and into a date for an all day start', () => {
    expect(normalizeRrule('FREQ=DAILY;UNTIL=2026-12-31', start)).toBe(
      'FREQ=DAILY;UNTIL=20261231T225959Z',
    );
    expect(normalizeRrule('FREQ=DAILY;UNTIL=20261231T000000Z', parseWhen('2026-03-30'))).toBe(
      'FREQ=DAILY;UNTIL=20261231',
    );
  });
  it('refuses unsupported or broken rules', () => {
    for (const bad of [
      'FREQ=HOURLY',
      'FREQ=DAILY;COUNT=0',
      'FREQ=DAILY;COUNT=5;UNTIL=20270101',
      'FREQ=WEEKLY;BYDAY=XX',
      'FREQ=DAILY;BYHOUR=3',
      'INTERVAL=2',
      'FREQ=DAILY;INTERVAL=0',
      'FREQ=MONTHLY;BYMONTHDAY=32',
      '',
    ]) {
      expect(() => normalizeRrule(bad, start), bad).toThrow();
    }
  });
});

function weekly() {
  return buildEvent(
    {
      summary: 'Standup',
      start: '2026-03-23T10:00:00',
      timeZone: 'Europe/Berlin',
      end: '2026-03-23T10:30:00',
      recurrence: 'FREQ=WEEKLY;BYDAY=MO',
      location: 'Room 1',
      alarms: [{ minutesBefore: 15 }],
    },
    ME,
    NOW,
    'UID-WEEKLY',
  ).text;
}

describe('events', () => {
  it('writes a zoned event with TZID and a VTIMEZONE and reads it back', () => {
    const text = unfold(
      buildEvent(
        { summary: 'Dentist', start: '2026-03-28T10:00:00', timeZone: 'Europe/Berlin' },
        ME,
        NOW,
        'UID-1',
      ).text,
    );
    expect(text).toContain('DTSTART;TZID=Europe/Berlin:20260328T100000');
    expect(text).toContain('DTEND;TZID=Europe/Berlin:20260328T110000');
    expect(text).toContain('BEGIN:VTIMEZONE');
    expect(text).toContain('UID:UID-1');
    expect(text).toContain('SEQUENCE:0');
    expect(text).toContain('DTSTAMP:20260105T120000Z');
    const e = describeEvent(parseObject(text, 'VEVENT'));
    expect(e).toMatchObject({
      summary: 'Dentist',
      start: '2026-03-28T10:00:00+01:00',
      end: '2026-03-28T11:00:00+01:00',
      timeZone: 'Europe/Berlin',
      allDay: false,
      availability: 'busy',
    });
  });

  it('keeps the local time of a weekly event across the March switch', () => {
    const obj = parseObject(weekly(), 'VEVENT');
    const list = expandEvent(obj, ms('2026-03-20T00:00:00Z'), ms('2026-04-14T00:00:00Z'), 50);
    expect(list.map((o) => o.data.start)).toEqual([
      '2026-03-23T10:00:00+01:00',
      '2026-03-30T10:00:00+02:00',
      '2026-04-06T10:00:00+02:00',
      '2026-04-13T10:00:00+02:00',
    ]);
    expect(list[1]!.startMs).toBe(ms('2026-03-30T08:00:00Z'));
    expect(list[1]!.data.recurrenceId).toBe('2026-03-30T10:00:00+02:00');
    expect(list[0]!.data).toMatchObject({ recurrence: 'FREQ=WEEKLY;BYDAY=MO', recurring: true });
  });

  it('keeps the local time of a weekly event across the October switch', () => {
    const obj = parseObject(weekly(), 'VEVENT');
    const list = expandEvent(obj, ms('2026-10-20T00:00:00Z'), ms('2026-11-05T00:00:00Z'), 50);
    expect(list.map((o) => o.data.start)).toEqual([
      '2026-10-26T10:00:00+01:00',
      '2026-11-02T10:00:00+01:00',
    ]);
    const before = expandEvent(obj, ms('2026-10-15T00:00:00Z'), ms('2026-10-25T00:00:00Z'), 50);
    expect(before.map((o) => o.data.start)).toEqual(['2026-10-19T10:00:00+02:00']);
  });

  it('caps the number of occurrences', () => {
    const obj = parseObject(weekly(), 'VEVENT');
    const list = expandEvent(obj, ms('2026-01-01T00:00:00Z'), ms('2027-01-01T00:00:00Z'), 5);
    expect(list).toHaveLength(5);
  });

  it('requires a time zone for recurring events with a plain offset', () => {
    expect(() =>
      buildEvent(
        { summary: 'x', start: '2026-03-23T10:00:00+01:00', recurrence: 'FREQ=DAILY' },
        ME,
        NOW,
      ),
    ).toThrow(/needs timeZone/);
  });

  it('writes all day events with VALUE=DATE and an exclusive end', () => {
    const text = unfold(
      buildEvent({ summary: 'Holiday', start: '2026-12-24', end: '2026-12-27' }, ME, NOW, 'U').text,
    );
    expect(text).toContain('DTSTART;VALUE=DATE:20261224');
    expect(text).toContain('DTEND;VALUE=DATE:20261227');
    const e = describeEvent(parseObject(text, 'VEVENT'));
    expect(e).toMatchObject({ allDay: true, start: '2026-12-24', end: '2026-12-27' });
    const one = describeEvent(
      parseObject(buildEvent({ summary: 'x', start: '2026-12-24' }, ME, NOW).text, 'VEVENT'),
    );
    expect(one.end).toBe('2026-12-25');
    expect(() =>
      buildEvent({ summary: 'x', start: '2026-12-24', end: '2026-12-24' }, ME, NOW),
    ).toThrow(/end must be after start/);
    expect(() =>
      buildEvent({ summary: 'x', start: '2026-12-24', end: '2026-12-25T10:00:00Z' }, ME, NOW),
    ).toThrow(/both be dates/);
  });

  it('writes alarms and reads them back', () => {
    const e = describeEvent(parseObject(weekly(), 'VEVENT'));
    expect(e.alarms).toEqual([{ action: 'display', trigger: '-PT15M', minutesBefore: 15 }]);
    const text = unfold(
      buildEvent(
        {
          summary: 'x',
          start: '2026-03-23',
          alarms: [{ minutesBefore: 1440 }, { minutesBefore: 0 }],
        },
        ME,
        NOW,
      ).text,
    );
    expect(text).toContain('TRIGGER:-P1D');
    expect(text).toContain('TRIGGER:PT0S');
  });

  it('adds organizer and attendees, the organizer stays an accepted attendee', () => {
    const text = buildEvent(
      {
        summary: 'Lunch',
        start: '2026-03-28T12:00:00',
        timeZone: 'Europe/Berlin',
        attendees: [{ email: 'Bob@Example.com', name: 'Bob, the Builder' }],
      },
      ME,
      NOW,
    ).text;
    const e = describeEvent(parseObject(text, 'VEVENT'));
    expect(e.organizer).toEqual({ address: 'jane@icloud.com', name: 'Jane' });
    expect(e.attendees).toEqual([
      {
        address: 'Bob@Example.com',
        name: 'Bob, the Builder',
        status: 'needs-action',
        role: 'req-participant',
        rsvp: true,
      },
      { address: 'jane@icloud.com', status: 'accepted', role: 'req-participant' },
    ]);
    expect(() =>
      buildEvent(
        { summary: 'x', start: '2026-03-28', attendees: [{ email: 'not an address' }] },
        ME,
        NOW,
      ),
    ).toThrow(/plain email/);
  });

  it('keeps unknown properties and components when updating', () => {
    const original = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Apple Inc.//iCal//EN',
      'X-WR-CALNAME:Work',
      'BEGIN:VEVENT',
      'UID:APPLE-1',
      'DTSTAMP:20260101T000000Z',
      'DTSTART;TZID=Europe/Berlin:20260328T100000',
      'DTEND;TZID=Europe/Berlin:20260328T110000',
      'SUMMARY:Review',
      'SEQUENCE:3',
      'X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC',
      'ATTACH;FMTTYPE=application/pdf:https://example.com/a.pdf',
      'BEGIN:VALARM',
      'ACTION:AUDIO',
      'TRIGGER:-PT5M',
      'X-WR-ALARMUID:ALARM-1',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    const updated = unfold(
      updateEvent(
        original,
        { summary: 'Review v2', location: 'Hall' },
        { organizer: ME, now: NOW },
      ),
    );
    expect(updated).toContain('X-WR-CALNAME:Work');
    expect(updated).toContain('X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC');
    expect(updated).toContain('ATTACH;FMTTYPE=application/pdf:https://example.com/a.pdf');
    expect(updated).toContain('X-WR-ALARMUID:ALARM-1');
    expect(updated).toContain('SUMMARY:Review v2');
    expect(updated).toContain('LOCATION:Hall');
    expect(updated).toContain('SEQUENCE:4');
    expect(updated).toContain('DTSTAMP:20260105T120000Z');
    expect(updated).toContain('LAST-MODIFIED:20260105T120000Z');
    // The stored zone had no VTIMEZONE, ical.js needs one to read the time right.
    expect(describeEvent(parseObject(updated, 'VEVENT')).start).toBe('2026-03-28T10:00:00+01:00');
  });

  it('moves the end with the start and honors a new zone', () => {
    const updated = updateEvent(
      buildEvent({ summary: 'x', start: '2026-03-28T10:00:00', timeZone: 'Europe/Berlin' }, ME, NOW)
        .text,
      { start: '2026-03-30T15:00:00', timeZone: 'America/New_York' },
      { organizer: ME, now: NOW },
    );
    const e = describeEvent(parseObject(updated, 'VEVENT'));
    expect(e).toMatchObject({
      start: '2026-03-30T15:00:00-04:00',
      end: '2026-03-30T16:00:00-04:00',
      timeZone: 'America/New_York',
    });
    expect(unfold(updated)).not.toContain('TZID:Europe/Berlin');
  });

  it('clears fields with null and replaces attendees, keeping the status of the ones that stay', () => {
    const created = buildEvent(
      {
        summary: 'x',
        start: '2026-03-28T10:00:00',
        timeZone: 'Europe/Berlin',
        location: 'here',
        attendees: [{ email: 'a@example.com' }, { email: 'b@example.com' }],
      },
      ME,
      NOW,
    ).text;
    const answered = unfold(created).replace(
      /ATTENDEE;([^:]*)PARTSTAT=NEEDS-ACTION([^:]*):mailto:a@example.com/,
      'ATTENDEE;$1PARTSTAT=ACCEPTED$2:mailto:a@example.com',
    );
    expect(answered).not.toBe(created);
    const updated = updateEvent(
      answered,
      { location: null, attendees: [{ email: 'a@example.com' }, { email: 'c@example.com' }] },
      { organizer: ME, now: NOW },
    );
    const e = describeEvent(parseObject(updated, 'VEVENT'));
    expect(e.location).toBeUndefined();
    expect(e.attendees.map((a) => [a.address, a.status])).toEqual([
      ['a@example.com', 'accepted'],
      ['jane@icloud.com', 'accepted'],
      ['c@example.com', 'needs-action'],
    ]);
  });

  it('refuses attendee changes on an event organized by someone else', () => {
    const text = buildEvent(
      { summary: 'x', start: '2026-03-28', attendees: [{ email: 'a@example.com' }] },
      { addresses: ['boss@example.com'] },
      NOW,
    ).text;
    expect(() => updateEvent(text, { attendees: [] }, { organizer: ME, now: NOW })).toThrow(
      /Only the organizer/,
    );
  });

  it('deletes one occurrence with EXDATE and hides it in the expansion', () => {
    const updated = deleteOccurrence(weekly(), '2026-03-30T10:00:00+02:00', NOW);
    expect(unfold(updated)).toContain('EXDATE;TZID=Europe/Berlin:20260330T100000');
    expect(unfold(updated)).toContain('SEQUENCE:1');
    const list = expandEvent(
      parseObject(updated, 'VEVENT'),
      ms('2026-03-20T00:00:00Z'),
      ms('2026-04-14T00:00:00Z'),
      50,
    );
    expect(list.map((o) => o.data.start)).toEqual([
      '2026-03-23T10:00:00+01:00',
      '2026-04-06T10:00:00+02:00',
      '2026-04-13T10:00:00+02:00',
    ]);
    expect(() => deleteOccurrence(weekly(), '2026-03-31T10:00:00+02:00', NOW)).toThrow(
      /no occurrence/,
    );
    expect(() =>
      deleteOccurrence(
        buildEvent({ summary: 'x', start: '2026-03-23' }, ME, NOW).text,
        '2026-03-23',
        NOW,
      ),
    ).toThrow(/does not repeat/);
  });

  it('changes one occurrence with a RECURRENCE-ID override and leaves the series alone', () => {
    const updated = updateEvent(
      weekly(),
      { summary: 'Standup (moved)', start: '2026-03-30T14:00:00', end: '2026-03-30T14:15:00' },
      { organizer: ME, now: NOW, occurrence: '2026-03-30T10:00:00+02:00' },
    );
    const text = unfold(updated);
    expect(text).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20260330T100000');
    expect(text.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    const list = expandEvent(
      parseObject(updated, 'VEVENT'),
      ms('2026-03-20T00:00:00Z'),
      ms('2026-04-08T00:00:00Z'),
      50,
    );
    expect(list.map((o) => [o.data.summary, o.data.start, o.data.end])).toEqual([
      ['Standup', '2026-03-23T10:00:00+01:00', '2026-03-23T10:30:00+01:00'],
      ['Standup (moved)', '2026-03-30T14:00:00+02:00', '2026-03-30T14:15:00+02:00'],
      ['Standup', '2026-04-06T10:00:00+02:00', '2026-04-06T10:30:00+02:00'],
    ]);
    expect(list[1]!.data.recurrenceId).toBe('2026-03-30T10:00:00+02:00');
    // The same occurrence again changes the override, it does not add a second one.
    const again = updateEvent(
      updated,
      { location: 'Room 9' },
      { organizer: ME, now: NOW, occurrence: '2026-03-30T10:00:00+02:00' },
    );
    expect(unfold(again).match(/BEGIN:VEVENT/g)).toHaveLength(2);
    // Deleting the occurrence afterwards drops the override.
    const deleted = deleteOccurrence(again, '2026-03-30T10:00:00+02:00', NOW);
    expect(unfold(deleted).match(/BEGIN:VEVENT/g)).toHaveLength(1);
  });

  it('refuses a recurrence rule on a single occurrence', () => {
    expect(() =>
      updateEvent(
        weekly(),
        { recurrence: 'FREQ=DAILY' },
        { organizer: ME, now: NOW, occurrence: '2026-03-30T10:00:00+02:00' },
      ),
    ).toThrow(/whole series/);
  });

  it('expands all day series and EXDATE of dates', () => {
    const text = buildEvent(
      { summary: 'Trash', start: '2026-03-02', recurrence: 'FREQ=WEEKLY;COUNT=4' },
      ME,
      NOW,
    ).text;
    const withEx = deleteOccurrence(text, '2026-03-09', NOW);
    expect(unfold(withEx)).toContain('EXDATE;VALUE=DATE:20260309');
    const list = expandEvent(
      parseObject(withEx, 'VEVENT'),
      ms('2026-03-01T00:00:00Z'),
      ms('2026-04-01T00:00:00Z'),
      50,
    );
    expect(list.map((o) => o.data.start)).toEqual(['2026-03-02', '2026-03-16', '2026-03-23']);
    expect(list[0]!.data.allDay).toBe(true);
  });

  it('answers an invitation with PARTSTAT and leaves SEQUENCE alone', () => {
    const invitation = buildEvent(
      {
        summary: 'x',
        start: '2026-03-28T10:00:00',
        timeZone: 'Europe/Berlin',
        attendees: [{ email: 'jane@icloud.com' }],
      },
      { addresses: ['boss@example.com'] },
      NOW,
    ).text;
    const answered = respondToEvent(invitation, ['Jane@iCloud.com'], 'tentative', { now: NOW });
    const e = describeEvent(parseObject(answered, 'VEVENT'));
    expect(e.attendees.find((a) => a.address === 'jane@icloud.com')).toMatchObject({
      status: 'tentative',
    });
    expect(e.attendees.find((a) => a.address === 'jane@icloud.com')?.rsvp).toBeUndefined();
    expect(e.sequence).toBe(0);
    expect(() =>
      respondToEvent(invitation, ['other@example.com'], 'accepted', { now: NOW }),
    ).toThrow(/not an attendee/);
  });
});

describe('todos', () => {
  it('creates, completes and reopens a todo', () => {
    const created = buildTodo(
      {
        summary: 'Pay rent',
        due: '2026-04-01T09:00:00',
        timeZone: 'Europe/Berlin',
        priority: 1,
        alarms: [{ minutesBefore: 60 }],
      },
      NOW,
      'T1',
    ).text;
    expect(unfold(created)).toContain('DUE;TZID=Europe/Berlin:20260401T090000');
    expect(unfold(created)).toContain('TRIGGER;RELATED=END:-PT1H');
    const t = describeTodo(parseObject(created, 'VTODO'));
    expect(t).toMatchObject({
      summary: 'Pay rent',
      due: '2026-04-01T09:00:00+02:00',
      completed: false,
      priority: 1,
      status: 'needs-action',
    });
    const done = updateTodo(created, { completed: true }, NOW);
    expect(describeTodo(parseObject(done, 'VTODO'))).toMatchObject({
      completed: true,
      status: 'completed',
      completedAt: '2026-01-05T12:00:00Z',
      percentComplete: 100,
    });
    const reopened = updateTodo(done, { completed: false, due: null }, NOW);
    const r = describeTodo(parseObject(reopened, 'VTODO'));
    expect(r.completed).toBe(false);
    expect(r.completedAt).toBeUndefined();
    expect(r.due).toBeUndefined();
  });

  it('refuses a relative alarm without a due time', () => {
    expect(() => buildTodo({ summary: 'x', alarms: [{ minutesBefore: 5 }] }, NOW)).toThrow(
      /due time/,
    );
    const ok = buildTodo({ summary: 'x', alarms: [{ at: '2026-04-01T09:00:00Z' }] }, NOW).text;
    expect(describeTodo(parseObject(ok, 'VTODO')).alarms[0]).toMatchObject({
      at: '2026-04-01T09:00:00Z',
    });
  });
});

import ICAL from 'ical.js';
import { describe, expect, it } from 'vitest';
import { expandCompact, parseObject, updateEventDetailed } from '../src/icloud/ical.js';
import { ICAL_TASKS } from '../src/icloud/ical-tasks.js';
import { buildVTimezone } from '../src/icloud/timezone.js';
import { underLimit } from './helpers/timing.js';

/*
 * The VTIMEZONE generated for a TZID has to be right for the range that is
 * read and for every time of an object that is written, also when the
 * rules of the zone changed in between (USA 2007, EU 1996, UK 1996 and
 * Brazil, which dropped daylight saving time in 2019).
 */

function weekly(start: string): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'BEGIN:VEVENT',
    'UID:6A1D2C3B-0000-4000-8000-000000000001',
    'DTSTAMP:20200101T000000Z',
    start,
    'DURATION:PT1H',
    'RRULE:FREQ=WEEKLY;BYDAY=MO',
    'SUMMARY:Weekly',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

// Mondays at 09:00 local time from an old start, in July 2026 at that UTC time.
const CASES: Array<[string, string, string]> = [
  ['America/New_York', '20050103', '2026-07-06T13:00:00.000Z'],
  ['Europe/Berlin', '19950102', '2026-07-06T07:00:00.000Z'],
  ['Europe/London', '19940103', '2026-07-06T08:00:00.000Z'],
  ['America/Sao_Paulo', '20100104', '2026-07-06T12:00:00.000Z'],
];

describe('a generated time zone with changed rules', () => {
  it('gives the local time of the range, walked from shortly before it and from DTSTART', () => {
    for (const [zone, day, utc] of CASES) {
      const text = weekly(`DTSTART;TZID=${zone}:${day}T090000`);
      for (const align of [true, false]) {
        for (const cover of [true, false]) {
          const from = Date.parse('2026-07-06T00:00:00Z');
          const to = Date.parse('2026-07-07T00:00:00Z');
          const obj = parseObject(text, 'VEVENT', cover ? { fromMs: from, toMs: to } : undefined);
          const r = expandCompact(obj, from, to, { cap: 10, align });
          expect(
            r.occurrences.map((o) => new Date(o.startMs).toISOString()),
            `${zone} align ${align} cover ${cover}`,
          ).toEqual([utc]);
        }
      }
    }
  });

  it('is written so that another client reads the right local time', () => {
    for (const [zone, day, utc] of CASES) {
      const changed = updateEventDetailed(
        weekly(`DTSTART;TZID=${zone}:${day}T090000`),
        { summary: 'Renamed' },
        { organizer: { addresses: [] }, now: new Date('2026-03-01T00:00:00Z') },
      ).text;
      // Read with ical.js alone and the VTIMEZONE as written, as another client does.
      const event = new ICAL.Event(
        ICAL.Component.fromString(changed).getFirstSubcomponent('vevent')!,
      );
      const it = event.iterator();
      let found: string | undefined;
      for (let i = 0; i < 2000; i++) {
        const next = it.next();
        if (!next) break;
        const iso = new Date(next.toUnixTime() * 1000).toISOString();
        if (iso.startsWith('2026-07-06')) {
          found = iso;
          break;
        }
      }
      expect(found, zone).toBe(utc);
    }
  });
});

function single(start: string, extra: string[] = []): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'BEGIN:VEVENT',
    'UID:6A1D2C3B-0000-4000-8000-000000000002',
    'DTSTAMP:20200101T000000Z',
    start,
    'DURATION:PT1H',
    'SUMMARY:Single',
    ...extra,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

/** Starts of a weekly series read for one week from `from`, as local time with offset. */
function listWeek(text: string, from: string): string[] {
  const fromMs = Date.parse(from);
  const toMs = fromMs + 7 * 86_400_000;
  return ICAL_TASKS.expandEventText(text, fromMs, toMs, { cap: 10 }).occurrences.map(
    (o) => o.start,
  );
}

/** The offset another client gets from a VTIMEZONE as written, for an instant. */
function writtenOffset(vtimezone: string, iso: string): number {
  const zone = new ICAL.Timezone(ICAL.Component.fromString(vtimezone));
  return ICAL.Time.fromJSDate(new Date(iso), true).convertToZone(zone).utcOffset() / 60;
}

function writtenZone(text: string, tzid: string): string {
  const zone = ICAL.Component.fromString(text)
    .getAllSubcomponents('vtimezone')
    .find((z) => z.getFirstPropertyValue('tzid') === tzid);
  expect(zone, tzid).toBeDefined();
  return zone!.toString();
}

describe('a generated time zone around the years it covers', () => {
  it('gives a range without changes the offset of its own years', () => {
    // Almaty went from +06:00 to +05:00 in 2024, Caracas from -04:30 to -04:00 in 2016 and
    // Apia skipped 30 December 2011, the years of DTSTART have no change.
    expect(listWeek(weekly('DTSTART;TZID=Asia/Almaty:20150105T090000'), '2026-06-01')).toEqual([
      '2026-06-01T09:00:00+05:00',
    ]);
    expect(listWeek(weekly('DTSTART;TZID=America/Caracas:20100104T090000'), '2026-06-01')).toEqual([
      '2026-06-01T09:00:00-04:00',
    ]);
    expect(
      listWeek(weekly('DTSTART;TZID=Pacific/Apia:20100104T090000'), '2026-06-07T12:00:00Z'),
    ).toEqual(['2026-06-08T09:00:00+13:00']);
  });

  it('holds the offset before the first change of a range', () => {
    // Egypt brought daylight saving time back in April 2023, Pyongyang has none since 2018.
    const cairo = ICAL_TASKS.expandEventText(
      single('DTSTART;TZID=Africa/Cairo:20220301T100000'),
      Date.parse('2022-03-01T00:00:00Z'),
      Date.parse('2022-03-02T00:00:00Z'),
      { cap: 10 },
    );
    expect(cairo.occurrences.map((o) => o.start)).toEqual(['2022-03-01T10:00:00+02:00']);
    const view = ICAL_TASKS.viewEvent(weekly('DTSTART;TZID=Asia/Pyongyang:20100104T090000'));
    expect(view.data.start).toBe('2010-01-04T09:00:00+09:00');
    // The same without a change in the years of the value at all.
    expect(writtenOffset(buildVTimezone('Africa/Cairo', 2021, 2022), '2022-03-01T08:00:00Z')).toBe(
      120,
    );
  });

  it('keeps the shortest stays in another offset', () => {
    // Under seven days each: Recife 8 to 15 October 2000, Gaza 20 to 27 October 2040.
    expect(
      writtenOffset(buildVTimezone('America/Recife', 1999, 2001), '2000-10-12T12:00:00Z'),
    ).toBe(-120);
    expect(writtenOffset(buildVTimezone('Asia/Gaza', 2039, 2041), '2040-10-23T12:00:00Z')).toBe(
      180,
    );
  });

  it('writes no yearly rule over a year the zone skipped it', () => {
    // Riga and Tallinn had no daylight saving time in 2000, Grand Turk none from 2015 to 2017.
    for (const [zone, from, to, iso, offset] of [
      ['Europe/Riga', 1999, 2001, '2000-05-01T07:00:00Z', 120],
      ['Europe/Tallinn', 1999, 2001, '2000-05-01T07:00:00Z', 120],
      ['America/Grand_Turk', 2014, 2018, '2016-07-01T12:00:00Z', -240],
    ] as const) {
      const vtz = buildVTimezone(zone, from, to);
      expect(writtenOffset(vtz, iso), `${zone} ${iso}`).toBe(offset);
    }
    expect(listWeek(weekly('DTSTART;TZID=Europe/Riga:19990104T090000'), '2000-05-01')).toEqual([
      '2000-05-01T09:00:00+02:00',
    ]);
  });

  it('is written so that other clients read later years right', () => {
    const cases: Array<[string, string, string, number]> = [
      // Israel starts on the Friday before the last Sunday of March, 29 March 2030, which is
      // the fifth Friday. 2025 to 2028 it was the fourth.
      ['Asia/Jerusalem', '20250106T090000', '2030-03-25T12:00:00Z', 120],
      ['Asia/Jerusalem', '20250106T090000', '2030-03-30T12:00:00Z', 180],
      // Greenland changes at 01:00 UTC on the last Sunday, in 2029 on Saturday the 24th in
      // local time, which is not the last Saturday.
      ['America/Nuuk', '20250106T090000', '2029-03-28T12:00:00Z', -60],
      // Chile ends on the first Sunday on or after 2 April, in 2029 the 8th, not the 1st.
      ['America/Santiago', '20250106T090000', '2029-04-04T12:00:00Z', -180],
      // Egypt ends at 24:00 on the last Thursday of October, in 2030 on 1 November, not on the
      // last Friday of October.
      ['Africa/Cairo', '20250106T090000', '2030-10-28T12:00:00Z', 180],
      ['Africa/Cairo', '20250106T090000', '2030-11-01T12:00:00Z', 120],
    ];
    for (const [zone, start, iso, offset] of cases) {
      const changed = updateEventDetailed(
        weekly(`DTSTART;TZID=${zone}:${start}`),
        { summary: 'Renamed' },
        { organizer: { addresses: [] }, now: new Date('2026-03-01T00:00:00Z') },
      ).text;
      expect(writtenOffset(writtenZone(changed, zone), iso), `${zone} ${iso}`).toBe(offset);
    }
  });

  it('reads times far outside 1900 to 2100 fast and with a warning', () => {
    const zones = ['Europe/Berlin', 'America/New_York'];
    const text = single('DTSTART;TZID=Europe/Berlin:20260601T090000', [
      'RRULE:FREQ=WEEKLY',
      ...zones.map((z) => `EXDATE;TZID=${z}:19010101T090000,99900101T090000`),
    ]);
    const { value, ms } = underLimit(
      () => ({
        view: ICAL_TASKS.viewEvent(text),
        listed: ICAL_TASKS.expandEventText(
          text,
          Date.parse('2026-06-01T00:00:00Z'),
          Date.parse('2026-06-08T00:00:00Z'),
          { cap: 10 },
        ),
      }),
      5000,
    );
    const { view, listed } = value;
    // Converting 9990 used to expand the ongoing rules of each zone up to 9995, 27 s each.
    expect(ms).toBeLessThan(5000);
    expect(listed.occurrences.map((o) => o.start)).toEqual(['2026-06-01T09:00:00+02:00']);
    for (const zone of zones) {
      expect(view.warnings.join(' ')).toContain(`"${zone}" is used with times before 1900`);
    }
    // Every rule of such a zone ends, so ical.js stops expanding it.
    const parsed = parseObject(text, 'VEVENT');
    for (const zone of parsed.root.getAllSubcomponents('vtimezone')) {
      for (const sub of zone.getAllSubcomponents()) {
        const rule = sub.getFirstPropertyValue('rrule');
        if (rule) expect(String(rule)).toContain('UNTIL=');
      }
    }
  });
});

describe('a zone with an offset to the second', () => {
  it('gives the local time as written with the offset rounded to minutes', () => {
    // Monrovia was -00:44:30 until 1972, iCalendar and ical.js know whole minutes only.
    const text = single('DTSTART;TZID=Africa/Monrovia:19700601T100000');
    const view = ICAL_TASKS.viewEvent(text);
    expect([view.data.start, view.data.end]).toEqual([
      '1970-06-01T10:00:00-00:44',
      '1970-06-01T11:00:00-00:44',
    ]);
    const moved = updateEventDetailed(
      single('DTSTART;TZID=Africa/Monrovia:19700601T100000'),
      { start: '1970-06-02T10:00:00', timeZone: 'Africa/Monrovia' },
      { organizer: { addresses: [] }, now: new Date('2026-11-06T00:00:00Z') },
    );
    const lines = moved.text.split('\r\n');
    expect(lines).toContain('DTSTART;TZID=Africa/Monrovia:19700602T100000');
    expect(lines.filter((l) => l.startsWith('DTEND') || l.startsWith('DURATION'))).not.toContain(
      'DTEND;TZID=Africa/Monrovia:19700602T105930',
    );
    expect(ICAL_TASKS.viewEvent(moved.text).data.end).toBe('1970-06-02T11:00:00-00:44');
  });
});

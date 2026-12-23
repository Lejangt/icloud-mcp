import { describe, expect, it } from 'vitest';
import { expandCompact, parseObject } from '../src/icloud/ical.js';

/*
 * A series is walked from a start shortly before the range instead of
 * from DTSTART (alignedSeries in src/icloud/ical.ts). The start moves by
 * whole periods and the parts DTSTART implies are written out, so the
 * occurrences in the range must be the same as from DTSTART. This
 * compares both for rules with month ends, February 29, numbered
 * weekdays, changes of daylight saving time, intervals over 1, UNTIL,
 * EXDATE and a moved occurrence.
 */

const ZONE = ['BEGIN:VTIMEZONE', 'TZID:Europe/Berlin', 'END:VTIMEZONE'];

function event(
  start: string,
  rule: string,
  extra: string[] = [],
  end = 'DURATION:PT1H30M',
): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    ...(start.includes('TZID') ? ZONE : []),
    'BEGIN:VEVENT',
    'UID:8F1D2C3B-0000-4000-8000-000000000001',
    'DTSTAMP:20200101T000000Z',
    start,
    end,
    `RRULE:${rule}`,
    'SUMMARY:Series',
    ...extra,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

const STARTS = [
  'DTSTART:20200131T093000Z',
  'DTSTART;TZID=Europe/Berlin:20200229T023000',
  'DTSTART;TZID=Europe/Berlin:20191027T023000',
  'DTSTART;VALUE=DATE:20200331',
];

const RULES = [
  'FREQ=DAILY',
  'FREQ=DAILY;INTERVAL=3',
  'FREQ=DAILY;INTERVAL=7;BYDAY=MO,TU,WE,TH,FR,SA,SU',
  'FREQ=DAILY;BYDAY=MO,WE,FR',
  'FREQ=DAILY;INTERVAL=2;BYMONTH=3,10',
  'FREQ=WEEKLY',
  'FREQ=WEEKLY;INTERVAL=2',
  'FREQ=WEEKLY;INTERVAL=3;BYDAY=TU,SU;WKST=SU',
  'FREQ=WEEKLY;BYDAY=MO,FR;UNTIL=20261020T000000Z',
  'FREQ=MONTHLY',
  'FREQ=MONTHLY;INTERVAL=2',
  'FREQ=MONTHLY;INTERVAL=5',
  'FREQ=MONTHLY;BYDAY=1MO',
  'FREQ=MONTHLY;INTERVAL=3;BYDAY=-1FR',
  'FREQ=MONTHLY;BYMONTHDAY=-1',
  'FREQ=MONTHLY;BYMONTHDAY=29,30,31',
  'FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13',
  'FREQ=YEARLY',
  'FREQ=YEARLY;INTERVAL=2',
  'FREQ=YEARLY;INTERVAL=4',
  'FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29',
  'FREQ=YEARLY;BYMONTH=1,7',
  'FREQ=YEARLY;BYYEARDAY=1,60,366',
];

const RANGES: Array<[string, string]> = [
  ['2026-03-20T00:00:00Z', '2026-04-10T00:00:00Z'],
  ['2026-10-20T00:00:00Z', '2026-11-05T00:00:00Z'],
  ['2027-12-25T00:00:00Z', '2028-03-05T00:00:00Z'],
  ['2028-02-01T00:00:00Z', '2029-03-01T00:00:00Z'],
];

function occurrences(
  text: string,
  from: string,
  to: string,
  align: boolean,
  warnings: string[] = [],
) {
  const r = expandCompact(
    parseObject(text, 'VEVENT'),
    Date.parse(from),
    Date.parse(to),
    { cap: 2000, align },
    warnings,
  );
  return r.occurrences.map((o) => [o.startMs, o.endMs, o.recurrenceId ?? '', o.start].join(' '));
}

describe('a series walked from shortly before the range', () => {
  it('has the same occurrences as walked from DTSTART', () => {
    let compared = 0;
    let nonEmpty = 0;
    for (const start of STARTS) {
      for (const rule of RULES) {
        const text = event(start, rule);
        for (const [from, to] of RANGES) {
          const aligned = occurrences(text, from, to, true);
          const full = occurrences(text, from, to, false);
          expect(aligned, `${start} ${rule} ${from}`).toEqual(full);
          compared += 1;
          if (full.length > 0) nonEmpty += 1;
        }
      }
    }
    expect(compared).toBe(STARTS.length * RULES.length * RANGES.length);
    expect(nonEmpty).toBeGreaterThan(compared / 2);
  }, 120_000);

  it('keeps the real time from DTSTART to DTEND in another zone, in UTC and over a change', () => {
    // ical.js adds the time between DTSTART and DTEND, not the difference of their wall clocks.
    const spans: Array<[string, string]> = [
      ['DTSTART;TZID=Europe/Berlin:20200106T090000', 'DTEND;TZID=America/New_York:20200106T120000'],
      ['DTSTART;TZID=Europe/Berlin:20200106T090000', 'DTEND:20200106T100000Z'],
      ['DTSTART:20200106T090000Z', 'DTEND;TZID=Asia/Tokyo:20200107T090000'],
      ['DTSTART;TZID=Europe/Berlin:20200328T220000', 'DTEND;TZID=Europe/Berlin:20200329T040000'],
      ['DTSTART;TZID=Europe/Berlin:20191026T220000', 'DTEND;TZID=Europe/Berlin:20191027T040000'],
      ['DTSTART;TZID=America/New_York:20200307T230000', 'DTEND;TZID=Europe/London:20200308T120000'],
    ];
    let compared = 0;
    for (const [start, end] of spans) {
      for (const rule of RULES) {
        const text = event(start, rule, [], end);
        // The ranges with a change of daylight saving time.
        for (const [from, to] of RANGES.slice(0, 2)) {
          const aligned = occurrences(text, from, to, true);
          const full = occurrences(text, from, to, false);
          expect(aligned, `${start} ${end} ${rule} ${from}`).toEqual(full);
          compared += full.length;
        }
      }
    }
    expect(compared).toBeGreaterThan(500);
  }, 120_000);

  it('keeps EXDATE and a moved occurrence', () => {
    const text = event('DTSTART;TZID=Europe/Berlin:20150105T090000', 'FREQ=WEEKLY;BYDAY=MO', [
      'EXDATE;TZID=Europe/Berlin:20260330T090000',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:8F1D2C3B-0000-4000-8000-000000000001',
      'DTSTAMP:20200101T000000Z',
      'RECURRENCE-ID;TZID=Europe/Berlin:20260323T090000',
      'DTSTART;TZID=Europe/Berlin:20260324T150000',
      'DURATION:PT1H',
      'SUMMARY:Moved',
    ]);
    const aligned = occurrences(text, '2026-03-20T00:00:00Z', '2026-04-10T00:00:00Z', true);
    expect(aligned).toEqual(
      occurrences(text, '2026-03-20T00:00:00Z', '2026-04-10T00:00:00Z', false),
    );
    expect(aligned).toHaveLength(2);
  });
});

describe('cases the alignment got wrong before', () => {
  const list = (text: string, from: string, to: string) => occurrences(text, from, to, true);

  it('starts only in a month of BYMONTH that has the day', () => {
    const quarterly = event(
      'DTSTART:20180115T090000Z',
      'FREQ=MONTHLY;BYMONTH=1,4,7,10;BYMONTHDAY=15',
    );
    const q = list(quarterly, '2026-04-20T00:00:00Z', '2026-08-01T00:00:00Z');
    expect(q.map((o) => o.split(' ')[3])).toEqual(['2026-07-15T09:00:00Z']);
    const june = event('DTSTART:20150310T090000Z', 'FREQ=MONTHLY;BYMONTH=6');
    expect(
      list(june, '2026-03-01T00:00:00Z', '2026-07-01T00:00:00Z').map((o) => o.split(' ')[3]),
    ).toEqual(['2026-06-10T09:00:00Z']);
    const fifth = event('DTSTART:20150131T090000Z', 'FREQ=MONTHLY;INTERVAL=5');
    expect(list(fifth, '2026-01-01T00:00:00Z', '2030-01-01T00:00:00Z')).toEqual(
      occurrences(fifth, '2026-01-01T00:00:00Z', '2030-01-01T00:00:00Z', false),
    );
    // The 31st of July and December 2027, May and October 2028, March and August 2029.
    expect(list(fifth, '2026-01-01T00:00:00Z', '2030-01-01T00:00:00Z')).toHaveLength(6);
  });

  it('keeps a change for this and all later occurrences from before the range', () => {
    // From 2020 on every occurrence comes five weeks later.
    const text = event('DTSTART:20150105T090000Z', 'FREQ=WEEKLY;BYDAY=MO', [
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:8F1D2C3B-0000-4000-8000-000000000001',
      'DTSTAMP:20200101T000000Z',
      'RECURRENCE-ID;RANGE=THISANDFUTURE:20200106T090000Z',
      'DTSTART:20200210T090000Z',
      'DURATION:PT1H',
      'SUMMARY:Later',
    ]);
    const full = occurrences(text, '2026-03-01T00:00:00Z', '2026-03-08T00:00:00Z', false);
    expect(full).toHaveLength(1);
    expect(list(text, '2026-03-01T00:00:00Z', '2026-03-08T00:00:00Z')).toEqual(full);
  });
});

describe('random rules', () => {
  // A deterministic generator (mulberry32), so a failure can be repeated.
  let seed = 20261106;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const between = (a: number, b: number) => a + Math.floor(random() * (b - a + 1));
  const zones = [
    'Europe/Berlin',
    'Europe/London',
    'America/New_York',
    'America/Sao_Paulo',
    'Europe/Istanbul',
    'Australia/Lord_Howe',
    'Asia/Tehran',
    'Pacific/Apia',
  ];
  const days = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
  const two = (n: number) => String(n).padStart(2, '0');

  function startLine(): string {
    const y = between(1990, 2024);
    const m = between(1, 12);
    const d = Math.min(between(1, 31), new Date(Date.UTC(y, m, 0)).getUTCDate());
    const date = `${y}${two(m)}${two(d)}`;
    const time = `T${two(pick([0, 1, 2, 3, 9, 23]))}${pick(['00', '30'])}00`;
    const k = random();
    if (k < 0.15) return `DTSTART;VALUE=DATE:${date}`;
    if (k < 0.3) return `DTSTART:${date}${time}`;
    if (k < 0.45) return `DTSTART:${date}${time}Z`;
    return `DTSTART;TZID=${pick(zones)}:${date}${time}`;
  }

  function ruleText(): string {
    const freq = pick(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);
    const parts = [`FREQ=${freq}`];
    if (random() < 0.5) parts.push(`INTERVAL=${pick([2, 3, 4, 5, 7, 12, 13])}`);
    if (random() < 0.3) parts.push(`WKST=${pick(days)}`);
    const months = () => [...new Set([between(1, 12), between(1, 12)])].join(',');
    if (freq === 'WEEKLY' && random() < 0.6) {
      parts.push(`BYDAY=${[...new Set([pick(days), pick(days), pick(days)])].join(',')}`);
    }
    if (freq === 'DAILY' && random() < 0.4) parts.push(`BYDAY=${pick(days)}`);
    if (freq === 'MONTHLY') {
      const k = random();
      if (k < 0.3) parts.push(`BYDAY=${pick(['1', '2', '-1', '3', '5', ''])}${pick(days)}`);
      else if (k < 0.6) parts.push(`BYMONTHDAY=${pick([1, 15, 28, 29, 30, 31, -1, -2])}`);
      if (random() < 0.3) parts.push(`BYMONTH=${months()}`);
    }
    if (freq === 'YEARLY') {
      const k = random();
      if (k < 0.25) parts.push(`BYYEARDAY=${pick([1, 59, 60, 200, 366, -1])}`);
      else if (k < 0.6) {
        parts.push(`BYMONTH=${between(1, 12)}`);
        const j = random();
        if (j < 0.4) parts.push(`BYDAY=${pick(['1', '2', '-1', '4', ''])}${pick(days)}`);
        else if (j < 0.7) parts.push(`BYMONTHDAY=${pick([1, 29, 30, 31, -1])}`);
      }
    }
    if ((freq === 'DAILY' || freq === 'WEEKLY') && random() < 0.2)
      parts.push(`BYMONTH=${months()}`);
    if (random() < 0.15) parts.push(`UNTIL=${between(2024, 2028)}${two(between(1, 12))}15T120000Z`);
    return parts.join(';');
  }

  it('give the same occurrences walked from shortly before the range and from DTSTART', () => {
    let compared = 0;
    for (let i = 0; i < 400; i++) {
      const start = startLine();
      let rule = ruleText();
      if (start.includes('VALUE=DATE')) rule = rule.replace(/UNTIL=(\d{8})T\d{6}Z/, 'UNTIL=$1');
      const extra: string[] = [];
      if (random() < 0.1 && !start.includes('VALUE=DATE')) {
        // A change of this and all later occurrences, some years before the range.
        const value = start.split(':')[1]!;
        const later = `${Number(value.slice(0, 4)) + 1}${value.slice(4)}`;
        extra.push(
          'END:VEVENT',
          'BEGIN:VEVENT',
          'UID:8F1D2C3B-0000-4000-8000-000000000001',
          'DTSTAMP:20200101T000000Z',
          `${start.replace('DTSTART', 'RECURRENCE-ID').replace(/:(.*)$/, ';RANGE=THISANDFUTURE:')}${later}`,
          `${start.split(':')[0]}:${later}`,
          'DURATION:PT2H',
          'SUMMARY:Changed',
        );
      }
      const text = event(start, rule, extra);
      const from = Date.UTC(between(2025, 2028), between(0, 11), between(1, 28));
      const to = from + pick([1, 7, 40, 370]) * 86_400_000;
      const f = new Date(from).toISOString();
      const t = new Date(to).toISOString();
      const warnings: string[] = [];
      const aligned = occurrences(text, f, t, true, warnings);
      const full = occurrences(text, f, t, false, warnings);
      // A series too costly to walk from DTSTART is not expanded there, nothing to compare.
      if (warnings.some((w) => w.includes('not expanded'))) continue;
      expect(aligned, `${start} ${rule} ${f}`).toEqual(full);
      compared += 1;
    }
    expect(compared).toBeGreaterThan(300);
  }, 300_000);
});

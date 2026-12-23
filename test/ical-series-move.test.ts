import ICAL from 'ical.js';
import { describe, expect, it } from 'vitest';
import { expandEvent, parseObject, updateEvent } from '../src/icloud/ical.js';
import { instantOfLocal, localFields, type LocalFields } from '../src/icloud/timezone.js';

/*
 * Moving the start of a series moves its EXDATE, RDATE and RECURRENCE-ID
 * values along (shiftOccurrenceValues in src/icloud/ical.ts). Random series
 * with a fixed seed, values in every form (the zone of DTSTART, UTC, another
 * zone, floating, a date), random new starts and zones: afterwards the
 * occurrences are those from before, each moved by the change of the wall
 * clock of the start, and a changed occurrence stays where it was. Checked
 * with the list of this server and with ical.js alone on the text as
 * written, as another client reads it.
 */

const OWN = { organizer: { addresses: ['me@icloud.com'] }, now: new Date('2026-01-01T00:00:00Z') };
const DAY = 86_400_000;
const FROM = Date.parse('2025-06-01T00:00:00Z');
const TO = Date.parse('2027-12-01T00:00:00Z');

let seed = 20261106;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (a: number, b: number) => a + Math.floor(random() * (b - a + 1));
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;

/** A frame: an IANA zone, UTC or floating. */
type Frame = string;
const ZONES: Frame[] = [
  'Europe/Berlin',
  'America/New_York',
  'Australia/Sydney',
  'Asia/Kolkata',
  'UTC',
  'floating',
];
const OTHER = ['Europe/London', 'Asia/Tokyo', 'America/Los_Angeles'];

const two = (n: number) => String(n).padStart(2, '0');
const fieldsOf = (wall: number): LocalFields => {
  const d = new Date(wall);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: 0,
  };
};
const text = (f: LocalFields) =>
  `${f.year}${two(f.month)}${two(f.day)}T${two(f.hour)}${two(f.minute)}${two(f.second)}`;
const dateText = (f: LocalFields) => `${f.year}${two(f.month)}${two(f.day)}`;

/** The instant of a wall clock time (ms of the same fields in UTC) in a frame, floating as UTC. */
function instantOf(frame: Frame, wall: number): number {
  return frame === 'UTC' || frame === 'floating' ? wall : instantOfLocal(fieldsOf(wall), frame);
}
function wallOf(frame: Frame, ms: number): number {
  if (frame === 'UTC' || frame === 'floating') return ms;
  const f = localFields(ms, frame);
  return Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
}

/** A property line for an instant of an occurrence at `wall` of a series in `frame`. */
function valueLine(name: string, form: string, frame: Frame, wall: number, other: string): string {
  const ms = instantOf(frame, wall);
  switch (form) {
    case 'zone':
      if (frame === 'UTC') return `${name}:${text(fieldsOf(wall))}Z`;
      if (frame === 'floating') return `${name}:${text(fieldsOf(wall))}`;
      return `${name};TZID=${frame}:${text(fieldsOf(wall))}`;
    case 'utc':
      return `${name}:${text(fieldsOf(ms))}Z`;
    case 'other':
      return `${name};TZID=${other}:${text(fieldsOf(wallOf(other, ms)))}`;
    case 'floating-text':
      // ical.js relates a RECURRENCE-ID by its text: the wall clock of the series.
      return `${name}:${text(fieldsOf(wall))}`;
    case 'floating-utc':
      // ical.js compares EXDATE and RDATE by instant, a floating time counts as UTC.
      return `${name}:${text(fieldsOf(ms))}`;
    case 'date':
      return `${name};VALUE=DATE:${dateText(fieldsOf(wall))}`;
    default:
      throw new Error(form);
  }
}

function startLine(frame: Frame, wall: number): string {
  return valueLine('DTSTART', 'zone', frame, wall, 'Europe/London');
}

/** Occurrences as this server lists them. */
function listed(ics: string): string[] {
  return expandEvent(parseObject(ics, 'VEVENT', { fromMs: FROM, toMs: TO }), FROM, TO, 200)
    .map((o) => `${o.data.summary} ${o.startMs}`)
    .sort();
}

/** Occurrences as ical.js alone reads them from the text as written. */
function otherClient(ics: string): string[] {
  const comps = ICAL.Component.fromString(ics).getAllSubcomponents('vevent');
  const master = comps.find((c) => !c.hasProperty('recurrence-id'))!;
  const event = new ICAL.Event(master);
  for (const c of comps) if (c !== master) event.relateException(c);
  const out: string[] = [];
  const it = event.iterator();
  for (let i = 0; i < 500; i++) {
    const next = it.next();
    if (!next) break;
    const d = event.getOccurrenceDetails(next);
    out.push(
      `${String(d.item.component.getFirstPropertyValue('summary'))} ${d.startDate.toUnixTime() * 1000}`,
    );
  }
  return out.sort();
}

interface Case {
  ics: string;
  frame: Frame;
  startWall: number;
  newFrame: Frame;
  newWall: number;
}

function randomCase(): Case {
  const frame = pick(ZONES);
  const other = pick(OTHER);
  const startWall = Date.UTC(2026, between(0, 11), between(1, 28), between(9, 19), pick([0, 30]));
  const weekly = random() < 0.5;
  const step = weekly ? 7 * DAY : between(1, 3) * DAY;
  const count = between(6, 12);
  const walls = Array.from({ length: count }, (_, k) => startWall + k * step);
  const master = [
    'SUMMARY:S',
    startLine(frame, startWall),
    'DURATION:PT1H',
    `RRULE:FREQ=${weekly ? 'WEEKLY' : 'DAILY'};INTERVAL=${weekly ? 1 : step / DAY};COUNT=${count}`,
  ];
  const listForms = ['zone', 'utc', 'other', 'floating-utc'];
  const excluded = new Set<number>();
  let dates = false;
  for (let n = between(0, 2); n > 0; n--) {
    const k = between(1, count - 1);
    excluded.add(k);
    const form = pick([...listForms, 'date']);
    dates ||= form === 'date';
    master.push(valueLine('EXDATE', form, frame, walls[k]!, other));
  }
  // A date in EXDATE removes every occurrence of its day, an RDATE that shares it would only
  // share it before the move.
  if (!dates && random() < 0.5) {
    // An extra occurrence half a day after the start, on no day of the rule at that time.
    master.push(valueLine('RDATE', pick(listForms), frame, startWall + DAY / 2 + 3_600_000, other));
  }
  const components = [master];
  const free = walls.map((_, k) => k).filter((k) => k > 0 && !excluded.has(k));
  if (free.length > 0 && random() < 0.7) {
    const k = pick(free);
    // ical.js relates a floating RECURRENCE-ID by its text only to a series with a zone, where
    // the text of the occurrence has no Z.
    const form = pick(['zone', 'utc', ...(frame === 'UTC' ? [] : ['floating-text'])]);
    components.push([
      'SUMMARY:X',
      valueLine('RECURRENCE-ID', form, frame, walls[k]!, other),
      startLine(frame, walls[k]! + 5 * 3_600_000),
      'DURATION:PT1H',
    ]);
  }
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    ...components.flatMap((lines) => [
      'BEGIN:VEVENT',
      'UID:u1',
      'DTSTAMP:20200101T000000Z',
      ...lines,
      'END:VEVENT',
    ]),
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const newFrame = random() < 0.5 ? frame : pick(ZONES.filter((z) => z !== 'floating'));
  const newWall = Date.UTC(2026, between(0, 11), between(1, 28), between(9, 19), pick([0, 30]));
  return {
    ics,
    frame,
    startWall,
    newFrame: frame === 'floating' && newFrame === 'floating' ? 'UTC' : newFrame,
    newWall,
  };
}

/** The occurrences from before, the series ones moved by the change of the wall clock of the start. */
function moved(before: string[], c: Case): string[] {
  const delta = c.newWall - c.startWall;
  return before
    .map((entry) => {
      const [summary, ms] = entry.split(' ') as [string, string];
      if (summary !== 'S') return entry;
      const wall = wallOf(c.frame, Number(ms));
      return `S ${instantOf(c.newFrame, wall + delta)}`;
    })
    .sort();
}

describe('moving the start of a random series', () => {
  it('moves every occurrence by the change of the start, in the list and for ical.js alone', () => {
    let compared = 0;
    const problems: string[] = [];
    for (let i = 0; i < 300; i++) {
      const c = randomCase();
      const f = fieldsOf(c.newWall);
      const start = `${f.year}-${two(f.month)}-${two(f.day)}T${two(f.hour)}:${two(f.minute)}:00`;
      const timeZone = c.newFrame === 'floating' ? 'UTC' : c.newFrame;
      const after = updateEvent(c.ics, { start, timeZone }, OWN);
      // The text as written before the move, with its generated VTIMEZONEs, for ical.js alone.
      const written = updateEvent(c.ics, { summary: 'S' }, OWN);
      const lines = (t: string) =>
        t
          .split('\r\n')
          .filter((l) =>
            /^(SUMMARY|DTSTART;|DTSTART:2026|EXDATE|RDATE|RECURRENCE|RRULE:FREQ=(D|W))/.test(l),
          )
          .join(' | ');
      const label = `${i} ${c.frame} -> ${timeZone} ${start}\n${lines(c.ics)}\n${lines(after)}`;
      const wantList = moved(listed(c.ics), c);
      const gotList = listed(after);
      if (JSON.stringify(gotList) !== JSON.stringify(wantList)) {
        problems.push(`list ${label}\nwant ${wantList.join(',')}\ngot  ${gotList.join(',')}`);
      }
      const wantOther = moved(otherClient(written), c);
      const gotOther = otherClient(after);
      if (JSON.stringify(gotOther) !== JSON.stringify(wantOther)) {
        problems.push(`ical.js ${label}\nwant ${wantOther.join(',')}\ngot  ${gotOther.join(',')}`);
      }
      compared++;
    }
    expect(problems.slice(0, 6)).toEqual([]);
    expect(compared).toBe(300);
  }, 120_000);
});

function seriesText(lines: string[]): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'BEGIN:VEVENT',
    'UID:u1',
    'DTSTAMP:20200101T000000Z',
    'SUMMARY:S',
    ...lines,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

describe('moving the start of a series with date and date time exclusions', () => {
  it('keeps both exclusions when a timed series moves to the evening in New York', () => {
    // ical.js sorts exclusions by instant but compares them by day: a date left a date next to
    // a date time exclusion hid the occurrence the date time one belongs to.
    const ics = seriesText([
      'DTSTART:20260303T180000Z',
      'DURATION:PT1H',
      'RRULE:FREQ=DAILY;COUNT=6',
      'EXDATE;VALUE=DATE:20260305',
      'EXDATE:20260304T180000',
    ]);
    const after = updateEvent(
      ics,
      { start: '2026-08-20T20:30:00', timeZone: 'America/New_York' },
      OWN,
    );
    expect(after).not.toMatch(/^EXDATE;VALUE=DATE/m);
    // 4 and 5 March are excluded, 20:30 in New York is 00:30 UTC of the next day.
    const want = [0, 3, 4, 5].map((k) => `S ${Date.UTC(2026, 7, 21 + k, 0, 30)}`);
    expect(listed(after)).toEqual(want);
    expect(otherClient(after)).toEqual(want);
  });

  it('writes a date as a date time in the form of DTSTART', () => {
    const ics = seriesText([
      'DTSTART;TZID=Europe/Berlin:20260303T230000',
      'DURATION:PT1H',
      'RRULE:FREQ=DAILY;COUNT=4',
      'EXDATE;VALUE=DATE:20260305',
      'EXDATE;TZID=Europe/Berlin:20260304T230000',
    ]);
    const after = updateEvent(ics, { start: '2026-10-24T22:00:00' }, OWN).split('\r\n');
    expect(after).toContain('EXDATE;TZID=Europe/Berlin:20261026T220000');
    expect(after).toContain('EXDATE;TZID=Europe/Berlin:20261025T220000');
    expect(after.filter((l) => l.startsWith('EXDATE'))).toHaveLength(2);
  });

  it('writes a date and a date time naming one occurrence once', () => {
    const ics = seriesText([
      'DTSTART;TZID=Europe/Berlin:20260303T090000',
      'DURATION:PT1H',
      'RRULE:FREQ=DAILY;COUNT=5',
      'EXDATE;VALUE=DATE:20260305',
      'EXDATE;TZID=Europe/Berlin:20260305T090000',
    ]);
    const after = updateEvent(ics, { start: '2026-03-10T09:00:00' }, OWN);
    expect(after.match(/^EXDATE/gm)).toHaveLength(1);
    expect(listed(after)).toHaveLength(4);
  });

  it('leaves the dates of an all day series dates', () => {
    const ics = seriesText([
      'DTSTART;VALUE=DATE:20260303',
      'DTEND;VALUE=DATE:20260304',
      'RRULE:FREQ=DAILY;COUNT=4',
      'EXDATE;VALUE=DATE:20260305',
    ]);
    expect(updateEvent(ics, { start: '2026-03-10' }, OWN)).toMatch(/^EXDATE;VALUE=DATE:20260312$/m);
  });

  it('excludes every occurrence of the day a date names', () => {
    const ics = seriesText([
      'DTSTART;TZID=Europe/Berlin:20260303T090000',
      'DURATION:PT10M',
      'RRULE:FREQ=DAILY;COUNT=8;BYHOUR=9,15',
      'EXDATE;VALUE=DATE:20260305',
      'EXDATE:20260306T080000Z',
    ]);
    const after = updateEvent(
      ics,
      { start: '2026-08-20T09:00:00', timeZone: 'America/New_York' },
      OWN,
    );
    expect(after).not.toMatch(/^EXDATE;VALUE=DATE/m);
    // 9:00 and 15:00 in New York (UTC-4) on 20 and 21 August, 15:00 on 23 August.
    const want = [
      Date.UTC(2026, 7, 20, 13),
      Date.UTC(2026, 7, 20, 19),
      Date.UTC(2026, 7, 21, 13),
      Date.UTC(2026, 7, 21, 19),
      Date.UTC(2026, 7, 23, 19),
    ].map((ms) => `S ${ms}`);
    // The list of this server does not expand BYHOUR, ical.js does.
    expect(otherClient(after)).toEqual(want);
  });

  it('keeps a date when the series is too long to find its occurrences', () => {
    // A series of minutes without an end has more occurrences before the date than are walked.
    const ics = seriesText([
      'DTSTART;TZID=Europe/Berlin:20260303T090000',
      'DURATION:PT1M',
      'RRULE:FREQ=MINUTELY',
      'EXDATE;VALUE=DATE:20260601',
    ]);
    const after = updateEvent(ics, { start: '2026-03-04T09:00:00' }, OWN);
    expect(after).toMatch(/^EXDATE;VALUE=DATE:20260602$/m);
  });
});

describe('moving the start of a random series with date and date time exclusions', () => {
  /** The occurrences of the series without its EXDATE, as ical.js reads the text as written. */
  const withoutExclusions = (ics: string) =>
    otherClient(updateEvent(ics.replace(/^EXDATE[^\r]*\r\n/gm, ''), { summary: 'S' }, OWN));

  /**
   * A daily series, with two hours a day half the time, and exclusions named by a date (every
   * occurrence of its day) or by a date time. The occurrences it keeps are worked out from the
   * exclusions, not read from ical.js, which skips one occurrence per date.
   */
  function exclusionCase(): { c: Case; excludedMs: Set<number> } {
    const frame = pick(ZONES);
    const other = pick(OTHER);
    const hours = random() < 0.5;
    const startWall = Date.UTC(2026, between(0, 11), between(1, 28), between(0, 17), pick([0, 30]));
    const f = fieldsOf(startWall);
    const rule = `RRULE:FREQ=DAILY;COUNT=${between(6, 10)}${hours ? `;BYHOUR=${f.hour},${f.hour + 6}` : ''}`;
    const base = ['SUMMARY:S', startLine(frame, startWall), 'DURATION:PT10M', rule];
    const all = withoutExclusions(seriesText(base.slice(1))).map((e) => Number(e.split(' ')[1]));
    const excludedMs = new Set<number>();
    const lines = [...base];
    for (let n = between(1, 3); n > 0; n--) {
      const ms = pick(all);
      const wall = wallOf(frame, ms);
      const form = pick(['date', 'date', 'zone', 'utc', 'other']);
      lines.push(valueLine('EXDATE', form, frame, wall, other));
      for (const o of all) {
        if (
          form !== 'date' ? o === ms : Math.floor(wallOf(frame, o) / DAY) === Math.floor(wall / DAY)
        ) {
          excludedMs.add(o);
        }
      }
    }
    const newFrame = random() < 0.5 ? frame : pick(ZONES.filter((z) => z !== 'floating'));
    // A rule with BYHOUR keeps its hours, so the series moves by whole days there.
    const newWall = Date.UTC(
      2026,
      between(0, 11),
      between(1, 28),
      hours ? f.hour : between(0, 17),
      hours ? f.minute : pick([0, 30]),
    );
    return {
      c: { ics: seriesText(lines.slice(1)), frame, startWall, newFrame, newWall },
      excludedMs,
    };
  }

  it('keeps the occurrences a date or a date time excluded excluded', () => {
    const started = Date.now();
    const problems: string[] = [];
    let several = 0;
    for (let i = 0; i < 40; i++) {
      const { c, excludedMs } = exclusionCase();
      const all = withoutExclusions(c.ics);
      const keptBefore = all.filter((e) => !excludedMs.has(Number(e.split(' ')[1])));
      if (excludedMs.size > 1) several++;
      const f = fieldsOf(c.newWall);
      const start = `${f.year}-${two(f.month)}-${two(f.day)}T${two(f.hour)}:${two(f.minute)}:00`;
      const timeZone = c.newFrame === 'floating' ? 'UTC' : c.newFrame;
      const after = updateEvent(c.ics, { start, timeZone }, OWN);
      const want = moved(keptBefore, c);
      // The list of this server does not expand BYHOUR, ical.js does.
      const readers: Array<[string, string[]]> = [['ical.js', otherClient(after)]];
      if (!c.ics.includes('BYHOUR')) readers.push(['list', listed(after)]);
      for (const [name, got] of readers) {
        if (JSON.stringify(got) !== JSON.stringify(want)) {
          problems.push(
            `${name} ${i} ${c.frame} -> ${timeZone} ${start}\n${c.ics}\nwant ${want}\ngot  ${got}`,
          );
        }
      }
    }
    expect(problems.slice(0, 3)).toEqual([]);
    // Some cases must exclude more than one occurrence, or a date next to several would not show.
    expect(several).toBeGreaterThan(3);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

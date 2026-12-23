import ICAL from 'ical.js';
import { describe, expect, it } from 'vitest';
import { parseObject, updateEventDetailed } from '../src/icloud/ical.js';

/*
 * Every IANA zone Node knows, read and written through a generated
 * VTIMEZONE: ical.js has to give the offsets Intl gives, at random
 * instants (fixed seed) between 1970 and 2060. Reading covers the years
 * of the value and of the range read, writing every year from the value
 * to the end of the horizon of buildVTimezone.
 */

const ZONES = Intl.supportedValuesOf('timeZone');
const DAY = 86_400_000;
const NOW_YEAR = new Date().getUTCFullYear();

let seed = 20261106;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (a: number, b: number) => a + Math.floor(random() * (b - a + 1));

// The reference, independent of src/icloud/timezone.ts.
const reference = new Map<string, Intl.DateTimeFormat>();
const US_DATE_TIME = /^(\d+)\/(\d+)\/(\d+), (\d+):(\d+):(\d+)$/;
function intlOffsetSeconds(ms: number, zone: string): number {
  let f = reference.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    reference.set(zone, f);
  }
  const m = US_DATE_TIME.exec(f.format(ms));
  if (!m) throw new Error(`unexpected Intl output ${f.format(ms)}`);
  const local = Date.UTC(+m[3]!, +m[1]! - 1, +m[2]!, +m[4]!, +m[5]!, +m[6]!);
  return (local - Math.floor(ms / 1000) * 1000) / 1000;
}

function weekly(zone: string, year: number): string {
  const day = `${year}${String(between(1, 12)).padStart(2, '0')}${String(between(1, 28)).padStart(2, '0')}`;
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'BEGIN:VEVENT',
    'UID:6A1D2C3B-0000-4000-8000-000000000003',
    'DTSTAMP:20200101T000000Z',
    `DTSTART;TZID=${zone}:${day}T090000`,
    'DURATION:PT1H',
    'RRULE:FREQ=WEEKLY',
    'SUMMARY:Weekly',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

function zoneOf(root: ICAL.Component, tzid: string): ICAL.Timezone {
  const comp = root
    .getAllSubcomponents('vtimezone')
    .find((z) => z.getFirstPropertyValue('tzid') === tzid);
  if (!comp) throw new Error(`no VTIMEZONE for ${tzid}`);
  return new ICAL.Timezone(comp);
}

const HOUR = 3_600_000;

/* How many comparisons ran, so a test that skips everything does not pass. */
const checked = { utcToLocal: 0, localToUtc: 0, nextToChange: 0 };

function localToUtc(tz: ICAL.Timezone, ms: number, offsetSeconds: number): number {
  const local = new Date(ms + offsetSeconds * 1000);
  const time = ICAL.Time.fromData(
    {
      year: local.getUTCFullYear(),
      month: local.getUTCMonth() + 1,
      day: local.getUTCDate(),
      hour: local.getUTCHours(),
      minute: local.getUTCMinutes(),
      second: local.getUTCSeconds(),
      isDate: false,
    },
    tz,
  );
  return time.toUnixTime() * 1000;
}

/**
 * Differences between ical.js with `tz` and Intl at `ms`. ical.js converts
 * from UTC with the offset at the UTC time read as local time, which is
 * wrong for up to the offset itself before a change, so that direction is
 * only checked 15 hours away from a change. Local to UTC is checked where
 * the local time exists once (3 hours away) and the offset has no seconds
 * (local mean time). No zone stays in an offset for less than six days, so
 * the two ends of a window tell whether it holds a change.
 */
function probe(zone: string, tz: ICAL.Timezone, ms: number, label: string): string[] {
  const out: string[] = [];
  const exact = intlOffsetSeconds(ms, zone);
  const iso = new Date(ms).toISOString();
  const holds = (hours: number) =>
    [ms - hours * HOUR, ms + hours * HOUR].every((t) => intlOffsetSeconds(t, zone) === exact);
  if (!holds(3)) return out;
  if (holds(15)) {
    // Generated offsets are whole minutes, the same rounding as offsetMinutes.
    const want = Math.round(exact / 60) * 60;
    const got = ICAL.Time.fromJSDate(new Date(ms), true).convertToZone(tz).utcOffset();
    checked.utcToLocal++;
    if (got !== want) out.push(`${label} ${zone} ${iso} UTC to local ${got} want ${want}`);
  }
  if (exact % 60 !== 0) return out;
  const back = localToUtc(tz, ms, exact);
  checked.localToUtc++;
  if (back !== ms) out.push(`${label} ${zone} ${iso} local to UTC off by ${(back - ms) / 1000} s`);
  return out;
}

function sample(
  zone: string,
  tz: ICAL.Timezone,
  fromMs: number,
  toMs: number,
  count: number,
  label: string,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const ms = Math.floor((fromMs + random() * (toMs - fromMs)) / 1000) * 1000;
    out.push(...probe(zone, tz, ms, label));
  }
  return out;
}

/** The changes of a zone in a UTC year by Intl, to the second. */
function changesIn(zone: string, year: number): number[] {
  const out: number[] = [];
  const end = Date.UTC(year + 1, 0, 1);
  let t = Date.UTC(year, 0, 1);
  let offset = intlOffsetSeconds(t, zone);
  while (t < end) {
    const next = Math.min(t + 6 * DAY, end);
    if (intlOffsetSeconds(next, zone) === offset) {
      t = next;
      continue;
    }
    let lo = t;
    let hi = next;
    while (hi - lo > 1000) {
      const mid = Math.floor((lo + hi) / 2000) * 1000;
      if (intlOffsetSeconds(mid, zone) === offset) lo = mid;
      else hi = mid;
    }
    out.push(hi);
    offset = intlOffsetSeconds(hi, zone);
    t = hi;
  }
  return out;
}

/** Local to UTC an hour (and the size of the change) before and after every change of `year`. */
function aroundChanges(zone: string, tz: ICAL.Timezone, year: number, label: string): string[] {
  const out: string[] = [];
  for (const at of changesIn(zone, year)) {
    const step = Math.abs(intlOffsetSeconds(at, zone) - intlOffsetSeconds(at - 1000, zone)) * 1000;
    for (const ms of [at - step - HOUR, at + step + HOUR]) {
      const exact = intlOffsetSeconds(ms, zone);
      if (exact % 60 !== 0) continue;
      const back = localToUtc(tz, ms, exact);
      checked.nextToChange++;
      const iso = new Date(ms).toISOString();
      if (back !== ms)
        out.push(`${label} ${zone} ${iso} next to a change off by ${(back - ms) / 1000} s`);
    }
  }
  return out;
}

describe('generated time zones for all IANA zones', () => {
  it('match Intl when read and when written', { timeout: 120_000 }, () => {
    expect(ZONES.length).toBeGreaterThan(300);
    const problems: string[] = [];
    for (const zone of ZONES) {
      const year = between(1970, 2055);
      const text = weekly(zone, year);

      // Read a month somewhere between 1970 and 2060, as a list call does.
      const fromMs = Date.UTC(between(1970, 2060), between(0, 11), between(1, 28));
      const toMs = fromMs + 31 * DAY;
      const read = zoneOf(parseObject(text, 'VEVENT', { fromMs, toMs }).root, zone);
      problems.push(...sample(zone, read, fromMs, toMs, 12, 'read range'));
      problems.push(
        ...sample(zone, read, Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1), 6, 'read value'),
      );
      problems.push(...aroundChanges(zone, read, new Date(fromMs).getUTCFullYear(), 'read range'));
      problems.push(...aroundChanges(zone, read, year, 'read value'));

      // Written, as another client reads it: from the value up to the end of the horizon.
      const written = updateEventDetailed(
        text,
        { summary: 'Renamed' },
        { organizer: { addresses: [] }, now: new Date('2026-03-01T00:00:00Z') },
      ).text;
      const lastYear = Math.max(year + 2, NOW_YEAR + 2) + 30;
      const tz = zoneOf(ICAL.Component.fromString(written), zone);
      const end = Math.min(lastYear, 2060);
      problems.push(
        ...sample(zone, tz, Date.UTC(year, 0, 1), Date.UTC(end + 1, 0, 1), 24, 'written'),
      );
      for (let k = 0; k < 2; k++)
        problems.push(...aroundChanges(zone, tz, between(year, end), 'written'));
    }
    expect(problems.slice(0, 20)).toEqual([]);
    expect(checked.utcToLocal).toBeGreaterThan(ZONES.length * 30);
    expect(checked.localToUtc).toBeGreaterThan(ZONES.length * 30);
    expect(checked.nextToChange).toBeGreaterThan(1000);
  });
});

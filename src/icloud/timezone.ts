/*
 * Time zone helpers on top of Intl: conversions between instants and local
 * date times of an IANA zone, and VTIMEZONE generation for iCalendar
 * (docs/architecture.md, "Content returned to the agent"). Node ships the
 * IANA database through Intl, so no zone data is bundled. ical.js resolves a
 * TZID only through a VTIMEZONE in the same VCALENDAR, which is why events
 * we write, and events from other clients that lack one, get a generated
 * definition.
 */

export interface LocalFields {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

// Names like "Europe/Berlin" or "UTC". Offsets such as "+02:00" are valid for Intl but not IANA names.
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/;

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatter(zone: string): Intl.DateTimeFormat | null {
  let f = formatters.get(zone);
  if (f === undefined) {
    try {
      f = ZONE_NAME.test(zone)
        ? new Intl.DateTimeFormat('en-US', {
            timeZone: zone,
            hourCycle: 'h23',
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: 'numeric',
            minute: 'numeric',
            second: 'numeric',
          })
        : null;
    } catch {
      f = null;
    }
    formatters.set(zone, f);
  }
  return f;
}

/** True when Intl knows `zone` and it looks like an IANA name. */
export function isValidTimeZone(zone: string): boolean {
  return zone.length <= 64 && formatter(zone) !== null;
}

function fmt(zone: string): Intl.DateTimeFormat {
  const f = formatter(zone);
  if (!f) throw new Error(`unknown time zone ${JSON.stringify(zone.slice(0, 64))}`);
  return f;
}

// What the en-US formatter gives for years after 0: "7/4/2026, 13:05:00".
const US_DATE_TIME = /^(\d{1,2})\/(\d{1,2})\/(\d{1,5}), (\d{2}):(\d{2}):(\d{2})$/;

/** The local date and time Intl gives, with an offset of local mean time to the second. */
function intlFields(ms: number, zone: string): LocalFields {
  const f = fmt(zone);
  // format() is about four times faster than formatToParts(), and VTIMEZONE generation asks
  // for the offset of every third day of every covered year.
  const m = US_DATE_TIME.exec(f.format(ms));
  if (m) {
    return {
      year: Number(m[3]),
      month: Number(m[1]),
      day: Number(m[2]),
      hour: Number(m[4]),
      minute: Number(m[5]),
      second: Number(m[6]),
    };
  }
  const out: LocalFields = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const part of f.formatToParts(new Date(ms))) {
    if (part.type in out) out[part.type as keyof LocalFields] = Number(part.value);
  }
  return out;
}

/**
 * UTC offset of a zone at an instant in minutes (positive east of
 * Greenwich). Offsets of local mean time with seconds (Africa/Monrovia
 * -00:44:30 until 1972) are rounded, as iCalendar and ical.js know whole
 * minutes only.
 */
export function offsetMinutes(ms: number, zone: string): number {
  const f = intlFields(ms, zone);
  const asUtc = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
}

/**
 * Local date and time of an instant in a zone: the instant plus
 * offsetMinutes, so that local time and offset always fit together and
 * match the generated VTIMEZONE, also where Intl knows an offset with
 * seconds.
 */
export function localFields(ms: number, zone: string): LocalFields {
  return wallFields(Math.floor(ms / 1000) * 1000 + offsetMinutes(ms, zone) * 60_000);
}

/**
 * The instant of a local date and time. For a repeated hour (clocks going
 * back) the first occurrence wins, for a skipped hour (clocks going
 * forward) the offset from before the gap applies, as RFC 5545 says.
 */
export function instantOfLocal(f: LocalFields, zone: string): number {
  const guess = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
  const before = offsetMinutes(guess - 86_400_000, zone);
  const after = offsetMinutes(guess + 86_400_000, zone);
  const valid: number[] = [];
  for (const offset of new Set([before, after])) {
    const t = guess - offset * 60_000;
    if (offsetMinutes(t, zone) === offset) valid.push(t);
  }
  if (valid.length > 0) return Math.min(...valid);
  return guess - before * 60_000;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** `+02:00` style offset for ISO 8601. */
export function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** `+0200` style offset for iCalendar. */
function icalOffset(minutes: number): string {
  return formatOffset(minutes).replace(':', '');
}

/** Local fields as `YYYY-MM-DDTHH:MM:SS`. */
export function formatLocal(f: LocalFields): string {
  return `${pad(f.year, 4)}-${pad(f.month)}-${pad(f.day)}T${pad(f.hour)}:${pad(f.minute)}:${pad(f.second)}`;
}

/** An instant as ISO 8601 with the offset of `zone` at that instant. */
export function formatInZone(ms: number, zone: string): string {
  return `${formatLocal(localFields(ms, zone))}${formatOffset(offsetMinutes(ms, zone))}`;
}

/* ------------------------------------------------------------ VTIMEZONE */

/**
 * Years a generated VTIMEZONE is built for. Years of calendar objects
 * outside them are not looked at (tzidsOf in src/icloud/ical.ts warns about
 * them), so a value in 9990 cannot make the zone, or the expansion of its
 * rules in ical.js, cost thousands of years.
 */
export const ZONE_MIN_YEAR = 1900;
export const ZONE_MAX_YEAR = 2100;

/**
 * Years after the last requested one that a generated VTIMEZONE covers as
 * well when the zone changed its offset in the last three requested years.
 * An ongoing RRULE is only written when it matches Intl in all of them, so
 * another client reading a written series decades later still gets the
 * offsets Intl knows today.
 */
export const ZONE_HORIZON_YEARS = 30;

interface Transition {
  /** Instant of the change, a whole second. */
  atMs: number;
  /** Offsets in minutes before and after. */
  from: number;
  to: number;
}

const DAY = 86_400_000;
/*
 * The shortest stay in another offset before a zone went back is 167 hours
 * (Asia/Gaza 2040 and America/Recife 2000 in the IANA data of Node 22,
 * searched from 1900 to 2130). A step of six days does not step over such
 * a stay and keeps a year at 61 lookups.
 */
const STEP = 6 * DAY;
const HOUR = 3_600_000;

const scanFormatters = new Map<string, Intl.DateTimeFormat>();
// "31, 23:05:00": the day of the month and the time, a third faster to format than a full date.
const DAY_TIME = /^(\d{1,2}), (\d{2}):(\d{2}):(\d{2})$/;

/**
 * offsetMinutes for the scan for changes, from the day of the month and
 * the time alone: offsets stay within a day, so the day differs from the
 * one in UTC by at most one.
 */
function scanOffset(ms: number, zone: string): number {
  const id = zoneId(zone);
  let f = scanFormatters.get(id);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: id,
      hourCycle: 'h23',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    scanFormatters.set(id, f);
  }
  const m = DAY_TIME.exec(f.format(ms));
  if (!m) return offsetMinutes(ms, zone);
  const utc = new Date(Math.floor(ms / 1000) * 1000);
  let days = Number(m[1]) - utc.getUTCDate();
  if (days > 1) days = -1;
  else if (days < -1) days = 1;
  const seconds =
    days * 86_400 +
    (Number(m[2]) - utc.getUTCHours()) * 3600 +
    (Number(m[3]) - utc.getUTCMinutes()) * 60 +
    (Number(m[4]) - utc.getUTCSeconds());
  return Math.round(seconds / 60);
}

function findTransitions(zone: string, startMs: number, endMs: number): Transition[] {
  const out: Transition[] = [];
  let t = startMs;
  let offset = scanOffset(t, zone);
  while (t < endMs) {
    const next = Math.min(t + STEP, endMs);
    if (scanOffset(next, zone) === offset) {
      t = next;
      continue;
    }
    let lo = t;
    let hi = next;
    const narrow = (limit: number) => {
      while (hi - lo > limit) {
        const mid = Math.floor((lo + hi) / 2);
        if (scanOffset(mid, zone) === offset) lo = mid;
        else hi = mid;
      }
    };
    // Most changes happen on a full hour UTC: down to an hour, then try the full hour in it.
    narrow(HOUR);
    const full = Math.ceil(lo / HOUR) * HOUR;
    if (full > lo && full <= hi) {
      if (scanOffset(full, zone) === offset) lo = full;
      else if (scanOffset(full - 1000, zone) === offset) [lo, hi] = [full - 1000, full];
      else hi = full - 1000;
    }
    narrow(1000);
    // The change lies after lo and at or before hi, less than a second apart, and changes
    // happen on whole seconds.
    const at = Math.floor(hi / 1000) * 1000;
    const to = scanOffset(hi, zone);
    out.push({ atMs: scanOffset(at, zone) === to ? at : hi, from: offset, to });
    offset = to;
    t = hi;
  }
  return out;
}

/* The canonical zone name, so that "europe/berlin" and "Europe/Berlin" share cache entries. */
const zoneIds = new WeakMap<Intl.DateTimeFormat, string>();

function zoneId(zone: string): string {
  const f = fmt(zone);
  let id = zoneIds.get(f);
  if (id === undefined) {
    id = f.resolvedOptions().timeZone;
    zoneIds.set(f, id);
  }
  return id;
}

/* Changes per zone and UTC year. Bounded by the zones Intl knows and the years asked for. */
const yearCache = new Map<string, Transition[]>();
const YEAR_CACHE_MAX = 200_000;

/** The changes of a zone from 1 January of `year` UTC (exclusive) to the next one (inclusive). */
function transitionsOfYear(zone: string, year: number): Transition[] {
  const key = `${zoneId(zone)}|${year}`;
  let list = yearCache.get(key);
  if (list === undefined) {
    list = findTransitions(zone, Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1));
    if (yearCache.size >= YEAR_CACHE_MAX) yearCache.clear();
    yearCache.set(key, list);
  }
  return list;
}

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function weekdayOf(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

type Kind = 'STANDARD' | 'DAYLIGHT';

interface Observance {
  kind: Kind;
  from: number;
  to: number;
  /** Local wall clock time just before the change. */
  start: LocalFields;
  rule?: string;
  /** Instant of the change. */
  atMs: number;
}

const kindOf = (t: Transition): Kind => (t.to > t.from ? 'DAYLIGHT' : 'STANDARD');

function wallFields(ms: number): LocalFields {
  const wall = new Date(ms);
  return {
    year: wall.getUTCFullYear(),
    month: wall.getUTCMonth() + 1,
    day: wall.getUTCDate(),
    hour: wall.getUTCHours(),
    minute: wall.getUTCMinutes(),
    second: wall.getUTCSeconds(),
  };
}

function observanceOf(t: Transition): Observance {
  return {
    atMs: t.atMs,
    kind: kindOf(t),
    from: t.from,
    to: t.to,
    start: wallFields(t.atMs + t.from * 60_000),
  };
}

const nameFormatters = new Map<string, Intl.DateTimeFormat | null>();

function shortName(zone: string, ms: number): string | undefined {
  const id = zoneId(zone);
  let f = nameFormatters.get(id);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-GB', { timeZone: id, timeZoneName: 'short' });
    } catch {
      f = null;
    }
    nameFormatters.set(id, f);
  }
  return f?.formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName')?.value;
}

/**
 * A yearly rule of one month and weekday: the last such weekday of the
 * month, or the first one on or after `firstDay` (the second Sunday is the
 * first Sunday on or after the 8th, Asia/Jerusalem starts on the Friday on
 * or after 23 March).
 */
interface YearlyRule {
  month: number;
  weekday: number;
  firstDay: number | 'last';
  text: string;
}

function dayOf(rule: YearlyRule, year: number): number {
  if (rule.firstDay === 'last') {
    const last = daysInMonth(year, rule.month);
    return last - ((weekdayOf(year, rule.month, last) - rule.weekday + 7) % 7);
  }
  return rule.firstDay + ((rule.weekday - weekdayOf(year, rule.month, rule.firstDay) + 7) % 7);
}

/**
 * The yearly rules that give every observance of `tail`, simplest first,
 * none when they differ in offsets, month, weekday or wall clock time or two
 * fall into one year. Whether a rule also holds in the years between and
 * after them is for ruleHolds to say.
 */
function candidateRules(tail: Observance[]): YearlyRule[] {
  const first = tail[0];
  if (!first || tail.length < 2) return [];
  if (new Set(tail.map((o) => o.start.year)).size !== tail.length) return [];
  const sig = (o: Observance) =>
    `${o.from}|${o.to}|${o.start.month}|${o.start.hour}:${o.start.minute}:${o.start.second}|${weekdayOf(o.start.year, o.start.month, o.start.day)}`;
  const want = sig(first);
  if (tail.some((o) => sig(o) !== want)) return [];
  const { month } = first.start;
  const weekday = weekdayOf(first.start.year, month, first.start.day);
  const days = tail.map((o) => o.start.day);
  const lo = Math.min(...days);
  const hi = Math.max(...days);
  const head = `FREQ=YEARLY;BYMONTH=${month};BYDAY=`;
  const out: YearlyRule[] = [];
  if (tail.every((o) => o.start.day + 7 > daysInMonth(o.start.year, month))) {
    out.push({ month, weekday, firstDay: 'last', text: `${head}-1${WEEKDAYS[weekday]}` });
  }
  const nth = Math.ceil(lo / 7);
  if (Math.ceil(hi / 7) === nth && nth <= 4) {
    out.push({ month, weekday, firstDay: nth * 7 - 6, text: `${head}${nth}${WEEKDAYS[weekday]}` });
  }
  // Seven days that exist in every year of the month, so the weekday falls on one of them.
  const shortest = month === 2 ? 28 : daysInMonth(2001, month);
  for (let d = Math.max(1, hi - 6); d <= Math.min(lo, shortest - 6); d++) {
    if (d === nth * 7 - 6) continue;
    const monthDays = Array.from({ length: 7 }, (_, i) => d + i).join(',');
    out.push({
      month,
      weekday,
      firstDay: d,
      text: `${head}${WEEKDAYS[weekday]};BYMONTHDAY=${monthDays}`,
    });
  }
  return out;
}

const localYearOf = (t: Transition) => new Date(t.atMs + t.from * 60_000).getUTCFullYear();

/**
 * True when Intl has, in every year from `fromYear` to `toYear`,
 * exactly one change of the kind of `first`, and it is the one `rule` gives
 * with the offsets and wall clock time of `first`. Years between two covered
 * ranges count too: another client reads them, and an ongoing rule must not
 * invent daylight saving time in a year a zone skipped it (Europe/Riga in
 * 2000).
 */
function ruleHolds(
  zone: string,
  first: Observance,
  rule: YearlyRule,
  fromYear: number,
  toYear: number,
): boolean {
  const { hour, minute, second } = first.start;
  for (let y = fromYear; y <= toYear; y++) {
    const expected =
      Date.UTC(y, rule.month - 1, dayOf(rule, y), hour, minute, second) - first.from * 60_000;
    const found = [y - 1, y, y + 1]
      .flatMap((year) => transitionsOfYear(zone, year))
      .filter((t) => kindOf(t) === first.kind && localYearOf(t) === y);
    const only = found[0];
    if (
      found.length !== 1 ||
      only!.atMs !== expected ||
      only!.from !== first.from ||
      only!.to !== first.to
    ) {
      return false;
    }
  }
  return true;
}

const icalLocal = (f: LocalFields) =>
  `${pad(f.year, 4)}${pad(f.month)}${pad(f.day)}T${pad(f.hour)}${pad(f.minute)}${pad(f.second)}`;

const icalUtc = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');

/**
 * The observances of one kind as written: the changes before the latest
 * yearly rule each on their own, the rule from its first change on as one
 * observance with its RRULE. The rule has to hold, checked against Intl,
 * in every year from its first change to its last one. A rule that holds
 * up to `endYear` (the end of the horizon) is ongoing, without UNTIL unless
 * `bounded`. Any other (a zone that dropped daylight saving time) ends with
 * UNTIL at its last change.
 */
function observancesOf(
  zone: string,
  list: Observance[],
  endYear: number,
  bounded: boolean,
): Observance[] {
  for (let i = 0; i < list.length - 1; i++) {
    const tail = list.slice(i);
    const first = tail[0]!;
    const last = tail[tail.length - 1]!;
    for (const rule of candidateRules(tail)) {
      if (!ruleHolds(zone, first, rule, first.start.year, last.start.year)) continue;
      // The change of the last year can fall into the next UTC year, which is not looked at.
      const ongoing = ruleHolds(zone, first, rule, last.start.year + 1, endYear);
      const until = ongoing && !bounded ? '' : `;UNTIL=${icalUtc(last.atMs)}`;
      return [...list.slice(0, i), { ...first, rule: `${rule.text}${until}` }];
    }
  }
  return list;
}

const vtzCache = new Map<string, string>();
/* Keys carry years taken from calendar objects of other people, so the cache is bounded. */
const VTZ_CACHE_MAX = 512;

/** Year ranges sorted, overlapping and adjacent ones joined. */
function mergeYears(ranges: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

export interface VTimezoneOptions {
  /**
   * Every RRULE ends with UNTIL, also an ongoing one. For a TZID with values
   * after ZONE_MAX_YEAR: ical.js expands an ongoing rule up to the year of
   * every value it converts, which takes seconds for a value in 9990.
   */
  bounded?: boolean;
}

/**
 * A VTIMEZONE (CRLF separated lines) for an IANA zone, right for the years
 * `fromYear` to `toYear`, the further ranges in `more` and the
 * ZONE_HORIZON_YEARS after the last of them. Years are clamped to one
 * before ZONE_MIN_YEAR and one after ZONE_MAX_YEAR.
 *
 * It starts with one observance at the start of every range that holds the
 * offset Intl gives there, so a time before the first change of a range is
 * not read with offset 0 by ical.js, and a range without any change keeps
 * the offset of its own years. Then every change of the covered years: the
 * changes of one kind that follow the latest yearly rule, checked against
 * Intl for every year it spans (gaps between ranges included), as one
 * observance with its RRULE, which goes on after the horizon only when it
 * holds up to its end, every other change on its own (a zone whose rules
 * changed, the USA in 2007, the EU in 1996).
 */
export function buildVTimezone(
  zone: string,
  fromYear: number,
  toYear: number,
  more: Array<[number, number]> = [],
  options: VTimezoneOptions = {},
): string {
  const clamp = (y: number) => {
    if (!Number.isInteger(y)) throw new Error(`invalid year ${String(y)}`);
    return Math.min(Math.max(y, ZONE_MIN_YEAR - 1), ZONE_MAX_YEAR + 1);
  };
  const asked = mergeYears(
    [[fromYear, toYear] as [number, number], ...more].map(
      ([a, b]) => [clamp(Math.min(a, b)), clamp(Math.max(a, b))] as [number, number],
    ),
  );
  const bounded = options.bounded === true;
  const key = `${zone}|${asked.map((r) => r.join('-')).join(',')}|${bounded}`;
  const cached = vtzCache.get(key);
  if (cached) return cached;
  fmt(zone);
  const lastYear = asked[asked.length - 1]![1];
  const endYear = lastYear + ZONE_HORIZON_YEARS;
  // A zone without a change in its last three years gets no horizon: no rule can go on, and
  // looking at thirty more years costs about 2000 lookups in Intl.
  const changing = [lastYear - 2, lastYear - 1, lastYear].some(
    (y) => transitionsOfYear(zone, y).length > 0,
  );
  const ranges = changing ? mergeYears([...asked, [lastYear + 1, endYear]]) : asked;
  const lines = ['BEGIN:VTIMEZONE', `TZID:${zone}`, `X-LIC-LOCATION:${zone}`];
  const emit = (o: Observance) => {
    lines.push(`BEGIN:${o.kind}`);
    const name = shortName(zone, o.atMs + 1000);
    if (name) lines.push(`TZNAME:${name}`);
    lines.push(
      `TZOFFSETFROM:${icalOffset(o.from)}`,
      `TZOFFSETTO:${icalOffset(o.to)}`,
      `DTSTART:${icalLocal(o.start)}`,
    );
    if (o.rule) lines.push(`RRULE:${o.rule}`);
    lines.push(`END:${o.kind}`);
  };
  // The offset at the start of every range. The changes between two ranges are not written,
  // without it the last change before a gap would hold until the first one after it.
  for (const [year] of ranges) {
    const at = Date.UTC(year, 0, 1);
    const offset = scanOffset(at, zone);
    emit({
      kind: 'STANDARD',
      from: offset,
      to: offset,
      start: wallFields(at + offset * 60_000),
      atMs: at,
    });
  }
  const all: Observance[] = [];
  for (const [a, b] of ranges) {
    for (let y = a; y <= b; y++) all.push(...transitionsOfYear(zone, y).map(observanceOf));
  }
  for (const kind of ['DAYLIGHT', 'STANDARD'] as const) {
    observancesOf(
      zone,
      all.filter((o) => o.kind === kind),
      endYear,
      bounded,
    ).forEach(emit);
  }
  lines.push('END:VTIMEZONE');
  const text = lines.join('\r\n');
  if (vtzCache.size >= VTZ_CACHE_MAX) vtzCache.clear();
  vtzCache.set(key, text);
  return text;
}

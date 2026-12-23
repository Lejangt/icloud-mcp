import { randomUUID } from 'node:crypto';
import ICAL from 'ical.js';
import { ICloudError } from './errors.js';
import {
  buildVTimezone,
  formatInZone,
  formatLocal,
  formatOffset,
  instantOfLocal,
  isValidTimeZone,
  localFields,
  type LocalFields,
  ZONE_MAX_YEAR,
  ZONE_MIN_YEAR,
} from './timezone.js';

/*
 * Event and todo model to and from iCalendar, docs/architecture.md,
 * "Content returned to the agent". Changes parse the stored object, change
 * the fields of the model and serialize it again, so every property and
 * component the model does not know (X- properties, attachments, Apple
 * extensions, VTIMEZONEs of other clients) survives an update.
 *
 * Time zones: the model takes ISO 8601 with an offset, or a local date time
 * plus an IANA zone name. Zoned times are written with TZID and a VTIMEZONE
 * generated from Intl (see timezone.ts), because ical.js resolves a TZID
 * only through a VTIMEZONE in the same calendar.
 */

export type ObjectKind = 'VEVENT' | 'VTODO';

const PRODID = '-//Lejangt//icloud-mcp//EN';
/** Upper bound for recurrence steps visited per object, a guard against rules that run for centuries. */
const MAX_ITERATIONS = 100_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/*
 * Limits for objects from iCloud. Calendar objects in shared calendars and
 * invitations are written by other people, and ical.js works through them
 * synchronously, so size and the number of time zones (each one needs a
 * generated VTIMEZONE, see timezone.ts) are bounded before any work starts.
 */
/** Largest calendar object that is read, in characters. */
export const MAX_OBJECT_CHARS = 1_048_576;
/** Most distinct TZID values in one calendar object. */
export const MAX_TZIDS = 10;

function invalid(message: string): ICloudError {
  return new ICloudError(message, { service: 'caldav', code: 'invalid' });
}

export type UnreadableReason =
  'size' | 'time-zones' | 'timeout' | 'budget' | 'crashed' | 'participant';

/**
 * A calendar object that is not read because it is too large, refers to too
 * many time zones, or could not be processed in time. Tools report it as
 * unreadable with a warning instead of its content.
 */
export class UnreadableObjectError extends ICloudError {
  override name = 'UnreadableObjectError';
  readonly reason: UnreadableReason;
  constructor(reason: UnreadableReason, message: string) {
    super(message, {
      service: 'caldav',
      code:
        reason === 'size'
          ? 'too-large'
          : reason === 'crashed' || reason === 'participant'
            ? 'invalid'
            : 'timeout',
    });
    this.reason = reason;
  }
}

const shown = (value: string) =>
  JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}...` : value);

/* ------------------------------------------------------------------ When */

/** A point in time as the model takes it. */
export type When =
  | { kind: 'date'; year: number; month: number; day: number }
  | { kind: 'utc'; ms: number }
  | { kind: 'zoned'; zone: string; fields: LocalFields; ms: number }
  | { kind: 'floating'; fields: LocalFields; ms: number };

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?$/;
const UTC_NAMES = new Set(['UTC', 'Etc/UTC', 'Z']);

function checkDate(year: number, month: number, day: number, text: string): void {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    month < 1 ||
    month > 12 ||
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    throw invalid(`${shown(text)} is not a valid calendar date.`);
  }
}

/**
 * Parses `YYYY-MM-DD` (a date) or `YYYY-MM-DDTHH:MM[:SS]` with an optional
 * `Z` or `+01:00` offset. Without an offset `timeZone` (an IANA name) says
 * where the local time is, and it is required. With an offset and a
 * `timeZone` the instant is converted into that zone.
 */
export function parseWhen(input: string, timeZone?: string): When {
  const text = input.trim();
  const date = DATE_RE.exec(text);
  if (date) {
    const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])] as const;
    checkDate(year, month, day, text);
    return { kind: 'date', year, month, day };
  }
  const m = DATETIME_RE.exec(text);
  if (!m) {
    throw invalid(
      `${shown(text)} is not an ISO 8601 date (2026-03-28) or date time (2026-03-28T10:00:00+01:00).`,
    );
  }
  const f: LocalFields = {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
    second: Number(m[6] ?? 0),
  };
  checkDate(f.year, f.month, f.day, text);
  if (f.hour > 23 || f.minute > 59 || f.second > 59) {
    throw invalid(`${shown(text)} has an invalid time of day.`);
  }
  if (timeZone !== undefined && !UTC_NAMES.has(timeZone) && !isValidTimeZone(timeZone)) {
    throw invalid(
      `${shown(timeZone)} is not an IANA time zone name such as "Europe/Berlin" or "America/New_York".`,
    );
  }
  const wall = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
  const offset = m[7];
  if (offset !== undefined) {
    let ms = wall;
    if (offset.toUpperCase() !== 'Z') {
      const sign = offset.startsWith('-') ? -1 : 1;
      const digits = offset.slice(1).replace(':', '');
      const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || 0);
      if (minutes > 14 * 60 + 59) throw invalid(`${shown(text)} has an invalid UTC offset.`);
      ms = wall - sign * minutes * 60_000;
    }
    if (timeZone !== undefined && !UTC_NAMES.has(timeZone)) {
      return { kind: 'zoned', zone: timeZone, fields: localFields(ms, timeZone), ms };
    }
    return { kind: 'utc', ms };
  }
  if (timeZone === undefined) {
    throw invalid(
      `${shown(text)} has no UTC offset. Add one (2026-03-28T10:00:00+01:00) or pass timeZone with an IANA name.`,
    );
  }
  if (UTC_NAMES.has(timeZone)) return { kind: 'utc', ms: wall };
  return { kind: 'zoned', zone: timeZone, fields: f, ms: instantOfLocal(f, timeZone) };
}

/** Milliseconds since the epoch. A date counts as UTC midnight. */
export function whenMs(w: When): number {
  return w.kind === 'date' ? Date.UTC(w.year, w.month - 1, w.day) : w.ms;
}

export function whenIsDate(w: When): w is Extract<When, { kind: 'date' }> {
  return w.kind === 'date';
}

function fieldsOfUtc(ms: number): LocalFields {
  const d = new Date(ms);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

/** `w` moved by a number of milliseconds (whole days for a date). */
export function shiftWhen(w: When, deltaMs: number): When {
  switch (w.kind) {
    case 'date': {
      const f = fieldsOfUtc(whenMs(w) + Math.round(deltaMs / DAY) * DAY);
      return { kind: 'date', year: f.year, month: f.month, day: f.day };
    }
    case 'utc':
      return { kind: 'utc', ms: w.ms + deltaMs };
    case 'zoned': {
      const ms = w.ms + deltaMs;
      const fields = isValidTimeZone(w.zone)
        ? localFields(ms, w.zone)
        : fieldsOfUtc(
            Date.UTC(
              w.fields.year,
              w.fields.month - 1,
              w.fields.day,
              w.fields.hour,
              w.fields.minute,
              w.fields.second,
            ) + deltaMs,
          );
      return { kind: 'zoned', zone: w.zone, fields, ms };
    }
    case 'floating': {
      const ms = w.ms + deltaMs;
      return { kind: 'floating', fields: fieldsOfUtc(ms), ms };
    }
  }
}

const p2 = (n: number) => String(n).padStart(2, '0');
const dateText = (y: number, m: number, d: number) =>
  `${String(y).padStart(4, '0')}-${p2(m)}-${p2(d)}`;

/*
 * Properties are built from jCal, not with setValue(), because setValue()
 * caches the raw string as the decoded value, and a date time read back
 * from it would not resolve its TZID.
 */
function addProp(
  comp: ICAL.Component,
  name: string,
  type: string,
  value: string,
  tzid?: string,
): ICAL.Property {
  const prop = new ICAL.Property([name, tzid !== undefined ? { tzid } : {}, type, value]);
  comp.addProperty(prop);
  return prop;
}

/** The jCal type, value and TZID of `w`. */
function jcalOf(w: When): { type: 'date' | 'date-time'; value: string; tzid?: string } {
  switch (w.kind) {
    case 'date':
      return { type: 'date', value: dateText(w.year, w.month, w.day) };
    case 'utc':
      return { type: 'date-time', value: `${formatLocal(fieldsOfUtc(w.ms))}Z` };
    case 'zoned':
      return { type: 'date-time', value: formatLocal(w.fields), tzid: w.zone };
    case 'floating':
      return { type: 'date-time', value: formatLocal(w.fields) };
  }
}

/** Adds a property `name` with the value `w`. */
function addWhen(comp: ICAL.Component, name: string, w: When): ICAL.Property {
  const j = jcalOf(w);
  return addProp(comp, name, j.type, j.value, j.tzid);
}

/** Replaces the property `name` by a value for `w`. */
function putWhen(comp: ICAL.Component, name: string, w: When): void {
  comp.removeAllProperties(name);
  addWhen(comp, name, w);
}

/** A value of an iCalendar property as a `When`. */
export function whenOfTime(t: ICAL.Time): When {
  if (t.isDate) return { kind: 'date', year: t.year, month: t.month, day: t.day };
  const fields: LocalFields = {
    year: t.year,
    month: t.month,
    day: t.day,
    hour: t.hour,
    minute: t.minute,
    second: t.second,
  };
  const ms = t.toUnixTime() * 1000;
  const tzid = t.zone?.tzid;
  if (tzid === 'UTC') return { kind: 'utc', ms };
  if (tzid === undefined || tzid === 'floating') {
    return {
      kind: 'floating',
      fields,
      ms: Date.UTC(
        fields.year,
        fields.month - 1,
        fields.day,
        fields.hour,
        fields.minute,
        fields.second,
      ),
    };
  }
  return { kind: 'zoned', zone: tzid, fields, ms };
}

/** ISO 8601 text of a `When`: a date, a UTC time with Z, a time with the offset of its zone, or a floating local time. */
export function formatWhen(w: When): string {
  switch (w.kind) {
    case 'date':
      return dateText(w.year, w.month, w.day);
    case 'utc':
      return `${formatLocal(fieldsOfUtc(w.ms))}Z`;
    case 'zoned':
      return isValidTimeZone(w.zone)
        ? formatInZone(w.ms, w.zone)
        : `${formatLocal(w.fields)}${formatOffset(
            Math.round(
              (Date.UTC(
                w.fields.year,
                w.fields.month - 1,
                w.fields.day,
                w.fields.hour,
                w.fields.minute,
                w.fields.second,
              ) -
                w.ms) /
                60_000,
            ),
          )}`;
    case 'floating':
      return formatLocal(w.fields);
  }
}

export function zoneOf(w: When): string | undefined {
  return w.kind === 'zoned' ? w.zone : w.kind === 'utc' ? 'UTC' : undefined;
}

/* --------------------------------------------------------------- objects */

export interface ParsedObject {
  root: ICAL.Component;
  kind: ObjectKind;
  /** The component without RECURRENCE-ID, or the first one when there is none. */
  master: ICAL.Component;
  /** Components with RECURRENCE-ID (changed single occurrences). */
  overrides: ICAL.Component[];
  /** Notes about how the object was read (time zones read as UTC), shown to the agent. */
  warnings: string[];
  /**
   * The VTIMEZONEs the object came with for TZIDs that are no IANA name, as
   * jCal. They are read as UTC but written back unchanged, so an update
   * does not move the event for the clients that know the zone.
   */
  foreignZones: Map<string, unknown[]>;
  /**
   * Upper case names of the other top level components of the object
   * besides `kind` and VTIMEZONE (a VTODO next to a VEVENT). A change or a
   * DELETE acts on the whole resource, so it would act on these as well.
   */
  otherComponents: string[];
}

/** The years a TZID is used with in an object. */
interface ZoneYears {
  min: number;
  max: number;
  /** Every year of a value, sorted. */
  years: number[];
  /** A value lies before ZONE_MIN_YEAR or after ZONE_MAX_YEAR. */
  outside: boolean;
}

/**
 * TZID values of all components except VTIMEZONEs, nested ones (VALARM)
 * included, with the years of the values written with them. A year that
 * cannot be read counts as the current year. One before ZONE_MIN_YEAR or
 * after ZONE_MAX_YEAR only sets `outside`: the generated zone is not built
 * for it (buildVTimezone), when no other value is left the current year
 * counts.
 */
function tzidsOf(root: ICAL.Component): Map<string, ZoneYears> {
  const found = new Map<string, { years: Set<number>; outside: boolean }>();
  const now = new Date().getUTCFullYear();
  const visit = (comp: ICAL.Component) => {
    for (const prop of comp.getAllProperties()) {
      const tzid = prop.getParameter('tzid');
      if (typeof tzid !== 'string') continue;
      let known = found.get(tzid);
      if (!known) {
        known = { years: new Set(), outside: false };
        found.set(tzid, known);
      }
      for (const value of prop.jCal.slice(3)) {
        const first: unknown = Array.isArray(value) ? value[0] : value;
        const read = Number(String(first ?? '').slice(0, 4));
        if (!Number.isInteger(read) || !/^\d{4}/.test(String(first ?? ''))) {
          known.years.add(now);
        } else if (read < ZONE_MIN_YEAR || read > ZONE_MAX_YEAR) {
          known.outside = true;
        } else {
          known.years.add(read);
        }
      }
    }
    for (const sub of comp.getAllSubcomponents()) {
      if (sub.name !== 'vtimezone') visit(sub);
    }
  };
  for (const comp of root.getAllSubcomponents()) {
    if (comp.name !== 'vtimezone') visit(comp);
  }
  const out = new Map<string, ZoneYears>();
  for (const [tzid, { years, outside }] of found) {
    const sorted = years.size > 0 ? [...years].sort((a, b) => a - b) : [now];
    out.set(tzid, { min: sorted[0]!, max: sorted[sorted.length - 1]!, years: sorted, outside });
  }
  return out;
}

/** The range a list or free/busy call reads, see zoneFor. */
export interface ZoneCover {
  fromMs: number;
  toMs: number;
}

/**
 * A generated VTIMEZONE for `tzid`, right for every value written with it
 * and, for a series, for all later years: from the year before the first
 * value to two years after the last one, for a series to two years after
 * now as well, and the horizon of buildVTimezone after that, so the latest
 * yearly rule of the zone goes on after it. With `cover` (a read of a
 * range) only the years around each value and the years of the range,
 * which is all a walk from shortly before the range (alignedSeries) and the
 * values shown need, so a series from long ago stays cheap to read. A TZID
 * with a value outside ZONE_MIN_YEAR to ZONE_MAX_YEAR, or read for a range
 * outside them, gets rules that end (VTimezoneOptions.bounded).
 */
function zoneFor(
  tzid: string,
  years: ZoneYears,
  recurring: boolean,
  cover?: ZoneCover,
): ICAL.Component {
  const now = new Date().getUTCFullYear();
  if (cover !== undefined) {
    const from = new Date(cover.fromMs).getUTCFullYear();
    const to = new Date(cover.toMs).getUTCFullYear();
    // A range outside the years is refused by the tools (checkRange), this keeps it cheap here.
    const outside = from < ZONE_MIN_YEAR || to > ZONE_MAX_YEAR;
    const options = { bounded: years.outside || outside };
    return ICAL.Component.fromString(
      buildVTimezone(
        tzid,
        years.min - 1,
        years.min + 2,
        [...years.years.map((y): [number, number] => [y - 1, y + 1]), [from - 1, to + 1]],
        options,
      ),
    );
  }
  const last = recurring ? Math.max(years.max + 2, now + 2) : years.max + 2;
  return ICAL.Component.fromString(
    buildVTimezone(tzid, years.min - 1, last, [], { bounded: years.outside }),
  );
}

/** A VTIMEZONE that maps `tzid` to UTC, built through the API so the name cannot add lines. */
function utcZone(tzid: string): ICAL.Component {
  const zone = new ICAL.Component('vtimezone');
  zone.addPropertyWithValue('tzid', tzid);
  const standard = new ICAL.Component('standard');
  addProp(standard, 'tzoffsetfrom', 'utc-offset', '+00:00');
  addProp(standard, 'tzoffsetto', 'utc-offset', '+00:00');
  addProp(standard, 'dtstart', 'date-time', '1970-01-01T00:00:00');
  zone.addSubcomponent(standard);
  return zone;
}

/**
 * Replaces every VTIMEZONE of an object from iCloud by a generated one. A
 * VTIMEZONE is free form: its observances carry their own RRULEs, and
 * ical.js expands them synchronously whenever a time in that zone is read,
 * so one with FREQ=SECONDLY stops the process. Generated definitions only
 * hold yearly rules. A TZID that is no IANA name (an Outlook name, a typo)
 * is read as UTC with a warning, its original definition is kept aside for
 * writing back. Must run before any date value is read, because ical.js
 * caches the zone it found per value.
 */
function replaceTimezones(
  root: ICAL.Component,
  recurring: boolean,
  cover?: ZoneCover,
): { warnings: string[]; foreignZones: Map<string, unknown[]> } {
  const originals = new Map<string, unknown[]>();
  for (const zone of root.getAllSubcomponents('vtimezone')) {
    const tzid = zone.getFirstProperty('tzid')?.jCal[3];
    if (typeof tzid === 'string' && !originals.has(tzid)) originals.set(tzid, zone.jCal);
    root.removeSubcomponent(zone);
  }
  const used = tzidsOf(root);
  if (used.size > MAX_TZIDS) {
    throw new UnreadableObjectError(
      'time-zones',
      `The calendar object refers to ${used.size} time zones, at most ${MAX_TZIDS} are read. It is treated as unreadable.`,
    );
  }
  const warnings: string[] = [];
  const foreignZones = new Map<string, unknown[]>();
  for (const [tzid, years] of used) {
    if (isValidTimeZone(tzid)) {
      root.addSubcomponent(zoneFor(tzid, years, recurring, cover));
      if (years.outside) {
        warnings.push(
          `The time zone ${shown(tzid)} is used with times before ${ZONE_MIN_YEAR} or after ${ZONE_MAX_YEAR}, their UTC offset is a guess.`,
        );
      }
      continue;
    }
    root.addSubcomponent(utcZone(tzid));
    const original = originals.get(tzid);
    if (original) foreignZones.set(tzid, original);
    warnings.push(
      `The time zone ${shown(tzid)} is not an IANA zone name, its times are read as UTC.`,
    );
  }
  return { warnings, foreignZones };
}

/**
 * Writes a generated VTIMEZONE for every TZID Intl knows, right for every
 * value of the object as it is written now (zoneFor), in place of the one
 * it had: a change can move times into years the old definition did not
 * cover. TZIDs that are no IANA name keep theirs (foreignZones). Before
 * the first date value of a new object is read, because ical.js caches the
 * value with the zone it found, and floating when there was none.
 */
function ensureTimezones(root: ICAL.Component, recurring: boolean): void {
  for (const [tzid, years] of tzidsOf(root)) {
    if (!isValidTimeZone(tzid)) continue;
    for (const zone of root.getAllSubcomponents('vtimezone')) {
      if (String(zone.getFirstPropertyValue('tzid')) === tzid) root.removeSubcomponent(zone);
    }
    root.addSubcomponent(zoneFor(tzid, years, recurring));
  }
}

/** Removes VTIMEZONEs no property refers to any more. */
function pruneTimezones(root: ICAL.Component): void {
  const used = new Set(tzidsOf(root).keys());
  for (const zone of root.getAllSubcomponents('vtimezone')) {
    if (!used.has(String(zone.getFirstPropertyValue('tzid')))) root.removeSubcomponent(zone);
  }
}

/**
 * Parses a calendar object. Every VTIMEZONE is replaced by a generated one
 * (replaceTimezones). Throws UnreadableObjectError for an object above
 * MAX_OBJECT_CHARS or MAX_TZIDS.
 */
export function parseObject(text: string, kind: ObjectKind, cover?: ZoneCover): ParsedObject {
  if (text.length > MAX_OBJECT_CHARS) {
    throw new UnreadableObjectError(
      'size',
      `The calendar object has ${text.length} characters, at most ${MAX_OBJECT_CHARS} are read. It is treated as unreadable.`,
    );
  }
  let root: ICAL.Component;
  try {
    root = ICAL.Component.fromString(text);
  } catch {
    throw invalid('The calendar object is not valid iCalendar data.');
  }
  if (root.name !== 'vcalendar') throw invalid('The calendar object is not a VCALENDAR.');
  const name = kind.toLowerCase();
  const comps = root.getAllSubcomponents(name);
  const first = comps[0];
  if (!first) throw invalid(`The calendar object holds no ${kind}.`);
  const recurring = comps.some((c) => c.hasProperty('rrule') || c.hasProperty('rdate'));
  const { warnings, foreignZones } = replaceTimezones(root, recurring, cover);
  const master = comps.find((c) => !c.hasProperty('recurrence-id')) ?? first;
  return {
    root,
    kind,
    master,
    overrides: comps.filter((c) => c !== master),
    warnings,
    foreignZones,
    otherComponents: otherComponentsOf(root, name),
  };
}

/** Top level component names of `root` other than `name` and vtimezone, upper case, each once. */
function otherComponentsOf(root: ICAL.Component, name: string): string[] {
  const names = new Set<string>();
  for (const comp of root.getAllSubcomponents()) {
    if (comp.name !== name && comp.name !== 'vtimezone') names.add(comp.name.toUpperCase());
  }
  return [...names];
}

/**
 * The ORGANIZER and ATTENDEE values of every top level component of an
 * object except VTIMEZONE, whatever its type (VEVENT, VTODO, VJOURNAL or
 * any other), without reading times or time zones. Used before a whole
 * calendar is deleted, where every object goes. Throws for an object above
 * MAX_OBJECT_CHARS or one that is not a VCALENDAR.
 */
export function objectParticipants(text: string): Participants {
  if (text.length > MAX_OBJECT_CHARS) {
    throw new UnreadableObjectError(
      'size',
      `The calendar object has ${text.length} characters, at most ${MAX_OBJECT_CHARS} are read. It is treated as unreadable.`,
    );
  }
  let root: ICAL.Component;
  try {
    root = ICAL.Component.fromString(text);
  } catch {
    throw invalid('The calendar object is not valid iCalendar data.');
  }
  if (root.name !== 'vcalendar') throw invalid('The calendar object is not a VCALENDAR.');
  return participantsOfComponents(root.getAllSubcomponents().filter((c) => c.name !== 'vtimezone'));
}

/**
 * iCalendar text of the object. VTIMEZONEs that were read as UTC go out as
 * the object brought them, so other clients keep the local times.
 */
export function serializeObject(obj: ParsedObject): string {
  const swapped: Array<[ICAL.Component, ICAL.Component]> = [];
  for (const zone of obj.root.getAllSubcomponents('vtimezone')) {
    const tzid = zone.getFirstProperty('tzid')?.jCal[3];
    const original = typeof tzid === 'string' ? obj.foreignZones.get(tzid) : undefined;
    if (!original) continue;
    const restored = new ICAL.Component(structuredClone(original));
    obj.root.removeSubcomponent(zone);
    obj.root.addSubcomponent(restored);
    swapped.push([restored, zone]);
  }
  try {
    return `${obj.root.toString()}\r\n`;
  } finally {
    // The parsed object keeps reading the zone as UTC.
    for (const [restored, zone] of swapped) {
      obj.root.removeSubcomponent(restored);
      obj.root.addSubcomponent(zone);
    }
  }
}

/* ------------------------------------------------------------- read side */

export interface Person {
  address: string;
  name?: string;
}

export interface Attendee extends Person {
  status: string;
  role?: string;
  rsvp?: boolean;
  type?: string;
}

export interface AlarmData {
  action: string;
  /** The TRIGGER as iCalendar text, for example -PT15M. */
  trigger: string;
  /** For a trigger before the start (or the due time of a todo) in minutes. */
  minutesBefore?: number;
  /** An absolute trigger. */
  at?: string;
  /** Set when the trigger is relative to the end instead of the start. */
  relativeTo?: 'end';
  /**
   * The ATTENDEE values of the alarm as written: an EMAIL alarm mails them
   * the alarm when a client triggers it, so they count as participants of
   * the event (participantsOf).
   */
  attendees?: string[];
}

export interface EventData {
  uid: string;
  summary: string;
  start: string;
  end: string;
  allDay: boolean;
  /** IANA name, `UTC`, or undefined for floating times. */
  timeZone?: string;
  location?: string;
  description?: string;
  url?: string;
  status?: string;
  availability: 'busy' | 'free';
  organizer?: Person;
  attendees: Attendee[];
  alarms: AlarmData[];
  /** RRULE of the series, set on the master and on its occurrences. */
  recurrence?: string;
  /** Original start of an occurrence, usable as `occurrence` in update and delete tools. */
  recurrenceId?: string;
  /** True for an event that repeats (master or occurrence). */
  recurring: boolean;
  sequence?: number;
  /** X-APPLE-STRUCTURED-LOCATION as Apple Calendar writes it, every part of it. */
  structuredLocation?: StructuredLocation;
  /** X-APPLE-CREATOR-IDENTITY, the bundle id of the app that wrote the event. */
  creatorApp?: string;
  /** X-APPLE-CREATOR-TEAM-IDENTITY, the team id of that app. */
  creatorTeam?: string;
  /** RDATE values: further dates of the series, as `start` writes them, a period as `start/end`. */
  additionalDates?: string[];
  /** EXDATE values: dates left out of the series. */
  excludedDates?: string[];
}

/**
 * The place iOS and macOS attach to an event: a geo: URI with the title,
 * the address and further parameters (radius, map handle). Shown in full
 * in a question, so it does not count as hidden content.
 */
export interface StructuredLocation {
  /** The value, usually `geo:<lat>,<lon>`. */
  value: string;
  title?: string;
  address?: string;
  /** Every other parameter by upper case name, list values joined with a comma. */
  parameters: Record<string, string>;
}

const STRUCTURED_LOCATION = 'x-apple-structured-location';
/**
 * Value types whose value a question shows as the text that is written.
 * Any other type (DURATION, DATE, BINARY, TIME and the like) is read and
 * written by ical.js in its own form, so the question would show some
 * other text than the one that goes out, or none.
 */
const TEXT_TYPES = new Set(['text', 'unknown', 'uri']);

/** True when `prop` has one value of a text type, so a question can show it as written. */
function textual(prop: ICAL.Property): boolean {
  const values = prop.jCal.slice(3);
  return (
    TEXT_TYPES.has(String(prop.jCal[2])) && values.length === 1 && typeof values[0] === 'string'
  );
}

/** True when a structured location has one text value, so it can be shown as written. */
function structuredValueOk(prop: ICAL.Property): boolean {
  return textual(prop);
}

/** The structured location of `comp`, undefined without one or with a value that is not text. */
function structuredLocationOf(comp: ICAL.Component): StructuredLocation | undefined {
  const prop = comp.getFirstProperty(STRUCTURED_LOCATION);
  if (!prop || !structuredValueOk(prop)) return undefined;
  const params = (prop.jCal[1] ?? {}) as Record<string, unknown>;
  const text = (raw: unknown) => (Array.isArray(raw) ? raw : [raw]).map((v) => String(v)).join(',');
  const parameters: Record<string, string> = {};
  for (const [key, raw] of Object.entries(params)) {
    if (key !== 'x-title' && key !== 'x-address') parameters[key.toUpperCase()] = text(raw);
  }
  return {
    value: prop.jCal[3] as string,
    ...(params['x-title'] !== undefined ? { title: text(params['x-title']) } : {}),
    ...(params['x-address'] !== undefined ? { address: text(params['x-address']) } : {}),
    parameters,
  };
}

/**
 * The first value of a property, undefined when ical.js cannot read it (a
 * VALUE type that does not fit the text, such as SUMMARY;VALUE=DATE-TIME).
 * For values that are only shown: one odd property must not make an event
 * from someone else unreadable. hiddenContent reports such a property.
 */
function readValue(comp: ICAL.Component, name: string): unknown {
  try {
    return comp.getFirstPropertyValue(name);
  } catch {
    return undefined;
  }
}

function textOf(comp: ICAL.Component, name: string): string | undefined {
  const v = readValue(comp, name);
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/** RECURRENCE-ID of `comp` as a time, undefined without one or when it is not a time. */
function ridOf(comp: ICAL.Component): ICAL.Time | undefined {
  const v = readValue(comp, 'recurrence-id');
  return v instanceof ICAL.Time ? v : undefined;
}

export function addressOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const m = /^mailto:(.+)$/i.exec(value.trim());
  const address = m?.[1]?.trim();
  return address && address.includes('@') ? address : undefined;
}

function paramText(prop: ICAL.Property, name: string): string | undefined {
  const v = prop.getParameter(name);
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function personOf(prop: ICAL.Property): Person | undefined {
  const address = addressOf(participantValue(prop));
  if (!address) return undefined;
  const name = paramText(prop, 'cn');
  return { address, ...(name ? { name } : {}) };
}

export function attendeesOf(comp: ICAL.Component): Attendee[] {
  const out: Attendee[] = [];
  for (const prop of comp.getAllProperties('attendee')) {
    const person = personOf(prop);
    if (!person) continue;
    const role = paramText(prop, 'role');
    const rsvp = paramText(prop, 'rsvp');
    const type = paramText(prop, 'cutype');
    out.push({
      ...person,
      status: (paramText(prop, 'partstat') ?? 'NEEDS-ACTION').toLowerCase(),
      ...(role ? { role: role.toLowerCase() } : {}),
      ...(rsvp ? { rsvp: rsvp.toUpperCase() === 'TRUE' } : {}),
      ...(type ? { type: type.toLowerCase() } : {}),
    });
  }
  return out;
}

export function organizerOf(comp: ICAL.Component): Person | undefined {
  const prop = comp.getFirstProperty('organizer');
  return prop ? personOf(prop) : undefined;
}

export function alarmsOf(comp: ICAL.Component): AlarmData[] {
  const out: AlarmData[] = [];
  for (const alarm of comp.getAllSubcomponents('valarm')) {
    const prop = alarm.getFirstProperty('trigger');
    if (!prop) continue;
    const value = prop.getFirstValue();
    const action = (textOf(alarm, 'action') ?? 'DISPLAY').toLowerCase();
    const attendees = participantsOfComponents([alarm]).attendees;
    const who = attendees.length > 0 ? { attendees } : {};
    if (value instanceof ICAL.Duration) {
      const related = paramText(prop, 'related')?.toUpperCase() === 'END';
      const seconds = value.toSeconds();
      out.push({
        action,
        trigger: value.toString(),
        ...(related ? { relativeTo: 'end' as const } : {}),
        ...(seconds <= 0 ? { minutesBefore: Math.round(-seconds / 60) } : {}),
        ...who,
      });
    } else if (value instanceof ICAL.Time) {
      out.push({
        action,
        trigger: String(prop.jCal[3]),
        at: formatWhen(whenOfTime(value)),
        ...who,
      });
    }
  }
  return out;
}

function recurrenceOf(comp: ICAL.Component): string | undefined {
  const v = comp.getFirstPropertyValue('rrule');
  return v instanceof ICAL.Recur ? v.toString() : undefined;
}

function sequenceOf(comp: ICAL.Component): number | undefined {
  const v = comp.getFirstPropertyValue('sequence');
  return typeof v === 'number' ? v : undefined;
}

/** The fields of an event that every occurrence of one component shares. */
export type EventBase = Omit<
  EventData,
  'start' | 'end' | 'allDay' | 'timeZone' | 'recurrenceId' | 'recurring'
>;

/** The fields of an event that differ between occurrences of one component. */
export interface OccurrenceTimes {
  start: string;
  end: string;
  allDay: boolean;
  timeZone?: string;
  recurrenceId?: string;
  recurring: boolean;
}

/** The shared fields of `comp`, a master or a changed occurrence of `master`. */
export function eventBaseOf(comp: ICAL.Component, master: ICAL.Component): EventBase {
  const location = textOf(comp, 'location');
  const description = textOf(comp, 'description');
  const url = textOf(comp, 'url');
  const status = textOf(comp, 'status');
  const organizer = organizerOf(comp);
  const recurrence = recurrenceOf(master);
  const sequence = sequenceOf(comp);
  const structuredLocation = structuredLocationOf(comp);
  const creatorApp = textOf(comp, 'x-apple-creator-identity');
  const additionalDates = datesOf(comp, 'rdate');
  const excludedDates = datesOf(comp, 'exdate');
  const creatorTeam = textOf(comp, 'x-apple-creator-team-identity');
  return {
    uid: textOf(comp, 'uid') ?? '',
    summary: textOf(comp, 'summary') ?? '',
    ...(location ? { location } : {}),
    ...(description ? { description } : {}),
    ...(url ? { url } : {}),
    ...(status ? { status: status.toLowerCase() } : {}),
    availability: textOf(comp, 'transp')?.toUpperCase() === 'TRANSPARENT' ? 'free' : 'busy',
    ...(organizer ? { organizer } : {}),
    attendees: attendeesOf(comp),
    alarms: alarmsOf(comp),
    ...(recurrence ? { recurrence } : {}),
    ...(sequence !== undefined ? { sequence } : {}),
    ...(structuredLocation !== undefined ? { structuredLocation } : {}),
    ...(creatorApp !== undefined ? { creatorApp } : {}),
    ...(creatorTeam !== undefined ? { creatorTeam } : {}),
    ...(additionalDates.length > 0 ? { additionalDates } : {}),
    ...(excludedDates.length > 0 ? { excludedDates } : {}),
  };
}

/**
 * The values of every RDATE or EXDATE of `comp` as text, each value once
 * in the order written. A value ical.js cannot read is shown as written
 * (hiddenContent reports it).
 */
function datesOf(comp: ICAL.Component, name: string): string[] {
  const out: string[] = [];
  for (const prop of comp.getAllProperties(name)) {
    let values: unknown[];
    try {
      values = prop.getValues();
    } catch {
      values = prop.jCal.slice(3);
    }
    for (const v of values) {
      if (v instanceof ICAL.Time) out.push(formatWhen(whenOfTime(v)));
      else if (v instanceof ICAL.Period) {
        const end = v.end ? formatWhen(whenOfTime(v.end)) : String(v.duration);
        out.push(`${formatWhen(whenOfTime(v.start))}/${end}`);
      } else out.push(JSON.stringify(v) ?? String(v));
    }
  }
  return out;
}

function occurrenceTimesOf(
  start: ICAL.Time,
  end: ICAL.Time,
  recurrenceId: ICAL.Time | undefined,
  master: ICAL.Component,
): OccurrenceTimes {
  const s = whenOfTime(start);
  const e = whenOfTime(end);
  const zone = zoneOf(s);
  return {
    start: formatWhen(s),
    end: formatWhen(e),
    allDay: s.kind === 'date',
    ...(zone ? { timeZone: zone } : {}),
    ...(recurrenceId ? { recurrenceId: formatWhen(whenOfTime(recurrenceId)) } : {}),
    recurring:
      master.hasProperty('rrule') || master.hasProperty('rdate') || recurrenceId !== undefined,
  };
}

/** One event from its shared fields and the times of one occurrence, in the usual key order. */
export function joinEvent(base: EventBase, times: OccurrenceTimes): EventData {
  return {
    uid: base.uid,
    summary: base.summary,
    start: times.start,
    end: times.end,
    allDay: times.allDay,
    ...(times.timeZone !== undefined ? { timeZone: times.timeZone } : {}),
    ...(base.location !== undefined ? { location: base.location } : {}),
    ...(base.description !== undefined ? { description: base.description } : {}),
    ...(base.url !== undefined ? { url: base.url } : {}),
    ...(base.status !== undefined ? { status: base.status } : {}),
    availability: base.availability,
    ...(base.organizer !== undefined ? { organizer: base.organizer } : {}),
    attendees: base.attendees,
    alarms: base.alarms,
    ...(base.recurrence !== undefined ? { recurrence: base.recurrence } : {}),
    ...(times.recurrenceId !== undefined ? { recurrenceId: times.recurrenceId } : {}),
    recurring: times.recurring,
    ...(base.sequence !== undefined ? { sequence: base.sequence } : {}),
    ...(base.structuredLocation !== undefined
      ? { structuredLocation: base.structuredLocation }
      : {}),
    ...(base.creatorApp !== undefined ? { creatorApp: base.creatorApp } : {}),
    ...(base.creatorTeam !== undefined ? { creatorTeam: base.creatorTeam } : {}),
    ...(base.additionalDates !== undefined ? { additionalDates: base.additionalDates } : {}),
    ...(base.excludedDates !== undefined ? { excludedDates: base.excludedDates } : {}),
  };
}

function eventFrom(
  comp: ICAL.Component,
  start: ICAL.Time,
  end: ICAL.Time,
  recurrenceId: ICAL.Time | undefined,
  master: ICAL.Component,
): EventData {
  return joinEvent(eventBaseOf(comp, master), occurrenceTimesOf(start, end, recurrenceId, master));
}

function eventTimes(comp: ICAL.Component): { start: ICAL.Time; end: ICAL.Time } {
  const ev = new ICAL.Event(comp);
  return { start: ev.startDate, end: ev.endDate };
}

/** The event as stored: the master component, or the single override of an object that has only that. */
export function describeEvent(obj: ParsedObject): EventData {
  const { start, end } = eventTimes(obj.master);
  const rid = ridOf(obj.master);
  return eventFrom(obj.master, start, end, rid, obj.master);
}

/** Changed single occurrences of a series, as stored. */
export function describeOverrides(obj: ParsedObject): EventData[] {
  return obj.overrides.map((comp) => {
    const { start, end } = eventTimes(comp);
    const rid = ridOf(comp);
    return eventFrom(comp, start, end, rid, obj.master);
  });
}

/* ------------------------------------------------- what a question shows */

/*
 * The content of an event that a confirmation question shows
 * (eventDetails in src/tools/calendar.ts) or that carries no free text.
 * Everything else counts as hidden: writing such an object into a
 * calendar that other people see would pass it on unseen. Structural
 * values and parameters count as without free text only when they have
 * the form or one of the values RFC 5545 defines for them.
 */

/** Shown properties that hold one value: a second one would not be shown. */
const SHOWN_ONCE = new Set([
  'summary',
  'dtstart',
  'dtend',
  'duration',
  'location',
  'description',
  'url',
  'status',
  'transp',
  'rrule',
  'recurrence-id',
  'organizer',
  STRUCTURED_LOCATION,
  'x-apple-creator-identity',
  'x-apple-creator-team-identity',
]);
/** Shown properties whose value is text: any other value type is not shown as it is. */
const SHOWN_TEXT = new Set(['summary', 'location', 'description', 'url', 'status']);
/**
 * Properties without free text and the value types they may have: time
 * stamps, dates, numbers. ical.js keeps a number as a number, so text in
 * SEQUENCE or PRIORITY does not survive serializeForAudience.
 */
const TYPED: Record<string, readonly string[]> = {
  dtstart: ['date', 'date-time'],
  dtend: ['date', 'date-time'],
  'recurrence-id': ['date', 'date-time'],
  duration: ['duration'],
  dtstamp: ['date-time'],
  created: ['date-time'],
  'last-modified': ['date-time'],
  sequence: ['integer'],
  priority: ['integer'],
  exdate: ['date', 'date-time'],
  rdate: ['date', 'date-time', 'period'],
};
/** Fixed values of a few properties: the value has to match. */
const FIXED_VALUES: Record<string, RegExp> = {
  class: /^(PUBLIC|PRIVATE|CONFIDENTIAL)$/i,
  transp: /^(OPAQUE|TRANSPARENT)$/i,
  'x-apple-travel-advisory-behavior': /^(AUTOMATIC|DISABLED)$/i,
  // The app that wrote the event, shown in a question: a bundle id such as com.apple.mobilecal
  // (at most 155 characters, 2 to 6 labels) and a team id of ten characters with a digit.
  'x-apple-creator-identity': /^(?=.{1,155}$)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+){1,5}$/,
  'x-apple-creator-team-identity': /^(?=[A-Z]*\d)[A-Z0-9]{10}$/,
};
/**
 * Parameters without free text and the values they may have (RFC 5545
 * 3.2, RFC 6638 7). TZID has to be an IANA zone name, see knownZone. CN
 * is shown with ORGANIZER and ATTENDEE, EMAIL only as the address.
 */
const PARAM_VALUES: Record<string, RegExp> = {
  value:
    /^(BINARY|BOOLEAN|CAL-ADDRESS|DATE|DATE-TIME|DURATION|FLOAT|INTEGER|PERIOD|RECUR|TEXT|TIME|URI|UTC-OFFSET)$/i,
  range: /^THISANDFUTURE$/i,
  related: /^(START|END)$/i,
  role: /^(CHAIR|REQ-PARTICIPANT|OPT-PARTICIPANT|NON-PARTICIPANT)$/i,
  partstat: /^(NEEDS-ACTION|ACCEPTED|DECLINED|TENTATIVE|DELEGATED|COMPLETED|IN-PROCESS)$/i,
  rsvp: /^(TRUE|FALSE)$/i,
  cutype: /^(INDIVIDUAL|GROUP|RESOURCE|ROOM|UNKNOWN)$/i,
  'schedule-status': /^\d\.\d{1,3}(\.\d{1,3})?$/,
  'schedule-agent': /^(SERVER|CLIENT|NONE)$/i,
  'schedule-force-send': /^(REQUEST|REPLY)$/i,
};
const ALARM_SHOWN = new Set(['action', 'trigger']);
const ALARM_TYPED: Record<string, readonly string[]> = { trigger: ['duration', 'date-time'] };
const ALARM_FIXED: Record<string, RegExp> = {
  action: /^(AUDIO|DISPLAY|EMAIL|NONE)$/i,
  // ical.js does not know ACKNOWLEDGED (RFC 9074) and keeps it as written.
  acknowledged: /^\d{8}T\d{6}Z$/,
  'x-wr-alarmuid': /^[0-9A-Fa-f-]{36}$/,
  'x-apple-default-alarm': /^(TRUE|FALSE)$/i,
  'x-apple-local-default-alarm': /^(TRUE|FALSE)$/i,
};
/** Texts Apple Calendar and this server write into an alarm besides the title of the event. */
const ALARM_TEXTS = new Set(['reminder', 'event reminder', 'this is an event reminder']);
/** Properties of the VCALENDAR with their only values. PRODID is replaced by serializeForAudience. */
const ROOT_FIXED: Record<string, RegExp> = {
  version: /^2\.0$/,
  calscale: /^GREGORIAN$/i,
};
/** A UID: a local part of letters, digits and `-_.`, optionally `@host`. */
const UID_FORM = /^([A-Za-z0-9._-]+)(?:@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/;
/** A random looking piece of a UID: at least 16 letters and digits with a digit (base32, time stamps). */
const RANDOM_TOKEN = /^(?=[A-Za-z]*\d)[A-Za-z0-9]{16,}$/;

const JCAL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const JCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z?$/;
const JCAL_DURATION = /^[+-]?P(\d+W|(\d+D)?(T(\d+H)?(\d+M)?(\d+S)?)?)$/;

/** True when a jCal value of `type` has the form RFC 5545 gives it, so it holds no text. */
function wellFormed(value: unknown, type: string): boolean {
  if (type === 'date') return typeof value === 'string' && JCAL_DATE.test(value);
  if (type === 'date-time') return typeof value === 'string' && JCAL_DATE_TIME.test(value);
  if (type === 'duration') return typeof value === 'string' && JCAL_DURATION.test(value);
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'period') {
    return (
      Array.isArray(value) &&
      value.length === 2 &&
      wellFormed(value[0], 'date-time') &&
      (wellFormed(value[1], 'date-time') || wellFormed(value[1], 'duration'))
    );
  }
  return false;
}

/** True when `prop` has one of `types` and every value has its form. Read from jCal, nothing is parsed. */
function typedOk(prop: ICAL.Property, types: readonly string[]): boolean {
  const type = String(prop.jCal[2]);
  const values = prop.jCal.slice(3);
  return types.includes(type) && values.length > 0 && values.every((v) => wellFormed(v, type));
}

/** The values of a parameter as strings, a list split into its items. */
function paramItems(raw: unknown, key: string): string[] {
  const list = (Array.isArray(raw) ? raw : [raw]).map((v) => String(v));
  return key === 'schedule-status' ? list.flatMap((v) => v.split(',')) : list;
}

/** A TZID that names an IANA zone or UTC, so it holds no text and has a generated VTIMEZONE. */
function knownZone(value: string): boolean {
  return UTC_NAMES.has(value) || isValidTimeZone(value);
}

/**
 * Parameters of `prop` that carry text the question does not show, as
 * `NAME;PARAM`. ical.js keeps VALUE as the type of the property, not as a
 * parameter, so the type has to be one RFC 5545 names (or `unknown`, the
 * type ical.js gives a property it does not know when VALUE is missing).
 */
function hiddenParams(prop: ICAL.Property, prefix: string): string[] {
  const params = (prop.jCal[1] ?? {}) as Record<string, unknown>;
  const out: string[] = [];
  const type = String(prop.jCal[2]);
  if (type !== 'unknown' && !PARAM_VALUES.value!.test(type)) {
    out.push(`${prefix}${prop.name.toUpperCase()};VALUE`);
  }
  const person = prop.name === 'organizer' || prop.name === 'attendee';
  for (const [key, raw] of Object.entries(params)) {
    const items = paramItems(raw, key);
    const pattern = PARAM_VALUES[key];
    if (pattern !== undefined && items.every((v) => pattern.test(v.trim()))) continue;
    if (key === 'tzid' && items.every((v) => knownZone(v))) continue;
    if (person && key === 'cn') continue;
    if (person && key === 'email') {
      const address = addressOf(participantValue(prop));
      if (typeof raw === 'string' && address?.toLowerCase() === raw.trim().toLowerCase()) continue;
    }
    out.push(`${prefix}${prop.name.toUpperCase()};${key.toUpperCase()}`);
  }
  return out;
}

/**
 * True for a UID as clients generate it: a UUID, a hex string (Outlook) or
 * a base32 string (Google), optionally with `@host`. Every piece of the
 * local part between `-`, `_` and `.` has to be hex or a random looking
 * token (RANDOM_TOKEN), so words, `=`, `/` and `:` do not pass. Hex
 * pieces and the host still carry a little data, the UID is kept so that
 * clients recognize the event.
 */
export function technicalUidText(value: string): boolean {
  const m = value.length <= 255 ? UID_FORM.exec(value) : null;
  if (!m) return false;
  const pieces = m[1]!.split(/[-_.]/).filter((p) => p !== '');
  return (
    pieces.length > 0 &&
    /\d/.test(m[1]!) &&
    pieces.every((p) => /^[0-9A-Fa-f]+$/.test(p) || RANDOM_TOKEN.test(p))
  );
}

/** True when the UID property holds an identifier rather than text, see technicalUidText. */
function technicalUid(prop: ICAL.Property): boolean {
  const values = prop.jCal.slice(3);
  return (
    String(prop.jCal[2]) === 'text' &&
    values.length === 1 &&
    typeof values[0] === 'string' &&
    technicalUidText(values[0])
  );
}

/** True when every value of `prop` matches `fixed`, read as written. */
/** True when `prop` holds one text value (textual) that matches `fixed`. */
function fixedOk(prop: ICAL.Property, fixed: RegExp): boolean {
  return textual(prop) && fixed.test((prop.jCal[3] as string).trim());
}

function hiddenInAlarm(alarm: ICAL.Component, summary: string | undefined): string[] {
  const out: string[] = [];
  for (const prop of alarm.getAllProperties()) {
    const name = prop.name;
    const label = `VALARM ${name.toUpperCase()}`;
    out.push(...hiddenParams(prop, 'VALARM '));
    const fixed = ALARM_FIXED[name];
    if (fixed !== undefined) {
      if (!fixedOk(prop, fixed)) out.push(label);
      continue;
    }
    const types = ALARM_TYPED[name];
    if (types !== undefined) {
      if (!typedOk(prop, types)) out.push(label);
      continue;
    }
    if (ALARM_SHOWN.has(name)) continue;
    if (name === 'uid') {
      if (!technicalUid(prop)) out.push(label);
      continue;
    }
    if (name === 'description' || name === 'summary') {
      // A value the question cannot show as text is hidden, whatever it reads as.
      if (!textual(prop)) {
        out.push(label);
        continue;
      }
      const text = (prop.jCal[3] as string).trim();
      if (text === '' || text === summary?.trim() || ALARM_TEXTS.has(text.toLowerCase())) continue;
    }
    // Any other property counts, also with an empty value: its name can carry data.
    out.push(label);
  }
  for (const sub of alarm.getAllSubcomponents()) out.push(`VALARM ${sub.name.toUpperCase()}`);
  return out;
}

/**
 * True when the RRULE of `comp` can be written again through
 * normalizeRrule, as serializeForAudience does: only the parts this
 * server writes itself, no X- parts.
 */
export function rruleWritable(comp: ICAL.Component, prop: ICAL.Property): boolean {
  try {
    const value = prop.getFirstValue();
    const start = currentWhen(comp, 'dtstart');
    if (!(value instanceof ICAL.Recur) || start === undefined) return false;
    normalizeRrule(value.toString(), start);
    return true;
  } catch {
    return false;
  }
}

function hiddenInEvent(comp: ICAL.Component, isOverride: boolean): string[] {
  const out: string[] = [];
  const counts = new Map<string, number>();
  for (const prop of comp.getAllProperties()) {
    const name = prop.name;
    const label = name.toUpperCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
    // Every parameter of a structured location is shown, only its value type is checked.
    out.push(
      ...hiddenParams(prop, '').filter(
        (h) => name !== STRUCTURED_LOCATION || h === `${label};VALUE`,
      ),
    );
    const types = TYPED[name];
    if (types !== undefined && !typedOk(prop, types)) out.push(label);
    const fixed = FIXED_VALUES[name];
    if (fixed !== undefined && !fixedOk(prop, fixed)) out.push(label);
    if (SHOWN_ONCE.has(name)) {
      if (counts.get(name)! > 1) out.push(`second ${label}`);
      if (SHOWN_TEXT.has(name) && !textual(prop)) out.push(label);
      if (name === 'organizer' && personOf(prop) === undefined) out.push(label);
      if (name === STRUCTURED_LOCATION && !structuredValueOk(prop)) out.push(label);
      // The question shows the rule of the series, an occurrence with its own rule is not shown.
      if (name === 'rrule' && (isOverride || !rruleWritable(comp, prop))) out.push(label);
      continue;
    }
    if (name === 'attendee') {
      if (personOf(prop) === undefined) out.push(label);
      continue;
    }
    if (name === 'uid') {
      if (!technicalUid(prop)) out.push(label);
      continue;
    }
    if (types !== undefined || fixed !== undefined) continue;
    // Any other property counts, also with an empty value: its name can carry data.
    out.push(label);
  }
  const summary = textOf(comp, 'summary');
  for (const sub of comp.getAllSubcomponents()) {
    if (sub.name === 'valarm') out.push(...hiddenInAlarm(sub, summary));
    else out.push(sub.name.toUpperCase());
  }
  return out;
}

/**
 * What an event object holds beyond what a confirmation question shows,
 * as property and component names, each once: properties outside the
 * shown and structural ones (ATTACH, CATEGORIES, COMMENT, any X-
 * property, also empty), structural values and parameters without a form or value
 * RFC 5545 defines (text in CREATED, TRANSP, ROLE or VALUE, a TZID that
 * is no IANA name), a UID that is not a technical identifier, an RRULE
 * with parts this server does not write and one in a changed occurrence,
 * a second SUMMARY or DESCRIPTION, alarm texts other than the title,
 * nested components, and properties of the VCALENDAR besides VERSION,
 * PRODID and CALSCALE. Empty when the question shows it all.
 *
 * PRODID and the VTIMEZONEs are not looked at: they reach other people
 * only through serializeForAudience, which replaces them. Other component
 * types are reported by otherComponents.
 */
export function hiddenContent(obj: ParsedObject): string[] {
  const out: string[] = [];
  for (const prop of obj.root.getAllProperties()) {
    const label = `VCALENDAR ${prop.name.toUpperCase()}`;
    if (prop.name === 'prodid') continue;
    out.push(...hiddenParams(prop, 'VCALENDAR '));
    const fixed = ROOT_FIXED[prop.name];
    if (fixed === undefined || !fixedOk(prop, fixed)) out.push(label);
  }
  for (const comp of [obj.master, ...obj.overrides]) {
    out.push(...hiddenInEvent(comp, comp !== obj.master));
  }
  return [...new Set(out)];
}

/**
 * The object as it may reach people who did not see it before (a move
 * into a calendar with an audience, new attendees): serialized again by
 * ical.js instead of passed on as read, with the generated VTIMEZONEs
 * (parseObject), the PRODID of this server and every RRULE written again
 * through normalizeRrule. So the original VTIMEZONEs, the PRODID, text in
 * numbers and X- parts of a rule are not passed on, everything else is
 * checked by hiddenContent. A TZID that is no IANA name keeps its UTC
 * definition here, hiddenContent refuses it. Throws for a rule that
 * cannot be written again. Changes `obj`.
 */
export function serializeForAudience(obj: ParsedObject): string {
  obj.root.removeAllProperties('prodid');
  obj.root.addPropertyWithValue('prodid', PRODID);
  for (const comp of [obj.master, ...obj.overrides]) {
    for (const prop of comp.getAllProperties('rrule')) {
      if (!rruleWritable(comp, prop)) {
        throw invalid('The recurrence rule of the event cannot be written again as it is.');
      }
      const rule = normalizeRrule(
        (prop.getFirstValue() as ICAL.Recur).toString(),
        currentWhen(comp, 'dtstart')!,
      );
      const fresh = new ICAL.Property('rrule');
      fresh.setValue(ICAL.Recur.fromString(rule));
      comp.removeProperty(prop);
      comp.addProperty(fresh);
    }
  }
  pruneTimezones(obj.root);
  return `${obj.root.toString()}\r\n`;
}

/**
 * The ORGANIZER and ATTENDEE values of every component of an object, as
 * written (`mailto:` addresses and any other calendar user address such as
 * `urn:uuid:`), each once. Used to find out whom iCloud mails when the
 * object changes, so values that are not mail addresses are kept too.
 */
export interface Participants {
  organizers: string[];
  attendees: string[];
}

export function participantsOf(obj: ParsedObject): Participants {
  return participantsOfComponents([obj.master, ...obj.overrides]);
}

/** The ORGANIZER and ATTENDEE values of one component, see componentParticipants. */
export interface ComponentParticipants extends Participants {
  /** Empty for the master of a series or a single event, else the RECURRENCE-ID as recurrenceId shows it. */
  key: string;
}

/**
 * The participants of each component of an event object on their own,
 * the master and every changed occurrence, so a change can be checked for
 * people a component reaches that it did not reach before.
 */
export function componentParticipants(obj: ParsedObject): ComponentParticipants[] {
  return [obj.master, ...obj.overrides].map((comp) => {
    const rid = ridOf(comp);
    const key = rid !== undefined ? formatWhen(whenOfTime(rid)) : '';
    return { key, ...participantsOfComponents([comp]) };
  });
}

/** Value types an ORGANIZER or ATTENDEE may have so that its address is read as written. */
const PARTICIPANT_TYPES = new Set(['cal-address', 'text', 'uri', 'unknown']);

/**
 * The value of an ORGANIZER or ATTENDEE as written, trimmed. Throws
 * UnreadableObjectError for a value of another type (VALUE=BINARY and the
 * like) or one that is not a single string: skipping it would let someone
 * iCloud may mail pass unchecked, so the object is not read at all.
 */
export function participantValue(prop: ICAL.Property): string {
  const values = prop.jCal.slice(3);
  const value = values[0];
  if (
    !PARTICIPANT_TYPES.has(String(prop.jCal[2])) ||
    values.length !== 1 ||
    typeof value !== 'string'
  ) {
    throw new UnreadableObjectError(
      'participant',
      `The calendar object has an ${prop.name.toUpperCase()} whose value is not an address, it is treated as unreadable.`,
    );
  }
  return value.trim();
}

/**
 * ORGANIZER and ATTENDEE values of `comps` and of the components nested in
 * them (VALARM): an EMAIL alarm mails its ATTENDEEs when a client triggers
 * it, so they count like the attendees of the event.
 */
function participantsOfComponents(comps: ICAL.Component[]): Participants {
  const organizers = new Set<string>();
  const attendees = new Set<string>();
  const visit = (comp: ICAL.Component) => {
    for (const prop of comp.getAllProperties('organizer')) {
      const v = participantValue(prop);
      if (v !== '') organizers.add(v);
    }
    for (const prop of comp.getAllProperties('attendee')) {
      const v = participantValue(prop);
      if (v !== '') attendees.add(v);
    }
    for (const sub of comp.getAllSubcomponents()) {
      if (sub.name !== 'vtimezone') visit(sub);
    }
  };
  for (const comp of comps) visit(comp);
  return { organizers: [...organizers], attendees: [...attendees] };
}

export interface Occurrence {
  data: EventData;
  startMs: number;
  endMs: number;
}

/**
 * The instant of a value. A date (midnight) and a floating time are local
 * time: read in `zone` when one is given, otherwise as UTC.
 */
function instantOfTime(t: ICAL.Time, zone: string | undefined): number {
  if (zone !== undefined && (t.isDate || !t.zone || t.zone.tzid === 'floating')) {
    return instantOfLocal(
      {
        year: t.year,
        month: t.month,
        day: t.day,
        hour: t.isDate ? 0 : t.hour,
        minute: t.isDate ? 0 : t.minute,
        second: t.isDate ? 0 : t.second,
      },
      zone,
    );
  }
  return t.toUnixTime() * 1000;
}

function occurrenceMs(
  start: ICAL.Time,
  end: ICAL.Time,
  zone: string | undefined,
): { startMs: number; endMs: number } {
  return { startMs: instantOfTime(start, zone), endMs: instantOfTime(end, zone) };
}

/** The zone ExpandOptions.floatingZone names, undefined for none, UTC or a name Intl does not know. */
function floatingZoneOf(options: { floatingZone?: string }): string | undefined {
  const zone = options.floatingZone;
  return zone !== undefined && zone.toUpperCase() !== 'UTC' && isValidTimeZone(zone)
    ? zone
    : undefined;
}

/**
 * Where the walk of a series starts looking (alignedSeries): a day early
 * when dates and floating times are read in a zone, which can put them up
 * to 14 hours after the same time in UTC.
 */
function walkFrom(fromMs: number, options: { floatingZone?: string }): number {
  return floatingZoneOf(options) !== undefined ? fromMs - DAY : fromMs;
}

function overlaps(startMs: number, endMs: number, fromMs: number, toMs: number): boolean {
  return endMs > startMs ? startMs < toMs && endMs > fromMs : startMs >= fromMs && startMs < toMs;
}

/** One occurrence of a compact expansion: its times and the index of its shared fields. */
export interface CompactOccurrence extends OccurrenceTimes {
  startMs: number;
  endMs: number;
  /** Index into CompactExpansion.bases. */
  base: number;
}

/** The shared fields of one component, with what they cost in a list of occurrences. */
export interface CompactBase {
  data: EventBase;
  /** Length of the compact JSON of `data`. */
  chars: number;
  /** The same with every string cut to `repeatChars`, what a repeated occurrence costs. */
  repeatChars: number;
}

/**
 * Occurrences of an event object, the fields every occurrence of a
 * component shares held once in `bases` and each occurrence holding only
 * its times. A series of a year with a long description would otherwise
 * copy the description into every occurrence, in the worker, in the message
 * to the main thread and in every step after that.
 */
export interface CompactExpansion {
  bases: CompactBase[];
  occurrences: CompactOccurrence[];
  /** True when `maxChars` ended the expansion before the end of the range or `cap`. */
  truncated: boolean;
}

export interface ExpandOptions {
  /** Most occurrences returned. */
  cap: number;
  /**
   * Most characters the occurrences may cost in a list: the first
   * occurrence of a component costs `chars` of its base, every further one
   * `repeatChars`, each plus `occurrenceChars`. The occurrence that goes
   * over is left out and `truncated` set, at least one is always returned.
   */
  maxChars?: number;
  /** Strings of the shared fields are cut to this length, with a note in `warnings`. */
  maxStringChars?: number;
  /** Length repeated occurrences cut their strings to, for `repeatChars`. Default 300. */
  repeatChars?: number;
  /** Fixed cost of one occurrence on top of its base. Default 200. */
  occurrenceChars?: number;
  /**
   * Starts the walk of a series shortly before the range (alignedSeries).
   * Default true, false walks from DTSTART, for tests that compare both.
   */
  align?: boolean;
  /**
   * IANA zone in which dates (all day events) and floating times are read,
   * for the overlap with the range and for startMs and endMs: the zone of
   * the call. Without it they count as UTC.
   */
  floatingZone?: string;
}

/** A series walked from a start shortly before the range, see alignedSeries. */
interface AlignedSeries {
  /** A start on the grid of the series, in the zone and at the time of day of DTSTART. */
  start: ICAL.Time;
  /** The rule with the parts DTSTART implied written out. */
  rule: ICAL.Recur;
}

/**
 * Where to start walking the series of `master` for a range from `fromMs`,
 * or undefined to walk from DTSTART. ical.js walks every occurrence from
 * DTSTART, so the cost of a list grew with the age of a series instead of
 * the length of the range. The start moves by whole INTERVAL periods (days
 * and weeks for DAILY and WEEKLY, months and years for MONTHLY and YEARLY,
 * on the first of the month or year) to before `fromMs` minus the length
 * of the event, keeping the local time of day in the zone of DTSTART, and
 * the parts DTSTART implies are written out: the weekday of a weekly rule,
 * the day of a monthly rule, month and day of a yearly rule. So the rule
 * gives the same occurrences from there on (test/ical-alignment.test.ts
 * compares both). The new start itself may be no occurrence, it lies
 * before the range and is dropped there. Not moved: COUNT (it counts from
 * DTSTART), BYSETPOS, more than one RRULE, and yearly rules whose implied
 * parts are not plain (BYWEEKNO, BYDAY or BYMONTHDAY without BYMONTH).
 */
function alignedSeries(obj: ParsedObject, fromMs: number): AlignedSeries | undefined {
  const master = obj.master;
  // A changed occurrence for this and all later ones changes occurrences after it, from where
  // the walk would start it is not seen.
  const future = obj.overrides.some((o) =>
    o
      .getAllProperties('recurrence-id')
      .some((p) => /^THISANDFUTURE$/i.test(String(p.getParameter('range') ?? ''))),
  );
  if (future) return undefined;
  const rules = master.getAllProperties('rrule');
  if (rules.length !== 1) return undefined;
  let recur: unknown;
  try {
    recur = rules[0]!.getFirstValue();
  } catch {
    return undefined;
  }
  const start = readValue(master, 'dtstart');
  if (!(recur instanceof ICAL.Recur) || !(start instanceof ICAL.Time)) return undefined;
  const parts = recur.parts as Record<string, unknown>;
  if (recur.count || 'BYSETPOS' in parts) return undefined;
  // ical.js loses dates of a BYMONTH or BYMONTHDAY list that is not in ascending order (from
  // DTSTART as well), such a rule is walked as ical.js always walked it.
  const ascending = (name: string) =>
    numbers(parts[name]).every((v, i, all) => i === 0 || all[i - 1]! < v);
  if (!ascending('BYMONTH') || !ascending('BYMONTHDAY')) return undefined;
  const freq = String(recur.freq ?? '').toUpperCase();
  const k = Math.max(1, Number(recur.interval) || 1);
  let lengthMs: number;
  try {
    const { start: s, end: e } = eventTimes(master);
    lengthMs = Math.max(0, (e.toUnixTime() - s.toUnixTime()) * 1000);
  } catch {
    return undefined;
  }
  const limit = fromMs - lengthMs - 2 * DAY;
  const startMs = start.toUnixTime() * 1000;
  if (startMs >= limit) return undefined;
  const has = (name: string) => name in parts;
  const rule = recur.clone();
  const set = (name: string, values: Array<number | string>) => {
    (rule.parts as Record<string, unknown>)[name] = values;
  };
  const at = (shift: (t: ICAL.Time, n: number) => void, n: number) => {
    const t = start.clone();
    shift(t, n);
    return t;
  };
  let shift: (t: ICAL.Time, n: number) => void;
  let n: number;
  if (freq === 'DAILY' || freq === 'WEEKLY') {
    const days = freq === 'DAILY' ? k : 7 * k;
    if (freq === 'WEEKLY' && !has('BYDAY')) set('BYDAY', [WEEKDAYS[start.dayOfWeek() - 1]!]);
    shift = (t, m) => t.adjust(m * days, 0, 0, 0);
    // One period more: ical.js may yield dates of the first period that the BY parts leave out.
    n = Math.floor((limit - startMs) / (days * DAY)) - 1;
  } else if (freq === 'MONTHLY') {
    if (!has('BYDAY') && !has('BYMONTHDAY')) set('BYMONTHDAY', [start.day]);
    // ical.js finds nothing from a month that BYMONTH leaves out, or that lacks the day of the
    // month or the numbered weekday the rule asks for (it looks only a few months ahead): the
    // walk starts in a month of the grid that has them, or not moved at all.
    const months = numbers(parts.BYMONTH);
    const days = has('BYDAY') ? [] : numbers((rule.parts as Record<string, unknown>).BYMONTHDAY);
    const numbered = listOf(parts.BYDAY).some((d) => /^[+-]?5/.test(String(d)));
    if (numbered) return undefined;
    const limitDate = new Date(limit);
    const total =
      (limitDate.getUTCFullYear() - start.year) * 12 + (limitDate.getUTCMonth() + 1 - start.month);
    const monthOf = (m: number) => {
      const index = start.month - 1 + m * k;
      return { year: start.year + Math.floor(index / 12), month: (index % 12) + 1 };
    };
    const fits = (m: number) => {
      const { year, month } = monthOf(m);
      const length = new Date(Date.UTC(year, month, 0)).getUTCDate();
      return (
        (months.length === 0 || months.includes(month)) && days.every((d) => Math.abs(d) <= length)
      );
    };
    shift = (t, m) => {
      const { year, month } = monthOf(m);
      t.day = 1;
      t.year = year;
      t.month = month;
    };
    // One period more: the dates ical.js yields in the first period stay before the range.
    n = Math.floor(total / k) - 1;
    let tries = 0;
    while (n > 0 && !fits(n) && tries < 48) {
      n -= 1;
      tries += 1;
    }
    if (n > 0 && !fits(n)) return undefined;
  } else if (freq === 'YEARLY') {
    const others = ['BYWEEKNO', 'BYDAY', 'BYMONTHDAY', 'BYYEARDAY'].filter(has);
    if (!has('BYMONTH')) {
      if (others.length === 0) {
        set('BYMONTH', [start.month]);
        set('BYMONTHDAY', [start.day]);
      } else if (!(others.length === 1 && others[0] === 'BYYEARDAY')) {
        return undefined;
      }
    } else if (has('BYWEEKNO') || has('BYYEARDAY')) {
      return undefined;
    } else if (!has('BYDAY') && !has('BYMONTHDAY')) {
      set('BYMONTHDAY', [start.day]);
    }
    shift = (t, m) => {
      t.day = 1;
      t.month = 1;
      t.year = start.year + m * k;
    };
    // February 29 exists only in leap years, the walk starts in one.
    const leapDay =
      numbers((rule.parts as Record<string, unknown>).BYMONTH).includes(2) &&
      numbers((rule.parts as Record<string, unknown>).BYMONTHDAY).includes(29);
    const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
    n = Math.floor((new Date(limit).getUTCFullYear() - start.year) / k) - 1;
    let tries = 0;
    while (leapDay && n > 0 && !isLeap(start.year + n * k) && tries < 8) {
      n -= 1;
      tries += 1;
    }
    if (leapDay && n > 0 && !isLeap(start.year + n * k)) return undefined;
  } else {
    return undefined;
  }
  let aligned = at(shift, n);
  while (n > 0 && aligned.toUnixTime() * 1000 > limit) {
    // One period back keeps the grid. For MONTHLY and YEARLY it can leave the months and
    // years checked above, so the walk is then not moved.
    if (freq === 'MONTHLY' || freq === 'YEARLY') return undefined;
    n -= 1;
    aligned = at(shift, n);
  }
  if (n <= 0) return undefined;
  return { start: aligned, rule };
}

/** Length strings of repeated occurrences are cut to by default. */
export const REPEAT_STRING_CHARS = 300;
/** What the times and ids of one occurrence cost in a list, roughly. */
export const OCCURRENCE_CHARS = 200;

function cutText(value: string, max: number, note: string): string {
  if (value.length <= max) return value;
  let end = max;
  const code = value.charCodeAt(end - 1);
  // Do not split a surrogate pair.
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${value.slice(0, end)}...[${value.length - end} characters cut${note}]`;
}

/**
 * A copy of `value` with every string longer than `max` cut, and the number
 * of strings cut. Only plain data (strings, numbers, booleans, arrays and
 * plain objects) is expected.
 */
export function cutStrings<T>(value: T, max: number, note = ''): { value: T; cut: number } {
  let cut = 0;
  const visit = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (v.length <= max) return v;
      cut++;
      return cutText(v, max, note);
    }
    if (Array.isArray(v)) return v.map(visit);
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, child] of Object.entries(v)) out[k] = visit(child);
      return out;
    }
    return v;
  };
  const result = visit(value) as T;
  return { value: result, cut };
}

/** Length of the compact JSON of a value with every string cut to `max`, without building it. */
function cutLength(value: unknown, max: number): number {
  return JSON.stringify(value, (_k, v: unknown) =>
    typeof v === 'string' && v.length > max ? cutText(v, max, '') : v,
  ).length;
}

/**
 * Occurrences of an event object that overlap [fromMs, toMs) in the compact
 * form, recurring events expanded with EXDATE and changed occurrences
 * applied. A series whose rule is not expanded (recurrenceProblem) comes
 * back as the stored master with its rule, and a note in `warnings`.
 */
export function expandCompact(
  obj: ParsedObject,
  fromMs: number,
  toMs: number,
  options: ExpandOptions,
  warnings: string[] = [],
): CompactExpansion {
  const { cap } = options;
  const zone = floatingZoneOf(options);
  const maxChars = options.maxChars ?? Number.POSITIVE_INFINITY;
  const repeatChars = options.repeatChars ?? REPEAT_STRING_CHARS;
  const occurrenceChars = options.occurrenceChars ?? OCCURRENCE_CHARS;
  const master = obj.master;
  const bases: CompactBase[] = [];
  const baseIndex = new Map<ICAL.Component, number>();
  const occurrences: CompactOccurrence[] = [];
  const repeated = new Set<number>();
  let used = 0;
  let cutFields = 0;
  let truncated = false;

  const baseOf = (comp: ICAL.Component): number => {
    let index = baseIndex.get(comp);
    if (index === undefined) {
      let data = eventBaseOf(comp, master);
      if (options.maxStringChars !== undefined) {
        const r = cutStrings(data, options.maxStringChars);
        data = r.value;
        cutFields += r.cut;
      }
      const chars = JSON.stringify(data).length;
      index = bases.length;
      bases.push({ data, chars, repeatChars: Math.min(chars, cutLength(data, repeatChars)) });
      baseIndex.set(comp, index);
    }
    return index;
  };
  /** Adds an occurrence unless the character budget is used up, false when the list is full. */
  const add = (
    comp: ICAL.Component,
    start: ICAL.Time,
    end: ICAL.Time,
    rid: ICAL.Time | undefined,
  ): boolean => {
    if (occurrences.length >= cap) return false;
    const base = baseOf(comp);
    const b = bases[base]!;
    const cost = (repeated.has(base) ? b.repeatChars : b.chars) + occurrenceChars;
    if (occurrences.length > 0 && used + cost > maxChars) {
      truncated = true;
      return false;
    }
    used += cost;
    repeated.add(base);
    occurrences.push({
      ...occurrenceMs(start, end, zone),
      ...occurrenceTimesOf(start, end, rid, master),
      base,
    });
    return occurrences.length < cap;
  };
  const finish = (): CompactExpansion => {
    if (cutFields > 0) {
      warnings.push(
        `Long texts of this event were cut to ${options.maxStringChars} characters, more would not fit into the result.`,
      );
    }
    if (truncated) {
      warnings.push(
        `Only the first ${occurrences.length} occurrences of this event in the range are listed, ` +
          'more would not fit into the result (limits.maxOutputChars). Ask for a shorter range.',
      );
    }
    return { bases, occurrences, truncated };
  };

  const isSeries = master.hasProperty('rrule') || master.hasProperty('rdate');
  const aligned =
    isSeries && options.align !== false ? alignedSeries(obj, walkFrom(fromMs, options)) : undefined;
  const problem = isSeries ? recurrenceProblem(master, toMs, aligned?.start) : undefined;
  if (problem) {
    warnings.push(
      `The recurrence of this event is not expanded (${problem}), it is returned once as stored with its rule.`,
    );
    const { start, end } = eventTimes(master);
    add(master, start, end, undefined);
    return finish();
  }
  if (!isSeries) {
    for (const comp of [master, ...obj.overrides]) {
      const { start, end } = eventTimes(comp);
      const ms = occurrenceMs(start, end, zone);
      const rid = ridOf(comp);
      if (overlaps(ms.startMs, ms.endMs, fromMs, toMs) && !add(comp, start, end, rid)) break;
    }
    return finish();
  }
  // A copy of the master that starts at the aligned start, in the tree of the object so its
  // TZID resolves. Occurrences of the copy are described from the master.
  let walked = master;
  if (aligned !== undefined) {
    walked = new ICAL.Component(structuredClone(master.jCal));
    // The duration ical.js adds to every occurrence of the master: DURATION as written, or
    // the real time from DTSTART to DTEND (subtractDateTz), not the difference of their wall
    // clock times, which is wrong for a DTEND in another zone, in UTC or after a change of
    // daylight saving time.
    const duration = new ICAL.Event(master).duration.clone();
    walked.removeAllProperties('dtend');
    walked.removeAllProperties('duration');
    walked.removeAllProperties('rrule');
    walked.updatePropertyWithValue('dtstart', aligned.start);
    walked.addPropertyWithValue('duration', duration);
    walked.addPropertyWithValue('rrule', aligned.rule);
    obj.root.addSubcomponent(walked);
  }
  try {
    return walk(walked);
  } finally {
    if (walked !== master) obj.root.removeSubcomponent(walked);
  }

  function walk(series: ICAL.Component): CompactExpansion {
    const ev = new ICAL.Event(series);
    for (const o of obj.overrides) ev.relateException(o);
    const visited = new Set<string>();
    const it = ev.iterator();
    let open = occurrences.length < cap;
    for (let n = 0; open; n++) {
      if (n >= MAX_ITERATIONS) {
        warnings.push(
          `The recurrence was expanded for ${MAX_ITERATIONS} steps without reaching the end of the range, later occurrences are missing.`,
        );
        break;
      }
      const next = it.next();
      if (!next) break;
      if (instantOfTime(next, zone) >= toMs) break;
      const details = ev.getOccurrenceDetails(next);
      // By text and by instant, as ical.js relates a changed occurrence: a RECURRENCE-ID in UTC
      // names the occurrence by its instant, a floating one in a series with a zone by its text.
      visited.add(`text ${details.recurrenceId.toString()}`);
      visited.add(`at ${details.recurrenceId.toUnixTime()}`);
      const ms = occurrenceMs(details.startDate, details.endDate, zone);
      if (!overlaps(ms.startMs, ms.endMs, fromMs, toMs)) continue;
      const comp = details.item.component === series ? master : details.item.component;
      open = add(comp, details.startDate, details.endDate, details.recurrenceId);
    }
    // Changed occurrences whose original start lies behind the range but that were moved into it.
    for (const comp of obj.overrides) {
      if (!open) break;
      const rid = ridOf(comp);
      if (!rid || visited.has(`text ${rid.toString()}`) || visited.has(`at ${rid.toUnixTime()}`)) {
        continue;
      }
      const { start, end } = eventTimes(comp);
      const ms = occurrenceMs(start, end, zone);
      if (overlaps(ms.startMs, ms.endMs, fromMs, toMs)) open = add(comp, start, end, rid);
    }
    return finish();
  }
}

/**
 * Occurrences of an event object that overlap [fromMs, toMs), each with all
 * its fields, see expandCompact. Stops after `cap` results.
 */
export function expandEvent(
  obj: ParsedObject,
  fromMs: number,
  toMs: number,
  cap: number,
  warnings: string[] = [],
): Occurrence[] {
  const { bases, occurrences } = expandCompact(obj, fromMs, toMs, { cap }, warnings);
  return occurrences.map((o) => ({
    startMs: o.startMs,
    endMs: o.endMs,
    data: joinEvent(bases[o.base]!.data, o),
  }));
}

/* ----------------------------------------------------------- write side */

export type Availability = 'busy' | 'free';
export type EventStatus = 'confirmed' | 'tentative' | 'cancelled';

export interface AttendeeInput {
  email: string;
  name?: string;
  role?: 'required' | 'optional';
}

export interface AlarmInput {
  /** Minutes before the start (before the due time for a todo). */
  minutesBefore?: number;
  /** An absolute time, same formats as event times. */
  at?: string;
}

export interface OrganizerInfo {
  /** The account's own addresses in lower case, the first one is used as ORGANIZER. */
  addresses: string[];
  name?: string;
}

export interface EventInput {
  summary: string;
  start: string;
  end?: string;
  timeZone?: string;
  location?: string;
  description?: string;
  url?: string;
  status?: EventStatus;
  availability?: Availability;
  attendees?: AttendeeInput[];
  alarms?: AlarmInput[];
  recurrence?: string;
}

/** Changes to an event. `null` clears a text field, undefined leaves it alone. */
export interface EventPatch {
  summary?: string;
  start?: string;
  end?: string;
  timeZone?: string;
  location?: string | null;
  description?: string | null;
  url?: string | null;
  status?: EventStatus;
  availability?: Availability;
  attendees?: AttendeeInput[];
  alarms?: AlarmInput[];
  recurrence?: string | null;
}

// eslint-disable-next-line no-control-regex
const TEXT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/*
 * ical.js escapes backslash, semicolon, comma and LF in TEXT values, but
 * writes a lone CR and other control characters raw, and writes URI values
 * and parameter values without any escaping. A CR or LF there would start a
 * new content line, so a value could add properties (an ATTENDEE) to the
 * object. Line breaks in text become LF, every other control character is
 * refused, and values written raw must hold none at all.
 */
function cleanText(value: string, field: string): string {
  const text = value.replace(/\r\n?/g, '\n');
  if (TEXT_CONTROL.test(text)) throw invalid(`${field} contains control characters.`);
  return text;
}

function cleanUri(value: string): string {
  const text = value.trim();
  let ok = text.length <= 2048 && !ANY_CONTROL.test(text) && !/\s/.test(text);
  if (ok) {
    try {
      ok = ['http:', 'https:', 'mailto:'].includes(new URL(text).protocol);
    } catch {
      ok = false;
    }
  }
  if (!ok) throw invalid(`${shown(value)} is not an http, https or mailto URL.`);
  return text;
}

/** A CN parameter: no control characters and no double quote, which ends a quoted parameter. */
function cleanName(value: string): string {
  if (ANY_CONTROL.test(value) || value.includes('"') || value.length > 200) {
    throw invalid(`The name ${shown(value)} is too long or contains control characters or quotes.`);
  }
  return value;
}

function setText(comp: ICAL.Component, name: string, value: string | null | undefined): void {
  if (value === undefined) return;
  if (value === null || value === '') comp.removeAllProperties(name);
  else if (name === 'url') comp.updatePropertyWithValue(name, cleanUri(value));
  else comp.updatePropertyWithValue(name, cleanText(value, name));
}

function setSummary(comp: ICAL.Component, value: string): void {
  comp.updatePropertyWithValue('summary', cleanText(value, 'summary'));
}

function setStamp(comp: ICAL.Component, name: string, now: Date): void {
  comp.removeAllProperties(name);
  addProp(comp, name, 'date-time', `${formatLocal(fieldsOfUtc(now.getTime()))}Z`);
}

function touch(comp: ICAL.Component, now: Date, bumpSequence: boolean): void {
  if (bumpSequence) comp.updatePropertyWithValue('sequence', (sequenceOf(comp) ?? 0) + 1);
  setStamp(comp, 'dtstamp', now);
  setStamp(comp, 'last-modified', now);
}

function mailto(address: string): string {
  return `mailto:${address}`;
}

function checkEmail(address: string): string {
  const a = address.trim();
  if (
    !/^[^\s@<>"',;:\\()[\]]+@[^\s@<>"',;:\\()[\]]+\.[^\s@<>"',;:\\()[\]]+$/.test(a) ||
    a.length > 254
  ) {
    throw invalid(`${shown(address)} is not a plain email address.`);
  }
  return a;
}

function setOrganizer(comp: ICAL.Component, organizer: OrganizerInfo): void {
  const address = organizer.addresses[0];
  if (!address) throw invalid('The account has no address to use as organizer.');
  comp.removeAllProperties('organizer');
  const prop = addProp(comp, 'organizer', 'cal-address', mailto(address));
  if (organizer.name) prop.setParameter('cn', cleanName(organizer.name));
}

function setAttendees(
  comp: ICAL.Component,
  wanted: AttendeeInput[],
  organizer: OrganizerInfo,
): void {
  const own = new Set(organizer.addresses.map((a) => a.toLowerCase()));
  const existing = comp.getAllProperties('attendee');
  const keep = new Set<ICAL.Property>();
  const list = [...wanted];
  const wantedAddresses = new Set(list.map((a) => checkEmail(a.email).toLowerCase()));
  // The organizer stays an attendee of its own event, as Apple Calendar writes it.
  const organizerProp = comp.getFirstProperty('organizer');
  const organizerAddress = organizerProp ? addressOf(participantValue(organizerProp)) : undefined;
  if (organizerAddress && !wantedAddresses.has(organizerAddress.toLowerCase())) {
    list.push({ email: organizerAddress });
  }
  for (const a of list) {
    const address = checkEmail(a.email);
    const lower = address.toLowerCase();
    const found = existing.find((p) => addressOf(participantValue(p))?.toLowerCase() === lower);
    if (found) {
      keep.add(found);
      if (a.name) found.setParameter('cn', cleanName(a.name));
      if (a.role)
        found.setParameter('role', a.role === 'optional' ? 'OPT-PARTICIPANT' : 'REQ-PARTICIPANT');
      continue;
    }
    const prop = addProp(comp, 'attendee', 'cal-address', mailto(address));
    if (a.name) prop.setParameter('cn', cleanName(a.name));
    prop.setParameter('role', a.role === 'optional' ? 'OPT-PARTICIPANT' : 'REQ-PARTICIPANT');
    const isOrganizer =
      organizerAddress?.toLowerCase() === lower || (!organizerAddress && own.has(lower));
    prop.setParameter('partstat', isOrganizer ? 'ACCEPTED' : 'NEEDS-ACTION');
    if (!isOrganizer) prop.setParameter('rsvp', 'TRUE');
    keep.add(prop);
  }
  for (const prop of existing) {
    if (!keep.has(prop) && addressOf(participantValue(prop))) comp.removeProperty(prop);
  }
}

function alarmDuration(minutes: number): string {
  if (minutes === 0) return 'PT0S';
  if (minutes % 1440 === 0) return `-P${minutes / 1440}D`;
  if (minutes % 60 === 0) return `-PT${minutes / 60}H`;
  return `-PT${minutes}M`;
}

function setAlarms(
  comp: ICAL.Component,
  alarms: AlarmInput[],
  summary: string,
  timeZone: string | undefined,
  relatedTo: 'start' | 'end',
): void {
  comp.removeAllSubcomponents('valarm');
  for (const spec of alarms) {
    const alarm = new ICAL.Component('valarm');
    alarm.addPropertyWithValue('action', 'DISPLAY');
    if (spec.at !== undefined) {
      const w = parseWhen(spec.at, timeZone);
      if (w.kind === 'date') throw invalid('An absolute alarm needs a date and time, not a date.');
      addProp(alarm, 'trigger', 'date-time', `${formatLocal(fieldsOfUtc(w.ms))}Z`);
    } else if (spec.minutesBefore !== undefined) {
      const prop = addProp(alarm, 'trigger', 'duration', alarmDuration(spec.minutesBefore));
      if (relatedTo === 'end') prop.setParameter('related', 'END');
    } else {
      throw invalid('An alarm needs minutesBefore or at.');
    }
    // The summary may come from the stored object, so control characters are dropped, not refused.
    const text = summary.replace(/\r\n?/g, '\n').replace(new RegExp(TEXT_CONTROL.source, 'g'), '');
    alarm.addPropertyWithValue('description', text || 'Reminder');
    comp.addSubcomponent(alarm);
  }
}

const RRULE_PARTS = new Set([
  'FREQ',
  'INTERVAL',
  'COUNT',
  'UNTIL',
  'BYDAY',
  'BYMONTHDAY',
  'BYMONTH',
  'BYYEARDAY',
  'BYWEEKNO',
  'BYSETPOS',
  'WKST',
]);
const FREQS = new Set(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);
const DAY_NAMES = /^(MO|TU|WE|TH|FR|SA|SU)$/;

function intList(value: string, min: number, max: number, part: string): void {
  for (const item of value.split(',')) {
    const n = Number(item);
    if (!/^[+-]?\d{1,3}$/.test(item) || n < min || n > max || n === 0) {
      throw invalid(`The recurrence rule has an invalid ${part} value ${shown(item)}.`);
    }
  }
}

function untilValue(raw: string, start: When): string {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})(?:T(\d{2}):?(\d{2}):?(\d{2})(Z)?)?$/i.exec(raw);
  if (!m) throw invalid(`The recurrence rule has an invalid UNTIL value ${shown(raw)}.`);
  checkDate(Number(m[1]), Number(m[2]), Number(m[3]), raw);
  const dateOnly = `${m[1]}${m[2]}${m[3]}`;
  if (start.kind === 'date') return dateOnly;
  const compact = (f: LocalFields) => formatLocal(f).replace(/[-:]/g, '');
  if (m[7]) return `${dateOnly}T${m[4]}${m[5]}${m[6]}Z`;
  const f: LocalFields = {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: m[4] ? Number(m[4]) : 23,
    minute: m[5] ? Number(m[5]) : 59,
    second: m[6] ? Number(m[6]) : 59,
  };
  // A floating start has a floating end, otherwise RFC 5545 wants UTC.
  if (start.kind === 'floating') return compact(f);
  const ms =
    start.kind === 'zoned'
      ? instantOfLocal(f, start.zone)
      : Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
  return `${compact(fieldsOfUtc(ms))}Z`;
}

/* Longest month per month number, February with its leap day. */
const MONTH_DAYS = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const SUB_DAILY = new Set(['SECONDLY', 'MINUTELY', 'HOURLY']);

function numbers(value: unknown): number[] {
  return Array.isArray(value) ? value.map(Number).filter((n) => Number.isInteger(n)) : [];
}

/** Months (1 to 12) a BYYEARDAY value falls in, in a common and in a leap year. */
function monthsOfYearDay(n: number): number[] {
  const out: number[] = [];
  for (const year of [2023, 2024]) {
    const length = year === 2024 ? 366 : 365;
    if (n === 0 || Math.abs(n) > length) continue;
    const day = n > 0 ? n : length + n + 1;
    out.push(new Date(Date.UTC(year, 0, day)).getUTCMonth() + 1);
  }
  return out;
}

/**
 * Why ical.js must not expand a recurrence rule, or undefined when it may.
 * ical.js looks for the next occurrence in one synchronous call that does
 * not end when no date can match, so FREQ=DAILY;BYMONTH=2;BYMONTHDAY=31
 * stops the process. Refused are rules more often than daily (they also
 * produce millions of steps), BY parts RFC 5545 does not allow with the
 * frequency, and BY combinations that no date satisfies. The worker time
 * limit (ical-runner.ts) covers what this check does not know.
 */
export function ruleProblem(recur: ICAL.Recur): string | undefined {
  const freq = String(recur.freq ?? '').toUpperCase();
  const parts = recur.parts as Record<string, unknown>;
  if (SUB_DAILY.has(freq) || !['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) {
    return `FREQ=${freq.slice(0, 20)} repeats more often than daily or is unknown`;
  }
  for (const part of ['BYSECOND', 'BYMINUTE', 'BYHOUR']) {
    if (part in parts) return `${part} repeats an event more often than daily`;
  }
  if ('BYWEEKNO' in parts && freq !== 'YEARLY') return 'BYWEEKNO is only allowed with FREQ=YEARLY';
  if ('BYYEARDAY' in parts && freq !== 'YEARLY') {
    return 'BYYEARDAY is only allowed with FREQ=YEARLY';
  }
  if ('BYMONTHDAY' in parts && freq === 'WEEKLY') {
    return 'BYMONTHDAY is not allowed with FREQ=WEEKLY';
  }
  const months =
    'BYMONTH' in parts ? numbers(parts.BYMONTH) : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  if (months.some((m) => m < 1 || m > 12) || months.length === 0) return 'BYMONTH is out of range';
  if ('BYMONTHDAY' in parts) {
    const days = numbers(parts.BYMONTHDAY);
    const possible = months.some((m) =>
      days.some((d) => d !== 0 && Math.abs(d) <= (MONTH_DAYS[m] ?? 0)),
    );
    if (!possible) return 'no date matches BYMONTH and BYMONTHDAY';
  }
  if ('BYYEARDAY' in parts) {
    const possible = numbers(parts.BYYEARDAY).some((n) =>
      monthsOfYearDay(n).some((m) => months.includes(m)),
    );
    if (!possible) return 'no date matches BYMONTH and BYYEARDAY';
  }
  if ('BYDAY' in parts) {
    const days = Array.isArray(parts.BYDAY) ? parts.BYDAY.map(String) : [];
    const ordinals = days.map((d) => /^([+-]?\d+)?[A-Za-z]{2}$/.exec(d)?.[1]);
    if (ordinals.some((o) => o !== undefined)) {
      if (freq !== 'MONTHLY' && freq !== 'YEARLY') {
        return 'BYDAY with a number is only allowed with FREQ=MONTHLY or YEARLY';
      }
      const max = freq === 'MONTHLY' || 'BYMONTH' in parts ? 5 : 53;
      const possible = ordinals.some(
        (o) => o === undefined || (Number(o) !== 0 && Math.abs(Number(o)) <= max),
      );
      if (!possible) return 'no date matches the numbered BYDAY values';
    }
  }
  return undefined;
}

/**
 * Most steps expansionSteps may estimate for a series that is expanded.
 * Measured with ical.js 2 (node 22), expansion included: a step costs
 * about 50 to 120 microseconds, so a series at the limit takes about 0.75
 * to 1.8 seconds, below the 3 seconds of a task (ical-runner.ts). A daily
 * series reaches it after some 40 years, a yearly birthday from 1604
 * (Apple's year for birthdays without a year) costs about 420 steps.
 */
export const MAX_EXPANSION_STEPS = 15_000;

/** Most RRULEs of a component that is expanded. */
export const MAX_RRULES = 3;

const FREQ_MS: Record<string, number> = {
  DAILY: DAY,
  WEEKLY: 7 * DAY,
  MONTHLY: 30.44 * DAY,
  YEARLY: 365.25 * DAY,
};

/** Weeks of a period of `freq`, for a weekday without a number in BYDAY. */
const WEEKS: Record<string, number> = { DAILY: 1, WEEKLY: 1, MONTHLY: 4.35, YEARLY: 52.2 };

/**
 * Measured least cost of a period with BYSETPOS, in steps: about a
 * millisecond per month (1MO;BYSETPOS=1) and half one per year
 * (BYMONTH=3;BYDAY=-1SU;BYSETPOS=1).
 */
const SETPOS_FLOOR: Record<string, number> = { MONTHLY: 20, YEARLY: 10 };

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

/**
 * About how many occurrences ical.js produces to walk `recur` from
 * `startMs` to `untilMs`, in steps of one occurrence: ical.js always walks
 * from DTSTART and its cost grows with the occurrences it produces, so a
 * daily series from centuries ago costs seconds and a yearly one does
 * not. The periods of FREQ and INTERVAL in the span times the occurrences
 * one period has after its BY parts, times SETPOS_COST with BYSETPOS.
 */
export function expansionSteps(recur: ICAL.Recur, startMs: number, untilMs: number): number {
  const freq = String(recur.freq ?? '').toUpperCase();
  const unit = FREQ_MS[freq];
  if (unit === undefined) return Infinity;
  const parts = recur.parts as Record<string, unknown>;
  const until = recur.until ? Math.min(untilMs, recur.until.toUnixTime() * 1000) : untilMs;
  const interval = Math.max(1, Number(recur.interval) || 1);
  let span = Math.max(0, until - startMs);
  // ical.js searches past the end of the range for the next match. A daily or weekly rule that
  // combines weekday, month and day of month (Monday the 29th of February) matches only every
  // few decades, so its search covers up to 28 more years.
  const filters = ['BYDAY', 'BYMONTHDAY', 'BYMONTH', 'BYYEARDAY'].filter((k) => k in parts);
  if ((freq === 'DAILY' || freq === 'WEEKLY') && filters.length >= 2) span += 28 * 365.25 * DAY;
  // A daily rule with BY parts makes ical.js look at every day, whatever its interval: a step
  // per day, as many as a rule that every day matches.
  const periods =
    freq === 'DAILY' && filters.length > 0
      ? Math.max(1, span / DAY)
      : Math.max(1, span / (unit * interval));
  const months = freq === 'YEARLY' ? listOf(parts.BYMONTH).length || 12 : 1;
  const days = listOf(parts.BYDAY).map(String);
  let perPeriod = 1;
  if (freq !== 'DAILY') {
    if (days.length > 0) {
      const weeks = freq === 'YEARLY' && 'BYMONTH' in parts ? 4.35 * months : WEEKS[freq]!;
      // Measured: a weekday of every week costs ical.js about twice a plain step, a numbered
      // weekday (1MO, -1SU) about ten times in a monthly rule and twice per month in a yearly one.
      const perDay = (d: string) =>
        /^[+-]?\d/.test(d)
          ? freq === 'YEARLY'
            ? 2 * months
            : ORDINAL_COST
          : freq === 'WEEKLY'
            ? 1
            : 2 * weeks;
      perPeriod = days.reduce((sum, d) => sum + perDay(d), 0);
    } else if ('BYMONTHDAY' in parts) {
      perPeriod = listOf(parts.BYMONTHDAY).length * months;
    } else if ('BYYEARDAY' in parts) {
      perPeriod = listOf(parts.BYYEARDAY).length;
    } else if ('BYWEEKNO' in parts) {
      perPeriod = listOf(parts.BYWEEKNO).length * 7;
    } else if (freq === 'YEARLY' && 'BYMONTH' in parts) {
      perPeriod = months;
    }
  }
  // BYSETPOS picks from the dates of a period after ical.js built them all, measured: about
  // the cost of the period without it, but at least SETPOS_FLOOR.
  if ('BYSETPOS' in parts) perPeriod = Math.max(perPeriod, SETPOS_FLOOR[freq] ?? 1);
  return periods * Math.max(1, perPeriod);
}

/**
 * Measured: a series in a time zone (TZID) costs ical.js about 1.7 times
 * one in UTC or floating time, every step converts the local time.
 */
const ZONE_COST = 1.7;

function zoneCost(start: ICAL.Time): number {
  const zone = start.zone?.tzid;
  return zone === undefined || zone === 'UTC' || zone === 'floating' ? 1 : ZONE_COST;
}

/**
 * Why the series of `master` is not expanded for the range [fromMs,
 * toMs), with the walk from where expandCompact starts it (alignedSeries).
 */
export function seriesProblem(
  obj: ParsedObject,
  fromMs: number,
  toMs: number,
  options: { floatingZone?: string } = {},
): string | undefined {
  return recurrenceProblem(obj.master, toMs, alignedSeries(obj, walkFrom(fromMs, options))?.start);
}

/** Measured: a numbered weekday of a monthly rule (1MO, -1SU) costs ical.js about ten steps. */
const ORDINAL_COST = 10;

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * Why `recur` with its INTERVAL can never, or only after a search ical.js
 * does not bound, produce a date from `start`, or undefined. ical.js then
 * searches without end for the next one (FREQ=DAILY;INTERVAL=7;BYDAY=MO
 * from a Wednesday only ever reaches Wednesdays). Checked: a daily
 * interval of whole weeks against BYDAY, daily intervals over four weeks
 * and weekly intervals over four weeks with BYMONTH, BYMONTHDAY or
 * BYYEARDAY (they can skip a month for years), the months a monthly
 * interval reaches against BYMONTH and BYMONTHDAY, and a yearly interval
 * that never reaches a leap year for February 29 or day 366.
 */
export function intervalProblem(recur: ICAL.Recur, start: ICAL.Time): string | undefined {
  const freq = String(recur.freq ?? '').toUpperCase();
  const parts = recur.parts as Record<string, unknown>;
  const k = Math.max(1, Number(recur.interval) || 1);
  const never = 'its interval never reaches a date the rule allows';
  const sparse = 'its interval skips the months the rule allows for years';
  if (freq === 'DAILY') {
    if (k % 7 === 0 && 'BYDAY' in parts) {
      const weekday = WEEKDAYS[start.dayOfWeek() - 1];
      const days = listOf(parts.BYDAY).map((d) => String(d).replace(/^[+-]?\d+/, ''));
      if (!days.includes(weekday!)) return never;
    }
    if (k > 28 && ['BYMONTH', 'BYMONTHDAY', 'BYYEARDAY'].some((p) => p in parts)) return sparse;
  }
  if (
    freq === 'WEEKLY' &&
    k > 4 &&
    ['BYMONTH', 'BYMONTHDAY', 'BYYEARDAY'].some((p) => p in parts)
  ) {
    return sparse;
  }
  if (freq === 'MONTHLY') {
    const reached = new Set<number>();
    for (let n = 0; n < 12; n++) reached.add(((start.month - 1 + n * k) % 12) + 1);
    const allowed =
      'BYMONTH' in parts ? numbers(parts.BYMONTH).filter((m) => reached.has(m)) : [...reached];
    if (allowed.length === 0) return never;
    if ('BYMONTHDAY' in parts && !('BYDAY' in parts)) {
      const days = numbers(parts.BYMONTHDAY);
      const possible = allowed.some((m) =>
        days.some((d) => d !== 0 && Math.abs(d) <= (MONTH_DAYS[m] ?? 0)),
      );
      if (!possible) return never;
    }
  }
  if (freq === 'YEARLY') {
    const months = numbers(parts.BYMONTH);
    const leapDay =
      (months.length > 0 &&
        months.every((m) => m === 2) &&
        numbers(parts.BYMONTHDAY).length > 0 &&
        numbers(parts.BYMONTHDAY).every((d) => d === 29)) ||
      (numbers(parts.BYYEARDAY).length > 0 &&
        numbers(parts.BYYEARDAY).every((d) => Math.abs(d) === 366));
    if (leapDay && start.year % gcd(k, 4) !== 0) return never;
  }
  return undefined;
}

/**
 * Why the recurrence of `comp` is not expanded up to `untilMs`, or
 * undefined when it is: a rule that cannot be read or is not supported
 * (ruleProblem), or one that would take ical.js too many steps from
 * DTSTART (expansionSteps over MAX_EXPANSION_STEPS).
 */
export function recurrenceProblem(
  comp: ICAL.Component,
  untilMs: number,
  /** Where the walk starts (alignedSeries), DTSTART without one. */
  walkStart?: ICAL.Time,
): string | undefined {
  const start = readValue(comp, 'dtstart');
  const rules = comp.getAllProperties('rrule');
  // RFC 5545 says a component SHOULD NOT have more than one RRULE, ical.js walks all of them
  // at every step.
  if (rules.length > MAX_RRULES) return `it has more than ${MAX_RRULES} recurrence rules`;
  let steps = 0;
  for (const prop of rules) {
    let value: unknown;
    try {
      value = prop.getFirstValue();
    } catch {
      return 'the recurrence rule cannot be read';
    }
    if (!(value instanceof ICAL.Recur)) return 'the recurrence rule cannot be read';
    const problem = ruleProblem(value);
    if (problem) return problem;
    if (start instanceof ICAL.Time) {
      const interval = intervalProblem(value, start);
      if (interval) return interval;
      // ical.js walks every rule of the component at every step: each costs its steps times the
      // number of rules.
      const from = (walkStart ?? start).toUnixTime() * 1000;
      steps += expansionSteps(value, from, untilMs) * rules.length * zoneCost(start);
    }
  }
  // Every RDATE and EXDATE value is a further step of the walk.
  for (const name of ['rdate', 'exdate']) {
    for (const prop of comp.getAllProperties(name)) steps += prop.jCal.length - 3;
  }
  if (steps > MAX_EXPANSION_STEPS) return 'expanding it from its start would take too long';
  return undefined;
}

/**
 * Validates a recurrence rule (RFC 5545 RRULE value, daily to yearly) with
 * ical.js and returns it normalized. UNTIL gets the type RFC 5545 requires
 * for the start of the event.
 */
export function normalizeRrule(input: string, start: When): string {
  const rule = input.trim().replace(/^RRULE:/i, '');
  if (rule === '' || rule.length > 300) throw invalid('The recurrence rule is empty or too long.');
  const parts = new Map<string, string>();
  for (const piece of rule.split(';')) {
    const eq = piece.indexOf('=');
    const key = (eq === -1 ? piece : piece.slice(0, eq)).trim().toUpperCase();
    const value =
      eq === -1
        ? ''
        : piece
            .slice(eq + 1)
            .trim()
            .toUpperCase();
    if (!RRULE_PARTS.has(key) || value === '' || parts.has(key)) {
      throw invalid(
        `The recurrence rule part ${shown(piece)} is not supported. Use FREQ, INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, BYMONTH, BYYEARDAY, BYWEEKNO, BYSETPOS and WKST.`,
      );
    }
    parts.set(key, value);
  }
  const freq = parts.get('FREQ');
  if (!freq || !FREQS.has(freq))
    throw invalid('The recurrence rule needs FREQ=DAILY, WEEKLY, MONTHLY or YEARLY.');
  const interval = parts.get('INTERVAL');
  if (interval !== undefined && !(/^\d{1,3}$/.test(interval) && Number(interval) >= 1)) {
    throw invalid('INTERVAL must be a number from 1 to 999.');
  }
  const count = parts.get('COUNT');
  if (
    count !== undefined &&
    !(/^\d{1,5}$/.test(count) && Number(count) >= 1 && Number(count) <= 10_000)
  ) {
    throw invalid('COUNT must be a number from 1 to 10000.');
  }
  if (count !== undefined && parts.has('UNTIL'))
    throw invalid('A recurrence rule cannot have COUNT and UNTIL.');
  const until = parts.get('UNTIL');
  if (until !== undefined) parts.set('UNTIL', untilValue(until, start));
  for (const day of (parts.get('BYDAY') ?? '').split(',').filter(Boolean)) {
    const m = /^([+-]?\d{1,2})?([A-Z]{2})$/.exec(day);
    if (
      !m ||
      !DAY_NAMES.test(m[2]!) ||
      (m[1] !== undefined && (Number(m[1]) === 0 || Math.abs(Number(m[1])) > 53))
    ) {
      throw invalid(`The recurrence rule has an invalid BYDAY value ${shown(day)}.`);
    }
  }
  const wkst = parts.get('WKST');
  if (wkst !== undefined && !DAY_NAMES.test(wkst))
    throw invalid('WKST must be a two letter day name.');
  const checks: Array<[string, number, number]> = [
    ['BYMONTHDAY', -31, 31],
    ['BYMONTH', 1, 12],
    ['BYYEARDAY', -366, 366],
    ['BYWEEKNO', -53, 53],
    ['BYSETPOS', -366, 366],
  ];
  for (const [part, min, max] of checks) {
    const v = parts.get(part);
    if (v !== undefined) intList(v, min, max, part);
  }
  const normalized = [
    `FREQ=${freq}`,
    ...[...parts].filter(([k]) => k !== 'FREQ').map(([k, v]) => `${k}=${v}`),
  ].join(';');
  let recur: ICAL.Recur;
  try {
    recur = ICAL.Recur.fromString(normalized);
  } catch (err) {
    throw invalid(
      `The recurrence rule is not valid: ${err instanceof Error ? err.message.slice(0, 100) : 'unknown error'}.`,
    );
  }
  const problem = ruleProblem(recur);
  if (problem) throw invalid(`The recurrence rule is not supported: ${problem}.`);
  return normalized;
}

function setRecurrence(comp: ICAL.Component, rule: string | null | undefined, start: When): void {
  if (rule === undefined) return;
  comp.removeAllProperties('rrule');
  if (rule === null) {
    comp.removeAllProperties('exdate');
    comp.removeAllProperties('rdate');
    return;
  }
  const normalized = normalizeRrule(rule, start);
  const prop = new ICAL.Property('rrule');
  prop.setValue(ICAL.Recur.fromString(normalized));
  comp.addProperty(prop);
}

const STATUS_NAMES: Record<EventStatus, string> = {
  confirmed: 'CONFIRMED',
  tentative: 'TENTATIVE',
  cancelled: 'CANCELLED',
};

function newCalendar(): ICAL.Component {
  const root = new ICAL.Component('vcalendar');
  root.addPropertyWithValue('version', '2.0');
  root.addPropertyWithValue('prodid', PRODID);
  root.addPropertyWithValue('calscale', 'GREGORIAN');
  return root;
}

/** UID and file name stem of a new object. */
export function newUid(): string {
  return randomUUID().toUpperCase();
}

function checkOrder(start: When, end: When): void {
  if ((end.kind === 'date') !== (start.kind === 'date')) {
    throw invalid('start and end must both be dates (all day event) or both be date times.');
  }
  if (whenMs(end) < whenMs(start) || (start.kind === 'date' && whenMs(end) <= whenMs(start))) {
    throw invalid(
      'end must be after start. For an all day event end is the day after the last day.',
    );
  }
}

function eventEnd(start: When, end: string | undefined, timeZone: string | undefined): When {
  if (end === undefined) {
    return start.kind === 'date' ? shiftWhen(start, DAY) : shiftWhen(start, HOUR);
  }
  const w = parseWhen(end, timeZone ?? (start.kind === 'zoned' ? start.zone : undefined));
  checkOrder(start, w);
  return w;
}

/** A new calendar object with one event. */
export function buildEvent(
  input: EventInput,
  organizer: OrganizerInfo,
  now: Date,
  uid: string = newUid(),
): { text: string; uid: string } {
  const start = parseWhen(input.start, input.timeZone);
  const end = eventEnd(start, input.end, input.timeZone);
  const root = newCalendar();
  const ev = new ICAL.Component('vevent');
  root.addSubcomponent(ev);
  ev.addPropertyWithValue('uid', uid);
  putWhen(ev, 'dtstart', start);
  putWhen(ev, 'dtend', end);
  setSummary(ev, input.summary);
  setText(ev, 'location', input.location);
  setText(ev, 'description', input.description);
  setText(ev, 'url', input.url);
  if (input.status) ev.addPropertyWithValue('status', STATUS_NAMES[input.status]);
  ev.addPropertyWithValue('transp', input.availability === 'free' ? 'TRANSPARENT' : 'OPAQUE');
  ev.addPropertyWithValue('sequence', 0);
  if (input.recurrence !== undefined) {
    if (start.kind === 'utc') {
      throw invalid(
        'A recurring event needs timeZone (an IANA name), otherwise it would not keep its local time across daylight saving changes.',
      );
    }
    setRecurrence(ev, input.recurrence, start);
  }
  if (input.attendees && input.attendees.length > 0) {
    setOrganizer(ev, organizer);
    setAttendees(ev, input.attendees, organizer);
  }
  if (input.alarms) setAlarms(ev, input.alarms, input.summary, input.timeZone, 'start');
  touch(ev, now, false);
  ensureTimezones(root, input.recurrence !== undefined);
  return { text: `${root.toString()}\r\n`, uid };
}

function currentWhen(comp: ICAL.Component, name: string): When | undefined {
  const v = comp.getFirstPropertyValue(name);
  return v instanceof ICAL.Time ? whenOfTime(v) : undefined;
}

function dayOf(w: When): { year: number; month: number; day: number } {
  if (w.kind === 'date') return w;
  if (w.kind === 'utc') return fieldsOfUtc(w.ms);
  return w.fields;
}

/** Finds the occurrence of a series that starts at `input`, or undefined. */
export function findOccurrence(obj: ParsedObject, input: string): ICAL.Time | undefined {
  const startWhen = currentWhen(obj.master, 'dtstart');
  if (!startWhen) return undefined;
  // A zone read as UTC (no IANA name) gives no hint, the occurrence then needs its offset.
  const hint =
    startWhen.kind === 'zoned' && isValidTimeZone(startWhen.zone) ? startWhen.zone : undefined;
  const wanted = parseWhen(input, hint);
  const problem = recurrenceProblem(obj.master, whenMs(wanted) + 2 * DAY);
  if (problem) {
    throw invalid(
      `The occurrences of this event are not expanded (${problem}). Change or delete the whole series, or use the Calendar app.`,
    );
  }
  const it = new ICAL.Event(obj.master).iterator();
  for (let n = 0; n < MAX_ITERATIONS; n++) {
    const next = it.next();
    if (!next) return undefined;
    const w = whenOfTime(next);
    if (wanted.kind === 'date') {
      const a = dayOf(w);
      if (a.year === wanted.year && a.month === wanted.month && a.day === wanted.day) return next;
    } else if (whenMs(w) === whenMs(wanted)) {
      return next;
    }
    if (whenMs(w) > whenMs(wanted) + 2 * DAY) return undefined;
  }
  return undefined;
}

function sameRecurrenceId(comp: ICAL.Component, occurrence: ICAL.Time): boolean {
  const rid = comp.getFirstPropertyValue('recurrence-id');
  if (!(rid instanceof ICAL.Time)) return false;
  return rid.isDate === occurrence.isDate && rid.toUnixTime() === occurrence.toUnixTime();
}

/**
 * The component a change applies to: the master, or the override of one
 * occurrence, which is created from the master when it does not exist yet.
 */
function target(obj: ParsedObject, occurrence: string | undefined): ICAL.Component {
  if (occurrence === undefined) return obj.master;
  if (!obj.master.hasProperty('rrule') && !obj.master.hasProperty('rdate')) {
    throw invalid('This event does not repeat, so there is no single occurrence to change.');
  }
  const occ = findOccurrence(obj, occurrence);
  if (!occ) {
    throw invalid(
      `The event has no occurrence starting at ${shown(occurrence)}. Use the recurrenceId of icloud_event_list.`,
    );
  }
  const existing = obj.overrides.find((c) => sameRecurrenceId(c, occ));
  if (existing) return existing;
  const comp = new ICAL.Component('vevent');
  for (const prop of obj.master.getAllProperties()) {
    if (
      [
        'rrule',
        'rdate',
        'exdate',
        'exrule',
        'dtstart',
        'dtend',
        'duration',
        'recurrence-id',
      ].includes(prop.name)
    )
      continue;
    comp.addProperty(new ICAL.Property(structuredClone(prop.jCal)));
  }
  for (const alarm of obj.master.getAllSubcomponents('valarm')) {
    comp.addSubcomponent(new ICAL.Component(structuredClone(alarm.jCal)));
  }
  const startWhen = whenOfTime(occ);
  putWhen(comp, 'recurrence-id', startWhen);
  putWhen(comp, 'dtstart', startWhen);
  // The end ical.js gives the occurrence: the duration of the master added to the local start,
  // so an occurrence over a change of daylight saving time keeps its wall clock end.
  const end = occ.clone();
  end.addDuration(new ICAL.Event(obj.master).duration);
  putWhen(comp, 'dtend', whenOfTime(end));
  obj.root.addSubcomponent(comp);
  obj.overrides.push(comp);
  return comp;
}

function applyTimes(
  comp: ICAL.Component,
  patch: Pick<EventPatch, 'start' | 'end' | 'timeZone'>,
): void {
  if (patch.start === undefined && patch.end === undefined) {
    if (patch.timeZone !== undefined) {
      throw invalid('timeZone is only used together with start or end.');
    }
    return;
  }
  const { start: oldStart, end: oldEnd } = eventTimes(comp);
  const oldStartWhen = whenOfTime(oldStart);
  const oldEndWhen = whenOfTime(oldEnd);
  const hint = patch.timeZone ?? (oldStartWhen.kind === 'zoned' ? oldStartWhen.zone : undefined);
  const newStart = patch.start !== undefined ? parseWhen(patch.start, hint) : oldStartWhen;
  let newEnd: When;
  if (patch.end !== undefined) {
    newEnd = eventEnd(newStart, patch.end, hint);
  } else {
    // Keep the duration when only the start moves.
    const duration = whenMs(oldEndWhen) - whenMs(oldStartWhen);
    if ((newStart.kind === 'date') !== (oldStartWhen.kind === 'date')) {
      newEnd = eventEnd(newStart, undefined, hint);
    } else {
      newEnd = shiftWhen(newStart, duration);
    }
  }
  checkOrder(newStart, newEnd);
  putWhen(comp, 'dtstart', newStart);
  comp.removeAllProperties('duration');
  putWhen(comp, 'dtend', newEnd);
}

/**
 * A value as written with its TZID parameter: ical.js leaves a value
 * floating when the VTIMEZONE of its TZID is not in the object yet (a zone
 * just set) and for the values of a list.
 */
function whenOfValue(t: ICAL.Time, tzid: unknown): When {
  const own = whenOfTime(t);
  if (own.kind !== 'floating' || typeof tzid !== 'string') return own;
  if (tzid.toUpperCase() === 'UTC') return { kind: 'utc', ms: own.ms };
  return whenAtWall({ kind: 'zoned', zone: tzid, fields: own.fields, ms: own.ms }, own.ms);
}

/** The first value of the property `name` with its TZID, see whenOfValue. */
function writtenWhen(comp: ICAL.Component, name: string): When | undefined {
  const prop = comp.getFirstProperty(name);
  const v = prop?.getFirstValue();
  return v instanceof ICAL.Time ? whenOfValue(v, prop!.getParameter('tzid')) : undefined;
}

/** The wall clock time of `w` as the ms of a UTC time with the same fields. */
function wallMs(w: When): number {
  if (w.kind === 'date') return Date.UTC(w.year, w.month - 1, w.day);
  if (w.kind === 'utc') return w.ms;
  const f = w.fields;
  return Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
}

/** A value of the kind and zone of `frame` at the wall clock time `wall` (see wallMs). */
function whenAtWall(frame: When, wall: number): When {
  const f = fieldsOfUtc(wall);
  switch (frame.kind) {
    case 'date':
      return { kind: 'date', year: f.year, month: f.month, day: f.day };
    case 'utc':
      return { kind: 'utc', ms: wall };
    case 'floating':
      return { kind: 'floating', fields: f, ms: wall };
    case 'zoned':
      return {
        kind: 'zoned',
        zone: frame.zone,
        fields: f,
        ms: isValidTimeZone(frame.zone) ? instantOfLocal(f, frame.zone) : wall,
      };
  }
}

/**
 * The positions in `overrides` of the changed occurrences whose
 * RECURRENCE-ID names no date of the series, so nothing ties them to it
 * any more. Undefined when the series is not walked (recurrenceProblem).
 */
export function detachedOverrides(obj: ParsedObject): Set<number> | undefined {
  const { master, overrides } = obj;
  if (!master.hasProperty('rrule') && !master.hasProperty('rdate')) {
    return new Set(overrides.keys());
  }
  const rids = overrides.map(ridOf);
  let last = Number.NEGATIVE_INFINITY;
  for (const rid of rids) if (rid) last = Math.max(last, rid.toUnixTime() * 1000);
  if (last === Number.NEGATIVE_INFINITY) return new Set();
  last += 2 * DAY;
  if (recurrenceProblem(master, last) !== undefined) return undefined;
  // By text and by instant, as expandCompact relates a changed occurrence.
  const dates = new Set<string>();
  const it = new ICAL.Event(master).iterator();
  for (let n = 0; ; n++) {
    if (n >= MAX_ITERATIONS) return undefined;
    const next = it.next();
    if (!next || next.toUnixTime() * 1000 > last) break;
    dates.add(`text ${next.toString()}`);
    dates.add(`at ${next.toUnixTime()}`);
  }
  const out = new Set<number>();
  for (const [i, rid] of rids.entries()) {
    if (rid && !dates.has(`text ${rid.toString()}`) && !dates.has(`at ${rid.toUnixTime()}`)) {
      out.add(i);
    }
  }
  return out;
}

/** Most occurrences dateExclusions walks, so a series of minutes cannot stall an update. */
const EXCLUSION_WALK_CAP = 5_000;

/**
 * The occurrences of a timed series on each day that EXDATE names as a
 * DATE, as instants, by the day as text (EXDATE is not applied, a date
 * excludes every occurrence of its day). A day without an occurrence maps
 * to an empty list. The map is empty when the walk passes
 * `EXCLUSION_WALK_CAP` occurrences before the last day (a series of
 * minutes without an end), the dates stay dates then. Call it before the
 * start is changed.
 */
function dateExclusions(master: ICAL.Component): Map<string, number[]> {
  const props = master.getAllProperties('exdate');
  const found = new Map<string, number[]>();
  for (const prop of props) {
    for (const v of prop.getValues()) {
      if (v instanceof ICAL.Time && v.isDate) found.set(dateText(v.year, v.month, v.day), []);
    }
  }
  const start = master.getFirstPropertyValue('dtstart');
  if (found.size === 0 || !(start instanceof ICAL.Time) || start.isDate) return new Map();
  const last = [...found.keys()].reduce((a, b) => (a > b ? a : b));
  // RecurExpansion reads EXDATE when it is made, so the walk needs them off.
  master.removeAllProperties('exdate');
  try {
    const it = new ICAL.RecurExpansion({ component: master, dtstart: start });
    for (let n = 0; n <= EXCLUSION_WALK_CAP; n++) {
      const next = it.next();
      if (!next) return found;
      const day = dateText(next.year, next.month, next.day);
      if (day > last) return found;
      found.get(day)?.push(next.toUnixTime() * 1000);
    }
    return new Map();
  } catch {
    // A rule ical.js cannot walk: the dates stay dates.
    return new Map();
  } finally {
    for (const prop of props) master.addProperty(prop);
  }
}

/**
 * Moves the values that name occurrences of a series, EXDATE, RDATE and
 * the RECURRENCE-ID of changed occurrences, along with a start that moved
 * from `oldStart` to `newStart`, so they keep naming
 * the same occurrences: by the same change of wall clock time, each in its
 * own zone. When the start changes its zone or between date and date time,
 * the values are read in the old zone and written in the new one. `excluded` is
 * dateExclusions of the series as it was before the start moved.
 */
function shiftOccurrenceValues(
  obj: ParsedObject,
  oldStart: When,
  newStart: When,
  excluded: Map<string, number[]>,
): void {
  const delta = wallMs(newStart) - wallMs(oldStart);
  const sameFrame =
    oldStart.kind === newStart.kind &&
    (oldStart.kind !== 'zoned' || (newStart.kind === 'zoned' && oldStart.zone === newStart.zone));
  if (delta === 0 && sameFrame) return;
  const timed = oldStart.kind !== 'date';
  const zoneOf = (w: When) => (w.kind === 'zoned' && isValidTimeZone(w.zone) ? w.zone : undefined);
  /** The wall clock time in the frame of `frame` of an instant. */
  const wallOfInstant = (frame: When, ms: number): number => {
    const zone = zoneOf(frame);
    return zone ? wallMs({ kind: 'floating', fields: localFields(ms, zone), ms: 0 }) : ms;
  };
  /** The instant of a wall clock time in the frame of `frame`. */
  const instantOfWall = (frame: When, wall: number): number => whenMs(whenAtWall(frame, wall));
  const startOfDay = (wall: number) => Math.floor(wall / DAY) * DAY;
  const timeOfDay = wallMs(oldStart) - startOfDay(wallMs(oldStart));
  /**
   * The value moved along. `kind` tells how ical.js reads a value that is
   * not in the form of DTSTART: a RECURRENCE-ID by its text and by its
   * instant, EXDATE and RDATE by their instant (a floating time as UTC), a
   * DATE in EXDATE by the date of the occurrence in the zone of DTSTART.
   */
  const shift = (t: ICAL.Time, tzid: unknown, kind: 'rid' | 'list'): When => {
    const own = whenOfValue(t, tzid);
    const inFrame =
      own.kind === oldStart.kind &&
      (own.kind !== 'zoned' || (oldStart.kind === 'zoned' && own.zone === oldStart.zone));
    // The wall clock time of the occurrence the value names, in the frame of the old start.
    let wall: number;
    if (inFrame || !timed) {
      wall = wallMs(own);
    } else if (own.kind === 'date') {
      // A date names the occurrence of that day: the date at the time of day of the series.
      wall = wallMs(own) + timeOfDay;
    } else if (own.kind === 'floating' && kind === 'rid') {
      wall = wallMs(own);
    } else {
      // UTC, another zone or a floating time read as UTC: the instant in the zone of the start.
      wall = wallOfInstant(oldStart, own.kind === 'floating' ? wallMs(own) : own.ms);
    }
    const moved = wall + delta;
    // An all day series: its values move by whole days, into date times when it gets a time.
    if (!timed) return whenAtWall(sameFrame ? own : newStart, moved);
    // A date stays a date, the day of the moved occurrence in the new zone. A date in EXDATE
    // of a timed series is not shifted here unless its occurrences are unknown (see dateExclusions).
    if (own.kind === 'date') return whenAtWall(own, moved);
    if (!sameFrame || inFrame) return whenAtWall(newStart, moved);
    // Written back in its own form at the instant of the moved occurrence.
    const ms = instantOfWall(newStart, moved);
    switch (own.kind) {
      case 'utc':
        return { kind: 'utc', ms };
      case 'zoned':
        return zoneOf(own)
          ? { kind: 'zoned', zone: own.zone, fields: localFields(ms, own.zone), ms }
          : whenAtWall(newStart, moved);
      case 'floating':
        return kind === 'rid' ? whenAtWall(own, moved) : whenAtWall(own, ms);
      default:
        return whenAtWall(newStart, moved);
    }
  };
  // The instants written to EXDATE, so a date and a date time naming one occurrence are written once.
  const written = new Set<number>();
  const dateWalls: number[] = [];
  const put = (name: string, w: When) => {
    if (name === 'exdate') {
      if (written.has(whenMs(w))) return;
      written.add(whenMs(w));
    }
    addWhen(obj.master, name, w);
  };
  for (const name of ['exdate', 'rdate']) {
    const props = obj.master.getAllProperties(name);
    if (props.length === 0) continue;
    obj.master.removeAllProperties(name);
    for (const prop of props) {
      for (const v of prop.getValues()) {
        const tzid = prop.getParameter('tzid');
        const found =
          name === 'exdate' && timed && v instanceof ICAL.Time && v.isDate
            ? excluded.get(dateText(v.year, v.month, v.day))
            : undefined;
        if (found) {
          // RFC 5545 gives EXDATE the value type of DTSTART, and ical.js sorts a date by instant
          // but compares it by day, so next to a date time exclusion it can hide the occurrence of
          // that one. The date excludes every occurrence of its day: each is written as a date
          // time in the form of the new DTSTART, by the wall clock of the series. A day without
          // an occurrence keeps naming the time of day of the series.
          const own = whenOfValue(v as ICAL.Time, tzid);
          if (found.length === 0) dateWalls.push(wallMs(own) + timeOfDay);
          for (const ms of found) dateWalls.push(wallOfInstant(oldStart, ms));
        } else if (v instanceof ICAL.Time) {
          put(name, shift(v, tzid, 'list'));
        } else if (v instanceof ICAL.Period) {
          const start = jcalOf(shift(v.start, tzid, 'list'));
          const end = v.end ? jcalOf(shift(v.end, tzid, 'list')).value : v.getDuration().toString();
          obj.master.addProperty(
            new ICAL.Property([
              name,
              start.tzid !== undefined ? { tzid: start.tzid } : {},
              'period',
              [start.value, end],
            ]),
          );
        }
      }
    }
  }
  // After the date times, so a date never takes the place of one written by its own value.
  for (const wall of dateWalls) put('exdate', whenAtWall(newStart, wall + delta));
  for (const o of obj.overrides) {
    const prop = o.getFirstProperty('recurrence-id');
    const v = prop?.getFirstValue();
    if (!prop || !(v instanceof ICAL.Time)) continue;
    const range = prop.getParameter('range');
    o.removeAllProperties('recurrence-id');
    const moved = addWhen(o, 'recurrence-id', shift(v, prop.getParameter('tzid'), 'rid'));
    if (typeof range === 'string') moved.setParameter('range', range);
  }
}

/**
 * Applies a patch to the stored object (or to one occurrence of it) and
 * returns the new iCalendar text. Everything the model does not know stays.
 */
export function updateEvent(
  text: string,
  patch: EventPatch,
  options: { organizer: OrganizerInfo; now: Date; occurrence?: string },
): string {
  return updateEventDetailed(text, patch, options).text;
}

/**
 * updateEvent, together with the changed component after the change (the
 * master, or the occurrence), as it goes out to the people in it.
 */
export function updateEventDetailed(
  text: string,
  patch: EventPatch,
  options: { organizer: OrganizerInfo; now: Date; occurrence?: string },
): { text: string; changed: EventData } {
  const obj = parseObject(text, 'VEVENT');
  const comp = target(obj, options.occurrence);
  const isOverride = comp !== obj.master;
  if (patch.recurrence !== undefined && isOverride) {
    throw invalid(
      'The recurrence rule belongs to the whole series, leave occurrence out to change it.',
    );
  }
  if (patch.summary !== undefined) setSummary(comp, patch.summary);
  setText(comp, 'location', patch.location);
  setText(comp, 'description', patch.description);
  setText(comp, 'url', patch.url);
  if (patch.status) comp.updatePropertyWithValue('status', STATUS_NAMES[patch.status]);
  if (patch.availability) {
    comp.updatePropertyWithValue(
      'transp',
      patch.availability === 'free' ? 'TRANSPARENT' : 'OPAQUE',
    );
  }
  const series = !isOverride && (comp.hasProperty('rrule') || comp.hasProperty('rdate'));
  const before = series && patch.start !== undefined ? writtenWhen(comp, 'dtstart') : undefined;
  const excluded = before ? dateExclusions(comp) : new Map<string, number[]>();
  applyTimes(comp, patch);
  const after = writtenWhen(comp, 'dtstart');
  if (before && after) shiftOccurrenceValues(obj, before, after, excluded);
  if (patch.recurrence !== undefined) {
    const start = currentWhen(comp, 'dtstart');
    if (patch.recurrence !== null && start?.kind === 'utc') {
      throw invalid(
        'A recurring event needs a time zone (an IANA name), pass timeZone with start.',
      );
    }
    setRecurrence(comp, patch.recurrence, start ?? { kind: 'utc', ms: 0 });
    if (patch.recurrence === null) {
      for (const o of obj.overrides) obj.root.removeSubcomponent(o);
      obj.overrides.length = 0;
    }
  }
  if (patch.attendees !== undefined) {
    const org = organizerOf(comp);
    const own = new Set(options.organizer.addresses.map((a) => a.toLowerCase()));
    if (org && !own.has(org.address.toLowerCase())) {
      throw invalid('Only the organizer of an event can change its attendees.');
    }
    if (!org && patch.attendees.length > 0) setOrganizer(comp, options.organizer);
    setAttendees(comp, patch.attendees, options.organizer);
    if (patch.attendees.length === 0) {
      comp.removeAllProperties('attendee');
      comp.removeAllProperties('organizer');
    }
  }
  if (patch.alarms !== undefined) {
    const start = currentWhen(comp, 'dtstart');
    setAlarms(
      comp,
      patch.alarms,
      textOf(comp, 'summary') ?? '',
      start?.kind === 'zoned' ? start.zone : undefined,
      'start',
    );
  }
  touch(comp, options.now, true);
  if (isOverride) touch(obj.master, options.now, false);
  ensureTimezones(obj.root, obj.master.hasProperty('rrule'));
  pruneTimezones(obj.root);
  const { start, end } = eventTimes(comp);
  const rid = ridOf(comp);
  const changed = eventFrom(comp, start, end, rid, obj.master);
  return { text: serializeObject(obj), changed };
}

/** Removes one occurrence of a series: EXDATE on the master, and the changed occurrence if there is one. */
export function deleteOccurrence(text: string, occurrence: string, now: Date): string {
  const obj = parseObject(text, 'VEVENT');
  if (!obj.master.hasProperty('rrule') && !obj.master.hasProperty('rdate')) {
    throw invalid('This event does not repeat, so there is no single occurrence to delete.');
  }
  const occ = findOccurrence(obj, occurrence);
  if (!occ) {
    throw invalid(
      `The event has no occurrence starting at ${shown(occurrence)}. Use the recurrenceId of icloud_event_list.`,
    );
  }
  for (const o of obj.overrides.filter((c) => sameRecurrenceId(c, occ))) {
    obj.root.removeSubcomponent(o);
  }
  const w = whenOfTime(occ);
  if (w.kind === 'date') addProp(obj.master, 'exdate', 'date', dateText(w.year, w.month, w.day));
  else if (w.kind === 'utc') {
    addProp(obj.master, 'exdate', 'date-time', `${formatLocal(fieldsOfUtc(w.ms))}Z`);
  } else {
    addProp(
      obj.master,
      'exdate',
      'date-time',
      formatLocal(w.fields),
      w.kind === 'zoned' ? w.zone : undefined,
    );
  }
  touch(obj.master, now, true);
  return serializeObject(obj);
}

export type Response = 'accepted' | 'declined' | 'tentative';

const PARTSTATS: Record<Response, string> = {
  accepted: 'ACCEPTED',
  declined: 'DECLINED',
  tentative: 'TENTATIVE',
};

/**
 * Sets PARTSTAT of the account's own ATTENDEE entry. SEQUENCE stays, only
 * the organizer raises it (RFC 5546).
 */
export function respondToEvent(
  text: string,
  ownAddresses: string[],
  response: Response,
  options: { now: Date; occurrence?: string },
): string {
  const obj = parseObject(text, 'VEVENT');
  const own = new Set(ownAddresses.map((a) => a.toLowerCase()));
  const comp = target(obj, options.occurrence);
  const mine = comp
    .getAllProperties('attendee')
    .find((p) => own.has(addressOf(participantValue(p))?.toLowerCase() ?? ''));
  if (!mine)
    throw invalid(
      'This account is not an attendee of the event, so there is nothing to respond to.',
    );
  mine.setParameter('partstat', PARTSTATS[response]);
  mine.removeParameter('rsvp');
  setStamp(comp, 'dtstamp', options.now);
  setStamp(comp, 'last-modified', options.now);
  return serializeObject(obj);
}

/* ----------------------------------------------------------------- todos */

export interface TodoData {
  uid: string;
  summary: string;
  notes?: string;
  start?: string;
  due?: string;
  allDay?: boolean;
  timeZone?: string;
  completed: boolean;
  completedAt?: string;
  priority?: number;
  status?: string;
  percentComplete?: number;
  url?: string;
  alarms: AlarmData[];
  recurrence?: string;
}

export interface TodoInput {
  summary: string;
  notes?: string;
  start?: string;
  due?: string;
  timeZone?: string;
  priority?: number;
  url?: string;
  alarms?: AlarmInput[];
}

export interface TodoPatch {
  summary?: string;
  notes?: string | null;
  start?: string | null;
  due?: string | null;
  timeZone?: string;
  priority?: number | null;
  url?: string | null;
  completed?: boolean;
  alarms?: AlarmInput[];
}

/**
 * The due time of a todo: DUE, or DTSTART plus DURATION (RFC 5545 allows
 * either), the duration added to the local start as ical.js does.
 */
function todoDue(comp: ICAL.Component): When | undefined {
  const due = currentWhen(comp, 'due');
  if (due) return due;
  const start = comp.getFirstPropertyValue('dtstart');
  const duration = comp.getFirstPropertyValue('duration');
  if (!(start instanceof ICAL.Time) || !(duration instanceof ICAL.Duration)) return undefined;
  const end = start.clone();
  end.addDuration(duration);
  return whenOfTime(end);
}

export function describeTodo(obj: ParsedObject): TodoData {
  const comp = obj.master;
  const start = currentWhen(comp, 'dtstart');
  const due = todoDue(comp);
  const completedAt = currentWhen(comp, 'completed');
  const status = textOf(comp, 'status')?.toLowerCase();
  const priority = comp.getFirstPropertyValue('priority');
  const percent = comp.getFirstPropertyValue('percent-complete');
  const notes = textOf(comp, 'description');
  const url = textOf(comp, 'url');
  const recurrence = recurrenceOf(comp);
  const reference = due ?? start;
  const zone = reference ? zoneOf(reference) : undefined;
  return {
    uid: textOf(comp, 'uid') ?? '',
    summary: textOf(comp, 'summary') ?? '',
    ...(notes ? { notes } : {}),
    ...(start ? { start: formatWhen(start) } : {}),
    ...(due ? { due: formatWhen(due), allDay: due.kind === 'date' } : {}),
    ...(zone ? { timeZone: zone } : {}),
    completed: status === 'completed' || completedAt !== undefined,
    ...(completedAt ? { completedAt: formatWhen(completedAt) } : {}),
    ...(typeof priority === 'number' && priority > 0 ? { priority } : {}),
    ...(status ? { status } : {}),
    ...(typeof percent === 'number' ? { percentComplete: percent } : {}),
    ...(url ? { url } : {}),
    alarms: alarmsOf(comp),
    ...(recurrence ? { recurrence } : {}),
  };
}

/** Due time of a todo in ms, undefined without one. */
export function todoDueMs(obj: ParsedObject): number | undefined {
  const due = todoDue(obj.master);
  return due ? whenMs(due) : undefined;
}

function setCompleted(comp: ICAL.Component, completed: boolean, now: Date): void {
  if (completed) {
    comp.updatePropertyWithValue('status', 'COMPLETED');
    comp.updatePropertyWithValue('percent-complete', 100);
    comp.removeAllProperties('completed');
    addProp(comp, 'completed', 'date-time', `${formatLocal(fieldsOfUtc(now.getTime()))}Z`);
  } else {
    comp.updatePropertyWithValue('status', 'NEEDS-ACTION');
    comp.removeAllProperties('percent-complete');
    comp.removeAllProperties('completed');
  }
}

function applyTodoTimes(
  comp: ICAL.Component,
  patch: Pick<TodoPatch, 'start' | 'due' | 'timeZone'>,
): void {
  const existing = todoDue(comp) ?? currentWhen(comp, 'dtstart');
  const hint = patch.timeZone ?? (existing?.kind === 'zoned' ? existing.zone : undefined);
  // DURATION counts from DTSTART. Setting DUE replaces it (RFC 5545 allows only one of them),
  // removing DTSTART turns it into the DUE it gave, so the todo keeps its due time.
  if (comp.hasProperty('duration') && (patch.due !== undefined || patch.start === null)) {
    const implied = todoDue(comp);
    comp.removeAllProperties('duration');
    if (patch.due === undefined && implied) putWhen(comp, 'due', implied);
  }
  for (const [field, name] of [
    ['start', 'dtstart'],
    ['due', 'due'],
  ] as const) {
    const value = patch[field];
    if (value === undefined) continue;
    if (value === null) comp.removeAllProperties(name);
    else putWhen(comp, name, parseWhen(value, hint));
  }
  const start = currentWhen(comp, 'dtstart');
  const due = todoDue(comp);
  if (start && due && (start.kind === 'date') !== (due.kind === 'date')) {
    throw invalid('start and due must both be dates or both be date times.');
  }
  if (start && due && whenMs(due) < whenMs(start)) throw invalid('due must not be before start.');
}

export function buildTodo(
  input: TodoInput,
  now: Date,
  uid: string = newUid(),
): { text: string; uid: string } {
  const root = newCalendar();
  const todo = new ICAL.Component('vtodo');
  root.addSubcomponent(todo);
  todo.addPropertyWithValue('uid', uid);
  setSummary(todo, input.summary);
  setText(todo, 'description', input.notes);
  setText(todo, 'url', input.url);
  applyTodoTimes(todo, {
    ...(input.start !== undefined ? { start: input.start } : {}),
    ...(input.due !== undefined ? { due: input.due } : {}),
    ...(input.timeZone !== undefined ? { timeZone: input.timeZone } : {}),
  });
  if (input.priority !== undefined && input.priority > 0)
    todo.addPropertyWithValue('priority', input.priority);
  todo.addPropertyWithValue('status', 'NEEDS-ACTION');
  todo.addPropertyWithValue('sequence', 0);
  if (input.alarms) {
    const hasDue = todo.hasProperty('due');
    if (input.alarms.some((a) => a.minutesBefore !== undefined) && !hasDue) {
      throw invalid(
        'An alarm with minutesBefore needs a due time. Use "at" for an absolute alarm.',
      );
    }
    setAlarms(todo, input.alarms, input.summary, input.timeZone, 'end');
  }
  setStamp(todo, 'dtstamp', now);
  setStamp(todo, 'created', now);
  setStamp(todo, 'last-modified', now);
  ensureTimezones(root, false);
  return { text: `${root.toString()}\r\n`, uid };
}

export function updateTodo(text: string, patch: TodoPatch, now: Date): string {
  const obj = parseObject(text, 'VTODO');
  const comp = obj.master;
  if (patch.summary !== undefined) setSummary(comp, patch.summary);
  setText(comp, 'description', patch.notes);
  setText(comp, 'url', patch.url);
  if (patch.priority !== undefined) {
    if (patch.priority === null || patch.priority === 0) comp.removeAllProperties('priority');
    else comp.updatePropertyWithValue('priority', patch.priority);
  }
  applyTodoTimes(comp, patch);
  if (patch.completed !== undefined) setCompleted(comp, patch.completed, now);
  if (patch.alarms !== undefined) {
    const due = todoDue(comp);
    if (patch.alarms.some((a) => a.minutesBefore !== undefined) && !due) {
      throw invalid(
        'An alarm with minutesBefore needs a due time. Use "at" for an absolute alarm.',
      );
    }
    setAlarms(
      comp,
      patch.alarms,
      textOf(comp, 'summary') ?? '',
      due?.kind === 'zoned' ? due.zone : undefined,
      'end',
    );
  }
  touch(comp, now, true);
  ensureTimezones(obj.root, false);
  pruneTimezones(obj.root);
  return serializeObject(obj);
}

/** The UID of the first component of a calendar object, for move and copy. */
export function uidOf(text: string, kind: ObjectKind): string | undefined {
  return textOf(parseObject(text, kind).master, 'uid');
}

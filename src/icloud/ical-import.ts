import ICAL from 'ical.js';
import { hasUnsafeControls, unifyLineEnds } from './content-lines.js';
import { ICloudError } from './errors.js';
import {
  MAX_OBJECT_CHARS,
  newUid,
  parseObject,
  participantsOf,
  rruleWritable,
  serializeForAudience,
  serializeObject,
  technicalUidText,
} from './ical.js';
import { isValidTimeZone } from './timezone.js';

/*
 * iCalendar text from outside (a file, an attachment of a mail) as calendar
 * objects of the account. Runs in the worker (ical-tasks.ts), in two steps
 * so no single one has to read everything: splitImport cuts the text into
 * one object per event, cleanImport checks and cleans one of them.
 *
 * iCloud acts on what is stored: it mails everyone named as ORGANIZER or
 * ATTENDEE, and a client runs the alarms and loads attachments and images.
 * An imported event therefore keeps none of them.
 */

/** Largest text read, the same bound as for one calendar object (heap and time of the worker). */
export const MAX_IMPORT_CHARS = MAX_OBJECT_CHARS;
export const MAX_IMPORT_EVENTS = 200;
/** Most VEVENTs in a text, the changed occurrences of series included. */
export const MAX_IMPORT_COMPONENTS = 1000;
/** The time zones are repeated in every object, so the objects together are bounded as well. */
const MAX_SPLIT_CHARS = 4 * MAX_IMPORT_CHARS;
const MAX_UID_CHARS = 255;

const PRODID = '-//Lejangt//icloud-mcp//EN';

type JCal = [string, unknown[], JCal[]];

function invalid(message: string): ICloudError {
  return new ICloudError(message, { service: 'caldav', code: 'invalid' });
}

export interface ImportGroup {
  /** UID as written, undefined for an event without a usable one. */
  uid?: string;
  /** A VCALENDAR with the event, its changed occurrences and the time zones they name. */
  text: string;
  /** Why the event cannot be imported, found while splitting. */
  problem?: string;
}

export interface ImportSplit {
  events: ImportGroup[];
  /** Components that are not imported, by upper case name (VTODO, VJOURNAL, VFREEBUSY). */
  otherComponents: Record<string, number>;
  /** True when the text has a METHOD (an invitation or cancellation), which is dropped. */
  hasMethod: boolean;
  /** Properties of the calendar that name a URL to load or how often, dropped, by upper case name. */
  fetchProps: string[];
}

/** Properties whose URL a client loads by itself (RFC 7986), and how often it does. */
const FETCH_PROPS = ['image', 'source', 'refresh-interval'];

function jcalOf(text: string): JCal[] {
  let parsed: unknown;
  try {
    parsed = ICAL.parse(unifyLineEnds(text));
  } catch {
    throw invalid('The text is not valid iCalendar data.');
  }
  // One VCALENDAR gives a component, several give a list of them.
  const roots = (typeof (parsed as unknown[])[0] === 'string' ? [parsed] : parsed) as JCal[];
  if (roots.length === 0 || roots.some((r) => r[0] !== 'vcalendar')) {
    throw invalid('The text is not a VCALENDAR.');
  }
  return roots;
}

/** The first text value of a property, trimmed, undefined without one. */
function firstText(comp: JCal, name: string): string | undefined {
  const prop = (comp[1] as unknown[][]).find((p) => p[0] === name);
  const value = prop?.[3];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function tzidsIn(comp: JCal, into: Set<string>): void {
  for (const prop of comp[1] as unknown[][]) {
    const tzid = (prop[1] as Record<string, unknown> | undefined)?.tzid;
    if (typeof tzid === 'string') into.add(tzid);
  }
  for (const sub of comp[2]) tzidsIn(sub, into);
}

/** A UID that can be stored as it is: not too long, no control characters. */
function usableUid(uid: string | undefined): uid is string {
  // eslint-disable-next-line no-control-regex
  return uid !== undefined && uid.length <= MAX_UID_CHARS && !/[\u0000-\u001f\u007f]/.test(uid);
}

/**
 * Cuts an iCalendar text into one object per event: the VEVENTs of a
 * VCALENDAR with the same UID belong together (a series with its changed
 * occurrences), one without a UID stands alone. Properties of the
 * VCALENDAR (METHOD, SOURCE, X-WR-CALNAME) are dropped. Time zones with an IANA
 * name are left out, parseObject generates them.
 */
export function splitImport(text: string): ImportSplit {
  const events: ImportGroup[] = [];
  const other = new Map<string, number>();
  let hasMethod = false;
  const fetchProps = new Set<string>();
  let chars = 0;
  for (const root of jcalOf(text)) {
    if (firstText(root, 'method') !== undefined) hasMethod = true;
    for (const name of FETCH_PROPS) {
      if ((root[1] as unknown[][]).some((p) => p[0] === name)) fetchProps.add(name.toUpperCase());
    }
    const zones = new Map<string, JCal>();
    const groups = new Map<string, JCal[]>();
    let single = 0;
    for (const comp of root[2]) {
      if (comp[0] === 'vtimezone') {
        const tzid = firstText(comp, 'tzid');
        if (tzid !== undefined && !zones.has(tzid)) zones.set(tzid, comp);
      } else if (comp[0] === 'vevent') {
        const uid = firstText(comp, 'uid');
        const key = usableUid(uid) ? `u${uid}` : `n${single++}`;
        const list = groups.get(key);
        if (list) list.push(comp);
        else groups.set(key, [comp]);
      } else {
        const name = comp[0].toUpperCase();
        other.set(name, (other.get(name) ?? 0) + 1);
      }
    }
    for (const [key, comps] of groups) {
      if (events.length >= MAX_IMPORT_EVENTS) {
        throw invalid(
          `The text holds more than ${MAX_IMPORT_EVENTS} events, split it. Nothing was imported.`,
        );
      }
      const tzids = new Set<string>();
      for (const comp of comps) tzidsIn(comp, tzids);
      const foreign = [...tzids].filter((t) => !isValidTimeZone(t));
      const missing = foreign.some((t) => !zones.has(t));
      const object: JCal = [
        'vcalendar',
        [
          ['version', {}, 'text', '2.0'],
          ['prodid', {}, 'text', PRODID],
          ['calscale', {}, 'text', 'GREGORIAN'],
        ],
        [...foreign.map((t) => zones.get(t)).filter((z) => z !== undefined), ...comps],
      ];
      const out = `${ICAL.stringify(object)}\r\n`;
      chars += out.length;
      if (chars > MAX_SPLIT_CHARS) {
        throw invalid('The time zones of the text are too large. Nothing was imported.');
      }
      events.push({
        ...(key.startsWith('u') ? { uid: key.slice(1) } : {}),
        text: out,
        ...(missing ? { problem: 'It names a time zone that the text does not define.' } : {}),
      });
    }
  }
  return {
    events,
    otherComponents: Object.fromEntries(other),
    hasMethod,
    fetchProps: [...fetchProps].sort(),
  };
}

export interface CleanedEvent {
  /** The object as it is stored. */
  text: string;
  /** The UID it is stored with. */
  uid: string;
  /** True when the event got a new UID. */
  newUid: boolean;
  /** What was removed, by name: ORGANIZER, ATTENDEE, ATTACH, `VALARM EMAIL` and the like. */
  removed: string[];
  /** Links that were kept and that the user should know of, by name: CONFERENCE. */
  kept: string[];
}

const REMOVED_PROPS = ['organizer', 'attendee', 'attach', ...FETCH_PROPS];
/** Alarms a client shows or plays itself. EMAIL sends mail, PROCEDURE runs a program. */
const KEPT_ALARMS = /^(DISPLAY|AUDIO|NONE)$/i;
const NAMED_ALARMS = new Set(['EMAIL', 'PROCEDURE']);

function strip(comp: ICAL.Component, prefix: string, removed: Set<string>): void {
  for (const name of REMOVED_PROPS) {
    if (!comp.hasProperty(name)) continue;
    removed.add(`${prefix}${name.toUpperCase()}`);
    comp.removeAllProperties(name);
  }
}

function clean(comp: ICAL.Component, removed: Set<string>): void {
  strip(comp, '', removed);
  for (const sub of [...comp.getAllSubcomponents()]) {
    if (sub.name !== 'valarm') {
      // PARTICIPANT and the like (RFC 9073) can name people as well.
      removed.add('nested components');
      comp.removeSubcomponent(sub);
      continue;
    }
    const actions = sub.getAllProperties('action').map((p): unknown => p.jCal[3]);
    const action = actions.length === 1 && typeof actions[0] === 'string' ? actions[0].trim() : '';
    if (!KEPT_ALARMS.test(action)) {
      const name = action.toUpperCase();
      removed.add(`VALARM ${NAMED_ALARMS.has(name) ? name : 'of another kind'}`);
      comp.removeSubcomponent(sub);
      continue;
    }
    strip(sub, 'VALARM ', removed);
    for (const nested of [...sub.getAllSubcomponents()]) {
      removed.add('nested components');
      sub.removeSubcomponent(nested);
    }
  }
}

/**
 * One event of splitImport, ready to be stored: organizer, attendees,
 * attachments, images, mail and program alarms and nested components removed, a
 * new UID when `forceNewUid` is set or the event has none that can be
 * kept. With `audience` (a calendar other people see) it is serialized for
 * them (serializeForAudience) and a UID that is not a technical identifier
 * is replaced, a question does not show the UID. Throws an ICloudError for
 * an event that cannot be imported.
 */
export function cleanImport(
  text: string,
  options: { forceNewUid: boolean; audience: boolean; nowMs: number },
): CleanedEvent {
  const obj = parseObject(unifyLineEnds(text), 'VEVENT');
  const comps = [obj.master, ...obj.overrides];
  if (obj.master.hasProperty('recurrence-id')) {
    throw invalid('It is only a changed occurrence of a series, the series itself is missing.');
  }
  if (obj.overrides.some((c) => !c.hasProperty('recurrence-id'))) {
    throw invalid('The text has several events with this UID.');
  }
  const removed = new Set<string>();
  for (const comp of comps) {
    clean(comp, removed);
    if (!(comp.getFirstPropertyValue('dtstart') instanceof ICAL.Time)) {
      throw invalid('It has no start time that can be read.');
    }
    const rules = comp.getAllProperties('rrule');
    if (rules.length > 1 || rules.some((p) => !rruleWritable(comp, p))) {
      throw invalid('Its recurrence rule is not supported.');
    }
    if (!comp.hasProperty('dtstamp')) {
      comp.addPropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(options.nowMs), true));
    }
  }
  const left = participantsOf(obj);
  if (left.organizers.length + left.attendees.length > 0) {
    throw invalid('It names people in a way that cannot be removed.');
  }
  const stored = firstText(obj.master.jCal as unknown as JCal, 'uid');
  const keep =
    !options.forceNewUid && usableUid(stored) && (!options.audience || technicalUidText(stored));
  const uid = keep ? stored : newUid();
  for (const comp of comps) {
    comp.removeAllProperties('uid');
    comp.addPropertyWithValue('uid', uid);
  }
  const out = options.audience ? serializeForAudience(obj) : serializeObject(obj);
  if (hasUnsafeControls(out)) throw invalid('It holds control characters.');
  return {
    text: out,
    uid,
    newUid: !keep,
    removed: [...removed].sort(),
    // A link the user opens, unlike an image no client loads it by itself.
    kept: comps.some((c) => c.hasProperty('conference')) ? ['CONFERENCE'] : [],
  };
}

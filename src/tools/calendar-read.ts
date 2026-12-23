import { z } from 'zod';
import {
  MAX_SYNC_TOKEN_CHARS,
  SYNC_TOKEN_PATTERN,
  type CalendarInfo,
  type CalendarObject,
} from '../icloud/caldav.js';
import { ICloudError } from '../icloud/errors.js';
import { cutStrings, type EventData } from '../icloud/ical.js';
import { IcalBusyError } from '../icloud/ical-runner.js';
import type { EventView } from '../icloud/ical-tasks.js';
import {
  instantOfLocal,
  isValidTimeZone,
  localFields,
  ZONE_MAX_YEAR,
  ZONE_MIN_YEAR,
} from '../icloud/timezone.js';
import { withToolSafety } from '../safety/untrusted.js';
import { defineTool, type AnyToolDef } from '../server/registry.js';
import {
  eventOut,
  type Found,
  LIST_WORK_FACTOR,
  listEvents,
  occurrences,
  selectCalendars,
  timeArg,
  unreadableCalendarList,
  unreadableList,
  withWarnings,
} from './calendar.js';
import {
  checkRange,
  fetchLimits,
  formatInstant,
  icalRunner,
  idArg,
  instantOf,
  isOwn,
  itemLimit,
  line,
  ownIdentity,
  readableCalendar,
  readOrder,
  timeZoneArg,
} from './dav-common.js';

/*
 * Read tools on top of the calendar helpers (calendar.ts): search, pending
 * invitations, free slots, export and changes since a sync token. Every one
 * reads through the calendar allowlist (selectCalendars, readableCalendar),
 * fetches with the limits of dav-common (fetchLimits, readOrder inside
 * occurrences) and returns what iCloud holds as untrusted data, except
 * icloud_free_slots, which returns times only.
 */

const DAY = 86_400_000;
const MINUTE = 60_000;

function invalid(message: string): ICloudError {
  return new ICloudError(message, { service: 'caldav', code: 'invalid' });
}

const calendarIdsArg = z
  .array(idArg('Calendar id from icloud_calendar_list.'))
  .max(50)
  .optional()
  .describe('Only these calendars. Default: every calendar this session may read.');

const limitArg = z
  .number()
  .int()
  .min(1)
  .max(10_000)
  .optional()
  .describe('Default and maximum: limits.maxItems.');

/** The span of a range: end after start, inside the years time zones are built for, at most `maxDays`. */
function checkSpan(fromMs: number, toMs: number, maxDays: number, what: string): void {
  if (toMs <= fromMs) throw invalid('end must be after start.');
  if (fromMs < Date.UTC(ZONE_MIN_YEAR, 0, 1) || toMs > Date.UTC(ZONE_MAX_YEAR + 1, 0, 1)) {
    throw invalid(`The range must lie between the years ${ZONE_MIN_YEAR} and ${ZONE_MAX_YEAR}.`);
  }
  if (toMs - fromMs > maxDays * DAY) {
    throw invalid(`${what} may span at most ${maxDays} days, split the query.`);
  }
}

/** The result of a list call that stops early, so the agent does not take it for the whole list. */
function cutNote(result: object, cutBySize: boolean) {
  return cutBySize
    ? withToolSafety(result, {
        warnings: [
          'The events of the range do not fit into the result (limits.maxOutputChars), the list ends ' +
            'early. Ask for a shorter range or fewer calendars.',
        ],
      })
    : result;
}

/** Notes about how an object was read go with the first of its events in a list. */
function noted(
  events: Array<ReturnType<typeof eventOut>>,
  items: Found[],
  notes: Map<string, string[]>,
  extra: (item: Found) => object = () => ({}),
) {
  const seen = new Set<string>();
  return events.map((out, i) => {
    const item = items[i]!;
    const merged = { ...out, ...extra(item) };
    const warnings = notes.get(item.object.id);
    if (!warnings || seen.has(item.object.id)) return merged;
    seen.add(item.object.id);
    return withWarnings(merged, warnings);
  });
}

/** What every list result says about objects and calendars that could not be read. */
function unreadableParts(
  exp: Pick<Awaited<ReturnType<typeof occurrences>>, 'unreadable' | 'unreadableCalendars'>,
  limit: number,
) {
  return {
    ...(exp.unreadable.length > 0
      ? {
          unreadable: exp.unreadable.length,
          unreadableEvents: unreadableList(exp.unreadable, limit),
        }
      : {}),
    ...(exp.unreadableCalendars.length > 0
      ? { unreadableCalendars: unreadableCalendarList(exp.unreadableCalendars) }
      : {}),
  };
}

/* ----------------------------------------------------------------- search */

const SEARCH_DEFAULT_DAYS = 365;
const SEARCH_MAX_DAYS = 3 * 366;
/** Most occurrences of one series that are looked at: a daily series over the longest range. */
const SEARCH_OCCURRENCES = SEARCH_MAX_DAYS + 5;

function searchRange(args: { start?: string; end?: string; timeZone?: string }, nowMs: number) {
  const fromMs =
    args.start !== undefined
      ? instantOf(args.start, args.timeZone)
      : nowMs - SEARCH_DEFAULT_DAYS * DAY;
  const toMs =
    args.end !== undefined ? instantOf(args.end, args.timeZone) : nowMs + SEARCH_DEFAULT_DAYS * DAY;
  checkSpan(fromMs, toMs, SEARCH_MAX_DAYS, 'The search range');
  return { fromMs, toMs };
}

/** The texts a search looks in: title, place, notes, organizer and attendees. */
function searchableText(data: Found['base']['data']): string {
  const place = data.structuredLocation;
  const people = [data.organizer, ...data.attendees].flatMap((p) =>
    p ? [p.address, p.name ?? ''] : [],
  );
  return [
    data.summary,
    data.location ?? '',
    place?.title ?? '',
    place?.address ?? '',
    data.description ?? '',
    ...people,
  ]
    .join('\n')
    .toLowerCase();
}

/** The occurrence a list shows for a series: the next one that has not ended, else the last one before. */
function nextOf(list: Found[], nowMs: number): Found {
  return list.find((f) => f.endMs >= nowMs || f.startMs >= nowMs) ?? list[list.length - 1]!;
}

/** Upcoming first, soonest first, then past ones, most recent first. */
function nearNow(a: Found, b: Found, nowMs: number): number {
  const upA = a.endMs >= nowMs || a.startMs >= nowMs;
  const upB = b.endMs >= nowMs || b.startMs >= nowMs;
  if (upA !== upB) return upA ? -1 : 1;
  return upA ? a.startMs - b.startMs : b.startMs - a.startMs;
}

/* ------------------------------------------------------------- free slots */

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const TIME_OF_DAY = /^(?:([01]\d|2[0-3]):([0-5]\d)|(24):(00))$/;

/** Minutes after midnight of `HH:MM`, `24:00` counts as the end of the day. */
function minutesOfDay(value: string, name: string, allowEnd: boolean): number {
  const m = TIME_OF_DAY.exec(value);
  if (!m || (m[3] !== undefined && !allowEnd)) {
    throw invalid(`${name} must look like 09:30 (24:00 only for dayEnd).`);
  }
  return m[3] !== undefined ? 1440 : Number(m[1]) * 60 + Number(m[2]);
}

/**
 * The window of every local day in [fromMs, toMs) between two times of day,
 * as instants. Each day is built from its local date, so a day that is 23 or
 * 25 hours long (clocks changing) gives a window of the right length for the
 * clock times asked for.
 */
function dayWindows(
  fromMs: number,
  toMs: number,
  zone: string,
  startMinute: number,
  endMinute: number,
  weekdays: Set<number> | undefined,
): Array<[number, number]> {
  const first = localFields(fromMs, zone);
  const last = localFields(toMs - 1, zone);
  const lastDay = Date.UTC(last.year, last.month - 1, last.day);
  const at = (day: Date, minute: number) =>
    instantOfLocal(
      {
        year: day.getUTCFullYear(),
        month: day.getUTCMonth() + 1,
        day: day.getUTCDate(),
        hour: Math.floor(minute / 60) % 24,
        minute: minute % 60,
        second: 0,
      },
      zone,
    );
  const out: Array<[number, number]> = [];
  for (let t = Date.UTC(first.year, first.month - 1, first.day); t <= lastDay; t += DAY) {
    const day = new Date(t);
    if (weekdays && !weekdays.has(day.getUTCDay())) continue;
    const start = Math.max(at(day, startMinute), fromMs);
    const end = Math.min(endMinute === 1440 ? at(new Date(t + DAY), 0) : at(day, endMinute), toMs);
    if (end > start) out.push([start, end]);
  }
  return out;
}

/** The parts of [start, end) that no busy interval covers. `busy` is sorted and merged. */
function gapsIn(
  start: number,
  end: number,
  busy: Array<[number, number]>,
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let cursor = start;
  for (const [from, to] of busy) {
    if (to <= cursor) continue;
    if (from >= end) break;
    if (from > cursor) out.push([cursor, from]);
    cursor = Math.max(cursor, to);
    if (cursor >= end) break;
  }
  if (cursor < end) out.push([cursor, end]);
  return out;
}

/* ------------------------------------------------------------- export */

const EXPORT_HEAD = 'BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//icloud-mcp//calendar export//EN\n';
const EXPORT_TAIL = 'END:VCALENDAR\n';
/** Share of limits.maxOutputChars an export may use, the rest is for the result around it. */
const EXPORT_SHARE = 0.7;

interface ExportPart {
  kind: 'VEVENT' | 'VTIMEZONE';
  text: string;
  tzid?: string;
}

/**
 * The VEVENT and VTIMEZONE components of a calendar object, each as the
 * lines it was stored with. Undefined when the object is not one balanced
 * VCALENDAR, then nothing of it is exported. Only BEGIN and END lines are
 * looked at, no property is parsed.
 */
function exportParts(data: string): ExportPart[] | undefined {
  const parts: ExportPart[] = [];
  let depth = 0;
  let name = '';
  let current: string[] = [];
  for (const raw of data.split(/\r\n|\n|\r/)) {
    const begin = /^BEGIN:(.*)$/i.exec(raw);
    const end = /^END:(.*)$/i.exec(raw);
    if (begin) {
      const n = (begin[1] ?? '').trim().toUpperCase();
      if (depth === 0) {
        if (n !== 'VCALENDAR') return undefined;
        depth = 1;
        continue;
      }
      if (depth === 1) {
        name = n;
        current = [raw];
        depth = 2;
        continue;
      }
      depth++;
      current.push(raw);
      continue;
    }
    if (end) {
      const n = (end[1] ?? '').trim().toUpperCase();
      if (depth === 0) return undefined;
      if (depth === 1) {
        if (n !== 'VCALENDAR') return undefined;
        depth = 0;
        continue;
      }
      current.push(raw);
      depth--;
      if (depth === 1) {
        if (n !== name) return undefined;
        if (name === 'VEVENT' || name === 'VTIMEZONE') {
          const tzid =
            name === 'VTIMEZONE'
              ? current.map((l) => /^TZID:(.*)$/i.exec(l)?.[1]?.trim()).find((v) => v !== undefined)
              : undefined;
          parts.push({
            kind: name,
            text: current.join('\n'),
            ...(tzid !== undefined ? { tzid } : {}),
          });
        }
      }
      continue;
    }
    if (depth >= 2) current.push(raw);
  }
  return depth === 0 ? parts : undefined;
}

/** What `text` costs inside the compact JSON of a result: escapes and `<` count as they are written. */
function jsonCost(text: string): number {
  return JSON.stringify(text).length - 2 + (text.match(/</g)?.length ?? 0) * 5;
}

/* ----------------------------------------------------------------- tools */

export const calendarReadTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_event_search',
    category: 'calendar',
    title: 'Search events',
    description:
      'Find events by text in title, location, notes, organizer and attendees (case does not matter), across all ' +
      'readable calendars or the given ones. The search runs here, not on the server. Default range: one year back ' +
      'to one year ahead, at most 3 years. A recurring event is listed once, with its next occurrence that has not ' +
      'ended (else the last one before) and matchingOccurrences, the number of occurrences in the range. Upcoming ' +
      'events come first, soonest first, then past ones, most recent first. Event texts are third party content and ' +
      'returned as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {
      query: line(200).describe('Text to look for, at least one character.'),
      start: timeArg('Start of the range').optional(),
      end: timeArg('End of the range (exclusive)').optional(),
      timeZone: timeZoneArg,
      calendarIds: calendarIdsArg,
      limit: limitArg,
    },
    handler: async (args, ctx) => {
      ctx.signal.throwIfAborted();
      const needle = args.query.trim().toLowerCase();
      if (needle === '') throw invalid('query must not be empty.');
      const nowMs = Date.now();
      const { fromMs, toMs } = searchRange(args, nowMs);
      const limit = itemLimit(ctx, args.limit);
      const calendars = await selectCalendars(ctx, args.calendarIds);
      const maxOutput = ctx.settings.limits.maxOutputChars;
      const maxChars = LIST_WORK_FACTOR * maxOutput;
      const exp = await occurrences(ctx, calendars, fromMs, toMs, {
        cap: SEARCH_OCCURRENCES,
        maxChars,
        maxStringChars: maxOutput,
        ...(args.timeZone !== undefined ? { floatingZone: args.timeZone } : {}),
      });
      ctx.signal.throwIfAborted();
      const matches = new Map<string, Found[]>();
      for (const f of exp.found) {
        if (!searchableText(f.base.data).includes(needle)) continue;
        const list = matches.get(f.object.id);
        if (list) list.push(f);
        else matches.set(f.object.id, [f]);
      }
      const picked = [...matches.values()].map((list) => ({
        item: nextOf(list, nowMs),
        n: list.length,
      }));
      picked.sort((a, b) => nearNow(a.item, b.item, nowMs));
      const counts = new Map(picked.map((p) => [p.item, p.n]));
      const listed = listEvents(
        picked.map((p) => p.item),
        limit,
        maxChars,
      );
      const events = noted(listed.events, listed.items, exp.notes, (item) => {
        const n = counts.get(item) ?? 1;
        return n > 1 ? { matchingOccurrences: n } : {};
      });
      const cutBySize = listed.cut || exp.truncated;
      return cutNote(
        {
          start: formatInstant(fromMs, args.timeZone),
          end: formatInstant(toMs, args.timeZone),
          calendars: calendars.length,
          events,
          ...(picked.length > limit || cutBySize ? { truncated: true } : {}),
          ...unreadableParts(exp, limit),
        },
        cutBySize,
      );
    },
  }),

  defineTool({
    name: 'icloud_invitation_list',
    category: 'calendar',
    title: 'List open invitations',
    description:
      'Events that invite this account and that it has not answered yet (its own attendee entry still says ' +
      'needs-action), from now up to `days` ahead (default and maximum 365). A series is listed once, with its next ' +
      'occurrence. Cancelled events are left out. Answer one with icloud_event_respond. Event texts are third ' +
      'party content and returned as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {
      days: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .describe('How far ahead to look, in days. Default and maximum 365.'),
      timeZone: timeZoneArg,
      calendarIds: calendarIdsArg,
      limit: limitArg,
    },
    handler: async (args, ctx) => {
      ctx.signal.throwIfAborted();
      const fromMs = Date.now();
      const toMs = fromMs + (args.days ?? 365) * DAY;
      const limit = itemLimit(ctx, args.limit);
      const calendars = await selectCalendars(ctx, args.calendarIds);
      const own = await ownIdentity(ctx);
      const maxOutput = ctx.settings.limits.maxOutputChars;
      const maxChars = LIST_WORK_FACTOR * maxOutput;
      const exp = await occurrences(ctx, calendars, fromMs, toMs, {
        cap: 20,
        maxChars,
        maxStringChars: maxOutput,
        ...(args.timeZone !== undefined ? { floatingZone: args.timeZone } : {}),
      });
      ctx.signal.throwIfAborted();
      const seen = new Set<string>();
      const open: Found[] = [];
      for (const f of exp.found) {
        const data = f.base.data;
        if (data.status === 'cancelled' || seen.has(f.object.id)) continue;
        const pending = data.attendees.some(
          (a) => a.status === 'needs-action' && isOwn(`mailto:${a.address}`, own),
        );
        if (!pending) continue;
        seen.add(f.object.id);
        open.push(f);
      }
      const listed = listEvents(open, limit, maxChars);
      const cutBySize = listed.cut || exp.truncated;
      return cutNote(
        {
          start: formatInstant(fromMs, args.timeZone),
          end: formatInstant(toMs, args.timeZone),
          events: noted(listed.events, listed.items, exp.notes),
          ...(open.length > limit || cutBySize ? { truncated: true } : {}),
          ...unreadableParts(exp, limit),
        },
        cutBySize,
      );
    },
  }),

  defineTool({
    name: 'icloud_free_slots',
    category: 'calendar',
    title: 'Find free time slots',
    description:
      'Free windows of at least minMinutes in a range, computed locally from the events of all readable calendars ' +
      'or the given ones, with the same rules as icloud_freebusy (events marked free, cancelled events and ' +
      'declined invitations do not block). Optional: a daily window (dayStart, dayEnd as 09:00 and 17:00, 24:00 ' +
      'allowed for the end), weekdays, and bufferMinutes kept free before and after every event. dayStart, ' +
      'dayEnd and weekdays are read in timeZone, which is then required. Returns only time intervals, no event ' +
      'details. The range may span at most a year.',
    access: 'read',
    input: {
      start: timeArg('Start of the range'),
      end: timeArg('End of the range (exclusive)'),
      timeZone: timeZoneArg,
      calendarIds: calendarIdsArg,
      minMinutes: z
        .number()
        .int()
        .min(5)
        .max(1440)
        .optional()
        .describe('Shortest window to return, in minutes. Default 30.'),
      dayStart: z
        .string()
        .max(5)
        .optional()
        .describe('Earliest time of day, 09:00. Default 00:00.'),
      dayEnd: z
        .string()
        .max(5)
        .optional()
        .describe('Latest time of day, 17:00 or 24:00. Default 24:00. Must be after dayStart.'),
      weekdays: z
        .array(z.enum(WEEKDAYS))
        .min(1)
        .max(7)
        .optional()
        .describe('Only these weekdays (mon, tue, ...) in timeZone. Default every day.'),
      bufferMinutes: z
        .number()
        .int()
        .min(0)
        .max(240)
        .optional()
        .describe('Time kept free before and after every busy event, in minutes. Default 0.'),
      limit: limitArg,
    },
    handler: async (args, ctx) => {
      ctx.signal.throwIfAborted();
      const windowed =
        args.dayStart !== undefined || args.dayEnd !== undefined || args.weekdays !== undefined;
      if (windowed && args.timeZone === undefined) {
        throw invalid(
          'timeZone is required with dayStart, dayEnd or weekdays, the times of day are read in that zone ' +
            '(for example "Europe/Berlin").',
        );
      }
      if (windowed && !isValidTimeZone(args.timeZone!)) {
        throw invalid('timeZone is not an IANA time zone name such as "Europe/Berlin".');
      }
      const startMinute =
        args.dayStart === undefined ? 0 : minutesOfDay(args.dayStart, 'dayStart', false);
      const endMinute =
        args.dayEnd === undefined ? 1440 : minutesOfDay(args.dayEnd, 'dayEnd', true);
      if (endMinute <= startMinute) throw invalid('dayEnd must be after dayStart.');
      const fromMs = instantOf(args.start, args.timeZone);
      const toMs = instantOf(args.end, args.timeZone);
      checkRange(fromMs, toMs);
      const minMs = (args.minMinutes ?? 30) * MINUTE;
      const bufferMs = (args.bufferMinutes ?? 0) * MINUTE;
      const limit = itemLimit(ctx, args.limit);
      const calendars = await selectCalendars(ctx, args.calendarIds);
      const own = await ownIdentity(ctx);
      // Events just outside the range still block its edges when a buffer is asked for.
      const exp = await occurrences(ctx, calendars, fromMs - bufferMs, toMs + bufferMs, {
        cap: ctx.settings.limits.maxItems * 20,
        ...(args.timeZone !== undefined ? { floatingZone: args.timeZone } : {}),
      });
      ctx.signal.throwIfAborted();
      const blocks: Array<[number, number]> = [];
      for (const f of exp.found) {
        // A series that was not expanded has unknown busy times, it counts as unreadable below.
        if (exp.notExpanded.has(f.object.id)) continue;
        const data = f.base.data;
        if (data.availability === 'free' || data.status === 'cancelled') continue;
        const declined = data.attendees.some(
          (a) => a.status === 'declined' && isOwn(`mailto:${a.address}`, own),
        );
        if (declined) continue;
        blocks.push([f.startMs - bufferMs, Math.max(f.endMs, f.startMs) + bufferMs]);
      }
      blocks.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const busy: Array<[number, number]> = [];
      for (const b of blocks) {
        const last = busy[busy.length - 1];
        if (last && b[0] <= last[1]) last[1] = Math.max(last[1], b[1]);
        else busy.push([b[0], b[1]]);
      }
      const windows: Array<[number, number]> = windowed
        ? dayWindows(
            fromMs,
            toMs,
            args.timeZone!,
            startMinute,
            endMinute,
            args.weekdays ? new Set(args.weekdays.map((d) => WEEKDAYS.indexOf(d))) : undefined,
          )
        : [[fromMs, toMs]];
      const slots: Array<{ start: string; end: string; minutes: number }> = [];
      let more = false;
      for (const [ws, we] of windows) {
        for (const [s, e] of gapsIn(ws, we, busy)) {
          if (e - s < minMs) continue;
          if (slots.length >= limit) {
            more = true;
            break;
          }
          slots.push({
            start: formatInstant(s, args.timeZone),
            end: formatInstant(e, args.timeZone),
            minutes: Math.floor((e - s) / MINUTE),
          });
        }
        if (more) break;
      }
      return {
        start: formatInstant(fromMs, args.timeZone),
        end: formatInstant(toMs, args.timeZone),
        calendars: calendars.length,
        slots,
        ...(more ? { truncated: true } : {}),
        // Busy times of what could not be read are not known, so slots may be too generous.
        ...(exp.unreadable.length + exp.notExpanded.size > 0
          ? { unreadable: exp.unreadable.length + exp.notExpanded.size }
          : {}),
        ...(exp.unreadableCalendars.length > 0
          ? { unreadableCalendars: exp.unreadableCalendars.length }
          : {}),
      };
    },
  }),

  defineTool({
    name: 'icloud_calendar_export',
    category: 'calendar',
    title: 'Export a calendar as iCalendar',
    description:
      'The events of one calendar as one iCalendar text (VEVENT and the VTIMEZONE they use, as stored). Optional ' +
      'range: objects with an occurrence in it, up to a day outside, a recurring event comes whole. The text is cut ' +
      'only between events, never inside one, and `omitted` says how many events are missing and why. Use ' +
      'start and end to export a long calendar in parts. Third party content, returned as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {
      calendarId: idArg('Calendar id from icloud_calendar_list.'),
      start: timeArg('Start of the range').optional(),
      end: timeArg('End of the range (exclusive)').optional(),
      timeZone: timeZoneArg,
      limit: z
        .number()
        .int()
        .min(1)
        .max(10_000)
        .optional()
        .describe(
          'Most events (calendar objects) to export. Default and maximum: limits.maxItems.',
        ),
    },
    handler: async (args, ctx) => {
      ctx.signal.throwIfAborted();
      if ((args.start === undefined) !== (args.end === undefined)) {
        throw invalid('Give start and end together, or neither for the whole calendar.');
      }
      let range: { start: Date; end: Date } | undefined;
      let fromMs = 0;
      let toMs = 0;
      if (args.start !== undefined && args.end !== undefined) {
        fromMs = instantOf(args.start, args.timeZone);
        toMs = instantOf(args.end, args.timeZone);
        checkSpan(fromMs, toMs, SEARCH_MAX_DAYS, 'The export range');
        // A day more on both sides: the server reads dates and floating times in a zone of its own.
        range = { start: new Date(fromMs - DAY), end: new Date(toMs + DAY) };
      }
      const limit = itemLimit(ctx, args.limit);
      const calendar = await readableCalendar(ctx, args.calendarId, 'VEVENT');
      const client = await ctx.account.caldav();
      const fetched = await client.fetchObjects(
        calendar.id,
        { component: 'VEVENT', ...(range ?? {}) },
        fetchLimits(ctx),
      );
      ctx.signal.throwIfAborted();
      const objects = [...fetched.objects].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const unreadable: Array<{ calendar: CalendarInfo; object: CalendarObject; reason: string }> =
        fetched.failed.map((f) => ({
          calendar,
          object: { id: f.id, etag: f.etag, data: '' },
          reason: f.reason,
        }));
      const budget = Math.floor(ctx.settings.limits.maxOutputChars * EXPORT_SHARE) - 2000;
      const timezones = new Map<string, string>();
      const body: string[] = [];
      let used = jsonCost(EXPORT_HEAD + EXPORT_TAIL);
      let exported = 0;
      let components = 0;
      let conflicts = 0;
      let cutBySize = 0;
      let stopped = false;
      const overLimit = Math.max(0, objects.length - limit);
      for (const object of objects.slice(0, limit)) {
        if (stopped) {
          cutBySize++;
          continue;
        }
        const parts = exportParts(object.data);
        if (parts === undefined || !parts.some((p) => p.kind === 'VEVENT')) {
          unreadable.push({
            calendar,
            object,
            reason:
              'The calendar object is not a well formed iCalendar with an event, it is not exported.',
          });
          continue;
        }
        const fresh = parts.filter(
          (p) => p.kind === 'VEVENT' || (p.tzid !== undefined && !timezones.has(p.tzid)),
        );
        const cost = fresh.reduce((sum, p) => sum + jsonCost(p.text) + 4, 0);
        if (used + cost > budget) {
          stopped = true;
          cutBySize++;
          continue;
        }
        used += cost;
        for (const p of parts) {
          if (p.kind === 'VTIMEZONE') {
            const known = p.tzid === undefined ? undefined : timezones.get(p.tzid);
            if (p.tzid === undefined) continue;
            if (known === undefined) {
              timezones.set(p.tzid, p.text);
              body.unshift(p.text);
            } else if (known !== p.text) {
              conflicts++;
            }
          } else {
            body.push(p.text);
            components++;
          }
        }
        exported++;
      }
      const omitted = {
        ...(cutBySize > 0 ? { cutBySize } : {}),
        ...(overLimit > 0 ? { overLimit } : {}),
        ...(unreadable.length > 0 ? { unreadable: unreadable.length } : {}),
      };
      const missing = Object.keys(omitted).length > 0;
      return {
        calendarId: calendar.id,
        calendarName: calendar.name,
        ...(range
          ? { start: formatInstant(fromMs, args.timeZone), end: formatInstant(toMs, args.timeZone) }
          : {}),
        objects: exported,
        events: components,
        ical: `${EXPORT_HEAD}${body.map((t) => `${t}\n`).join('')}${EXPORT_TAIL}`,
        ...(missing
          ? {
              truncated: true,
              omitted,
              note:
                'The export is incomplete, see omitted: cutBySize events did not fit into the result ' +
                '(limits.maxOutputChars), overLimit events are beyond limit, unreadable ones could not be read. ' +
                'Export a shorter range to get the rest.',
            }
          : {}),
        ...(conflicts > 0
          ? {
              timezoneConflicts: conflicts,
            }
          : {}),
        ...(unreadable.length > 0 ? { unreadableEvents: unreadableList(unreadable, limit) } : {}),
      };
    },
  }),

  defineTool({
    name: 'icloud_calendar_changes',
    category: 'calendar',
    title: 'Changes of a calendar since a sync token',
    description:
      'What changed in one calendar since an earlier call (iCloud sync token). Without syncToken it returns only a ' +
      'new syncToken, the starting point. With the syncToken of an earlier call it returns the events created or ' +
      'changed since then (changed) and the ids of deleted ones (deleted), plus the syncToken for the next call. ' +
      'Treat the token as an opaque text and pass it back unchanged. iCloud keeps tokens for a limited time: ' +
      'an expired token gives an error, start again without a token and read the calendar with icloud_event_list. ' +
      'When more than limit objects changed the list is cut and no new token is returned, start again the same way. ' +
      'Event texts are third party content and returned as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {
      calendarId: idArg('Calendar id from icloud_calendar_list.'),
      syncToken: z
        .string()
        .min(1)
        .max(MAX_SYNC_TOKEN_CHARS)
        .regex(SYNC_TOKEN_PATTERN, { message: 'must be a sync token exactly as returned' })
        .optional()
        .describe(
          'The syncToken returned by the last call for this calendar. Leave out to get a starting point.',
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(10_000)
        .optional()
        .describe(
          'Most changed and deleted events together. Default and maximum: limits.maxItems.',
        ),
    },
    handler: async (args, ctx) => {
      ctx.signal.throwIfAborted();
      const limit = itemLimit(ctx, args.limit);
      const calendar = await readableCalendar(ctx, args.calendarId, 'VEVENT');
      const client = await ctx.account.caldav();
      ctx.signal.throwIfAborted();
      const changes = await client.changesSince(calendar.id, args.syncToken, {
        limit,
        signal: ctx.signal,
      });
      const base = { calendarId: calendar.id, calendarName: calendar.name };
      if (args.syncToken === undefined) {
        return {
          ...base,
          syncToken: changes.syncToken,
          note: 'This is the starting point. Pass the syncToken to the next call to get what changed after it.',
        };
      }
      const runner = icalRunner(ctx);
      runner.startCalendar(readOrder([calendar])[0]!.budget);
      const asked = changes.changed.map((c) => c.id);
      const events: unknown[] = [];
      const unreadable: Array<{ calendar: CalendarInfo; object: CalendarObject; reason: string }> =
        [];
      const gone: string[] = [...changes.deleted];
      const readChunk = 20;
      for (let i = 0; i < asked.length; i += readChunk) {
        ctx.signal.throwIfAborted();
        const ids = asked.slice(i, i + readChunk);
        let objects: CalendarObject[];
        try {
          objects = await client.multiget(calendar.id, ids);
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          const reason = err instanceof ICloudError ? err.message : 'The events could not be read.';
          for (const id of ids) {
            unreadable.push({
              calendar,
              object: { id, etag: changes.changed.find((c) => c.id === id)?.etag ?? '', data: '' },
              reason,
            });
          }
          continue;
        }
        const byId = new Map(objects.map((o) => [o.id, o]));
        for (const id of ids) {
          const object = byId.get(id);
          // Gone between the report and the read: it counts as deleted.
          if (!object) {
            gone.push(id);
            continue;
          }
          let view: EventView;
          try {
            view = await runner.run('viewEvent', object.data);
          } catch (err) {
            if (err instanceof IcalBusyError) throw err;
            const reason =
              err instanceof ICloudError ? err.message : 'The calendar object could not be read.';
            unreadable.push({ calendar, object, reason });
            continue;
          }
          const data: EventData = cutStrings(view.data, 2000).value;
          events.push(withWarnings(eventOut(calendar, object, data), view.warnings));
        }
      }
      return {
        ...base,
        ...(changes.syncToken !== undefined ? { syncToken: changes.syncToken } : {}),
        changed: events,
        deleted: gone,
        ...(changes.truncated
          ? {
              truncated: true,
              note:
                'More than limit events changed, the lists are incomplete and there is no new syncToken. ' +
                'Call again without syncToken to get a starting point and read the calendar with icloud_event_list.',
            }
          : {}),
        ...(unreadable.length > 0
          ? { unreadable: unreadable.length, unreadableEvents: unreadableList(unreadable, limit) }
          : {}),
      };
    },
  }),
];

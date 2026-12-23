import { z } from 'zod';
import type { CalendarInfo, CalendarObject } from '../icloud/caldav.js';
import { crlfLineEnds, hasUnsafeControls } from '../icloud/content-lines.js';
import { ChangedMeanwhileError, ICloudError, markNotSent, PolicyError } from '../icloud/errors.js';
import {
  buildEvent,
  cutStrings,
  joinEvent,
  OCCURRENCE_CHARS,
  REPEAT_STRING_CHARS,
  UnreadableObjectError,
  type CompactBase,
  type ComponentParticipants,
  type EventBase,
  type EventData,
  type EventPatch,
  type ExpandOptions,
  type OccurrenceTimes,
  type Participants,
  type Person,
} from '../icloud/ical.js';
import { IcalBusyError } from '../icloud/ical-runner.js';
import type { EventChange, EventView, LostOccurrence } from '../icloud/ical-tasks.js';
import { normalizeAddress } from '../policy/glob.js';
import { withToolSafety } from '../safety/untrusted.js';
import { canonicalJson, ConfirmRefusal, MAX_OUTBOUND_BODY_CHARS } from '../server/confirm.js';
import {
  defineTool,
  type AnyToolDef,
  type ToolArgs,
  type ToolContext,
} from '../server/registry.js';
import {
  assertAllShown,
  assertSingleKind,
  assertWritable,
  audienceHeading,
  calendarAudience,
  calendarLabel,
  calendarRef,
  checkRange,
  contentState,
  etagArg,
  fetchLimits,
  formatInstant,
  icalRunner,
  idArg,
  instantOf,
  isOwn,
  isScheduling,
  itemLimit,
  line,
  memo,
  objectCalendar,
  ownIdentity,
  OTHERS_BUDGET,
  organizedByOthers,
  readableCalendar,
  readOrder,
  recheckAudience,
  replyRecipients,
  schedulingRecipients,
  text,
  timeZoneArg,
  visibleCalendars,
} from './dav-common.js';
import {
  changeLines,
  describeRecipients,
  type Field,
  fieldLines,
  jsonText,
  longField,
  NO_FIELD_CHANGES,
  plainField,
  quote,
  quoteText,
  textField,
  valueField,
} from './targets.js';

const DAY = 86_400_000;

/*
 * Calendar tools, docs/architecture.md, "Categories and tools". Every read
 * goes through the calendar allowlist (dav-common.ts), every change needs
 * calendars.write, updates and deletes pin the ETag in prepare and send it
 * with If-Match. Changes to events with attendees make iCloud mail them, so
 * those calls are outbound: the framework checks the recipients against
 * mail.recipients, applies the rate limit and asks the user.
 */

const EVENT = 'event';

/*
 * How many characters of events a list call works on, as a multiple of
 * limits.maxOutputChars. The framework cuts the result to maxOutputChars
 * (src/server/format.ts shortens long strings before it drops list items),
 * so a little more than that is enough to fill it, and the work before,
 * in the worker, in the message to the main thread and in the untrusted
 * content checks, stays bounded however long the texts of a series are.
 */
export const LIST_WORK_FACTOR = 4;

function invalid(message: string): ICloudError {
  return new ICloudError(message, { service: 'caldav', code: 'invalid' });
}

/* ---------------------------------------------------------------- schemas */

const calendarId = idArg('Calendar id from icloud_calendar_list.');
const eventId = idArg('Event id from icloud_event_list or icloud_event_get.');
export const timeArg = (what: string) =>
  z
    .string()
    .min(4)
    .max(40)
    .describe(
      `${what}: a date (2026-03-28, all day) or a date time with offset (2026-03-28T10:00:00+01:00), or without offset together with timeZone.`,
    );
const occurrenceArg = z
  .string()
  .max(40)
  .optional()
  .describe(
    'Only this occurrence of a recurring event: its recurrenceId as icloud_event_list shows it. Leave out for the whole series.',
  );
const colorArg = z
  .string()
  .regex(/^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/, { message: 'must look like #RRGGBB' });
const nameArg = line(200).min(1);

const attendeeArg = z.object({
  email: z.string().min(3).max(254).describe('Plain mail address without display name.'),
  name: line(200).optional(),
  role: z.enum(['required', 'optional']).optional(),
});
const alarmArg = z.object({
  minutesBefore: z.number().int().min(0).max(40_320).optional(),
  at: z.string().max(40).optional().describe('Absolute alarm time, same formats as start.'),
});
const statusArg = z.enum(['confirmed', 'tentative', 'cancelled']);
const availabilityArg = z.enum(['busy', 'free']);
const recurrenceArg = z
  .string()
  .max(300)
  .describe('RRULE value, for example FREQ=WEEKLY;BYDAY=MO;COUNT=10. Needs timeZone with start.');

const eventFields = {
  summary: line(500).min(1),
  start: timeArg('Start'),
  end: timeArg('End (exclusive, for all day events the day after the last day)').optional(),
  timeZone: timeZoneArg,
  location: text(1000).optional(),
  description: text(20_000).optional(),
  url: z.string().max(2048).optional(),
  status: statusArg.optional(),
  availability: availabilityArg.optional(),
  attendees: z
    .array(attendeeArg)
    .max(100)
    .optional()
    .describe('People to invite. iCloud mails each of them an invitation.'),
  alarms: z.array(alarmArg).max(10).optional(),
  recurrence: recurrenceArg.optional(),
};

/* ---------------------------------------------------------------- output */

export function eventOut(calendar: CalendarInfo, object: CalendarObject, data: EventData) {
  return {
    id: object.id,
    calendarId: calendar.id,
    calendarName: calendar.name,
    etag: object.etag,
    ...data,
  };
}

function calendarOut(ctx: ToolContext, c: CalendarInfo) {
  return {
    id: c.id,
    name: c.name,
    ...(c.color ? { color: c.color } : {}),
    ...(c.description ? { description: c.description } : {}),
    components: c.components,
    owner: c.owner,
    shared: c.shared,
    published: c.published,
    writable: c.writable && ctx.policy.canWriteCalendar(ctx.account.alias, calendarRef(c)),
  };
}

/** An item with notes about how its object was read, for the _safety report of the result. */
export function withWarnings<T extends object>(item: T, warnings: readonly string[]): T {
  return warnings.length > 0 ? withToolSafety(item, { warnings }) : item;
}

/** An event that was not read (too large, too slow): ids only, the reason as a warning. */
function unreadableOut(calendar: CalendarInfo, object: CalendarObject, err: UnreadableObjectError) {
  return withToolSafety(
    {
      id: object.id,
      calendarId: calendar.id,
      calendarName: calendar.name,
      etag: object.etag,
      unreadable: true,
    },
    { warnings: [err.message] },
  );
}

/** `event "Dentist" (2026-03-28T10:00:00+01:00) in calendar "Family"`, values from iCloud cut. */
export function eventLabel(calendar: CalendarInfo, data: EventData): string {
  return `event ${quoteText(data.summary, 200)} (${quote(data.start, 60)}) in ${calendarLabel(calendar)}`;
}

/**
 * True for an object with a series. Without one it can still hold several
 * events: single occurrences of a series that is not in it (an invitation to
 * some dates), or an event without a rule next to single occurrences.
 */
const isSeries = (data: EventData) => data.recurring && data.recurrenceId === undefined;

/**
 * What eventLabel leaves out when the call acts on the whole object: that
 * every occurrence of a series is meant, with the rule, or how many single
 * occurrences are stored with the event. Empty for an event on its own.
 */
export function seriesNote(view: EventView): string {
  const { data, overrides } = view;
  if (data.recurrenceId !== undefined) {
    // An object without the series itself, as an invitation to single occurrences.
    return overrides.length > 0
      ? `, together with ${overrides.length} more single occurrences of its series`
      : '';
  }
  if (!data.recurring) {
    return overrides.length > 0
      ? `, together with ${overrides.length} single occurrences stored with it`
      : '';
  }
  const parts = [
    ...(data.recurrence !== undefined ? [`rule ${quote(data.recurrence)}`] : []),
    ...(data.additionalDates !== undefined
      ? [`${data.additionalDates.length} additional dates`]
      : []),
  ];
  return `, the whole series with all occurrences${parts.length > 0 ? ` (${parts.join(', ')})` : ''}`;
}

const LOST_HEADINGS: Record<LostOccurrence['fate'], string> = {
  deleted: 'deleted as well, occurrences that were changed on their own',
  detached:
    'no longer part of the series after the change (calendar apps may stop showing them), occurrences that ' +
    'were changed on their own',
  unknown:
    'possibly no longer part of the series after the change (the rule cannot be checked here), occurrences ' +
    'that were changed on their own',
};

/**
 * What a change without occurrence does to the other events of the object,
 * each lost one with title, time and notes. An object without a series says
 * so in its own words: only its first event changes, but ending the
 * recurrence deletes the others there as well.
 */
function seriesEffects(plan: EventPlan, recurrence: string | null | undefined): string {
  const { data, overrides } = plan.view;
  const series = isSeries(data);
  const lost = plan.lost ?? [];
  const out: string[] = [];
  if (recurrence === null && (series || lost.length > 0)) {
    const stays = `only one event at ${quote(plan.changed!.start)} stays`;
    out.push(
      series
        ? `the series ends: ${stays}, every other occurrence is deleted`
        : `${stays}, every single occurrence stored with it is deleted`,
    );
  }
  for (const fate of ['deleted', 'detached', 'unknown'] as const) {
    const list = lost.filter((l) => l.fate === fate);
    if (list.length === 0) continue;
    const heading =
      fate === 'deleted' && !series ? 'deleted, single occurrences' : LOST_HEADINGS[fate];
    out.push(`${heading} (${list.length}):`);
    for (const { data: o } of list) {
      const instead =
        o.recurrenceId !== undefined && o.recurrenceId !== o.start
          ? ` instead of ${quote(o.recurrenceId, 60)}`
          : '';
      const notes =
        o.description !== undefined && o.description !== data.description
          ? `, notes ${quoteText(o.description, 300)}`
          : '';
      out.push(`  ${quoteText(o.summary)} at ${quote(o.start, 60)}${instead}${notes}`);
    }
  }
  const kept = overrides.length - lost.length;
  if (kept > 0) {
    out.push(
      series
        ? `${kept} occurrences that were changed on their own keep their own values`
        : `${kept} single occurrences stored with it stay as they are`,
    );
  }
  return out.map((l) => `\n${l}`).join('');
}

/* ------------------------------------------------------------ attendees */

/** Attendees with their addresses normalized, so the address that is checked is the one written. */
function normalizedAttendees<T extends { email: string }>(list: T[] | undefined): T[] | undefined {
  return list?.map((a) => ({ ...a, email: normalizeAddress(a.email) ?? a.email }));
}

export async function recipientsBlock(ctx: ToolContext, heading: string, recipients: string[]) {
  if (recipients.length === 0) return '';
  return `\n${heading}\n${await describeRecipients(ctx, recipients)}`;
}

type Own = Awaited<ReturnType<typeof ownIdentity>>;

/** An address with its display name (CN), the account itself named as such. */
function personText(p: Person, own: Own): string {
  const who = isOwn(`mailto:${p.address}`, own) ? 'this account' : quote(p.address);
  return p.name !== undefined ? `${who} named ${quoteText(p.name)}` : who;
}

/**
 * Every field of an event that reaches other people, each in full: title,
 * times, location with the structured location of Apple Calendar, url,
 * the app that wrote it, status, availability, recurrence, alarms,
 * organizer and attendees with their display names, and the description
 * as the text part at the end of the question (src/server/confirm.ts,
 * textPart). A question has one text part, so for every further event in
 * the same question pass `inline`: its description is then quoted in
 * full on its line.
 */
export function eventDetails(data: EventData, own: Own, inline = false): string {
  return fieldLines(detailFields(data, own), inline);
}

/** The fields of an event for a question. */
function detailFields(data: EventData, own: Own): Field[] {
  const fields = [
    textField('title', data.summary),
    valueField('start', data.start),
    valueField('end', data.end),
  ];
  if (data.timeZone !== undefined) fields.push(valueField('time zone', data.timeZone));
  if (data.recurrenceId !== undefined) fields.push(valueField('occurrence', data.recurrenceId));
  if (data.location !== undefined) fields.push(textField('location', data.location));
  if (data.structuredLocation !== undefined) {
    fields.push(plainField('structured location', jsonText(data.structuredLocation)));
  }
  if (data.creatorApp !== undefined) fields.push(valueField('created by app', data.creatorApp));
  if (data.creatorTeam !== undefined) fields.push(valueField('app team', data.creatorTeam));
  if (data.url !== undefined) fields.push(valueField('url', data.url));
  if (data.status !== undefined) fields.push(valueField('status', data.status));
  fields.push(valueField('availability', data.availability));
  if (data.recurrence !== undefined) fields.push(valueField('recurrence', data.recurrence));
  if (data.additionalDates !== undefined) {
    fields.push(plainField('additional dates', datesText(data.additionalDates)));
  }
  if (data.excludedDates !== undefined) {
    fields.push(plainField('excluded dates', datesText(data.excludedDates)));
  }
  if (data.alarms.length > 0) fields.push(plainField('alarms', jsonText(data.alarms)));
  if (data.organizer !== undefined) {
    fields.push(plainField('organizer', personText(data.organizer, own)));
  }
  for (const a of data.attendees) fields.push(plainField('attendee', personText(a, own)));
  if (data.description !== undefined) fields.push(longField('description', data.description));
  return fields;
}

/**
 * The component an update changes, as it was before. An occurrence without
 * data of its own has the ones of the series, at its own time.
 */
function componentBefore(view: EventView, changed: EventData): EventData {
  const same = [view.data, ...view.overrides].find((d) => d.recurrenceId === changed.recurrenceId);
  if (same !== undefined || changed.recurrenceId === undefined) return same ?? view.data;
  const { data } = view;
  const length = Date.parse(data.end) - Date.parse(data.start);
  const start = Date.parse(changed.recurrenceId);
  const sameStart = Date.parse(changed.start) === start;
  const sameEnd = Date.parse(changed.end) === start + length;
  const before: EventData = {
    ...data,
    recurrenceId: changed.recurrenceId,
    // The same instant can be written in another way, that is no change.
    start: sameStart ? changed.start : changed.recurrenceId,
    end: sameEnd
      ? changed.end
      : Number.isNaN(start + length)
        ? data.end
        : new Date(start + length).toISOString().replace('.000Z', 'Z'),
  };
  // Dates of the series, an occurrence has none.
  delete before.additionalDates;
  delete before.excludedDates;
  return before;
}

/**
 * RDATE or EXDATE values for a question, every one of them. Refused when
 * they do not fit (MAX_OUTBOUND_BODY_CHARS), nothing is cut.
 */
function datesText(dates: string[]): string {
  const text = jsonText(dates);
  if (text.length > MAX_OUTBOUND_BODY_CHARS) {
    throw new ConfirmRefusal(
      `The event has ${dates.length} additional or excluded dates, they need ${text.length} characters in ` +
        `the confirmation question, at most ${MAX_OUTBOUND_BODY_CHARS} are shown and nothing is cut. ` +
        'Nothing was changed. Do it in the Calendar app.',
    );
  }
  return text;
}

/**
 * A whole event object for a question: the master with its description as
 * the text part, then every changed occurrence in full, its description
 * quoted on its line. For calls that pass the whole object on to people
 * who did not have it before.
 */
function wholeEventDetails(view: EventView, own: Own): string {
  const overrides = view.overrides.map(
    (o) =>
      `\nchanged occurrence ${quote(o.recurrenceId ?? o.start)}:\n${eventDetails(o, own, true)}`,
  );
  return eventDetails(view.data, own) + overrides.join('');
}

/* ------------------------------------------------------------ the plans */

interface EventPlan {
  calendar: CalendarInfo;
  object: CalendarObject;
  /** The event as read, before the change. */
  view: EventView;
  /** The new iCalendar text, when the call replaces the object. */
  text?: string;
  /** Whom the call reaches: scheduling and audience together, empty when nobody. */
  recipients: string[];
  /** Whom iCloud mails because of the organizer and attendees of the event. */
  scheduling: string[];
  /** Who sees the calendar besides the account (calendarAudience). */
  audience: string[];
  /** The changed component after an update, the master or the occurrence. */
  changed?: EventData;
  /**
   * The whole object after the change when the question shows all of it:
   * after an update that adds people who did not have it before, as it is
   * written (serializeForAudience), and after an answer to an invitation.
   */
  whole?: EventView;
  /** Changed occurrences an update of the series takes away. */
  lost?: LostOccurrence[];
}

export function both(a: string[], b: string[]): string[] {
  return [...new Set([...a, ...b])];
}

/** Reads the event after checking its calendar against the policy. Nothing is parsed here. */
export async function loadEvent(
  ctx: ToolContext,
  id: string,
  write: boolean,
): Promise<{ calendar: CalendarInfo; object: CalendarObject }> {
  const calendar = await objectCalendar(ctx, id, EVENT);
  if (write) assertWritable(ctx, calendar);
  ctx.audit({ eventId: id });
  const { object } = await (await ctx.account.caldav()).getObject(id);
  return { calendar, object };
}

/** The event as read, in the worker of this call. */
export function viewOf(ctx: ToolContext, object: CalendarObject): Promise<EventView> {
  return icalRunner(ctx).run('viewEvent', object.data);
}

/**
 * The pinned ETag must still be the one this call read, or the write would
 * act on another version. Nothing was sent when it differs.
 */
export function pinnedEtag(args: { etag?: string }, plan: { object: CalendarObject }): string {
  if (args.etag !== undefined && args.etag !== plan.object.etag) {
    throw markNotSent(new ChangedMeanwhileError('caldav', 'The event'));
  }
  return plan.object.etag;
}

const createShape = { calendarId, ...eventFields };
type CreateArgs = ToolArgs<typeof createShape>;

/**
 * The new event as it is written, read back in the worker once per call.
 * prepare reads it, so the question and the checks use the same read and
 * the question needs no worker of its own (a full pool cannot change it).
 */
function createView(args: CreateArgs, ctx: ToolContext): Promise<EventView> {
  return memo(ctx, 'create-view', async () =>
    icalRunner(ctx).run('viewEvent', (await buildFrom(args, ctx)).text),
  );
}

/** The attendees iCloud mails an invitation, without the account. */
function createInvitees(args: CreateArgs, ctx: ToolContext): Promise<string[]> {
  return memo(ctx, 'create-invitees', async () => {
    if ((args.attendees ?? []).length === 0) return [];
    // From the object as it is written, as for an update: buildEvent adds the organizer as
    // ORGANIZER and ATTENDEE, an address iCloud does not report as the account's is a recipient.
    return schedulingRecipients(
      [(await createView(args, ctx)).participants],
      await ownIdentity(ctx),
    );
  });
}

/** Who sees the target calendar of a new event besides the account. */
async function createAudience(args: CreateArgs, ctx: ToolContext): Promise<string[]> {
  return calendarAudience(ctx, await readableCalendar(ctx, args.calendarId, 'VEVENT'));
}

/** Everybody a new event reaches: the invitees and the audience of the calendar. */
function createRecipients(args: CreateArgs, ctx: ToolContext): Promise<string[]> {
  return memo(ctx, 'create-recipients', async () =>
    both(await createInvitees(args, ctx), await createAudience(args, ctx)),
  );
}

function buildFrom(args: CreateArgs, ctx: ToolContext) {
  return memo(ctx, 'create-build', async () => {
    const attendees = normalizedAttendees(args.attendees);
    const own = attendees?.length ? (await ownIdentity(ctx)).organizer : { addresses: [] };
    return buildEvent(
      {
        summary: args.summary,
        start: args.start,
        ...(args.end !== undefined ? { end: args.end } : {}),
        ...(args.timeZone !== undefined ? { timeZone: args.timeZone } : {}),
        ...(args.location !== undefined ? { location: args.location } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.url !== undefined ? { url: args.url } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.availability !== undefined ? { availability: args.availability } : {}),
        ...(attendees !== undefined ? { attendees } : {}),
        ...(args.alarms !== undefined ? { alarms: args.alarms } : {}),
        ...(args.recurrence !== undefined ? { recurrence: args.recurrence } : {}),
      },
      own,
      new Date(),
    );
  });
}

const updateShape = {
  id: eventId,
  occurrence: occurrenceArg,
  summary: line(500).min(1).optional(),
  start: timeArg('New start').optional(),
  end: timeArg('New end').optional(),
  timeZone: timeZoneArg,
  location: text(1000).nullable().optional(),
  description: text(20_000).nullable().optional(),
  url: z.string().max(2048).nullable().optional(),
  status: statusArg.optional(),
  availability: availabilityArg.optional(),
  attendees: z
    .array(attendeeArg)
    .max(100)
    .optional()
    .describe('The complete new attendee list. iCloud mails added, kept and removed attendees.'),
  alarms: z.array(alarmArg).max(10).optional().describe('The complete new alarm list.'),
  recurrence: recurrenceArg.nullable().optional(),
  etag: etagArg,
};
type UpdateArgs = ToolArgs<typeof updateShape>;

const PATCH_KEYS = [
  'summary',
  'start',
  'end',
  'timeZone',
  'location',
  'description',
  'url',
  'status',
  'availability',
  'attendees',
  'alarms',
  'recurrence',
] as const;

function patchOf(args: UpdateArgs): EventPatch {
  const patch: Record<string, unknown> = {};
  for (const key of PATCH_KEYS) {
    if (args[key] !== undefined) patch[key] = args[key];
  }
  if (args.attendees !== undefined) patch.attendees = normalizedAttendees(args.attendees);
  return patch as EventPatch;
}

function planUpdate(args: UpdateArgs, ctx: ToolContext): Promise<EventPlan> {
  return memo(ctx, 'update', async () => {
    const patch = patchOf(args);
    if (Object.keys(patch).length === 0)
      throw invalid('Nothing to change: pass at least one field.');
    const loaded = await loadEvent(ctx, args.id, true);
    const own = await ownIdentity(ctx);
    const audience = await calendarAudience(ctx, loaded.calendar);
    const change = await icalRunner(ctx).run('planEventUpdate', loaded.object.data, patch, {
      organizer: own.organizer,
      nowMs: Date.now(),
      ...(args.occurrence !== undefined ? { occurrence: args.occurrence } : {}),
    });
    assertSingleKind(change.before, EVENT);
    const scheduling = schedulingRecipients([change.before.participants, change.after], own);
    // iCloud mails the whole object to people added to it: for them the object is written as
    // serializeForAudience gives it, the question shows all of it, and it is refused when it
    // holds content the question does not show.
    const added = addedPeople(change.before.components, change.afterComponents, own, audience);
    let text = change.text;
    let changed = change.changed;
    let whole: EventView | undefined;
    if (added.length > 0) {
      const clean = await icalRunner(ctx).run('audienceEvent', change.text);
      assertAllShown(clean.view, 'Inviting people who did not have the event before');
      text = clean.text;
      changed = sameComponent(clean.view, change.changed);
      whole = clean.view;
    }
    return {
      ...loaded,
      view: change.before,
      text,
      recipients: both(scheduling, audience),
      scheduling,
      audience,
      changed,
      lost: change.lost,
      ...(whole !== undefined ? { whole } : {}),
    };
  });
}

/**
 * The people a change makes a component reach that it did not reach
 * before, compared per component (RECURRENCE-ID): the whole series
 * reached only who is in its master, a changed occurrence who is in it or
 * in the master. Someone who was only in one changed occurrence and is
 * added to the master gets the whole series for the first time. `also`
 * saw the whole object before (the audience of the calendar).
 */
function addedPeople(
  before: readonly ComponentParticipants[],
  after: readonly ComponentParticipants[],
  own: Own,
  also: readonly string[],
): string[] {
  const master = before.find((c) => c.key === '');
  const out = new Set<string>();
  for (const comp of after) {
    const same = before.find((c) => c.key === comp.key);
    const reached = new Set([
      ...also,
      ...schedulingRecipients(
        [...(master ? [master] : []), ...(same && same !== master ? [same] : [])],
        own,
      ),
    ]);
    for (const r of schedulingRecipients([comp], own)) if (!reached.has(r)) out.add(r);
  }
  return [...out];
}

/**
 * Refuses a delete of an occurrence or an answer that would make a
 * component reach someone it did not reach before (addedPeople). Neither
 * adds people by design, so this only guards against an object whose
 * components the change rearranges.
 */
function assertNobodyAdded(change: EventChange, own: Own): void {
  if (addedPeople(change.before.components, change.afterComponents, own, []).length > 0) {
    throw markNotSent(
      new PolicyError(
        'This change would send parts of the event to people who did not have them before. ' +
          'Nothing was changed. Do it in the Calendar app.',
      ),
    );
  }
}

/** The component of `view` that `changed` describes, the master or the same occurrence. */
function sameComponent(view: EventView, changed: EventData): EventData {
  const found = [view.data, ...view.overrides].find((d) => d.recurrenceId === changed.recurrenceId);
  if (found === undefined) {
    throw markNotSent(
      new ICloudError('The changed event could not be read back.', {
        service: 'caldav',
        code: 'protocol',
      }),
    );
  }
  return found;
}

const deleteShape = { id: eventId, occurrence: occurrenceArg, etag: etagArg };
type DeleteArgs = ToolArgs<typeof deleteShape>;

function planDelete(args: DeleteArgs, ctx: ToolContext): Promise<EventPlan> {
  return memo(ctx, 'delete', async () => {
    const loaded = await loadEvent(ctx, args.id, true);
    const own = await ownIdentity(ctx);
    if (args.occurrence !== undefined) {
      const change = await icalRunner(ctx).run(
        'planOccurrenceDelete',
        loaded.object.data,
        args.occurrence,
        Date.now(),
      );
      assertSingleKind(change.before, EVENT);
      assertNobodyAdded(change, own);
      // The series is written again (PUT), so it reaches the people who see the calendar.
      const audience = await calendarAudience(ctx, loaded.calendar);
      const scheduling = schedulingRecipients([change.before.participants, change.after], own);
      return {
        ...loaded,
        view: change.before,
        text: change.text,
        recipients: both(scheduling, audience),
        scheduling,
        audience,
      };
    }
    const view = await viewOf(ctx, loaded.object);
    assertSingleKind(view, EVENT);
    const scheduling = schedulingRecipients([view.participants], own);
    return { ...loaded, view, recipients: scheduling, scheduling, audience: [] };
  });
}

const respondShape = {
  id: eventId,
  response: z.enum(['accepted', 'declined', 'tentative']),
  occurrence: occurrenceArg,
  etag: etagArg,
};
type RespondArgs = ToolArgs<typeof respondShape>;

function planRespond(args: RespondArgs, ctx: ToolContext): Promise<EventPlan> {
  return memo(ctx, 'respond', async () => {
    const loaded = await loadEvent(ctx, args.id, true);
    const own = await ownIdentity(ctx);
    const change = await icalRunner(ctx).run(
      'planEventRespond',
      loaded.object.data,
      [...own.addresses],
      args.response,
      {
        nowMs: Date.now(),
        ...(args.occurrence !== undefined ? { occurrence: args.occurrence } : {}),
      },
    );
    assertSingleKind(change.before, EVENT);
    assertNobodyAdded(change, own);
    const reply = replyRecipients(change.before.participants, own);
    if (reply.length === 0 || isOrganizedBy(change.before.masterOrganizers, own)) {
      throw invalid(
        'This event is not an invitation from someone else (the account organizes it or there is no organizer), ' +
          'so there is nothing to respond to.',
      );
    }
    // In a calendar of someone else iCloud acts for its owner and may mail the attendees as
    // well, as for an update (schedulingRecipients), elsewhere the answer goes to the organizer.
    const scheduling =
      loaded.calendar.owner === 'other'
        ? schedulingRecipients([change.before.participants, change.after], own)
        : reply;
    // The answer is written into the object (PUT), so it reaches the people who see the calendar.
    const audience = await calendarAudience(ctx, loaded.calendar);
    return {
      ...loaded,
      view: change.before,
      text: change.text,
      recipients: both(scheduling, audience),
      scheduling,
      audience,
      whole: await icalRunner(ctx).run('viewEvent', change.text),
    };
  });
}

function moveView(ctx: ToolContext, object: CalendarObject): Promise<EventView> {
  return memo(ctx, 'move-view', () => viewOf(ctx, object));
}

/**
 * What a move brings into the target calendar and the event as that text
 * reads: into a calendar with an audience the object as
 * serializeForAudience gives it, so the original VTIMEZONEs, PRODID and
 * the like do not pass on unseen, otherwise the object as read.
 */
function moveCopy(
  args: { targetCalendarId: string },
  ctx: ToolContext,
  object: CalendarObject,
): Promise<{ text: string; view: EventView }> {
  return memo(ctx, 'move-copy', async () => {
    if ((await moveAudience(args, ctx)).length === 0) {
      return { text: object.data, view: await moveView(ctx, object) };
    }
    return icalRunner(ctx).run('audienceEvent', object.data);
  });
}

/**
 * The error of a failed move whose event could not be put back either: what
 * moveCopy left out may be missing from it now, which the user has to know.
 */
function notPutBack(err: unknown): unknown {
  if (!(err instanceof ICloudError)) return err;
  return new ICloudError(
    `${err.message} Before the move, parts that the people of the target calendar must not see were taken ` +
      'out of the event, and putting them back failed: check the event with icloud_event_get.',
    {
      service: err.service,
      code: err.code,
      ...(err.status !== undefined ? { status: err.status } : {}),
    },
  );
}

/**
 * The event where a move put it, compared with what was checked and
 * confirmed: iCloud moves whatever is stored at that moment, also a change
 * another client made after the last look at the ETag. The move is done
 * either way, so a difference is a warning in the result, not an error.
 */
async function checkMoved(
  ctx: ToolContext,
  id: string,
  expected: { text: string; view: EventView },
): Promise<{ etag?: string; warning?: string }> {
  let etag: string;
  let same: boolean;
  try {
    const { object } = await (await ctx.account.caldav()).getObject(id);
    etag = object.etag;
    // SEQUENCE is a counter of the server, not content.
    const event = (d: EventData) => ({ ...d, sequence: undefined });
    const content = ({ data, overrides, participants, hidden, otherComponents }: EventView) =>
      canonicalJson({
        data: event(data),
        overrides: overrides.map(event),
        participants,
        hidden,
        otherComponents,
      });
    same =
      object.data === expected.text ||
      content(await viewOf(ctx, object)) === content(expected.view);
  } catch {
    return {
      warning:
        'The event was moved, but it could not be read in the target calendar, so it is not known whether ' +
        'it is still what was checked. Read it with icloud_event_get.',
    };
  }
  if (same) return { etag };
  return {
    etag,
    warning:
      'The event was moved, but in the target calendar it is not what was checked and confirmed: another ' +
      'client probably changed it at the same moment. Tell the user, and read it with icloud_event_get.',
  };
}

/** Who sees the target calendar of a move besides the account. */
async function moveAudience(args: { targetCalendarId: string }, ctx: ToolContext) {
  return calendarAudience(ctx, await readableCalendar(ctx, args.targetCalendarId, 'VEVENT'));
}

/** Who sees a calendar whose name, color or description changes, besides the account. */
async function calendarUpdateAudience(args: { id: string }, ctx: ToolContext) {
  return calendarAudience(ctx, await readableCalendar(ctx, args.id, undefined));
}

function isOrganizedBy(
  organizers: string[],
  own: Awaited<ReturnType<typeof ownIdentity>>,
): boolean {
  return organizers.length === 0 || organizers.every((o) => isOwn(o, own));
}

/* -------------------------------------------------------- list helpers */

export interface Found {
  calendar: CalendarInfo;
  object: CalendarObject;
  startMs: number;
  endMs: number;
  times: OccurrenceTimes;
  /** Shared by every occurrence of one component, so its texts are held once. */
  base: CompactBase;
}

export interface Expanded {
  found: Found[];
  /** Notes per object id, how it was read (time zone as UTC, recurrence not expanded). */
  notes: Map<string, string[]>;
  /** Object ids of series that were not expanded. */
  notExpanded: Set<string>;
  /** Objects that could not be read, with the reason. */
  unreadable: Array<{ calendar: CalendarInfo; object: CalendarObject; reason: string }>;
  /** Calendars whose objects could not be fetched (a query over the response limit), with the reason. */
  unreadableCalendars: Array<{ calendar: CalendarInfo; reason: string }>;
  /** True when an object had more occurrences than fit into ExpandLimits.maxChars. */
  truncated: boolean;
}

export interface ExpandLimits {
  /** Most occurrences per object. */
  cap: number;
  /** Most characters the occurrences of one object may cost, see ExpandOptions.maxChars. */
  maxChars?: number;
  /** Strings of events are cut to this length in the worker. */
  maxStringChars?: number;
  /**
   * Only the earliest `keep` occurrences of the call are needed: the list
   * is cut down to them after each object, so many series cannot pile up.
   */
  keep?: number;
  /** The zone of the call, in which dates and floating times are read (ExpandOptions). */
  floatingZone?: string;
}

export async function selectCalendars(
  ctx: ToolContext,
  ids: string[] | undefined,
): Promise<CalendarInfo[]> {
  if (ids === undefined || ids.length === 0) return visibleCalendars(ctx, 'VEVENT');
  const out: CalendarInfo[] = [];
  for (const id of ids) out.push(await readableCalendar(ctx, id, 'VEVENT'));
  return [...new Map(out.map((c) => [c.id, c])).values()];
}

const byTime = (a: Found, b: Found) => a.startMs - b.startMs || a.endMs - b.endMs;

export async function occurrences(
  ctx: ToolContext,
  calendars: CalendarInfo[],
  fromMs: number,
  toMs: number,
  limits: ExpandLimits,
): Promise<Expanded> {
  const client = await ctx.account.caldav();
  const runner = icalRunner(ctx);
  const out: Expanded = {
    found: [],
    notes: new Map(),
    notExpanded: new Set(),
    unreadable: [],
    unreadableCalendars: [],
    truncated: false,
  };
  const options: ExpandOptions = {
    cap: limits.cap,
    ...(limits.maxChars !== undefined ? { maxChars: limits.maxChars } : {}),
    ...(limits.maxStringChars !== undefined ? { maxStringChars: limits.maxStringChars } : {}),
    ...(limits.floatingZone !== undefined ? { floatingZone: limits.floatingZone } : {}),
  };
  const readOne = async (calendar: CalendarInfo, object: CalendarObject) => {
    try {
      const expanded = await runner.run('expandEventText', object.data, fromMs, toMs, options);
      for (const o of expanded.occurrences) {
        out.found.push({
          calendar,
          object,
          startMs: o.startMs,
          endMs: o.endMs,
          times: o,
          base: expanded.bases[o.base]!,
        });
      }
      if (expanded.warnings.length > 0) out.notes.set(object.id, expanded.warnings);
      if (expanded.notExpanded) out.notExpanded.add(object.id);
      if (expanded.truncated) out.truncated = true;
    } catch (err) {
      // Too many calls at once is about the call, not the object: the call fails.
      if (err instanceof IcalBusyError) throw err;
      // One broken or hostile object must not hide the others, it is reported instead.
      const reason =
        err instanceof ICloudError ? err.message : 'The calendar object could not be read.';
      out.unreadable.push({ calendar, object, reason });
    }
    if (limits.keep !== undefined && out.found.length > 2 * limits.keep + limits.cap) {
      out.found.sort(byTime);
      out.found.length = limits.keep;
    }
  };
  const own = await ownIdentity(ctx);
  // Invitations from other people in the account's own calendars are read with the calendars
  // others can write, after everything else (readOrder, organizedByOthers).
  const later: Array<{ calendar: CalendarInfo; object: CalendarObject }> = [];
  const fetching = fetchLimits(ctx);
  for (const { calendar, budget } of readOrder(calendars)) {
    let objects: CalendarObject[];
    try {
      // A day more on both sides: the server reads dates and floating times in a zone of its
      // own, the occurrences are filtered here in the zone of the call.
      const fetched = await client.fetchObjects(
        calendar.id,
        { component: 'VEVENT', start: new Date(fromMs - DAY), end: new Date(toMs + DAY) },
        fetching,
      );
      objects = fetched.objects;
      for (const f of fetched.failed) {
        out.unreadable.push({
          calendar,
          object: { id: f.id, etag: f.etag, data: '' },
          reason: f.reason,
        });
      }
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      // One calendar that cannot be fetched (an answer over limits.maxResponseBytes, a
      // server error) must not hide the others, it is reported instead.
      const reason =
        err instanceof ICloudError ? err.message : 'The events of the calendar could not be read.';
      out.unreadableCalendars.push({ calendar, reason });
      continue;
    }
    runner.startCalendar(budget);
    for (const object of objects) {
      if (budget !== OTHERS_BUDGET && organizedByOthers(object.data, own)) {
        later.push({ calendar, object });
        continue;
      }
      await readOne(calendar, object);
    }
  }
  runner.startCalendar(OTHERS_BUDGET);
  for (const { calendar, object } of later) await readOne(calendar, object);
  out.found.sort(byTime);
  if (limits.keep !== undefined && out.found.length > limits.keep) out.found.length = limits.keep;
  return out;
}

/** What an occurrence costs in a list beyond its base and times: its ids and the calendar name. */
function idChars(f: Found): number {
  return f.object.id.length + f.object.etag.length + f.calendar.id.length + f.calendar.name.length;
}

/**
 * The events of a list, in time order: at most `limit`, and only as many as
 * fit into `maxChars` (see ExpandOptions.maxChars, the same measure the
 * worker used). The first occurrence of a component carries its texts,
 * later ones carry them cut to REPEAT_STRING_CHARS, so a long description
 * of a daily series is in the result once and not once per day.
 */
export function listEvents(
  found: Found[],
  limit: number,
  maxChars: number,
): { events: Array<ReturnType<typeof eventOut>>; cut: boolean; items: Found[] } {
  const events: Array<ReturnType<typeof eventOut>> = [];
  const items: Found[] = [];
  const shortened = new Map<CompactBase, EventBase>();
  let used = 0;
  for (const f of found) {
    if (events.length >= limit) break;
    const repeat = shortened.has(f.base);
    const cost = (repeat ? f.base.repeatChars : f.base.chars) + OCCURRENCE_CHARS + idChars(f);
    if (events.length > 0 && used + cost > maxChars) return { events, cut: true, items };
    used += cost;
    let base = f.base.data;
    if (repeat) {
      base = shortened.get(f.base)!;
    } else {
      shortened.set(
        f.base,
        cutStrings(
          f.base.data,
          REPEAT_STRING_CHARS,
          ', the first occurrence of this event in the list has the text',
        ).value,
      );
    }
    events.push(eventOut(f.calendar, f.object, joinEvent(base, f.times)));
    items.push(f);
  }
  return { events, cut: false, items };
}

/** Calendars that could not be read for a list result, ids only with the reason as a warning. */
export function unreadableCalendarList(list: Expanded['unreadableCalendars']) {
  return list.map((u) => withToolSafety({ calendarId: u.calendar.id }, { warnings: [u.reason] }));
}

/** Unreadable objects for a list result, ids only with the reason as a warning. */
export function unreadableList(list: Expanded['unreadable'], limit: number) {
  return list
    .slice(0, limit)
    .map((u) =>
      withToolSafety({ id: u.object.id, calendarId: u.calendar.id }, { warnings: [u.reason] }),
    );
}

const rangeShape = {
  start: timeArg('Start of the range'),
  end: timeArg('End of the range (exclusive)'),
  timeZone: timeZoneArg,
  calendarIds: z
    .array(calendarId)
    .max(50)
    .optional()
    .describe('Only these calendars. Default: every calendar this session may read.'),
};

function rangeOf(args: { start: string; end: string; timeZone?: string }) {
  const fromMs = instantOf(args.start, args.timeZone);
  const toMs = instantOf(args.end, args.timeZone);
  checkRange(fromMs, toMs);
  return { fromMs, toMs };
}

/* ------------------------------------------------------- calendar delete */

/** The ctag iCloud reports for a calendar now, undefined when it reports none. */
async function currentCtag(ctx: ToolContext, calendar: CalendarInfo): Promise<string | undefined> {
  const list = await (await ctx.account.caldav()).listCalendars({ refresh: true });
  const current = list.find((c) => c.id === calendar.id);
  if (!current) throw new ChangedMeanwhileError('caldav', 'The calendar');
  return current.ctag;
}

/**
 * Refuses to delete a calendar that holds objects with an organizer or
 * attendees other than the account, because iCloud would mail them
 * cancellations. Every object of the calendar is read, of any component
 * type and whatever the calendar reports to hold, and every component of
 * it is checked in the worker. Returns the ctag read before the objects,
 * so a later check can tell whether the calendar changed in between, the
 * state to pin (contentState) and the number of objects.
 */
async function scanForScheduling(
  ctx: ToolContext,
  calendar: CalendarInfo,
): Promise<{ ctag: string | undefined; state: string; count: number }> {
  const ctag = await currentCtag(ctx, calendar);
  const own = await ownIdentity(ctx);
  const client = await ctx.account.caldav();
  const runner = icalRunner(ctx);
  const objects = await client.queryObjects(calendar.id, {});
  for (const object of objects) {
    let parts: Participants;
    try {
      parts = await runner.run('participantsOfObject', object.data);
    } catch (err) {
      if (err instanceof IcalBusyError) throw err;
      // Unreadable means unknown attendees, which must not be cancelled silently.
      throw new PolicyError(
        'The calendar holds an event or reminder that cannot be read, so it is not known whether iCloud ' +
          'would mail cancellations. Nothing was deleted.',
      );
    }
    if (schedulingRecipients([parts], own).length > 0) {
      throw new PolicyError(
        'The calendar holds events or reminders with an organizer or attendees, iCloud would mail them ' +
          'cancellations. Nothing was deleted. Delete those events with icloud_event_delete first, or the ' +
          'calendar in the Calendar app.',
      );
    }
  }
  return { ctag, state: contentState(ctag, objects), count: objects.length };
}

/* ----------------------------------------------------------------- tools */

export const calendarTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_calendar_list',
    category: 'calendar',
    title: 'List calendars',
    description:
      'List the calendars this session may read, with id, name, color, description, the components they hold ' +
      '(VEVENT for events, VTODO for reminders), whether this session may change them, owner (self for a ' +
      'calendar of the account, other for one someone else shares with it) and shared (true when other ' +
      'people see it, or when that is not known) and published (true when iCloud reports a public link, ' +
      'writes to it are refused). Writing to a calendar with owner other or shared true ' +
      'reaches other people: the user is asked and mail.recipients applies to the owner or the people it ' +
      'is shared with. calendars.read and calendars.write match a calendar of someone else by its id only, ' +
      'never by its name. Calendar names of shared calendars are written by other people and are returned ' +
      'as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {},
    handler: async (_args, ctx) => ({
      calendars: (await visibleCalendars(ctx)).map((c) => calendarOut(ctx, c)),
    }),
  }),

  defineTool({
    name: 'icloud_calendar_create',
    category: 'calendar',
    title: 'Create calendar',
    description:
      'Create a calendar. components chooses what it holds: VEVENT (events, the default), VTODO (a reminder ' +
      'list) or both. The name must be allowed by calendars.write of the account.',
    access: 'write',
    input: {
      name: nameArg,
      color: colorArg.optional(),
      description: text(1000).optional(),
      components: z
        .array(z.enum(['VEVENT', 'VTODO']))
        .min(1)
        .max(2)
        .optional(),
    },
    prepare: async (args, ctx) => {
      const alias = ctx.account.alias;
      if (!ctx.policy.canWriteCalendar(alias, { name: args.name, owner: 'self' })) {
        throw new PolicyError(
          `calendars.write of account "${alias}" does not allow this name, or the account is read-only. Nothing was changed.`,
        );
      }
      return args;
    },
    confirmTarget: (args) => {
      const holds = new Set(args.components ?? ['VEVENT']);
      return [
        `new calendar ${quoteText(args.name)}`,
        `  holds ${[...(holds.has('VEVENT') ? ['events'] : []), ...(holds.has('VTODO') ? ['reminders'] : [])].join(' and ')}`,
        ...(args.color ? [`  color ${quote(args.color)}`] : []),
        ...(args.description ? [`  description ${quoteText(args.description)}`] : []),
      ].join('\n');
    },
    handler: async (args, ctx) => {
      const client = await ctx.account.caldav();
      const created = await client.createCalendar({
        name: args.name,
        ...(args.color ? { color: args.color } : {}),
        ...(args.description ? { description: args.description } : {}),
        components: [...new Set<'VEVENT' | 'VTODO'>(args.components ?? ['VEVENT'])],
      });
      ctx.audit({ calendarId: created.id, calendarName: created.name });
      return { id: created.id, created: true };
    },
  }),

  defineTool({
    name: 'icloud_calendar_update',
    category: 'calendar',
    title: 'Update calendar',
    description:
      'Rename a calendar or change its color or description. color or description null removes them. Needs ' +
      'calendars.write for the calendar, and for its new name when renaming. For a calendar of someone else ' +
      'or a shared one the user is asked, the change reaches the people who see it.',
    access: 'write',
    input: {
      id: calendarId,
      name: nameArg.optional(),
      color: colorArg.nullable().optional(),
      description: text(1000).nullable().optional(),
    },
    prepare: async (args, ctx) => {
      if (args.name === undefined && args.color === undefined && args.description === undefined) {
        throw invalid('Nothing to change: pass name, color or description.');
      }
      const calendar = await readableCalendar(ctx, args.id, undefined);
      assertWritable(ctx, calendar);
      if (
        args.name !== undefined &&
        !ctx.policy.canWriteCalendar(ctx.account.alias, {
          ...calendarRef(calendar),
          name: args.name,
        })
      ) {
        throw new PolicyError(
          `calendars.write of account "${ctx.account.alias}" does not allow the new name. Nothing was changed.`,
        );
      }
      // Refuses here when it is not known who sees the calendar.
      await calendarAudience(ctx, calendar);
      return args;
    },
    outbound: async (args, ctx) => (await calendarUpdateAudience(args, ctx)).length > 0,
    recipients: (args, ctx) => calendarUpdateAudience(args, ctx),
    confirmTarget: async (args, ctx) => {
      const calendar = await readableCalendar(ctx, args.id, undefined);
      const fields = (name: string, color?: string | null, description?: string | null) => [
        textField('name', name),
        ...(color ? [valueField('color', color)] : []),
        ...(description ? [textField('description', description)] : []),
      ];
      const before = fields(calendar.name, calendar.color, calendar.description);
      const after = fields(
        args.name ?? calendar.name,
        args.color === undefined ? calendar.color : args.color,
        args.description === undefined ? calendar.description : args.description,
      );
      return (
        `change ${calendarLabel(calendar)}\n${changeLines(before, after)}` +
        (await recipientsBlock(
          ctx,
          audienceHeading(calendar, 'the change'),
          await calendarAudience(ctx, calendar),
        ))
      );
    },
    handler: async (args, ctx) => {
      const calendar = await readableCalendar(ctx, args.id, undefined);
      assertWritable(ctx, calendar);
      await recheckAudience(ctx, calendar);
      const updated = await (
        await ctx.account.caldav()
      ).updateCalendar(calendar.id, {
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.color !== undefined ? { color: args.color } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
      });
      return { id: updated.id, updated: true };
    },
  }),

  defineTool({
    name: 'icloud_calendar_delete',
    category: 'calendar',
    title: 'Delete calendar',
    description:
      'Delete a calendar with all its events or reminders. This cannot be undone. A calendar that holds events ' +
      'with attendees is refused, because iCloud would mail them cancellations: delete those events first, or ' +
      'delete the calendar in the Calendar app.',
    access: 'destructive',
    input: {
      id: calendarId,
      ctag: z
        .string()
        .max(300)
        .optional()
        .describe(
          'Leave out: the state of the calendar is pinned when the call starts, and a calendar that changes ' +
            'before it is deleted is refused.',
        ),
    },
    prepare: async (args, ctx) => {
      const calendar = await readableCalendar(ctx, args.id, undefined);
      assertWritable(ctx, calendar);
      const { state } = await memo(ctx, 'delete-scan', () => scanForScheduling(ctx, calendar));
      if (args.ctag !== undefined && args.ctag !== state) {
        throw new ChangedMeanwhileError('caldav', 'The calendar');
      }
      // Pinned in the arguments, so the confirmation covers the state that was checked.
      return { ...args, ctag: state };
    },
    confirmTarget: async (args, ctx) => {
      const calendar = await readableCalendar(ctx, args.id, undefined);
      const { count } = await memo(ctx, 'delete-scan', () => scanForScheduling(ctx, calendar));
      return `${calendarLabel(calendar)} with all its events and reminders, ${count} at the moment`;
    },
    handler: async (args, ctx) => {
      const calendar = await readableCalendar(ctx, args.id, undefined);
      assertWritable(ctx, calendar);
      // The same check again right before the DELETE, bound to the ctag prepare saw and to the
      // ctag after the check. Nothing is sent when it fails.
      try {
        const rescan = await scanForScheduling(ctx, calendar);
        if (rescan.state !== args.ctag) {
          throw new ChangedMeanwhileError('caldav', 'The calendar');
        }
        if (rescan.ctag !== undefined && (await currentCtag(ctx, calendar)) !== rescan.ctag) {
          throw new ChangedMeanwhileError('caldav', 'The calendar');
        }
      } catch (err) {
        throw markNotSent(err instanceof Error ? err : new Error(String(err)));
      }
      await (await ctx.account.caldav()).deleteCalendar(calendar.id);
      return { id: calendar.id, deleted: true };
    },
  }),

  defineTool({
    name: 'icloud_event_list',
    category: 'calendar',
    title: 'List events',
    description:
      'Events overlapping a time range, across all readable calendars or the given ones, sorted by start. ' +
      'Recurring events are expanded into their occurrences inside the range, each with recurrenceId. The ' +
      'range may span at most a year. Event texts are third party content and returned as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {
      ...rangeShape,
      limit: z
        .number()
        .int()
        .min(1)
        .max(10_000)
        .optional()
        .describe('Default and maximum: limits.maxItems.'),
    },
    handler: async (args, ctx) => {
      const { fromMs, toMs } = rangeOf(args);
      const limit = itemLimit(ctx, args.limit);
      const calendars = await selectCalendars(ctx, args.calendarIds);
      const maxOutput = ctx.settings.limits.maxOutputChars;
      const maxChars = LIST_WORK_FACTOR * maxOutput;
      const { found, notes, unreadable, unreadableCalendars, truncated } = await occurrences(
        ctx,
        calendars,
        fromMs,
        toMs,
        {
          cap: limit + 1,
          maxChars,
          maxStringChars: maxOutput,
          keep: limit + 1,
          ...(args.timeZone !== undefined ? { floatingZone: args.timeZone } : {}),
        },
      );
      const listed = listEvents(found, limit, maxChars);
      const noted = new Set<string>();
      const events = listed.events.map((out, i) => {
        const id = listed.items[i]!.object.id;
        const warnings = notes.get(id);
        // Notes are about the object, the first of its occurrences carries them.
        if (!warnings || noted.has(id)) return out;
        noted.add(id);
        return withWarnings(out, warnings);
      });
      const cutBySize = listed.cut || truncated;
      const result = {
        start: formatInstant(fromMs, args.timeZone),
        end: formatInstant(toMs, args.timeZone),
        events,
        ...(found.length > limit || cutBySize ? { truncated: true } : {}),
        ...(unreadable.length > 0
          ? { unreadable: unreadable.length, unreadableEvents: unreadableList(unreadable, limit) }
          : {}),
        ...(unreadableCalendars.length > 0
          ? { unreadableCalendars: unreadableCalendarList(unreadableCalendars) }
          : {}),
      };
      return cutBySize
        ? withToolSafety(result, {
            warnings: [
              'The events of the range do not fit into the result (limits.maxOutputChars), the list ends ' +
                'early. Ask for a shorter range or fewer calendars.',
            ],
          })
        : result;
    },
  }),

  defineTool({
    name: 'icloud_event_get',
    category: 'calendar',
    title: 'Get event',
    description:
      'One event with all details: times, location, description, url, organizer, attendees with their ' +
      'answers, alarms, recurrence and the changed occurrences of a series. raw adds the iCalendar text. ' +
      'Returned as untrusted data.',
    access: 'read',
    untrusted: true,
    input: { id: eventId, raw: z.boolean().optional() },
    handler: async (args, ctx) => {
      const { calendar, object } = await loadEvent(ctx, args.id, false);
      let view: EventView;
      try {
        view = await viewOf(ctx, object);
      } catch (err) {
        if (err instanceof UnreadableObjectError) return unreadableOut(calendar, object, err);
        throw err;
      }
      return withWarnings(
        {
          ...eventOut(calendar, object, view.data),
          ...(view.overrides.length > 0 ? { changedOccurrences: view.overrides } : {}),
          ...(args.raw ? { ical: object.data } : {}),
        },
        view.warnings,
      );
    },
  }),

  defineTool({
    name: 'icloud_event_create',
    category: 'calendar',
    title: 'Create event',
    description:
      'Create an event in a calendar. Times are a date for all day events or a date time with offset or with ' +
      'timeZone. With attendees iCloud mails each of them an invitation from this account: only on an ' +
      'explicit request of the user, the user is asked to confirm and mail.recipients applies. The same ' +
      'holds for a calendar of someone else or a shared one (icloud_calendar_list, owner and shared): the ' +
      'event reaches the people who see it.',
    access: 'write',
    input: createShape,
    prepare: async (args, ctx) => {
      const calendar = await readableCalendar(ctx, args.calendarId, 'VEVENT');
      assertWritable(ctx, calendar);
      // Builds and reads it once so invalid input fails before any question, and refuses when
      // the audience is unknown.
      const view = await createView(args, ctx);
      await createRecipients(args, ctx);
      if ((await createAudience(args, ctx)).length > 0) {
        assertAllShown(view, 'Writing it into a calendar that other people see');
      }
      return args;
    },
    needsConfirmation: (args) => (args.attendees?.length ?? 0) > 0,
    outbound: async (args, ctx) => (await createRecipients(args, ctx)).length > 0,
    recipients: (args, ctx) => createRecipients(args, ctx),
    confirmTarget: async (args, ctx) => {
      const calendar = await readableCalendar(ctx, args.calendarId, 'VEVENT');
      const own = await ownIdentity(ctx);
      // The event as it is written and sent, read back from the built object in prepare.
      const built = await createView(args, ctx);
      return (
        `new event in ${calendarLabel(calendar)}\n${eventDetails(built.data, own)}` +
        (await recipientsBlock(
          ctx,
          'iCloud mails an invitation with these details to:',
          await createInvitees(args, ctx),
        )) +
        (await recipientsBlock(
          ctx,
          audienceHeading(calendar, 'the event'),
          await createAudience(args, ctx),
        ))
      );
    },
    handler: async (args, ctx) => {
      const calendar = await readableCalendar(ctx, args.calendarId, 'VEVENT');
      assertWritable(ctx, calendar);
      await createRecipients(args, ctx);
      await recheckAudience(ctx, calendar);
      const { text: data, uid } = await buildFrom(args, ctx);
      const created = await (await ctx.account.caldav()).createObject(calendar.id, data);
      ctx.audit({ eventId: created.id });
      return { id: created.id, etag: created.etag, uid, calendarId: calendar.id };
    },
  }),

  defineTool({
    name: 'icloud_event_update',
    category: 'calendar',
    title: 'Update event',
    description:
      'Change an event, or with occurrence one occurrence of a recurring event, without it the whole series. ' +
      'recurrence null ends a series and deletes every occurrence but the first. Only the given fields change, ' +
      'null clears location, description, url or recurrence. attendees and alarms replace the whole list. When ' +
      'the event has attendees iCloud mails them the change (or the organizer, for an invitation from someone ' +
      'else), and in a calendar of someone else or a shared one the change reaches the people who see it: ' +
      'only on an explicit request of the user, the user is asked to confirm.',
    access: 'write',
    input: updateShape,
    prepare: async (args, ctx) => ({
      ...args,
      etag: args.etag ?? (await planUpdate(args, ctx)).object.etag,
    }),
    needsConfirmation: async (args, ctx) => {
      if (!ctx) return true;
      try {
        return (await planUpdate(args, ctx)).recipients.length > 0;
      } catch {
        return true;
      }
    },
    outbound: async (args, ctx) => (await planUpdate(args, ctx)).recipients.length > 0,
    recipients: async (args, ctx) => (await planUpdate(args, ctx)).recipients,
    confirmTarget: async (args, ctx) => {
      const plan = await planUpdate(args, ctx);
      const own = await ownIdentity(ctx);
      const keys = PATCH_KEYS.filter((key) => args[key] !== undefined);
      const removed = keys.filter((key) => args[key] === null);
      // iCloud sends the whole event, so the question shows all of it as it is after the change:
      // the changed component, and for people added to the event every component of the object.
      const before = detailFields(componentBefore(plan.view, plan.changed!), own);
      const what =
        `change ${eventLabel(plan.calendar, plan.view.data)}` +
        (args.occurrence !== undefined
          ? `, only the occurrence ${quote(args.occurrence)}`
          : // Without a series only the first event changes, the others are named by seriesEffects.
            (isSeries(plan.view.data) ? seriesNote(plan.view) : '') +
            seriesEffects(plan, args.recurrence));
      if (plan.recipients.length === 0) {
        const lines = changeLines(before, detailFields(plan.changed!, own));
        // "no field changes" next to a list of deleted occurrences would read as if nothing happens.
        return lines === NO_FIELD_CHANGES && plan.lost?.length ? what : `${what}\n${lines}`;
      }
      const after =
        plan.whole !== undefined
          ? `\nthe whole event after the change, as the people added to it get it:\n${wholeEventDetails(plan.whole, own)}`
          : `\nthe event after the change:\n${eventDetails(plan.changed!, own)}`;
      return (
        `${what}\n  changed: ${keys.join(', ')}` +
        (removed.length > 0 ? `\n  removed: ${removed.join(', ')}` : '') +
        `\nold values:\n${changeLines(before, detailFields(plan.changed!, own), { oldOnly: true })}` +
        after +
        (await recipientsBlock(ctx, 'iCloud mails the change to:', plan.scheduling)) +
        (await recipientsBlock(ctx, audienceHeading(plan.calendar, 'the change'), plan.audience))
      );
    },
    handler: async (args, ctx) => {
      const plan = await planUpdate(args, ctx);
      const etag = pinnedEtag(args, plan);
      await recheckAudience(ctx, plan.calendar);
      const res = await (await ctx.account.caldav()).updateObject(args.id, plan.text!, etag);
      return { id: args.id, etag: res.etag, updated: true };
    },
  }),

  defineTool({
    name: 'icloud_event_delete',
    category: 'calendar',
    title: 'Delete event',
    description:
      'Delete an event, or with occurrence one occurrence of a recurring event. When the account organizes ' +
      'the event and it has attendees, iCloud mails them a cancellation, and for an invitation from someone ' +
      'else it mails the organizer a decline: then mail.recipients and the outbound confirmation apply.',
    access: 'destructive',
    input: deleteShape,
    prepare: async (args, ctx) => ({
      ...args,
      etag: args.etag ?? (await planDelete(args, ctx)).object.etag,
    }),
    outbound: async (args, ctx) => (await planDelete(args, ctx)).recipients.length > 0,
    recipients: async (args, ctx) => (await planDelete(args, ctx)).recipients,
    confirmTarget: async (args, ctx) => {
      const plan = await planDelete(args, ctx);
      const what =
        args.occurrence !== undefined
          ? `the occurrence ${quote(args.occurrence)} of ${eventLabel(plan.calendar, plan.view.data)}`
          : `${eventLabel(plan.calendar, plan.view.data)}${seriesNote(plan.view)}`;
      // A cancellation carries the event, so the question shows what goes out with it.
      const details =
        plan.recipients.length > 0
          ? `\nthe event as it goes out:\n${eventDetails(plan.view.data, await ownIdentity(ctx))}`
          : '';
      return (
        `delete ${what}${details}` +
        (await recipientsBlock(
          ctx,
          'iCloud mails a cancellation or decline to:',
          plan.scheduling,
        )) +
        (await recipientsBlock(ctx, audienceHeading(plan.calendar, 'the change'), plan.audience))
      );
    },
    handler: async (args, ctx) => {
      const plan = await planDelete(args, ctx);
      const etag = pinnedEtag(args, plan);
      const client = await ctx.account.caldav();
      if (plan.text !== undefined) {
        await recheckAudience(ctx, plan.calendar);
        const res = await client.updateObject(args.id, plan.text, etag);
        return { id: args.id, etag: res.etag, deletedOccurrence: args.occurrence };
      }
      await client.deleteObject(args.id, etag);
      return { id: args.id, deleted: true };
    },
  }),

  defineTool({
    name: 'icloud_event_move',
    category: 'calendar',
    title: 'Move event',
    description:
      'Move an event to another calendar. Needs calendars.write on both calendars. The event gets a new id. ' +
      'Events with an organizer or attendees are refused, because moving them over CalDAV would make iCloud ' +
      'mail cancellations and new invitations: move those in the Calendar app. Moving into a calendar of ' +
      'someone else or a shared one reaches the people who see it, the user is asked and is shown the event ' +
      'with every changed occurrence. Such a move is refused when the event holds content the question ' +
      'cannot show (attachments, alarm texts, X- properties): move it in the Calendar app.',
    access: 'write',
    input: { id: eventId, targetCalendarId: calendarId, etag: etagArg },
    prepare: async (args, ctx) => {
      const loaded = await memo(ctx, 'move', () => loadEvent(ctx, args.id, true));
      // A MOVE copies the stored text on the server, so the check of WebDav.put never sees it.
      if (hasUnsafeControls(crlfLineEnds(loaded.object.data))) {
        throw invalid(
          'The event holds control characters or a single line break character, which could hide content ' +
            'from the checks. It was not moved.',
        );
      }
      const target = await readableCalendar(ctx, args.targetCalendarId, 'VEVENT');
      assertWritable(ctx, target);
      if (target.id === loaded.calendar.id) throw invalid('The event is already in this calendar.');
      const view = await moveView(ctx, loaded.object);
      assertSingleKind(view, EVENT);
      // Refuses here when it is not known who sees the target calendar.
      const audience = await calendarAudience(ctx, target);
      if (isScheduling(view.participants, await ownIdentity(ctx))) {
        throw new PolicyError(
          'This event has an organizer or attendees. Moving it over CalDAV would make iCloud mail cancellations ' +
            'and new invitations, so it was not moved. Move it in the Calendar app.',
        );
      }
      // The whole object is copied, so the question has to show all of it.
      if (audience.length > 0) {
        assertAllShown(
          (await moveCopy(args, ctx, loaded.object)).view,
          'Moving it into a calendar that other people see',
        );
      }
      return { ...args, etag: args.etag ?? loaded.object.etag };
    },
    outbound: async (args, ctx) => (await moveAudience(args, ctx)).length > 0,
    recipients: (args, ctx) => moveAudience(args, ctx),
    confirmTarget: async (args, ctx) => {
      const loaded = await memo(ctx, 'move', () => loadEvent(ctx, args.id, true));
      const target = await readableCalendar(ctx, args.targetCalendarId, 'VEVENT');
      const { view } = await moveCopy(args, ctx, loaded.object);
      const own = await ownIdentity(ctx);
      // The whole object is copied: the master and every changed occurrence, each in full.
      return (
        `move ${eventLabel(loaded.calendar, view.data)}${seriesNote(view)} to ${calendarLabel(target)}\n` +
        wholeEventDetails(view, own) +
        (await recipientsBlock(
          ctx,
          audienceHeading(target, 'the event'),
          await moveAudience(args, ctx),
        ))
      );
    },
    handler: async (args, ctx) => {
      const loaded = await memo(ctx, 'move', () => loadEvent(ctx, args.id, true));
      const etag = pinnedEtag(args, loaded);
      const target = await readableCalendar(ctx, args.targetCalendarId, 'VEVENT');
      assertWritable(ctx, target);
      await recheckAudience(ctx, target);
      const view = await moveView(ctx, loaded.object);
      assertSingleKind(view, EVENT);
      if (isScheduling(view.participants, await ownIdentity(ctx))) {
        throw markNotSent(new PolicyError('This event has attendees, it was not moved.'));
      }
      const copy = await moveCopy(args, ctx, loaded.object);
      if ((await calendarAudience(ctx, target)).length > 0) {
        assertAllShown(copy.view, 'Moving it into a calendar that other people see');
      }
      const client = await ctx.account.caldav();
      // A MOVE takes the event as it is stored. What the people of the target calendar must not
      // get (moveCopy) is taken out where it lies, before they see it.
      const cleaned = copy.text !== loaded.object.data;
      const current = cleaned ? (await client.updateObject(args.id, copy.text, etag)).etag : etag;
      let moved: { id: string };
      try {
        moved = await client.moveObject(args.id, target.id, current);
      } catch (err) {
        // Bound to the ETag of the write above, so it does nothing when the event is gone after all.
        if (cleaned) {
          try {
            // WebDav.put refuses a single LF, which prepare lets pass.
            await client.updateObject(args.id, crlfLineEnds(loaded.object.data), current);
          } catch {
            throw notPutBack(err);
          }
        }
        throw err;
      }
      ctx.audit({ eventId: moved.id });
      return {
        id: moved.id,
        calendarId: target.id,
        movedFrom: args.id,
        ...(await checkMoved(ctx, moved.id, copy)),
      };
    },
  }),

  defineTool({
    name: 'icloud_event_respond',
    category: 'calendar',
    title: 'Respond to invitation',
    description:
      'Accept, decline or tentatively accept an invitation from someone else, for the whole event or one ' +
      'occurrence. iCloud mails the answer to the organizer, so this is outbound: only on an explicit request ' +
      'of the user, the user is asked to confirm and mail.recipients applies to the organizer, and in a ' +
      'shared calendar to the people who see it.',
    access: 'destructive',
    outbound: true,
    input: respondShape,
    prepare: async (args, ctx) => ({
      ...args,
      etag: args.etag ?? (await planRespond(args, ctx)).object.etag,
    }),
    recipients: async (args, ctx) => (await planRespond(args, ctx)).recipients,
    confirmTarget: async (args, ctx) => {
      const plan = await planRespond(args, ctx);
      if (plan.scheduling.length === 0)
        throw new ConfirmRefusal('The event has no organizer to answer.');
      // The question shows the whole event as the answer leaves it, like the one of a delete
      // that cancels. Hidden content is not refused here: invitations from other clients often
      // carry X- properties, the organizer sent the event and has it already, and iCloud builds
      // the REPLY with few fields (RFC 5546, 3.2.3: the attendee with its status, UID,
      // SEQUENCE, RECURRENCE-ID and the like).
      return (
        `answer ${quote(args.response)} to ${eventLabel(plan.calendar, plan.view.data)}` +
        (args.occurrence !== undefined ? `, only the occurrence ${quote(args.occurrence)}` : '') +
        `\nthe event after the answer:\n${wholeEventDetails(plan.whole!, await ownIdentity(ctx))}` +
        (await recipientsBlock(
          ctx,
          plan.calendar.owner === 'other'
            ? 'iCloud mails the answer to the organizer, and acting for the owner of the calendar possibly to the attendees:'
            : 'iCloud mails the answer to the organizer:',
          plan.scheduling,
        )) +
        (await recipientsBlock(ctx, audienceHeading(plan.calendar, 'the answer'), plan.audience))
      );
    },
    handler: async (args, ctx) => {
      const plan = await planRespond(args, ctx);
      const etag = pinnedEtag(args, plan);
      await recheckAudience(ctx, plan.calendar);
      const res = await (await ctx.account.caldav()).updateObject(args.id, plan.text!, etag);
      return { id: args.id, etag: res.etag, response: args.response };
    },
  }),

  defineTool({
    name: 'icloud_freebusy',
    category: 'calendar',
    title: 'Free/busy times',
    description:
      'Busy times in a range, computed locally from the events of all readable calendars or the given ones: ' +
      'overlapping events are merged, events marked free, cancelled events and invitations the account ' +
      'declined are left out. Returns only time intervals, no event details. The range may span at most a year.',
    access: 'read',
    input: rangeShape,
    handler: async (args, ctx) => {
      const { fromMs, toMs } = rangeOf(args);
      const calendars = await selectCalendars(ctx, args.calendarIds);
      const own = await ownIdentity(ctx);
      const cap = ctx.settings.limits.maxItems * 20;
      const { found, notExpanded, unreadable, unreadableCalendars } = await occurrences(
        ctx,
        calendars,
        fromMs,
        toMs,
        {
          cap,
          ...(args.timeZone !== undefined ? { floatingZone: args.timeZone } : {}),
        },
      );
      const busy: Array<[number, number]> = [];
      for (const f of found) {
        // A series that was not expanded has unknown busy times, it counts as unreadable below.
        if (notExpanded.has(f.object.id)) continue;
        const data = f.base.data;
        if (data.availability === 'free' || data.status === 'cancelled') continue;
        const declined = data.attendees.some(
          (a) => a.status === 'declined' && isOwn(`mailto:${a.address}`, own),
        );
        if (declined) continue;
        const start = Math.max(f.startMs, fromMs);
        const end = Math.min(Math.max(f.endMs, f.startMs), toMs);
        const last = busy[busy.length - 1];
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else busy.push([start, end]);
      }
      return {
        start: formatInstant(fromMs, args.timeZone),
        end: formatInstant(toMs, args.timeZone),
        calendars: calendars.length,
        busy: busy.map(([s, e]) => ({
          start: formatInstant(s, args.timeZone),
          end: formatInstant(e, args.timeZone),
        })),
        ...(unreadable.length + notExpanded.size > 0
          ? { unreadable: unreadable.length + notExpanded.size }
          : {}),
        // Busy times of a calendar that could not be read are not known.
        ...(unreadableCalendars.length > 0
          ? { unreadableCalendars: unreadableCalendars.length }
          : {}),
      };
    },
  }),
];

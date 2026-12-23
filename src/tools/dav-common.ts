import { createHash } from 'node:crypto';
import { z } from 'zod';
import { mailAddressOf, sendersOf } from '../config/schema.js';
import { FetchBudget, type CalendarInfo, type FetchLimits } from '../icloud/caldav.js';
import { resolveHref } from '../icloud/dav.js';
import { ICloudError, markNotSent, PolicyError } from '../icloud/errors.js';
import {
  addressOf,
  MAX_OBJECT_CHARS,
  parseWhen,
  type OrganizerInfo,
  type Participants,
} from '../icloud/ical.js';
import { IcalRunner } from '../icloud/ical-runner.js';
import {
  formatInZone,
  instantOfLocal,
  isValidTimeZone,
  ZONE_MAX_YEAR,
  ZONE_MIN_YEAR,
} from '../icloud/timezone.js';
import { normalizeAddress } from '../policy/glob.js';
import type { ToolContext } from '../server/registry.js';
import { quoteText } from './targets.js';

/*
 * Shared by the calendar, reminders and contacts tools: argument schemas,
 * id checks, the calendar allowlist (docs/architecture.md, "Access
 * control" item 4) and the rules that decide whom iCloud mails when an
 * event changes (item 5, "Capability limits").
 */

/* ---------------------------------------------------------------- schemas */

/** Text that may span lines: no control characters except tab and line breaks. */
export const text = (max: number) =>
  z
    .string()
    .max(max)
    // eslint-disable-next-line no-control-regex
    .regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]*$/, {
      message: 'must not contain control characters',
    });

/** A single line: no control characters at all. */
export const line = (max: number) =>
  z
    .string()
    .max(max)
    // eslint-disable-next-line no-control-regex
    .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/, {
      message: 'must not contain control characters or line breaks',
    });

export const idArg = (description: string) => z.string().min(1).max(2048).describe(description);

export const etagArg = z
  .string()
  .max(300)
  .optional()
  .describe(
    'ETag from the last read. When given and the object changed since, the call fails with "changed meanwhile". ' +
      'Without it the current version is pinned when the call starts.',
  );

export const timeZoneArg = z
  .string()
  .max(64)
  .optional()
  .describe('IANA time zone such as "Europe/Berlin", for times without a UTC offset.');

/** Upper bound for list and free/busy ranges, so a query cannot walk decades of recurrences. */
export const MAX_RANGE_DAYS = 366;
const DAY = 86_400_000;

/* -------------------------------------------------------------------- ids */

function invalid(message: string): ICloudError {
  return new ICloudError(message, { service: 'dav', code: 'invalid' });
}

/**
 * Checks an id passed by the agent before anything is requested, docs/
 * architecture.md, "DavHttp and WebDAV": an absolute https URL on the
 * account's allowlist, without `.` or `..` segments (also percent encoded),
 * query, fragment, backslash, credentials or control characters. Whether it
 * lies in an allowed collection is checked by the caller.
 */
export function checkId(ctx: ToolContext, id: string): URL {
  if (!/^https:\/\//i.test(id)) {
    throw invalid('Invalid id: pass the id exactly as a list tool returned it (an https URL).');
  }
  return resolveHref(id, ctx.account.endpoints.caldavUrl, {
    isAllowed: ctx.account.endpoints.isAllowed,
  });
}

/* ------------------------------------------------------------- per call */

const memos = new WeakMap<ToolContext, Map<string, Promise<unknown>>>();

/**
 * Runs `make` once per call and key. The framework passes the same context
 * to prepare, outbound, recipients, confirmTarget and the handler of one
 * call, so they all decide on the same read of iCloud, and the handler
 * writes exactly what the question showed.
 */
export function memo<T>(ctx: ToolContext, key: string, make: () => Promise<T>): Promise<T> {
  let map = memos.get(ctx);
  if (!map) {
    map = new Map();
    memos.set(ctx, map);
  }
  let p = map.get(key) as Promise<T> | undefined;
  if (!p) {
    p = make();
    map.set(key, p);
  }
  return p;
}

const runners = new WeakMap<ToolContext, IcalRunner>();

/**
 * The worker that reads calendar objects for this call (ical-runner.ts).
 * One per call, shared by prepare, the confirmation and the handler, ended
 * when the call is cancelled or after it has been idle for a moment.
 */
export function icalRunner(ctx: ToolContext): IcalRunner {
  let runner = runners.get(ctx);
  if (!runner) {
    const created = new IcalRunner();
    runner = created;
    runners.set(ctx, created);
    ctx.signal.addEventListener('abort', () => created.close(), { once: true });
  }
  return runner;
}

/* ------------------------------------------------------------ calendars */

export type Component = 'VEVENT' | 'VTODO';

/** A calendar for the policy: the name counts only for a calendar of the account (CalendarRef). */
export const calendarRef = (c: CalendarInfo) => ({ id: c.id, name: c.name, owner: c.owner });
const ref = calendarRef;

/**
 * The same refusal for an unknown id and for one outside calendars.read,
 * so an agent cannot probe which hidden calendars exist.
 */
export function notVisible(what: string): PolicyError {
  return new PolicyError(
    `No ${what} with this id is visible to this session: the id is unknown, or its calendar is ` +
      'outside calendars.read. List them again to get current ids.',
    'not-found',
  );
}

function kindName(component: Component): string {
  return component === 'VTODO' ? 'reminders' : 'events';
}

/** Calendars the policy lets this session see, optionally only those holding `component`. */
export async function visibleCalendars(
  ctx: ToolContext,
  component?: Component,
): Promise<CalendarInfo[]> {
  const client = await ctx.account.caldav();
  const alias = ctx.account.alias;
  return (await client.listCalendars()).filter(
    (c) =>
      ctx.policy.canReadCalendar(alias, ref(c)) &&
      (component === undefined || c.components.includes(component)),
  );
}

/** A calendar by id, only when calendars.read allows it. */
export async function readableCalendar(
  ctx: ToolContext,
  id: string,
  component: Component | undefined,
  what = 'calendar',
): Promise<CalendarInfo> {
  checkId(ctx, id);
  const calendar = await (await ctx.account.caldav()).findCalendar(id);
  if (!calendar || !ctx.policy.canReadCalendar(ctx.account.alias, ref(calendar))) {
    throw notVisible(what);
  }
  if (component !== undefined && !calendar.components.includes(component)) {
    throw invalid(`This ${what} holds no ${kindName(component)}.`);
  }
  ctx.audit({ calendarId: calendar.id, calendarName: calendar.name });
  return calendar;
}

/**
 * Refuses a change to a calendar outside calendars.write (which needs
 * calendars.read as well), on a read-only account, or one iCloud reports
 * as read-only. The message names no calendar, names come from iCloud.
 */
export function assertWritable(ctx: ToolContext, calendar: CalendarInfo): void {
  const alias = ctx.account.alias;
  if (!ctx.policy.canWriteCalendar(alias, ref(calendar))) {
    throw new PolicyError(
      `This calendar is not in calendars.write of account "${alias}", or the account is read-only. ` +
        'Nothing was changed.',
    );
  }
  if (!calendar.writable) {
    throw new PolicyError(
      'iCloud reports this calendar as read-only for this account (a shared or subscribed calendar). ' +
        'Nothing was changed.',
      'forbidden',
    );
  }
}

/**
 * The calendar of an object id, only when calendars.read allows it. Nothing
 * of the object is fetched before the check.
 */
export async function objectCalendar(
  ctx: ToolContext,
  id: string,
  what: string,
): Promise<CalendarInfo> {
  checkId(ctx, id);
  let calendar: CalendarInfo;
  try {
    calendar = await (await ctx.account.caldav()).calendarOfObject(id);
  } catch (err) {
    if (err instanceof ICloudError && err.code === 'not-found') throw notVisible(what);
    throw err;
  }
  if (!ctx.policy.canReadCalendar(ctx.account.alias, ref(calendar))) throw notVisible(what);
  ctx.audit({ calendarId: calendar.id, calendarName: calendar.name });
  return calendar;
}

/**
 * The order in which a call reads the objects of several calendars or
 * lists, each with its budget group for the worker (IcalRunner.
 * startCalendar): calendars of the account shared with nobody first, each
 * with a budget of its own, then every calendar other people can write
 * (shared ones of the account, calendars of someone else), which share one
 * budget. Objects that others put into a calendar then use up at most that
 * shared budget, never the time of the account's own calendars.
 */
export function readOrder(
  calendars: CalendarInfo[],
): Array<{ calendar: CalendarInfo; budget: string }> {
  const own = (c: CalendarInfo) => c.owner === 'self' && !c.shared;
  return [...calendars.filter(own), ...calendars.filter((c) => !own(c))].map((c) => ({
    calendar: c,
    budget: own(c) ? `own ${c.id}` : OTHERS_BUDGET,
  }));
}

/**
 * How the objects of the calendars of a list call are fetched, see
 * CalDavClient.fetchObjects. Made once per call before its first calendar
 * and passed to every fetchObjects of the call: they share its budget of
 * requests and time, and a cancelled call sends no further request.
 */
export function fetchLimits(ctx: ToolContext): FetchLimits {
  return {
    maxResponseBytes: ctx.settings.limits.maxResponseBytes,
    maxObjectBytes: MAX_OBJECT_CHARS,
    budget: new FetchBudget({ signal: ctx.signal }),
  };
}

/** The budget group of everything other people can write, see readOrder. */
export const OTHERS_BUDGET = 'others';

/**
 * True when the object as iCloud returned it names an ORGANIZER that is
 * not the account as iCloud reports it, or one that cannot be read: an
 * invitation or task from someone else, which iCloud puts into the
 * account's own calendars as well. Such objects are read with the
 * calendars others can write (readOrder), so they cannot use up the time
 * of the account's own events. Read from the text before parsing, folded
 * lines joined, a doubt counts as someone else.
 */
export function organizedByOthers(data: string, own: OwnIdentity): boolean {
  const unfolded = data.replace(/\r?\n[ \t]/g, '');
  for (const line of unfolded.split(/\r?\n/)) {
    if (!/^ORGANIZER[;:]/i.test(line)) continue;
    let quoted = false;
    let value: string | undefined;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') quoted = !quoted;
      else if (ch === ':' && !quoted) {
        value = line.slice(i + 1).trim();
        break;
      }
    }
    if (value === undefined || !isOwn(value, own)) return true;
  }
  return false;
}

/** `calendar "Name"` for a confirmation question. The name is descriptive and cut. */
export function calendarLabel(calendar: CalendarInfo, noun = 'calendar'): string {
  return `${noun} ${quoteText(calendar.name, 100)}`;
}

/* ------------------------------------------------------- shared calendars */

/**
 * Who besides the account sees what is written to a calendar, as plain
 * addresses for the framework: for a calendar of someone else its owner
 * and everyone else CS:invite names, for a calendar of the account the
 * people it is shared with, the account's own addresses left out. Empty
 * for a calendar of the account shared with nobody. Writing into a
 * calendar with an audience is outbound (docs/architecture.md, item 5):
 * the content reaches these people whether or not iCloud mails them.
 *
 * When who would see the change is not known the call is refused, marked
 * as not sent: a published calendar (anyone with its link reads it), no
 * owner address, no CS:invite or a user in it without an href, someone in
 * it without a mail address, and for a calendar of someone else a
 * CS:invite that does not name the account (an empty or incomplete list).
 */
export function calendarAudience(ctx: ToolContext, calendar: CalendarInfo): Promise<string[]> {
  return memo(ctx, `audience ${calendar.id}`, () => audienceOf(ctx, calendar));
}

function unknownAudience(why: string): PolicyError {
  return markNotSent(
    new PolicyError(
      `This calendar belongs to someone else or is shared with other people, and ${why}, ` +
        'so it is not known who would see the change. Nothing was changed. Make the change in the Calendar app.',
    ),
  );
}

/** calendarAudience without the memo, for a fresh read of the calendar. */
async function audienceOf(ctx: ToolContext, calendar: CalendarInfo): Promise<string[]> {
  if (calendar.published) {
    throw markNotSent(
      new PolicyError(
        'This calendar is published: anyone with its public link can read it, so it is not known who ' +
          'would see the change. Nothing was changed. Make the change in the Calendar app, or stop ' +
          'publishing the calendar first (icloud_calendar_publish, or the Calendar app).',
      ),
    );
  }
  if (calendar.owner === 'self' && !calendar.shared) return [];
  const own = await ownIdentity(ctx);
  let values: string[];
  if (calendar.owner === 'other') {
    if (calendar.ownerAddress === undefined) {
      throw unknownAudience('iCloud does not report the mail address of its owner');
    }
    if (calendar.sharees === undefined) {
      throw unknownAudience('iCloud does not report who else it is shared with');
    }
    // CS:invite of a calendar of someone else names everyone it is shared with, the account
    // among them. Without the account the list is not the whole list (empty, or cut by the
    // server), so it says nothing about who else sees the calendar.
    if (!calendar.sharees.some((v) => isOwn(v, own))) {
      throw unknownAudience('iCloud does not name this account among the people it is shared with');
    }
    values = [calendar.ownerAddress, ...calendar.sharees];
  } else {
    if (calendar.sharees === undefined) {
      throw unknownAudience('iCloud does not report whom it is shared with');
    }
    values = calendar.sharees;
  }
  if (values.some((v) => !isOwn(v, own) && addressOf(v) === undefined)) {
    throw unknownAudience('iCloud names someone it is shared with without a mail address');
  }
  return [...new Set(values.filter((v) => !isOwn(v, own)).map(recipientOf))];
}

/**
 * Determines the audience of a calendar again from a fresh read of iCloud,
 * right before a write, and refuses the write when it differs from the
 * audience this call was checked and confirmed for (calendarAudience): a
 * calendar can be shared with more people, or published, while the user
 * reads the question, and the calendar list is cached for a short time.
 * Nothing is sent when it refuses.
 */
export async function recheckAudience(ctx: ToolContext, calendar: CalendarInfo): Promise<void> {
  const expected = await calendarAudience(ctx, calendar);
  try {
    const client = await ctx.account.caldav();
    const fresh = (await client.listCalendars({ refresh: true })).find((c) => c.id === calendar.id);
    if (fresh === undefined) throw notVisible('calendar');
    const now = await audienceOf(ctx, fresh);
    const same = now.length === expected.length && now.every((a) => expected.includes(a));
    if (!same) {
      throw new PolicyError(
        'Who sees this calendar changed since this call checked it (people were added or removed). ' +
          'Nothing was changed. Call the tool again to be shown who would see the change now.',
      );
    }
  } catch (err) {
    throw markNotSent(err instanceof Error ? err : new Error(String(err)));
  }
}

/**
 * A value that changes with the content of a calendar: the ctag iCloud
 * reports, else a digest over the ids and ETags of `objects`.
 */
export function contentState(
  ctag: string | undefined,
  objects: ReadonlyArray<{ id: string; etag: string }>,
): string {
  if (ctag !== undefined && ctag !== '') return ctag;
  const parts = objects.map((o) => [o.id, o.etag]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1));
  return `objects-${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`;
}

/** The heading of the audience in a confirmation question, empty without one. */
export function audienceHeading(calendar: CalendarInfo, what: string): string {
  return calendar.owner === 'other'
    ? `The calendar belongs to someone else, its owner sees ${what}, and so does everyone it is shared with:`
    : `The calendar is shared, these people see ${what}:`;
}

/**
 * Refuses to pass an event on to people who did not see it before (a
 * calendar with an audience, new attendees) when the object holds content
 * the confirmation question does not show (EventView.hidden: attachments,
 * X- properties, alarm texts and the like): it would reach
 * those people unseen.
 */
export function assertAllShown(
  view: { hidden: readonly string[] },
  /** What the call does, for example "Moving it into a calendar that other people see". */
  action: string,
): void {
  if (view.hidden.length === 0) return;
  const names = view.hidden
    .slice(0, 10)
    .map((n) => n.replace(/[^A-Za-z0-9; -]/g, '?').slice(0, 60))
    .join(', ');
  const more = view.hidden.length > 10 ? ` and ${view.hidden.length - 10} more` : '';
  throw markNotSent(
    new PolicyError(
      `This event holds content that the confirmation question cannot show (${names}${more}). ` +
        `${action} would pass that content on unseen, so ` +
        'nothing was changed. Do it in the Calendar app.',
    ),
  );
}

/**
 * Refuses to change or delete an object that holds other component types
 * as well (a VTODO next to a VEVENT): the PUT or DELETE acts on the whole
 * resource, and the people in the other components are not checked.
 */
export function assertSingleKind(view: { otherComponents: readonly string[] }, what: string): void {
  if (view.otherComponents.length > 0) {
    throw markNotSent(
      new PolicyError(
        `This ${what} is stored in one object together with other calendar components, a change or ` +
          'deletion would act on those as well. Nothing was changed. Use the Calendar or Reminders app.',
      ),
    );
  }
}

/* ------------------------------------------------------------ identity */

export interface OwnIdentity {
  /**
   * Normalized addr-specs of the account: CalDAV user addresses, Apple ID,
   * mail address, senders. For finding the account's own ATTENDEE in an
   * answer and for the ORGANIZER of new events, not for deciding who is
   * reached (isOwn).
   */
  addresses: Set<string>;
  /**
   * The normalized addr-specs iCloud reports in calendar-user-address-set.
   * Only these and `identities` count as the account in isOwn.
   */
  reported: Set<string>;
  /** Every calendar user address iCloud reports, lower case, `urn:uuid:` forms included. */
  identities: Set<string>;
  /** What new events with attendees name as ORGANIZER. */
  organizer: OrganizerInfo;
}

/** The account's own calendar addresses, read once per call. */
export function ownIdentity(ctx: ToolContext): Promise<OwnIdentity> {
  return memo(ctx, 'own-identity', async () => {
    const client = await ctx.account.caldav();
    const userAddresses = (await client.userAddresses())
      .map((a) => normalizeAddress(a))
      .filter((a): a is string => a !== undefined);
    const identities = new Set(await client.userIdentities());
    const account = ctx.settings.accounts[ctx.account.alias];
    const mail = account ? mailAddressOf(account) : undefined;
    const configured = account
      ? [account.appleId, ...(mail ? [mail] : []), ...sendersOf(account)]
      : [];
    const addresses = new Set(userAddresses);
    for (const a of configured) {
      const n = normalizeAddress(a);
      if (n) addresses.add(n);
    }
    const mailNormalized = mail ? normalizeAddress(mail) : undefined;
    // iCloud mails invitations only for an organizer it knows, so prefer an address it reports.
    const preferred =
      (mailNormalized && userAddresses.includes(mailNormalized) ? mailNormalized : undefined) ??
      userAddresses[0] ??
      mailNormalized ??
      normalizeAddress(account?.appleId ?? '');
    const ordered = [
      ...(preferred ? [preferred] : []),
      ...[...addresses].filter((a) => a !== preferred),
    ];
    return {
      addresses,
      reported: new Set(userAddresses),
      identities,
      organizer: { addresses: ordered },
    };
  });
}

/**
 * True when an ORGANIZER or ATTENDEE value names the account itself, as
 * iCloud reports it (calendar-user-address-set). Addresses only in the
 * configuration (appleId, mail address, senders) do not count: iCloud may
 * mail invitations and cancellations to them, so they stay recipients and
 * the user is asked. Without a report from iCloud nothing counts as the
 * account.
 */
export function isOwn(value: string, own: OwnIdentity): boolean {
  if (own.identities.has(value.trim().toLowerCase())) return true;
  const address = addressOf(value);
  if (address === undefined) return false;
  return own.reported.has(normalizeAddress(address) ?? address.toLowerCase());
}

/**
 * A participant as a recipient for the framework: the normalized address of
 * a `mailto:` value. Anything else is passed on as written, the framework
 * then refuses the call because it is not a plain address, so an attendee
 * that iCloud reaches some other way cannot slip past mail.recipients.
 */
export function recipientOf(value: string): string {
  const address = addressOf(value);
  return address === undefined ? value : (normalizeAddress(address) ?? address);
}

/**
 * Whom iCloud may mail when an event is changed or deleted, given the
 * participants before and after (either may be missing for create and
 * delete): every ORGANIZER and every ATTENDEE except the account itself.
 * When the account organizes the event iCloud mails the attendees. When
 * someone else organizes it, iCloud mails the organizer, and in a calendar
 * shared with the account iCloud acts for the owner and mails the
 * attendees as well. Which of these happens is not visible over CalDAV,
 * so all of them count, and none can bypass mail.recipients or the
 * question. Empty when nobody else is involved.
 */
export function schedulingRecipients(parts: Participants[], own: OwnIdentity): string[] {
  const values = parts.flatMap((p) => [...p.organizers, ...p.attendees]);
  return [...new Set(values.filter((v) => !isOwn(v, own)).map(recipientOf))];
}

/**
 * Whom iCloud mails an answer to an invitation: the organizers other than
 * the account. An answer goes to the organizer only (RFC 5546 REPLY).
 */
export function replyRecipients(parts: Participants, own: OwnIdentity): string[] {
  return [...new Set(parts.organizers.filter((o) => !isOwn(o, own)).map(recipientOf))];
}

/**
 * True when the object names an organizer or attendee other than the
 * account, so a change to it can mail someone (schedulingRecipients). The
 * account alone, for example an EMAIL alarm to its own address as macOS
 * Calendar writes it, does not count.
 */
export function isScheduling(parts: Participants, own: OwnIdentity): boolean {
  return schedulingRecipients([parts], own).length > 0;
}

/* ---------------------------------------------------------------- times */

const UTC_ZONES = new Set(['UTC', 'Etc/UTC', 'Z']);

/**
 * Milliseconds of a range bound: a date (midnight in `timeZone`, UTC
 * without one) or a date time with an offset or with `timeZone`.
 */
export function instantOf(input: string, timeZone?: string): number {
  if (timeZone !== undefined && !UTC_ZONES.has(timeZone) && !isValidTimeZone(timeZone)) {
    throw invalid('timeZone is not an IANA time zone name such as "Europe/Berlin".');
  }
  const w = parseWhen(input, timeZone);
  if (w.kind === 'date') {
    if (timeZone !== undefined && !UTC_ZONES.has(timeZone)) {
      return instantOfLocal(
        { year: w.year, month: w.month, day: w.day, hour: 0, minute: 0, second: 0 },
        timeZone,
      );
    }
    return Date.UTC(w.year, w.month - 1, w.day);
  }
  return w.ms;
}

/**
 * A range to read: end after start, at most MAX_RANGE_DAYS, and within the
 * years time zones are built for (ZONE_MIN_YEAR to ZONE_MAX_YEAR in
 * src/icloud/timezone.ts). ical.js expands the rules of a zone up to the
 * year it converts, so a range in 9999 would cost about a second per series.
 */
export function checkRange(fromMs: number, toMs: number): void {
  if (toMs <= fromMs) throw invalid('end must be after start.');
  if (fromMs < Date.UTC(ZONE_MIN_YEAR, 0, 1) || toMs > Date.UTC(ZONE_MAX_YEAR + 1, 0, 1)) {
    throw invalid(`The range must lie between the years ${ZONE_MIN_YEAR} and ${ZONE_MAX_YEAR}.`);
  }
  if (toMs - fromMs > MAX_RANGE_DAYS * DAY) {
    throw invalid(`The range may span at most ${MAX_RANGE_DAYS} days, split the query.`);
  }
}

/** ISO 8601 of an instant: in `timeZone` with its offset, or UTC. */
export function formatInstant(ms: number, timeZone?: string): string {
  if (timeZone !== undefined && !UTC_ZONES.has(timeZone) && isValidTimeZone(timeZone)) {
    return formatInZone(ms, timeZone);
  }
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The limit of a list call: the argument, capped by limits.maxItems. */
export function itemLimit(ctx: ToolContext, limit: number | undefined): number {
  return Math.min(limit ?? ctx.settings.limits.maxItems, ctx.settings.limits.maxItems);
}

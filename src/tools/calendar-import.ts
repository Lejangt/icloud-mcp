import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CalendarInfo } from '../icloud/caldav.js';
import { ChangedMeanwhileError, ICloudError, markNotSent } from '../icloud/errors.js';
import type { EventView, ImportedEvent } from '../icloud/ical-tasks.js';
import { MAX_IMPORT_CHARS, MAX_IMPORT_COMPONENTS } from '../icloud/ical-import.js';
import { UnreadableObjectError } from '../icloud/ical.js';
import { IcalBusyError } from '../icloud/ical-runner.js';
import {
  defineTool,
  type AnyToolDef,
  type ToolArgs,
  type ToolContext,
} from '../server/registry.js';
import { decodeText } from './attachment-content.js';
import { eventDetails, recipientsBlock } from './calendar.js';
import {
  assertWritable,
  audienceHeading,
  calendarAudience,
  calendarLabel,
  fetchLimits,
  icalRunner,
  idArg,
  memo,
  ownIdentity,
  readableCalendar,
  recheckAudience,
  text,
} from './dav-common.js';
import { countStatus, storeAll, type ImportStatus } from './import-common.js';
import { forwardedAttachments, messageAttachmentItem } from './mail/draft-parts.js';
import { quote } from './targets.js';

/*
 * Import of iCalendar text into a calendar. The text is third party
 * content, whoever passes it on: src/icloud/ical-import.ts removes
 * everything that would make iCloud or a client reach someone. The limits
 * of size and number are checked before the parser sees the text, and the
 * parser runs in the worker with its time budget.
 *
 * Into a calendar other people see the import is outbound, like a new
 * event there: the question shows every event in full, and one with
 * content the question cannot show is refused.
 */

const importShape = {
  calendarId: idArg('Calendar id from icloud_calendar_list, the events are created there.'),
  ical: text(MAX_IMPORT_CHARS)
    .min(1)
    .optional()
    .describe('The iCalendar text (.ics), from BEGIN:VCALENDAR to END:VCALENDAR.'),
  fromMessage: messageAttachmentItem
    .optional()
    .describe('Read the .ics attachment of a message in a readable mailbox instead of ical.'),
  onDuplicate: z
    .enum(['skip', 'copy'])
    .optional()
    .describe(
      'What happens to an event whose UID a calendar of the account has already: skip leaves it out (default), copy ' +
        'creates it again with a new UID. The existing event is never changed.',
    ),
  plan: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional()
    .describe('Set by the server to pin the events to the confirmation. Leave it out.'),
};
type ImportArgs = ToolArgs<typeof importShape>;

function invalid(message: string): ICloudError {
  return markNotSent(new ICloudError(message, { service: 'caldav', code: 'invalid' }));
}

/** Events that share one time budget of the worker (IcalRunner.startCalendar). */
const EVENTS_PER_BUDGET = 25;

interface PlannedEvent {
  /** UID in the text. */
  uid?: string;
  /** Set for an event that will be created. */
  event?: ImportedEvent;
  /** The text `event` was made from. */
  source?: string;
  status?: Extract<ImportStatus, 'skipped' | 'rejected' | 'not-tried'>;
  reason?: string;
}

interface ImportPlan {
  startedAt: number;
  calendar: CalendarInfo;
  audience: string[];
  events: PlannedEvent[];
  otherComponents: Record<string, number>;
  hasMethod: boolean;
  fetchProps: string[];
  /** Events of the calendar that could not be read, their UIDs are not known. */
  unread: number;
  /** SHA-256 of the iCalendar text. */
  sourceSha256: string;
}

/** The text of the call or of the attachment, within the limits, before anything parses it. */
async function sourceText(args: ImportArgs, ctx: ToolContext): Promise<string> {
  let source = args.ical;
  if (args.fromMessage) {
    const [file] = await forwardedAttachments(
      ctx,
      [args.fromMessage],
      MAX_IMPORT_CHARS,
      () => markNotSent(tooLarge()),
      { entryName: () => 'fromMessage', countAsDraft: false },
    );
    ctx.audit({ messageIds: [file!.from] });
    source = decodeText(file!.content);
    // eslint-disable-next-line no-control-regex
    if (source === undefined || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(source)) {
      throw invalid('The attachment is not a text file. Nothing was imported.');
    }
  }
  if (source === undefined || source.length > MAX_IMPORT_CHARS) throw markNotSent(tooLarge());
  const found = source.match(/^BEGIN:VEVENT[ \t]*$/gim)?.length ?? 0;
  if (found === 0) throw invalid('The text holds no event (VEVENT). Nothing was imported.');
  if (found > MAX_IMPORT_COMPONENTS) {
    throw invalid(
      `The text holds ${found} events and changed occurrences, at most ${MAX_IMPORT_COMPONENTS} are read. ` +
        'Split it. Nothing was imported.',
    );
  }
  return source;
}

function tooLarge(): ICloudError {
  return new ICloudError(
    `The iCalendar text is larger than ${MAX_IMPORT_CHARS} characters, split it. Nothing was imported.`,
    { service: 'caldav', code: 'too-large' },
  );
}

/** The UIDs in a stored object, read from the text. A UID of an alarm does no harm. */
function uidsIn(data: string): string[] {
  const out: string[] = [];
  for (const line of data.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) {
    const m = /^UID(?:;[^:]*)?:(.*)$/i.exec(line);
    if (m) out.push(m[1]!.replace(/\\(.)/g, '$1').trim());
  }
  return out;
}

function planImport(args: ImportArgs, ctx: ToolContext): Promise<ImportPlan> {
  return memo(ctx, 'calendar-import', async () => {
    const startedAt = performance.now();
    if ((args.ical === undefined) === (args.fromMessage === undefined)) {
      throw invalid('Give exactly one of ical and fromMessage.');
    }
    const calendar = await readableCalendar(ctx, args.calendarId, 'VEVENT');
    assertWritable(ctx, calendar);
    // Refuses here when it is not known who sees the calendar.
    const audience = await calendarAudience(ctx, calendar);
    const source = await sourceText(args, ctx);
    const runner = icalRunner(ctx);
    const split = await runner.run('splitImport', source);

    const known = new Set<string>();
    let unread = 0;
    if (split.events.some((e) => e.uid !== undefined)) {
      const fetched = await (
        await ctx.account.caldav()
      ).fetchObjects(calendar.id, { component: 'VEVENT' }, fetchLimits(ctx));
      unread = fetched.failed.length;
      for (const object of fetched.objects) for (const uid of uidsIn(object.data)) known.add(uid);
    }

    const events: PlannedEvent[] = [];
    const seen = new Set<string>();
    for (const [i, group] of split.events.entries()) {
      ctx.signal.throwIfAborted();
      // The time of one group is meant for a calendar, an import has the time of the whole call.
      if (i % EVENTS_PER_BUDGET === 0) runner.startCalendar(`import ${i}`);
      const named = group.uid !== undefined ? { uid: group.uid } : {};
      if (group.problem !== undefined) {
        events.push({ ...named, status: 'rejected', reason: group.problem });
        continue;
      }
      if (group.uid !== undefined && seen.has(group.uid)) {
        const reason = 'The text has an event with this UID before it.';
        events.push({ ...named, status: 'skipped', reason });
        continue;
      }
      if (group.uid !== undefined) seen.add(group.uid);
      const exists = group.uid !== undefined && known.has(group.uid);
      if (exists && args.onDuplicate !== 'copy') {
        const reason = 'The calendar has an event with this UID.';
        events.push({ ...named, status: 'skipped', reason });
        continue;
      }
      try {
        const event = await runner.run('importEvent', group.text, {
          forceNewUid: exists,
          audience: audience.length > 0,
          nowMs: Date.now(),
        });
        const names = hiddenNames(event.view);
        if (audience.length > 0 && names !== undefined) {
          events.push({
            ...named,
            status: 'rejected',
            reason: `Other people see the calendar, and the event holds content the confirmation question cannot show (${names}).`,
          });
          continue;
        }
        events.push({ ...named, event, source: group.text });
      } catch (err) {
        // Too many calls at once and a cancelled call are not about the event.
        if (err instanceof IcalBusyError || ctx.signal.aborted) throw err;
        if (err instanceof UnreadableObjectError && err.reason === 'budget') {
          // The time of the call is used up, the event itself may be fine.
          events.push({
            ...named,
            status: 'not-tried',
            reason: 'The time for one call was used up.',
          });
          continue;
        }
        const reason = err instanceof ICloudError ? err.message : 'The event could not be read.';
        events.push({ ...named, status: 'rejected', reason });
      }
    }
    return {
      startedAt,
      calendar,
      audience,
      events,
      otherComponents: split.otherComponents,
      hasMethod: split.hasMethod,
      fetchProps: split.fetchProps,
      unread,
      sourceSha256: createHash('sha256').update(source).digest('hex'),
    };
  });
}

/**
 * What the call will create, as a digest: the text, which events of it, and
 * which of them as a copy. It is computed again in the call that carries
 * the answer, so an event the question did not show (one whose UID was in
 * the calendar when the user was asked) cannot be created with it.
 */
function planDigest(plan: ImportPlan): string {
  const parts = plan.events.map((e) => [e.uid ?? '', e.status ?? 'create', e.event?.newUid]);
  return createHash('sha256')
    .update(JSON.stringify([plan.sourceSha256, parts]))
    .digest('hex');
}

/**
 * Stores one event. iCloud takes a UID only once per account and answers
 * 412 when any calendar has it, also one this session may not read, so it
 * cannot be known before. With `copy` the event is stored with a new UID
 * then, otherwise it is left out like one the calendar has itself.
 */
async function store(
  ctx: ToolContext,
  plan: ImportPlan,
  item: PlannedEvent,
  copy: boolean,
): Promise<{ id: string } | { skipped: string }> {
  const client = await ctx.account.caldav();
  const create = (data: string) =>
    client.createObject(plan.calendar.id, data, { signal: ctx.signal });
  try {
    return await create(item.event!.text);
  } catch (err) {
    if (!(err instanceof ChangedMeanwhileError)) throw err;
  }
  if (!copy) return { skipped: 'Another calendar of the account has an event with this UID.' };
  const runner = icalRunner(ctx);
  runner.startCalendar(`copy ${item.event!.uid}`);
  item.event = await runner.run('importEvent', item.source!, {
    forceNewUid: true,
    audience: plan.audience.length > 0,
    nowMs: Date.now(),
  });
  return create(item.event.text);
}

/** Names of the content of an event that a question cannot show, undefined without any. */
function hiddenNames(view: EventView): string | undefined {
  if (view.hidden.length === 0) return undefined;
  const names = view.hidden
    .slice(0, 10)
    .map((n) => n.replace(/[^A-Za-z0-9; -]/g, '?').slice(0, 60));
  const more = view.hidden.length - names.length;
  return names.join(', ') + (more > 0 ? ` and ${more} more` : '');
}

function shownView(view: EventView, own: Awaited<ReturnType<typeof ownIdentity>>): string {
  const overrides = view.overrides.map(
    (o) =>
      `\nchanged occurrence ${quote(o.recurrenceId ?? o.start)}:\n${eventDetails(o, own, true)}`,
  );
  const names = hiddenNames(view);
  return (
    eventDetails(view.data, own, true) +
    overrides.join('') +
    (names !== undefined ? `\n  also holds content that is not shown here: ${names}` : '')
  );
}

export const calendarImportTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_calendar_import',
    category: 'calendar',
    title: 'Import events from iCalendar',
    description:
      'Create the events of an iCalendar text (.ics) in a calendar, at most 200 events and 1 MB, given as ical or ' +
      'taken from an attachment of a message (fromMessage). Organizer, attendees, attachments, images, mail and ' +
      'program alarms and METHOD are removed, nobody is invited: to answer an invitation use icloud_event_respond. ' +
      'An event whose UID is in a calendar of the account already is skipped, or created as a copy (onDuplicate). ' +
      'results says for every event whether it was created, skipped or rejected and why, what was removed, and in ' +
      'kept that it has a conference link. When the call ends early, call it again with the same text: what was ' +
      'created is skipped then. In a calendar of someone ' +
      'else or a shared one the events reach the people who see it, the user is asked and is shown every event. ' +
      'Results hold texts of the events, returned as untrusted data.',
    access: 'write',
    untrusted: true,
    input: importShape,
    prepare: async (args, ctx) => ({ ...args, plan: planDigest(await planImport(args, ctx)) }),
    outbound: async (args, ctx) => (await planImport(args, ctx)).audience.length > 0,
    recipients: async (args, ctx) => (await planImport(args, ctx)).audience,
    confirmTarget: async (args, ctx) => {
      const plan = await planImport(args, ctx);
      const own = await ownIdentity(ctx);
      const shown = plan.events.flatMap((e) => (e.event ? [e.event.view] : []));
      const left = plan.events.length - shown.length;
      return (
        `import ${shown.length} events into ${calendarLabel(plan.calendar)}` +
        (left > 0 ? `, ${left} of the text are left out (known already or not importable)` : '') +
        shown.map((v, i) => `\nevent ${i + 1}:\n${shownView(v, own)}`).join('') +
        (await recipientsBlock(ctx, audienceHeading(plan.calendar, 'the events'), plan.audience))
      );
    },
    handler: async (args, ctx) => {
      const plan = await planImport(args, ctx);
      const { calendar } = plan;
      assertWritable(ctx, calendar);
      const wanted = plan.events.filter((e) => e.event !== undefined);
      if (wanted.length > 0) await recheckAudience(ctx, calendar);
      const stored = await storeAll(
        ctx,
        wanted,
        (e) => store(ctx, plan, e, args.onDuplicate === 'copy'),
        { startedAt: plan.startedAt, check: () => recheckAudience(ctx, calendar) },
      );
      let next = 0;
      const results = plan.events.map((e) => {
        const done = e.event ? stored.items[next++]! : undefined;
        const status: ImportStatus = done?.status ?? e.status ?? 'rejected';
        const reason = done?.reason ?? e.reason;
        return {
          status,
          ...(done?.id !== undefined ? { id: done.id } : {}),
          ...(e.event
            ? { title: e.event.summary.slice(0, 60), start: e.event.start }
            : e.uid !== undefined
              ? { uid: e.uid.slice(0, 100) }
              : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(e.event?.newUid && e.uid !== undefined ? { newUid: true } : {}),
          ...(e.event && e.event.removed.length > 0 ? { removed: e.event.removed } : {}),
          ...(e.event && e.event.kept.length > 0 ? { kept: e.event.kept } : {}),
        };
      });
      const notes = [
        ...(plan.hasMethod
          ? [
              'The text is an invitation or a cancellation (METHOD). The events were created as plain events.',
            ]
          : []),
        ...(plan.fetchProps.length > 0
          ? [
              `Removed from the calendar, a client would load what they name: ${plan.fetchProps.join(', ')}.`,
            ]
          : []),
        ...(plan.unread > 0
          ? [
              `${plan.unread} events of the calendar could not be read, one of them may have the same UID.`,
            ]
          : []),
      ];
      return {
        calendarId: calendar.id,
        ...countStatus(results),
        ...(stored.stopped !== undefined ? { stopped: stored.stopped } : {}),
        ...(Object.keys(plan.otherComponents).length > 0
          ? { notImported: plan.otherComponents }
          : {}),
        ...(notes.length > 0 ? { notes } : {}),
        results,
      };
    },
  }),
];

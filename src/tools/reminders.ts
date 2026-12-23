import { z } from 'zod';
import type { CalendarInfo, CalendarObject } from '../icloud/caldav.js';
import { ChangedMeanwhileError, ICloudError, markNotSent, PolicyError } from '../icloud/errors.js';
import { buildTodo, UnreadableObjectError, type TodoData, type TodoPatch } from '../icloud/ical.js';
import type { TodoView } from '../icloud/ical-tasks.js';
import { IcalBusyError } from '../icloud/ical-runner.js';
import { withToolSafety } from '../safety/untrusted.js';
import {
  defineTool,
  type AnyToolDef,
  type ToolArgs,
  type ToolContext,
} from '../server/registry.js';
import {
  assertSingleKind,
  assertWritable,
  audienceHeading,
  calendarAudience,
  calendarLabel,
  calendarRef,
  etagArg,
  fetchLimits,
  icalRunner,
  idArg,
  instantOf,
  isScheduling,
  ownIdentity,
  itemLimit,
  line,
  memo,
  objectCalendar,
  OTHERS_BUDGET,
  organizedByOthers,
  readableCalendar,
  readOrder,
  recheckAudience,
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
  plainField,
  quoteText,
  textField,
  valueField,
} from './targets.js';

/*
 * Reminders over CalDAV (VTODO), docs/architecture.md, "Categories and
 * tools". Reminder lists are calendars and follow calendars.read and
 * calendars.write. Lists of the new Reminders app (iOS 13 and later, after
 * the upgrade in the Reminders app) are not CalDAV collections, iCloud does
 * not expose them, so these tools only see lists that were never upgraded.
 */

const NEW_REMINDERS_NOTE =
  'Lists of the upgraded Reminders app (iOS 13 and later) are not reachable over CalDAV and never appear here.';

const LIST = 'reminder list';
const REMINDER = 'reminder';

function invalid(message: string): ICloudError {
  return new ICloudError(message, { service: 'caldav', code: 'invalid' });
}

const listId = idArg('Reminder list id from icloud_reminder_lists.');
const reminderId = idArg('Reminder id from icloud_reminder_list.');
const timeArg = (what: string) =>
  z
    .string()
    .min(4)
    .max(40)
    .describe(
      `${what}: a date (2026-03-28) or a date time with offset (2026-03-28T10:00:00+01:00), or without offset together with timeZone.`,
    );
const alarmArg = z.object({
  minutesBefore: z.number().int().min(0).max(40_320).optional().describe('Minutes before due.'),
  at: z.string().max(40).optional().describe('Absolute alarm time.'),
});
const priorityArg = z
  .number()
  .int()
  .min(0)
  .max(9)
  .describe('1 high, 5 medium, 9 low, 0 none (iCalendar PRIORITY).');

function listOut(c: CalendarInfo, ctx: ToolContext) {
  return {
    id: c.id,
    name: c.name,
    ...(c.color ? { color: c.color } : {}),
    owner: c.owner,
    shared: c.shared,
    published: c.published,
    writable: c.writable && ctx.policy.canWriteCalendar(ctx.account.alias, calendarRef(c)),
  };
}

/**
 * Every field of a reminder that reaches the people who see its list, each
 * in full, the notes as the text part at the end of the question
 * (src/server/confirm.ts, textPart).
 */
function todoDetails(data: TodoData): string {
  return fieldLines(todoFields(data));
}

function todoFields(data: TodoData): Field[] {
  const fields = [textField('title', data.summary)];
  if (data.start !== undefined) fields.push(valueField('start', data.start));
  if (data.due !== undefined) fields.push(valueField('due', data.due));
  if (data.timeZone !== undefined) fields.push(valueField('time zone', data.timeZone));
  fields.push(plainField('completed', data.completed ? 'yes' : 'no'));
  if (data.priority !== undefined) fields.push(plainField('priority', String(data.priority)));
  if (data.url !== undefined) fields.push(valueField('url', data.url));
  if (data.recurrence !== undefined) fields.push(valueField('recurrence', data.recurrence));
  if (data.alarms.length > 0) fields.push(plainField('alarms', jsonText(data.alarms)));
  if (data.notes !== undefined) fields.push(longField('notes', data.notes));
  return fields;
}

/** The question of a reminder call that reaches other people: what, the reminder, and who sees it. */
async function audienceTarget(
  ctx: ToolContext,
  head: string,
  list: CalendarInfo,
  data: TodoData,
  audience: string[],
): Promise<string> {
  const people =
    audience.length > 0
      ? `\n${audienceHeading(list, 'the reminder')}\n${await describeRecipients(ctx, audience)}`
      : '';
  return `${head}\n${todoDetails(data)}${people}`;
}

function reminderOut(list: CalendarInfo, object: CalendarObject, data: TodoData) {
  return { id: object.id, listId: list.id, listName: list.name, etag: object.etag, ...data };
}

function withWarnings<T extends object>(item: T, warnings: readonly string[]): T {
  return warnings.length > 0 ? withToolSafety(item, { warnings }) : item;
}

interface Loaded {
  list: CalendarInfo;
  object: CalendarObject;
}

/** Reads the reminder after checking its list against the policy. Nothing is parsed here. */
async function loadReminder(ctx: ToolContext, id: string, write: boolean): Promise<Loaded> {
  const list = await objectCalendar(ctx, id, REMINDER);
  if (write) assertWritable(ctx, list);
  ctx.audit({ reminderId: id });
  const { object } = await (await ctx.account.caldav()).getObject(id);
  return { list, object };
}

/**
 * Refuses a change to a reminder with an ORGANIZER or ATTENDEE other than
 * the account (an assigned task, an EMAIL alarm to someone else). iCloud
 * may mail the people in it about a change or deletion. The
 * reminder tools are outbound only for lists shared with others and then
 * name the list's audience, never the people of a single reminder, so
 * those could not be checked against mail.recipients.
 */
async function assertNotScheduled(ctx: ToolContext, view: TodoView): Promise<void> {
  if (isScheduling(view.participants, await ownIdentity(ctx))) {
    throw new PolicyError(
      'This reminder has an organizer or attendees (an assigned task), iCloud could mail them about the ' +
        'change. Nothing was changed. Change it in the Reminders or Calendar app.',
    );
  }
}

function pinnedEtag(args: { etag?: string }, loaded: Loaded): string {
  if (args.etag !== undefined && args.etag !== loaded.object.etag) {
    throw markNotSent(new ChangedMeanwhileError('caldav', 'The reminder'));
  }
  return loaded.object.etag;
}

const createShape = {
  listId,
  summary: line(500).min(1),
  notes: text(20_000).optional(),
  start: timeArg('Start').optional(),
  due: timeArg('Due').optional(),
  timeZone: timeZoneArg,
  priority: priorityArg.optional(),
  url: z.string().max(2048).optional(),
  alarms: z.array(alarmArg).max(10).optional(),
};
type CreateArgs = ToolArgs<typeof createShape>;

function buildFrom(args: CreateArgs) {
  return buildTodo(
    {
      summary: args.summary,
      ...(args.notes !== undefined ? { notes: args.notes } : {}),
      ...(args.start !== undefined ? { start: args.start } : {}),
      ...(args.due !== undefined ? { due: args.due } : {}),
      ...(args.timeZone !== undefined ? { timeZone: args.timeZone } : {}),
      ...(args.priority !== undefined ? { priority: args.priority } : {}),
      ...(args.url !== undefined ? { url: args.url } : {}),
      ...(args.alarms !== undefined ? { alarms: args.alarms } : {}),
    },
    new Date(),
  );
}

const updateShape = {
  id: reminderId,
  summary: line(500).min(1).optional(),
  notes: text(20_000).nullable().optional(),
  start: timeArg('Start').nullable().optional(),
  due: timeArg('Due').nullable().optional(),
  timeZone: timeZoneArg,
  priority: priorityArg.nullable().optional(),
  url: z.string().max(2048).nullable().optional(),
  completed: z.boolean().optional().describe('true completes the reminder, false opens it again.'),
  alarms: z.array(alarmArg).max(10).optional().describe('The complete new alarm list.'),
  etag: etagArg,
};
type UpdateArgs = ToolArgs<typeof updateShape>;

const PATCH_KEYS = [
  'summary',
  'notes',
  'start',
  'due',
  'timeZone',
  'priority',
  'url',
  'completed',
  'alarms',
] as const;

function planUpdate(args: UpdateArgs, ctx: ToolContext) {
  return memo(ctx, 'reminder-update', async () => {
    const patch: Record<string, unknown> = {};
    for (const key of PATCH_KEYS) if (args[key] !== undefined) patch[key] = args[key];
    if (Object.keys(patch).length === 0)
      throw invalid('Nothing to change: pass at least one field.');
    const loaded = await loadReminder(ctx, args.id, true);
    const change = await icalRunner(ctx).run(
      'planTodoUpdate',
      loaded.object.data,
      patch as TodoPatch,
      Date.now(),
    );
    assertSingleKind(change.before, REMINDER);
    await assertNotScheduled(ctx, change.before);
    const audience = await calendarAudience(ctx, loaded.list);
    return {
      ...loaded,
      text: change.text,
      before: change.before.data,
      after: change.after,
      audience,
    };
  });
}

/** The new reminder as it is written, read back in the worker once per call (see prepare). */
function createView(args: CreateArgs, ctx: ToolContext): Promise<TodoView> {
  return memo(ctx, 'reminder-create-view', () =>
    icalRunner(ctx).run('viewTodo', buildFrom(args).text),
  );
}

/** Who sees the list of a new reminder besides the account. */
async function createAudience(args: { listId: string }, ctx: ToolContext): Promise<string[]> {
  return calendarAudience(ctx, await readableCalendar(ctx, args.listId, 'VTODO', LIST));
}

function planDelete(args: { id: string }, ctx: ToolContext) {
  return memo(ctx, 'reminder-delete', async () => {
    const loaded = await loadReminder(ctx, args.id, true);
    const view = await icalRunner(ctx).run('viewTodo', loaded.object.data);
    assertSingleKind(view, REMINDER);
    await assertNotScheduled(ctx, view);
    return { ...loaded, view };
  });
}

type Status = 'open' | 'completed' | 'all';

export const reminderTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_reminder_lists',
    category: 'reminders',
    title: 'List reminder lists',
    description:
      'Reminder lists (CalDAV calendars that hold VTODO) this session may read, with id, name, whether ' +
      'this session may change them, owner (self or other), shared and published, as in ' +
      'icloud_calendar_list. ' +
      NEW_REMINDERS_NOTE +
      ' Names of shared lists are returned as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {},
    handler: async (_args, ctx) => {
      const lists = (await visibleCalendars(ctx, 'VTODO')).map((c) => listOut(c, ctx));
      return { lists, note: NEW_REMINDERS_NOTE };
    },
  }),

  defineTool({
    name: 'icloud_reminder_list',
    category: 'reminders',
    title: 'List reminders',
    description:
      'Reminders of one list or of every readable list, open ones by default. Filter by status and by due ' +
      'date, sorted by due date (reminders without one last). ' +
      NEW_REMINDERS_NOTE +
      ' Returned as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {
      listId: listId.optional(),
      status: z.enum(['open', 'completed', 'all']).optional().describe('Default open.'),
      dueBefore: timeArg('Only reminders due before').optional(),
      dueAfter: timeArg('Only reminders due at or after').optional(),
      timeZone: timeZoneArg,
      limit: z
        .number()
        .int()
        .min(1)
        .max(10_000)
        .optional()
        .describe('Default and maximum: limits.maxItems.'),
    },
    handler: async (args, ctx) => {
      const status: Status = args.status ?? 'open';
      const before =
        args.dueBefore !== undefined ? instantOf(args.dueBefore, args.timeZone) : undefined;
      const after =
        args.dueAfter !== undefined ? instantOf(args.dueAfter, args.timeZone) : undefined;
      const limit = itemLimit(ctx, args.limit);
      const lists =
        args.listId !== undefined
          ? [await readableCalendar(ctx, args.listId, 'VTODO', LIST)]
          : await visibleCalendars(ctx, 'VTODO');
      const client = await ctx.account.caldav();
      const runner = icalRunner(ctx);
      const found: Array<{ due: number | undefined; out: ReturnType<typeof reminderOut> }> = [];
      const unreadable: Array<{ id: string; listId: string; reason: string }> = [];
      const unreadableLists: Array<{ listId: string; reason: string }> = [];
      const own = await ownIdentity(ctx);
      const later: Array<{ list: CalendarInfo; object: CalendarObject }> = [];
      const readOne = async (list: CalendarInfo, object: CalendarObject) => {
        let view: TodoView;
        try {
          view = await runner.run('viewTodo', object.data);
        } catch (err) {
          if (err instanceof IcalBusyError) throw err;
          const reason =
            err instanceof ICloudError ? err.message : 'The calendar object could not be read.';
          unreadable.push({ id: object.id, listId: list.id, reason });
          return;
        }
        const data = view.data;
        if (status === 'open' && data.completed) return;
        if (status === 'completed' && !data.completed) return;
        // A due date or a floating due time is local time, read in the zone of the call.
        let due = view.dueMs;
        if (data.due !== undefined && args.timeZone !== undefined) {
          try {
            due = instantOf(data.due, args.timeZone);
          } catch {
            // A due time that does not parse again keeps the value of the worker.
          }
        }
        if (before !== undefined && (due === undefined || due >= before)) return;
        if (after !== undefined && (due === undefined || due < after)) return;
        found.push({ due, out: withWarnings(reminderOut(list, object, data), view.warnings) });
      };
      const fetching = fetchLimits(ctx);
      for (const { calendar: list, budget } of readOrder(lists)) {
        let objects: CalendarObject[];
        try {
          const fetched = await client.fetchObjects(list.id, { component: 'VTODO' }, fetching);
          objects = fetched.objects;
          for (const f of fetched.failed) {
            unreadable.push({ id: f.id, listId: list.id, reason: f.reason });
          }
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          // One list that cannot be fetched (an answer over limits.maxResponseBytes, a server
          // error) must not hide the others, it is reported instead.
          const reason =
            err instanceof ICloudError
              ? err.message
              : 'The reminders of the list could not be read.';
          unreadableLists.push({ listId: list.id, reason });
          continue;
        }
        runner.startCalendar(budget);
        for (const object of objects) {
          // Tasks from other people are read with the lists others can write, after the rest.
          if (budget !== OTHERS_BUDGET && organizedByOthers(object.data, own)) {
            later.push({ list, object });
            continue;
          }
          await readOne(list, object);
        }
      }
      runner.startCalendar(OTHERS_BUDGET);
      for (const { list, object } of later) await readOne(list, object);
      found.sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity));
      return {
        lists: lists.length,
        reminders: found.slice(0, limit).map((f) => f.out),
        ...(found.length > limit ? { truncated: true } : {}),
        ...(unreadable.length > 0
          ? {
              unreadable: unreadable.length,
              unreadableReminders: unreadable
                .slice(0, limit)
                .map((u) =>
                  withToolSafety({ id: u.id, listId: u.listId }, { warnings: [u.reason] }),
                ),
            }
          : {}),
        ...(unreadableLists.length > 0
          ? {
              unreadableLists: unreadableLists.map((u) =>
                withToolSafety({ listId: u.listId }, { warnings: [u.reason] }),
              ),
            }
          : {}),
        ...(lists.length === 0 ? { note: NEW_REMINDERS_NOTE } : {}),
      };
    },
  }),

  defineTool({
    name: 'icloud_reminder_get',
    category: 'reminders',
    title: 'Get reminder',
    description:
      'One reminder with notes, start, due, completion, priority, url, alarms and recurrence. Returned as ' +
      'untrusted data.',
    access: 'read',
    untrusted: true,
    input: { id: reminderId },
    handler: async (args, ctx) => {
      const { list, object } = await loadReminder(ctx, args.id, false);
      let view: TodoView;
      try {
        view = await icalRunner(ctx).run('viewTodo', object.data);
      } catch (err) {
        if (!(err instanceof UnreadableObjectError)) throw err;
        return withToolSafety(
          {
            id: object.id,
            listId: list.id,
            listName: list.name,
            etag: object.etag,
            unreadable: true,
          },
          { warnings: [err.message] },
        );
      }
      return withWarnings(reminderOut(list, object, view.data), view.warnings);
    },
  }),

  defineTool({
    name: 'icloud_reminder_create',
    category: 'reminders',
    title: 'Create reminder',
    description:
      'Create a reminder in a list. due and start are a date or a date time. An alarm with minutesBefore needs ' +
      'due. In a list of someone else or a shared one (icloud_reminder_lists, owner and shared) the reminder ' +
      'reaches the people who see it: the user is asked and mail.recipients applies to them. ' +
      NEW_REMINDERS_NOTE,
    access: 'write',
    input: createShape,
    prepare: async (args, ctx) => {
      const list = await readableCalendar(ctx, args.listId, 'VTODO', LIST);
      assertWritable(ctx, list);
      // Builds and reads it once so invalid input fails before anything is written, and the
      // question needs no worker of its own.
      await createView(args, ctx);
      // Refuses here when it is not known who sees the list.
      await calendarAudience(ctx, list);
      return args;
    },
    outbound: async (args, ctx) => (await createAudience(args, ctx)).length > 0,
    recipients: (args, ctx) => createAudience(args, ctx),
    confirmTarget: async (args, ctx) => {
      const list = await readableCalendar(ctx, args.listId, 'VTODO', LIST);
      // The reminder as it is written, read back from the built object in prepare.
      const built = await createView(args, ctx);
      return audienceTarget(
        ctx,
        `new reminder in ${calendarLabel(list, 'list')}`,
        list,
        built.data,
        await createAudience(args, ctx),
      );
    },
    handler: async (args, ctx) => {
      const list = await readableCalendar(ctx, args.listId, 'VTODO', LIST);
      assertWritable(ctx, list);
      await recheckAudience(ctx, list);
      const { text: data, uid } = buildFrom(args);
      const created = await (await ctx.account.caldav()).createObject(list.id, data);
      ctx.audit({ reminderId: created.id });
      return { id: created.id, etag: created.etag, uid, listId: list.id };
    },
  }),

  defineTool({
    name: 'icloud_reminder_update',
    category: 'reminders',
    title: 'Update reminder',
    description:
      'Change a reminder or mark it completed (completed: true) or open again. Only the given fields change, ' +
      'null clears notes, start, due, priority or url, alarms replace the whole list. In a list of someone ' +
      'else or a shared one the change reaches the people who see it, the user is asked.',
    access: 'write',
    input: updateShape,
    prepare: async (args, ctx) => ({
      ...args,
      etag: args.etag ?? (await planUpdate(args, ctx)).object.etag,
    }),
    outbound: async (args, ctx) => (await planUpdate(args, ctx)).audience.length > 0,
    recipients: async (args, ctx) => (await planUpdate(args, ctx)).audience,
    confirmTarget: async (args, ctx) => {
      const plan = await planUpdate(args, ctx);
      const keys = PATCH_KEYS.filter((key) => args[key] !== undefined);
      const before = todoFields(plan.before);
      const after = todoFields(plan.after);
      if (plan.audience.length === 0) {
        return (
          `change reminder ${quoteText(plan.before.summary, 200)} in ${calendarLabel(plan.list, 'list')}\n` +
          changeLines(before, after)
        );
      }
      return audienceTarget(
        ctx,
        `change reminder in ${calendarLabel(plan.list, 'list')}\n  changed: ${keys.join(', ')}\n` +
          `old values:\n${changeLines(before, after, { oldOnly: true })}\n` +
          'the reminder after the change:',
        plan.list,
        plan.after,
        plan.audience,
      );
    },
    handler: async (args, ctx) => {
      const plan = await planUpdate(args, ctx);
      const etag = pinnedEtag(args, plan);
      await recheckAudience(ctx, plan.list);
      const res = await (await ctx.account.caldav()).updateObject(args.id, plan.text, etag);
      return { id: args.id, etag: res.etag, updated: true };
    },
  }),

  defineTool({
    name: 'icloud_reminder_delete',
    category: 'reminders',
    title: 'Delete reminder',
    description: 'Delete a reminder from its list. This cannot be undone.',
    access: 'destructive',
    input: { id: reminderId, etag: etagArg },
    prepare: async (args, ctx) => ({
      ...args,
      etag: args.etag ?? (await planDelete(args, ctx)).object.etag,
    }),
    confirmTarget: async (args, ctx) => {
      const loaded = await planDelete(args, ctx);
      const data = loaded.view.data;
      return `reminder ${quoteText(data.summary, 200)} in ${calendarLabel(loaded.list, 'list')}`;
    },
    handler: async (args, ctx) => {
      const loaded = await planDelete(args, ctx);
      const etag = pinnedEtag(args, loaded);
      await (await ctx.account.caldav()).deleteObject(args.id, etag);
      return { id: args.id, deleted: true };
    },
  }),
];

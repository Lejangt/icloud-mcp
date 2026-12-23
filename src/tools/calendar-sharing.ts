import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CalendarInfo } from '../icloud/caldav.js';
import { ChangedMeanwhileError, ICloudError, markNotSent, PolicyError } from '../icloud/errors.js';
import { addressOf } from '../icloud/ical.js';
import { normalizeAddress } from '../policy/glob.js';
import { defineTool, type AnyToolDef, type ToolContext } from '../server/registry.js';
import {
  assertWritable,
  calendarLabel,
  contentState,
  idArg,
  isOwn,
  ownIdentity,
  readableCalendar,
} from './dav-common.js';
import { describeRecipients } from './targets.js';

/*
 * Who may see a calendar: sharing with people and publishing under a public
 * link. Both open every event of the calendar, the ones to come included,
 * so these tools are off in a file that does not name them (OFF_WITHOUT_ENTRY
 * in src/config/levels.ts), and sharing, ending it and publishing run only
 * after the user confirmed them, whatever the settings say (alwaysConfirm).
 * Taking a public link back asks like any other change.
 * Only calendars of the account: who sees the calendar of someone else is
 * the decision of its owner.
 */

const calendarId = idArg('Calendar id from icloud_calendar_list.');
const MAX_PEOPLE = 20;
const emailArg = z.string().min(3).max(254).describe('Plain mail address without display name.');

function invalid(message: string): ICloudError {
  return markNotSent(new ICloudError(message, { service: 'caldav', code: 'invalid' }));
}

/** A calendar of the account that this session may change. */
async function ownCalendar(ctx: ToolContext, id: string): Promise<CalendarInfo> {
  const calendar = await readableCalendar(ctx, id, undefined);
  assertWritable(ctx, calendar);
  if (calendar.owner !== 'self') {
    throw markNotSent(
      new PolicyError(
        'This calendar belongs to someone else, only its owner decides who sees it. Nothing was changed.',
      ),
    );
  }
  return calendar;
}

/** The calendar as iCloud reports it now, right before a change. Nothing was sent when it throws. */
async function freshOwnCalendar(ctx: ToolContext, id: string): Promise<CalendarInfo> {
  try {
    await (await ctx.account.caldav()).listCalendars({ refresh: true });
    return await ownCalendar(ctx, id);
  } catch (err) {
    throw markNotSent(err instanceof Error ? err : new Error(String(err)));
  }
}

const stateArg = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .optional()
  .describe('Set by the server to pin what the calendar holds to the confirmation. Leave it out.');

/**
 * What the calendar holds, as a digest. Sharing and publishing open every
 * event in it, and moving private events into a calendar nobody else sees
 * can be allowed without a question: without the pin they could be put there between the
 * question and the answer.
 */
async function stateOf(ctx: ToolContext, calendar: CalendarInfo): Promise<string> {
  const hasTag = calendar.ctag !== undefined && calendar.ctag !== '';
  const objects = hasTag
    ? []
    : await (await ctx.account.caldav()).queryObjects(calendar.id, {}).catch((err: unknown) => {
        throw markNotSent(err instanceof Error ? err : new Error(String(err)));
      });
  return createHash('sha256').update(contentState(calendar.ctag, objects)).digest('hex');
}

/** The calendar right before it is opened to others, still as it was when the user was asked. */
async function pinnedCalendar(
  ctx: ToolContext,
  args: { calendarId: string; state?: string },
): Promise<CalendarInfo> {
  const calendar = await freshOwnCalendar(ctx, args.calendarId);
  if ((await stateOf(ctx, calendar)) !== args.state) {
    throw markNotSent(new ChangedMeanwhileError('caldav', 'The calendar'));
  }
  return calendar;
}

/** Every address once and normalized, so the one that is checked is the one that is sent. */
async function checkPeople(ctx: ToolContext, emails: string[]): Promise<void> {
  const own = await ownIdentity(ctx);
  const seen = new Set<string>();
  for (const email of emails) {
    const address = normalizeAddress(email);
    if (address === undefined)
      throw invalid('An address is not a plain mail address (a@b.example).');
    if (isOwn(`mailto:${address}`, own)) throw invalid('An address belongs to this account.');
    if (seen.has(address)) throw invalid('An address is given twice.');
    seen.add(address);
  }
}

const plain = (email: string) => normalizeAddress(email) ?? email;

/** The addresses CS:invite lists, undefined when iCloud does not say. */
function listedPeople(calendar: CalendarInfo): Set<string> | undefined {
  if (!calendar.shared) return new Set();
  if (calendar.sharees === undefined) return undefined;
  return new Set(calendar.sharees.map((v) => plain(addressOf(v) ?? v)));
}

/** The calendar after a change, undefined when it cannot be read: the change is made already. */
async function after(ctx: ToolContext, id: string): Promise<CalendarInfo | undefined> {
  try {
    const list = await (await ctx.account.caldav()).listCalendars({ refresh: true });
    return list.find((c) => c.id === id);
  } catch {
    return undefined;
  }
}

/** iCloud answers publishing with 202, the link can appear a moment later. */
const LINK_TRIES = 5;
const LINK_WAIT_MS = 500;

async function untilPublished(
  ctx: ToolContext,
  id: string,
  published: boolean,
): Promise<CalendarInfo | undefined> {
  let calendar: CalendarInfo | undefined;
  for (let i = 0; i < LINK_TRIES; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, LINK_WAIT_MS));
    if (ctx.signal.aborted) break;
    calendar = await after(ctx, id);
    if (calendar?.published === published) break;
  }
  return calendar;
}

/** The public link when it is one, text from the server that is no URL is not passed on. */
function publicLink(calendar: CalendarInfo | undefined): string | undefined {
  const raw = calendar?.publishUrl;
  return raw !== undefined && /^(?:webcals?|https):\/\/[\x21-\x7e]{1,2000}$/.test(raw)
    ? raw
    : undefined;
}

export const calendarSharingTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_calendar_share',
    category: 'calendar',
    title: 'Share calendar with people',
    description:
      'Share a calendar of the account with one or more people, or change their access: read, or read-write to let ' +
      'them change it. iCloud invites each of them, and they see every event of the calendar, all future ones ' +
      'included. Only on an explicit request of the user, who is always asked to confirm, a client that cannot ' +
      'ask is refused. mail.recipients applies.',
    access: 'destructive',
    outbound: true,
    alwaysConfirm: true,
    input: {
      calendarId,
      people: z
        .array(z.strictObject({ email: emailArg, access: z.enum(['read', 'read-write']) }))
        .min(1)
        .max(MAX_PEOPLE)
        .describe('The people with the access each of them gets.'),
      state: stateArg,
    },
    prepare: async (args, ctx) => {
      const calendar = await freshOwnCalendar(ctx, args.calendarId);
      await checkPeople(
        ctx,
        args.people.map((p) => p.email),
      );
      return { ...args, state: await stateOf(ctx, calendar) };
    },
    recipients: (args) => args.people.map((p) => plain(p.email)),
    confirmTarget: async (args, ctx) => {
      const calendar = await ownCalendar(ctx, args.calendarId);
      const block = async (access: 'read' | 'read-write', heading: string) => {
        const list = args.people.filter((p) => p.access === access).map((p) => plain(p.email));
        return list.length === 0 ? '' : `\n${heading}\n${await describeRecipients(ctx, list)}`;
      };
      return (
        `share ${calendarLabel(calendar)}. These people see every event in it, also all future ones.` +
        (await block('read', 'May read:')) +
        (await block('read-write', 'May read, change and delete events:'))
      );
    },
    handler: async (args, ctx) => {
      const calendar = await pinnedCalendar(ctx, args);
      const people = args.people.map((p) => ({ address: plain(p.email), access: p.access }));
      await (
        await ctx.account.caldav()
      ).shareCalendar(calendar.id, { set: people }, { signal: ctx.signal });
      const now = await after(ctx, calendar.id);
      const listed = now ? listedPeople(now) : undefined;
      return {
        calendarId: calendar.id,
        people: people.map((p) => ({
          email: p.address,
          access: p.access,
          ...(listed ? { listed: listed.has(p.address) } : {}),
        })),
        ...(listed && people.some((p) => !listed.has(p.address))
          ? { note: 'iCloud accepted the request but does not list everyone yet.' }
          : {}),
      };
    },
  }),

  defineTool({
    name: 'icloud_calendar_unshare',
    category: 'calendar',
    title: 'Stop sharing calendar with people',
    description:
      'End the access of one or more people to a calendar of the account. They no longer see its events. Only on ' +
      'an explicit request of the user, who is always asked to confirm, a client that cannot ask is refused. ' +
      'mail.recipients applies.',
    access: 'destructive',
    outbound: true,
    alwaysConfirm: true,
    input: {
      calendarId,
      emails: z.array(emailArg).min(1).max(MAX_PEOPLE).describe('The people to remove.'),
    },
    prepare: async (args, ctx) => {
      await ownCalendar(ctx, args.calendarId);
      await checkPeople(ctx, args.emails);
      return args;
    },
    recipients: (args) => args.emails.map(plain),
    confirmTarget: async (args, ctx) => {
      const calendar = await ownCalendar(ctx, args.calendarId);
      return (
        `stop sharing ${calendarLabel(calendar)}. These people lose access to it:\n` +
        (await describeRecipients(ctx, args.emails.map(plain)))
      );
    },
    handler: async (args, ctx) => {
      const calendar = await freshOwnCalendar(ctx, args.calendarId);
      const emails = args.emails.map(plain);
      await (
        await ctx.account.caldav()
      ).shareCalendar(calendar.id, { remove: emails }, { signal: ctx.signal });
      const now = await after(ctx, calendar.id);
      const listed = now ? listedPeople(now) : undefined;
      const still = emails.filter((e) => listed?.has(e));
      return {
        calendarId: calendar.id,
        removed: emails.filter((e) => !still.includes(e)),
        ...(still.length > 0
          ? {
              stillListed: still,
              note: 'iCloud accepted the request but still lists these people.',
            }
          : {}),
        ...(listed === undefined
          ? { note: 'iCloud accepted the request, who still sees the calendar could not be read.' }
          : {}),
      };
    },
  }),

  defineTool({
    name: 'icloud_calendar_publish',
    category: 'calendar',
    title: 'Publish calendar or stop publishing',
    description:
      'publish true makes a calendar of the account public: anyone with the link in the result can read every event ' +
      'in it, all future ones included, without a login. Only on an explicit request of the user, who is always ' +
      'asked to confirm, a client that cannot ask is refused. While a calendar is published this server refuses ' +
      'to write events into it. publish false takes the link back.',
    // Not destructive: taking the link back only closes something, publishing always asks.
    access: 'write',
    alwaysConfirm: (args) => args.publish,
    input: {
      calendarId,
      publish: z.boolean().describe('true publishes the calendar, false stops publishing it.'),
      state: stateArg,
    },
    prepare: async (args, ctx) => {
      const calendar = await freshOwnCalendar(ctx, args.calendarId);
      // Taking the link back opens nothing, so what the calendar holds does not matter.
      return args.publish ? { ...args, state: await stateOf(ctx, calendar) } : args;
    },
    confirmTarget: async (args, ctx) => {
      const calendar = await ownCalendar(ctx, args.calendarId);
      return args.publish
        ? `publish ${calendarLabel(calendar)}. Anyone with the public link can read every event in it, also all ` +
            'future ones, without a login. What others copied before you stop publishing stays with them'
        : `stop publishing ${calendarLabel(calendar)}`;
    },
    handler: async (args, ctx) => {
      const calendar = args.publish
        ? await pinnedCalendar(ctx, args)
        : await freshOwnCalendar(ctx, args.calendarId);
      if (calendar.published !== args.publish) {
        const client = await ctx.account.caldav();
        await client.publishCalendar(calendar.id, args.publish, { signal: ctx.signal });
      }
      const now =
        calendar.published === args.publish
          ? calendar
          : await untilPublished(ctx, calendar.id, args.publish);
      if (now?.published !== args.publish) {
        return {
          calendarId: calendar.id,
          published: now?.published ?? 'unknown',
          note:
            'iCloud accepted the request but does not show the change yet. Check published in ' +
            'icloud_calendar_list before trying again.',
        };
      }
      const url = args.publish ? publicLink(now) : undefined;
      return {
        calendarId: calendar.id,
        published: now.published,
        ...(url !== undefined ? { url } : {}),
        ...(args.publish && url === undefined
          ? { note: 'iCloud reports no public link in a known form, see the Calendar app.' }
          : {}),
      };
    },
  }),
];

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { MAX_UIDS_PER_COMMAND } from '../../icloud/imap.js';
import type { AccountRegistry } from '../../icloud/accounts.js';
import { PolicyError } from '../../icloud/errors.js';
import { CONFIRM_TTL_MS } from '../../server/confirm.js';
import { defineTool, type AnyToolDef, type ToolContext } from '../../server/registry.js';
import { memo } from '../dav-common.js';
import { quote } from '../targets.js';
import {
  alias,
  describeMessages,
  targetOrRefuse,
  writableGroup,
  writableMailbox,
} from './access.js';
import { dateArg, idsArg, mailboxArg, newIdsOf } from './ids.js';

/*
 * Tools that sort mail as a whole: junk or not, a mailbox as read.
 */

/**
 * Messages marked in one call. More than that is reported as remaining and
 * takes another call, so one call does not hold the connection for minutes.
 */
const MAX_MARK_READ = 10_000;

/** Where the messages of a junk call go, everything checked. */
async function junkPlan(ctx: ToolContext, args: { ids: string[]; junk: boolean }) {
  const { store, group } = await writableGroup(ctx, args.ids);
  const junk = await writableMailbox(ctx, store, 'junk');
  const inJunk = group.mailbox === junk;
  if (!args.junk && !inJunk) {
    throw new PolicyError(
      'The messages are not in junk. Use icloud_message_move to move them to the inbox.',
      'invalid',
    );
  }
  const targetGiven = args.junk ? 'junk' : 'inbox';
  const target = args.junk ? junk : await writableMailbox(ctx, store, 'inbox');
  return { store, group, target, targetGiven, move: !(args.junk && inJunk) };
}

/** The unread messages a question is about, kept until the user has decided. */
interface UnreadSnapshot {
  uidValidity: string;
  /** What the call marks, at most MAX_MARK_READ. */
  uids: ReadonlySet<number>;
  /** Unread messages beyond that. */
  more: number;
  /** When they were looked up, ISO 8601. */
  at: string;
  until: number;
  state: string;
}

/** Most snapshots kept, the oldest goes first: its call then asks again. */
const MAX_SNAPSHOTS = 50;

/*
 * Per registry, so for the lifetime of the process and across the requests
 * of an HTTP client: the call that carries the answer to the question is a
 * new one. In a busy mailbox it finds other unread messages than the first,
 * and bound to those no answer would ever fit. In memory like the keys of
 * the confirmations, which a restart ends as well.
 */
const snapshots = new WeakMap<AccountRegistry, Map<string, UnreadSnapshot>>();

/**
 * The unread messages a call marks, read once per call. The first call takes
 * a snapshot, later calls with the same arguments keep to it until the
 * messages are marked or no question can be open any more. Mail that arrives
 * after it stays unread, messages the user read meanwhile are left out.
 */
function unreadPlan(ctx: ToolContext, args: { mailbox: string; before?: string | undefined }) {
  return memo(ctx, 'mark-read', async () => {
    const store = await ctx.account.imap();
    const mailbox = await writableMailbox(ctx, store, args.mailbox);
    const { uidValidity, uids } = await store.searchUids(mailbox, {
      seen: false,
      ...(args.before !== undefined ? { before: new Date(args.before) } : {}),
    });
    let kept = snapshots.get(ctx.accounts);
    if (!kept) snapshots.set(ctx.accounts, (kept = new Map()));
    const key = JSON.stringify([ctx.policy.profile, alias(ctx), mailbox, args.before ?? null]);
    const now = Date.now();
    let snapshot = kept.get(key);
    const usable =
      snapshot !== undefined &&
      snapshot.until > now &&
      snapshot.uidValidity === uidValidity &&
      // Nothing of it is left to mark, but there is something new: that is another question.
      (uids.length === 0 || uids.some((uid) => snapshot!.uids.has(uid)));
    if (snapshot === undefined || !usable) {
      const at = new Date(now).toISOString();
      const marked = uids.slice(0, MAX_MARK_READ);
      snapshot = {
        uidValidity,
        uids: new Set(marked),
        more: uids.length - marked.length,
        at,
        until: now + CONFIRM_TTL_MS,
        state: createHash('sha256')
          .update(JSON.stringify([mailbox, uidValidity, uids, at]))
          .digest('hex'),
      };
      kept.delete(key);
      kept.set(key, snapshot);
      if (kept.size > MAX_SNAPSHOTS) kept.delete(kept.keys().next().value!);
    }
    const current = snapshot;
    return {
      store,
      mailbox,
      uidValidity,
      snapshot: current,
      marked: uids.filter((uid) => current.uids.has(uid)),
      unread: uids.length,
      /** Called for a question: an answer to it counts this long from now. */
      keep: () => {
        current.until = Math.max(current.until, Date.now() + CONFIRM_TTL_MS);
      },
      /** Called after the change, the next call looks again. */
      done: () => {
        if (kept.get(key) === current) kept.delete(key);
      },
    };
  });
}

export const triageTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_message_junk',
    category: 'mail',
    title: 'Mark messages as junk or not junk',
    description:
      'Move messages of one mailbox to junk and mark them as junk, or with junk: false move messages of the ' +
      'junk mailbox back to the inbox and mark them as not junk. Needs mailboxes.write on the mailbox, on junk ' +
      'and, for the way back, on the inbox. Returns the new ids when the server reports them.',
    access: 'write',
    input: {
      ids: idsArg,
      junk: z
        .boolean()
        .default(true)
        .describe('true: move to junk. false: move from junk back to the inbox.'),
    },
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => {
        const { target, move } = await junkPlan(ctx, args);
        return (
          `mark as ${args.junk ? 'junk' : 'not junk'}` +
          (move ? ` and move to mailbox ${quote(target)}` : '') +
          `: ${await describeMessages(ctx, args.ids)}`
        );
      }),
    handler: async (args, ctx) => {
      const { store, group, target, targetGiven, move } = await junkPlan(ctx, args);
      ctx.audit({
        mailbox: group.mailbox,
        ...(move ? { targetMailbox: target } : {}),
        messageIds: group.ids,
      });
      // Marked before the move, the ids are only sure to be known here. A move keeps the keywords.
      await store.setFlags(group.mailbox, group.uidValidity, group.uids, {
        add: [args.junk ? '$Junk' : '$NotJunk'],
        remove: [args.junk ? '$NotJunk' : '$Junk'],
      });
      if (!move) return { junk: true, ids: group.ids, moved: false };
      const res = await store.move(group.mailbox, group.uidValidity, group.uids, target);
      return {
        junk: args.junk,
        ids: group.ids,
        moved: true,
        // The alias, the server's name of the mailbox is text from iCloud.
        to: targetGiven,
        ...newIdsOf(group, targetGiven, res),
      };
    },
  }),

  defineTool({
    name: 'icloud_mailbox_mark_read',
    category: 'mail',
    title: 'Mark a mailbox as read',
    description:
      'Mark every unread message of one mailbox as read, optionally only those received before a date. This ' +
      'cannot be reverted as a whole, the information which messages were unread is lost. Needs ' +
      `mailboxes.write on the mailbox. At most ${MAX_MARK_READ} messages per call, remaining says how many are left. ` +
      'Mail that arrives after the user was asked stays unread and counts as remaining.',
    access: 'write',
    input: {
      mailbox: mailboxArg,
      before: dateArg('before').describe('Only messages received before this date (ISO 8601).'),
      state: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional()
        .describe(
          'Set by the server to pin the unread messages to the confirmation. Leave it out.',
        ),
    },
    prepare: async (args, ctx) => ({
      ...args,
      state: (await unreadPlan(ctx, args)).snapshot.state,
    }),
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => {
        const { mailbox, snapshot, keep } = await unreadPlan(ctx, args);
        keep();
        // From the snapshot only: the text has to read the same when the answer arrives.
        return (
          `mark ${snapshot.uids.size} unread messages in mailbox ${quote(mailbox)} as read` +
          (args.before !== undefined ? `, received before ${quote(args.before)}` : '') +
          (snapshot.more > 0 ? `, ${snapshot.more} more stay unread` : '') +
          `, as looked up at ${snapshot.at}, mail that arrives later stays unread`
        );
      }),
    handler: async (args, ctx) => {
      const { store, mailbox, uidValidity, snapshot, marked, unread, done } = await unreadPlan(
        ctx,
        args,
      );
      if (args.state !== undefined && args.state !== snapshot.state) {
        throw new PolicyError(
          'The unread messages of the mailbox changed after they were checked. Nothing was changed.',
          'changed',
        );
      }
      ctx.audit({ mailbox });
      for (let i = 0; i < marked.length; i += MAX_UIDS_PER_COMMAND) {
        ctx.signal.throwIfAborted();
        await store.setFlags(mailbox, uidValidity, marked.slice(i, i + MAX_UIDS_PER_COMMAND), {
          add: ['\\Seen'],
        });
      }
      done();
      return {
        mailbox: args.mailbox,
        marked: marked.length,
        remaining: unread - marked.length,
      };
    },
  }),
];

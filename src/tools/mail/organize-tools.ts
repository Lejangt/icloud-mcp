import { z } from 'zod';
import { PolicyError } from '../../icloud/errors.js';
import {
  defineTool,
  type AnyToolDef,
  type ToolArgs,
  type ToolContext,
} from '../../server/registry.js';
import { quote } from '../targets.js';
import { KEYWORD, mailboxArg, idArg, idsArg, newIdsOf } from './ids.js';
import {
  alias,
  notWritable,
  writableMailbox,
  idGroup,
  targetOrRefuse,
  describeMessages,
  writableGroup,
} from './access.js';

/*
 * Tools that change messages in place or move them: flag, move, copy, trash, delete.
 */

const MAX_DELETE_IDS = 50;

/**
 * The flag colors of Apple Mail as keywords (RFC 9979): which of
 * $MailFlagBit0, $MailFlagBit1 and $MailFlagBit2 are set. They count only
 * together with \Flagged.
 */
const FLAG_COLORS = {
  red: [],
  orange: [0],
  yellow: [1],
  green: [0, 1],
  blue: [2],
  purple: [0, 2],
  gray: [1, 2],
} as const satisfies Record<string, readonly number[]>;
type FlagColor = keyof typeof FLAG_COLORS;
const COLOR_KEYWORD = /^\$MailFlagBit[0-2]$/i;

const flagShape = {
  ids: idsArg,
  seen: z.boolean().optional(),
  flagged: z.boolean().optional(),
  answered: z.boolean().optional(),
  color: z
    .enum(Object.keys(FLAG_COLORS) as [FlagColor, ...FlagColor[]])
    .optional()
    .describe('Flag the messages in this color. Sets flagged as well.'),
  addKeywords: z.array(z.string().regex(KEYWORD)).max(20).optional(),
  removeKeywords: z.array(z.string().regex(KEYWORD)).max(20).optional(),
};

/** The flags and keywords a call sets and clears. */
function flagChange(args: ToolArgs<typeof flagShape>): { add: string[]; remove: string[] } {
  const add: string[] = [...(args.addKeywords ?? [])];
  const remove: string[] = [...(args.removeKeywords ?? [])];
  const system = { seen: '\\Seen', flagged: '\\Flagged', answered: '\\Answered' } as const;
  for (const key of ['seen', 'flagged', 'answered'] as const) {
    if (args[key] === true) add.push(system[key]);
    if (args[key] === false) remove.push(system[key]);
  }
  if (args.color !== undefined) {
    if (args.flagged === false || [...add, ...remove].some((k) => COLOR_KEYWORD.test(k))) {
      throw new PolicyError(
        'color sets the flag and the $MailFlagBit keywords itself, leave out flagged: false and these keywords.',
        'invalid',
      );
    }
    const bits: readonly number[] = FLAG_COLORS[args.color];
    if (args.flagged !== true) add.push('\\Flagged');
    for (const bit of [0, 1, 2]) (bits.includes(bit) ? add : remove).push(`$MailFlagBit${bit}`);
  }
  if (add.length === 0 && remove.length === 0) {
    throw new PolicyError(
      'Nothing to change: give seen, flagged, answered, color or keywords.',
      'invalid',
    );
  }
  return { add, remove };
}

type TransferKind = 'move' | 'copy';

/** Source, messages and target of a move or copy, everything checked. */
async function transferPlan(
  ctx: ToolContext,
  kind: TransferKind,
  args: { ids: string[]; target: string },
) {
  const store = await ctx.account.imap();
  const group = await idGroup(ctx, store, args.ids);
  if (kind === 'move' && !ctx.policy.canWriteMailbox(alias(ctx), group.mailbox)) {
    throw notWritable(group.given, ctx);
  }
  const target = await writableMailbox(ctx, store, args.target);
  if (target === group.mailbox) {
    throw new PolicyError('Source and target are the same mailbox.', 'invalid');
  }
  return { store, group, target };
}

async function trashPlan(ctx: ToolContext, ids: string[]) {
  const { store, group } = await writableGroup(ctx, ids);
  const trash = await writableMailbox(ctx, store, 'trash');
  if (trash === group.mailbox) {
    throw new PolicyError(
      'The messages are in the trash already. Only icloud_message_delete removes them for good.',
      'invalid',
    );
  }
  return { store, group, trash };
}

export const organizeTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_message_flag',
    category: 'mail',
    title: 'Flag messages',
    description:
      'Set or clear the seen, flagged and answered flags and keywords of messages in one mailbox, or flag them ' +
      'in a color of Apple Mail. Needs mailboxes.write on the mailbox. Deleting is only possible with icloud_message_trash or icloud_message_delete.',
    access: 'write',
    input: flagShape,
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => {
        const { add, remove } = flagChange(args);
        await writableGroup(ctx, args.ids);
        const names = (list: string[]) => list.map((f) => quote(f)).join(', ');
        return (
          `change flags` +
          (add.length > 0 ? `, set ${names(add)}` : '') +
          (remove.length > 0 ? `, clear ${names(remove)}` : '') +
          ` on ${await describeMessages(ctx, args.ids)}`
        );
      }),
    handler: async (args, ctx) => {
      const { store, group } = await writableGroup(ctx, args.ids);
      const { add, remove } = flagChange(args);
      ctx.audit({ mailbox: group.mailbox, messageIds: group.ids });
      await store.setFlags(group.mailbox, group.uidValidity, group.uids, { add, remove });
      return { mailbox: group.given, ids: group.ids, added: add, removed: remove };
    },
  }),

  ...(['move', 'copy'] as const).map((kind) =>
    defineTool({
      name: `icloud_message_${kind}`,
      category: 'mail',
      title: kind === 'move' ? 'Move messages' : 'Copy messages',
      description:
        kind === 'move'
          ? 'Move messages of one mailbox to another mailbox. Needs mailboxes.write on source and target. ' +
            'Returns the new ids when the server reports them.'
          : 'Copy messages of one mailbox to another mailbox. Needs mailboxes.write on the target. Returns the ' +
            'new ids when the server reports them.',
      access: 'write',
      input: { ids: idsArg, target: mailboxArg },
      confirmTarget: (args, ctx) =>
        targetOrRefuse(async () => {
          const { target } = await transferPlan(ctx, kind, args);
          return `${kind} to mailbox ${quote(target)}: ${await describeMessages(ctx, args.ids)}`;
        }),
      handler: async (args, ctx) => {
        const { store, group, target } = await transferPlan(ctx, kind, args);
        const targetGiven = args.target.trim();
        ctx.audit({ mailbox: group.mailbox, targetMailbox: target, messageIds: group.ids });
        const res =
          kind === 'move'
            ? await store.move(group.mailbox, group.uidValidity, group.uids, target)
            : await store.copy(group.mailbox, group.uidValidity, group.uids, target);
        return {
          from: group.given,
          to: targetGiven,
          ids: group.ids,
          ...newIdsOf(group, targetGiven, res),
        };
      },
    }),
  ),

  defineTool({
    name: 'icloud_message_trash',
    category: 'mail',
    title: 'Move messages to the trash',
    description:
      'Move messages of one mailbox to the trash (Deleted Messages), where the user can restore them. Needs ' +
      'mailboxes.write on the mailbox and the trash.',
    access: 'write',
    input: { ids: idsArg },
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => {
        const { trash } = await trashPlan(ctx, args.ids);
        return `move to the trash ${quote(trash)}: ${await describeMessages(ctx, args.ids)}`;
      }),
    handler: async (args, ctx) => {
      const { store, group, trash } = await trashPlan(ctx, args.ids);
      ctx.audit({ mailbox: group.mailbox, targetMailbox: trash, messageIds: group.ids });
      await store.move(group.mailbox, group.uidValidity, group.uids, trash);
      // The alias, the server's name of the trash is text from iCloud.
      return { trashed: group.ids, trash: 'trash' };
    },
  }),

  defineTool({
    name: 'icloud_message_delete',
    category: 'mail',
    title: 'Delete messages permanently',
    description:
      `Permanently delete messages of one mailbox (at most ${MAX_DELETE_IDS} per call). This cannot be undone, ` +
      'prefer icloud_message_trash. Needs mailboxes.write on the mailbox.',
    access: 'destructive',
    input: { ids: z.array(idArg).min(1).max(MAX_DELETE_IDS) },
    confirmTarget: (args, ctx) => targetOrRefuse(() => describeMessages(ctx, args.ids)),
    handler: async (args, ctx) => {
      const { store, group } = await writableGroup(ctx, args.ids);
      ctx.audit({ mailbox: group.mailbox, messageIds: group.ids });
      await store.expunge(group.mailbox, group.uidValidity, group.uids);
      return { deleted: group.ids };
    },
  }),
];

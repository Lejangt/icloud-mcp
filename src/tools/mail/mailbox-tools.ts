import { z } from 'zod';
import { PolicyError } from '../../icloud/errors.js';
import { defineTool, type AnyToolDef, type ToolContext } from '../../server/registry.js';
import { quote } from '../targets.js';
import { mailboxArg } from './ids.js';
import {
  alias,
  type MailboxState,
  mailboxState,
  notWritable,
  writableMailbox,
  targetOrRefuse,
  refuseSpecial,
  writableBelow,
} from './access.js';

/*
 * Tools for mailboxes: list, create, rename, delete.
 */

function changedMailbox(): PolicyError {
  return new PolicyError(
    'The mailbox changed after it was checked (messages or mailboxes were added, removed or renamed). ' +
      'Nothing was deleted. Call the tool again to be asked about what it holds now.',
    'changed',
  );
}

async function stateNow(ctx: ToolContext, path: string): Promise<MailboxState> {
  return mailboxState(ctx, await ctx.account.imap(), path);
}

/** The path of a new mailbox, allowed by mailboxes.write. */
function newMailboxPath(ctx: ToolContext, given: string): string {
  const path = given.trim().replace(/\/+$/, '');
  if (!ctx.policy.canWriteMailbox(alias(ctx), path)) throw notWritable(path, ctx);
  return path;
}

async function renamePlan(ctx: ToolContext, args: { path: string; newPath: string }) {
  const store = await ctx.account.imap();
  const path = await writableMailbox(ctx, store, args.path);
  const newPath = newMailboxPath(ctx, args.newPath);
  await refuseSpecial(store, path, 'renamed');
  const below = await writableBelow(ctx, store, path, 'renamed', newPath);
  return { store, path, newPath, below };
}

export const mailboxTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_mailbox_list',
    category: 'mail',
    title: 'List mailboxes',
    description:
      'List the mailboxes this session may read, with path, special use (inbox, sent, drafts, trash, junk, ' +
      'archive), message and unread counts and whether this session may change them, plus the mail quota when ' +
      'the server reports it. Use the paths with the other mail tools.',
    access: 'read',
    untrusted: true,
    input: {
      status: z
        .boolean()
        .default(true)
        .describe('Include message and unread counts (one STATUS per mailbox).'),
    },
    handler: async (args, ctx) => {
      const store = await ctx.account.imap();
      const boxes = await store.listMailboxes({ status: args.status });
      const mailboxes = boxes
        .filter((b) => ctx.policy.canReadMailbox(alias(ctx), b.path))
        .map((b) => ({
          path: b.path,
          name: b.name,
          ...(b.specialUse !== undefined
            ? { specialUse: b.specialUse.slice(1).toLowerCase() }
            : {}),
          ...(b.messages !== undefined ? { messages: b.messages } : {}),
          ...(b.unseen !== undefined ? { unseen: b.unseen } : {}),
          writable: ctx.policy.canWriteMailbox(alias(ctx), b.path),
          ...(b.flags.includes('\\Noselect') ? { holdsMessages: false } : {}),
        }));
      let quota: unknown;
      try {
        quota = (await store.quota()) ?? null;
      } catch {
        quota = null;
      }
      return { account: alias(ctx), mailboxes, quota };
    },
  }),

  defineTool({
    name: 'icloud_mailbox_create',
    category: 'mail',
    title: 'Create a mailbox',
    description:
      'Create a mailbox. The path uses / between levels, for example "Projects/2026". The new path must be ' +
      'allowed by mailboxes.read and mailboxes.write of the account.',
    access: 'write',
    input: {
      path: z.string().min(1).max(1000).describe('Full path of the new mailbox, / between levels.'),
    },
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => `new mailbox ${quote(newMailboxPath(ctx, args.path))}`),
    handler: async (args, ctx) => {
      const path = newMailboxPath(ctx, args.path);
      ctx.audit({ mailbox: path });
      const store = await ctx.account.imap();
      const res = await store.createMailbox(path);
      return { path: res.path, created: res.created };
    },
  }),

  defineTool({
    name: 'icloud_mailbox_rename',
    category: 'mail',
    title: 'Rename a mailbox',
    description:
      'Rename or move a mailbox with the mailboxes below it. The old and the new path of each must be allowed ' +
      'by mailboxes.write. System mailboxes (inbox, sent, drafts, trash, junk, archive) cannot be renamed.',
    access: 'write',
    input: {
      path: mailboxArg,
      newPath: z.string().min(1).max(1000).describe('New full path, / between levels.'),
    },
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => {
        const { path, newPath, below } = await renamePlan(ctx, args);
        const children =
          below.length > 0
            ? `, with the mailboxes below it: ${below.map((p) => quote(p)).join(', ')}`
            : '';
        return `rename mailbox ${quote(path)} to ${quote(newPath)}${children}`;
      }),
    handler: async (args, ctx) => {
      const { store, path, newPath } = await renamePlan(ctx, args);
      ctx.audit({ mailbox: path, targetMailbox: newPath });
      return { path: (await store.renameMailbox(path, newPath)).path, previousPath: args.path };
    },
  }),

  defineTool({
    name: 'icloud_mailbox_delete',
    category: 'mail',
    title: 'Delete a mailbox',
    description:
      'Delete a mailbox with all messages in it. This cannot be undone. System mailboxes cannot be deleted, ' +
      'nor a mailbox with a mailbox below it outside mailboxes.write.',
    access: 'destructive',
    input: {
      path: mailboxArg,
      state: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional()
        .describe(
          'Set by the server to pin what the mailbox holds to the confirmation. Leave it out.',
        ),
    },
    // The path alone does not say what is lost: messages can be moved in, or another mailbox
    // can get the name, between the question and the answer.
    prepare: async (args, ctx) => ({
      ...args,
      state: (await stateNow(ctx, args.path)).digest,
    }),
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => {
        const { path, messages, below, digest } = await stateNow(ctx, args.path);
        if (digest !== args.state) throw changedMailbox();
        const children =
          below.length > 0
            ? `, below it ${below.map((b) => `${quote(b.path)} with ${b.messages} messages`).join(', ')}`
            : '';
        return `mailbox ${quote(path)} with ${messages} messages${children}`;
      }),
    handler: async (args, ctx) => {
      const store = await ctx.account.imap();
      // Read again right before the deletion, IMAP has no condition for DELETE.
      const { path, digest } = await mailboxState(ctx, store, args.path);
      if (digest !== args.state) throw changedMailbox();
      ctx.audit({ mailbox: path });
      await store.deleteMailbox(path);
      return { deleted: args.path };
    },
  }),
];

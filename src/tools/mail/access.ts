import { createHash } from 'node:crypto';
import { mailAddressOf, sendersOf } from '../../config/schema.js';
import { ICloudError, PolicyError } from '../../icloud/errors.js';
import { icloudNameOf, isMailboxAlias } from '../../icloud/imap.js';
import type { MailboxAlias, MailStore } from '../../icloud/types.js';
import { normalizeAddress } from '../../policy/glob.js';
import { ConfirmRefusal } from '../../server/confirm.js';
import type { ToolContext } from '../../server/registry.js';
import { quote, quoteText } from '../targets.js';
import { formatMessageId, parseMessageId } from './ids.js';

/*
 * What a call may reach: mailboxes under mailboxes.read and mailboxes.write, groups of ids,
 * the addresses of the account, and the confirmation targets built from them.
 */

/** Characters of a subject or name shown per message in a confirmation question about many messages. */
const SHOWN_CHARS = 80;

/**
 * The messages of a call that changes or moves them, its mailbox writable.
 * The checks run for the question and again for the change.
 */
export async function writableGroup(ctx: ToolContext, ids: string[]) {
  const store = await ctx.account.imap();
  const group = await idGroup(ctx, store, ids);
  if (!ctx.policy.canWriteMailbox(alias(ctx), group.mailbox)) throw notWritable(group.given, ctx);
  return { store, group };
}

export function alias(ctx: ToolContext): string {
  return ctx.account.alias;
}

function invisible(name: string): PolicyError {
  return new PolicyError(
    `Mailbox ${JSON.stringify(name.slice(0, 200))} not found, or not readable under mailboxes.read. Call icloud_mailbox_list for the paths.`,
    'not-found',
  );
}

export function notWritable(path: string, ctx: ToolContext): PolicyError {
  return new PolicyError(
    `Mailbox ${JSON.stringify(path)} cannot be changed: it is not in mailboxes.write of account "${alias(ctx)}"${ctx.policy.accountReadOnly(alias(ctx)) ? ', and the account is read-only' : ''}.`,
  );
}

/**
 * The path of a readable mailbox. A mailbox outside mailboxes.read gets the
 * same answer as a missing one, also when it is named by an alias.
 */
export async function readableMailbox(
  ctx: ToolContext,
  store: MailStore,
  name: string,
): Promise<string> {
  const given = name.trim();
  const isAlias = isMailboxAlias(given.toLowerCase());
  if (!isAlias && !ctx.policy.canReadMailbox(alias(ctx), given)) throw invisible(given);
  let path: string;
  try {
    path = await store.resolveMailbox(given);
  } catch (err) {
    if (err instanceof ICloudError && err.code === 'not-found') throw invisible(given);
    throw err;
  }
  if (!ctx.policy.canReadMailbox(alias(ctx), path)) throw invisible(given);
  return path;
}

export async function writableMailbox(
  ctx: ToolContext,
  store: MailStore,
  name: string,
): Promise<string> {
  const path = await readableMailbox(ctx, store, name);
  // The given name, not the server's path: a mailbox name from iCloud is untrusted data.
  if (!ctx.policy.canWriteMailbox(alias(ctx), path)) throw notWritable(name.slice(0, 200), ctx);
  return path;
}

interface IdGroup {
  /** The server's path, for the store and the audit log. */
  mailbox: string;
  /**
   * The mailbox as the agent's ids name it, a path or an alias such as
   * `trash`. Results and errors use it: the server's name of an alias is
   * text from iCloud, untrusted data outside the envelope.
   */
  given: string;
  uidValidity: string;
  uids: number[];
  /** The ids in the form the agent gave them. */
  ids: string[];
}

/** Ids of one mailbox, its path resolved and readable. Ids of several mailboxes are refused. */
export async function idGroup(ctx: ToolContext, store: MailStore, ids: string[]): Promise<IdGroup> {
  const refs = ids.map(parseMessageId);
  const first = refs[0]!;
  if (refs.some((r) => r.mailbox !== first.mailbox || r.uidValidity !== first.uidValidity)) {
    throw new PolicyError(
      'All message ids of one call must be from the same mailbox listing, call the tool once per mailbox.',
      'invalid',
    );
  }
  const mailbox = await readableMailbox(ctx, store, first.mailbox);
  const uids = [...new Set(refs.map((r) => r.uid))];
  const given = first.mailbox;
  const shownIds = uids.map((uid) =>
    formatMessageId({ mailbox: given, uidValidity: first.uidValidity, uid }),
  );
  return { mailbox, given, uidValidity: first.uidValidity, uids, ids: shownIds };
}

export function ownAddresses(ctx: ToolContext): Set<string> {
  const account = ctx.settings.accounts[alias(ctx)];
  if (!account) return new Set();
  const own = [mailAddressOf(account), ...sendersOf(account)]
    .filter((a): a is string => a !== undefined)
    .map((a) => normalizeAddress(a))
    .filter((a): a is string => a !== undefined);
  return new Set(own);
}

/** The From address of an outbound call: the argument, else the account's mail address. */
export function fromOf(ctx: ToolContext, from: string | undefined): string {
  if (from !== undefined) return from;
  const account = ctx.settings.accounts[alias(ctx)];
  return (account && mailAddressOf(account)) ?? '';
}

export function maxFetchBytes(ctx: ToolContext): number {
  return Math.max(ctx.settings.limits.maxResponseBytes, ctx.settings.attachments.maxDownloadBytes);
}

/**
 * A confirmation target that refuses the call when it cannot be built: the
 * framework would otherwise ask with the bare arguments, for a call the
 * handler then refuses for the same reason.
 */
export async function targetOrRefuse(fn: () => Promise<string>): Promise<string> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ConfirmRefusal) throw err;
    throw new ConfirmRefusal(
      `${err instanceof Error ? err.message : 'The call could not be checked'} Nothing was sent or changed.`,
    );
  }
}

const SPECIAL_NAMES = new Set(
  (['inbox', 'sent', 'drafts', 'trash', 'junk', 'archive'] as MailboxAlias[]).map((a) =>
    icloudNameOf(a).toLowerCase(),
  ),
);

export async function refuseSpecial(store: MailStore, path: string, action: string): Promise<void> {
  const info = (await store.listMailboxes()).find((m) => m.path === path);
  if (info?.specialUse !== undefined || SPECIAL_NAMES.has(path.toLowerCase())) {
    throw new PolicyError(`The mailbox is a system mailbox and cannot be ${action}.`);
  }
}

/**
 * The mailboxes below `path`, each of which must be writable (and no system
 * mailbox): IMAP RENAME moves them along, and a server may delete them with
 * their parent. For a rename each must also be writable under its new path.
 * A mailbox outside mailboxes.read is not named in the refusal.
 */
export async function writableBelow(
  ctx: ToolContext,
  store: MailStore,
  path: string,
  action: 'renamed' | 'deleted',
  newPath?: string,
): Promise<string[]> {
  const prefix = `${path}/`;
  const below = (await store.listMailboxes()).filter((m) => m.path.startsWith(prefix));
  // Mailbox names from iCloud are untrusted data, so the refusal names none of them.
  const refuse = (why: string) =>
    new PolicyError(
      `The mailbox cannot be ${action}: ${why}. Call icloud_mailbox_list for the mailboxes below it.`,
    );
  for (const m of below) {
    const named = 'a mailbox below it';
    if (m.specialUse !== undefined || SPECIAL_NAMES.has(m.path.toLowerCase())) {
      throw refuse(`${named} is a system mailbox`);
    }
    if (!ctx.policy.canWriteMailbox(alias(ctx), m.path)) {
      throw refuse(`${named} is not in mailboxes.write of account "${alias(ctx)}"`);
    }
    if (newPath !== undefined) {
      const target = `${newPath}${m.path.slice(path.length)}`;
      if (!ctx.policy.canWriteMailbox(alias(ctx), target)) {
        throw refuse(
          `${named} would move to a path that is not in mailboxes.write of account "${alias(ctx)}"`,
        );
      }
    }
  }
  return below.map((m) => m.path);
}

/** What a deletion of a mailbox acts on, see mailboxState. */
export interface MailboxState {
  path: string;
  messages: number;
  /** The mailboxes below it with their number of messages. */
  below: Array<{ path: string; messages: number }>;
  /**
   * SHA-256 over path, UIDVALIDITY, UIDNEXT and number of messages of all of
   * them. It changes when a message is added or removed, when a mailbox is
   * added below, and when another mailbox gets the name.
   */
  digest: string;
}

/**
 * The state of a mailbox that may be deleted, read now, after the checks of
 * the deletion. Refuses when the server does not report it for a mailbox
 * that can hold messages: what is lost would not be known.
 */
export async function mailboxState(
  ctx: ToolContext,
  store: MailStore,
  name: string,
): Promise<MailboxState> {
  const path = await writableMailbox(ctx, store, name);
  await refuseSpecial(store, path, 'deleted');
  const paths = new Set([path, ...(await writableBelow(ctx, store, path, 'deleted'))]);
  const boxes = (await store.listMailboxes({ status: true }))
    // Also one that appeared below since the check, the digest then differs from the pinned one.
    .filter((m) => paths.has(m.path) || m.path.startsWith(`${path}/`))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  if (!boxes.some((m) => m.path === path)) throw invisible(name);
  const parts = boxes.map((m) => {
    if (m.flags.includes('\\Noselect')) return [m.path, 'holds no messages'];
    if (m.uidValidity === undefined || m.uidNext === undefined || m.messages === undefined) {
      throw new PolicyError(
        'The mailbox was not deleted: the server does not say what it or a mailbox below it holds.',
        'unavailable',
      );
    }
    return [m.path, m.uidValidity, m.uidNext, m.messages];
  });
  return {
    path,
    messages: boxes.find((m) => m.path === path)?.messages ?? 0,
    below: boxes
      .filter((m) => m.path !== path)
      .map((m) => ({ path: m.path, messages: m.messages ?? 0 })),
    digest: createHash('sha256').update(JSON.stringify(parts)).digest('hex'),
  };
}

/** The messages of a call for a question, each on a line with its sender and subject. */
export async function describeMessages(ctx: ToolContext, ids: string[]): Promise<string> {
  const store = await ctx.account.imap();
  const group = await idGroup(ctx, store, ids);
  // A failed lookup refuses the call (targetOrRefuse): "(not found)" for a message that
  // exists would let the user confirm a deletion of messages the question does not show.
  const found = await store.summaries(group.mailbox, group.uidValidity, group.uids);
  const byUid = new Map(found.map((s) => [s.ref.uid, s]));
  const lines = group.uids.map((uid, i) => {
    const s = byUid.get(uid);
    if (!s) return `\n  ${i + 1}. (not found, UID ${uid})`;
    const from = s.from[0]?.address ?? '';
    return `\n  ${i + 1}. from ${quote(from, SHOWN_CHARS)} subject ${quoteText(s.subject ?? '', SHOWN_CHARS)} (UID ${uid})`;
  });
  return `${group.ids.length} message(s) in mailbox ${quote(group.mailbox)}:${lines.join('')}`;
}

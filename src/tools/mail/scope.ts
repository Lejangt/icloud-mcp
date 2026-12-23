import { z } from 'zod';
import { ICloudError, PolicyError } from '../../icloud/errors.js';
import type { MailboxAlias, MailStore } from '../../icloud/types.js';
import type { ToolContext } from '../../server/registry.js';
import { alias, readableMailbox } from './access.js';
import { mailboxArg } from './ids.js';

/*
 * The mailboxes of a call that reads several of them: a list the caller
 * names, or every readable one without trash and junk. Every path passes
 * readableMailbox or canReadMailbox like the mailbox of any other call.
 */

/**
 * Mailboxes searched in one call. Each costs a SELECT and a search of up to
 * about 0.7 seconds on iCloud, one after the other on one connection.
 */
export const MAX_SEARCHED_MAILBOXES = 20;

export const mailboxesArg = z
  .union([z.literal('all'), z.array(mailboxArg).min(1).max(MAX_SEARCHED_MAILBOXES)])
  .optional();

export interface MailboxScope {
  paths: string[];
  /** Readable mailboxes `all` left out because of MAX_SEARCHED_MAILBOXES. */
  notSearched: string[];
}

/** The path behind an alias, undefined when the account has no such mailbox. */
async function pathOf(store: MailStore, name: MailboxAlias): Promise<string | undefined> {
  try {
    return await store.resolveMailbox(name);
  } catch (err) {
    if (err instanceof ICloudError && err.code === 'not-found') return undefined;
    throw err;
  }
}

/** `first`, when given, is a readable path that is searched in any case. */
export async function mailboxScope(
  ctx: ToolContext,
  store: MailStore,
  which: 'all' | string[],
  first?: string,
): Promise<MailboxScope> {
  const start = first === undefined ? [] : [first];
  if (which !== 'all') {
    const paths = new Set(start);
    for (const name of which) paths.add(await readableMailbox(ctx, store, name));
    const all = [...paths];
    return {
      paths: all.slice(0, MAX_SEARCHED_MAILBOXES),
      notSearched: all.slice(MAX_SEARCHED_MAILBOXES),
    };
  }
  const excluded: string[] = [];
  for (const name of ['trash', 'junk'] as const) {
    const path = await pathOf(store, name);
    if (path !== undefined) excluded.push(path);
  }
  const readable = (await store.listMailboxes())
    .filter((b) => !b.flags.includes('\\Noselect') && ctx.policy.canReadMailbox(alias(ctx), b.path))
    .filter((b) => b.specialUse !== '\\Trash' && b.specialUse !== '\\Junk')
    .map((b) => b.path)
    .filter((p) => !excluded.some((e) => p === e || p.startsWith(`${e}/`)));
  // The mailboxes most mail is in come first, so the limit cuts folders rather than the inbox.
  const preferred: string[] = [];
  for (const name of ['inbox', 'sent', 'archive'] as const) {
    const path = await pathOf(store, name);
    if (path !== undefined && readable.includes(path)) preferred.push(path);
  }
  const ordered = [...new Set([...start, ...preferred, ...readable])];
  if (ordered.length === 0) {
    throw new PolicyError('No mailbox is readable under mailboxes.read.', 'not-found');
  }
  return {
    paths: ordered.slice(0, MAX_SEARCHED_MAILBOXES),
    notSearched: ordered.slice(MAX_SEARCHED_MAILBOXES),
  };
}

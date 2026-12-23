import { z } from 'zod';
import { PolicyError } from '../../icloud/errors.js';
import type { CopyResult, MessageRef } from '../../icloud/types.js';
import type { ToolContext } from '../../server/registry.js';

/*
 * Message ids (`<mailbox path>/<uidvalidity>:<uid>`) and the arguments that several mail
 * tools share: mailbox, ids, paging, dates and keywords.
 */

export const MAX_IDS = 100;

const ID_PATTERN = /^(.+)\/([0-9]{1,10}):([0-9]{1,10})$/;
const MAX_UID = 4_294_967_295;
export const KEYWORD = /^[A-Za-z0-9_$.-]{1,64}$/;

export function formatMessageId(ref: MessageRef): string {
  return `${ref.mailbox}/${ref.uidValidity}:${ref.uid}`;
}

/** Parses a message id. Throws PolicyError for anything that is not one. */
export function parseMessageId(id: string): MessageRef {
  const m = ID_PATTERN.exec(id);
  // eslint-disable-next-line no-control-regex
  if (!m || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new PolicyError(
      'Invalid message id, use an id exactly as icloud_message_list or icloud_message_search return it.',
      'invalid',
    );
  }
  const uidValidity = Number(m[2]);
  const uid = Number(m[3]);
  if (uid < 1 || uid > MAX_UID || uidValidity < 1 || uidValidity > MAX_UID) {
    throw new PolicyError('Invalid message id, the UID is out of range.', 'invalid');
  }
  return { mailbox: m[1]!, uidValidity: String(uidValidity), uid };
}

/** `newIds` of a move or copy when the server reported them, `target` as the call named it. */
export function newIdsOf(
  source: { given: string; uidValidity: string },
  target: string,
  res: CopyResult,
): { newIds?: Array<{ id: string; newId: string }> } {
  const { uidMap, targetUidValidity } = res;
  if (!uidMap || !targetUidValidity) return {};
  return {
    newIds: [...uidMap.entries()].map(([uid, newUid]) => ({
      id: formatMessageId({ mailbox: source.given, uidValidity: source.uidValidity, uid }),
      newId: formatMessageId({ mailbox: target, uidValidity: targetUidValidity, uid: newUid }),
    })),
  };
}

export const mailboxArg = z
  .string()
  .min(1)
  .max(1000)
  .describe(
    'Mailbox path as icloud_mailbox_list shows it, or one of inbox, sent, drafts, trash, junk, archive.',
  );
export const idArg = z
  .string()
  .min(3)
  .max(1100)
  .describe('Message id as icloud_message_list or icloud_message_search return it.');
export const idsArg = z
  .array(idArg)
  .min(1)
  .max(MAX_IDS)
  .describe('Message ids, all from one mailbox.');
export const offsetArg = z.number().int().min(0).max(1_000_000).default(0);
export const limitArg = z.number().int().min(1).max(100).default(20);

export function pageLimit(ctx: ToolContext, limit: number): number {
  return Math.min(limit, ctx.settings.limits.maxItems);
}

export function dateArg(name: string) {
  return z
    .string()
    .max(40)
    .refine((v) => !Number.isNaN(Date.parse(v)), `${name} must be an ISO 8601 date`)
    .optional();
}

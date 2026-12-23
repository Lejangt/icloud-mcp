import { PolicyError } from '../../icloud/errors.js';
import type { AccountRegistry } from '../../icloud/accounts.js';
import type { MailStore } from '../../icloud/types.js';
import {
  type Budget,
  createSlidingWindowBudget,
  createSlidingWindowLimiter,
  type RateLimiter,
} from '../../policy/ratelimit.js';
import type { ToolContext } from '../../server/registry.js';
import { alias } from './access.js';

/*
 * safety.drafts limits every stored draft (create and update) per account
 * and sliding hour, by count and by the bytes of the stored message, so an
 * agent in a loop cannot fill the iCloud storage. The limiters are shared by
 * every session of the process through the account registry, which the
 * HTTP transport shares as well, so a new session does not reset them.
 * Deleting is not counted, it frees nothing and stores nothing.
 */

interface DraftLimiters {
  count: RateLimiter;
  bytes: Budget;
}

const draftLimiters = new WeakMap<AccountRegistry, DraftLimiters>();

function draftLimitersOf(ctx: ToolContext): DraftLimiters {
  let limiters = draftLimiters.get(ctx.accounts);
  if (!limiters) {
    limiters = {
      count: createSlidingWindowLimiter(ctx.settings.safety.drafts.maxPerHour),
      bytes: createSlidingWindowBudget(ctx.settings.safety.drafts.maxBytesPerHour),
    };
    draftLimiters.set(ctx.accounts, limiters);
  }
  return limiters;
}

function minutesOf(ms: number): number {
  return Math.max(1, Math.ceil(ms / 60_000));
}

function draftCountRefusal(ctx: ToolContext, retryAfterMs: number): PolicyError {
  return new PolicyError(
    `The draft was not stored: account "${alias(ctx)}" reached safety.drafts.maxPerHour ` +
      `(${ctx.settings.safety.drafts.maxPerHour} stored drafts per hour). Try again in about ` +
      `${minutesOf(retryAfterMs)} minutes. Do not loop: tell the user if drafts keep failing.`,
    'rate-limited',
  );
}

function draftBytesRefusal(ctx: ToolContext, bytes: number, retryAfterMs: number): PolicyError {
  const max = ctx.settings.safety.drafts.maxBytesPerHour;
  return new PolicyError(
    `The draft was not stored: account "${alias(ctx)}" ` +
      (Number.isFinite(retryAfterMs)
        ? `reached safety.drafts.maxBytesPerHour (${max} bytes of stored drafts per hour). Try again ` +
          `in about ${minutesOf(retryAfterMs)} minutes.`
        : `allows ${max} bytes of stored drafts per hour (safety.drafts.maxBytesPerHour), the draft has ` +
          `${bytes}. Attach large files in the Mail app.`),
    'rate-limited',
  );
}

/**
 * Bytes of attachments of other messages downloaded in a call context, the
 * confirmation question and the handler share them. They count in the
 * hourly byte budget when they are downloaded (countDownload), storing the
 * draft then counts only the rest of its size (storeDraft).
 */
const countedDownloads = new WeakMap<ToolContext, number>();

/** Counts a download for a draft in safety.drafts.maxBytesPerHour, refuses when it does not fit. */
export function countDownload(ctx: ToolContext, bytes: number): void {
  const slot = draftLimitersOf(ctx).bytes.acquire(alias(ctx), bytes);
  if (!slot.ok) throw draftBytesRefusal(ctx, bytes, slot.retryAfterMs);
  countedDownloads.set(ctx, (countedDownloads.get(ctx) ?? 0) + bytes);
}

/**
 * The bytes a draft of this call may still have within
 * safety.drafts.maxBytesPerHour: what is left of the hour plus what the call
 * downloaded already (counted, and part of the same draft).
 */
export function draftByteRoom(ctx: ToolContext): number {
  const { bytes } = draftLimitersOf(ctx);
  const c = bytes.check(alias(ctx), 0);
  return c.limit - c.used + (countedDownloads.get(ctx) ?? 0);
}

/** The refusal for a draft of `planned` bytes over safety.drafts.maxBytesPerHour. */
export function draftBytesRefusalFor(ctx: ToolContext, planned: number): PolicyError {
  const counted = countedDownloads.get(ctx) ?? 0;
  const amount = Math.max(1, planned - counted);
  const c = draftLimitersOf(ctx).bytes.check(alias(ctx), amount);
  return draftBytesRefusal(ctx, planned, c.ok ? 0 : c.retryAfterMs);
}

/**
 * Refuses when the next stored draft would be over the count limit, or when
 * no byte of the hourly byte budget is left, before anything is loaded.
 * Counts nothing. planAttachments checks the planned size of the draft.
 */
export function checkDraftLimits(ctx: ToolContext): void {
  const { count, bytes } = draftLimitersOf(ctx);
  const c = count.check(alias(ctx));
  if (!c.ok) throw draftCountRefusal(ctx, c.retryAfterMs);
  if ((countedDownloads.get(ctx) ?? 0) > 0) return;
  const b = bytes.check(alias(ctx), 1);
  if (!b.ok) throw draftBytesRefusal(ctx, 1, b.retryAfterMs);
}

/** Bytes of subject and text of a draft, the part of its size that is known before it is built. */
export function draftTextBytes(fields: { subject: string; body: string }): number {
  return Buffer.byteLength(fields.subject, 'utf8') + Buffer.byteLength(fields.body, 'utf8');
}

/**
 * Appends a draft within safety.drafts: counts it and its size, less the
 * downloads of this call that counted already, or refuses before anything
 * is stored. A failed append keeps its slot, the server may have stored the
 * message before the connection failed.
 */
export async function storeDraft(
  ctx: ToolContext,
  store: MailStore,
  drafts: string,
  source: Buffer,
): Promise<{ uidValidity?: string; uid?: number }> {
  const { count, bytes } = draftLimitersOf(ctx);
  const c = count.acquire(alias(ctx));
  if (!c.ok) throw draftCountRefusal(ctx, c.retryAfterMs);
  const rest = Math.max(0, source.length - (countedDownloads.get(ctx) ?? 0));
  const b = bytes.acquire(alias(ctx), rest);
  if (!b.ok) {
    c.release();
    throw draftBytesRefusal(ctx, source.length, b.retryAfterMs);
  }
  return store.append(drafts, source, { flags: ['\\Draft', '\\Seen'] });
}

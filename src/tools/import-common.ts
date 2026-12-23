import { ICloudError, type ICloudErrorCode } from '../icloud/errors.js';
import type { ToolContext } from '../server/registry.js';

/*
 * Storing the objects of an import one after the other, shared by
 * icloud_calendar_import and icloud_contact_import. iCloud has no
 * transaction over several objects, so an import that ends early leaves
 * what it stored, and the result says for every object what became of it.
 */

/**
 * Time an import may take from its first read, below the 60 seconds after
 * which common MCP clients give up on a call: the result still arrives and
 * names what is left.
 */
export const IMPORT_MS = 45_000;
/** Time left for storing when reading took most of IMPORT_MS. */
const MIN_STORE_MS = 10_000;

export type ImportStatus = 'created' | 'skipped' | 'rejected' | 'unknown' | 'not-tried';

export interface StoredItem {
  status: ImportStatus;
  id?: string;
  reason?: string;
}

export interface StoreOutcome {
  /** One entry per item, in order. */
  items: StoredItem[];
  /** Why the import ended before the last item, undefined when it did not. */
  stopped?: string;
}

/** Errors about the account or the connection: every further object would fail the same way. */
const STOP_CODES = new Set<ICloudErrorCode>([
  'auth',
  'rate-limited',
  'timeout',
  'connection',
  'tls',
  'redirect',
  'not-allowed',
  'unavailable',
]);
/** After these the server may have stored the object without the answer arriving. */
const UNSURE_CODES = new Set<ICloudErrorCode>(['timeout', 'connection']);
const OUTAGE = new Set([502, 503, 504]);

/**
 * Runs `create` for each item, one at a time. Ends at once when the call is
 * cancelled, when the time is up and at errors about the account or the
 * connection. `create` answers `skipped` with a reason for an object the
 * account has already. `check` runs before every `checkEvery`th item, an error of it
 * ends the import as well. Throws only when nothing can have been stored.
 */
export async function storeAll<T>(
  ctx: ToolContext,
  list: readonly T[],
  create: (item: T) => Promise<{ id: string } | { skipped: string }>,
  options: { startedAt: number; checkEvery?: number; check?: () => Promise<void> },
): Promise<StoreOutcome> {
  const deadline = Math.max(options.startedAt + IMPORT_MS, performance.now() + MIN_STORE_MS);
  const items: StoredItem[] = [];
  let stopped: string | undefined;
  for (const [i, item] of list.entries()) {
    if (ctx.signal.aborted) {
      stopped = 'The call was cancelled.';
      break;
    }
    if (performance.now() > deadline) {
      stopped = 'The time for one call was used up.';
      break;
    }
    if (options.check && i > 0 && i % (options.checkEvery ?? 25) === 0) {
      try {
        await options.check();
      } catch (err) {
        stopped = err instanceof ICloudError ? err.message : 'A check failed.';
        break;
      }
      if (ctx.signal.aborted) {
        stopped = 'The call was cancelled.';
        break;
      }
    }
    try {
      const done = await create(item);
      items.push(
        'skipped' in done
          ? { status: 'skipped', reason: done.skipped }
          : { status: 'created', id: done.id },
      );
    } catch (err) {
      if (ctx.signal.aborted) {
        items.push({ status: 'unknown', reason: 'Cancelled while it was sent.' });
        stopped = 'The call was cancelled.';
        break;
      }
      if (!(err instanceof ICloudError)) throw err;
      const unsure = UNSURE_CODES.has(err.code);
      items.push({ status: unsure ? 'unknown' : 'rejected', reason: err.message });
      if (STOP_CODES.has(err.code) || (err.status !== undefined && OUTAGE.has(err.status))) {
        if (!unsure && !items.some((r) => r.status === 'created')) throw err;
        stopped = err.message;
        break;
      }
    }
  }
  while (items.length < list.length) items.push({ status: 'not-tried' });
  return { items, ...(stopped !== undefined ? { stopped } : {}) };
}

/** The number of entries per status, for the head of a result. */
export function countStatus(list: ReadonlyArray<{ status: ImportStatus }>) {
  const count = (status: ImportStatus) => list.filter((r) => r.status === status).length;
  const unknown = count('unknown');
  const notTried = count('not-tried');
  return {
    created: count('created'),
    skipped: count('skipped'),
    rejected: count('rejected'),
    ...(unknown > 0 ? { unknown } : {}),
    ...(notTried > 0 ? { notTried } : {}),
  };
}

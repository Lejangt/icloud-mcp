/*
 * Outbound rate limit, docs/architecture.md, "Untrusted content and prompt
 * injection", item 5: `safety.outbound.maxPerHour` per account over a
 * sliding hour, counted when the action ran, checked before a confirmation
 * is asked. One limiter is shared by every session of the process, so a
 * client cannot reset it by opening a new session.
 *
 * check() answers without counting and is used before the question.
 * acquire() checks and counts in one step right before the action runs, so
 * two calls that were confirmed at the same time cannot both take the last
 * slot. A slot is given back with release() only when the action was
 * refused before anything left the machine.
 */

export interface RateCheck {
  ok: boolean;
  /** Actions counted in the current window. */
  used: number;
  limit: number;
  /** Milliseconds until the next action is allowed, 0 when ok. */
  retryAfterMs: number;
}

export interface RateSlot extends RateCheck {
  /** Gives the slot back. Does nothing when the slot was not granted or was released already. */
  release(): void;
}

export interface RateLimiter {
  /** Whether one more action is allowed for `key` now. Counts nothing. */
  check(key: string, now?: number): RateCheck;
  /** Counts one action for `key`. */
  record(key: string, now?: number): void;
  /** Checks and, when allowed, counts one action for `key` in one step. */
  acquire(key: string, now?: number): RateSlot;
}

/** Sliding window limiter: at most `limit` actions per `windowMs` and key. */
export function createSlidingWindowLimiter(limit: number, windowMs = 3_600_000): RateLimiter {
  if (!Number.isInteger(limit) || limit < 1)
    throw new Error('rate limit must be a positive integer');
  const events = new Map<string, number[]>();

  const prune = (key: string, now: number): number[] => {
    const list = (events.get(key) ?? []).filter((t) => t > now - windowMs);
    if (list.length > 0) events.set(key, list);
    else events.delete(key);
    return list;
  };

  const check = (key: string, now: number): RateCheck => {
    const list = prune(key, now);
    const ok = list.length < limit;
    // record() does not check, so concurrent actions can leave more than
    // `limit` entries. A slot frees when the entry `limit` places from the
    // newest one leaves the window, not when the oldest one does.
    const blocking = list[list.length - limit];
    return {
      ok,
      used: list.length,
      limit,
      retryAfterMs: ok || blocking === undefined ? 0 : Math.max(0, blocking + windowMs - now),
    };
  };

  const record = (key: string, now: number): void => {
    const list = prune(key, now);
    // Kept sorted, so a clock that went back does not break retryAfterMs.
    let at = list.length;
    while (at > 0 && list[at - 1]! > now) at--;
    list.splice(at, 0, now);
    events.set(key, list);
  };

  return {
    check: (key, now = Date.now()) => check(key, now),
    record: (key, now = Date.now()) => record(key, now),
    acquire(key, now = Date.now()) {
      const result = check(key, now);
      if (!result.ok) return { ...result, release: () => undefined };
      record(key, now);
      let released = false;
      return {
        ...result,
        used: result.used + 1,
        release() {
          if (released) return;
          released = true;
          const list = events.get(key);
          const at = list?.indexOf(now) ?? -1;
          if (list && at !== -1) {
            list.splice(at, 1);
            if (list.length === 0) events.delete(key);
          }
        },
      };
    },
  };
}

/*
 * Byte budget over a sliding window, for the draft limits of the mail tools
 * (safety.drafts.maxBytesPerHour): like the limiter above, but every action
 * counts with its size. acquire() checks and counts in one step.
 */

export interface BudgetCheck {
  ok: boolean;
  /** Amount counted in the current window. */
  used: number;
  limit: number;
  /** Milliseconds until `amount` fits, 0 when ok. Infinity when it never fits. */
  retryAfterMs: number;
}

export interface BudgetSlot extends BudgetCheck {
  /** Gives the amount back. Does nothing when it was not granted or was released already. */
  release(): void;
}

export interface Budget {
  /** Whether `amount` more fits for `key` now. Counts nothing. */
  check(key: string, amount: number, now?: number): BudgetCheck;
  /** Checks and, when it fits, counts `amount` for `key` in one step. */
  acquire(key: string, amount: number, now?: number): BudgetSlot;
}

/** Sliding window budget: at most `limit` units per `windowMs` and key. */
export function createSlidingWindowBudget(limit: number, windowMs = 3_600_000): Budget {
  if (!Number.isInteger(limit) || limit < 1)
    throw new Error('budget limit must be a positive integer');
  const events = new Map<string, Array<{ at: number; amount: number }>>();

  const prune = (key: string, now: number) => {
    const list = (events.get(key) ?? []).filter((e) => e.at > now - windowMs);
    if (list.length > 0) events.set(key, list);
    else events.delete(key);
    return list;
  };

  const check = (key: string, amount: number, now: number): BudgetCheck => {
    if (!Number.isFinite(amount) || amount < 0) throw new Error('budget amount must be >= 0');
    const list = prune(key, now);
    const used = list.reduce((n, e) => n + e.amount, 0);
    if (used + amount <= limit) return { ok: true, used, limit, retryAfterMs: 0 };
    if (amount > limit) return { ok: false, used, limit, retryAfterMs: Infinity };
    // The oldest entries leave the window first, the amount fits once enough of them left.
    const sorted = [...list].sort((a, b) => a.at - b.at);
    let left = used;
    let retryAfterMs = 0;
    for (const e of sorted) {
      left -= e.amount;
      retryAfterMs = Math.max(0, e.at + windowMs - now);
      if (left + amount <= limit) break;
    }
    return { ok: false, used, limit, retryAfterMs };
  };

  return {
    check: (key, amount, now = Date.now()) => check(key, amount, now),
    acquire(key, amount, now = Date.now()) {
      const result = check(key, amount, now);
      if (!result.ok) return { ...result, release: () => undefined };
      const entry = { at: now, amount };
      events.set(key, [...(events.get(key) ?? []), entry]);
      let released = false;
      return {
        ...result,
        used: result.used + amount,
        release() {
          if (released) return;
          released = true;
          const list = events.get(key);
          const at = list?.indexOf(entry) ?? -1;
          if (list && at !== -1) {
            list.splice(at, 1);
            if (list.length === 0) events.delete(key);
          }
        },
      };
    },
  };
}

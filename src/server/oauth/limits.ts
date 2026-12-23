/*
 * In memory limits of the OAuth routes. Every table is bounded, the oldest
 * key is dropped when it is full, so a flood of addresses cannot exhaust
 * memory. A restart clears them, which an attacker cannot cause from the
 * network.
 */

const MAX_KEYS = 10_000;

function bounded<V>(table: Map<string, V>, key: string, make: () => V): V {
  let value = table.get(key);
  if (value === undefined) {
    if (table.size >= MAX_KEYS) {
      const oldest = table.keys().next().value;
      if (oldest !== undefined) table.delete(oldest);
    }
    value = make();
    table.set(key, value);
  }
  return value;
}

export interface RequestLimiter {
  /** Counts a request for `key`. 0 when it is allowed, otherwise milliseconds until one is. */
  hit(key: string): number;
}

/** At most `limit` requests per `windowMs` and key, sliding. */
export function createRequestLimiter(
  limit: number,
  windowMs: number,
  now: () => number,
): RequestLimiter {
  const table = new Map<string, number[]>();
  return {
    hit(key) {
      const t = now();
      const times = bounded(table, key, () => []).filter((ts) => ts > t - windowMs);
      if (times.length >= limit) {
        table.set(key, times);
        return Math.max(1, (times[0] ?? t) + windowMs - t);
      }
      times.push(t);
      table.set(key, times);
      return 0;
    },
  };
}

export interface FailureLimiter {
  /** Milliseconds until `key` may try again, 0 when it is not blocked. */
  blockedFor(key: string): number;
  /** Counts a failure. True when this failure starts a block. */
  fail(key: string): boolean;
}

/** `limit` failures within `windowMs` block the key for `blockMs`. */
export function createFailureLimiter(options: {
  limit: number;
  windowMs: number;
  blockMs: number;
  now: () => number;
}): FailureLimiter {
  const { limit, windowMs, blockMs, now } = options;
  const table = new Map<string, { failures: number[]; blockedUntil: number }>();
  const current = (key: string) => {
    const t = now();
    const e = table.get(key);
    if (!e) return undefined;
    e.failures = e.failures.filter((ts) => ts > t - windowMs);
    if (e.blockedUntil <= t && e.failures.length === 0) {
      table.delete(key);
      return undefined;
    }
    return e;
  };
  return {
    blockedFor(key) {
      const e = current(key);
      return e ? Math.max(0, e.blockedUntil - now()) : 0;
    },
    fail(key) {
      const t = now();
      const e = current(key) ?? bounded(table, key, () => ({ failures: [], blockedUntil: 0 }));
      e.failures.push(t);
      if (e.blockedUntil <= t && e.failures.length >= limit) {
        e.blockedUntil = t + blockMs;
        e.failures = [];
        return true;
      }
      return false;
    },
  };
}

/** Runs at most `max` tasks at once with at most `queue` waiting. Undefined when the queue is full. */
export function createGate(max: number, queue: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return {
    async run<T>(fn: () => Promise<T>): Promise<{ value: T } | undefined> {
      if (active >= max) {
        if (waiting.length >= queue) return undefined;
        await new Promise<void>((resolve) => waiting.push(resolve));
      } else {
        active++;
      }
      try {
        return { value: await fn() };
      } finally {
        const next = waiting.shift();
        if (next) next();
        else active--;
      }
    },
  };
}

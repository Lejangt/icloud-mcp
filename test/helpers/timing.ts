/*
 * Time limits in tests guard against work that grows faster than its input
 * (a regular expression that backtracks, nesting that costs per tag). Under
 * load, other test files on the same host, one run can stall for a moment
 * and miss a limit it keeps otherwise. A run over the limit is repeated, at
 * most `tries` times: a cost that really grows stays over the limit in
 * every run, a stall does not come back three times in a row.
 */

export interface Timed<T> {
  value: T;
  ms: number;
}

/** Runs `fn` until one run stays under `limitMs`, returns that run or the fastest one. */
export function underLimit<T>(fn: () => T, limitMs: number, tries = 3): Timed<T> {
  let best: Timed<T> | undefined;
  for (let i = 0; i < tries; i++) {
    const start = performance.now();
    const value = fn();
    const run = { value, ms: performance.now() - start };
    if (!best || run.ms < best.ms) best = run;
    if (run.ms < limitMs) break;
  }
  return best!;
}

/** underLimit for a function that returns a promise. */
export async function underLimitAsync<T>(
  fn: () => Promise<T>,
  limitMs: number,
  tries = 3,
): Promise<Timed<T>> {
  let best: Timed<T> | undefined;
  for (let i = 0; i < tries; i++) {
    const start = performance.now();
    const value = await fn();
    const run = { value, ms: performance.now() - start };
    if (!best || run.ms < best.ms) best = run;
    if (run.ms < limitMs) break;
  }
  return best!;
}

/** Waits until `condition` holds, polling on the event loop, at most `timeoutMs`. */
export async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error('condition not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Fixed linear work on `size` characters (split, count, replace, hash),
 * independent of the code a test checks. As the reference of
 * loadScaledLimit it measures the speed of the host only: a reference that
 * ran the checked code itself would grow with a regression of that code,
 * and the limit with it. About 300 ms for 2000000 characters on an idle
 * host of the project (12 cores, measured at load 6).
 */
export function linearReference(size: number): number {
  const s = 'ab cd'.repeat(Math.ceil(size / 5)).slice(0, size);
  const counts = new Map<string, number>();
  for (const w of s.split(' ')) counts.set(w, (counts.get(w) ?? 0) + 1);
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return s.replace(/b/g, 'B').length + counts.size + (h & 1);
}

/**
 * A time limit that grows with the load of the host: `limitMs`, or `factor`
 * times a reference run of linear work measured just now, whichever is
 * larger. With `factor` set to the limit over the reference on an idle host
 * the limit stays the same there, and a cost that grows faster than its
 * input still misses it under load. The reference must not run the checked
 * code, see linearReference.
 */
export function loadScaledLimit(limitMs: number, reference: () => unknown, factor: number): number {
  const start = performance.now();
  reference();
  return Math.max(limitMs, factor * (performance.now() - start));
}

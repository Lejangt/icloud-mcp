import { describe, expect, it } from 'vitest';
import { createSlidingWindowBudget, createSlidingWindowLimiter } from '../src/policy/ratelimit.js';

/*
 * Outbound rate limit per docs/architecture.md, "Untrusted content and
 * prompt injection", item 5: maxPerHour per account over a sliding hour,
 * counted when the action ran.
 */

const HOUR = 3_600_000;
const T0 = 1_700_000_000_000;

describe('createSlidingWindowLimiter', () => {
  it('rejects a limit that is not a positive integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createSlidingWindowLimiter(bad)).toThrow(/positive integer/);
    }
  });

  it('allows exactly maxPerHour actions and refuses the next one', () => {
    const limiter = createSlidingWindowLimiter(3);
    for (let i = 0; i < 3; i++) {
      expect(limiter.check('a', T0 + i)).toMatchObject({
        ok: true,
        used: i,
        limit: 3,
        retryAfterMs: 0,
      });
      limiter.record('a', T0 + i);
    }
    expect(limiter.check('a', T0 + 3)).toEqual({
      ok: false,
      used: 3,
      limit: 3,
      retryAfterMs: HOUR - 3,
    });
  });

  it('frees a slot exactly one hour after the oldest action', () => {
    const limiter = createSlidingWindowLimiter(2);
    limiter.record('a', T0);
    limiter.record('a', T0 + 10 * 60_000);
    expect(limiter.check('a', T0 + HOUR - 1)).toMatchObject({ ok: false, retryAfterMs: 1 });
    expect(limiter.check('a', T0 + HOUR)).toMatchObject({ ok: true, used: 1 });
    expect(limiter.check('a', T0 + HOUR + 10 * 60_000)).toMatchObject({ ok: true, used: 0 });
  });

  it('slides instead of resetting at a fixed time', () => {
    const limiter = createSlidingWindowLimiter(2);
    limiter.record('a', T0 + 50 * 60_000);
    limiter.record('a', T0 + 59 * 60_000);
    // A fixed window starting at T0 + 1h would allow this, the sliding hour does not.
    expect(limiter.check('a', T0 + 61 * 60_000).ok).toBe(false);
    expect(limiter.check('a', T0 + 110 * 60_000).ok).toBe(true);
  });

  it('counts per account', () => {
    const limiter = createSlidingWindowLimiter(1);
    limiter.record('private', T0);
    expect(limiter.check('private', T0 + 1).ok).toBe(false);
    expect(limiter.check('work', T0 + 1)).toMatchObject({ ok: true, used: 0 });
  });

  it('check counts nothing, only record does', () => {
    const limiter = createSlidingWindowLimiter(1);
    for (let i = 0; i < 5; i++) expect(limiter.check('a', T0 + i).ok).toBe(true);
    // A refused or abandoned action that was only checked leaves the slot free.
    limiter.record('a', T0 + 10);
    expect(limiter.check('a', T0 + 11).ok).toBe(false);
  });

  it('acquire takes the last slot once and release gives it back once', () => {
    const limiter = createSlidingWindowLimiter(1);
    const slot = limiter.acquire('a', T0);
    expect(slot).toMatchObject({ ok: true, used: 1 });
    expect(limiter.acquire('a', T0 + 1)).toMatchObject({ ok: false, used: 1 });
    slot.release();
    slot.release();
    expect(limiter.check('a', T0 + 2)).toMatchObject({ ok: true, used: 0 });
    const again = limiter.acquire('a', T0 + 3);
    expect(again.ok).toBe(true);
    // Releasing a refused slot changes nothing.
    limiter.acquire('a', T0 + 4).release();
    expect(limiter.check('a', T0 + 5).ok).toBe(false);
  });

  it('reports the right wait when concurrent records exceeded the limit', () => {
    const limiter = createSlidingWindowLimiter(2);
    limiter.record('a', T0);
    limiter.record('a', T0 + 1000);
    limiter.record('a', T0 + 2000);
    // Two entries must leave the window before a third action fits.
    expect(limiter.check('a', T0 + 3000)).toMatchObject({
      ok: false,
      used: 3,
      retryAfterMs: HOUR - 2000,
    });
    expect(limiter.check('a', T0 + 1000 + HOUR - 1).ok).toBe(false);
    expect(limiter.check('a', T0 + 1000 + HOUR).ok).toBe(true);
  });

  it('keeps a correct wait when the clock went back', () => {
    const limiter = createSlidingWindowLimiter(2);
    limiter.record('a', T0 + 5000);
    limiter.record('a', T0);
    expect(limiter.check('a', T0 + 6000)).toMatchObject({ ok: false, retryAfterMs: HOUR - 6000 });
  });

  it('uses the current time by default', () => {
    const limiter = createSlidingWindowLimiter(1);
    limiter.record('a');
    const r = limiter.check('a');
    expect(r.ok).toBe(false);
    expect(r.retryAfterMs).toBeGreaterThan(HOUR - 60_000);
    expect(r.retryAfterMs).toBeLessThanOrEqual(HOUR);
  });
});

describe('sliding window budget', () => {
  it('counts amounts per key, refuses what does not fit and names the wait', () => {
    const budget = createSlidingWindowBudget(1000);
    expect(budget.acquire('a', 600, T0)).toMatchObject({ ok: true, used: 600 });
    expect(budget.acquire('a', 300, T0 + 1000)).toMatchObject({ ok: true, used: 900 });
    // 200 more fit once the 600 left the window.
    expect(budget.check('a', 200, T0 + 2000)).toMatchObject({
      ok: false,
      used: 900,
      retryAfterMs: HOUR - 2000,
    });
    expect(budget.check('b', 1000, T0 + 2000).ok).toBe(true);
    expect(budget.check('a', 200, T0 + HOUR).ok).toBe(true);
    // More than the whole budget never fits.
    expect(budget.check('a', 1001, T0 + 3 * HOUR)).toMatchObject({
      ok: false,
      retryAfterMs: Infinity,
    });
  });

  it('gives an amount back once on release, a refused one changes nothing', () => {
    const budget = createSlidingWindowBudget(100);
    const slot = budget.acquire('a', 80, T0);
    budget.acquire('a', 50, T0 + 1).release();
    expect(budget.check('a', 20, T0 + 2)).toMatchObject({ ok: true, used: 80 });
    slot.release();
    slot.release();
    expect(budget.check('a', 100, T0 + 3)).toMatchObject({ ok: true, used: 0 });
    expect(() => createSlidingWindowBudget(0)).toThrow();
    expect(() => budget.check('a', -1)).toThrow();
  });
});

import { IcalRunner, icalWorkerUsage } from '../../src/icloud/ical-runner.js';
import { ics } from './dav-tools.js';

/*
 * A calendar object that the worker needs a good while for, and the time limit to test it with.
 * How long it takes depends on the host: a daily series of 13900 steps took about a second on
 * the host where it was written and under 300 ms on a fast CI runner. So a fixed limit cannot
 * hold for every host. The limit comes from a measurement on the host instead, a quarter of
 * the time the worker needs for the object, and the object stays over it by that factor
 * whatever the speed of the host.
 */

// Daily since 1988 with COUNT: just below the steps a series is expanded for
// (MAX_EXPANSION_STEPS in src/icloud/ical.ts), and with COUNT ical.js walks every day from the
// start (alignedSeries does not move it). The guard bounds the cost of one series, so the
// object cannot be made slower than this and stay readable.
export const SLOW_RRULE_LINES = [
  'DTSTART:19880101T100000Z',
  'DTEND:19880101T110000Z',
  'RRULE:FREQ=DAILY;COUNT=13900',
];

export const SLOW_FROM_MS = Date.parse('2026-03-01');
export const SLOW_TO_MS = Date.parse('2026-04-01');

/** The slow object as a calendar, `extra` lines (SUMMARY and the like) go behind the series. */
export function slowCalendar(uid = 'slow-1', extra: string[] = []): string {
  return ics(uid, [...SLOW_RRULE_LINES, ...extra]);
}

/** The slow object must stay this many times over the limit. */
const FACTOR = 4;
/** Below this a timer on a loaded host is no reliable limit any more. */
const FLOOR_MS = 20;
/** Above this a test would wait longer than it needs to on a slow host. */
const CEILING_MS = 500;
const MEASURE_RUNS = 3;

let measured: Promise<number> | undefined;

/**
 * How long a fresh worker needs for the slow object, unbounded: the fastest of a few runs,
 * since a stall only makes a run longer and the limit must hold for the fast case.
 */
export function measureSlowMs(): Promise<number> {
  measured ??= (async () => {
    let best = Infinity;
    let spent = 0;
    for (let i = 0; i < MEASURE_RUNS && spent < 8_000; i++) {
      const runner = new IcalRunner({ taskTimeoutMs: 120_000 });
      const start = performance.now();
      try {
        await runner.run('expandEventText', slowCalendar(), SLOW_FROM_MS, SLOW_TO_MS, {
          cap: 10_000,
        });
      } finally {
        runner.close();
      }
      const took = performance.now() - start;
      spent += took;
      best = Math.min(best, took);
      // A closed runner gives its slot back a moment later, a test that counts slots must not
      // see it.
      for (let wait = 0; wait < 500 && icalWorkerUsage().active > 0; wait++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    return best;
  })();
  return measured;
}

/**
 * The task time limit for tests of the slow object: a quarter of its measured time, between
 * FLOOR_MS and CEILING_MS. Throws when the host reads the object so fast that even the floor
 * leaves no margin, instead of letting the tests fail at random.
 */
export async function slowLimitMs(): Promise<number> {
  const took = await measureSlowMs();
  const limit = Math.round(Math.min(CEILING_MS, Math.max(FLOOR_MS, took / FACTOR)));
  if (took < 1.5 * limit) {
    throw new Error(
      `The slow calendar object took only ${Math.round(took)} ms here, too fast for a time limit of ${limit} ms.`,
    );
  }
  return limit;
}

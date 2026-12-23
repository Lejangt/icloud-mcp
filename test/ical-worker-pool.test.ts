import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearRegisteredSecrets, isNotSent } from '../src/icloud/errors.js';
import { MAX_OBJECT_CHARS } from '../src/icloud/ical.js';
import {
  configureIcalWorker,
  IcalBusyError,
  IcalRunner,
  icalWorkerLimits,
  icalWorkerUsage,
  WORKER_RESOURCE_LIMITS,
} from '../src/icloud/ical-runner.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import { davSettings, ics, open, seed, textOf, type Session } from './helpers/dav-tools.js';
import { startMockDav, type MockDav } from './helpers/mock-dav.js';
import { SLOW_RRULE_LINES, slowLimitMs } from './helpers/slow-object.js';
import { until } from './helpers/timing.js';

/*
 * Every calendar read runs in a worker with its own heap. Without a bound
 * on their number, many calls at once start as many workers, each with up
 * to 288 MB heap.
 */

const ms = (iso: string) => Date.parse(iso);

function calendar(lines: string[]): string {
  return ics('pool-1', lines);
}

const plain = calendar(['DTSTART:20260101T100000Z', 'DTEND:20260101T110000Z', 'SUMMARY:Plain']);
const slow = calendar(SLOW_RRULE_LINES);

// How long a call may wait for a slot in the tests below: a quarter of the time the worker
// needs for the slow object on this host, so the hog still holds the slot when the wait ends.
let slotWaitMs = 0;
beforeAll(async () => {
  slotWaitMs = await slowLimitMs();
}, 120_000);

const runners: IcalRunner[] = [];
function runner(options: ConstructorParameters<typeof IcalRunner>[0] = {}): IcalRunner {
  const r = new IcalRunner(options);
  runners.push(r);
  return r;
}

async function settled(): Promise<void> {
  for (let i = 0; i < 100 && icalWorkerUsage().active > 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

let saved: ReturnType<typeof icalWorkerLimits>;
beforeEach(() => {
  saved = icalWorkerLimits();
});
afterEach(async () => {
  for (const r of runners.splice(0)) r.close();
  configureIcalWorker(saved);
  await settled();
});

describe('worker slots', () => {
  it('starts at most maxWorkers workers and refuses a call that waits too long', async () => {
    configureIcalWorker({ maxWorkers: 1, slotWaitMs });
    const hog = runner({ taskTimeoutMs: 10_000 });
    let hogDone = false;
    const busy = hog
      .run('expandEventText', slow, ms('2026-03-01'), ms('2026-04-01'), { cap: 10_000 })
      .catch((e: unknown) => e)
      .finally(() => (hogDone = true));
    // The hog holds the only slot while its slow task runs.
    await until(() => icalWorkerUsage().active === 1);
    const other = runner();
    const second = other.run('viewEvent', plain);
    await until(() => icalWorkerUsage().waiting === 1);
    expect(icalWorkerUsage()).toEqual({ active: 1, waiting: 1 });
    const began = Date.now();
    const err = await second.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IcalBusyError);
    expect(isNotSent(err)).toBe(true);
    expect((err as Error).message).toContain('Too many calendar reads');
    // Refused by slotWaitMs while the slot was still taken, not when it became free. The
    // bound only catches a wait that ignores slotWaitMs (10 s by default).
    expect(hogDone).toBe(false);
    expect(Date.now() - began).toBeLessThan(5_000);
    // The call is refused as a whole, later tasks fail at once instead of waiting again: they
    // never queue for a slot and fail while the slot is still taken.
    const third = other.run('viewEvent', plain).catch((e: unknown) => e);
    await new Promise((resolve) => setImmediate(resolve));
    expect(icalWorkerUsage().waiting).toBe(0);
    expect(await third).toBeInstanceOf(IcalBusyError);
    expect(hogDone).toBe(false);
    expect(icalWorkerUsage().active).toBe(1);

    hog.close();
    await busy;
    await settled();
    const after = runner();
    expect((await after.run('viewEvent', plain)).data.summary).toBe('Plain');
  }, 30_000);

  it('gives the slot of an idle worker to a waiting call at once', async () => {
    configureIcalWorker({ maxWorkers: 1, slotWaitMs: 60_000, idleMs: 600_000 });
    const first = runner();
    await first.run('viewEvent', plain);
    expect(icalWorkerUsage().active).toBe(1);
    const began = Date.now();
    const view = await runner().run('viewEvent', plain);
    expect(view.data.summary).toBe('Plain');
    // Not after idleMs (600 s), the idle worker ended when the second call asked. The bound
    // leaves room for a loaded host and stays far below idleMs.
    expect(Date.now() - began).toBeLessThan(30_000);
    // The first call goes on with a new worker once a slot is free again.
    const later = await first.run('viewEvent', plain);
    expect(later.data.summary).toBe('Plain');
  }, 90_000);

  it('serves many calls at once in turn without more than maxWorkers workers', async () => {
    configureIcalWorker({ maxWorkers: 2, slotWaitMs: 20_000 });
    let most = 0;
    const timer = setInterval(() => (most = Math.max(most, icalWorkerUsage().active)), 2);
    try {
      const views = await Promise.all(
        Array.from({ length: 8 }, () => runner().run('viewEvent', plain)),
      );
      expect(views.map((v) => v.data.summary)).toEqual(Array(8).fill('Plain'));
    } finally {
      clearInterval(timer);
    }
    expect(most).toBeLessThanOrEqual(2);
  }, 60_000);

  it('frees a waiting slot request when the call is cancelled', async () => {
    configureIcalWorker({ maxWorkers: 1, slotWaitMs: 10_000 });
    const hog = runner({ taskTimeoutMs: 10_000 });
    const busy = hog
      .run('expandEventText', slow, ms('2026-03-01'), ms('2026-04-01'), { cap: 10_000 })
      .catch((e: unknown) => e);
    await until(() => icalWorkerUsage().active === 1);
    const other = runner();
    const waiting = other.run('viewEvent', plain).catch((e: unknown) => e);
    await until(() => icalWorkerUsage().waiting === 1);
    other.close();
    const err = await waiting;
    expect((err as Error).message).toContain('The call has ended');
    expect(icalWorkerUsage().waiting).toBe(0);
    hog.close();
    await busy;
  }, 30_000);
});

describe('worker heap', () => {
  it('is far below the former 256 MB', () => {
    expect(WORKER_RESOURCE_LIMITS.maxOldGenerationSizeMb).toBeLessThanOrEqual(64);
    expect(WORKER_RESOURCE_LIMITS.maxYoungGenerationSizeMb).toBeLessThanOrEqual(16);
  });

  it('still reads and expands objects at the size limit', async () => {
    const r = runner({ taskTimeoutMs: 20_000 });
    // About 1 MiB of attendees, the most a single object may hold.
    const attendees: string[] = [];
    let size = 0;
    for (let i = 0; size < MAX_OBJECT_CHARS - 20_000; i++) {
      const line = `ATTENDEE;CN=Person ${i};PARTSTAT=ACCEPTED;ROLE=REQ-PARTICIPANT:mailto:p${i}@example.com`;
      attendees.push(line);
      size += line.length + 2;
    }
    const crowded = calendar([
      'DTSTART:20260101T090000Z',
      'DTEND:20260101T093000Z',
      'RRULE:FREQ=DAILY',
      'SUMMARY:Crowded',
      ...attendees,
    ]);
    expect(crowded.length).toBeLessThan(MAX_OBJECT_CHARS);
    const view = await r.run('viewEvent', crowded);
    expect(view.data.attendees.length).toBe(attendees.length);
    const listed = await r.run('expandEventText', crowded, ms('2026-01-01'), ms('2027-01-01'), {
      cap: 10_000,
    });
    expect(listed.occurrences).toHaveLength(365);
    expect(listed.bases).toHaveLength(1);

    // About 1 MiB of changed occurrences, each its own base.
    const overrides: string[] = [];
    size = 0;
    for (let day = 0; size < MAX_OBJECT_CHARS - 40_000; day++) {
      const d = new Date(Date.UTC(2026, 0, 1 + (day % 365)));
      const stamp = d.toISOString().slice(0, 10).replace(/-/g, '');
      if (day >= 365) break;
      const block = [
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:pool-1',
        'DTSTAMP:20260101T000000Z',
        `RECURRENCE-ID:${stamp}T090000Z`,
        `DTSTART:${stamp}T100000Z`,
        `DTEND:${stamp}T103000Z`,
        `SUMMARY:Moved ${day}`,
        `DESCRIPTION:${'d'.repeat(2_500)}`,
      ];
      overrides.push(...block);
      size += block.join('\r\n').length;
    }
    const moved = calendar([
      'DTSTART:20260101T090000Z',
      'DTEND:20260101T093000Z',
      'RRULE:FREQ=DAILY',
      'SUMMARY:Series',
      ...overrides,
    ]);
    expect(moved.length).toBeLessThan(MAX_OBJECT_CHARS);
    const expanded = await r.run('expandEventText', moved, ms('2026-01-01'), ms('2027-01-01'), {
      cap: 10_000,
    });
    expect(expanded.occurrences).toHaveLength(365);
    expect(expanded.bases.length).toBeGreaterThan(300);
  }, 60_000);
});

describe('a call that finds every slot in use', () => {
  let pki: TestPki;
  let dav: MockDav;
  const sessions: Session[] = [];

  beforeAll(async () => {
    pki = createTestPki();
    dav = await startMockDav(pki.leaf);
  });
  afterAll(async () => {
    await dav.close();
    pki.cleanup();
  });
  afterEach(async () => {
    for (const x of sessions.splice(0)) {
      await x.h.close();
      await x.registry.close();
    }
    clearRegisteredSecrets();
  });

  it('fails as a whole instead of listing every event as unreadable', async () => {
    seed(dav);
    configureIcalWorker({ maxWorkers: 1, slotWaitMs });
    const hog = runner({ taskTimeoutMs: 10_000 });
    const busy = hog
      .run('expandEventText', slow, ms('2026-03-01'), ms('2026-04-01'), { cap: 10_000 })
      .catch((e: unknown) => e);
    await until(() => icalWorkerUsage().active === 1);
    const x = await open(davSettings(dav, pki));
    sessions.push(x);
    const r = await x.call('icloud_event_list', { start: '2026-03-09', end: '2026-03-16' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('Too many calendar reads');
    hog.close();
    await busy;
  }, 30_000);
});

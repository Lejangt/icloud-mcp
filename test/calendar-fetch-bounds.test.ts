import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BROKEN_OBJECT_MS,
  BROKEN_OBJECTS_MAX,
  FETCH_BOUNDS,
  FetchBudget,
  type FetchLimits,
} from '../src/icloud/caldav.js';
import { clearRegisteredSecrets, ICloudError } from '../src/icloud/errors.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import {
  davSettings,
  ics,
  open,
  parseResult,
  seed,
  textOf,
  type Session,
} from './helpers/dav-tools.js';
import { CAL_HOME, startMockDav, type MockDav } from './helpers/mock-dav.js';
import { until } from './helpers/timing.js';

/*
 * The work of reading a calendar for a list is bounded: a calendar full of
 * objects whose calendar-multiget fails costs at most FETCH_BOUNDS requests
 * and time, a cancelled call sends no further request, and the account's own
 * events are still listed.
 */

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
beforeEach(() => {
  seed(dav);
  dav.calendars.clear();
  dav.failMultiget = undefined;
  dav.multigetDelayMs = undefined;
  dav.beforeRequest = undefined;
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const x of sessions.splice(0)) {
    await x.h.close();
    await x.registry.close();
  }
  clearRegisteredSecrets();
});

async function session(account: Record<string, unknown> = {}): Promise<Session> {
  const x = await open(
    davSettings(dav, pki, account, { limits: { maxOutputChars: 5_000_000 } } as never),
  );
  sessions.push(x);
  return x;
}

const uid = (n: number) => `D0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const event = (n: number, summary: string, organizer?: string) =>
  ics(uid(n), [
    'DTSTART:20260310T090000Z',
    'DTEND:20260310T100000Z',
    `SUMMARY:${summary}`,
    ...(organizer ? [`ORGANIZER:mailto:${organizer}`, 'ATTENDEE:mailto:lab@icloud.com'] : []),
  ]);

/** Puts `count` invitations whose calendar-multiget fails into a calendar, returns their paths. */
function brokenInvitations(calendar: string, count: number, first: number): Set<string> {
  const paths = new Set<string>();
  for (let i = 0; i < count; i++) {
    const href = dav.put(
      calendar,
      `a${String(i).padStart(5, '0')}.ics`,
      event(first + i, 'Inv', 'evil@example.com'),
    );
    paths.add(new URL(href).pathname);
  }
  return paths;
}

/** REPORTs sent to calendar collections: the queries and every calendar-multiget. */
const calendarReports = () => dav.calls('REPORT').filter((q) => q.url.startsWith(CAL_HOME));
const multigets = () => calendarReports().filter((q) => q.body.includes('calendar-multiget'));

type ListResult = {
  events: Array<{ summary: string }>;
  unreadable?: number;
  unreadableCalendars?: Array<{ calendarId: string }>;
};

describe('a list call over objects that fail', () => {
  it('stops at the request limit of a calendar and still lists the own events', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    const broken = brokenInvitations(work, 1600, 0);
    for (let i = 0; i < 10; i++) dav.put(work, `z${i}.ics`, event(5000 + i, `Own${i}`));
    dav.failMultiget = (paths) => paths.some((p) => broken.has(p));
    dav.requests.length = 0;
    const x = await session();
    const started = performance.now();
    const text = textOf(
      await x.call('icloud_event_list', { start: '2026-03-01', end: '2026-04-01' }),
    );
    const ms = performance.now() - started;
    const r = parseResult(text) as ListResult;
    expect(r.events.map((e) => e.summary).sort()).toEqual(
      Array.from({ length: 10 }, (_, k) => `Own${k}`),
    );
    expect(r.unreadable).toBe(1600);
    expect(r.unreadableCalendars).toBeUndefined();
    // Without the limit isolating all of them takes about two requests per invitation.
    expect(calendarReports().length).toBeLessThanOrEqual(FETCH_BOUNDS.calendarRequests);
    // The reasons are warnings of the safety report, next to the JSON.
    expect(text).toContain(
      `reading this calendar reached its limit of ${FETCH_BOUNDS.calendarRequests} requests`,
    );
    expect(ms).toBeLessThan(FETCH_BOUNDS.callMs);
  }, 60_000);

  it('stops at the request limit of the call and reports the calendars left', async () => {
    const names = ['Work', 'Family', 'New1', 'New2'];
    const broken = new Set<string>();
    names.forEach((name, k) => {
      const calendar = dav.addCalendar(name.toLowerCase(), { name });
      for (const p of brokenInvitations(calendar, 300, 1000 * k)) broken.add(p);
    });
    dav.failMultiget = (paths) => paths.some((p) => broken.has(p));
    dav.requests.length = 0;
    const x = await session();
    const text = textOf(
      // A short list of objects leaves room in the warnings for the calendar.
      await x.call('icloud_event_list', { start: '2026-03-01', end: '2026-04-01', limit: 10 }),
    );
    const r = parseResult(text) as ListResult;
    expect(calendarReports().length).toBeLessThanOrEqual(FETCH_BOUNDS.callRequests);
    expect(r.unreadableCalendars).toHaveLength(1);
    expect(text).toContain(
      `The calendar was not read, reading the calendars of this call reached its limit of ${FETCH_BOUNDS.callRequests} requests`,
    );
    expect(r.unreadable).toBe(900);
  }, 60_000);

  it('sends no further request once the call is cancelled', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    const broken = brokenInvitations(work, 1000, 0);
    const x = await session();
    let seen = 0;
    let atCancel: number | undefined;
    dav.failMultiget = (paths) => {
      seen++;
      if (seen === 20) {
        atCancel = seen;
        void x.h.notify('notifications/cancelled', {
          requestId: x.h.lastRequestId(),
          reason: 'test',
        });
      }
      return paths.some((p) => broken.has(p));
    };
    // A cancelled call gets no answer, the promise stays open.
    void x.call('icloud_event_list', { start: '2026-03-01', end: '2026-04-01' }).catch(() => {});
    await until(() => atCancel !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    // The request in flight when the cancellation arrived may still reach the server.
    expect(seen).toBeLessThanOrEqual(atCancel! + 1);
  }, 60_000);
});

async function client(x: Session) {
  return (await x.registry.get()).caldav();
}
const limits = (budget = new FetchBudget()): FetchLimits => ({
  maxResponseBytes: 10_000_000,
  maxObjectBytes: 1_000_000,
  budget,
});
const query = { component: 'VEVENT' as const };

describe('the budget of fetchObjects', () => {
  it('cancels a request that hangs at the deadline of the calendar', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    for (let i = 0; i < 5; i++) dav.put(work, `e${i}.ics`, event(i, `E${i}`));
    dav.multigetDelayMs = 10_000;
    dav.requests.length = 0;
    const x = await session();
    const c = await client(x);
    const started = performance.now();
    const got = await c.fetchObjects(
      work,
      query,
      limits(new FetchBudget({ bounds: { calendarMs: 300 } })),
    );
    const ms = performance.now() - started;
    expect(got.objects).toEqual([]);
    expect(got.failed).toHaveLength(5);
    expect(got.failed[0]!.reason).toContain('reading this calendar took more than 300 ms');
    expect(multigets()).toHaveLength(1);
    // Far below the delay of the server: the request was cancelled, not awaited.
    expect(ms).toBeLessThan(5_000);
  }, 30_000);

  it('applies the time of the call to every calendar after it', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    const family = dav.addCalendar('family', { name: 'Family' });
    dav.put(work, 'e.ics', event(1, 'E'));
    dav.put(family, 'f.ics', event(2, 'F'));
    dav.multigetDelayMs = 10_000;
    const x = await session();
    const c = await client(x);
    // Discovery first, so the 300 ms count only the reading of the calendar.
    await c.listCalendars();
    const budget = new FetchBudget({ bounds: { callMs: 300 } });
    const got = await c.fetchObjects(work, query, limits(budget));
    expect(got.failed.map((f) => f.reason)).toEqual([
      expect.stringContaining('reading the calendars of this call took more than 300 ms'),
    ]);
    await until(() => budget.leftMs() === 0);
    const before = calendarReports().length;
    const err = await c.fetchObjects(family, query, limits(budget)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ICloudError);
    expect((err as ICloudError).code).toBe('timeout');
    expect((err as Error).message).toContain('this call took more than 300 ms');
    expect(calendarReports().length).toBe(before);
  }, 30_000);

  it('ends a hanging request when the call is cancelled and sends nothing after it', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    for (let i = 0; i < 500; i++) dav.put(work, `e${i}.ics`, event(i, `E${i}`));
    dav.multigetDelayMs = 10_000;
    dav.requests.length = 0;
    const x = await session();
    const c = await client(x);
    const ac = new AbortController();
    const started = performance.now();
    const pending = c
      .fetchObjects(work, query, limits(new FetchBudget({ signal: ac.signal })))
      .catch((e: unknown) => e);
    await until(() => multigets().length === 1);
    ac.abort();
    const err = await pending;
    expect((err as Error).name).toBe('AbortError');
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(multigets()).toHaveLength(1);
    // A call cancelled before it starts sends nothing.
    const again = await c
      .fetchObjects(work, query, limits(new FetchBudget({ signal: ac.signal })))
      .catch((e: unknown) => e);
    expect((again as Error).name).toBe('AbortError');
    expect(multigets()).toHaveLength(1);
  }, 30_000);
});

describe('an error that is not about the objects', () => {
  /** 450 events: three batches of at most 200. */
  function threeBatches(): string {
    const work = dav.addCalendar('work', { name: 'Work' });
    for (let i = 0; i < 450; i++) dav.put(work, `e${i}.ics`, event(i, `E${i}`));
    dav.requests.length = 0;
    return work;
  }

  it('keeps what was read when a connection is lost and sends no further batch', async () => {
    const work = threeBatches();
    let seen = 0;
    dav.failMultiget = () => (++seen >= 2 ? 'drop' : false);
    const c = await client(await session());
    const got = await c.fetchObjects(work, query, limits());
    expect(got.objects).toHaveLength(200);
    expect(got.failed).toHaveLength(250);
    for (const f of got.failed) {
      expect(f.reason).toContain('not fetched, reading this calendar stopped at an error.');
    }
    expect(multigets()).toHaveLength(2);
    // Nothing failed alone, so the next call fetches everything.
    dav.failMultiget = undefined;
    expect((await c.fetchObjects(work, query, limits())).objects).toHaveLength(450);
  }, 30_000);

  it('keeps what was read when a batch times out', async () => {
    const work = threeBatches();
    dav.failMultiget = () => {
      // The first batch is answered, every later one hangs.
      dav.multigetDelayMs = 20_000;
      return false;
    };
    const c = await client(await session({ timeoutSeconds: 2 }));
    const got = await c.fetchObjects(work, query, limits());
    expect(got.objects).toHaveLength(200);
    expect(got.failed).toHaveLength(250);
    expect(got.failed[0]!.reason).toContain('timed out after 2000 ms');
    expect(multigets()).toHaveLength(2);
  }, 30_000);

  it.each([
    [401, 'auth'],
    [429, 'rate-limited'],
  ])(
    'ends the call at HTTP %i',
    async (status, code) => {
      const work = threeBatches();
      let seen = 0;
      dav.failMultiget = () => (++seen >= 2 ? status : false);
      const c = await client(await session());
      const err = await c.fetchObjects(work, query, limits()).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ICloudError);
      expect((err as ICloudError).code).toBe(code);
      expect(multigets()).toHaveLength(2);
    },
    30_000,
  );
});

describe('objects that failed alone', () => {
  /** Five events, the multiget of `e2.ics` fails. Returns the calendar and that path. */
  function oneBroken(): { work: string; path: string } {
    const work = dav.addCalendar('work', { name: 'Work' });
    for (let i = 0; i < 5; i++) dav.put(work, `e${i}.ics`, event(i, `E${i}`));
    const path = new URL('e2.ics', new URL(work, dav.url)).pathname;
    dav.failMultiget = (paths) => paths.includes(path);
    return { work, path };
  }

  it('are left out of the next call and reported with the same reason', async () => {
    const { work, path } = oneBroken();
    const c = await client(await session());
    const first = await c.fetchObjects(work, query, limits());
    expect(first.objects).toHaveLength(4);
    expect(first.failed.map((f) => new URL(f.id).pathname)).toEqual([path]);
    dav.requests.length = 0;
    const second = await c.fetchObjects(work, query, limits());
    expect(second.objects).toHaveLength(4);
    expect(second.failed).toEqual(first.failed);
    // One batch without the broken object, nothing to split.
    expect(multigets()).toHaveLength(1);
    expect(multigets()[0]!.body).not.toContain(path);
  }, 30_000);

  it('are fetched again once their ETag changes', async () => {
    const { work, path } = oneBroken();
    const c = await client(await session());
    await c.fetchObjects(work, query, limits());
    dav.failMultiget = undefined;
    expect((await c.fetchObjects(work, query, limits())).failed).toHaveLength(1);
    dav.touch(path);
    const got = await c.fetchObjects(work, query, limits());
    expect(got.failed).toEqual([]);
    expect(got.objects).toHaveLength(5);
  }, 30_000);

  it('are fetched again after BROKEN_OBJECT_MS', async () => {
    const { work } = oneBroken();
    const c = await client(await session());
    await c.fetchObjects(work, query, limits());
    dav.failMultiget = undefined;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => now() + BROKEN_OBJECT_MS);
    const got = await c.fetchObjects(work, query, limits());
    expect(got.failed).toEqual([]);
    expect(got.objects).toHaveLength(5);
  }, 30_000);

  it('do not include objects left over by the budget or refused during an outage', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    for (let i = 0; i < 5; i++) dav.put(work, `e${i}.ics`, event(i, `E${i}`));
    const c = await client(await session());
    // The query, the batch and one half: no request gets down to a single object.
    dav.failMultiget = () => true;
    const cut = await c.fetchObjects(
      work,
      query,
      limits(new FetchBudget({ bounds: { calendarRequests: 3 } })),
    );
    expect(cut.failed).toHaveLength(5);
    // Every object fails alone, but with the answer of a service that is down.
    dav.failMultiget = () => 503;
    expect((await c.fetchObjects(work, query, limits())).failed).toHaveLength(5);
    dav.failMultiget = undefined;
    const got = await c.fetchObjects(work, query, limits());
    expect(got.failed).toEqual([]);
    expect(got.objects).toHaveLength(5);
  }, 30_000);

  it('let repeated calls read every own event between many broken invitations', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    const broken = new Set<string>();
    // Every eleventh object fails, so every batch and nearly every half of it does.
    for (let i = 0; i < 1100; i++) {
      const bad = i % 11 === 5;
      const href = dav.put(
        work,
        `m${String(i).padStart(5, '0')}.ics`,
        bad ? event(i, 'Inv', 'evil@example.com') : event(i, `Own${i}`),
      );
      if (bad) broken.add(new URL(href).pathname);
    }
    dav.failMultiget = (paths) => paths.some((p) => broken.has(p));
    const c = await client(await session());
    const read: number[] = [];
    while (read.length < 10 && read.at(-1) !== 1000) {
      dav.requests.length = 0;
      const got = await c.fetchObjects(work, query, limits());
      expect(calendarReports().length).toBeLessThanOrEqual(FETCH_BOUNDS.calendarRequests);
      expect(got.objects.length + got.failed.length).toBe(1100);
      read.push(got.objects.length);
    }
    expect(read[0]).toBeGreaterThan(100);
    expect(read.at(-1)).toBe(1000);
  }, 60_000);

  it('are remembered up to BROKEN_OBJECTS_MAX, the oldest dropped first', async () => {
    const c = (await client(await session())) as unknown as {
      rememberBroken(id: string, etag: string, reason: string): void;
      knownBroken(id: string, etag: string): string | undefined;
    };
    for (let i = 0; i < BROKEN_OBJECTS_MAX; i++) c.rememberBroken(`o${i}`, 'e', 'r');
    c.rememberBroken('o0', 'e', 'again');
    c.rememberBroken('new', 'e', 'r');
    expect(c.knownBroken('o0', 'e')).toBe('again');
    expect(c.knownBroken('o1', 'e')).toBeUndefined();
    expect(c.knownBroken('o2', 'e')).toBe('r');
    expect(c.knownBroken('new', 'e')).toBe('r');
  });
});

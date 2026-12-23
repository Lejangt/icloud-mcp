import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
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
import { startMockDav, type MockDav } from './helpers/mock-dav.js';

/*
 * Reading the objects of a calendar for a list: dates and floating times
 * in the zone of the call, and objects fetched in batches, so one large
 * object of someone else does not make the whole calendar unreadable.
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
});
afterEach(async () => {
  for (const x of sessions.splice(0)) {
    await x.h.close();
    await x.registry.close();
  }
  clearRegisteredSecrets();
});

async function session(limits: Record<string, number> = {}): Promise<Session> {
  const x = await open(
    davSettings(dav, pki, {}, Object.keys(limits).length > 0 ? ({ limits } as never) : {}),
    {},
  );
  sessions.push(x);
  return x;
}

const uid = (n: number) => `C0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('dates and floating times', () => {
  it('are read in the zone of the call for free/busy and the event list', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    dav.put(
      work,
      'a.ics',
      ics(uid(1), ['DTSTART;VALUE=DATE:20260310', 'DTEND;VALUE=DATE:20260311', 'SUMMARY:Off']),
    );
    dav.put(
      work,
      'b.ics',
      ics(uid(2), ['DTSTART:20260312T090000', 'DTEND:20260312T100000', 'SUMMARY:Floating']),
    );
    dav.put(
      work,
      'c.ics',
      ics(uid(3), ['DTSTART:20260312T233000', 'DTEND:20260312T234500', 'SUMMARY:Late']),
    );
    const x = await session();
    const busy = parseResult(
      textOf(
        await x.call('icloud_freebusy', {
          start: '2026-03-10',
          end: '2026-03-13',
          timeZone: 'Europe/Berlin',
        }),
      ),
    ) as { busy: Array<{ start: string; end: string }> };
    expect(busy.busy).toEqual([
      { start: '2026-03-10T00:00:00+01:00', end: '2026-03-11T00:00:00+01:00' },
      { start: '2026-03-12T09:00:00+01:00', end: '2026-03-12T10:00:00+01:00' },
      { start: '2026-03-12T23:30:00+01:00', end: '2026-03-12T23:45:00+01:00' },
    ]);
    // 23:30 on 12 March in Berlin is not on 13 March, also when 23:30 UTC would be.
    const list = parseResult(
      textOf(
        await x.call('icloud_event_list', {
          start: '2026-03-13T00:00:00',
          end: '2026-03-14T00:00:00',
          timeZone: 'Europe/Berlin',
        }),
      ),
    ) as { events: Array<{ summary: string }> };
    expect(list.events.map((e) => e.summary)).toEqual([]);
    // Shortly after midnight in Tokyo is still the day before in UTC.
    const tokyo = parseResult(
      textOf(
        await x.call('icloud_event_list', {
          start: '2026-03-10',
          end: '2026-03-11',
          timeZone: 'Asia/Tokyo',
        }),
      ),
    ) as { events: Array<{ summary: string }> };
    expect(tokyo.events.map((e) => e.summary)).toEqual(['Off']);
  });

  it('give the due time of reminders in the zone of the call', async () => {
    const tasks = dav.addCalendar('reminders', { name: 'Reminders', components: ['VTODO'] });
    const todo = (n: number, due: string, summary: string) =>
      ics(uid(n), [due, `SUMMARY:${summary}`], 'VTODO');
    dav.put(tasks, 'd.ics', todo(4, 'DUE;VALUE=DATE:20260310', 'DateDue'));
    dav.put(tasks, 'e.ics', todo(5, 'DUE:20260310T003000', 'FloatingDue'));
    const x = await session();
    const r = parseResult(
      textOf(
        await x.call('icloud_reminder_list', {
          dueBefore: '2026-03-10T00:15:00',
          timeZone: 'Europe/Berlin',
        }),
      ),
    ) as { reminders: Array<{ summary: string }> };
    // Midnight of 10 March in Berlin is before 00:15, 00:30 floating is not.
    expect(r.reminders.map((t) => t.summary)).toEqual(['DateDue']);
  });
});

describe('fetching the objects of a calendar', () => {
  const big = (n: number, summary: string, chars: number, filler = 'y') =>
    ics(uid(n), [
      'DTSTART:20260311T090000Z',
      'DTEND:20260311T100000Z',
      `SUMMARY:${summary}`,
      'ORGANIZER:mailto:other@example.com',
      'ATTENDEE:mailto:lab@icloud.com',
      `DESCRIPTION:${filler.repeat(chars)}`,
    ]);

  it('reads the own events next to large invitations that together exceed maxResponseBytes', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    dav.put(
      work,
      'own.ics',
      ics(uid(10), ['DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', 'SUMMARY:MyOwn']),
    );
    for (let i = 0; i < 3; i++) dav.put(work, `inv${i}.ics`, big(11 + i, 'Invite', 400_000));
    const x = await session({ maxResponseBytes: 1_000_000 });
    const r = parseResult(
      textOf(await x.call('icloud_event_list', { start: '2026-03-01', end: '2026-04-01' })),
    ) as { events: Array<{ summary: string }>; unreadableCalendars?: unknown[] };
    expect(r.unreadableCalendars).toBeUndefined();
    expect(r.events.map((e) => e.summary)).toEqual(['MyOwn', 'Invite', 'Invite', 'Invite']);
  });

  it('reports a single object over the limit and splits a batch that fails', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    dav.put(
      work,
      'own.ics',
      ics(uid(20), ['DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', 'SUMMARY:MyOwn']),
    );
    // Larger than the limit on its own: reported without fetching it.
    const huge = dav.put(work, 'huge.ics', big(21, 'Huge', 1_200_000));
    // Escaped five times their size in XML, each batch stays below the limit even then.
    for (let i = 0; i < 3; i++) dav.put(work, `amp${i}.ics`, big(22 + i, 'Amp', 150_000, '&'));
    dav.requests.length = 0;
    const x = await session({ maxResponseBytes: 1_000_000 });
    const r = parseResult(
      textOf(await x.call('icloud_event_list', { start: '2026-03-01', end: '2026-04-01' })),
    ) as {
      events: Array<{ summary: string }>;
      unreadableEvents?: Array<{ id: string }>;
      unreadableCalendars?: unknown[];
    };
    expect(r.unreadableCalendars).toBeUndefined();
    expect(r.events.map((e) => e.summary)).toEqual(['MyOwn', 'Amp', 'Amp', 'Amp']);
    expect(r.unreadableEvents?.map((u) => u.id)).toEqual([huge]);
    // The query and the batches, no more.
    const reports = dav.calls('REPORT').filter((q) => q.url.includes('/work/'));
    expect(reports.length).toBeLessThanOrEqual(8);
    expect(reports.filter((q) => q.body.includes('calendar-data'))).toHaveLength(
      reports.length - 1,
    );
  });

  it('reads the reminders of a list next to a task over the limit', async () => {
    const tasks = dav.addCalendar('reminders', { name: 'Reminders', components: ['VTODO'] });
    dav.put(tasks, 'a.ics', ics(uid(30), ['SUMMARY:Small'], 'VTODO'));
    const huge = dav.put(
      tasks,
      'b.ics',
      ics(uid(31), ['SUMMARY:Huge', `DESCRIPTION:${'z'.repeat(1_200_000)}`], 'VTODO'),
    );
    const x = await session({ maxResponseBytes: 1_000_000 });
    const r = parseResult(textOf(await x.call('icloud_reminder_list', {}))) as {
      reminders: Array<{ summary: string }>;
      unreadableReminders?: Array<{ id: string }>;
      unreadableLists?: unknown[];
    };
    expect(r.unreadableLists).toBeUndefined();
    expect(r.reminders.map((t) => t.summary)).toEqual(['Small']);
    expect(r.unreadableReminders?.map((u) => u.id)).toEqual([huge]);
  });

  it('keeps the own events readable among many invitations escaped five times their size', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    const own = (n: number, name: string, summary: string) =>
      dav.put(
        work,
        name,
        ics(uid(n), ['DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', `SUMMARY:${summary}`]),
      );
    for (let i = 0; i < 24; i++) {
      if (i === 14) own(40, 'own.ics', 'MyOwnMid');
      dav.put(work, `inv${String(i).padStart(2, '0')}.ics`, big(41 + i, 'Inv', 24_000, '&'));
    }
    own(39, 'zown.ics', 'MyOwn');
    const x = await session({ maxResponseBytes: 200_000, maxOutputChars: 5_000_000 });
    const r = parseResult(
      textOf(await x.call('icloud_event_list', { start: '2026-03-01', end: '2026-04-01' })),
    ) as { events: Array<{ summary: string }>; unreadableEvents?: unknown[] };
    expect(r.unreadableEvents).toBeUndefined();
    const summaries = r.events.map((e) => e.summary);
    expect(summaries.filter((e) => e === 'Inv')).toHaveLength(24);
    expect(summaries).toEqual(expect.arrayContaining(['MyOwn', 'MyOwnMid']));
  }, 60_000);

  it('splits failing batches down to the broken objects, at most two requests per object', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    const broken = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const path = new URL(
        dav.put(
          work,
          `obj${String(i).padStart(2, '0')}.ics`,
          i % 2 === 0
            ? ics(uid(100 + i), [
                'DTSTART:20260310T090000Z',
                'DTEND:20260310T100000Z',
                `SUMMARY:Own${i}`,
              ])
            : big(100 + i, 'Broken', 10, 'y'),
        ),
      ).pathname;
      if (i % 2 === 1) broken.add(path);
    }
    // Every batch with one of the broken invitations fails, as a server error for them would.
    dav.failMultiget = (paths) => paths.some((p) => broken.has(p));
    const x = await session();
    const r = parseResult(
      textOf(await x.call('icloud_event_list', { start: '2026-03-01', end: '2026-04-01' })),
    ) as {
      events: Array<{ summary: string }>;
      unreadableEvents?: Array<{ id: string }>;
      unreadableCalendars?: unknown[];
    };
    expect(r.unreadableCalendars).toBeUndefined();
    expect(r.events.map((e) => e.summary).sort()).toEqual(
      Array.from({ length: 20 }, (_, k) => `Own${2 * k}`).sort(),
    );
    expect(r.unreadableEvents?.map((u) => new URL(u.id).pathname).sort()).toEqual(
      [...broken].sort(),
    );
    // The query, the batch and at most two requests per object for its halves.
    expect(dav.calls('REPORT').filter((q) => q.url.includes('/work/')).length).toBeLessThanOrEqual(
      1 + 1 + 2 * 40,
    );
  }, 60_000);

  it('reads the own events behind any number of invitations that fail', async () => {
    const work = dav.addCalendar('work', { name: 'Work' });
    const broken = new Set<string>();
    for (let i = 0; i < 160; i++) {
      const href = dav.put(
        work,
        `a${String(i).padStart(3, '0')}.ics`,
        ics(uid(1000 + i), [
          'DTSTART:20260310T090000Z',
          'DTEND:20260310T100000Z',
          'SUMMARY:Inv',
          'ORGANIZER:mailto:evil@example.com',
          'ATTENDEE:mailto:lab@icloud.com',
        ]),
      );
      broken.add(new URL(href).pathname);
    }
    for (let i = 0; i < 10; i++) {
      dav.put(
        work,
        `z${i}.ics`,
        ics(uid(5000 + i), [
          'DTSTART:20260310T090000Z',
          'DTEND:20260310T100000Z',
          `SUMMARY:Own${i}`,
        ]),
      );
    }
    dav.failMultiget = (paths) => paths.some((p) => broken.has(p));
    const x = await session();
    const r = parseResult(
      textOf(await x.call('icloud_event_list', { start: '2026-03-01', end: '2026-04-01' })),
    ) as { events: Array<{ summary: string }>; unreadableEvents?: unknown[] };
    expect(r.events.map((e) => e.summary).sort()).toEqual(
      Array.from({ length: 10 }, (_, k) => `Own${k}`),
    );
    expect(r.unreadableEvents).toHaveLength(160);
    expect(dav.calls('REPORT').filter((q) => q.url.includes('/work/')).length).toBeLessThanOrEqual(
      1 + 1 + 2 * 170,
    );
  }, 60_000);
});

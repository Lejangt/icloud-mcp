import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAccountRegistry, type ClosableAccountRegistry } from '../src/icloud/accounts.js';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import { calendarReadTools } from '../src/tools/calendar-read.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import {
  davSettings,
  ics,
  isEnveloped,
  open,
  PASSWORD_ENV,
  seed,
  textOf,
  type Seeded,
  type Session,
} from './helpers/dav-tools.js';
import { FAKE_PASSWORD, fakeContext } from './helpers/fixtures.js';
import { startMockDav, type MockDav } from './helpers/mock-dav.js';

let pki: TestPki;
let dav: MockDav;
let s: Seeded;
const sessions: Session[] = [];
const registries: ClosableAccountRegistry[] = [];

beforeAll(async () => {
  pki = createTestPki();
  dav = await startMockDav(pki.leaf);
});
afterAll(async () => {
  await dav.close();
  pki.cleanup();
});
beforeEach(() => {
  s = seed(dav);
});
afterEach(async () => {
  for (const x of sessions.splice(0)) {
    await x.h.close();
    await x.registry.close();
  }
  for (const r of registries.splice(0)) await r.close();
  clearRegisteredSecrets();
});

async function session(
  account: Record<string, unknown> = {},
  limits: Record<string, number> = {},
): Promise<Session> {
  const extra = Object.keys(limits).length > 0 ? ({ limits } as never) : {};
  const x = await open(davSettings(dav, pki, account, extra));
  sessions.push(x);
  return x;
}

/** Runs the handler of a tool directly, to give it a signal the test controls. */
async function direct(name: string, args: Record<string, unknown>, signal: AbortSignal) {
  const tool = calendarReadTools.find((t) => t.name === name)!;
  const settings = davSettings(dav, pki);
  const registry = createAccountRegistry(settings, { env: { [PASSWORD_ENV]: FAKE_PASSWORD } });
  registries.push(registry);
  const account = await registry.get('lab');
  return tool.handler(args as never, fakeContext(settings, { account, signal }));
}

async function failure(x: Session, name: string, args: Record<string, unknown>): Promise<string> {
  const r = await x.call(name, args);
  expect(r.isError, `${name} should fail`).toBe(true);
  return textOf(r);
}

const DAY = 86_400_000;
/** iCalendar UTC time of an instant. */
const stamp = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
/** A time at 10:00 UTC, `days` days from today. */
const at = (days: number, hour = 10) => {
  const d = new Date(Date.now() + days * DAY);
  d.setUTCHours(hour, 0, 0, 0);
  return d.getTime();
};

const march = { start: '2026-03-09', end: '2026-03-16' };

interface Ev {
  id: string;
  summary: string;
  start: string;
  end: string;
  calendarId: string;
  matchingOccurrences?: number;
}

describe('icloud_event_search', () => {
  it('finds events by title, attendee and notes, ignoring case, as untrusted data', async () => {
    const x = await session();
    const r = await x.call('icloud_event_search', { query: 'STANDUP', ...march });
    expect(isEnveloped(textOf(r))).toBe(true);
    const byTitle = (await x.data('icloud_event_search', {
      query: 'standup',
      ...march,
    })) as unknown as {
      events: Ev[];
    };
    expect(byTitle.events.map((e) => e.summary)).toEqual(['Standup']);
    const byAttendee = (await x.data('icloud_event_search', {
      query: 'Anna@Example.com',
      ...march,
    })) as unknown as { events: Ev[] };
    expect(byAttendee.events.map((e) => e.summary)).toEqual(['Planning']);
    const byOrganizer = (await x.data('icloud_event_search', {
      query: 'boss@',
      ...march,
    })) as unknown as {
      events: Ev[];
    };
    expect(byOrganizer.events.map((e) => e.summary).sort()).toEqual(['Offsite', 'Party']);
    dav.put(
      s.work,
      'notes.ics',
      ics('5EED0000-0000-4000-8000-0000000000A1', [
        'DTSTART:20260312T080000Z',
        'DTEND:20260312T090000Z',
        'SUMMARY:Checkup',
        'LOCATION:Praxis am Markt',
        'DESCRIPTION:Bring the insurance card',
      ]),
    );
    for (const q of ['praxis', 'INSURANCE CARD']) {
      const found = (await x.data('icloud_event_search', { query: q, ...march })) as unknown as {
        events: Ev[];
      };
      expect(found.events.map((e) => e.summary)).toEqual(['Checkup']);
    }
  });

  it('lists a series once with the next occurrence and the number of matches', async () => {
    dav.put(
      s.work,
      'daily.ics',
      ics('5EED0000-0000-4000-8000-0000000000A2', [
        `DTSTART:${stamp(at(2))}`,
        `DTEND:${stamp(at(2, 11))}`,
        'RRULE:FREQ=DAILY;COUNT=5',
        'SUMMARY:Zebra sync',
      ]),
    );
    const x = await session();
    const r = (await x.data('icloud_event_search', { query: 'zebra' })) as unknown as {
      events: Ev[];
    };
    expect(r.events).toHaveLength(1);
    expect(r.events[0]!.matchingOccurrences).toBe(5);
    expect(r.events[0]!.start).toBe(new Date(at(2)).toISOString().replace('.000Z', 'Z'));
  });

  it('shows upcoming events first and past ones after them', async () => {
    dav.put(
      s.work,
      'soon.ics',
      ics('5EED0000-0000-4000-8000-0000000000A3', [
        `DTSTART:${stamp(at(3))}`,
        `DTEND:${stamp(at(3, 11))}`,
        'SUMMARY:Quokka later',
      ]),
    );
    dav.put(
      s.work,
      'sooner.ics',
      ics('5EED0000-0000-4000-8000-0000000000A4', [
        `DTSTART:${stamp(at(1))}`,
        `DTEND:${stamp(at(1, 11))}`,
        'SUMMARY:Quokka sooner',
      ]),
    );
    dav.put(
      s.work,
      'old.ics',
      ics('5EED0000-0000-4000-8000-0000000000A5', [
        `DTSTART:${stamp(at(-5))}`,
        `DTEND:${stamp(at(-5, 11))}`,
        'SUMMARY:Quokka old',
      ]),
    );
    dav.put(
      s.work,
      'older.ics',
      ics('5EED0000-0000-4000-8000-0000000000A6', [
        `DTSTART:${stamp(at(-9))}`,
        `DTEND:${stamp(at(-9, 11))}`,
        'SUMMARY:Quokka older',
      ]),
    );
    const x = await session();
    const r = (await x.data('icloud_event_search', { query: 'quokka' })) as unknown as {
      events: Ev[];
    };
    expect(r.events.map((e) => e.summary)).toEqual([
      'Quokka sooner',
      'Quokka later',
      'Quokka old',
      'Quokka older',
    ]);
  });

  it('never shows an event of a calendar outside calendars.read, not even by id', async () => {
    const x = await session();
    const all = await x.call('icloud_event_search', { query: 'secret', ...march });
    expect(textOf(all)).not.toContain('Secret');
    expect(textOf(all)).not.toContain(s.privateCal);
    expect(textOf(all)).not.toContain(s.secret);
    const hidden = await failure(x, 'icloud_event_search', {
      query: 'secret',
      calendarIds: [s.privateCal],
    });
    const unknown = await failure(x, 'icloud_event_search', {
      query: 'secret',
      calendarIds: [`${dav.url}/123/calendars/nope/`],
    });
    expect(hidden).toContain('No calendar with this id is visible');
    expect(hidden).toBe(unknown);
    expect(hidden).not.toContain('Private');
    // Only readable calendars were asked for events.
    expect(dav.calls('REPORT', s.privateCal)).toHaveLength(0);
  });

  it('refuses an empty query, an end before the start and a range over three years', async () => {
    const x = await session();
    expect(await failure(x, 'icloud_event_search', { query: '   ' })).toContain(
      'must not be empty',
    );
    expect(
      await failure(x, 'icloud_event_search', {
        query: 'a',
        start: '2026-03-10',
        end: '2026-03-09',
      }),
    ).toContain('end must be after start');
    expect(
      await failure(x, 'icloud_event_search', {
        query: 'a',
        start: '2020-01-01',
        end: '2023-06-01',
      }),
    ).toContain('at most 1098 days');
    // Three years are fine.
    const ok = await x.call('icloud_event_search', {
      query: 'standup',
      start: '2024-03-10',
      end: '2027-03-10',
    });
    expect(ok.isError).toBeUndefined();
  });

  it('cuts the list at limit and says so', async () => {
    const x = await session();
    const r = (await x.data('icloud_event_search', {
      query: 'a',
      ...march,
      limit: 2,
    })) as unknown as {
      events: Ev[];
      truncated?: boolean;
    };
    expect(r.events).toHaveLength(2);
    expect(r.truncated).toBe(true);
  });

  it('stops when the call is cancelled', async () => {
    const early = new AbortController();
    early.abort();
    await expect(
      direct('icloud_event_search', { query: 'a', ...march }, early.signal),
    ).rejects.toThrow();
    const late = new AbortController();
    dav.beforeRequest = (method) => {
      if (method === 'REPORT') late.abort();
    };
    await expect(
      direct('icloud_event_search', { query: 'a', ...march }, late.signal),
    ).rejects.toThrow();
  });
});

describe('icloud_invitation_list', () => {
  const invite = (uid: string, partstat: string, whenMs: number, extra: string[] = []) =>
    ics(uid, [
      `DTSTART:${stamp(whenMs)}`,
      `DTEND:${stamp(whenMs + 3_600_000)}`,
      'ORGANIZER:mailto:boss@example.com',
      `ATTENDEE;PARTSTAT=${partstat};RSVP=TRUE:mailto:lab@icloud.com`,
      'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:carol@example.com',
      ...extra,
    ]);

  it('lists only events the account has not answered, series once, as untrusted data', async () => {
    dav.put(
      s.work,
      'i1.ics',
      invite('5EED0000-0000-4000-8000-0000000000B1', 'NEEDS-ACTION', at(3), ['SUMMARY:Open one']),
    );
    dav.put(
      s.work,
      'i2.ics',
      invite('5EED0000-0000-4000-8000-0000000000B2', 'ACCEPTED', at(4), ['SUMMARY:Accepted']),
    );
    dav.put(
      s.work,
      'i3.ics',
      invite('5EED0000-0000-4000-8000-0000000000B3', 'DECLINED', at(5), ['SUMMARY:Declined']),
    );
    dav.put(
      s.work,
      'i4.ics',
      invite('5EED0000-0000-4000-8000-0000000000B4', 'TENTATIVE', at(6), ['SUMMARY:Tentative']),
    );
    dav.put(
      s.work,
      'i5.ics',
      invite('5EED0000-0000-4000-8000-0000000000B5', 'NEEDS-ACTION', at(7), [
        'SUMMARY:Open series',
        'RRULE:FREQ=DAILY;COUNT=4',
      ]),
    );
    dav.put(
      s.work,
      'i6.ics',
      invite('5EED0000-0000-4000-8000-0000000000B6', 'NEEDS-ACTION', at(8), [
        'SUMMARY:Cancelled one',
        'STATUS:CANCELLED',
      ]),
    );
    dav.put(
      s.work,
      'i7.ics',
      invite('5EED0000-0000-4000-8000-0000000000B7', 'NEEDS-ACTION', at(-4), ['SUMMARY:Past']),
    );
    dav.put(
      s.work,
      'i8.ics',
      invite('5EED0000-0000-4000-8000-0000000000B8', 'NEEDS-ACTION', at(60), ['SUMMARY:Far away']),
    );
    const x = await session();
    const raw = await x.call('icloud_invitation_list', { days: 30 });
    expect(isEnveloped(textOf(raw))).toBe(true);
    const r = (await x.data('icloud_invitation_list', { days: 30 })) as unknown as { events: Ev[] };
    expect(r.events.map((e) => e.summary)).toEqual(['Open one', 'Open series']);
    const all = (await x.data('icloud_invitation_list', {})) as unknown as { events: Ev[] };
    expect(all.events.map((e) => e.summary)).toEqual(['Open one', 'Open series', 'Far away']);
  });

  it('never lists an invitation of a calendar outside calendars.read', async () => {
    dav.put(
      s.privateCal,
      'hidden-invite.ics',
      invite('5EED0000-0000-4000-8000-0000000000B9', 'NEEDS-ACTION', at(3), [
        'SUMMARY:Hidden invite',
      ]),
    );
    const x = await session();
    const r = await x.call('icloud_invitation_list', {});
    expect(textOf(r)).not.toContain('Hidden invite');
    expect(textOf(r)).not.toContain(s.privateCal);
    expect(dav.calls('REPORT', s.privateCal)).toHaveLength(0);
    const refused = await failure(x, 'icloud_invitation_list', { calendarIds: [s.privateCal] });
    expect(refused).toContain('No calendar with this id is visible');
  });

  it('cuts the list at limit, refuses days over a year and stops when cancelled', async () => {
    dav.put(
      s.work,
      'l1.ics',
      invite('5EED0000-0000-4000-8000-0000000000C1', 'NEEDS-ACTION', at(2), ['SUMMARY:One']),
    );
    dav.put(
      s.work,
      'l2.ics',
      invite('5EED0000-0000-4000-8000-0000000000C2', 'NEEDS-ACTION', at(3), ['SUMMARY:Two']),
    );
    const x = await session();
    const r = (await x.data('icloud_invitation_list', { limit: 1 })) as unknown as {
      events: Ev[];
      truncated?: boolean;
    };
    expect(r.events).toHaveLength(1);
    expect(r.truncated).toBe(true);
    const over = await x.call('icloud_invitation_list', { days: 400 });
    expect(over.isError).toBe(true);
    const early = new AbortController();
    early.abort();
    await expect(direct('icloud_invitation_list', {}, early.signal)).rejects.toThrow();
  });
});

describe('icloud_free_slots', () => {
  const day = {
    start: '2026-03-10',
    end: '2026-03-11',
    timeZone: 'UTC',
    dayStart: '08:00',
    dayEnd: '21:00',
  };
  type Slot = { start: string; end: string; minutes: number };

  it('returns the gaps of the day window, as plain times without an untrusted envelope', async () => {
    const x = await session();
    const raw = await x.call('icloud_free_slots', { ...day, minMinutes: 60 });
    expect(isEnveloped(textOf(raw))).toBe(false);
    const r = (await x.data('icloud_free_slots', { ...day, minMinutes: 60 })) as unknown as {
      slots: Slot[];
    };
    // Standup 09:00 to 09:30 and Family dinner 19:00 to 20:00 block, Focus is marked free and
    // the Secret event of the calendar outside calendars.read does not block at all.
    expect(r.slots).toEqual([
      { start: '2026-03-10T08:00:00Z', end: '2026-03-10T09:00:00Z', minutes: 60 },
      { start: '2026-03-10T09:30:00Z', end: '2026-03-10T19:00:00Z', minutes: 570 },
      { start: '2026-03-10T20:00:00Z', end: '2026-03-10T21:00:00Z', minutes: 60 },
    ]);
    expect(JSON.stringify(r)).not.toContain('Standup');
    const shorter = (await x.data('icloud_free_slots', { ...day, minMinutes: 61 })) as unknown as {
      slots: Slot[];
    };
    expect(shorter.slots).toHaveLength(1);
  });

  it('keeps the buffer around busy events and counts events just outside the range', async () => {
    const x = await session();
    const r = (await x.data('icloud_free_slots', { ...day, bufferMinutes: 30 })) as unknown as {
      slots: Slot[];
    };
    expect(r.slots.map((v) => [v.start.slice(11, 16), v.end.slice(11, 16)])).toEqual([
      ['08:00', '08:30'],
      ['10:00', '18:30'],
      ['20:30', '21:00'],
    ]);
    // The Standup ends at 09:30, the range starts at 09:40: only the buffer reaches into it.
    const edge = (await x.data('icloud_free_slots', {
      start: '2026-03-10T09:40:00Z',
      end: '2026-03-10T12:00:00Z',
      bufferMinutes: 30,
    })) as unknown as { slots: Slot[] };
    expect(edge.slots).toEqual([
      { start: '2026-03-10T10:00:00Z', end: '2026-03-10T12:00:00Z', minutes: 120 },
    ]);
  });

  it('limits the weekdays', async () => {
    const x = await session();
    const r = (await x.data('icloud_free_slots', {
      start: '2026-03-09',
      end: '2026-03-16',
      timeZone: 'UTC',
      weekdays: ['tue', 'thu'],
      dayStart: '09:00',
      dayEnd: '10:00',
    })) as unknown as { slots: Slot[] };
    expect(r.slots.map((v) => v.start.slice(0, 10))).toEqual(['2026-03-10', '2026-03-12']);
  });

  it('needs a time zone for a day window and refuses bad times and ranges', async () => {
    const x = await session();
    for (const extra of [{ dayStart: '09:00' }, { dayEnd: '17:00' }, { weekdays: ['mon'] }]) {
      expect(
        await failure(x, 'icloud_free_slots', { start: '2026-03-10', end: '2026-03-11', ...extra }),
      ).toContain('timeZone is required');
    }
    const base = { start: '2026-03-10', end: '2026-03-11', timeZone: 'Europe/Berlin' };
    expect(await failure(x, 'icloud_free_slots', { ...base, dayStart: '9:00' })).toContain(
      'dayStart must look like',
    );
    expect(await failure(x, 'icloud_free_slots', { ...base, dayStart: '24:00' })).toContain(
      'dayStart must look like',
    );
    expect(
      await failure(x, 'icloud_free_slots', { ...base, dayStart: '12:00', dayEnd: '12:00' }),
    ).toContain('dayEnd must be after dayStart');
    expect(
      await failure(x, 'icloud_free_slots', { ...base, timeZone: 'Mars/Base', dayStart: '09:00' }),
    ).toContain('timeZone');
    expect(
      await failure(x, 'icloud_free_slots', { start: '2026-01-01', end: '2027-06-01' }),
    ).toContain('at most 366 days');
  });

  it('keeps clock times across the change to summer time on 28 March 2027', async () => {
    dav.put(
      s.work,
      'dst.ics',
      ics('5EED0000-0000-4000-8000-0000000000D1', [
        'DTSTART:20270328T003000Z',
        'DTEND:20270328T010000Z',
        'SUMMARY:Before the change',
      ]),
    );
    const x = await session();
    const berlin = { timeZone: 'Europe/Berlin', start: '2027-03-27', end: '2027-03-30' };
    const r = (await x.data('icloud_free_slots', {
      ...berlin,
      dayStart: '01:00',
      dayEnd: '04:00',
    })) as unknown as { slots: Slot[] };
    expect(r.slots).toEqual([
      { start: '2027-03-27T01:00:00+01:00', end: '2027-03-27T04:00:00+01:00', minutes: 180 },
      // 01:30 to 02:00 is busy, 02:00 to 03:00 does not exist: two hours of clock time are one hour of real time.
      { start: '2027-03-28T01:00:00+01:00', end: '2027-03-28T01:30:00+01:00', minutes: 30 },
      { start: '2027-03-28T03:00:00+02:00', end: '2027-03-28T04:00:00+02:00', minutes: 60 },
      { start: '2027-03-29T01:00:00+02:00', end: '2027-03-29T04:00:00+02:00', minutes: 180 },
    ]);
    // The whole day is 23 hours long.
    const whole = (await x.data('icloud_free_slots', {
      timeZone: 'Europe/Berlin',
      start: '2027-03-28',
      end: '2027-03-29',
      weekdays: ['sun'],
      dayStart: '02:00',
      dayEnd: '24:00',
      minMinutes: 600,
    })) as unknown as { slots: Slot[] };
    expect(whole.slots).toEqual([
      { start: '2027-03-28T03:00:00+02:00', end: '2027-03-29T00:00:00+02:00', minutes: 21 * 60 },
    ]);
    const full = (await x.data('icloud_free_slots', {
      timeZone: 'Europe/Berlin',
      start: '2027-03-29',
      end: '2027-03-30',
      weekdays: ['mon'],
      minMinutes: 1440,
    })) as unknown as { slots: Slot[] };
    expect(full.slots).toEqual([
      { start: '2027-03-29T00:00:00+02:00', end: '2027-03-30T00:00:00+02:00', minutes: 1440 },
    ]);
  });

  it('keeps clock times across the change back on 31 October 2027', async () => {
    const x = await session();
    const night = (await x.data('icloud_free_slots', {
      timeZone: 'Europe/Berlin',
      start: '2027-10-30',
      end: '2027-11-02',
      dayStart: '01:00',
      dayEnd: '04:00',
    })) as unknown as { slots: Slot[] };
    expect(night.slots).toEqual([
      { start: '2027-10-30T01:00:00+02:00', end: '2027-10-30T04:00:00+02:00', minutes: 180 },
      // 02:00 to 03:00 happens twice, so three hours of clock time are four hours of real time.
      { start: '2027-10-31T01:00:00+02:00', end: '2027-10-31T04:00:00+01:00', minutes: 240 },
      { start: '2027-11-01T01:00:00+01:00', end: '2027-11-01T04:00:00+01:00', minutes: 180 },
    ]);
    const sunday = (await x.data('icloud_free_slots', {
      timeZone: 'Europe/Berlin',
      start: '2027-10-31',
      end: '2027-11-01',
      weekdays: ['sun'],
    })) as unknown as { slots: Slot[] };
    expect(sunday.slots).toEqual([
      { start: '2027-10-31T00:00:00+02:00', end: '2027-11-01T00:00:00+01:00', minutes: 25 * 60 },
    ]);
  });

  it('blocks nothing for a calendar outside calendars.read and refuses it by id', async () => {
    const x = await session();
    const r = await x.call('icloud_free_slots', { ...day, calendarIds: [s.work] });
    expect(r.isError).toBeUndefined();
    const hidden = await failure(x, 'icloud_free_slots', { ...day, calendarIds: [s.privateCal] });
    expect(hidden).toContain('No calendar with this id is visible');
    expect(textOf(r)).not.toContain(s.privateCal);
  });

  it('cuts the list at limit and stops when cancelled', async () => {
    const x = await session();
    const r = (await x.data('icloud_free_slots', { ...day, limit: 1 })) as unknown as {
      slots: Slot[];
      truncated?: boolean;
    };
    expect(r.slots).toHaveLength(1);
    expect(r.truncated).toBe(true);
    const early = new AbortController();
    early.abort();
    await expect(direct('icloud_free_slots', day, early.signal)).rejects.toThrow();
  });
});

describe('icloud_calendar_export', () => {
  const count = (text: string, needle: string) => text.split(needle).length - 1;
  interface Exported {
    calendarId: string;
    objects: number;
    events: number;
    ical: string;
    truncated?: boolean;
    omitted?: { cutBySize?: number; overLimit?: number; unreadable?: number };
  }
  const zone = (uid: string, summary: string, start: string) =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//test//EN',
      'BEGIN:VTIMEZONE',
      'TZID:Europe/Berlin',
      'BEGIN:STANDARD',
      'DTSTART:19701025T030000',
      'TZOFFSETFROM:+0200',
      'TZOFFSETTO:+0100',
      'END:STANDARD',
      'END:VTIMEZONE',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      'DTSTAMP:20260101T000000Z',
      `DTSTART;TZID=Europe/Berlin:${start}`,
      `SUMMARY:${summary}`,
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');

  it('exports every event of a calendar as one iCalendar text, as untrusted data', async () => {
    const x = await session();
    const raw = await x.call('icloud_calendar_export', { calendarId: s.work });
    expect(isEnveloped(textOf(raw))).toBe(true);
    const r = (await x.data('icloud_calendar_export', {
      calendarId: s.work,
    })) as unknown as Exported;
    expect(r.objects).toBe(6);
    expect(r.events).toBe(6);
    expect(r.truncated).toBeUndefined();
    expect(r.ical.startsWith('BEGIN:VCALENDAR\nVERSION:2.0\n')).toBe(true);
    expect(r.ical.endsWith('END:VCALENDAR\n')).toBe(true);
    expect(count(r.ical, 'BEGIN:VCALENDAR')).toBe(1);
    expect(count(r.ical, 'BEGIN:VEVENT')).toBe(6);
    expect(count(r.ical, 'END:VEVENT')).toBe(6);
    expect(r.ical).toContain('SUMMARY:Standup');
    // The series is one object, whole.
    expect(count(r.ical, 'RRULE:FREQ=WEEKLY;COUNT=3')).toBe(1);
    expect(r.ical).not.toContain('Secret');
  });

  it('writes a time zone used by several events once', async () => {
    dav.put(
      s.newPlans,
      'z1.ics',
      zone('5EED0000-0000-4000-8000-0000000000E1', 'First', '20260310T100000'),
    );
    dav.put(
      s.newPlans,
      'z2.ics',
      zone('5EED0000-0000-4000-8000-0000000000E2', 'Second', '20260311T100000'),
    );
    const x = await session();
    const r = (await x.data('icloud_calendar_export', {
      calendarId: s.newPlans,
    })) as unknown as Exported;
    expect(r.objects).toBe(2);
    expect(count(r.ical, 'BEGIN:VTIMEZONE')).toBe(1);
    expect(count(r.ical, 'BEGIN:VEVENT')).toBe(2);
    // The time zone comes before the events that use it.
    expect(r.ical.indexOf('BEGIN:VTIMEZONE')).toBeLessThan(r.ical.indexOf('BEGIN:VEVENT'));
  });

  it('asks the server for the range with a day of margin', async () => {
    const x = await session();
    await x.data('icloud_calendar_export', { calendarId: s.work, ...march });
    const query = dav.queries.at(-1) ?? '';
    expect(query).toContain('start="20260308T000000Z"');
    expect(query).toContain('end="20260317T000000Z"');
    expect(
      await failure(x, 'icloud_calendar_export', { calendarId: s.work, start: '2026-03-09' }),
    ).toContain('start and end together');
    expect(
      await failure(x, 'icloud_calendar_export', {
        calendarId: s.work,
        start: '2020-01-01',
        end: '2023-06-01',
      }),
    ).toContain('at most 1098 days');
  });

  it('never exports a calendar outside calendars.read, and answers like for an unknown id', async () => {
    const x = await session();
    const hidden = await failure(x, 'icloud_calendar_export', { calendarId: s.privateCal });
    const unknown = await failure(x, 'icloud_calendar_export', {
      calendarId: `${dav.url}/123/calendars/nope/`,
    });
    expect(hidden).toContain('No calendar with this id is visible');
    expect(hidden).toBe(unknown);
    expect(dav.calls('REPORT', s.privateCal)).toHaveLength(0);
    const reminders = await failure(x, 'icloud_calendar_export', { calendarId: s.reminders });
    expect(reminders).toContain('holds no events');
  });

  it('cuts at limit and at the output size only between events and says what is missing', async () => {
    const x = await session();
    const few = (await x.data('icloud_calendar_export', {
      calendarId: s.work,
      limit: 2,
    })) as unknown as Exported;
    expect(few.objects).toBe(2);
    expect(few.truncated).toBe(true);
    expect(few.omitted).toEqual({ overLimit: 4 });

    const small = await session({}, { maxOutputChars: 4000 });
    const raw = await small.call('icloud_calendar_export', { calendarId: s.work });
    expect(textOf(raw)).not.toContain('Output truncated');
    const r = (await small.data('icloud_calendar_export', {
      calendarId: s.work,
    })) as unknown as Exported;
    expect(r.truncated).toBe(true);
    expect(r.objects).toBeGreaterThan(0);
    expect(r.objects).toBeLessThan(6);
    expect(r.omitted?.cutBySize).toBe(6 - r.objects);
    expect(count(r.ical, 'BEGIN:VEVENT')).toBe(r.events);
    expect(count(r.ical, 'END:VEVENT')).toBe(r.events);
    expect(r.ical.endsWith('END:VCALENDAR\n')).toBe(true);
  });

  it('leaves out an object that is not a well formed calendar and says so', async () => {
    dav.put(
      s.newPlans,
      'broken.ics',
      'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:broken\r\nSUMMARY:Broken\r\nEND:VCALENDAR\r\n',
    );
    dav.put(
      s.newPlans,
      'z1.ics',
      zone('5EED0000-0000-4000-8000-0000000000E3', 'Fine', '20260310T100000'),
    );
    const x = await session();
    const r = (await x.data('icloud_calendar_export', {
      calendarId: s.newPlans,
    })) as unknown as Exported;
    expect(r.objects).toBe(1);
    expect(r.omitted).toEqual({ unreadable: 1 });
    expect(r.ical).not.toContain('Broken');
    expect(r.ical).toContain('SUMMARY:Fine');
  });

  it('stops when the call is cancelled', async () => {
    const early = new AbortController();
    early.abort();
    await expect(
      direct('icloud_calendar_export', { calendarId: s.work }, early.signal),
    ).rejects.toThrow();
    const late = new AbortController();
    dav.beforeRequest = (method) => {
      if (method === 'REPORT') late.abort();
    };
    await expect(
      direct('icloud_calendar_export', { calendarId: s.work }, late.signal),
    ).rejects.toThrow();
  });
});

describe('icloud_calendar_changes', () => {
  interface Changes {
    calendarId: string;
    syncToken?: string;
    changed: Ev[];
    deleted: string[];
    truncated?: boolean;
    note?: string;
  }
  const event = (uid: string, summary: string) =>
    ics(uid, ['DTSTART:20260320T100000Z', 'DTEND:20260320T110000Z', `SUMMARY:${summary}`]);

  it('gives only a starting token without one, then what changed since', async () => {
    const x = await session();
    const raw = await x.call('icloud_calendar_changes', { calendarId: s.work });
    expect(isEnveloped(textOf(raw))).toBe(true);
    const start = (await x.data('icloud_calendar_changes', {
      calendarId: s.work,
    })) as unknown as Changes;
    expect(start.syncToken).toBeTruthy();
    expect(start.changed).toBeUndefined();
    // No event content is fetched for a starting point.
    expect(dav.calls('REPORT', s.work).filter((r) => r.body.includes('multiget'))).toHaveLength(0);

    const added = dav.put(
      s.work,
      'added.ics',
      event('5EED0000-0000-4000-8000-0000000000F1', 'Added later'),
    );
    dav.touch(s.plain);
    dav.remove(s.focus);
    const r = (await x.data('icloud_calendar_changes', {
      calendarId: s.work,
      syncToken: start.syncToken,
    })) as unknown as Changes;
    expect(r.changed.map((e) => e.id).sort()).toEqual([added, s.plain].sort());
    expect(r.changed.find((e) => e.id === added)!.summary).toBe('Added later');
    expect(r.changed.find((e) => e.id === s.plain)!.summary).toBe('Standup');
    expect(r.deleted).toEqual([s.focus]);
    expect(r.syncToken).toBeTruthy();
    expect(r.syncToken).not.toBe(start.syncToken);

    const again = (await x.data('icloud_calendar_changes', {
      calendarId: s.work,
      syncToken: r.syncToken,
    })) as unknown as Changes;
    expect(again.changed).toEqual([]);
    expect(again.deleted).toEqual([]);
  });

  it('sends the token escaped and refuses tokens with other characters before any request', async () => {
    const x = await session();
    const odd = await failure(x, 'icloud_calendar_changes', {
      calendarId: s.work,
      syncToken: 'a&b',
    });
    expect(odd).toContain('no longer accepts');
    const body = dav.calls('REPORT', s.work).at(-1)!.body;
    expect(body).toContain('<d:sync-token>a&amp;b</d:sync-token>');
    dav.requests.length = 0;
    for (const syncToken of ['a<b', 'a b', 'a"b', 'x'.repeat(513), '']) {
      const r = await x.call('icloud_calendar_changes', { calendarId: s.work, syncToken });
      expect(r.isError, syncToken).toBe(true);
    }
    expect(dav.requests.filter((r) => r.method === 'REPORT')).toHaveLength(0);
  });

  it('explains an expired token and how to start again', async () => {
    const x = await session();
    const start = (await x.data('icloud_calendar_changes', {
      calendarId: s.work,
    })) as unknown as Changes;
    dav.expireSyncTokens();
    const text = await failure(x, 'icloud_calendar_changes', {
      calendarId: s.work,
      syncToken: start.syncToken,
    });
    expect(text).toContain('no longer accepts this sync token');
    expect(text).toContain('Start again without a token');
    const fresh = (await x.data('icloud_calendar_changes', {
      calendarId: s.work,
    })) as unknown as Changes;
    expect(fresh.syncToken).toBeTruthy();
  });

  it('never reports a calendar outside calendars.read, and answers like for an unknown id', async () => {
    const x = await session();
    const start = (await x.data('icloud_calendar_changes', {
      calendarId: s.work,
    })) as unknown as Changes;
    dav.put(
      s.privateCal,
      'more.ics',
      event('5EED0000-0000-4000-8000-0000000000F2', 'Hidden change'),
    );
    const r = await x.call('icloud_calendar_changes', {
      calendarId: s.work,
      syncToken: start.syncToken,
    });
    expect(textOf(r)).not.toContain('Hidden change');
    expect(textOf(r)).not.toContain(s.privateCal);
    const hidden = await failure(x, 'icloud_calendar_changes', { calendarId: s.privateCal });
    const unknown = await failure(x, 'icloud_calendar_changes', {
      calendarId: `${dav.url}/123/calendars/nope/`,
    });
    expect(hidden).toContain('No calendar with this id is visible');
    expect(hidden).toBe(unknown);
    expect(dav.calls('REPORT', s.privateCal)).toHaveLength(0);
  });

  it('cuts the list at limit and then gives no new token', async () => {
    const x = await session();
    const start = (await x.data('icloud_calendar_changes', {
      calendarId: s.work,
    })) as unknown as Changes;
    for (let i = 0; i < 3; i++) {
      dav.put(s.work, `n${i}.ics`, event(`5EED0000-0000-4000-8000-0000000001${i}0`, `New ${i}`));
    }
    const r = (await x.data('icloud_calendar_changes', {
      calendarId: s.work,
      syncToken: start.syncToken,
      limit: 2,
    })) as unknown as Changes;
    expect(r.truncated).toBe(true);
    expect(r.changed).toHaveLength(2);
    expect(r.syncToken).toBeUndefined();
    expect(r.note).toContain('without syncToken');
  });

  it('reports a changed object that cannot be read instead of failing', async () => {
    const x = await session();
    const start = (await x.data('icloud_calendar_changes', {
      calendarId: s.work,
    })) as unknown as Changes;
    const bad = dav.put(s.work, 'bad.ics', 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VCALENDAR\r\n');
    dav.put(s.work, 'good.ics', event('5EED0000-0000-4000-8000-0000000001A0', 'Readable'));
    const r = (await x.data('icloud_calendar_changes', {
      calendarId: s.work,
      syncToken: start.syncToken,
    })) as unknown as Changes & { unreadable?: number };
    expect(r.changed.map((e) => e.summary)).toEqual(['Readable']);
    expect(r.unreadable).toBe(1);
    expect(JSON.stringify(r)).toContain(bad);
  });

  it('stops when the call is cancelled, also while the request runs', async () => {
    const early = new AbortController();
    early.abort();
    await expect(
      direct('icloud_calendar_changes', { calendarId: s.work }, early.signal),
    ).rejects.toThrow();
    const late = new AbortController();
    dav.beforeRequest = (method, path) => {
      if (method === 'REPORT' && path === new URL(s.work).pathname) late.abort();
    };
    await expect(
      direct('icloud_calendar_changes', { calendarId: s.work }, late.signal),
    ).rejects.toThrow();
  });
});

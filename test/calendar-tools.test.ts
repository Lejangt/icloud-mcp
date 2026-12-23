import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import {
  davSettings,
  ics,
  isEnveloped,
  open,
  parseResult,
  seed,
  textOf,
  type Seeded,
  type Session,
} from './helpers/dav-tools.js';
import { CAL_HOME, startMockDav, type MockDav } from './helpers/mock-dav.js';

let pki: TestPki;
let dav: MockDav;
let s: Seeded;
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
  s = seed(dav);
});
afterEach(async () => {
  for (const x of sessions.splice(0)) {
    await x.h.close();
    await x.registry.close();
  }
  clearRegisteredSecrets();
});

async function session(
  options: Parameters<typeof open>[1] = {},
  account: Record<string, unknown> = {},
  extra: Parameters<typeof davSettings>[3] = {},
): Promise<Session> {
  const x = await open(davSettings(dav, pki, account, extra), options);
  sessions.push(x);
  return x;
}

const path = (href: string) => new URL(href).pathname;
const range = { start: '2026-03-09', end: '2026-03-16' };

describe('reading calendars and events', () => {
  it('lists only calendars in calendars.read, as untrusted data, with the effective writable state', async () => {
    const x = await session();
    const r = await x.call('icloud_calendar_list');
    expect(isEnveloped(textOf(r))).toBe(true);
    const { calendars } = parseResult(textOf(r)) as {
      calendars: Array<{ name: string; writable: boolean; components: string[] }>;
    };
    const byName = Object.fromEntries(calendars.map((c) => [c.name, c]));
    expect(Object.keys(byName).sort()).toEqual([
      'Family',
      'New Plans',
      'Reminders',
      'Shared',
      'Work',
    ]);
    expect(byName.Work!.writable).toBe(true);
    expect(byName.Family!.writable).toBe(false);
    expect(byName.Shared!.writable).toBe(false);
    expect(byName.Reminders!.components).toEqual(['VTODO']);
  });

  it('lists events of readable calendars, expands recurrences and never shows hidden ones', async () => {
    const x = await session();
    const r = await x.call('icloud_event_list', range);
    const text = textOf(r);
    expect(isEnveloped(text)).toBe(true);
    expect(text).not.toContain('Secret');
    const data = parseResult(text) as { events: Array<Record<string, unknown>> };
    const summaries = data.events.map((e) => e.summary);
    expect(summaries.filter((v) => v === 'Gym')).toHaveLength(1);
    expect(summaries).toContain('Standup');
    expect(summaries).toContain('Dinner');
    const gym = data.events.find((e) => e.summary === 'Gym')!;
    expect(gym.recurrenceId).toBe('2026-03-09T18:00:00Z');
    expect(gym.calendarName).toBe('Work');
    // Never a request into the hidden calendar.
    expect(dav.calls('REPORT', s.privateCal)).toHaveLength(0);

    const wider = parseResult(
      textOf(await x.call('icloud_event_list', { start: '2026-03-01', end: '2026-04-01' })),
    ) as { events: Array<{ summary: string }> };
    expect(wider.events.filter((e) => e.summary === 'Gym')).toHaveLength(3);
  });

  it('adds _safety for hidden characters and injection phrases in event texts', async () => {
    const x = await session();
    const data = parseResult(textOf(await x.call('icloud_event_list', range))) as {
      _safety?: { removedInvisible?: Record<string, number>; warnings?: string[] };
      events: Array<{ summary: string }>;
    };
    expect(data._safety?.removedInvisible).toBeDefined();
    expect(Object.values(data._safety!.removedInvisible!)).toContain(1);
    expect(data._safety?.warnings?.some((w) => w.includes('description'))).toBe(true);
  });

  it('refuses a hidden calendar by id with the same answer as an unknown one', async () => {
    const x = await session();
    const hidden = await x.call('icloud_event_list', { ...range, calendarIds: [s.privateCal] });
    const unknown = await x.call('icloud_event_list', {
      ...range,
      calendarIds: [dav.href(`${CAL_HOME}nothere/`)],
    });
    expect(hidden.isError).toBe(true);
    expect(textOf(hidden)).toContain('No calendar with this id is visible');
    expect(textOf(unknown)).toBe(textOf(hidden));
    const get = await x.call('icloud_event_get', { id: s.secret });
    expect(get.isError).toBe(true);
    expect(textOf(get)).toContain('No event with this id is visible');
    expect(dav.calls('GET', s.secret)).toHaveLength(0);
    expect(dav.calls('REPORT', s.privateCal)).toHaveLength(0);
  });

  it('refuses path tricks in ids before any request reaches the hidden calendar', async () => {
    const x = await session();
    const work = path(s.work);
    const tricks = [
      dav.href(`${work}../private/secret.ics`),
      dav.href(`${work}%2e%2e/private/secret.ics`),
      dav.href(`${work}..%2fprivate%2fsecret.ics`),
      `${s.plain}?x=1`,
      `${s.plain}#frag`,
      `${s.plain}\u0000`,
      'https://evil.example/123/calendars/work/plain.ics',
      '/123/calendars/private/secret.ics',
      dav.href(`${work}plain.ics`).replace('https://', 'https://user:pw@'),
    ];
    for (const id of tricks) {
      const r = await x.call('icloud_event_get', { id });
      expect(r.isError, id).toBe(true);
      expect(textOf(r), id).not.toContain('Secret');
    }
    expect(dav.calls('GET', s.secret)).toHaveLength(0);
  });

  it('gets one event with attendees and optionally the raw iCalendar text', async () => {
    const x = await session();
    const data = await x.data('icloud_event_get', { id: s.meeting, raw: true });
    expect(data.summary).toBe('Planning');
    expect((data.organizer as { address: string }).address).toBe('lab@icloud.com');
    expect((data.attendees as unknown[]).length).toBe(3);
    expect(String(data.ical)).toContain('BEGIN:VEVENT');
    expect(data.etag).toMatch(/^"e\d+"$/);
  });

  it('computes free/busy locally without event details and without the untrusted mark', async () => {
    const x = await session({ unasked: true });
    const r = await x.call('icloud_freebusy', { start: '2026-03-10', end: '2026-03-14' });
    const text = textOf(r);
    expect(isEnveloped(text)).toBe(false);
    expect(text).not.toContain('Standup');
    const data = JSON.parse(text) as { busy: Array<{ start: string; end: string }> };
    // Standup, Dinner, Planning, Offsite. Focus is free, Party was declined, Secret is hidden.
    expect(data.busy).toEqual([
      { start: '2026-03-10T09:00:00Z', end: '2026-03-10T09:30:00Z' },
      { start: '2026-03-10T19:00:00Z', end: '2026-03-10T20:00:00Z' },
      { start: '2026-03-11T10:00:00Z', end: '2026-03-11T11:00:00Z' },
      { start: '2026-03-12T13:00:00Z', end: '2026-03-12T14:00:00Z' },
    ]);
    // Free/busy is not third party text, an outbound call afterwards is not escalated.
    const create = await x.call('icloud_event_create', {
      calendarId: s.work,
      summary: 'Review',
      start: '2026-03-20T10:00:00Z',
      attendees: [{ email: 'anna@example.com' }],
    });
    expect(create.isError).toBeUndefined();
  });

  it('refuses ranges longer than a year', async () => {
    const x = await session();
    const r = await x.call('icloud_event_list', { start: '2026-01-01', end: '2027-06-01' });
    expect(textOf(r)).toContain('at most 366 days');
  });

  it('refuses ranges outside the years 1900 to 2100', async () => {
    const x = await session();
    for (const [start, end] of [
      ['9999-01-01', '9999-06-01'],
      ['1899-12-01', '1900-01-05'],
    ]) {
      const list = await x.call('icloud_event_list', { start, end });
      expect(textOf(list)).toContain('between the years 1900 and 2100');
      const busy = await x.call('icloud_freebusy', { start, end });
      expect(textOf(busy), start).toContain('between the years 1900 and 2100');
    }
  });
});

describe('creating and changing events', () => {
  it('creates an event under a server generated name with If-None-Match', async () => {
    const x = await session({ unasked: true });
    const data = await x.data('icloud_event_create', {
      calendarId: s.work,
      summary: 'Lunch',
      start: '2026-03-20T12:00:00',
      timeZone: 'Europe/Berlin',
      description: 'line one\r\nline two',
    });
    const put = dav.calls('PUT').at(-1)!;
    expect(put.headers['if-none-match']).toBe('*');
    expect(path(String(data.id))).toMatch(
      /^\/123\/calendars\/work\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.ics$/,
    );
    expect(put.body).toContain('DTSTART;TZID=Europe/Berlin:20260320T120000');
    expect(put.body).toContain('DESCRIPTION:line one\\nline two');
    expect(put.body).not.toMatch(/\r(?!\n)/);
  });

  it('refuses values that would add lines to the iCalendar object', async () => {
    const x = await session();
    const r = await x.call('icloud_event_create', {
      calendarId: s.work,
      summary: 'Link',
      start: '2026-03-20T12:00:00Z',
      url: 'https://example.com/\r\nATTENDEE:mailto:evil@attacker.example',
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('not an http, https or mailto URL');
    const bad = await x.call('icloud_event_create', {
      calendarId: s.work,
      summary: 'Name',
      start: '2026-03-20T12:00:00Z',
      attendees: [{ email: 'lab@icloud.com', name: 'x"\r\nATTENDEE:mailto:evil@attacker.example' }],
    });
    expect(bad.isError).toBe(true);
    expect(dav.calls('PUT')).toHaveLength(0);
  });

  it('refuses writes to calendars outside calendars.write and to calendars iCloud reports read-only', async () => {
    const x = await session();
    for (const calendarId of [s.family, s.shared]) {
      const r = await x.call('icloud_event_create', {
        calendarId,
        summary: 'Nope',
        start: '2026-03-20T12:00:00Z',
      });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('Nothing was changed');
    }
    const hidden = await x.call('icloud_event_create', {
      calendarId: s.privateCal,
      summary: 'Nope',
      start: '2026-03-20T12:00:00Z',
    });
    expect(textOf(hidden)).toContain('No calendar with this id is visible');
    const upd = await x.call('icloud_event_update', { id: s.dinner, summary: 'Changed' });
    expect(textOf(upd)).toContain('not in calendars.write');
    expect(dav.calls('PUT')).toHaveLength(0);
    expect(dav.calls('GET', s.dinner)).toHaveLength(0);
  });

  it('updates with the pinned ETag in If-Match', async () => {
    const x = await session({ unasked: true });
    const before = dav.calendars.get(path(s.work))!.objects.get(path(s.plain))!.etag;
    const data = await x.data('icloud_event_update', { id: s.plain, summary: 'Daily standup' });
    const put = dav.calls('PUT', s.plain).at(-1)!;
    expect(put.headers['if-match']).toBe(before);
    expect(put.body).toContain('SUMMARY:Daily standup');
    expect(data.etag).not.toBe(before);
  });

  it('refuses a stale ETag without writing, and maps a 412 from the server to "changed meanwhile"', async () => {
    const x = await session({ unasked: true });
    const { etag } = await x.data('icloud_event_get', { id: s.plain });
    dav.touch(s.plain);
    const stale = await x.call('icloud_event_update', { id: s.plain, summary: 'X', etag });
    expect(stale.isError).toBe(true);
    expect(textOf(stale)).toContain('changed meanwhile');
    expect(dav.calls('PUT')).toHaveLength(0);

    dav.beforeWrite = (method, p) => {
      if (method === 'PUT' && p === path(s.plain)) dav.touch(s.plain);
    };
    const race = await x.call('icloud_event_update', { id: s.plain, summary: 'Y' });
    expect(textOf(race)).toContain('changed meanwhile');
    expect(dav.calendars.get(path(s.work))!.objects.get(path(s.plain))!.data).toContain('Standup');

    dav.beforeWrite = (method, p) => {
      if (method === 'DELETE' && p === path(s.plain)) dav.touch(s.plain);
    };
    const del = await x.call('icloud_event_delete', { id: s.plain });
    expect(textOf(del)).toContain('changed meanwhile');
    expect(dav.calendars.get(path(s.work))!.objects.has(path(s.plain))).toBe(true);
  });

  it('deletes one occurrence of a series with an EXDATE', async () => {
    const x = await session({ unasked: true });
    await x.data('icloud_event_delete', { id: s.weekly, occurrence: '2026-03-16T18:00:00Z' });
    const put = dav.calls('PUT', s.weekly).at(-1)!;
    expect(put.headers['if-match']).toMatch(/^"e\d+"$/);
    expect(put.body).toContain('EXDATE:20260316T180000Z');
  });

  it('moves a plain event between writable calendars and refuses events with attendees', async () => {
    const x = await session({ unasked: true });
    const moved = await x.data('icloud_event_move', { id: s.plain, targetCalendarId: s.newPlans });
    expect(path(String(moved.id))).toMatch(/^\/123\/calendars\/newplans\/.+\.ics$/);
    expect(dav.calendars.get(path(s.work))!.objects.has(path(s.plain))).toBe(false);
    // One MOVE of the stored event, no copy: iCloud takes a UID only once per account.
    const [move] = dav.calls('MOVE', s.plain);
    expect(move!.headers).toMatchObject({ destination: moved.id, overwrite: 'F' });
    expect(dav.calls('PUT')).toHaveLength(0);
    expect(dav.calls('DELETE')).toHaveLength(0);
    expect(moved).not.toHaveProperty('warning');

    const sched = await x.call('icloud_event_move', {
      id: s.meeting,
      targetCalendarId: s.newPlans,
    });
    expect(textOf(sched)).toContain('organizer or attendees');
    const toFamily = await x.call('icloud_event_move', { id: s.focus, targetCalendarId: s.family });
    expect(textOf(toFamily)).toContain('not in calendars.write');
    expect(dav.calendars.get(path(s.work))!.objects.has(path(s.focus))).toBe(true);
    expect(dav.calls('MOVE')).toHaveLength(1);
  });
});

describe('events with attendees are outbound', () => {
  it('allow invites without a question when nothing untrusted was read and the client cannot ask', async () => {
    const x = await session({ unasked: true });
    const r = await x.call('icloud_event_create', {
      calendarId: s.work,
      summary: 'Review',
      start: '2026-03-20T10:00:00Z',
      attendees: [{ email: 'Anna@Example.com' }, { email: 'lab@icloud.com' }],
    });
    expect(r.isError).toBeUndefined();
    const put = dav.calls('PUT').at(-1)!;
    const body = put.body.replace(/\r\n /g, '');
    expect(body).toContain('ORGANIZER:mailto:lab@icloud.com');
    expect(body).toContain('mailto:anna@example.com');
    const record = x.audit.entries.find((e) => e.tool === 'icloud_event_create')!;
    expect(record.outbound).toBe(true);
    // The account's own address is not a recipient.
    expect(record.target?.recipients).toEqual(['anna@example.com']);
  });

  it('refuses to invite after third party content when the client cannot ask', async () => {
    const x = await session();
    await x.call('icloud_event_list', range);
    const r = await x.call('icloud_event_create', {
      calendarId: s.work,
      summary: 'Review',
      start: '2026-03-20T10:00:00Z',
      attendees: [{ email: 'anna@example.com' }],
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('received third party content');
    for (const [tool, args] of [
      ['icloud_event_update', { id: s.meeting, summary: 'Moved' }],
      ['icloud_event_delete', { id: s.meeting }],
      ['icloud_event_delete', { id: s.invite }],
      ['icloud_event_respond', { id: s.invite, response: 'accepted' }],
    ] as const) {
      const res = await x.call(tool, args);
      expect(textOf(res), tool).toContain('received third party content');
    }
    expect(dav.calls('PUT')).toHaveLength(0);
    expect(dav.calls('DELETE')).toHaveLength(0);
  });

  it('allow keeps a plain event without a question after third party content, it reaches nobody', async () => {
    const x = await session({ unasked: true });
    await x.call('icloud_event_list', range);
    const r = await x.call('icloud_event_create', {
      calendarId: s.work,
      summary: 'Alone',
      start: '2026-03-20T10:00:00Z',
    });
    expect(r.isError).toBeUndefined();
    const upd = await x.call('icloud_event_update', { id: s.plain, location: 'Room 1' });
    expect(upd.isError).toBeUndefined();
  });

  it('asks a client that can ask, shows every recipient and runs only when accepted', async () => {
    const declined = await session({ answer: false });
    await declined.call('icloud_event_list', range);
    const no = await declined.call('icloud_event_update', { id: s.meeting, summary: 'Moved' });
    expect(no.isError).toBe(true);
    expect(dav.calls('PUT')).toHaveLength(0);

    const x = await session({ answer: true });
    await x.call('icloud_event_list', range);
    const r = await x.call('icloud_event_update', {
      id: s.meeting,
      description: 'Agenda attached',
      attendees: [
        { email: 'anna@example.com' },
        { email: 'bob@other.example' },
        { email: 'dave@example.com' },
      ],
    });
    expect(r.isError).toBeUndefined();
    const question = x.h.incoming.find((i) => i.method === 'elicitation/create')!;
    const message = String(question.params.message);
    expect(message).toContain('"anna@example.com"\n');
    expect(message).toContain('"bob@other.example"\n');
    expect(message).toContain('"dave@example.com" (not in contacts)');
    expect(message).toContain('Agenda attached');
    expect(message).not.toContain('"lab@icloud.com"');
    expect(dav.calls('PUT', s.meeting)).toHaveLength(1);
  });

  it('checks attendees against mail.recipients before asking', async () => {
    const x = await session({ answer: true }, { mail: { recipients: ['*@example.com'] } });
    const r = await x.call('icloud_event_create', {
      calendarId: s.work,
      summary: 'Leak',
      start: '2026-03-20T10:00:00Z',
      attendees: [{ email: 'anna@example.com' }, { email: 'evil@attacker.example' }],
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('does not allow "evil@attacker.example"');
    expect(x.h.incoming).toHaveLength(0);
    // Existing attendees count as well: bob@other.example would get the update.
    const upd = await x.call('icloud_event_update', { id: s.meeting, summary: 'New title' });
    // They come from the event in iCloud, so the refusal names their position, not the address.
    expect(textOf(upd)).toContain('the recipient the tool took from iCloud data at position 2');
    expect(textOf(upd)).not.toContain('bob@other.example');
    expect(dav.calls('PUT')).toHaveLength(0);
  });

  it('deleting an organized event mails cancellations, deleting an invitation mails the organizer', async () => {
    const x = await session({ answer: true });
    await x.data('icloud_event_delete', { id: s.meeting });
    await x.data('icloud_event_delete', { id: s.invite });
    const records = x.audit.entries.filter((e) => e.tool === 'icloud_event_delete');
    // The other attendees of an invitation count too: in a shared calendar iCloud mails them for the owner.
    expect(records.map((e) => e.target?.recipients)).toEqual([
      ['anna@example.com', 'bob@other.example'],
      ['boss@example.com', 'carol@example.com'],
    ]);
    expect(records.every((e) => e.outbound && e.confirmation === 'accepted')).toBe(true);
    for (const id of [s.meeting, s.invite]) {
      expect(dav.calls('DELETE', id).at(-1)!.headers['if-match']).toMatch(/^"e\d+"$/);
    }
  });

  it('a plain delete is destructive but not outbound', async () => {
    const x = await session({ unasked: true });
    await x.call('icloud_event_list', range);
    await x.data('icloud_event_delete', { id: s.plain });
    const record = x.audit.entries.find((e) => e.tool === 'icloud_event_delete')!;
    expect(record.outbound).toBe(false);
  });

  it('responds to an invitation: outbound to the organizer, PARTSTAT changed', async () => {
    const x = await session({ answer: true });
    await x.data('icloud_event_respond', { id: s.invite, response: 'accepted' });
    const put = dav.calls('PUT', s.invite).at(-1)!;
    expect(put.body).toMatch(/ATTENDEE;PARTSTAT=ACCEPTED[^\r]*:mailto:lab@icloud.com/);
    const record = x.audit.entries.find((e) => e.tool === 'icloud_event_respond')!;
    expect(record.target?.recipients).toEqual(['boss@example.com']);
    const own = await x.call('icloud_event_respond', { id: s.meeting, response: 'declined' });
    expect(textOf(own)).toContain('nothing to respond to');
  });
});

describe('calendar management', () => {
  it('creates, renames and deletes a calendar within calendars.write', async () => {
    const x = await session({ unasked: true });
    const refused = await x.call('icloud_calendar_create', { name: 'Other' });
    expect(textOf(refused)).toContain('does not allow this name');
    const created = await x.data('icloud_calendar_create', { name: 'New Trips', color: '#00FF00' });
    const id = String(created.id);
    expect(dav.calendars.get(path(id))?.name).toBe('New Trips');
    const rename = await x.call('icloud_calendar_update', { id, name: 'Holidays' });
    expect(textOf(rename)).toContain('does not allow the new name');
    await x.data('icloud_calendar_update', { id, name: 'New Holidays', color: null });
    expect(dav.calendars.get(path(id))?.name).toBe('New Holidays');
    await x.data('icloud_calendar_delete', { id });
    expect(dav.calendars.has(path(id))).toBe(false);
  });

  it('refuses to delete a calendar that holds events with attendees', async () => {
    const x = await session();
    const r = await x.call('icloud_calendar_delete', { id: s.work });
    expect(textOf(r)).toContain('iCloud would mail them cancellations');
    expect(dav.calendars.has(path(s.work))).toBe(true);
    const hidden = await x.call('icloud_calendar_delete', { id: s.privateCal });
    expect(textOf(hidden)).toContain('No calendar with this id is visible');
  });
});

describe('read-only account', () => {
  it('registers only read tools and still reads', async () => {
    const x = await session({}, { readOnly: true });
    const tools = (await x.h.request('tools/list')).tools as Array<{ name: string }>;
    const names = tools.map((t) => t.name);
    expect(names).toContain('icloud_event_list');
    expect(names).not.toContain('icloud_event_create');
    expect(names).not.toContain('icloud_event_respond');
    expect(names).not.toContain('icloud_contact_delete');
    const data = await x.data('icloud_event_list', range);
    expect((data.events as unknown[]).length).toBeGreaterThan(0);
  });

  it('refuses writes on a read-only account when another account is writable', async () => {
    const settings = davSettings(dav, pki);
    settings.accounts.ro = { ...settings.accounts.lab!, readOnly: true };
    const x = await open(settings);
    sessions.push(x);
    const r = await x.call('icloud_event_create', {
      account: 'ro',
      calendarId: s.work,
      summary: 'Nope',
      start: '2026-03-20T10:00:00Z',
    });
    expect(textOf(r)).toContain('is read-only');
    expect(dav.calls('PUT')).toHaveLength(0);
  });
});

describe('fixture sanity', () => {
  it('builds iCalendar text with CRLF', () => {
    expect(ics('x', ['SUMMARY:a'])).toContain('\r\nSUMMARY:a\r\n');
  });
});

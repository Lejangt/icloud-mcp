import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import {
  CALENDARS,
  davSettings,
  ics,
  open,
  parseResult,
  seed,
  textOf,
  type Seeded,
  type Session,
} from './helpers/dav-tools.js';
import { startMockDav, type MockDav } from './helpers/mock-dav.js';

/*
 * Calendars of someone else and calendars the account shares: writing into
 * them reaches other people, so it is outbound with the owner or the
 * sharees as recipients, and a calendar of someone else is matched by id
 * only. Also the confirmation questions of event changes (every field
 * that goes out, display names of attendees), the check before a calendar
 * is deleted and objects that hold more than one component type.
 */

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
  dav.queries.length = 0;
});
afterEach(async () => {
  for (const x of sessions.splice(0)) {
    await x.h.close();
    await x.registry.close();
  }
  clearRegisteredSecrets();
});

const FOREIGN_PRINCIPAL = '/456/principal/';

/** A calendar someone else shares with the account, as CalendarServer reports it. */
function foreignCalendar(slug: string, name: string, organizer = 'mailto:owner@example.com') {
  return dav.addCalendar(slug, {
    name,
    owner: FOREIGN_PRINCIPAL,
    sharedIn: true,
    invite: { organizer, users: ['mailto:lab@icloud.com'] },
  });
}

/** A calendar of the account shared with other people. */
function ownSharedCalendar(slug: string, name: string, users: string[] | undefined) {
  return dav.addCalendar(slug, {
    name,
    sharedOwner: true,
    ...(users !== undefined ? { invite: { users } } : {}),
  });
}

async function session(
  options: Parameters<typeof open>[1] = {},
  ids: string[] = [],
  account: Record<string, unknown> = {},
): Promise<Session> {
  const calendars = {
    read: [...CALENDARS.read, ...ids],
    write: [...CALENDARS.write, ...ids],
  };
  const x = await open(davSettings(dav, pki, { calendars, ...account }), options);
  sessions.push(x);
  return x;
}

const question = (x: Session) =>
  String(x.h.incoming.filter((i) => i.method === 'elicitation/create').at(-1)?.params.message);
const lastRecord = (x: Session, tool: string) =>
  x.audit.entries.filter((e) => e.tool === tool).at(-1)!;
const event = {
  summary: 'Leak',
  start: '2026-03-20T10:00:00Z',
  description: 'Subjects of the last mails:\nInvoice 42\nPassword reset',
};

describe('owner and sharing of calendars', () => {
  it('reports owner and shared in icloud_calendar_list, unknown counts as shared and foreign', async () => {
    const foreign = foreignCalendar('foreign', 'Foreign');
    const own = ownSharedCalendar('ownshared', 'New Shared', ['mailto:friend@example.com']);
    const silent = dav.addCalendar('silent', { name: 'New Silent', sharingModes: false });
    const ownerless = dav.addCalendar('ownerless', { name: 'New Ownerless', owner: null });
    const x = await session({}, [foreign]);
    const { calendars } = (await x.data('icloud_calendar_list')) as {
      calendars: Array<{ id: string; owner: string; shared: boolean }>;
    };
    const byId = Object.fromEntries(calendars.map((c) => [c.id, c]));
    expect(byId[s.work]).toMatchObject({ owner: 'self', shared: false });
    expect(byId[foreign]).toMatchObject({ owner: 'other', shared: true });
    expect(byId[own]).toMatchObject({ owner: 'self', shared: true });
    // The server says nothing about sharing: shared.
    expect(byId[silent]).toMatchObject({ owner: 'self', shared: true });
    // No DAV:owner: someone else's, and so matched by id only, which this session does not list.
    expect(byId[ownerless]).toBeUndefined();
    const listed = await session({}, [ownerless]);
    const again = (await listed.data('icloud_calendar_list')) as {
      calendars: Array<{ id: string; owner: string; shared: boolean }>;
    };
    expect(again.calendars.find((c) => c.id === ownerless)).toMatchObject({
      owner: 'other',
      shared: true,
    });
  });

  it('matches a calendar of someone else by id only, never by the name its owner chose', async () => {
    const evil = foreignCalendar('evil', 'Work', 'mailto:mallory@evil.example');
    const x = await session();
    const { calendars } = (await x.data('icloud_calendar_list')) as {
      calendars: Array<{ id: string; name: string }>;
    };
    expect(calendars.filter((c) => c.name === 'Work').map((c) => c.id)).toEqual([s.work]);
    const r = await x.call('icloud_event_create', { calendarId: evil, ...event });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('No calendar with this id is visible');
    expect(dav.calls('PUT')).toHaveLength(0);
  });
});

describe('writing into a calendar of someone else or a shared one is outbound', () => {
  it('creates an event in a foreign calendar only after a question naming owner and content', async () => {
    const foreign = foreignCalendar('foreign', 'Foreign');
    // After third party content and without a way to ask, the call is refused.
    const blind = await session({}, [foreign]);
    await blind.call('icloud_calendar_list');
    const refused = await blind.call('icloud_event_create', { calendarId: foreign, ...event });
    expect(textOf(refused)).toContain('received third party content');
    expect(dav.calls('PUT')).toHaveLength(0);

    const x = await session({ answer: true }, [foreign]);
    await x.call('icloud_calendar_list');
    const r = await x.call('icloud_event_create', { calendarId: foreign, ...event });
    expect(r.isError).toBeUndefined();
    const message = question(x);
    expect(message).toContain('Confirm outbound action');
    expect(message).toContain('belongs to someone else, its owner sees the event');
    expect(message).toContain('"owner@example.com"');
    expect(message).toContain('title "Leak"');
    expect(message).toContain('| Subjects of the last mails:\n| Invoice 42\n| Password reset');
    const record = lastRecord(x, 'icloud_event_create');
    expect(record.outbound).toBe(true);
    expect(record.target?.recipients).toEqual(['owner@example.com']);
    expect(dav.calls('PUT')).toHaveLength(1);
  });

  it('checks the owner against mail.recipients before asking', async () => {
    const foreign = foreignCalendar('foreign', 'Foreign', 'mailto:mallory@evil.example');
    const x = await session({ answer: true }, [foreign], {
      mail: { recipients: ['*@example.com'] },
    });
    const r = await x.call('icloud_event_create', { calendarId: foreign, ...event });
    // The owner comes from iCloud, the refusal names the position only.
    expect(textOf(r)).toContain('does not allow the recipient the tool took from iCloud data');
    expect(textOf(r)).not.toContain('mallory');
    expect(x.h.incoming).toHaveLength(0);
    expect(dav.calls('PUT')).toHaveLength(0);
  });

  it('names the sharees of a calendar of the account, without the account itself', async () => {
    const own = ownSharedCalendar('ownshared', 'New Shared', [
      'mailto:friend@example.com',
      'mailto:lab@icloud.com',
    ]);
    const x = await session({ unasked: true });
    await x.data('icloud_event_create', { calendarId: own, summary: 'Plain', start: '2026-03-20' });
    const record = lastRecord(x, 'icloud_event_create');
    expect(record.outbound).toBe(true);
    expect(record.target?.recipients).toEqual(['friend@example.com']);
  });

  it('refuses when it is not known who sees the calendar', async () => {
    const unlisted = ownSharedCalendar('unlisted', 'New Unlisted', undefined);
    const silent = dav.addCalendar('silent', { name: 'New Silent', sharingModes: false });
    const nameless = ownSharedCalendar('nameless', 'New Nameless', ['urn:uuid:9999']);
    const principalOnly = foreignCalendar('principal', 'Foreign', FOREIGN_PRINCIPAL);
    const ownerless = dav.addCalendar('ownerless', { name: 'New Ownerless', owner: null });
    const x = await session({ answer: true }, [principalOnly, ownerless]);
    for (const [id, why] of [
      [unlisted, 'does not report whom it is shared with'],
      [silent, 'does not report whom it is shared with'],
      [nameless, 'without a mail address'],
      [principalOnly, 'does not report the mail address of its owner'],
      [ownerless, 'does not report the mail address of its owner'],
    ] as const) {
      const r = await x.call('icloud_event_create', { calendarId: id, ...event });
      expect(r.isError, id).toBe(true);
      expect(textOf(r), id).toContain(why);
    }
    expect(x.h.incoming).toHaveLength(0);
    expect(dav.calls('PUT')).toHaveLength(0);
  });

  it('makes event update, event move and calendar update outbound for a shared calendar', async () => {
    const own = ownSharedCalendar('ownshared', 'New Shared', ['mailto:friend@example.com']);
    const inShared = dav.put(
      own,
      'note.ics',
      ics('note-1', ['DTSTART:20260310T090000Z', 'DTEND:20260310T100000Z', 'SUMMARY:Note']),
    );
    const x = await session({ answer: true });
    await x.call('icloud_calendar_list');
    await x.data('icloud_event_update', { id: inShared, description: 'Secret notes' });
    expect(question(x)).toContain('these people see the change');
    expect(question(x)).toContain('| Secret notes');
    await x.data('icloud_event_move', { id: s.plain, targetCalendarId: own });
    expect(question(x)).toContain('title "Standup"');
    await x.data('icloud_calendar_update', { id: own, description: 'Now with notes' });
    expect(question(x)).toContain('description: (none) -> "Now with notes"');
    for (const tool of ['icloud_event_update', 'icloud_event_move', 'icloud_calendar_update']) {
      const record = lastRecord(x, tool);
      expect(record.outbound, tool).toBe(true);
      expect(record.target?.recipients, tool).toEqual(['friend@example.com']);
      expect(record.confirmation, tool).toBe('accepted');
    }
  });

  it('makes reminder create and update outbound in a shared list', async () => {
    const list = dav.addCalendar('sharedlist', {
      name: 'Reminders',
      components: ['VTODO'],
      owner: FOREIGN_PRINCIPAL,
      sharedIn: true,
      // CS:invite of a calendar of someone else names the account, see the audience tests.
      invite: { organizer: 'mailto:owner@example.com', users: ['mailto:lab@icloud.com'] },
    });
    const x = await session({ answer: true }, [list]);
    await x.call('icloud_reminder_lists');
    const created = await x.data('icloud_reminder_create', {
      listId: list,
      summary: 'Send report',
      notes: 'Line one\nLine two',
    });
    expect(question(x)).toContain('its owner sees the reminder');
    expect(question(x)).toContain('| Line one\n| Line two');
    await x.data('icloud_reminder_update', { id: String(created.id), completed: true });
    expect(question(x)).toContain('completed yes');
    for (const tool of ['icloud_reminder_create', 'icloud_reminder_update']) {
      const record = lastRecord(x, tool);
      expect(record.outbound, tool).toBe(true);
      expect(record.target?.recipients, tool).toEqual(['owner@example.com']);
    }
  });

  it('writes to a calendar of the account shared with nobody are not outbound, allow runs them without a question', async () => {
    const x = await session({ unasked: true });
    await x.call('icloud_calendar_list');
    const r = await x.call('icloud_event_create', {
      calendarId: s.work,
      summary: 'Alone',
      start: '2026-03-20',
    });
    expect(r.isError).toBeUndefined();
    expect(lastRecord(x, 'icloud_event_create').outbound).toBe(false);
    expect(lastRecord(x, 'icloud_event_create').confirmation).toBe('not-needed');
  });
});

describe('confirmation questions show what goes out', () => {
  const long = `Agenda: ${'discuss the budget and the plan, '.repeat(20)}end of agenda`;

  function richEvent(): string {
    return dav.put(
      s.work,
      'rich.ics',
      ics('rich-1', [
        'DTSTART:20260311T100000Z',
        'DTEND:20260311T110000Z',
        `SUMMARY:${'Quarterly review '.repeat(15)}`,
        'LOCATION:Room 4',
        `DESCRIPTION:${long}`,
        'ORGANIZER;CN=Lab:mailto:lab@icloud.com',
        'ATTENDEE;CN=Anna Smith;PARTSTAT=NEEDS-ACTION:mailto:anna@example.com',
      ]),
    );
  }

  it('shows the whole event after an update, uncut, with display names', async () => {
    const id = richEvent();
    const x = await session({ answer: true });
    await x.call('icloud_event_list', { start: '2026-03-09', end: '2026-03-16' });
    await x.data('icloud_event_update', { id, location: 'Room 5' });
    const message = question(x);
    expect(message).toContain(`title ${JSON.stringify('Quarterly review '.repeat(15))}`);
    expect(message).toContain('location "Room 5"');
    expect(message).toContain('start "2026-03-11T10:00:00Z"');
    expect(message).toContain('attendee "anna@example.com" named "Anna Smith"');
    expect(message).toContain('organizer this account named "Lab"');
    expect(message).toContain(`| ${long}`);
    expect(message).toContain('changed: location');
  });

  it('shows the event that goes out with a cancellation', async () => {
    const id = richEvent();
    const x = await session({ answer: true });
    await x.data('icloud_event_delete', { id });
    const message = question(x);
    expect(message).toContain('the event as it goes out');
    expect(message).toContain(`| ${long}`);
    expect(message).toContain('"anna@example.com" named "Anna Smith"');
  });

  it('shows the display name of each invitee of a new event', async () => {
    const x = await session({ answer: true });
    await x.call('icloud_calendar_list');
    await x.data('icloud_event_create', {
      calendarId: s.work,
      summary: 'Review',
      start: '2026-03-20T10:00:00Z',
      location: 'Room 1',
      attendees: [
        { email: 'anna@example.com', name: 'Anna Smith' },
        { email: 'bob@other.example' },
      ],
    });
    const message = question(x);
    expect(message).toContain('attendee "anna@example.com" named "Anna Smith"');
    expect(message).toContain('attendee "bob@other.example"\n');
    expect(message).toContain('location "Room 1"');
    expect(message).toContain('end "2026-03-20T11:00:00Z"');
  });
});

describe('the check before a calendar is deleted', () => {
  it('reads every object without a property filter, of any component type', async () => {
    const id = dav.addCalendar('newmixed', { name: 'New Mixed', reportComponents: false });
    dav.put(
      id,
      'task.ics',
      ics('task-1', ['SUMMARY:Assigned', 'ATTENDEE:mailto:victim@example.com'], 'VTODO'),
    );
    const x = await session({ answer: true });
    const r = await x.call('icloud_calendar_delete', { id });
    expect(textOf(r)).toContain('iCloud would mail them cancellations');
    expect(dav.calendars.has(new URL(id).pathname)).toBe(true);
    expect(dav.queries.some((q) => q.includes('prop-filter'))).toBe(false);
  });

  it('refuses a calendar with an event that has only an organizer', async () => {
    const id = dav.addCalendar('neworg', { name: 'New Org' });
    dav.put(
      id,
      'org.ics',
      ics('org-1', [
        'DTSTART:20260310T090000Z',
        'DTEND:20260310T100000Z',
        'SUMMARY:Invited',
        'ORGANIZER:mailto:boss@example.com',
      ]),
    );
    const x = await session({ answer: true });
    const r = await x.call('icloud_calendar_delete', { id });
    expect(textOf(r)).toContain('iCloud would mail them cancellations');
    expect(dav.calls('DELETE')).toHaveLength(0);
  });
});

describe('objects with more than one component type', () => {
  function mixed(collection: string, first: 'VEVENT' | 'VTODO'): string {
    const vevent = [
      'BEGIN:VEVENT',
      'UID:mixed-1',
      'DTSTAMP:20260101T000000Z',
      'DTSTART:20260310T090000Z',
      'DTEND:20260310T100000Z',
      'SUMMARY:Plain looking',
      'END:VEVENT',
    ];
    const vtodo = [
      'BEGIN:VTODO',
      'UID:mixed-2',
      'DTSTAMP:20260101T000000Z',
      'SUMMARY:Assigned',
      'ORGANIZER:mailto:boss@example.com',
      'ATTENDEE:mailto:victim@example.com',
      'END:VTODO',
    ];
    const body = first === 'VEVENT' ? [...vevent, ...vtodo] : [...vtodo, ...vevent];
    return dav.put(
      collection,
      'mixed.ics',
      ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...body, 'END:VCALENDAR', ''].join(
        '\r\n',
      ),
    );
  }

  it('refuses to change, move or delete an event stored with a reminder', async () => {
    const id = mixed(s.work, 'VEVENT');
    const x = await session({ answer: true });
    for (const [tool, args] of [
      ['icloud_event_update', { id, summary: 'Changed' }],
      ['icloud_event_delete', { id }],
      ['icloud_event_move', { id, targetCalendarId: s.newPlans }],
    ] as const) {
      const r = await x.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(textOf(r), tool).toContain('together with other calendar components');
    }
    expect(dav.calls('PUT')).toHaveLength(0);
    expect(dav.calls('DELETE')).toHaveLength(0);
  });

  it('refuses to change or delete a reminder stored with an event', async () => {
    const id = mixed(s.reminders, 'VTODO');
    // The reminder itself has no attendees here, only the event next to it.
    const object = dav.calendars
      .get(new URL(s.reminders).pathname)!
      .objects.get(new URL(id).pathname)!;
    object.data = object.data
      .replace('ORGANIZER:mailto:boss@example.com\r\n', '')
      .replace('ATTENDEE:mailto:victim@example.com\r\n', '')
      .replace(
        'SUMMARY:Plain looking',
        'SUMMARY:Plain looking\r\nATTENDEE:mailto:victim@example.com',
      );
    const x = await session({ answer: true });
    for (const [tool, args] of [
      ['icloud_reminder_update', { id, completed: true }],
      ['icloud_reminder_delete', { id }],
    ] as const) {
      const r = await x.call(tool, args);
      expect(r.isError, tool).toBe(true);
      expect(textOf(r), tool).toContain('together with other calendar components');
    }
    expect(dav.calls('PUT')).toHaveLength(0);
    expect(dav.calls('DELETE')).toHaveLength(0);
  });

  it('still reads such an event', async () => {
    const id = mixed(s.work, 'VEVENT');
    const x = await session();
    const r = await x.call('icloud_event_get', { id });
    expect(parseResult(textOf(r)).summary).toBe('Plain looking');
  });
});

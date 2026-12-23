import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import {
  davSettings,
  isEnveloped,
  open,
  parseResult,
  seed,
  textOf,
  vcard,
  type Seeded,
  type Session,
} from './helpers/dav-tools.js';
import { BOOK, startMockDav, type MockDav } from './helpers/mock-dav.js';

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
  vi.useRealTimers();
  for (const x of sessions.splice(0)) {
    await x.h.close();
    await x.registry.close();
  }
  clearRegisteredSecrets();
});

async function session(extra: Parameters<typeof davSettings>[3] = {}): Promise<Session> {
  const x = await open(davSettings(dav, pki, {}, extra));
  sessions.push(x);
  return x;
}

const card = (name: string, uid: string, lines: string[]) =>
  dav.put(BOOK, `${name}.vcf`, vcard(uid, lines));

/** Only the clock: the sockets and timers of the servers keep running. */
function today(iso: string): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
}

type Obj = Record<string, unknown>;
const list = (value: unknown) => value as Obj[];

describe('read tools for contacts', () => {
  it('are untrusted reads of the contacts category', () => {
    const names = [
      'icloud_contact_export',
      'icloud_contact_birthdays',
      'icloud_contact_duplicates',
      'icloud_contact_changes',
    ];
    for (const name of names) {
      const tool = ALL_TOOLS.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.category).toBe('contacts');
      expect(tool?.access).toBe('read');
      expect(tool?.untrusted).toBe(true);
    }
  });
});

describe('icloud_contact_export', () => {
  it('exports every contact without photo data, groups left out', async () => {
    const x = await session();
    const r = await x.call('icloud_contact_export');
    expect(isEnveloped(textOf(r))).toBe(true);
    const data = parseResult(textOf(r));
    expect(data.cards).toBe(2);
    expect(data.cardsMissing).toBe(0);
    expect(data.photoOmitted).toBe(1);
    const text = String(data.vcard);
    expect(text.match(/BEGIN:VCARD/g)).toHaveLength(2);
    expect(text).toContain('EMAIL;TYPE=INTERNET;TYPE=WORK:anna@example.com');
    expect(text).toContain('FN:Bob Jones');
    expect(text).not.toContain('PHOTO');
    expect(text).not.toContain('QUJDREVGR0hJ');
    expect(text).not.toContain('X-ADDRESSBOOKSERVER');
    // The stored card keeps its photo, nothing was written.
    expect(dav.cards.get(new URL(s.anna).pathname)?.data).toContain('PHOTO');
    expect(dav.calls('PUT')).toHaveLength(0);
  });

  it('leaves out a photo that is a URL as well, also with a group prefix', async () => {
    card('carl', 'carl-uid', [
      'FN:Carl Archer',
      'item1.PHOTO;TYPE=PNG;VALUE=uri:https://gateway.icloud.com/contacts/abc',
      'item1.X-ABLabel:_$!<Other>!$_',
    ]);
    const x = await session();
    const data = await x.data('icloud_contact_export');
    expect(data.photoOmitted).toBe(2);
    expect(String(data.vcard)).not.toContain('gateway.icloud.com');
    expect(String(data.vcard)).toContain('FN:Carl Archer');
  });

  it('exports the given ids in this order, a repeated id once', async () => {
    const x = await session();
    const data = await x.data('icloud_contact_export', { ids: [s.bob, s.anna, s.bob] });
    expect(data.cards).toBe(2);
    const text = String(data.vcard);
    expect(text.indexOf('Bob Jones')).toBeLessThan(text.indexOf('Anna Smith'));
  });

  it('refuses a group, an unknown id and an id outside the account', async () => {
    const x = await session();
    for (const id of [s.group, `${s.bob}x`]) {
      const r = await x.call('icloud_contact_export', { ids: [id] });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('No contact with this id');
    }
    const outside = await x.call('icloud_contact_export', { ids: ['https://evil.example/a.vcf'] });
    expect(outside.isError).toBe(true);
    const empty = await x.call('icloud_contact_export', { ids: [] });
    expect(empty.isError).toBe(true);
  });

  it('cuts only between cards and names the cards that are missing', async () => {
    for (let i = 0; i < 5; i++) {
      card(`c${i}`, `c${i}-uid`, [`FN:Contact ${i}`, `NOTE:${'x'.repeat(150)}`]);
    }
    const x = await session({ limits: { maxOutputChars: 1000 } });
    const r = await x.call('icloud_contact_export');
    const text = textOf(r);
    expect(text).not.toContain('Output truncated');
    expect(text.length).toBeLessThan(1000 + 400);
    const data = parseResult(text);
    const cards = data.cards as number;
    expect(cards).toBeGreaterThanOrEqual(1);
    expect(cards).toBeLessThan(7);
    expect(data.cardsMissing).toBe(7 - cards);
    expect(data.note).toContain('card boundary');
    const body = String(data.vcard);
    expect(body.match(/BEGIN:VCARD/g)).toHaveLength(cards);
    expect(body.match(/END:VCARD/g)).toHaveLength(cards);
    expect(body).toMatch(/END:VCARD\s*$/);
  });

  it('gives no card at all when the first one alone is too large', async () => {
    card('aaa', 'aaa-uid', ['FN:Aaa Large', `NOTE:${'y'.repeat(900)}`]);
    const x = await session({ limits: { maxOutputChars: 1000 } });
    const data = await x.data('icloud_contact_export');
    expect(data.cards).toBe(0);
    expect(data.cardsMissing).toBe(3);
    expect(data.vcard).toBe('');
  });
});

describe('icloud_contact_birthdays', () => {
  const people = () => {
    card('a1', 'a1-uid', ['FN:Ann Full', 'BDAY:1990-03-12']);
    card('a2', 'a2-uid', ['FN:Ben NoYear', 'BDAY:--03-10']);
    card('a3', 'a3-uid', ['FN:Cy Apple', 'BDAY;X-APPLE-OMIT-YEAR=1604:1604-03-15']);
    card('a4', 'a4-uid', ['FN:Di Leap', 'BDAY:2000-02-29']);
    card('a5', 'a5-uid', ['FN:Ed Later', 'BDAY:1980-06-01']);
    card('a6', 'a6-uid', ['FN:Flo Compact', 'BDAY:19750311']);
    card('a7', 'a7-uid', ['FN:Gus Nobday']);
  };

  it('lists the window sorted by day with age only where the year is known', async () => {
    people();
    today('2026-03-10T08:00:00Z');
    const x = await session();
    const data = await x.data('icloud_contact_birthdays', { days: 10 });
    expect(data).toMatchObject({ timeZone: 'UTC', from: '2026-03-10', to: '2026-03-19', total: 4 });
    expect(list(data.birthdays).map((b) => [b.name, b.date, b.daysUntil, b.age])).toEqual([
      ['Ben NoYear', '2026-03-10', 0, undefined],
      ['Flo Compact', '2026-03-11', 1, 51],
      ['Ann Full', '2026-03-12', 2, 36],
      ['Cy Apple', '2026-03-15', 5, undefined],
    ]);
    expect(list(data.birthdays)[0]!.birthday).toBe('--03-10');
    expect(list(data.birthdays)[3]!.birthday).toBe('--03-15');
  });

  it('is empty without a birthday in the window and rejects values out of range', async () => {
    people();
    today('2026-09-01T00:00:00Z');
    const x = await session();
    const data = await x.data('icloud_contact_birthdays', { days: 7 });
    expect(data.total).toBe(0);
    expect(data.birthdays).toEqual([]);
    for (const days of [0, 367, 1.5]) {
      expect((await x.call('icloud_contact_birthdays', { days })).isError).toBe(true);
    }
  });

  it('puts 29 February on 1 March in a year that is not a leap year, with a note', async () => {
    card('leap', 'leap-uid', ['FN:Di Leap', 'BDAY:2000-02-29']);
    card('leap2', 'leap2-uid', ['FN:Ev Yearless', 'BDAY:--02-29']);
    today('2027-02-25T10:00:00Z');
    const x = await session();
    const data = await x.data('icloud_contact_birthdays', { days: 10 });
    const rows = list(data.birthdays);
    expect(rows.map((b) => [b.name, b.date, b.age])).toEqual([
      ['Di Leap', '2027-03-01', 27],
      ['Ev Yearless', '2027-03-01', undefined],
    ]);
    for (const row of rows) expect(String(row.note)).toContain('1 March');
  });

  it('keeps 29 February in a leap year and does not add a note', async () => {
    card('leap', 'leap-uid', ['FN:Di Leap', 'BDAY:2000-02-29']);
    today('2028-02-27T10:00:00Z');
    const x = await session();
    const rows = list((await x.data('icloud_contact_birthdays', { days: 5 })).birthdays);
    expect(rows.map((b) => [b.date, b.age, b.note])).toEqual([['2028-02-29', 28, undefined]]);
  });

  it('crosses the end of the year and counts a window of 366 days once per birthday', async () => {
    card('ny', 'ny-uid', ['FN:Ny Day', 'BDAY:1999-01-02']);
    card('dec', 'dec-uid', ['FN:Dec Day', 'BDAY:1999-12-31']);
    today('2026-12-30T10:00:00Z');
    const x = await session();
    const rows = list((await x.data('icloud_contact_birthdays', { days: 5 })).birthdays);
    expect(rows.map((b) => [b.name, b.date, b.age])).toEqual([
      ['Dec Day', '2026-12-31', 27],
      ['Ny Day', '2027-01-02', 28],
    ]);
    // 2027-02-28 to 2028-02-28 holds two 28 Februaries and 366 days.
    card('feb', 'feb-uid', ['FN:Feb Day', 'BDAY:--02-28']);
    today('2027-02-28T10:00:00Z');
    const year = list((await x.data('icloud_contact_birthdays', { days: 366 })).birthdays);
    expect(year.filter((b) => b.name === 'Feb Day').map((b) => b.date)).toEqual([
      '2027-02-28',
      '2028-02-28',
    ]);
    expect(year.filter((b) => b.name !== 'Feb Day')).toHaveLength(2);
  });

  it('decides what today is by the time zone, UTC without one', async () => {
    card('ann', 'ann-uid', ['FN:Ann Full', 'BDAY:1990-03-11']);
    today('2026-03-10T23:30:00Z');
    const x = await session();
    const utc = await x.data('icloud_contact_birthdays', { days: 1 });
    expect(utc).toMatchObject({ timeZone: 'UTC', from: '2026-03-10', total: 0 });
    const berlin = await x.data('icloud_contact_birthdays', { days: 1, timeZone: 'Europe/Berlin' });
    expect(berlin).toMatchObject({ timeZone: 'Europe/Berlin', from: '2026-03-11', total: 1 });
    expect(list(berlin.birthdays)[0]).toMatchObject({ date: '2026-03-11', daysUntil: 0, age: 36 });
    const bad = await x.call('icloud_contact_birthdays', { timeZone: 'Mars/Olympus' });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain('IANA');
  });

  it('counts a birthday that is no date and skips groups', async () => {
    card('odd', 'odd-uid', ['FN:Odd One', 'BDAY:--02-30']);
    dav.put(
      BOOK,
      'grp2.vcf',
      vcard('grp2', ['FN:Group', 'BDAY:--03-11', 'X-ADDRESSBOOKSERVER-KIND:group']),
    );
    today('2026-03-10T08:00:00Z');
    const x = await session();
    const data = await x.data('icloud_contact_birthdays', { days: 30 });
    expect(data.total).toBe(0);
    expect(data.unusableBirthdays).toBe(1);
  });
});

describe('icloud_contact_duplicates', () => {
  it('finds nothing in a book without duplicates', async () => {
    const x = await session();
    const data = await x.data('icloud_contact_duplicates');
    expect(data).toMatchObject({ totalGroups: 0, groups: [] });
  });

  it('groups by email with case ignored, phone by digits and name by words', async () => {
    card('d1', 'd1-uid', [
      'FN:Dora Dup',
      'N:Dup;Dora;;;',
      'EMAIL:Dora@Example.com',
      'TEL:0170 1234567',
    ]);
    card('d2', 'd2-uid', [
      'FN:Dup, Dora',
      'N:Dup;Dora;;;',
      'EMAIL:dora@example.COM',
      'TEL:+49 (170) 123 45 67',
    ]);
    card('d3', 'd3-uid', ['FN:Other Name', 'EMAIL:other@example.com', 'TEL:030 555']);
    const x = await session();
    const data = await x.data('icloud_contact_duplicates');
    const groups = list(data.groups);
    expect(groups.map((g) => [g.reason, g.match, g.size])).toEqual([
      ['email', 'dora@example.com', 2],
      ['phone', '701234567', 3],
      ['name', 'dora dup', 2],
    ]);
    const phone = groups[1]!;
    expect(list(phone.contacts).map((c) => c.value)).toEqual([
      '+49 170 1234567',
      '0170 1234567',
      '+49 (170) 123 45 67',
    ]);
    expect(data.totalGroups).toBe(3);
  });

  it('compares by the last 9 digits but not numbers shorter than 7 digits', async () => {
    card('p1', 'p1-uid', ['FN:Pia One', 'TEL:12345']);
    card('p2', 'p2-uid', ['FN:Pia Two', 'TEL:+49 12345']);
    card('p3', 'p3-uid', ['FN:Quin One', 'TEL:123 4567']);
    card('p4', 'p4-uid', ['FN:Quin Two', 'TEL:+1 123 4567']);
    card('p5', 'p5-uid', ['FN:Rob One', 'TEL:+49 30 12345678']);
    card('p6', 'p6-uid', ['FN:Rob Two', 'TEL:030 12345678']);
    const x = await session();
    const data = await x.data('icloud_contact_duplicates', { by: ['phone'] });
    const groups = list(data.groups);
    // 12345 is too short, 1234567 (7 digits) differs from 11234567, 030 12345678 equals +49 30 12345678 by its last 9.
    expect(groups.map((g) => g.match)).toEqual(['012345678']);
    expect(list(groups[0]!.contacts).map((c) => c.name)).toEqual(['Rob One', 'Rob Two']);
  });

  it('compares only what was asked for', async () => {
    card('d1', 'd1-uid', ['FN:Same Name', 'EMAIL:one@example.com', 'TEL:0170 7654321']);
    card('d2', 'd2-uid', ['FN:Same Name', 'EMAIL:two@example.com', 'TEL:0171 9999999']);
    const x = await session();
    expect(list((await x.data('icloud_contact_duplicates', { by: ['email'] })).groups)).toEqual([]);
    const names = list((await x.data('icloud_contact_duplicates', { by: ['name'] })).groups);
    expect(names.map((g) => [g.reason, g.match, g.size])).toEqual([['name', 'name same', 2]]);
    expect((await x.call('icloud_contact_duplicates', { by: ['nickname'] })).isError).toBe(true);
    expect((await x.call('icloud_contact_duplicates', { by: [] })).isError).toBe(true);
  });

  it('ignores accents and case in names, and a contact twice in one group counts once', async () => {
    card('m1', 'm1-uid', ['FN:Zoë  MÜLLER', 'EMAIL:z@example.com', 'EMAIL:Z@example.com']);
    card('m2', 'm2-uid', ['FN:zoe muller']);
    const x = await session();
    const groups = list((await x.data('icloud_contact_duplicates')).groups);
    expect(groups.map((g) => [g.reason, g.size])).toEqual([['name', 2]]);
  });

  it('does not compare group cards', async () => {
    dav.put(
      BOOK,
      'grp3.vcf',
      vcard('grp3', [
        'FN:Anna Smith',
        'X-ADDRESSBOOKSERVER-KIND:group',
        'X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:anna-uid',
      ]),
    );
    const x = await session();
    expect((await x.data('icloud_contact_duplicates')).totalGroups).toBe(0);
  });

  it('returns at most 100 groups and says so', async () => {
    for (let i = 0; i < 150; i++) {
      const n = String(i).padStart(3, '0');
      card(`x${n}a`, `x${n}a-uid`, [`FN:First ${n}`, `EMAIL:same${n}@example.com`]);
      card(`x${n}b`, `x${n}b-uid`, [`FN:Second ${n}`, `EMAIL:SAME${n}@example.com`]);
    }
    const x = await session();
    const data = await x.data('icloud_contact_duplicates', { by: ['email'] });
    expect(data.totalGroups).toBe(150);
    expect(data.truncated).toBe(true);
    expect(list(data.groups)).toHaveLength(100);
  });
});

describe('icloud_contact_changes', () => {
  const syncBodies = () =>
    dav.calls('REPORT', BOOK).filter((r) => r.body.includes('sync-collection'));

  it('returns only a new token without one', async () => {
    const x = await session();
    const first = await x.data('icloud_contact_changes');
    expect(isEnveloped(textOf(await x.call('icloud_contact_changes')))).toBe(true);
    expect(String(first.syncToken)).toMatch(/^data:,mock-sync-\d+$/);
    expect(first).not.toHaveProperty('changed');
    expect(first).not.toHaveProperty('deleted');
    expect(syncBodies()[0]!.body).toContain('<d:sync-token></d:sync-token>');
    expect(syncBodies()[0]!.headers.depth).toBe('0');
  });

  it('lists changed contacts with names, counts groups, and lists deleted ids', async () => {
    const x = await session();
    const { syncToken } = await x.data('icloud_contact_changes');
    const added = card('new', 'new-uid', ['FN:New Person']);
    dav.touch(s.bob);
    dav.touch(s.group);
    dav.cards.delete(new URL(s.anna).pathname);
    const data = await x.data('icloud_contact_changes', { syncToken });
    expect(
      list(data.changed)
        .map((c) => [c.id, c.name])
        .sort(),
    ).toEqual(
      [
        [added, 'New Person'],
        [s.bob, 'Bob Jones'],
      ].sort(),
    );
    expect(list(data.changed).every((c) => typeof c.etag === 'string')).toBe(true);
    expect(data.changedGroups).toBe(1);
    expect(data.deleted).toEqual([s.anna]);
    expect(data.syncToken).not.toBe(syncToken);
    // The new token starts from here.
    const again = await x.data('icloud_contact_changes', { syncToken: data.syncToken });
    expect(again).toMatchObject({ changed: [], deleted: [], changedGroups: 0 });
  });

  it('reads a card that changed right after an earlier read of the book', async () => {
    const x = await session();
    await x.data('icloud_contact_list');
    const { syncToken } = await x.data('icloud_contact_changes');
    card('quick', 'quick-uid', ['FN:Quick Add']);
    const data = await x.data('icloud_contact_changes', { syncToken });
    expect(list(data.changed).map((c) => c.name)).toEqual(['Quick Add']);
  });

  it('explains a token the server does not know, answered 412 as iCloud does', async () => {
    const x = await session();
    const r = await x.call('icloud_contact_changes', { syncToken: 'data:,never-issued' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('sync token');
    expect(textOf(r)).toContain('without a token');
    expect(textOf(r)).not.toContain('changed meanwhile');
  });

  it('explains a token the server refuses with 403 the same way', async () => {
    const x = await session();
    dav.bookInvalidTokenStatus = 403;
    try {
      const r = await x.call('icloud_contact_changes', { syncToken: 'data:,never-issued' });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('HTTP 403');
      expect(textOf(r)).toContain('without a token');
    } finally {
      dav.bookInvalidTokenStatus = 412;
    }
  });

  it('puts the token into the body escaped, and takes only printable ASCII of limited length', async () => {
    const x = await session();
    const nasty = `a"</d:sync-token><d:x a='1'>&amp;`;
    const r = await x.call('icloud_contact_changes', { syncToken: nasty });
    expect(r.isError).toBe(true);
    const body = syncBodies().at(-1)!.body;
    expect(body).toContain(
      '<d:sync-token>a&quot;&lt;/d:sync-token&gt;&lt;d:x a=&apos;1&apos;&gt;&amp;amp;</d:sync-token>',
    );
    expect(body.match(/<d:sync-token>/g)).toHaveLength(1);
    const before = syncBodies().length;
    for (const bad of ['', 'x'.repeat(1025), 'tab\there', 'line\nbreak', 'café', 'nul\u0000']) {
      const bad_ = await x.call('icloud_contact_changes', { syncToken: bad });
      expect(bad_.isError, JSON.stringify(bad)).toBe(true);
    }
    expect(syncBodies()).toHaveLength(before);
    const longest = await x.call('icloud_contact_changes', { syncToken: 'x'.repeat(1024) });
    expect(textOf(longest)).toContain('sync token');
    expect(syncBodies()).toHaveLength(before + 1);
  });

  it('stops when the abort signal fires during the request', async () => {
    const x = await session();
    const client = await (await x.registry.get('lab')).carddav();
    const during = new AbortController();
    dav.beforeRequest = (method) => {
      if (method === 'REPORT') during.abort();
    };
    await expect(client.syncChanges(undefined, { signal: during.signal })).rejects.toThrow(
      'cancelled',
    );
  });
});

import { describe, expect, it } from 'vitest';
import { davSuite, questions, storedText } from './helpers/dav-suite.js';
import { ics, textOf } from './helpers/dav-tools.js';

/*
 * icloud_event_move with MOVE. iCloud takes a UID once per account and does
 * not look at If-Match of a MOVE, the mock server does the same.
 */

const suite = davSuite();
const MOVE = 'icloud_event_move';
const raw = (summary: string, extra: string[] = []) =>
  ics('A1B2C3D4-0000-4000-8000-000000000001', [
    'DTSTART:20260310T090000Z',
    'DTEND:20260310T100000Z',
    `SUMMARY:${summary}`,
    ...extra,
  ]);
const shared = () =>
  suite.dav.addCalendar('team', {
    name: 'New Team',
    sharedOwner: true,
    invite: { users: ['mailto:friend@example.com'] },
  });
const pathOf = (id: string) => new URL(id).pathname;
const objects = (calendar: string) => suite.dav.calendars.get(pathOf(calendar))!.objects;

describe('icloud_event_move', () => {
  it('moves the stored event as it is, a file name that looks like a URL included', async () => {
    const id = suite.dav.put(suite.s.work, 'a:b.ics', raw('Lunch', ['X-NOTE:KEPT']));
    const x = await suite.session({ unasked: true });
    const moved = await x.data(MOVE, { id, targetCalendarId: suite.s.newPlans });
    expect(moved).toMatchObject({ movedFrom: id, calendarId: suite.s.newPlans });
    expect(moved).not.toHaveProperty('warning');
    expect(storedText(suite.dav, String(moved.id))).toContain('X-NOTE:KEPT');
    expect(objects(suite.s.newPlans).get(pathOf(String(moved.id)))!.etag).toBe(moved.etag);
    expect(objects(suite.s.work).has(pathOf(id))).toBe(false);
    expect(suite.dav.calls('PUT')).toHaveLength(0);
  });

  it('reads the ETag right before, as the server does not compare it', async () => {
    const id = suite.dav.put(suite.s.work, 'a.ics', raw('Lunch'));
    const x = await suite.session({ unasked: true });
    let reads = 0;
    suite.dav.beforeRequest = (method, path) => {
      // The first read is the one of the call, the change comes before the second.
      if (method === 'GET' && path === pathOf(id) && ++reads === 2) suite.dav.touch(id);
    };
    const r = await x.call(MOVE, { id, targetCalendarId: suite.s.newPlans });
    expect(textOf(r)).toContain('changed meanwhile');
    expect(suite.dav.calls('MOVE')).toHaveLength(0);
    expect(objects(suite.s.work).has(pathOf(id))).toBe(true);
  });

  it('reports a change that slipped in between the check and the move', async () => {
    const id = suite.dav.put(suite.s.work, 'a.ics', raw('Lunch'));
    const x = await suite.session({ unasked: true });
    suite.dav.beforeWrite = (method) => {
      if (method === 'MOVE') suite.dav.put(suite.s.work, 'a.ics', raw('Changed'));
    };
    const moved = await x.data(MOVE, { id, targetCalendarId: suite.s.newPlans });
    expect(String(moved.warning)).toContain('not what was checked and confirmed');
  });

  it('says so when the event cannot be read in the target', async () => {
    const id = suite.dav.put(suite.s.work, 'a.ics', raw('Lunch'));
    const x = await suite.session({ unasked: true });
    suite.dav.beforeRequest = (method, path) => {
      if (method === 'GET' && path.includes('/newplans/')) suite.dav.remove(path);
    };
    const moved = await x.data(MOVE, { id, targetCalendarId: suite.s.newPlans });
    expect(String(moved.warning)).toContain('could not be read in the target calendar');
  });

  it('cleans the event where it lies before other people get it', async () => {
    const target = shared();
    const id = suite.dav.put(
      suite.s.work,
      'a.ics',
      raw('Lunch').replace('PRODID:-//test//EN', 'PRODID:SECRET-PRODID'),
    );
    const x = await suite.session({ answer: true });
    const moved = await x.data(MOVE, { id, targetCalendarId: target });
    expect(questions(x)).toHaveLength(1);
    const [put] = suite.dav.calls('PUT');
    expect(pathOf(put!.url.startsWith('/') ? `https://x${put!.url}` : put!.url)).toBe(pathOf(id));
    expect(put!.headers['if-match']).toMatch(/^"e\d+"$/);
    expect(put!.body).not.toContain('SECRET-PRODID');
    expect(suite.dav.calls('MOVE')).toHaveLength(1);
    expect(storedText(suite.dav, String(moved.id))).not.toContain('SECRET-PRODID');
    expect(moved).not.toHaveProperty('warning');
  });

  it('never moves an uncleaned event, and puts the original back when the move fails', async () => {
    const target = shared();
    const original = raw('Lunch').replace('PRODID:-//test//EN', 'PRODID:SECRET-PRODID');
    const id = suite.dav.put(suite.s.work, 'a.ics', original);
    const x = await suite.session({ answer: true });
    suite.dav.beforeWrite = (method) => {
      if (method === 'PUT') suite.dav.touch(id);
    };
    expect((await x.call(MOVE, { id, targetCalendarId: target })).isError).toBe(true);
    expect(suite.dav.calls('MOVE')).toHaveLength(0);
    // Now the target has an object of this name, MOVE does not overwrite it.
    suite.dav.beforeWrite = undefined;
    suite.dav.put(target, 'a.ics', ics('A1B2C3D4-0000-4000-8000-000000000002', ['SUMMARY:Other']));
    const r = await x.call(MOVE, { id, targetCalendarId: target });
    expect(textOf(r)).toContain('the target already has this object');
    expect(suite.dav.calls('MOVE')).toHaveLength(1);
    expect(storedText(suite.dav, id)).toBe(original);
    expect(objects(target).get(`${pathOf(target)}a.ics`)!.data).toContain('SUMMARY:Other');
  });

  it('refuses an event with a control character in a part the move would leave out', async () => {
    const target = shared();
    // Cleaning drops PRODID, so the write back after a failed MOVE was the first to see the CR.
    const original = raw('Lunch').replace('PRODID:-//test//EN', 'PRODID:a\rb');
    const id = suite.dav.put(suite.s.work, 'a.ics', original);
    suite.dav.put(target, 'a.ics', ics('A1B2C3D4-0000-4000-8000-000000000002', ['SUMMARY:Other']));
    const x = await suite.session({ answer: true });
    for (const targetCalendarId of [target, suite.s.newPlans]) {
      const r = await x.call(MOVE, { id, targetCalendarId });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain('control characters');
    }
    expect(questions(x)).toHaveLength(0);
    expect(suite.dav.calls('PUT')).toHaveLength(0);
    expect(suite.dav.calls('MOVE')).toHaveLength(0);
    expect(storedText(suite.dav, id)).toBe(original);
  });

  it('puts an event back that is stored with LF line ends or a harmless control character', async () => {
    const target = shared();
    suite.dav.put(target, 'a.ics', ics('A1B2C3D4-0000-4000-8000-000000000002', ['SUMMARY:Other']));
    const original = raw('Lunch', ['DESCRIPTION:it\u0092s fine']).replace(
      'PRODID:-//test//EN',
      'PRODID:SECRET-PRODID',
    );
    const id = suite.dav.put(suite.s.work, 'a.ics', original.replace(/\r\n/g, '\n'));
    const x = await suite.session({ answer: true });
    const r = await x.call(MOVE, { id, targetCalendarId: target });
    expect(textOf(r)).toContain('the target already has this object');
    expect(textOf(r)).not.toContain('putting them back failed');
    expect(suite.dav.calls('PUT')).toHaveLength(2);
    expect(storedText(suite.dav, id)).toBe(original);
  });

  it('says so when the event cannot be put back after a failed move', async () => {
    const target = shared();
    const id = suite.dav.put(
      suite.s.work,
      'a.ics',
      raw('Lunch').replace('PRODID:-//test//EN', 'PRODID:SECRET-PRODID'),
    );
    suite.dav.put(target, 'a.ics', ics('A1B2C3D4-0000-4000-8000-000000000002', ['SUMMARY:Other']));
    const x = await suite.session({ answer: true });
    suite.dav.beforeWrite = (method) => {
      if (method === 'MOVE') suite.dav.touch(id);
    };
    const r = await x.call(MOVE, { id, targetCalendarId: target });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('the target already has this object');
    expect(textOf(r)).toContain('putting them back failed');
  });
});

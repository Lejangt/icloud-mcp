import { describe, expect, it } from 'vitest';
import { settingsSchema } from '../src/config/schema.js';
import { profileSettings } from '../src/cli/account-wizard.js';
import { renderSettingsDocument, syncSettingsDocument } from '../src/config/write.js';
import { parseSettingsText } from '../src/config/load.js';
import { toolDefinitionProblems } from '../src/server/registry.js';
import { selectTools } from '../src/server/server.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';
import { davSuite, questions } from './helpers/dav-suite.js';
import { textOf } from './helpers/dav-tools.js';
import { fakeSettings } from './helpers/fixtures.js';

/*
 * icloud_calendar_share, icloud_calendar_unshare and icloud_calendar_publish:
 * off until switched on, a question whatever the settings say, and only for
 * calendars of the account.
 */

const suite = davSuite();
const SHARING = ['icloud_calendar_share', 'icloud_calendar_unshare', 'icloud_calendar_publish'];
const on = {
  categories: { calendar: { tools: Object.fromEntries(SHARING.map((t) => [t, true])) } },
};
const session = (options: Parameters<typeof suite.session>[0] = {}) =>
  suite.session({ ...options, settings: { ...on, ...options.settings } });
const posts = () => suite.dav.calls('POST');
const calendar = (id: string) => suite.dav.calendars.get(new URL(id).pathname)!;
const share = (people: Array<[string, string]>, calendarId = suite.s.work) => ({
  calendarId,
  people: people.map(([email, access]) => ({ email, access })),
});

describe('the switches of the sharing tools', () => {
  it('are off unless the settings switch them on', () => {
    const names = (s: ReturnType<typeof fakeSettings>) =>
      selectTools(ALL_TOOLS, s).map((t) => t.name);
    const fresh = names(fakeSettings(['lab']));
    for (const tool of SHARING) expect(fresh, tool).not.toContain(tool);
    const enabled = names(fakeSettings(['lab'], on as never));
    for (const tool of SHARING) expect(enabled, tool).toContain(tool);
  });

  it('ask in a new file with everything on, and are off in every smaller profile and after config sync', () => {
    for (const profile of ['readonly', 'drafts', 'everyday', 'full'] as const) {
      const settings = settingsSchema.parse({ version: 1, ...profileSettings(profile, ALL_TOOLS) });
      const parsed = parseSettingsText(renderSettingsDocument(settings, ALL_TOOLS));
      for (const tool of SHARING) {
        expect(parsed.categories.calendar!.tools[tool], `${profile} ${tool}`).toBe(
          profile === 'full' || profile === 'readonly' ? 'ask' : 'off',
        );
      }
    }
    const synced = syncSettingsDocument('version: 1\n', ALL_TOOLS).text;
    for (const tool of SHARING) expect(synced).toContain(`${tool}: off`);
  });

  it('a tool that always asks must say what the question is about', () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'icloud_calendar_publish')!;
    expect(toolDefinitionProblems(tool)).toEqual([]);
    const bare = { ...tool, confirmTarget: undefined };
    expect(toolDefinitionProblems(bare as never)).toEqual([
      'icloud_calendar_publish: alwaysConfirm needs a confirmTarget',
    ]);
  });
});

describe('icloud_calendar_share', () => {
  it('asks with calendar, people and access, then shares', async () => {
    const x = await session({ answer: true });
    const r = await x.data(
      'icloud_calendar_share',
      share([
        ['Anna@Example.com', 'read'],
        ['bob@other.example', 'read-write'],
      ]),
    );
    const [q] = questions(x);
    expect(q).toContain('share calendar "Work"');
    expect(q).toContain('also all future ones');
    expect(q).toMatch(/May read:\n {2}"anna@example.com"/);
    expect(q).toMatch(/May read, change and delete events:\n {2}"bob@other.example"/);
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.headers['content-type']).toContain('application/xml');
    expect(posts()[0]!.body).toContain(
      '<cs:set><d:href>mailto:anna@example.com</d:href><cs:read/></cs:set>' +
        '<cs:set><d:href>mailto:bob@other.example</d:href><cs:read-write/></cs:set>',
    );
    expect(r.people).toEqual([
      { email: 'anna@example.com', access: 'read', listed: true },
      { email: 'bob@other.example', access: 'read-write', listed: true },
    ]);
    const record = x.audit.entries.find((e) => e.tool === 'icloud_calendar_share')!;
    expect(record).toMatchObject({ outbound: true, confirmation: 'accepted' });
    expect(record.target?.recipients).toEqual(['anna@example.com', 'bob@other.example']);
  });

  it('is refused without a question the user can answer, whatever the settings say', async () => {
    for (const confirm of ['auto', 'never'] as const) {
      const x = await session({
        settings: { confirmDestructive: confirm, safety: { outbound: { confirm } } } as never,
      });
      for (const [tool, args] of [
        ['icloud_calendar_share', share([['a@example.com', 'read']])],
        ['icloud_calendar_unshare', { calendarId: suite.s.work, emails: ['a@example.com'] }],
        ['icloud_calendar_publish', { calendarId: suite.s.work, publish: true }],
      ] as const) {
        const r = await x.call(tool, args);
        expect(r.isError, `${confirm} ${tool}`).toBe(true);
        expect(textOf(r)).toContain('only after the user confirmed it');
      }
    }
    expect(posts()).toHaveLength(0);
  });

  it('asks also with confirm never, and a declined question changes nothing', async () => {
    const x = await session({
      answer: false,
      settings: {
        confirmDestructive: 'never',
        safety: { outbound: { confirm: 'never' } },
      } as never,
    });
    const r = await x.call('icloud_calendar_share', share([['a@example.com', 'read']]));
    expect(textOf(r)).toContain('not confirmed');
    const p = await x.call('icloud_calendar_publish', { calendarId: suite.s.work, publish: true });
    expect(textOf(p)).toContain('not confirmed');
    expect(questions(x)).toHaveLength(2);
    expect(posts()).toHaveLength(0);
  });

  it('holds to mail.recipients, calendars.write and the owner of the calendar', async () => {
    const foreign = suite.dav.addCalendar('foreign', {
      name: 'Foreign',
      owner: '/456/principal/',
      sharedIn: true,
      invite: { organizer: 'mailto:owner@example.com', users: ['mailto:lab@icloud.com'] },
    });
    const x = await session({
      answer: true,
      allow: [foreign],
      account: { mail: { recipients: ['*@example.com'] } },
    });
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [share([['a@evil.example', 'read']]), /mail\.recipients/],
      [share([['a@example.com', 'read']], suite.s.family), /calendars\.write/],
      [share([['a@example.com', 'read']], suite.s.privateCal), /No calendar with this id/],
      [share([['a@example.com', 'read']], foreign), /belongs to someone else/],
      [share([['lab@icloud.com', 'read']]), /belongs to this account/],
      [
        share([
          ['A@example.com', 'read'],
          ['a@example.com', 'read-write'],
        ]),
        /given twice/,
      ],
      [share([['Anna <a@example.com>', 'read']]), /not a plain mail address/],
    ];
    for (const [args, why] of cases) {
      const r = await x.call('icloud_calendar_share', args);
      expect(r.isError, String(why)).toBe(true);
      expect(textOf(r)).toMatch(why);
    }
    expect(questions(x)).toHaveLength(0);
    expect(posts()).toHaveLength(0);
  });

  it('escapes an address in the request body', async () => {
    const x = await session({ answer: true });
    await x.call('icloud_calendar_share', share([["o'neil&co@example.com", 'read']]));
    for (const p of posts()) expect(p.body).not.toMatch(/&(?!amp;|apos;)/);
  });
});

describe('icloud_calendar_unshare', () => {
  it('asks, ends the access and says who is left', async () => {
    const c = calendar(suite.s.work);
    c.sharedOwner = true;
    c.invite = { users: ['mailto:anna@example.com', 'mailto:bob@other.example'] };
    const x = await session({ answer: true });
    const r = await x.data('icloud_calendar_unshare', {
      calendarId: suite.s.work,
      emails: ['anna@example.com'],
    });
    expect(questions(x)[0]).toContain('stop sharing calendar "Work"');
    expect(posts()[0]!.body).toContain(
      '<cs:remove><d:href>mailto:anna@example.com</d:href></cs:remove>',
    );
    expect(r).toMatchObject({ removed: ['anna@example.com'] });
    expect(c.invite!.users).toEqual(['mailto:bob@other.example']);
  });
});

describe('icloud_calendar_publish', () => {
  it('asks, publishes and returns the public link, then writes are refused', async () => {
    const x = await session({ answer: true });
    const r = await x.data('icloud_calendar_publish', { calendarId: suite.s.work, publish: true });
    expect(questions(x)[0]).toContain('publish calendar "Work". Anyone with the public link');
    expect(posts()[0]!.body).toContain('<cs:publish-calendar');
    expect(r).toMatchObject({ published: true, url: calendar(suite.s.work).publishUrl });
    const w = await x.call('icloud_event_create', {
      calendarId: suite.s.work,
      summary: 'x',
      start: '2026-03-20T10:00:00Z',
    });
    expect(textOf(w)).toContain('This calendar is published');
  });

  it('takes the link back without a question when it is allowed, else asks', async () => {
    calendar(suite.s.work).publishUrl = 'webcal://p01-caldav.icloud.com/published/2/abc';
    const undo = { calendarId: suite.s.work, publish: false };
    const strict = await session();
    const refused = await strict.call('icloud_calendar_publish', undo);
    expect(textOf(refused)).toContain('confirmChanges: always');
    expect(posts()).toHaveLength(0);
    const asked = await session({ answer: false });
    await asked.call('icloud_calendar_publish', undo);
    expect(questions(asked)).toEqual([expect.stringContaining('stop publishing calendar "Work"')]);
    expect(posts()).toHaveLength(0);
    const allowed = { calendar: { tools: { icloud_calendar_publish: 'allow' } } };
    const x = await session({
      settings: { confirmDestructive: 'always', categories: allowed } as never,
    });
    const r = await x.data('icloud_calendar_publish', { calendarId: suite.s.work, publish: false });
    expect(r).toEqual({ calendarId: suite.s.work, published: false });
    expect(posts()[0]!.body).toContain('<cs:unpublish-calendar');
    // Again: nothing to do, nothing sent.
    await x.data('icloud_calendar_publish', { calendarId: suite.s.work, publish: false });
    expect(posts()).toHaveLength(1);
  });

  it('does not report a calendar as published before iCloud shows it', async () => {
    suite.dav.beforePost = () => 202;
    const x = await session({ answer: true });
    const r = await x.data('icloud_calendar_publish', { calendarId: suite.s.work, publish: true });
    expect(r.published).toBe(false);
    expect(r.note).toContain('does not show the change yet');
    expect(r).not.toHaveProperty('url');
  });
});

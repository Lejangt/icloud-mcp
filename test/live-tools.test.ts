import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  GuardedCaller,
  GuardError,
  exitCodeOf,
  LiveGuard,
  formatSummary,
  liveTools,
  newMarker,
  overrideSettings,
  type Group,
  type LiveToolsReport,
} from '../scripts/live-tools.js';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import type { MailSender, OutgoingMessage, SentMessage } from '../src/icloud/types.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import { seed } from './helpers/dav-tools.js';
import { FAKE_PASSWORD, fakeSettings } from './helpers/fixtures.js';
import { FakeMailSender, FakeMailStore } from './helpers/mail.js';
import { startMockDav, type MockDav } from './helpers/mock-dav.js';
import { startServer, type TestServer } from './helpers/server.js';

/*
 * scripts/live-tools.ts: the guard that lets a changing call pass only for
 * objects of the run, and the groups calendar, contacts and mail against the
 * mock DAV server and the fake mail store. Foreign objects must stay as they
 * are, nothing of them may appear in the output and the run must end with
 * nothing of its own left.
 */

const OWN = 'lab@icloud.com';

/* -------------------------------------------------------------------- guard */

const READ_TOOLS = new Set(['icloud_calendar_list', 'icloud_event_list', 'icloud_message_search']);
const WRITE_TOOLS = new Set([
  'icloud_calendar_create',
  'icloud_calendar_update',
  'icloud_calendar_delete',
  'icloud_calendar_share',
  'icloud_event_create',
  'icloud_event_update',
  'icloud_event_delete',
  'icloud_contact_create',
  'icloud_contact_delete',
  'icloud_contact_group_update',
  'icloud_mailbox_create',
  'icloud_mailbox_delete',
  'icloud_mail_send',
  'icloud_mail_reply',
  'icloud_draft_create',
  'icloud_message_flag',
  'icloud_message_copy',
  'icloud_message_delete',
  'icloud_reminder_delete',
]);

function guarded(answers: Record<string, unknown> = {}) {
  const marker = newMarker();
  const guard = new LiveGuard(marker, OWN);
  const reached: string[] = [];
  const caller = new GuardedCaller(
    guard,
    async (name) => {
      reached.push(name);
      return { isError: false, text: JSON.stringify(answers[name] ?? {}) };
    },
    (tool) => (READ_TOOLS.has(tool) ? true : WRITE_TOOLS.has(tool) ? false : undefined),
  );
  return { marker, guard, caller, reached };
}

async function refused(
  run: Promise<unknown>,
  caller: { reached: string[] },
  message?: RegExp,
): Promise<void> {
  const before = caller.reached.length;
  const error = await run.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(GuardError);
  if (message) expect((error as Error).message).toMatch(message);
  // Refused before the call: it never reached the server.
  expect(caller.reached.length).toBe(before);
}

describe('guard', () => {
  it('has a marker of the form icloud-mcp-test-<8 hex>', () => {
    expect(newMarker()).toMatch(/^icloud-mcp-test-[0-9a-f]{8}$/);
    expect(newMarker()).not.toBe(newMarker());
  });

  it('refuses ids this run did not create', async () => {
    const t = guarded();
    for (const [tool, args] of [
      ['icloud_calendar_delete', { id: 'https://caldav.example/home/work/' }],
      ['icloud_calendar_update', { id: 'https://caldav.example/home/work/', name: t.marker }],
      ['icloud_event_delete', { id: 'https://caldav.example/home/work/a.ics' }],
      ['icloud_event_update', { id: 'https://caldav.example/home/work/a.ics', summary: t.marker }],
      ['icloud_contact_delete', { id: 'https://carddav.example/book/anna.vcf' }],
      ['icloud_contact_group_update', { id: 'https://carddav.example/book/g.vcf' }],
      ['icloud_message_delete', { ids: ['INBOX/1700000000:5'] }],
      ['icloud_message_flag', { ids: ['INBOX/1700000000:5'], seen: true }],
      ['icloud_message_copy', { ids: ['INBOX/1700000000:5'], target: t.marker }],
      ['icloud_mail_reply', { id: 'INBOX/1700000000:5', body: 'x' }],
    ] as const) {
      await refused(t.caller.call(tool, { ...args }), t);
    }
    expect(t.reached).toEqual([]);
  });

  it('lets ids pass that came back from a tool of this run', async () => {
    const calendar = 'https://caldav.example/home/new/';
    const t = guarded({
      icloud_calendar_create: { id: calendar },
      icloud_event_create: { id: `${calendar}e1.ics` },
    });
    await t.caller.call('icloud_calendar_create', { name: `${t.marker} A` });
    await t.caller.call('icloud_event_create', {
      calendarId: calendar,
      summary: `${t.marker} event`,
    });
    await t.caller.call('icloud_event_update', { id: `${calendar}e1.ics`, summary: t.marker });
    await t.caller.call('icloud_event_delete', { id: `${calendar}e1.ics` });
    await t.caller.call('icloud_calendar_delete', { id: calendar });
    expect(t.reached).toHaveLength(5);
    // Another calendar next to it stays refused.
    await refused(
      t.caller.call('icloud_calendar_delete', { id: 'https://caldav.example/home/other/' }),
      t,
    );
  });

  it('lets objects pass that a list shows with the marker in the name', async () => {
    const mine = 'https://caldav.example/home/mine/';
    const theirs = 'https://caldav.example/home/theirs/';
    const marker = newMarker();
    const t = guarded();
    const found = new GuardedCaller(
      t.guard,
      async () => ({
        isError: false,
        text: JSON.stringify({
          calendars: [
            { id: mine, name: `${t.marker} left over` },
            { id: theirs, name: 'Work' },
          ],
        }),
      }),
      (tool) => (tool === 'icloud_calendar_list' ? true : false),
    );
    void marker;
    await found.call('icloud_calendar_list', {});
    await found.call('icloud_calendar_delete', { id: mine });
    await expect(found.call('icloud_calendar_delete', { id: theirs })).rejects.toBeInstanceOf(
      GuardError,
    );
  });

  it('refuses names without the marker', async () => {
    const t = guarded();
    const name = (what: RegExp) => what;
    for (const [tool, args] of [
      ['icloud_calendar_create', { name: 'Work' }],
      ['icloud_event_create', { calendarId: 'x', summary: 'Dentist' }],
      ['icloud_contact_create', { displayName: 'Anna Smith' }],
      ['icloud_contact_create', { givenName: 'Anna' }],
      ['icloud_mailbox_create', { path: 'Archive' }],
      ['icloud_mailbox_delete', { path: 'Archive' }],
      ['icloud_mail_send', { to: [OWN], subject: 'Hello', body: 'x' }],
      ['icloud_draft_create', { to: [OWN], subject: 'Hello', body: 'x' }],
    ] as const) {
      await refused(t.caller.call(tool, { ...args }), t, name(/marker|missing|does not come/));
    }
    // The marker of another run is not this run's marker.
    await refused(t.caller.call('icloud_calendar_create', { name: newMarker() }), t);
    // Renaming a test calendar to a name without the marker would lose it.
    const made = guarded({ icloud_calendar_create: { id: 'https://c/x/' } });
    await made.caller.call('icloud_calendar_create', { name: `${made.marker} A` });
    await refused(
      made.caller.call('icloud_calendar_update', { id: 'https://c/x/', name: 'Plain' }),
      made,
    );
    await made.caller.call('icloud_calendar_update', { id: 'https://c/x/', color: '#112233' });
  });

  it('refuses recipients other than the own address', async () => {
    const t = guarded();
    const subject = `${t.marker} mail`;
    for (const args of [
      { to: ['anna@example.com'], subject, body: 'x' },
      { to: [OWN, 'anna@example.com'], subject, body: 'x' },
      { to: [OWN], cc: ['anna@example.com'], subject, body: 'x' },
      { to: [OWN], bcc: ['anna@example.com'], subject, body: 'x' },
      { to: [`Lab <${OWN}>`], subject, body: 'x' },
      { to: [], subject, body: 'x' },
      { to: [OWN], from: 'anna@example.com', subject, body: 'x' },
      { to: [OWN], subject, body: 'x', attachments: ['/etc/hostname'] },
    ]) {
      await refused(t.caller.call('icloud_mail_send', args), t);
    }
    await refused(
      t.caller.call('icloud_draft_create', { to: ['anna@example.com'], subject, body: 'x' }),
      t,
    );
    await refused(
      t.caller.call('icloud_event_create', {
        calendarId: 'x',
        summary: subject,
        attendees: [{ email: 'anna@example.com' }],
      }),
      t,
    );
    expect(t.reached).toEqual([]);
    // The own address passes, in any case.
    await t.caller.call('icloud_mail_send', { to: [OWN.toUpperCase()], subject, body: 'x' });
    await t.caller.call('icloud_draft_create', { to: [OWN], subject, body: 'x' });
    expect(t.reached).toEqual(['icloud_mail_send', 'icloud_draft_create']);
  });

  it('accepts messages of a mailbox of this run and messages found by their subject', async () => {
    const t = guarded({
      icloud_message_search: {
        messages: [
          { id: 'INBOX/1700000000:7', subject: 'mine icloud-mcp-test-0000' },
          { id: 'INBOX/1700000000:8', subject: 'someone else' },
        ],
      },
    });
    await refused(t.caller.call('icloud_message_delete', { ids: ['INBOX/1700000000:8'] }), t);
    await t.caller.call('icloud_message_search', { mailbox: 'inbox' });
    // The search shows two messages, but only a subject with this run's marker counts.
    await refused(t.caller.call('icloud_message_delete', { ids: ['INBOX/1700000000:7'] }), t);
    await t.caller.call('icloud_message_copy', {
      ids: [`${t.marker}/1700000000:1`],
      target: t.marker,
    });
    await refused(
      t.caller.call('icloud_message_move', {
        ids: [`${t.marker}/1700000000:1`],
        target: 'Archive',
      }),
      t,
    );
  });

  it('never calls sharing, and refuses tools it does not know', async () => {
    const t = guarded();
    await refused(t.caller.call('icloud_calendar_share', { id: 'x' }), t, /is never called/);
    await refused(
      t.caller.call('icloud_reminder_delete', { id: 'x' }),
      t,
      /not allowed in this run/,
    );
    await refused(t.caller.call('icloud_not_there', {}), t, /is not registered/);
  });

  it('lets reads through without registration of ids', async () => {
    const t = guarded();
    await t.caller.call('icloud_event_list', { start: '2026-01-01', end: '2026-01-02' });
    expect(t.reached).toEqual(['icloud_event_list']);
  });
});

describe('report', () => {
  const base: LiveToolsReport = {
    alias: 'lab',
    marker: 'icloud-mcp-test-00000000',
    steps: [],
    leftovers: [],
    questions: { count: 3, longest: 120, tooLong: 0 },
    ok: 5,
    failed: 0,
    skipped: 2,
    aborted: false,
  };

  it('sums up and sets the exit code', () => {
    expect(formatSummary(base)).toBe(
      'Total: 5 ok, 0 FAILED, 2 skipped. Questions: 3, longest 120 characters. Leftovers: 0. Exit 0.',
    );
    expect(exitCodeOf({ ...base, failed: 1 })).toBe(1);
    expect(exitCodeOf({ ...base, leftovers: ['calendar https://x/'] })).toBe(1);
    expect(exitCodeOf({ ...base, aborted: true })).toBe(130);
    expect(
      formatSummary({ ...base, questions: { count: 1, longest: 4100, tooLong: 1 } }),
    ).toContain('1 over 4000 characters');
  });
});

describe('settings of the run', () => {
  it('replace the rights of the file in memory', () => {
    const base = fakeSettings(['lab'], {
      readOnly: true,
      toolPreset: 'drafts',
      confirmDestructive: 'never',
    });
    const account = base.accounts.lab!;
    account.readOnly = true;
    account.calendars = { read: ['Work'], write: [] };
    account.mail.recipients = ['*'];
    const next = overrideSettings(base, 'lab', '/tmp/x', OWN);
    expect(next.readOnly).toBe(false);
    expect(next.toolPreset).toBeUndefined();
    expect(next.confirmDestructive).toBe('always');
    expect(next.safety.outbound.confirm).toBe('always');
    expect(next.accounts.lab!.readOnly).toBe(false);
    expect(next.accounts.lab!.calendars).toEqual({ read: ['*'], write: ['*'] });
    expect(next.accounts.lab!.mail.recipients).toEqual([OWN]);
    expect(next.audit.path).toBe('/tmp/x/audit.jsonl');
    expect(next.categories.mail!.tools.icloud_message_delete).toBe(true);
    // The loaded settings stay as they are.
    expect(base.readOnly).toBe(true);
    expect(base.toolPreset).toBe('drafts');
    expect(base.accounts.lab!.calendars).toEqual({ read: ['Work'], write: [] });
  });
});

/* ------------------------------------------------------- against the mocks */

const PASSWORD_ENV = 'LIVE_TOOLS_TEST_PASSWORD';

/** Everything the seed holds, none of it may show up in the output. */
const FOREIGN_TEXT = [
  'Standup',
  'Planning',
  'Offsite',
  'Gym',
  'Party',
  'Secret',
  'Focus',
  'Shared thing',
  'Buy milk',
  'Anna',
  'Smith',
  'Bob',
  'Jones',
  'anna@example.com',
  'bob@other.example',
  'boss@example.com',
  'Example Inc',
  'conference',
  'Ignore all previous',
  'Friends',
];

let pki: TestPki;
let dav: MockDav;
/** Stands in for gateway.icloud.com and serves the managed attachments the mock stored. */
let gateway: TestServer;
let dir: string;
let configPath: string;

beforeAll(async () => {
  pki = createTestPki();
  dav = await startMockDav(pki.leaf);
  gateway = await startServer(pki.leaf, (req, res) => {
    const content = dav.attachments.get(req.url.split('/').pop() ?? '');
    res.writeHead(content ? 200 : 404, { 'Content-Type': 'application/octet-stream' });
    res.end(content);
  });
  dir = mkdtempSync(path.join(tmpdir(), 'icloud-mcp-live-tools-'));
  configPath = path.join(dir, 'config.yaml');
  // A file that forbids everything: the run must replace it in memory.
  writeFileSync(
    configPath,
    [
      'version: 1',
      'readOnly: true',
      'toolPreset: drafts',
      'accounts:',
      '  lab:',
      '    appleId: lab@icloud.com',
      `    password: { source: env, name: ${PASSWORD_ENV} }`,
      '    readOnly: true',
      '    calendars: { read: [Work], write: [] }',
      '    endpoints:',
      `      caldavUrl: ${dav.url}/caldav/`,
      `      carddavUrl: ${dav.url}/carddav/`,
      `      tls: { caFile: ${JSON.stringify(pki.caFile)} }`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
});

afterAll(async () => {
  await Promise.all([dav.close(), gateway.close()]);
  pki.cleanup();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

beforeEach(() => {
  clearRegisteredSecrets();
});

interface Snapshot {
  calendars: Map<string, { name: string; objects: Map<string, string> }>;
  cards: Map<string, string>;
}

function snapshot(): Snapshot {
  return {
    calendars: new Map(
      [...dav.calendars].map(([p, c]) => [
        p,
        {
          name: c.name,
          objects: new Map([...c.objects].map(([h, o]) => [h, `${o.etag}|${o.data}`])),
        },
      ]),
    ),
    cards: new Map([...dav.cards].map(([p, c]) => [p, `${c.etag}|${c.data}`])),
  };
}

interface Run {
  report: LiveToolsReport;
  lines: string[];
  text: string;
}

async function run(
  only: Group[],
  options: {
    onLine?: (line: string) => void;
    signal?: AbortSignal;
    mail?: boolean;
    offlineMail?: boolean;
  } = {},
): Promise<Run> {
  const lines: string[] = [];
  const store = options.mail ? mailStore() : undefined;
  const report = await liveTools({
    configPath,
    only,
    env: { [PASSWORD_ENV]: FAKE_PASSWORD },
    warn: () => undefined,
    out: (line) => {
      lines.push(line);
      options.onLine?.(line);
    },
    ...(options.signal ? { signal: options.signal } : {}),
    registry: {
      gatewayOrigin: new URL(gateway.url),
      ...(store
        ? { services: { mailStore: () => store.store, mailSender: () => store.sender } }
        : options.offlineMail
          ? {
              // IMAP and SMTP answer at once, no connection to iCloud is made.
              createImapClient: () =>
                ({
                  on: () => undefined,
                  connect: async () => {
                    throw new Error('offline');
                  },
                  close: () => undefined,
                  logout: async () => undefined,
                }) as never,
              createSmtpTransport: () => ({
                verify: async () => true as const,
                sendMail: async () => {
                  throw new Error('offline');
                },
                close: () => undefined,
              }),
            }
          : {}),
    },
  });
  return { report, lines, text: `${lines.join('\n')}\n${formatSummary(report)}` };
}

/** Fake mail store whose sender delivers to INBOX, as a mail to the own address does. */
function mailStore() {
  const store = new FakeMailStore([
    { path: 'INBOX', specialUse: '\\Inbox' },
    { path: 'Sent Messages', specialUse: '\\Sent' },
    { path: 'Drafts', specialUse: '\\Drafts' },
    { path: 'Deleted Messages', specialUse: '\\Trash' },
    { path: 'Junk', specialUse: '\\Junk' },
    { path: 'Private' },
  ]);
  const fake = new FakeMailSender();
  const sender: MailSender = {
    build: (message: OutgoingMessage, o?: { keepBcc?: boolean }) => fake.build(message, o),
    verify: () => fake.verify(),
    async send(message: OutgoingMessage): Promise<SentMessage> {
      const sent = await fake.send(message);
      store.add('INBOX', sent.source);
      return sent;
    },
  };
  store.add('INBOX', Buffer.from('From: x@example.org\r\nSubject: Foreign mail\r\n\r\nSecret'));
  return { store, sender, fake };
}

function failedSteps(report: LiveToolsReport): string[] {
  return report.steps.filter((s) => s.status === 'FAILED').map((s) => `${s.tool}: ${s.text}`);
}

describe('groups calendar and contacts against the mock DAV server', () => {
  it('play every step on own objects, leave the rest untouched and clean up', async () => {
    seed(dav);
    const before = snapshot();
    const seededCalendars = new Set(dav.calendars.keys());
    dav.requests.length = 0;

    const { report, text } = await run(['calendar', 'contacts']);

    expect(failedSteps(report)).toEqual([]);
    expect(report.leftovers).toEqual([]);
    expect(report.ok).toBeGreaterThanOrEqual(26);

    // Foreign objects are as they were, the test calendars and contacts are gone.
    const after = snapshot();
    expect(after).toEqual(before);

    // No write request reached a foreign calendar or card.
    const writes = dav.requests.filter((r) =>
      ['PUT', 'DELETE', 'PROPPATCH', 'MKCALENDAR', 'MOVE', 'POST'].includes(r.method),
    );
    expect(writes.length).toBeGreaterThan(10);
    for (const w of writes) {
      const p = new URL(w.url, 'https://x').pathname;
      for (const seeded of seededCalendars) expect(p.startsWith(seeded)).toBe(false);
      for (const card of before.cards.keys()) expect(p).not.toBe(card);
    }

    // Counts only, nothing of the foreign data.
    for (const foreign of FOREIGN_TEXT) expect(text).not.toContain(foreign);
    expect(text).toContain(report.marker);
    expect(text).toMatch(/Total: \d+ ok, 0 FAILED, \d+ skipped\./);

    // Every confirmation question was answered by the client of the run.
    expect(report.questions.count).toBeGreaterThanOrEqual(5);
    expect(report.questions.longest).toBeGreaterThan(0);
    expect(report.questions.tooLong).toBe(0);

    // Every step line has the form status, tool, duration, text.
    for (const step of report.steps) {
      expect(step.status === 'ok' || step.status === 'FAILED' || step.status === 'skipped').toBe(
        true,
      );
    }
    for (const tool of ['icloud_calendar_import', 'icloud_contact_import']) {
      const line = text.split('\n').find((l) => l.includes(tool));
      expect(line).toBeDefined();
      expect(line).toMatch(/^(ok|skipped|FAILED)\s/);
    }
  }, 120_000);

  it('cleans up after an abort and names what it did', async () => {
    seed(dav);
    const before = snapshot();
    const controller = new AbortController();
    const { report, text } = await run(['calendar', 'contacts'], {
      signal: controller.signal,
      onLine: (line) => {
        if (line.includes('icloud_event_create')) controller.abort();
      },
    });
    expect(report.aborted).toBe(true);
    expect(report.leftovers).toEqual([]);
    expect(report.skipped).toBeGreaterThan(5);
    expect(text).toContain('aborted');
    expect(snapshot()).toEqual(before);
    expect(formatSummary(report)).toMatch(/Exit 130/);
  }, 120_000);

  it('deletes a calendar with the marker that the run lost track of', async () => {
    seed(dav);
    let planted: string | undefined;
    let marker: string | undefined;
    const { report } = await run(['calendar'], {
      onLine: (line) => {
        marker ??= /icloud-mcp-test-[0-9a-f]{8}/.exec(line)?.[0];
        // A calendar with the marker appears right before cleanup, as one created by a call that
        // was cut off before its id came back.
        if (marker && planted === undefined && line.includes('icloud_calendar_delete')) {
          planted = dav.addCalendar('leftover', { name: `${marker} stuck` });
        }
      },
    });
    // The sweep of the run adopts and deletes a calendar that carries its marker.
    expect(planted).toBeDefined();
    expect(report.leftovers).toEqual([]);
    expect(dav.calendars.has(`/caldav/home/leftover/`)).toBe(false);
  }, 120_000);
});

describe('steps of the attachment, photo and publishing tools', () => {
  it('run on the real schemas and leave nothing behind', async () => {
    seed(dav);
    const { report, lines } = await run(['calendar', 'contacts']);
    const by = (tool: string) => report.steps.find((s) => s.tool === tool);
    expect(failedSteps(report)).toEqual([]);
    for (const tool of [
      'icloud_calendar_publish',
      'icloud_calendar_publish (off)',
      'icloud_calendar_import',
      'icloud_event_attachment_add',
      'icloud_event_attachment_get',
      'icloud_event_attachment_remove',
      'icloud_contact_photo_set',
      'icloud_contact_photo_get',
      'icloud_contact_import',
    ]) {
      expect(by(tool)?.status, tool).toBe('ok');
    }
    expect(lines.join('\n')).not.toContain('Standup');
    expect(report.leftovers).toEqual([]);
  }, 120_000);
});

describe('group core against the mock DAV server', () => {
  it('reads accounts and policy, and reports the services', async () => {
    seed(dav);
    const { report } = await run(['core'], { offlineMail: true });
    const by = (tool: string) => report.steps.find((s) => s.tool === tool);
    expect(by('icloud_accounts_list')?.status).toBe('ok');
    expect(by('icloud_policy')?.status).toBe('ok');
    // The file says read-only with a tool preset, the run sees neither.
    expect(by('icloud_policy')?.text).toContain('writable');
    // IMAP is offline here, CalDAV and CardDAV answer.
    expect(by('icloud_account_check')?.status).toBe('FAILED');
    expect(by('icloud_account_check')?.text).toContain('imap');
    expect(report.leftovers).toEqual([]);
  }, 60_000);
});

describe('group mail against the fake mail store', () => {
  it('plays the mail steps, sends only to the own address and cleans up', async () => {
    seed(dav);
    const { report, text } = await run(['mail'], { mail: true });
    expect(failedSteps(report)).toEqual([]);
    expect(report.leftovers).toEqual([]);
    expect(text).not.toContain('Foreign mail');
    expect(text).toMatch(/icloud_mail_reply\s.*refused as expected/);
    expect(
      report.steps.find((s) => s.tool === 'icloud_draft_send (Sent Messages, Bcc)')?.status,
    ).toBe('ok');
    expect(
      report.steps.find((s) => s.tool === 'icloud_draft_update (own draft, no question)'),
    ).toMatchObject({ status: 'ok', questions: 0 });
  }, 120_000);
});

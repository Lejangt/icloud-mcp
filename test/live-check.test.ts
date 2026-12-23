import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ImapFlow, ImapFlowOptions } from 'imapflow';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  formatReport,
  liveCheck,
  type LiveCheckReport,
  type Status,
} from '../scripts/live-check.js';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import type { SmtpEnvelopeMail, SmtpTransportLike } from '../src/icloud/smtp-connection.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import { FAKE_PASSWORD } from './helpers/fixtures.js';
import { startMockDav, type MockDav } from './helpers/mock-dav.js';

/*
 * scripts/live-check.ts against the mock DAV server and fake IMAP and SMTP
 * clients. The script must only read: every DAV request is PROPFIND or
 * REPORT, the IMAP client allows only reading members (any other member
 * that is touched is a violation), every mailbox is opened read-only
 * (EXAMINE) and SMTP only logs in. The output must hold structure only.
 */

const ROOT = path.join(import.meta.dirname, '..');
const PASSWORD_ENV = 'LIVE_CHECK_TEST_PASSWORD';

/* ------------------------------------------------------------ IMAP fake */

/** Members of ImapFlow the script may touch. Everything else counts as a violation. */
const IMAP_READ_MEMBERS = new Set([
  'connect',
  'logout',
  'close',
  'on',
  'usable',
  'capabilities',
  'list',
  'getMailboxLock',
  'mailbox',
  'fetchAll',
  'fetchOne',
  'getQuota',
  // Checked by Promise resolution, the fake has none.
  'then',
]);

/** Fetch query keys that read without side effects (imapflow fetches source with BODY.PEEK). */
const FETCH_KEYS = new Set([
  'uid',
  'flags',
  'envelope',
  'size',
  'bodyStructure',
  'internalDate',
  'source',
]);

interface FakeMessage {
  uid: number;
  source: Buffer;
}

function mail(lines: string[]): Buffer {
  return Buffer.from(`${lines.join('\r\n')}\r\n`, 'latin1');
}

/** Newest first. */
const INBOX_MAIL = [
  mail([
    'Received: from p00-icloudmta-smtpin-example-1 by p00-mailgateway-smtp-example-1 with SMTP; Mon, 2 Mar 2026 10:00:01 +0000',
    'Received: from mx.example.org (mx.example.org [192.0.2.1])',
    '\tby p00-icloudmta-smtpin-example-1 with ESMTPS; Mon, 2 Mar 2026 10:00:00 +0000',
    'x-icl-score: 1',
    'Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=example.org',
    'Authentication-Results: dkim-verifier.icloud.com; dkim=pass header.d=example.org',
    'Received-SPF: pass',
    'Authentication-Results: spf.icloud.com; spf=pass smtp.mailfrom=alice@example.org',
    'Authentication-Results: dmarc.icloud.com; dmarc=pass header.from=bank.example',
    'From: Alice Example <alice@example.org>',
    'To: lab@icloud.com',
    'Subject: Top Secret Subject',
    'Message-ID: <a1@example.org>',
    '',
    'Confidential body text',
  ]),
  mail([
    'Authentication-Results: forged.invalid; dkim=pass header.d=bank.example',
    'From: Mallory <mallory@bank.example>',
    'Subject: Account Warning Secret',
    'Message-ID: <m1@bank.example>',
    '',
    'Click here',
  ]),
];

/** Newest first. */
const SENT_MAIL = [
  mail([
    'Received: from [10.0.0.2] by p00-smtp.mail.me.com with ESMTPSA; Mon, 2 Mar 2026 11:00:00 +0000',
    'From: lab@icloud.com',
    'To: Carol <carol@example.com>',
    'Subject: Sent Secret',
    'Message-ID: <dup@icloud.com>',
    '',
    'Hello Carol',
  ]),
  mail([
    'From: lab@icloud.com',
    'To: Carol <carol@example.com>',
    'Subject: Sent Secret',
    'Message-ID: <dup@icloud.com>',
    '',
    'Hello Carol',
  ]),
];

class FakeImap {
  usable = false;
  capabilities = new Map<string, boolean>([
    ['IMAP4REV1', true],
    ['SPECIAL-USE', true],
    ['MOVE', true],
    ['UIDPLUS', true],
    ['QUOTA', true],
  ]);
  mailbox: { path: string; uidValidity: bigint; exists: number } | false = false;
  readonly boxes = new Map<string, FakeMessage[]>([
    // Oldest first, as sequence numbers run: the last message is the newest.
    ['INBOX', [...INBOX_MAIL].reverse().map((source, i) => ({ uid: i + 1, source }))],
    ['Sent Messages', [...SENT_MAIL].reverse().map((source, i) => ({ uid: i + 1, source }))],
    ['Drafts', []],
    ['Deleted Messages', []],
    ['Junk', []],
    ['Project Phoenix', []],
  ]);

  constructor(
    readonly options: ImapFlowOptions,
    private readonly violations: string[],
    readonly locks: Array<{ path: string; readOnly: boolean }>,
  ) {}

  async connect() {
    this.usable = true;
  }
  async logout() {
    this.usable = false;
  }
  close() {
    this.usable = false;
  }
  on() {
    return this;
  }
  async list() {
    const special: Record<string, string> = {
      INBOX: '\\Inbox',
      'Sent Messages': '\\Sent',
      Drafts: '\\Drafts',
      'Deleted Messages': '\\Trash',
      Junk: '\\Junk',
    };
    return [...this.boxes.keys()].map((p) => ({
      path: p,
      name: p,
      delimiter: '/',
      flags: new Set<string>(),
      subscribed: true,
      ...(special[p] ? { specialUse: special[p], specialUseSource: 'extension' } : {}),
    }));
  }
  async getMailboxLock(p: string, opts: { readOnly?: boolean } = {}) {
    this.locks.push({ path: p, readOnly: opts.readOnly === true });
    if (opts.readOnly !== true) this.violations.push(`SELECT (read-write) of a mailbox`);
    this.mailbox = { path: p, uidValidity: 7n, exists: this.boxes.get(p)?.length ?? 0 };
    return { path: p, release: () => undefined };
  }
  private messages(): FakeMessage[] {
    return this.mailbox ? (this.boxes.get(this.mailbox.path) ?? []) : [];
  }
  private checkQuery(query: Record<string, unknown>) {
    for (const key of Object.keys(query)) {
      if (!FETCH_KEYS.has(key)) this.violations.push(`FETCH with ${key}`);
    }
  }
  private row(m: FakeMessage, seq: number, query: Record<string, unknown>) {
    const source = query.source;
    return {
      uid: m.uid,
      seq,
      flags: new Set<string>(),
      size: m.source.length,
      envelope: { subject: 'envelope subject', from: [{ address: 'alice@example.org' }] },
      ...(source
        ? {
            source:
              typeof source === 'object'
                ? m.source.subarray(0, (source as { maxLength: number }).maxLength)
                : m.source,
          }
        : {}),
    };
  }
  async fetchAll(range: string, query: Record<string, unknown>) {
    this.checkQuery(query);
    const [lo, hi] = range.split(':').map(Number) as [number, number];
    return this.messages()
      .map((m, i) => ({ m, seq: i + 1 }))
      .filter(({ seq }) => seq >= lo && seq <= hi)
      .map(({ m, seq }) => this.row(m, seq, query));
  }
  async fetchOne(uid: string, query: Record<string, unknown>) {
    this.checkQuery(query);
    const list = this.messages();
    const i = list.findIndex((m) => String(m.uid) === uid);
    return i === -1 ? false : this.row(list[i]!, i + 1, query);
  }
  async getQuota() {
    return { path: 'INBOX', storage: { usage: 5e9, limit: 50e9 } };
  }
  // Writing members, present so a call would succeed silently without the guard.
  async append() {
    return { uid: 1 };
  }
  async messageFlagsAdd() {
    return true;
  }
  async messageMove() {
    return {};
  }
  async mailboxCreate() {
    return { created: true };
  }
}

/** The fake behind a proxy that records every member outside IMAP_READ_MEMBERS. */
function guarded(fake: FakeImap, violations: string[]): ImapFlow {
  return new Proxy(fake, {
    get(target, prop) {
      if (typeof prop === 'symbol') return Reflect.get(target, prop);
      if (!IMAP_READ_MEMBERS.has(prop)) violations.push(`IMAP ${prop}`);
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as ImapFlow;
}

/* ------------------------------------------------------------ SMTP fake */

class FakeTransport implements SmtpTransportLike {
  verified = 0;
  constructor(private readonly violations: string[]) {}
  async verify(): Promise<true> {
    this.verified++;
    return true;
  }
  async sendMail(mail: SmtpEnvelopeMail): Promise<never> {
    this.violations.push(`SMTP send to ${mail.envelope.to.length} recipients`);
    throw new Error('sending is not allowed in the live check');
  }
  close() {}
}

/* ------------------------------------------------------------- the run */

let pki: TestPki;
let dav: MockDav;
let dir: string;
let configPath: string;

beforeAll(async () => {
  pki = createTestPki();
  dav = await startMockDav(pki.leaf);
  dir = mkdtempSync(path.join(tmpdir(), 'icloud-mcp-live-'));
  configPath = path.join(dir, 'config.yaml');
  writeFileSync(
    configPath,
    [
      'version: 1',
      'accounts:',
      '  lab:',
      '    appleId: lab@icloud.com',
      `    password: { source: env, name: ${PASSWORD_ENV} }`,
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
  await dav.close();
  pki.cleanup();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function seedCalendars(): void {
  dav.calendars.clear();
  dav.requests.length = 0;
  const home = dav.addCalendar('home', { name: 'Family Plans' });
  dav.put(
    home,
    'meeting.ics',
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:m1',
      'DTSTART:20260310T090000Z',
      'SUMMARY:Secret Board Meeting',
      'ORGANIZER:mailto:lab@icloud.com',
      'ATTENDEE:mailto:anna@example.com',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n'),
  );
  dav.put(
    home,
    'dentist.ics',
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:d1',
      'DTSTART:20260311T090000Z',
      'SUMMARY:Dentist Appointment',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n'),
  );
  // An event in the coming days with content a question cannot show (3.3).
  const soon = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '');
  dav.put(
    home,
    'noted.ics',
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:7D4D3C0E-1111-2222-3333-444455556666',
      `DTSTART:${soon}T090000Z`,
      'SUMMARY:Dentist Followup',
      'X-NOTE:Project Phoenix',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n'),
  );
  dav.addCalendar('tasks', { name: 'Shopping List', components: ['VTODO'] });
  dav.addCalendar('sharedout', {
    name: 'Team Roster',
    sharedOwner: true,
    invite: { users: ['mailto:bob@example.org'] },
    publishUrl: 'webcal://p01-caldav.icloud.com/published/2/roster',
  });
  dav.addCalendar('fromanna', {
    name: 'Anna Holidays',
    writable: false,
    sharedIn: true,
    owner: '/456/principal/',
    invite: { organizer: 'mailto:anna.owner@example.net', users: ['mailto:lab@icloud.com'] },
  });
  dav.addCalendar('nomodes', { name: 'Private Diary', sharingModes: false });
}

interface Run {
  report: LiveCheckReport;
  text: string;
  violations: string[];
  locks: Array<{ path: string; readOnly: boolean }>;
  transports: FakeTransport[];
}

async function run(showNames = false): Promise<Run> {
  const violations: string[] = [];
  const locks: Array<{ path: string; readOnly: boolean }> = [];
  const transports: FakeTransport[] = [];
  const warnings: string[] = [];
  const report = await liveCheck({
    configPath,
    showNames,
    env: { [PASSWORD_ENV]: FAKE_PASSWORD },
    warn: (m) => warnings.push(m),
    registry: {
      createImapClient: (options) => guarded(new FakeImap(options, violations, locks), violations),
      createSmtpTransport: () => {
        const t = new FakeTransport(violations);
        transports.push(t);
        return t;
      },
    },
  });
  return { report, text: formatReport(report), violations, locks, transports };
}

beforeEach(() => {
  seedCalendars();
  clearRegisteredSecrets();
});

describe('live check', () => {
  it('makes only reading requests', async () => {
    const r = await run();
    // DAV: only PROPFIND and REPORT, every REPORT a calendar-query.
    const methods = new Set(dav.requests.map((q) => q.method));
    expect([...methods].sort()).toEqual(['PROPFIND', 'REPORT']);
    for (const q of dav.calls('REPORT')) expect(q.body).toContain('calendar-query');
    // IMAP: nothing outside the reading members, every mailbox opened with EXAMINE.
    expect(r.violations).toEqual([]);
    expect(r.locks.length).toBeGreaterThan(0);
    expect(r.locks.every((l) => l.readOnly)).toBe(true);
    // SMTP: login only.
    expect(r.transports.length).toBe(1);
    expect(r.transports[0]!.verified).toBe(1);
  });

  it('the IMAP guard catches a writing member', async () => {
    const violations: string[] = [];
    const client = guarded(new FakeImap({} as ImapFlowOptions, violations, []), violations);
    await client.append('INBOX', Buffer.from('x'));
    await client.getMailboxLock('INBOX', { readOnly: false });
    expect(violations).toEqual(['IMAP append', 'SELECT (read-write) of a mailbox']);
  });

  it('answers every point', async () => {
    const { report } = await run();
    expect(report.alias).toBe('lab');
    const expected: Record<string, Status> = {
      '1.1': 'ok',
      '1.2': 'ok',
      '1.3': 'ok',
      '1.4': 'ok',
      '2.1': 'ok',
      '2.2': 'ok',
      '2.3': 'ok',
      // The calendar without CS:allowed-sharing-modes counts as shared.
      '2.4': 'differs',
      '3.1': 'ok',
      '3.2': 'ok',
      // The fixtures carry a UID that is not technical (m1) and an X- property.
      '3.3': 'differs',
      '4': 'ok',
      '5.1': 'ok',
      '5.2': 'ok',
      '5.3': 'ok',
      '5.4': 'ok',
      '6.1': 'differs',
      '6.2': 'differs',
      '7': 'ok',
      '8': 'undetermined',
    };
    expect(Object.fromEntries(report.results.map((r) => [r.id, r.status]))).toEqual(expected);
    const text = (id: string) => report.results.find((r) => r.id === id)!.text;
    expect(text('2.2')).toContain('5 calendars: 2 own and not shared, 2 own and shared, 1 of');
    expect(text('2.2')).toContain('1 of someone else, 1 published');
    expect(text('2.1')).toContain('CS:publish-url on 1/5, CS:pre-publish-url on 5/5');
    expect(text('2.3')).toContain('1 mailto');
    expect(text('3.2')).toContain('server matched 1, 1 of 3 event objects have attendees');
    // The mock ignores the time range, so every event of the calendars counts.
    expect(text('3.3')).toContain(
      'hidden content in 2 of 3 events of the next 30 days on 4 calendars',
    );
    expect(report.results.find((r) => r.id === '3.3')!.details).toEqual(['UID: 1', 'X-NOTE: 1']);
    expect(text('6.2')).toContain('topmost by p00-smtp.mail.me.com');
    const inbox = report.results.find((r) => r.id === '7')!;
    expect(inbox.text).toContain('for 1 of 1 message from outside among the newest 2');
    expect(inbox.details[0]).toContain('Authentication-Results inside 3, outside 1');
    expect(inbox.details[0]).toContain('topmost Received by mailgateway, smtpin');
    expect(inbox.details[0]).toContain(
      'authserv-id dmarc.icloud.com, dkim-verifier.icloud.com, spf.icloud.com',
    );
    expect(inbox.details[0]).toContain('trusted (spf, dkim, dmarc)');
    expect(inbox.details[1]).toContain('no Received header');
    expect(inbox.details[1]).toContain('no trusted result');
  });

  it('reports own calendars that count as published without a link', async () => {
    dav.addCalendar('odd', { name: 'Odd', publishXml: 'pending' });
    const { report } = await run();
    const point = (id: string) => report.results.find((r) => r.id === id)!;
    expect(point('2.1').status).toBe('differs');
    expect(point('2.2').status).toBe('differs');
    expect(point('2.2').text).toContain('1 own calendar counts as published although');
  });

  it('prints structure only, no content, names or secrets', async () => {
    const { text } = await run();
    for (const secret of [
      FAKE_PASSWORD,
      'Top Secret Subject',
      'Confidential',
      'Account Warning',
      'Alice',
      'alice@',
      'mallory',
      'Carol',
      'carol@',
      'Sent Secret',
      'Secret Board Meeting',
      'Dentist',
      'anna@',
      'anna.owner',
      'bob@',
      'Family Plans',
      'Shopping List',
      'Team Roster',
      'Anna Holidays',
      'Private Diary',
      'Project Phoenix',
      'Sent Messages',
      'mx.example.org',
      '192.0.2.1',
      '/123/',
      '/456/',
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    expect(text).toContain('account "lab" (lab@icloud.com)');
    expect(text).toMatch(/cal1 \(home\)/);
  });

  it('shows calendar and mailbox names with --show-names', async () => {
    const { text, report } = await run(true);
    expect(text).toContain('"Family Plans"');
    expect(text).toContain('"Private Diary"');
    expect(report.results.find((r) => r.id === '5.3')!.text).toContain('"Sent Messages"');
    // Still no message content.
    expect(text).not.toContain('Top Secret Subject');
    expect(text).not.toContain(FAKE_PASSWORD);
  });

  it('calls no writing method in its source', () => {
    const source = readFileSync(path.join(ROOT, 'scripts/live-check.ts'), 'utf8');
    for (const call of [
      /\.put\(/,
      /\.delete\(/,
      /\.mkcalendar\(/,
      /\.mkcol\(/,
      /\.proppatch\(/,
      /\.send\(/,
      /\.append\(/,
      /\.setFlags\(/,
      /\.move\(/,
      /\.copy\(/,
      /\.expunge\(/,
      /\.withMailbox\(/,
      /\.getMailboxLock\(/,
      /sendMail/,
      /(create|rename|delete)Mailbox/,
      /(create|update|delete)(Object|Calendar|Card)/,
      /message(Flags|Move|Copy|Delete)/,
      /mailbox(Create|Rename|Delete|Subscribe)/,
    ]) {
      expect(source, String(call)).not.toMatch(call);
    }
  });

  it('is not published and has an npm script', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      files: string[];
      scripts: Record<string, string>;
    };
    expect(pkg.files.some((f) => f.replace(/^!/, '').startsWith('scripts'))).toBe(false);
    expect(pkg.scripts['live-check']).toBe('tsx scripts/live-check.ts');
  });
});

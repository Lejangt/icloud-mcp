/*
 * Read-only check of the assumptions that only a real iCloud account can
 * answer. Run by hand, never in CI and not part of the npm package:
 *
 *   npx tsx scripts/live-check.ts [--config <path>] [--show-names] [alias]
 *   npm run live-check -- [--config <path>] [--show-names] [alias]
 *
 * Settings, file trust and secrets come from src/config/load.ts and the
 * account registry of src/icloud/accounts.ts, the same clients the server
 * uses. Only reading requests are made: PROPFIND and REPORT over CalDAV and
 * CardDAV, SMTP login and QUIT without a message, IMAP LIST, EXAMINE, FETCH
 * with BODY.PEEK and GETQUOTAROOT. test/live-check.test.ts runs this script
 * against the mock DAV server and fake IMAP and SMTP clients and fails on
 * any writing call.
 *
 * The output holds structure only: counts, flags, host names of iCloud
 * servers and header names. Never subjects, bodies, contacts, event titles,
 * addresses other than the account's own, or secrets. Calendar and mailbox
 * names only with --show-names, otherwise an index and a shortened id.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { ImapFlow, ListResponse } from 'imapflow';
import { printable } from '../src/cli/describe.js';
import { messageIdOf, SENT_SCAN_LIMIT } from '../src/cli/checks.js';
import { loadSettings } from '../src/config/load.js';
import { mailAddressOf } from '../src/config/schema.js';
import type { AccountSettings } from '../src/config/types.js';
import {
  type AccountClients,
  type AccountRegistryOptions,
  createAccountRegistry,
} from '../src/icloud/accounts.js';
import type { CalendarInfo, CalDavClient } from '../src/icloud/caldav.js';
import {
  dav,
  findChild,
  findChildren,
  NS,
  qname,
  textContent,
  type DavResource,
} from '../src/icloud/dav.js';
import { caldavName, discoverHome } from '../src/icloud/discovery.js';
import { ICloudError, scrubErrorMessage } from '../src/icloud/errors.js';
import { IcalRunner } from '../src/icloud/ical-runner.js';
import {
  authenticationResults,
  icloudAuthBlock,
  icloudHop,
  isIcloudHost,
  receivedBy,
} from '../src/icloud/message.js';
import type { MailStore } from '../src/icloud/types.js';

export type Status = 'ok' | 'differs' | 'undetermined';

export interface CheckResult {
  /** Point of the check, for example "2.3". */
  id: string;
  status: Status;
  text: string;
  /** Extra lines, structure only. */
  details: string[];
}

export interface LiveCheckReport {
  alias: string;
  /** The account's own mail address, the only address the output names. */
  address?: string;
  results: CheckResult[];
}

export interface LiveCheckOptions {
  configPath?: string;
  alias?: string;
  /** Show calendar and mailbox names instead of index and shortened id only. */
  showNames?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Receives warnings of the settings loader. Defaults to stderr. */
  warn?: (message: string) => void;
  /** Only for tests: hooks of the account registry (fake IMAP and SMTP, DNS). */
  registry?: Pick<AccountRegistryOptions, 'davLookup' | 'createImapClient' | 'createSmtpTransport'>;
}

/** Newest INBOX messages whose header structure is reported. */
const INBOX_SCAN = 5;
/** Bytes fetched per message, enough for the header. */
const HEADER_BYTES = 64 * 1024;
/** Calendars tried at most for the calendar-query checks, each query reads every object. */
const QUERY_CALENDARS = 5;
/** Days ahead whose events 3.3 looks at. */
const HIDDEN_DAYS = 30;
/** Longest property name 3.3 prints. */
const MAX_NAME = 60;
const MAX_HEADER_VALUE = 4000;

const cs = (local: string) => qname(NS.CALSERVER, local);

/** The calendar properties the CalDAV client asks for, read again here to see what iCloud sends. */
const SHARING_PROPS = [
  dav('resourcetype'),
  dav('owner'),
  cs('invite'),
  cs('shared-url'),
  cs('allowed-sharing-modes'),
  cs('publish-url'),
  cs('pre-publish-url'),
];

const ATTENDEE_QUERY =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' +
  '<d:prop><d:getetag/></d:prop>' +
  '<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">' +
  '<c:prop-filter name="ATTENDEE"/>' +
  '</c:comp-filter></c:comp-filter></c:filter>' +
  '</c:calendar-query>';

/* ------------------------------------------------------------- formatting */

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

function errorText(err: unknown, showNames: boolean): string {
  let text = scrubErrorMessage(err);
  // Error texts can quote mailbox or calendar names.
  if (!showNames) text = text.replace(/"[^"]*"/g, '"..."');
  return printable(text, 200);
}

/** Last path segment of a calendar id, cut to 8 characters, only safe characters. */
function shortId(id: string): string {
  let segment: string;
  try {
    segment = new URL(id).pathname.split('/').filter(Boolean).pop() ?? '';
  } catch {
    segment = '';
  }
  const safe = segment.replace(/[^A-Za-z0-9._-]/g, '?');
  return safe.length > 8 ? `..${safe.slice(-8)}` : safe || '?';
}

function hostName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const host = value.replace(/\.$/, '').toLowerCase();
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) && host.length <= 253 ? host : undefined;
}

/** An iCloud host by name, any other host only as "a non-iCloud host". */
function serverHost(value: string | undefined): string {
  const host = hostName(value);
  if (host === undefined) return value === undefined ? 'no host' : 'an unreadable host';
  return isIcloudHost(host) ? host : 'a non-iCloud host';
}

function headerNameOf(key: string): string {
  const name = key.replace(/[^A-Za-z0-9-]/g, '?');
  return name.length > 40 ? `${name.slice(0, 40)}...` : name;
}

/* ---------------------------------------------------------------- headers */

interface HeaderLine {
  /** Lower case header name, as mailparser's headerLines. */
  key: string;
  /** The raw line with its continuation lines. */
  line: string;
  /** The name as written. */
  name: string;
}

/** Header lines of a message source in their order, continuation lines joined. */
export function headerLinesOf(source: Buffer): HeaderLine[] {
  const text = source.toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const head = end === -1 ? text : text.slice(0, end);
  const out: HeaderLine[] = [];
  for (const raw of head.split(/\r?\n/)) {
    const last = out[out.length - 1];
    if (/^[ \t]/.test(raw)) {
      if (last) last.line += `\r\n${raw}`;
      continue;
    }
    const colon = raw.indexOf(':');
    if (colon <= 0) continue;
    const name = raw.slice(0, colon).trim();
    out.push({ key: name.toLowerCase(), line: raw, name });
  }
  return out;
}

function valueOf(line: string): string {
  const colon = line.indexOf(':');
  return line
    .slice(colon + 1)
    .slice(0, MAX_HEADER_VALUE)
    .replace(/\r?\n[ \t]+/g, ' ')
    .trim();
}

/** True when the object holds a VEVENT and an ATTENDEE property outside of alarms. */
function hasEventAttendee(data: string): boolean {
  const unfolded = data.replace(/\r?\n[ \t]/g, '');
  if (!/^BEGIN:VEVENT\s*$/im.test(unfolded)) return false;
  const withoutAlarms = unfolded.replace(/^BEGIN:VALARM\s*$[\s\S]*?^END:VALARM\s*$/gim, '');
  return /^ATTENDEE[;:]/im.test(withoutAlarms);
}

/* ----------------------------------------------------------------- checks */

interface Context {
  clients: AccountClients;
  account: AccountSettings;
  showNames: boolean;
  results: CheckResult[];
}

function add(ctx: Context, id: string, status: Status, text: string, details: string[] = []) {
  ctx.results.push({ id, status, text, details });
}

function failure(ctx: Context, id: string, what: string, err: unknown): void {
  add(ctx, id, 'undetermined', `${what}: ${errorText(err, ctx.showNames)}`);
}

async function attempt<T>(
  ctx: Context,
  id: string,
  what: string,
  run: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await run();
  } catch (err) {
    failure(ctx, id, what, err);
    return undefined;
  }
}

function hostNote(found: URL, configured: URL): string {
  return found.host === configured.host
    ? `on the configured host ${found.host}`
    : `on partition host ${found.host} (configured ${configured.host})`;
}

/** 1: logins. Returns the clients that work. */
async function checkLogins(ctx: Context): Promise<{
  caldav?: CalDavClient;
  store?: MailStore;
}> {
  const { clients } = ctx;
  const out: { caldav?: CalDavClient; store?: MailStore } = {};
  await attempt(ctx, '1.1', 'CalDAV login', async () => {
    const caldav = await clients.caldav();
    const home = await caldav.homeSet();
    add(ctx, '1.1', 'ok', `CalDAV login works, calendar home ${hostNote(home, caldav.serverUrl)}`);
    out.caldav = caldav;
  });
  await attempt(ctx, '1.2', 'CardDAV login', async () => {
    const carddav = await clients.carddav();
    const book = await carddav.addressBook();
    add(ctx, '1.2', 'ok', `CardDAV login works, address book ${hostNote(book, carddav.serverUrl)}`);
  });
  await attempt(ctx, '1.3', 'IMAP login', async () => {
    const store = await clients.imap();
    const boxes = await store.listMailboxes();
    add(
      ctx,
      '1.3',
      'ok',
      `IMAP login works on ${clients.endpoints.imap.host}, ${plural(boxes.length, 'mailbox', 'mailboxes')}`,
    );
    out.store = store;
  });
  await attempt(ctx, '1.4', 'SMTP login', async () => {
    await (await clients.smtp()).verify();
    add(
      ctx,
      '1.4',
      'ok',
      `SMTP login works on ${clients.endpoints.smtp.host}, QUIT after login, nothing was sent`,
    );
  });
  return out;
}

type HrefKind = 'own principal' | 'other principal' | 'mailto' | 'urn:uuid' | 'other' | 'missing';

function hrefKind(href: string | undefined, base: URL, principal: URL): HrefKind {
  if (href === undefined) return 'missing';
  if (/^mailto:/i.test(href)) return 'mailto';
  if (/^urn:uuid:/i.test(href)) return 'urn:uuid';
  try {
    const url = new URL(href, base);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'other';
    const slashed = (p: string) => (p.endsWith('/') ? p : `${p}/`);
    return slashed(url.pathname) === slashed(principal.pathname)
      ? 'own principal'
      : 'other principal';
  } catch {
    return 'other';
  }
}

function hrefIn(el: ReturnType<typeof findChild>): string | undefined {
  const text = textContent(findChild(el, dav('href'))).trim();
  return text === '' ? undefined : text;
}

interface RawSharing {
  owner: HrefKind;
  invite: boolean;
  inviteUsers: number;
  organizer?: HrefKind;
  sharedUrl: boolean;
  modes: boolean;
  /** CS:publish-url and CS:pre-publish-url with an href. Only the first one means published. */
  publishUrl: boolean;
  prePublishUrl: boolean;
  sharedMark: boolean;
  ownerMark: boolean;
}

function rawSharing(resource: DavResource | undefined, principal: URL): RawSharing | undefined {
  if (!resource) return undefined;
  const typeNames = new Set(
    (resource.props.get(dav('resourcetype'))?.children ?? []).map((c) => c.name),
  );
  const invite = resource.props.get(cs('invite'));
  const organizer = hrefIn(findChild(invite, cs('organizer')));
  return {
    owner: hrefKind(hrefIn(resource.props.get(dav('owner'))), resource.url, principal),
    invite: invite !== undefined,
    inviteUsers: findChildren(invite, cs('user')).length,
    ...(invite !== undefined ? { organizer: hrefKind(organizer, resource.url, principal) } : {}),
    sharedUrl: resource.props.has(cs('shared-url')),
    modes: resource.props.has(cs('allowed-sharing-modes')),
    publishUrl: hrefIn(resource.props.get(cs('publish-url'))) !== undefined,
    prePublishUrl: hrefIn(resource.props.get(cs('pre-publish-url'))) !== undefined,
    sharedMark: typeNames.has(cs('shared')),
    ownerMark: typeNames.has(cs('shared-owner')),
  };
}

function collectionKey(url: URL): string {
  return url.pathname.endsWith('/') ? url.href : `${url.href}/`;
}

function kindCounts(kinds: string[]): string {
  const counts = new Map<string, number>();
  for (const k of kinds) counts.set(k, (counts.get(k) ?? 0) + 1);
  return [...counts].map(([k, n]) => `${n} ${k}`).join(', ');
}

/** 2 and 4: calendars, owner and sharing, reminder lists. */
async function checkCalendars(ctx: Context, caldav: CalDavClient): Promise<CalendarInfo[]> {
  const found = await attempt(ctx, '2', 'Calendar properties', async () => {
    const discovered = await discoverHome(
      {
        dav: caldav.dav,
        service: 'caldav',
        serverUrl: caldav.serverUrl,
        isAllowed: ctx.clients.endpoints.isAllowed,
      },
      caldavName('calendar-home-set'),
    );
    const raw = await caldav.dav.propfind(discovered.home, SHARING_PROPS, '1', {
      within: discovered.home,
    });
    const calendars = await caldav.listCalendars({ refresh: true });
    return { principal: discovered.principal, raw, calendars };
  });
  if (!found) {
    add(ctx, '4', 'undetermined', 'Reminder lists: the calendars could not be read');
    return [];
  }
  const { principal, raw, calendars } = found;
  const byId = new Map(raw.resources.map((r) => [collectionKey(r.url), r]));
  const rows = calendars.map((c, i) => ({
    c,
    label: `cal${i + 1} (${shortId(c.id)})${ctx.showNames ? ` ${JSON.stringify(printable(c.name, 60))}` : ''}`,
    s: rawSharing(byId.get(c.id), principal),
  }));
  const n = calendars.length;
  const count = (f: (s: RawSharing) => boolean) => rows.filter((r) => r.s && f(r.s)).length;

  const ownPublishedWithoutLink = (r: (typeof rows)[number]) =>
    r.c.owner === 'self' && r.c.published && r.s?.publishUrl !== true;

  // 2.1 which sharing properties iCloud sends at all
  const ownerReported = count((s) => s.owner !== 'missing');
  add(
    ctx,
    '2.1',
    n === 0
      ? 'undetermined'
      : ownerReported === n && !rows.some(ownPublishedWithoutLink)
        ? 'ok'
        : 'differs',
    n === 0
      ? 'No calendars found'
      : `DAV:owner on ${ownerReported}/${n} (own principal on ${count((s) => s.owner === 'own principal')}), ` +
          `CS:invite on ${count((s) => s.invite)}/${n}, CS:shared-url on ${count((s) => s.sharedUrl)}/${n}, ` +
          `CS:allowed-sharing-modes on ${count((s) => s.modes)}/${n}, ` +
          `CS:publish-url on ${count((s) => s.publishUrl)}/${n}, ` +
          `CS:pre-publish-url on ${count((s) => s.prePublishUrl)}/${n}`,
  );

  // 2.2 how src/icloud/caldav.ts classifies them
  const own = calendars.filter((c) => c.owner === 'self' && !c.shared).length;
  const ownShared = calendars.filter((c) => c.owner === 'self' && c.shared).length;
  const other = calendars.filter((c) => c.owner === 'other').length;
  const published = calendars.filter((c) => c.published).length;
  // An own calendar counted as published without a link: every write to it would be refused.
  const unlinked = rows.filter((r) => ownPublishedWithoutLink(r)).length;
  add(
    ctx,
    '2.2',
    n === 0 ? 'undetermined' : unlinked > 0 ? 'differs' : 'ok',
    `${plural(n, 'calendar')}: ${own} own and not shared, ${ownShared} own and shared, ${other} of someone else, ` +
      `${published} published` +
      (unlinked > 0
        ? `. ${plural(unlinked, 'own calendar')} ${unlinked === 1 ? 'counts' : 'count'} as published although ` +
          'CS:publish-url has no href, writes to them are refused'
        : ''),
    rows.map(({ c, label, s }) => {
      const props = s
        ? `owner ${s.owner}, invite ${s.invite ? `yes (${plural(s.inviteUsers, 'user')})` : 'no'}, ` +
          `shared-url ${s.sharedUrl ? 'yes' : 'no'}, sharing-modes ${s.modes ? 'yes' : 'no'}, ` +
          `publish-url ${s.publishUrl ? 'yes' : 'no'}, pre-publish-url ${s.prePublishUrl ? 'yes' : 'no'}, ` +
          `type ${[s.sharedMark ? 'shared' : '', s.ownerMark ? 'shared-owner' : ''].filter(Boolean).join('+') || '-'}`
        : 'not in the raw listing';
      return (
        `${label}: ${c.components.join('+') || '-'}, ${c.owner === 'self' ? 'own' : 'of someone else'}, ` +
        `${c.shared ? 'shared' : 'not shared'}, ${c.published ? 'published, ' : ''}` +
        `${c.writable ? 'writable' : 'read-only'}; ${props}`
      );
    }),
  );

  // 2.3 the CS:organizer href of calendars of someone else
  const foreign = rows.filter((r) => r.c.owner === 'other');
  if (foreign.length === 0) {
    add(ctx, '2.3', 'undetermined', 'CS:organizer: no calendar of someone else to look at');
  } else {
    const kinds = foreign.map((r) => r.s?.organizer ?? 'no CS:invite');
    const named = foreign.filter((r) => r.c.ownerAddress !== undefined).length;
    add(
      ctx,
      '2.3',
      named === foreign.length ? 'ok' : 'differs',
      `CS:organizer of ${plural(foreign.length, 'calendar')} of someone else: ${kindCounts(kinds)}. ` +
        `Owner address known (mailto) for ${named}/${foreign.length}` +
        (named === foreign.length ? '' : ', mail.recipients cannot be checked for the others'),
    );
  }

  // 2.4 own calendars that only count as shared or foreign because a property is missing
  const unknownShared = rows.filter(
    (r) =>
      r.c.owner === 'self' &&
      r.c.shared &&
      r.s !== undefined &&
      !r.s.ownerMark &&
      r.s.inviteUsers === 0,
  );
  const unknownOwner = rows.filter(
    (r) =>
      r.c.owner === 'other' &&
      r.s !== undefined &&
      !r.s.sharedMark &&
      !r.s.sharedUrl &&
      (r.s.owner === 'missing' || r.s.owner === 'other'),
  );
  const wrong = unknownShared.length + unknownOwner.length;
  add(
    ctx,
    '2.4',
    n === 0 ? 'undetermined' : wrong === 0 ? 'ok' : 'differs',
    wrong === 0
      ? 'No own calendar is taken for shared or foreign for lack of a property'
      : `${plural(unknownShared.length, 'own calendar')} ${unknownShared.length === 1 ? 'counts' : 'count'} ` +
          'as shared only because iCloud reports no sharing properties, ' +
          `${plural(unknownOwner.length, 'calendar')} ${unknownOwner.length === 1 ? 'counts' : 'count'} ` +
          "as someone else's although " +
          'nothing marks them shared. Writes to them are treated as reaching other people.',
    [...unknownShared, ...unknownOwner].map((r) => r.label),
  );

  // 4 reminder lists
  const lists = calendars.filter((c) => c.components.includes('VTODO')).length;
  add(
    ctx,
    '4',
    lists > 0 ? 'ok' : 'differs',
    lists > 0
      ? `${plural(lists, 'reminder list')} (VTODO) over CalDAV`
      : 'No reminder lists (VTODO). The account most likely uses the new Reminders app, which CalDAV does not expose.',
  );
  return calendars;
}

/** 3: calendar-query with the VCALENDAR filter alone, and the ATTENDEE prop-filter. */
async function checkQueries(
  ctx: Context,
  caldav: CalDavClient,
  calendars: CalendarInfo[],
): Promise<void> {
  const index = new Map(calendars.map((c, i) => [c.id, i + 1]));
  const label = (c: CalendarInfo) => `cal${index.get(c.id)}`;
  const candidates = calendars
    .filter((c) => c.components.includes('VEVENT'))
    .sort((a, b) => Number(b.owner === 'self') - Number(a.owner === 'self'))
    .slice(0, QUERY_CALENDARS);
  if (candidates.length === 0) {
    add(ctx, '3.1', 'undetermined', 'calendar-query: no event calendar to query');
    add(ctx, '3.2', 'undetermined', 'ATTENDEE prop-filter: no event calendar to query');
    return;
  }
  let plainDone = false;
  let attendee: CheckResult | undefined;
  for (const calendar of candidates) {
    let objects;
    try {
      // The request icloud_calendar_delete makes before deleting a calendar.
      objects = await caldav.queryObjects(calendar.id, {});
    } catch (err) {
      if (!plainDone) {
        const refused = err instanceof ICloudError && (err.status ?? 0) >= 400;
        add(
          ctx,
          '3.1',
          refused && (err as ICloudError).status! < 500 ? 'differs' : 'undetermined',
          `calendar-query with the VCALENDAR filter alone on ${label(calendar)}: ${errorText(err, ctx.showNames)}`,
        );
        plainDone = true;
      }
      continue;
    }
    if (!plainDone) {
      add(
        ctx,
        '3.1',
        'ok',
        `calendar-query with the VCALENDAR filter alone answered on ${label(calendar)}, ${plural(objects.length, 'object')}`,
      );
      plainDone = true;
    }
    const expected = new Set(objects.filter((o) => hasEventAttendee(o.data)).map((o) => o.id));
    const events = objects.filter((o) => /^BEGIN:VEVENT\s*$/im.test(o.data)).length;
    let matched: Set<string>;
    try {
      const url = new URL(calendar.id);
      const ms = await caldav.dav.report(url, ATTENDEE_QUERY, '1', { within: url });
      matched = new Set(
        ms.resources.filter((r) => !r.url.pathname.endsWith('/')).map((r) => r.href),
      );
    } catch (err) {
      const refused = err instanceof ICloudError && (err.status ?? 0) >= 400;
      attendee = {
        id: '3.2',
        status: refused && (err as ICloudError).status! < 500 ? 'differs' : 'undetermined',
        text: `ATTENDEE prop-filter on ${label(calendar)}: ${errorText(err, ctx.showNames)}`,
        details: [],
      };
      if (refused) break;
      continue;
    }
    const same = matched.size === expected.size && [...expected].every((id) => matched.has(id));
    const summary =
      `ATTENDEE prop-filter on ${label(calendar)}: server matched ${matched.size}, ` +
      `${expected.size} of ${plural(events, 'event object')} have attendees`;
    if (!same) {
      const ignored = matched.size >= events && events > expected.size;
      attendee = {
        id: '3.2',
        status: 'differs',
        text: `${summary}${ignored ? ', the filter looks ignored' : ''}`,
        details: [],
      };
      break;
    }
    attendee = {
      id: '3.2',
      status: expected.size > 0 ? 'ok' : 'undetermined',
      text: expected.size > 0 ? summary : `${summary}, not conclusive without attendees`,
      details: [],
    };
    if (expected.size > 0) break;
  }
  if (attendee) ctx.results.push(attendee);
  else add(ctx, '3.2', 'undetermined', 'ATTENDEE prop-filter: no calendar could be queried');
}

/**
 * 3.3: how many events of the next HIDDEN_DAYS days in up to
 * QUERY_CALENDARS calendars hold content a confirmation question cannot
 * show (hiddenContent in src/icloud/ical.ts), so new attendees or a move
 * into a calendar with an audience would be refused for them. Prints how
 * often each property name occurs, never a value. The objects are read in
 * the worker the server uses (ical-runner.ts).
 */
async function checkHidden(
  ctx: Context,
  caldav: CalDavClient,
  calendars: CalendarInfo[],
): Promise<void> {
  const candidates = calendars
    .filter((c) => c.components.includes('VEVENT'))
    .sort((a, b) => Number(b.owner === 'self') - Number(a.owner === 'self'))
    .slice(0, QUERY_CALENDARS);
  if (candidates.length === 0) {
    add(ctx, '3.3', 'undetermined', 'hidden content: no event calendar to query');
    return;
  }
  const start = new Date();
  const end = new Date(start.getTime() + HIDDEN_DAYS * 86_400_000);
  const runner = new IcalRunner();
  const names = new Map<string, number>();
  let events = 0;
  let hidden = 0;
  let unreadable = 0;
  let queried = 0;
  try {
    for (const calendar of candidates) {
      let objects;
      try {
        objects = await caldav.queryObjects(calendar.id, { component: 'VEVENT', start, end });
      } catch {
        continue;
      }
      queried += 1;
      for (const object of objects) {
        events += 1;
        let found: string[];
        try {
          found = (await runner.run('viewEvent', object.data)).hidden;
        } catch {
          unreadable += 1;
          continue;
        }
        if (found.length > 0) hidden += 1;
        for (const name of found) {
          const shown = printable(name, MAX_NAME);
          names.set(shown, (names.get(shown) ?? 0) + 1);
        }
      }
    }
  } finally {
    runner.close();
  }
  if (queried === 0) {
    add(ctx, '3.3', 'undetermined', 'hidden content: no calendar could be queried');
    return;
  }
  const text =
    `hidden content in ${hidden} of ${plural(events, 'event')} of the next ${HIDDEN_DAYS} days ` +
    `on ${plural(queried, 'calendar')}` +
    (unreadable > 0 ? `, ${unreadable} unreadable` : '');
  const details = [...names]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, n]) => `${name}: ${n}`);
  add(ctx, '3.3', events === 0 ? 'undetermined' : hidden > 0 ? 'differs' : 'ok', text, details);
}

interface MailboxRow {
  item: ListResponse;
  shown: string;
  label: string;
}

/** 5: capabilities, delimiter, special use, quota. */
async function checkImap(ctx: Context, store: MailStore): Promise<MailboxRow[]> {
  const conn = await attempt(ctx, '5', 'IMAP', () => ctx.clients.imapConnection());
  if (!conn) return [];
  const caps = await attempt(ctx, '5.1', 'IMAP capabilities', () =>
    conn.withClient('capability check', async (client: ImapFlow) =>
      [...client.capabilities.keys()].map((k) => String(k).toUpperCase()),
    ),
  );
  if (caps) {
    const has = (c: string) => caps.includes(c);
    const yes = (c: string) => `${c} ${has(c) ? 'yes' : 'no'}`;
    add(
      ctx,
      '5.1',
      has('MOVE') && has('UIDPLUS') ? 'ok' : 'differs',
      `Capabilities: ${['SPECIAL-USE', 'MOVE', 'UIDPLUS', 'QUOTA', 'CONDSTORE'].map(yes).join(', ')}`,
    );
  }
  const items = await attempt(ctx, '5.2', 'Mailbox list', () =>
    conn.withClient('mailbox list', (client: ImapFlow) => client.list()),
  );
  const rows: MailboxRow[] = (items ?? []).map((item, i) => {
    const delimiter = item.delimiter || '/';
    const shown = delimiter === '/' ? item.path : item.path.split(delimiter).join('/');
    return {
      item,
      shown,
      label: `box${i + 1}${ctx.showNames ? ` ${JSON.stringify(printable(shown, 80))}` : ''}`,
    };
  });
  if (items) {
    const delimiters = [...new Set(items.map((i) => i.delimiter || '(none)'))];
    add(
      ctx,
      '5.2',
      delimiters.length === 1 ? 'ok' : 'differs',
      `Delimiter ${delimiters.map((d) => JSON.stringify(d)).join(', ')} over ${plural(items.length, 'mailbox', 'mailboxes')}`,
    );
    const flagged = rows.filter((r) => r.item.specialUse !== undefined);
    const resolved: string[] = [];
    const missing: string[] = [];
    for (const alias of ['sent', 'drafts', 'trash', 'junk', 'archive'] as const) {
      try {
        const p = await store.resolveMailbox(alias);
        const row = rows.find((r) => r.shown === p);
        resolved.push(`${alias} ${row?.label ?? 'unlisted'}`);
      } catch {
        missing.push(alias);
      }
    }
    add(
      ctx,
      '5.3',
      missing.filter((a) => a !== 'archive').length === 0 ? 'ok' : 'differs',
      `Special use: ${
        flagged.length === 0
          ? 'no flags'
          : flagged
              .map(
                (r) =>
                  `${r.item.specialUse} ${r.label} (${r.item.specialUseSource === 'extension' ? 'flag from server' : `by ${r.item.specialUseSource ?? 'unknown'}`})`,
              )
              .join(', ')
      }. Aliases: ${resolved.join(', ') || 'none'}${missing.length ? `, not found: ${missing.join(', ')}` : ''}`,
    );
  }
  const quota = await attempt(ctx, '5.4', 'Quota', () => store.quota());
  if (ctx.results.some((r) => r.id === '5.4')) return rows;
  if (quota?.storage) {
    const { usage, limit } = quota.storage;
    const pct = limit > 0 ? Math.round((usage / limit) * 1000) / 10 : 0;
    const gb = (b: number) => `${Math.round((b / 1e9) * 10) / 10} GB`;
    add(ctx, '5.4', 'ok', `Quota: storage ${gb(usage)} of ${gb(limit)} (${pct} %)`);
  } else if (quota) {
    add(ctx, '5.4', 'ok', 'Quota: reported without a storage limit');
  } else {
    add(ctx, '5.4', 'undetermined', 'Quota: the server has no QUOTA extension');
  }
  return rows;
}

/** 6: duplicates and Received headers in Sent. */
async function checkSent(ctx: Context, store: MailStore): Promise<void> {
  const sent = await attempt(ctx, '6', 'Sent mailbox', () => store.resolveMailbox('sent'));
  if (sent === undefined) return;
  const page = await attempt(ctx, '6.1', 'Sent messages', () =>
    store.listMessages(sent, { offset: 0, limit: SENT_SCAN_LIMIT }),
  );
  if (!page) return;
  if (page.messages.length === 0) {
    add(ctx, '6.1', 'undetermined', 'Sent is empty, nothing to compare');
    add(ctx, '6.2', 'undetermined', 'Sent is empty, no Received header to look at');
    return;
  }
  const seen = new Map<string, number>();
  const newest = await attempt(ctx, '6.1', 'Sent headers', async () => {
    let first: Buffer | undefined;
    for (const summary of page.messages) {
      const msg = await store.fetchMessage(summary.ref, {
        maxBytes: HEADER_BYTES,
        allowPartial: true,
      });
      first ??= msg.source;
      const id = messageIdOf(msg.source);
      if (id !== undefined) seen.set(id, (seen.get(id) ?? 0) + 1);
    }
    return first;
  });
  if (!newest) return;
  const saveToSent = ctx.account.mail.saveToSent;
  const duplicated = [...seen.values()].filter((n) => n > 1).length;
  add(
    ctx,
    '6.1',
    duplicated === 0 ? 'ok' : 'differs',
    duplicated === 0
      ? `No duplicate Message-ID among the newest ${plural(page.messages.length, 'message')}`
      : `${plural(duplicated, 'Message-ID')} more than once among the newest ${plural(page.messages.length, 'message')}, ` +
          (saveToSent
            ? 'a hint that iCloud stores sent mail itself: set mail.saveToSent: false'
            : 'mail.saveToSent is already false'),
  );
  const lines = headerLinesOf(newest).filter((l) => l.key === 'received');
  const icloud = lines.filter((l) => isIcloudHost(hostName(receivedBy(valueOf(l.line)))));
  const top = lines[0] ? serverHost(receivedBy(valueOf(lines[0].line))) : undefined;
  add(
    ctx,
    '6.2',
    icloud.length > 0 && saveToSent ? 'differs' : 'ok',
    lines.length === 0
      ? 'Newest message in Sent has no Received header: stored by a mail client, not by iCloud'
      : `Newest message in Sent has ${plural(lines.length, 'Received header')}, ${icloud.length} by iCloud, topmost by ${top}` +
          (icloud.length > 0
            ? saveToSent
              ? '. iCloud stores sent mail itself: set mail.saveToSent: false'
              : '. iCloud stores sent mail itself, mail.saveToSent is already false'
            : ''),
  );
}

/**
 * 7: header structure of the newest INBOX messages. iCloud reports results
 * only for mail that arrived from outside, so mail from another iCloud
 * account and messages stored by a client are not expected to have any.
 */
async function checkInbox(ctx: Context, store: MailStore): Promise<void> {
  const page = await attempt(ctx, '7', 'INBOX', () =>
    store.listMessages('INBOX', { offset: 0, limit: INBOX_SCAN }),
  );
  if (!page) return;
  if (page.messages.length === 0) {
    add(ctx, '7', 'undetermined', 'INBOX is empty');
    return;
  }
  const details: string[] = [];
  let trusted = 0;
  let expected = 0;
  let checked = 0;
  for (const [i, summary] of page.messages.entries()) {
    let source: Buffer;
    try {
      source = (
        await store.fetchMessage(summary.ref, { maxBytes: HEADER_BYTES, allowPartial: true })
      ).source;
    } catch (err) {
      details.push(`mail${i + 1}: ${errorText(err, ctx.showNames)}`);
      continue;
    }
    checked++;
    const lines = headerLinesOf(source);
    const received = lines.filter((l) => l.key === 'received');
    // The two topmost hops decide, everything below can come from the sender.
    const hops = received.slice(0, 2).map((l) => icloudHop(l.line) ?? 'other');
    if (received.length > 0 && hops[1] !== 'asmtp') expected++;
    const block = icloudAuthBlock(lines);
    const auth = authenticationResults(lines);
    if (auth.reportedByIcloud) trusted++;
    const methods = [
      auth.spf ? 'spf' : '',
      auth.dkim ? 'dkim' : '',
      auth.dmarc ? 'dmarc' : '',
    ].filter(Boolean);
    const names = block
      ? lines.slice(block.entry + 1, block.end).map((l) => headerNameOf(l.name))
      : [];
    const ids = [...new Set(block?.results.map((r) => r.parsed.authservId) ?? [])];
    details.push(
      `mail${i + 1}: ${plural(lines.length, 'header')}; ` +
        (received.length === 0 ? 'no Received header' : `topmost Received by ${hops.join(', ')}`) +
        (block
          ? `; block of iCloud (${names.length}): ${names.slice(0, 30).join(', ') || '-'}${names.length > 30 ? ', ...' : ''}`
          : '; no block of iCloud') +
        `; Authentication-Results inside ${block?.results.length ?? 0}, outside ${auth.ignoredHeaders}` +
        (ids.length > 0 ? `; authserv-id ${ids.join(', ')}` : '') +
        `; rule in src/icloud/message.ts: ${
          auth.reportedByIcloud ? `trusted (${methods.join(', ')})` : 'no trusted result'
        }`,
    );
  }
  add(
    ctx,
    '7',
    expected === 0 ? 'undetermined' : trusted === expected ? 'ok' : 'differs',
    `Authentication-Results trusted by the rule for ${trusted} of ${plural(expected, 'message')} from outside among the newest ${checked} in INBOX`,
    details,
  );
}

/* ------------------------------------------------------------------- main */

/** Orders "3", "3.1", "10" by their numbers. */
function compareIds(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? -1) - (y[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

/** Runs every check. Throws only when the settings or the account cannot be loaded. */
export async function liveCheck(options: LiveCheckOptions = {}): Promise<LiveCheckReport> {
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((m: string) => process.stderr.write(`warning: ${m}\n`));
  const loaded = await loadSettings({
    env,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });
  for (const w of loaded.warnings) warn(printable(w, 300));
  const settings = loaded.settings;
  const registry = createAccountRegistry(settings, {
    env,
    log: (m) => warn(printable(m, 300)),
    ...(loaded.path !== undefined ? { settingsDir: path.dirname(loaded.path) } : {}),
    ...options.registry,
  });
  try {
    const clients = await registry.get(options.alias);
    const account = settings.accounts[clients.alias]!;
    const address = account.mail.imapUser ?? mailAddressOf(account);
    const ctx: Context = {
      clients,
      account,
      showNames: options.showNames === true,
      results: [],
    };
    const { caldav, store } = await checkLogins(ctx);
    if (caldav) {
      const calendars = await checkCalendars(ctx, caldav);
      if (calendars.length > 0) {
        await checkQueries(ctx, caldav, calendars);
        await checkHidden(ctx, caldav, calendars);
      } else if (!ctx.results.some((r) => r.id.startsWith('3'))) {
        add(ctx, '3', 'undetermined', 'calendar-query: no calendars');
      }
    } else {
      add(ctx, '2', 'undetermined', 'Calendars: CalDAV login failed');
      add(ctx, '3', 'undetermined', 'calendar-query: CalDAV login failed');
      add(ctx, '4', 'undetermined', 'Reminder lists: CalDAV login failed');
    }
    if (store) {
      await checkImap(ctx, store);
      await checkSent(ctx, store);
      await checkInbox(ctx, store);
    } else {
      add(ctx, '5', 'undetermined', 'IMAP: login failed');
      add(ctx, '6', 'undetermined', 'Sent: IMAP login failed');
      add(ctx, '7', 'undetermined', 'INBOX: IMAP login failed');
    }
    add(
      ctx,
      '8',
      'undetermined',
      'Elicitation (questions to the user) is not checked here, icloud-mcp doctor does not check it either. ' +
        'Test it in the MCP client: set safety.outbound.confirm: always, ask the agent to send a mail to your ' +
        'own address with icloud_mail_send and decline the question. A question means the client supports ' +
        'elicitation, a refusal that names elicitation means it does not. Nothing is sent in either case.',
    );
    return {
      alias: clients.alias,
      ...(address !== undefined ? { address } : {}),
      results: ctx.results.sort((a, b) => compareIds(a.id, b.id)),
    };
  } finally {
    await registry.close().catch(() => undefined);
  }
}

const LABEL: Record<Status, string> = {
  ok: 'ok',
  differs: 'differs',
  undetermined: 'undetermined',
};

export function formatReport(report: LiveCheckReport): string {
  const out = [
    `icloud-mcp live check, account ${JSON.stringify(report.alias)}${report.address ? ` (${report.address})` : ''}`,
    'Read only. Results: ok, differs (the assumption does not hold), undetermined.',
    '',
  ];
  for (const r of report.results) {
    out.push(`${r.id.padEnd(4)} [${LABEL[r.status]}]`.padEnd(20) + r.text);
    for (const d of r.details) out.push(`       ${d}`);
  }
  return `${out.join('\n')}\n`;
}

const USAGE = `Usage: npx tsx scripts/live-check.ts [--config <path>] [--show-names] [alias]

Read-only check of the assumptions about iCloud that only a real account can
answer: logins and partition host, calendar ownership and sharing properties,
calendar-query filters, reminder lists, IMAP capabilities and special use,
copies in Sent and the Authentication-Results structure in INBOX. Nothing is
written, moved, flagged or sent. The output holds counts and structure only.

Options:
  --config <path>   settings file
  --show-names      show calendar and mailbox names (default: index and short id)
  -h, --help        show this help
`;

export async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        config: { type: 'string' },
        'show-names': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    process.stderr.write(`${printable(scrubErrorMessage(err), 200)}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (parsed.positionals.length > 1) {
    process.stderr.write(USAGE);
    return 2;
  }
  try {
    const report = await liveCheck({
      ...(parsed.values.config !== undefined ? { configPath: parsed.values.config } : {}),
      ...(parsed.positionals[0] !== undefined ? { alias: parsed.positionals[0] } : {}),
      showNames: parsed.values['show-names'] === true,
    });
    process.stdout.write(formatReport(report));
    return 0;
  } catch (err) {
    process.stderr.write(`live check failed: ${printable(scrubErrorMessage(err), 300)}\n`);
    return 1;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

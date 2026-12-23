import { randomUUID } from 'node:crypto';
import {
  dav,
  findChild,
  findChildren,
  NS,
  parseMultistatus,
  qname,
  resolveHref,
  textContent,
  xmlEscape,
  type DavMultistatus,
  type DavResource,
  type WebDav,
  type XmlElement,
} from './dav.js';
import { caldavName, discoverHome, mailtoAddresses, propText } from './discovery.js';
import { ChangedMeanwhileError, ICloudError, type ICloudErrorCode, markNotSent } from './errors.js';
import type { DavHttp } from './http.js';

/*
 * CalDAV on top of WebDav, docs/architecture.md, "DavHttp and WebDAV":
 * discovery through current-user-principal and calendar-home-set (iCloud
 * answers with a partition host), calendars with their properties and
 * privileges, calendar objects with ETags. No policy here, the tools decide
 * which calendars an agent may see.
 */

export interface CalendarInfo {
  /** Absolute URL of the collection with a trailing slash, the id tools return and accept. */
  id: string;
  name: string;
  /** Apple's calendar-color, `#RRGGBB` or `#RRGGBBAA`. */
  color?: string;
  description?: string;
  /** Upper case component names the calendar holds: VEVENT, VTODO. */
  components: string[];
  /** False for read-only shared and subscribed calendars. */
  writable: boolean;
  ctag?: string;
  /**
   * `self` only when DAV:owner names the principal of the account and
   * nothing marks the calendar as shared with the account (CS:shared in
   * the resource type, CS:shared-url). Anything else, a missing owner
   * included, is `other`: the calendar belongs to someone else.
   */
  owner: 'self' | 'other';
  /**
   * False only for a calendar of the account that the server reports as
   * shared with nobody: the server speaks the sharing properties
   * (CS:invite or CS:allowed-sharing-modes), there is no CS:shared-owner
   * in the resource type and CS:invite lists no user. True for every
   * calendar of someone else and whenever this is not known.
   */
  shared: boolean;
  /**
   * For a calendar of someone else: the calendar user address of the owner
   * as the server writes it (the CS:organizer of CS:invite, or DAV:owner
   * when that is a mailto: value). Undefined when the server names none.
   */
  ownerAddress?: string;
  /**
   * The calendar user addresses of the people in CS:invite, as written:
   * for a shared calendar of the account the people it is shared with, for
   * a calendar of someone else everyone the owner shares it with, the
   * account among them. Undefined when the server does not list them (no
   * CS:invite, or a user without an href), so who else sees the calendar
   * is not known. For a calendar of someone else the tools take the list
   * as complete only when it names the account (calendarAudience in
   * src/tools/dav-common.ts). Not set for a calendar of the account shared
   * with nobody.
   */
  sharees?: string[];
  /**
   * True when the server reports a public link for the calendar
   * (CS:publish-url that is not empty, with or without an href): anyone
   * with the link can read it, so its audience is not known.
   */
  published: boolean;
  /** The public link, the D:href of CS:publish-url. Missing when the server gives none in this form. */
  publishUrl?: string;
}

export interface CalendarObject {
  /** Absolute URL of the object, the event or reminder id. */
  id: string;
  etag: string;
  /** iCalendar text. */
  data: string;
}

export interface CalendarQuery {
  /** Only objects holding this component. Without it every object of the calendar, of any type. */
  component?: 'VEVENT' | 'VTODO';
  /** Only objects with an occurrence overlapping [start, end). Needs `component`. */
  start?: Date;
  end?: Date;
}

/** How fetchObjects fetches, see there. */
export interface FetchLimits {
  /** Largest answer the client accepts (limits.maxResponseBytes). */
  maxResponseBytes: number;
  /** Objects larger than this many bytes are not fetched (MAX_OBJECT_CHARS of ical.ts). */
  maxObjectBytes: number;
  /**
   * Requests and time the call may still spend, shared by every calendar it
   * reads. Without it the calendar gets a budget of its own with the
   * defaults of FETCH_BOUNDS and no cancellation.
   */
  budget?: FetchBudget;
}

/** How much fetchObjects may send and wait, see FetchBudget. */
export interface FetchBounds {
  /** Most requests for one calendar: the query and every calendar-multiget. */
  calendarRequests: number;
  /** Most requests for all calendars of one call together. */
  callRequests: number;
  /** Time for one calendar. Requests still running then are cancelled. */
  calendarMs: number;
  /** Time for all calendars of one call together. */
  callMs: number;
}

/*
 * Splitting failing batches costs up to two requests per object, so without
 * a bound an id list of 20 MB (about 80000 objects) could mean 160000
 * requests, each up to timeoutMs, while the call holds one of the four
 * sockets of the account. 200 requests per calendar read a calendar of 40000
 * objects in full batches. Broken objects spread between the others (iCloud
 * names objects with UUIDs) cost about 16 requests each to isolate from a
 * batch of 200, so one call isolates only about a dozen of them. The broken
 * objects a call isolates are remembered (BROKEN_OBJECTS_MAX), so the next
 * call leaves them out and gets further, until every other object is read.
 * 600 per call let three calendars use their whole share, the account's own
 * calendars first (readOrder). The times stay below the 60 seconds after
 * which common MCP clients give up on a call, so the objects already fetched
 * still reach the caller.
 */
export const FETCH_BOUNDS: Readonly<FetchBounds> = {
  calendarRequests: 200,
  callRequests: 600,
  calendarMs: 20_000,
  callMs: 40_000,
};

/**
 * What the fetchObjects calls of one tool call may still spend, created
 * once per call before its first calendar: the number of requests and a
 * deadline (FetchBounds). `signal` is the signal of the call: once it is
 * aborted no further request is sent and running ones are cancelled.
 */
export class FetchBudget {
  readonly bounds: Readonly<FetchBounds>;
  readonly signal: AbortSignal | undefined;
  private readonly deadline: number;
  private sent = 0;

  constructor(options: { signal?: AbortSignal; bounds?: Partial<FetchBounds> } = {}) {
    this.bounds = { ...FETCH_BOUNDS, ...options.bounds };
    this.signal = options.signal;
    this.deadline = performance.now() + this.bounds.callMs;
  }

  /** Time the call has left, in ms. */
  leftMs(): number {
    return Math.max(0, this.deadline - performance.now());
  }

  /** Requests the call has left. */
  leftRequests(): number {
    return Math.max(0, this.bounds.callRequests - this.sent);
  }

  /** Counts one request against the call. */
  count(): void {
    this.sent++;
  }
}

/** What fetchObjects found: the objects it could fetch and the others with a reason. */
export interface FetchedObjects {
  objects: CalendarObject[];
  failed: Array<{ id: string; etag: string; reason: string }>;
}

export interface NewCalendar {
  name: string;
  color?: string;
  description?: string;
  components: Array<'VEVENT' | 'VTODO'>;
}

export interface CalendarChange {
  name?: string;
  color?: string | null;
  description?: string | null;
}

export interface CalDavClient {
  readonly dav: WebDav;
  readonly http: DavHttp;
  /** Configured CalDAV URL, the start of discovery. */
  readonly serverUrl: URL;
  /** The calendar home set found by discovery, cached. */
  homeSet(): Promise<URL>;
  /** The addresses iCloud knows for the user (calendar-user-address-set), lower case. */
  userAddresses(): Promise<string[]>;
  /**
   * Every calendar user address of the user (calendar-user-address-set),
   * `mailto:` and others such as `urn:uuid:`, trimmed and lower case. Lets
   * tools recognize the account in ORGANIZER and ATTENDEE values.
   */
  userIdentities(): Promise<string[]>;
  /** All calendars of the account, cached for a short time. */
  listCalendars(options?: { refresh?: boolean }): Promise<CalendarInfo[]>;
  /** The calendar with this id, undefined when the account has none. */
  findCalendar(id: string): Promise<CalendarInfo | undefined>;
  createCalendar(input: NewCalendar): Promise<CalendarInfo>;
  updateCalendar(id: string, change: CalendarChange): Promise<CalendarInfo>;
  deleteCalendar(id: string): Promise<void>;
  /** Objects of a calendar, filtered by component and time range on the server. */
  queryObjects(calendarId: string, query: CalendarQuery): Promise<CalendarObject[]>;
  /**
   * Objects of a calendar like queryObjects, fetched in steps so one large
   * object cannot make the whole calendar unreadable: first ids, ETags and
   * sizes (calendar-query without calendar-data), then calendar-multiget in
   * batches below a sixth of maxResponseBytes. Every batch is fetched once
   * first, then the batches that failed are split in halves down to single
   * objects. An object that fails alone or is larger than maxObjectBytes or
   * maxResponseBytes is returned in `failed`, and so is every object still
   * waiting when the calendar or the call runs out of requests or time
   * (limits.budget), or when a batch times out or loses its connection. An object that failed alone is not fetched
   * again for BROKEN_OBJECT_MS unless its ETag changes, it is returned in
   * `failed` with the same reason. Throws when the first query fails, when
   * the call has no requests or time left before it, when the signal of the
   * budget is aborted, and for login, rate limit and other errors that are
   * not about the objects.
   */
  fetchObjects(
    calendarId: string,
    query: CalendarQuery,
    limits: FetchLimits,
  ): Promise<FetchedObjects>;
  /** Several objects by id in few requests (calendar-multiget). */
  multiget(calendarId: string, ids: string[]): Promise<CalendarObject[]>;
  /**
   * The calendar an object id belongs to, without fetching the object, so a
   * policy can be checked first. Throws not-found unless the id is a direct
   * child of a calendar of the account.
   */
  calendarOfObject(id: string): Promise<CalendarInfo>;
  /** One object with the calendar it belongs to. */
  getObject(id: string): Promise<{ calendar: CalendarInfo; object: CalendarObject }>;
  /** Creates `<uuid>.ics` with If-None-Match: *. */
  createObject(
    calendarId: string,
    data: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ id: string; etag: string }>;
  /** Replaces an object with If-Match. A changed object gives ChangedMeanwhileError. */
  updateObject(id: string, data: string, etag: string): Promise<{ etag: string }>;
  /** Deletes an object with If-Match. */
  deleteObject(id: string, etag: string): Promise<void>;
  /**
   * Moves an object to another calendar of the account (MOVE, never
   * overwriting), the only way iCloud takes: a UID can exist once per
   * account, so a copy in the target is refused while the original is
   * there. iCloud ignores If-Match for it, so the ETag is read and compared
   * right before. Until the MOVE is sent errors are marked as not sent.
   * Returns the new id, read the object there for its ETag and content.
   */
  moveObject(
    id: string,
    targetCalendarId: string,
    etag: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ id: string }>;
  /**
   * What changed in a calendar since a sync token (REPORT sync-collection,
   * RFC 6578). Without a token the server lists every object and the
   * result holds only the current token. An invalid or expired token gives
   * an ICloudError with code `invalid`.
   */
  changesSince(
    calendarId: string,
    token: string | undefined,
    options: ChangesOptions,
  ): Promise<CalendarChanges>;
  /**
   * Shares a calendar of the account with people, changes their access, or
   * ends it (POST CS:share). iCloud mails an invitation to each person added.
   */
  shareCalendar(
    calendarId: string,
    change: { set?: ShareAccess[]; remove?: string[] },
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  /** Publishes a calendar of the account under a public link, or takes it back (POST). */
  publishCalendar(
    calendarId: string,
    publish: boolean,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  /** CALDAV:max-attachment-size of a calendar in bytes, undefined when the server reports none. */
  maxAttachmentSize(
    calendarId: string,
    options?: { signal?: AbortSignal },
  ): Promise<number | undefined>;
  /**
   * Adds a managed attachment to an event (RFC 8607, attachment-add), for
   * the whole series. The event changes on the server, read it again for
   * its new ETag. iCloud ignores If-Match for both attachment actions, so
   * the ETag is read and compared right before.
   */
  addAttachment(
    id: string,
    file: { filename: string; contentType: string; content: Buffer },
    etag: string,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  /** Removes a managed attachment from an event by its MANAGED-ID (RFC 8607, attachment-remove). */
  removeAttachment(
    id: string,
    managedId: string,
    etag: string,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
}

/** A person a calendar is shared with, by plain mail address. */
export interface ShareAccess {
  address: string;
  access: 'read' | 'read-write';
}

export interface CalDavOptions {
  dav: WebDav;
  http: DavHttp;
  serverUrl: URL;
  isAllowed(url: URL): boolean;
  /** How long the calendar list is reused. Default 30 seconds. */
  calendarTtlMs?: number;
}

const ICS = 'text/calendar; charset=utf-8';
const MULTIGET_BATCH = 50;
/* Most objects in one calendar-multiget of fetchObjects. */
const FETCH_BATCH = 200;
/* Errors of a calendar-multiget that fetchObjects answers by splitting the batch. */
const SPLIT_CODES = new Set<ICloudErrorCode>(['too-large', 'server', 'protocol']);
/*
 * Errors of a calendar-multiget that end the batches of one calendar but keep what was read:
 * a request over timeoutMs, a lost connection. Login, rate limit and other errors about the
 * whole account still end the call.
 */
const STOP_CODES = new Set<ICloudErrorCode>(['timeout', 'connection']);
/** How many objects that failed alone one account remembers, the oldest dropped first. */
export const BROKEN_OBJECTS_MAX = 10_000;
/** How long such an object is not fetched again unless its ETag changes. */
export const BROKEN_OBJECT_MS = 30 * 60_000;
/* Share of the requests of a calendar that splits the largest batches first, see fetchIn. */
const WIDE_SHARE = 0.25;
/* Answers of a service that is down or overloaded for a while: they say nothing about the object. */
const OUTAGE_STATUS = new Set([502, 503, 504]);
const CALENDAR_PROPS = [
  dav('resourcetype'),
  dav('displayname'),
  qname(NS.APPLE_ICAL, 'calendar-color'),
  caldavName('calendar-description'),
  caldavName('supported-calendar-component-set'),
  qname(NS.CALSERVER, 'getctag'),
  dav('current-user-privilege-set'),
  dav('owner'),
  qname(NS.CALSERVER, 'invite'),
  qname(NS.CALSERVER, 'shared-url'),
  qname(NS.CALSERVER, 'allowed-sharing-modes'),
  qname(NS.CALSERVER, 'publish-url'),
];

const cs = (local: string) => qname(NS.CALSERVER, local);

function protocolError(message: string): ICloudError {
  return new ICloudError(message, { service: 'caldav', code: 'protocol' });
}

function notFound(what: string): ICloudError {
  return new ICloudError(`${what} not found.`, { service: 'caldav', code: 'not-found' });
}

function tooLargeObject(limit: number): string {
  return `The calendar object has more than ${limit} bytes, it is not read.`;
}

function tooLargeReason(limit: number): string {
  return `The calendar object is larger than limits.maxResponseBytes (${limit} bytes), it was not fetched.`;
}

/** The same error DavHttp gives for a cancelled request, so callers see one kind. */
function cancelled(): Error {
  const err = new Error('The request was cancelled.');
  err.name = 'AbortError';
  return err;
}

/** One version of an object. An href is a parsed URL and holds no line break. */
function brokenKey(id: string, etag: string): string {
  return `${id}\n${etag}`;
}

/** Thrown inside fetchObjects when its deadline cancelled a request. */
class OutOfTime extends Error {}

/**
 * Which bound of a fetchObjects call applies to one calendar: the share of
 * the calendar, or what the call has left when that is less. The texts end
 * a sentence about the object or the calendar that was not read.
 */
function fetchShare(budget: FetchBudget): {
  ms: number;
  requests: number;
  timeText: string;
  requestText: string;
} {
  const { bounds } = budget;
  const leftMs = budget.leftMs();
  const leftRequests = budget.leftRequests();
  const byCallTime = leftMs < bounds.calendarMs;
  const byCallRequests = leftRequests < bounds.calendarRequests;
  return {
    ms: byCallTime ? leftMs : bounds.calendarMs,
    requests: byCallRequests ? leftRequests : bounds.calendarRequests,
    timeText: byCallTime
      ? `reading the calendars of this call took more than ${bounds.callMs} ms. Ask for a smaller range or fewer calendars.`
      : `reading this calendar took more than ${bounds.calendarMs} ms. Ask for a smaller range.`,
    requestText: byCallRequests
      ? `reading the calendars of this call reached its limit of ${bounds.callRequests} requests. Ask for a smaller range or fewer calendars.`
      : `reading this calendar reached its limit of ${bounds.calendarRequests} requests. Ask for a smaller range.`,
  };
}

function icalUtc(d: Date): string {
  return d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

function privilegeNames(resource: DavResource): Set<string> | undefined {
  const set = resource.props.get(dav('current-user-privilege-set'));
  if (!set) return undefined;
  const names = new Set<string>();
  for (const priv of findChildren(set, dav('privilege'))) {
    for (const child of priv.children) names.add(child.name);
  }
  return names;
}

/** Writable when the user may add and change objects. Without a privilege report the server decides. */
function writableFrom(resource: DavResource): boolean {
  const names = privilegeNames(resource);
  if (!names) return true;
  const has = (n: string) => names.has(dav(n));
  return has('all') || has('write') || (has('bind') && has('write-content'));
}

/** A path with a trailing slash, so `/1/principal` and `/1/principal/` compare equal. */
function slashed(path: string): string {
  return path.endsWith('/') ? path : `${path}/`;
}

function hrefText(el: XmlElement | undefined): string | undefined {
  const t = textContent(findChild(el, dav('href'))).trim();
  return t === '' ? undefined : t;
}

/**
 * Owner and sharing of a calendar, see CalendarInfo. Every gap in what the
 * server reports leads to `other` or `shared`, never to `self` and not
 * shared: a write to such a calendar is then treated as reaching other
 * people. The owner is compared by path, because iCloud reports the
 * principal on the configured host and the calendars on a partition host.
 */
function sharingFrom(
  resource: DavResource,
  type: XmlElement,
  principal: URL,
): Pick<CalendarInfo, 'owner' | 'shared' | 'ownerAddress' | 'sharees'> {
  const typeNames = new Set(type.children.map((c) => c.name));
  const invite = resource.props.get(cs('invite'));
  const users = findChildren(invite, cs('user'));
  // The people are known only when CS:invite is there and names every user with an href.
  const hrefs = users.map((u) => hrefText(u));
  const listed =
    invite !== undefined && hrefs.every((h) => h !== undefined) ? (hrefs as string[]) : undefined;
  const shareeMark = typeNames.has(cs('shared')) || resource.props.has(cs('shared-url'));
  const ownerHref = hrefText(resource.props.get(dav('owner')));
  let ownedBySelf = false;
  if (ownerHref !== undefined && !shareeMark && !/^mailto:/i.test(ownerHref)) {
    try {
      const url = new URL(ownerHref, resource.url);
      ownedBySelf =
        url.protocol === 'https:' && slashed(url.pathname) === slashed(principal.pathname);
    } catch {
      ownedBySelf = false;
    }
  }
  if (!ownedBySelf) {
    const organizer = hrefText(findChild(invite, cs('organizer')));
    const ownerAddress =
      organizer !== undefined && /^mailto:/i.test(organizer)
        ? organizer
        : ownerHref !== undefined && /^mailto:/i.test(ownerHref)
          ? ownerHref
          : undefined;
    return {
      owner: 'other',
      shared: true,
      ...(ownerAddress ? { ownerAddress } : {}),
      ...(listed ? { sharees: listed } : {}),
    };
  }
  const reported = invite !== undefined || resource.props.has(cs('allowed-sharing-modes'));
  const ownerMark = typeNames.has(cs('shared-owner'));
  if (reported && !ownerMark && users.length === 0) return { owner: 'self', shared: false };
  // Shared, or not known: a shared calendar of the account with nobody listed has unknown people.
  return {
    owner: 'self',
    shared: true,
    ...(listed && listed.length > 0 ? { sharees: listed } : {}),
  };
}

/**
 * Whether the calendar has a public link, see CalendarInfo.published: any
 * CS:publish-url with text or a child element, whatever its form (a
 * D:href, a bare URL, an empty D:href). Only an absent or empty property
 * means not published, iCloud sends the empty element for every calendar
 * that is not. CS:pre-publish-url is not looked at: iCloud reports it with
 * an href on every calendar, it is the address the calendar would get.
 */
function publishedFrom(resource: DavResource): Pick<CalendarInfo, 'published' | 'publishUrl'> {
  const el = resource.props.get(cs('publish-url'));
  if (el === undefined || (el.children.length === 0 && textContent(el).trim() === '')) {
    return { published: false };
  }
  const href = hrefText(el);
  return { published: true, ...(href !== undefined ? { publishUrl: href } : {}) };
}

function calendarFrom(resource: DavResource, principal: URL): CalendarInfo | undefined {
  const type = resource.props.get(dav('resourcetype'));
  if (!type?.children.some((c) => c.name === caldavName('calendar'))) return undefined;
  const set = resource.props.get(caldavName('supported-calendar-component-set'));
  const components = set
    ? findChildren(set, caldavName('comp'))
        .map((c) => (c.attrs.name ?? '').toUpperCase())
        .filter((n) => n !== '')
    : ['VEVENT'];
  const url = resource.url;
  const id = url.pathname.endsWith('/') ? url.href : `${url.href}/`;
  const segments = url.pathname.split('/').filter(Boolean);
  const fallbackName = decodeURIComponent(segments[segments.length - 1] ?? 'calendar');
  const color = propText(resource, qname(NS.APPLE_ICAL, 'calendar-color'));
  const description = propText(resource, caldavName('calendar-description'));
  const ctag = propText(resource, qname(NS.CALSERVER, 'getctag'));
  return {
    id,
    name: propText(resource, dav('displayname')) ?? fallbackName,
    ...(color ? { color: color.toUpperCase() } : {}),
    ...(description ? { description } : {}),
    components,
    writable: writableFrom(resource),
    ...(ctag ? { ctag } : {}),
    ...sharingFrom(resource, type, principal),
    ...publishedFrom(resource),
  };
}

function propXml(name: string): string {
  return xmlEscape(name);
}

export function calendarQueryBody(query: CalendarQuery, withData = true): string {
  const range =
    query.start || query.end
      ? `<c:time-range${query.start ? ` start="${icalUtc(query.start)}"` : ''}${query.end ? ` end="${icalUtc(query.end)}"` : ''}/>`
      : '';
  // Without a component the VCALENDAR filter alone matches every object (RFC 4791, 7.8).
  const inner =
    query.component !== undefined
      ? `<c:comp-filter name="${propXml(query.component)}">${range}</c:comp-filter>`
      : '';
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' +
    (withData
      ? '<d:prop><d:getetag/><c:calendar-data/></d:prop>'
      : '<d:prop><d:getetag/><d:getcontentlength/></d:prop>') +
    `<c:filter><c:comp-filter name="VCALENDAR">${inner}</c:comp-filter></c:filter>` +
    '</c:calendar-query>'
  );
}

export function calendarMultigetBody(paths: string[]): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' +
    '<d:prop><d:getetag/><c:calendar-data/></d:prop>' +
    paths.map((p) => `<d:href>${xmlEscape(p)}</d:href>`).join('') +
    '</c:calendar-multiget>'
  );
}

export class CalDavService implements CalDavClient {
  readonly dav: WebDav;
  readonly http: DavHttp;
  readonly serverUrl: URL;
  private readonly isAllowed: (url: URL) => boolean;
  private readonly ttl: number;
  private discovery:
    Promise<{ principal: URL; home: URL; addresses: string[]; identities: string[] }> | undefined;
  private calendars: { at: number; list: CalendarInfo[] } | undefined;
  /**
   * Objects whose calendar-multiget failed alone, by href and ETag, with the
   * reason and the time until which they are not fetched again. A changed
   * object has a new ETag and is fetched again. See fetchObjects.
   */
  private readonly broken = new Map<string, { reason: string; until: number }>();

  constructor(options: CalDavOptions) {
    this.dav = options.dav;
    this.http = options.http;
    this.serverUrl = options.serverUrl;
    this.isAllowed = options.isAllowed;
    this.ttl = options.calendarTtlMs ?? 30_000;
  }

  private discover(): Promise<{
    principal: URL;
    home: URL;
    addresses: string[];
    identities: string[];
  }> {
    this.discovery ??= discoverHome(
      { dav: this.dav, service: 'caldav', serverUrl: this.serverUrl, isAllowed: this.isAllowed },
      caldavName('calendar-home-set'),
      [caldavName('calendar-user-address-set')],
    ).then(
      (d) => ({
        principal: d.principal,
        home: d.home,
        addresses: d.principalResources.flatMap((r) =>
          mailtoAddresses(r.props.get(caldavName('calendar-user-address-set'))),
        ),
        identities: d.principalResources.flatMap((r) =>
          findChildren(r.props.get(caldavName('calendar-user-address-set')), dav('href'))
            .map((h) => textContent(h).trim().toLowerCase())
            .filter((v) => v !== ''),
        ),
      }),
      (err: unknown) => {
        this.discovery = undefined;
        throw err;
      },
    );
    return this.discovery;
  }

  async homeSet(): Promise<URL> {
    return (await this.discover()).home;
  }

  async userAddresses(): Promise<string[]> {
    return (await this.discover()).addresses;
  }

  async userIdentities(): Promise<string[]> {
    return (await this.discover()).identities;
  }

  private invalidate(): void {
    this.calendars = undefined;
  }

  async listCalendars(options: { refresh?: boolean } = {}): Promise<CalendarInfo[]> {
    const cached = this.calendars;
    if (cached && !options.refresh && Date.now() - cached.at < this.ttl) return cached.list;
    const { home, principal } = await this.discover();
    const ms = await this.dav.propfind(home, CALENDAR_PROPS, '1', { within: home });
    const list = ms.resources.flatMap((r) => {
      const c = calendarFrom(r, principal);
      return c ? [c] : [];
    });
    this.calendars = { at: Date.now(), list };
    return list;
  }

  /** Normalizes an id to a collection URL below the home set. Throws for anything else. */
  private async collectionUrl(id: string): Promise<URL> {
    const home = await this.homeSet();
    const url = resolveHref(id, home, { isAllowed: this.isAllowed, within: home });
    return new URL(url.pathname.endsWith('/') ? url.href : `${url.href}/`);
  }

  async findCalendar(id: string): Promise<CalendarInfo | undefined> {
    let url: URL;
    try {
      url = await this.collectionUrl(id);
    } catch {
      return undefined;
    }
    return (await this.listCalendars()).find((c) => c.id === url.href);
  }

  private async requireCalendar(id: string): Promise<CalendarInfo> {
    const found = await this.findCalendar(id);
    if (!found) throw notFound('Calendar');
    return found;
  }

  async createCalendar(input: NewCalendar): Promise<CalendarInfo> {
    const home = await this.homeSet();
    const url = new URL(`${randomUUID().toUpperCase()}/`, home);
    const components = input.components
      .map((c) => `<comp xmlns="${NS.CALDAV}" name="${xmlEscape(c)}"/>`)
      .join('');
    await this.dav.mkcalendar(url, {
      [dav('displayname')]: input.name,
      ...(input.color ? { [qname(NS.APPLE_ICAL, 'calendar-color')]: input.color } : {}),
      ...(input.description ? { [caldavName('calendar-description')]: input.description } : {}),
      [caldavName('supported-calendar-component-set')]: { xml: components },
    });
    this.invalidate();
    const created = (await this.listCalendars({ refresh: true })).find((c) => c.id === url.href);
    if (!created) throw protocolError('The calendar was created but the server does not list it.');
    return created;
  }

  async updateCalendar(id: string, change: CalendarChange): Promise<CalendarInfo> {
    const calendar = await this.requireCalendar(id);
    const url = new URL(calendar.id);
    const set: Record<string, string> = {};
    const remove: string[] = [];
    if (change.name !== undefined) set[dav('displayname')] = change.name;
    const colorName = qname(NS.APPLE_ICAL, 'calendar-color');
    if (change.color === null) remove.push(colorName);
    else if (change.color !== undefined) set[colorName] = change.color;
    const descName = caldavName('calendar-description');
    if (change.description === null) remove.push(descName);
    else if (change.description !== undefined) set[descName] = change.description;
    const refused = await this.dav.proppatch(url, { set, remove });
    this.invalidate();
    if (refused.length > 0) {
      throw protocolError(
        `The server refused to change ${refused.map((r) => r.replace(/^\{[^}]*\}/, '')).join(', ')}.`,
      );
    }
    return this.requireCalendar(id);
  }

  async deleteCalendar(id: string): Promise<void> {
    const calendar = await this.requireCalendar(id);
    await this.dav.delete(new URL(calendar.id));
    this.invalidate();
  }

  private objectFrom(resource: DavResource): CalendarObject | undefined {
    const data = textContent(resource.props.get(caldavName('calendar-data')));
    const etag = propText(resource, dav('getetag'));
    if (data.trim() === '' || !etag || resource.url.pathname.endsWith('/')) return undefined;
    return { id: resource.href, etag, data };
  }

  async queryObjects(calendarId: string, query: CalendarQuery): Promise<CalendarObject[]> {
    const calendar = await this.requireCalendar(calendarId);
    const url = new URL(calendar.id);
    const ms = await this.dav.report(url, calendarQueryBody(query), '1', { within: url });
    return ms.resources.flatMap((r) => {
      const o = this.objectFrom(r);
      return o ? [o] : [];
    });
  }

  async fetchObjects(
    calendarId: string,
    query: CalendarQuery,
    limits: FetchLimits,
  ): Promise<FetchedObjects> {
    const budget = limits.budget ?? new FetchBudget();
    const outer = budget.signal;
    if (outer?.aborted) throw cancelled();
    const calendar = await this.requireCalendar(calendarId);
    const url = new URL(calendar.id);
    const share = fetchShare(budget);
    if (share.ms <= 0) {
      throw new ICloudError(`The calendar was not read, ${share.timeText}`, {
        service: 'caldav',
        code: 'timeout',
      });
    }
    if (share.requests <= 0) {
      throw new ICloudError(`The calendar was not read, ${share.requestText}`, {
        service: 'caldav',
        code: 'too-large',
      });
    }
    // One signal for every request of this calendar: aborted with the call, or at the deadline
    // of the calendar, so a request that hangs ends with it and frees its socket.
    const window = new AbortController();
    let expired = false;
    const onAbort = () => window.abort();
    outer?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      expired = true;
      window.abort();
    }, share.ms);
    timer.unref?.();
    let sent = 0;
    const send = async (body: string) => {
      if (outer?.aborted) throw cancelled();
      if (expired) throw new OutOfTime();
      sent++;
      budget.count();
      try {
        return await this.dav.report(url, body, '1', { within: url, signal: window.signal });
      } catch (err) {
        if (outer?.aborted) throw cancelled();
        if (expired) throw new OutOfTime();
        throw err;
      }
    };
    try {
      const wide = share.requests * WIDE_SHARE;
      return await this.fetchIn(url, query, limits, wide, send, () => {
        if (outer?.aborted) throw cancelled();
        if (expired) return share.timeText;
        if (sent >= share.requests) return share.requestText;
        return undefined;
      });
    } catch (err) {
      if (err instanceof OutOfTime) {
        throw new ICloudError(`The calendar was not read, ${share.timeText}`, {
          service: 'caldav',
          code: 'timeout',
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * The steps of fetchObjects. `send` sends one REPORT within the budget and
   * throws OutOfTime when the deadline cancelled it, `stop` tells why no
   * further request may be sent, undefined while one may. The first `wide`
   * batches split the largest halves first, the rest the smallest.
   */
  private async fetchIn(
    url: URL,
    query: CalendarQuery,
    limits: FetchLimits,
    wide: number,
    send: (body: string) => Promise<DavMultistatus>,
    stop: () => string | undefined,
  ): Promise<FetchedObjects> {
    const listed = await send(calendarQueryBody(query, false));
    const out: FetchedObjects = { objects: [], failed: [] };
    const entries: Array<{ id: string; etag: string; path: string; size: number | undefined }> = [];
    for (const r of listed.resources) {
      const etag = propText(r, dav('getetag'));
      if (!etag || r.url.pathname.endsWith('/')) continue;
      const length = Number(propText(r, dav('getcontentlength')));
      const size = Number.isFinite(length) && length >= 0 ? length : undefined;
      if (size !== undefined && size > limits.maxObjectBytes) {
        out.failed.push({ id: r.href, etag, reason: tooLargeObject(limits.maxObjectBytes) });
        continue;
      }
      if (size !== undefined && size > limits.maxResponseBytes) {
        out.failed.push({ id: r.href, etag, reason: tooLargeReason(limits.maxResponseBytes) });
        continue;
      }
      const known = this.knownBroken(r.href, etag);
      if (known !== undefined) {
        out.failed.push({ id: r.href, etag, reason: known });
        continue;
      }
      entries.push({ id: r.href, etag, path: r.url.pathname, size });
    }
    // Calendar data comes XML escaped: "&" becomes "&amp;", five times as long. A sixth of the
    // limit fits even then, with room for the XML around it.
    const budget = Math.max(1, Math.floor(limits.maxResponseBytes / 6));
    const batches: Array<typeof entries> = [];
    let current: typeof entries = [];
    let bytes = 0;
    for (const e of entries) {
      const size = e.size ?? budget / FETCH_BATCH;
      if (current.length > 0 && (current.length >= FETCH_BATCH || bytes + size > budget)) {
        batches.push(current);
        current = [];
        bytes = 0;
      }
      current.push(e);
      bytes += size;
    }
    if (current.length > 0) batches.push(current);
    const fail = (list: typeof entries, reason: string) => {
      for (const e of list) out.failed.push({ id: e.id, etag: e.etag, reason });
    };
    // An answer about the objects (too large, a server or XML error) is returned as the error,
    // every other error is thrown.
    const fetch = async (batch: typeof entries): Promise<CalendarObject[] | ICloudError> => {
      let ms;
      try {
        ms = await send(calendarMultigetBody(batch.map((e) => e.path)));
      } catch (err) {
        if (!(err instanceof ICloudError) || !SPLIT_CODES.has(err.code)) throw err;
        return err;
      }
      // Only objects asked for. One deleted between the two requests is gone, not unreadable.
      const asked = new Set(batch.map((e) => e.path));
      return ms.resources.flatMap((r) => {
        const o = this.objectFrom(r);
        return o && asked.has(r.url.pathname) ? [o] : [];
      });
    };
    // First every batch once, so the objects in batches that work are read before any request
    // goes to splitting. Then the halves of the failing ones, for WIDE_SHARE of the requests the
    // oldest and so largest first: that finds own objects stored next to each other behind many
    // broken ones. After that the newest and so smallest first: every call gets down to single
    // objects and remembers the broken ones, so the next call gets further. Largest first alone
    // could spend the whole budget above single objects, every later call would repeat that.
    const halves: Array<typeof entries> = [];
    let fetched = 0;
    const take = () => batches.shift() ?? (fetched < wide ? halves.shift() : halves.pop());
    let why: string | undefined;
    for (let batch = take(); batch !== undefined; batch = take()) {
      why ??= stop();
      if (why !== undefined) {
        fail(batch, `The calendar object was not fetched, ${why}`);
        continue;
      }
      let got;
      fetched++;
      try {
        got = await fetch(batch);
      } catch (err) {
        if (err instanceof OutOfTime) {
          // Back into the queue, the next round reports it with the time limit.
          halves.push(batch);
          continue;
        }
        if (!(err instanceof ICloudError) || !STOP_CODES.has(err.code)) throw err;
        why = `reading this calendar stopped at an error. ${err.message}`;
        fail(batch, `The calendar object was not fetched, ${why}`);
        continue;
      }
      if (!(got instanceof ICloudError)) {
        out.objects.push(...got);
      } else if (batch.length === 1) {
        fail(batch, got.message);
        if (got.status === undefined || !OUTAGE_STATUS.has(got.status)) {
          this.rememberBroken(batch[0]!.id, batch[0]!.etag, got.message);
        }
      } else {
        const half = Math.ceil(batch.length / 2);
        halves.push(batch.slice(half), batch.slice(0, half));
      }
    }
    return out;
  }

  /** Why this version of the object is not fetched for now, undefined when it may be. */
  private knownBroken(id: string, etag: string): string | undefined {
    const key = brokenKey(id, etag);
    const known = this.broken.get(key);
    if (known === undefined) return undefined;
    if (known.until > performance.now()) return known.reason;
    this.broken.delete(key);
    return undefined;
  }

  private rememberBroken(id: string, etag: string, reason: string): void {
    const key = brokenKey(id, etag);
    // Set again at the end: a Map keeps insertion order, so the first key is the oldest.
    this.broken.delete(key);
    this.broken.set(key, { reason, until: performance.now() + BROKEN_OBJECT_MS });
    if (this.broken.size > BROKEN_OBJECTS_MAX) {
      this.broken.delete(this.broken.keys().next().value!);
    }
  }

  async multiget(calendarId: string, ids: string[]): Promise<CalendarObject[]> {
    const calendar = await this.requireCalendar(calendarId);
    const url = new URL(calendar.id);
    const paths = ids.map(
      (id) => resolveHref(id, url, { isAllowed: this.isAllowed, within: url }).pathname,
    );
    const out: CalendarObject[] = [];
    for (let i = 0; i < paths.length; i += MULTIGET_BATCH) {
      const ms = await this.dav.report(
        url,
        calendarMultigetBody(paths.slice(i, i + MULTIGET_BATCH)),
        '1',
        { within: url },
      );
      for (const r of ms.resources) {
        const o = this.objectFrom(r);
        if (o) out.push(o);
      }
    }
    return out;
  }

  /** Object URL and the calendar it lives in. The id must be a direct child of a known calendar. */
  private async locate(id: string): Promise<{ url: URL; calendar: CalendarInfo }> {
    const home = await this.homeSet();
    const url = resolveHref(id, home, { isAllowed: this.isAllowed, within: home });
    if (url.pathname.endsWith('/')) throw notFound('Calendar object');
    const parent = new URL('.', url).href;
    const calendar = (await this.listCalendars()).find((c) => c.id === parent);
    if (!calendar) throw notFound('Calendar object');
    return { url, calendar };
  }

  async calendarOfObject(id: string): Promise<CalendarInfo> {
    return (await this.locate(id)).calendar;
  }

  async getObject(id: string): Promise<{ calendar: CalendarInfo; object: CalendarObject }> {
    const { url, calendar } = await this.locate(id);
    const res = await this.dav.get(url);
    if (!res.etag) throw protocolError('The server did not return an ETag for the object.');
    return { calendar, object: { id: url.href, etag: res.etag, data: res.body } };
  }

  private async etagOf(url: URL): Promise<string> {
    const res = await this.dav.get(url);
    if (!res.etag) throw protocolError('The server did not return an ETag for the object.');
    return res.etag;
  }

  async createObject(
    calendarId: string,
    data: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ id: string; etag: string }> {
    const calendar = await this.requireCalendar(calendarId);
    const url = new URL(`${randomUUID()}.ics`, calendar.id);
    const { etag } = await this.dav.put(url, data, ICS, { ifNoneMatch: '*' }, options);
    return { id: url.href, etag: etag ?? (await this.etagOf(url)) };
  }

  async updateObject(id: string, data: string, etag: string): Promise<{ etag: string }> {
    const { url } = await this.locate(id);
    const res = await this.dav.put(url, data, ICS, { ifMatch: etag });
    return { etag: res.etag ?? (await this.etagOf(url)) };
  }

  async deleteObject(id: string, etag: string): Promise<void> {
    const { url } = await this.locate(id);
    await this.dav.delete(url, { ifMatch: etag });
  }

  /** For requests whose If-Match iCloud ignores: the ETag as it is now must be `etag`. */
  private async requireEtag(
    url: URL,
    etag: string,
    options: { signal?: AbortSignal },
  ): Promise<void> {
    try {
      const now = (await this.dav.get(url, options)).etag;
      if (now !== etag) throw new ChangedMeanwhileError('caldav');
    } catch (err) {
      throw markNotSent(err instanceof Error ? err : new Error(String(err)));
    }
  }

  async moveObject(
    id: string,
    targetCalendarId: string,
    etag: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ id: string }> {
    const { url } = await this.locate(id);
    const target = await this.requireCalendar(targetCalendarId);
    const name = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
    const destination = new URL(`./${name}`, target.id);
    if (destination.origin !== url.origin || new URL('.', destination).href !== target.id) {
      throw markNotSent(protocolError('The object cannot be moved to this calendar.'));
    }
    await this.requireEtag(url, etag, options);
    await this.dav.move(url, destination, options);
    return { id: destination.href };
  }

  async changesSince(
    calendarId: string,
    token: string | undefined,
    options: ChangesOptions,
  ): Promise<CalendarChanges> {
    const calendar = await this.requireCalendar(calendarId);
    const url = new URL(calendar.id);
    if (token !== undefined) checkSyncToken(token);
    // The request goes through DavHttp directly: WebDav.report maps every 403 to the same error
    // and never quotes the body, and an invalid token is told apart by the valid-sync-token
    // element in the 403 answer (RFC 6578, 3.2).
    const res = await this.http.request({
      method: 'REPORT',
      url,
      headers: { Depth: '0', 'Content-Type': 'application/xml; charset=utf-8' },
      body: syncCollectionBody(token),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (res.status === 403 && token !== undefined && /valid-sync-token/i.test(res.text())) {
      throw new ICloudError(
        'iCloud no longer accepts this sync token (it is invalid or expired). Start again without a token ' +
          'to get a new one.',
        { service: 'caldav', code: 'invalid', status: 403 },
      );
    }
    this.dav.check(res, 'REPORT', [207]);
    const ms = parseMultistatus(res.text(), res.url, { isAllowed: this.isAllowed, within: url });
    // A token the next call would refuse is no use to the caller.
    if (
      ms.syncToken === undefined ||
      ms.syncToken === '' ||
      ms.syncToken.length > MAX_SYNC_TOKEN_CHARS ||
      !SYNC_TOKEN_PATTERN.test(ms.syncToken)
    ) {
      throw protocolError('The server did not return a usable sync token.');
    }
    const out: CalendarChanges = { changed: [], deleted: [], truncated: false };
    if (token === undefined) return { ...out, syncToken: ms.syncToken };
    for (const r of ms.resources) {
      if (r.url.pathname.endsWith('/')) continue;
      if (out.changed.length + out.deleted.length >= options.limit) {
        out.truncated = true;
        break;
      }
      if (r.status === 404 || r.status === 410) {
        out.deleted.push(r.href);
        continue;
      }
      const etag = propText(r, dav('getetag'));
      if (etag) out.changed.push({ id: r.href, etag });
    }
    return out.truncated ? out : { ...out, syncToken: ms.syncToken };
  }

  async shareCalendar(
    calendarId: string,
    change: { set?: ShareAccess[]; remove?: string[] },
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    await this.postAction(calendarId, shareBody(change), options);
  }

  async publishCalendar(
    calendarId: string,
    publish: boolean,
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const name = publish ? 'publish-calendar' : 'unpublish-calendar';
    await this.postAction(
      calendarId,
      `<?xml version="1.0" encoding="utf-8"?><cs:${name} xmlns:cs="${NS.CALSERVER}"/>`,
      options,
    );
  }

  private async postAction(
    calendarId: string,
    body: string,
    options: { signal?: AbortSignal },
  ): Promise<void> {
    const calendar = await this.requireCalendar(calendarId);
    try {
      await this.dav.post(new URL(calendar.id), body, {
        expected: POST_DONE,
        contentType: XML_BODY,
        ...options,
      });
    } finally {
      // Also after an error: who sees the calendar may have changed on the server.
      this.invalidate();
    }
  }

  async maxAttachmentSize(
    calendarId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<number | undefined> {
    const calendar = await this.requireCalendar(calendarId);
    const url = new URL(calendar.id);
    const name = caldavName('max-attachment-size');
    const ms = await this.dav.propfind(url, [name], '0', { within: url, ...options });
    for (const r of ms.resources) {
      const text = propText(r, name);
      if (text !== undefined && /^\d{1,15}$/.test(text)) return Number(text);
    }
    return undefined;
  }

  async addAttachment(
    id: string,
    file: { filename: string; contentType: string; content: Buffer },
    etag: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const { url } = await this.locate(id);
    await this.requireEtag(url, etag, options);
    url.search = '?action=attachment-add';
    await this.dav.post(url, file.content, {
      expected: POST_DONE,
      contentType: file.contentType,
      contentDisposition: attachmentDisposition(file.filename),
      ifMatch: etag,
      ...options,
    });
  }

  async removeAttachment(
    id: string,
    managedId: string,
    etag: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const { url } = await this.locate(id);
    await this.requireEtag(url, etag, options);
    url.search = `?action=attachment-remove&managed-id=${encodeURIComponent(managedId)}`;
    await this.dav.post(url, undefined, { expected: POST_DONE, ifMatch: etag, ...options });
  }
}

/* ----------------------------------------------------- post actions */

const XML_BODY = 'application/xml; charset=utf-8';
/** iCloud answers a share with 200 and publishing with 202. */
const POST_DONE = [200, 201, 202, 204] as const;

/** Body of a CS:share request. Addresses are escaped like any other text. */
export function shareBody(change: { set?: ShareAccess[]; remove?: string[] }): string {
  const href = (address: string) => `<d:href>${xmlEscape(`mailto:${address}`)}</d:href>`;
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    `<cs:share xmlns:d="DAV:" xmlns:cs="${NS.CALSERVER}">` +
    (change.set ?? [])
      .map(
        (s) =>
          `<cs:set>${href(s.address)}${s.access === 'read-write' ? '<cs:read-write/>' : '<cs:read/>'}</cs:set>`,
      )
      .join('') +
    (change.remove ?? []).map((a) => `<cs:remove>${href(a)}</cs:remove>`).join('') +
    '</cs:share>'
  );
}

/**
 * The Content-Disposition of an attachment. iCloud answers 400 unless the
 * name is a quoted string. Only printable ASCII is taken: other characters
 * have no safe form in a quoted string, and whether iCloud reads the
 * extended form (filename*) is not known.
 */
export function attachmentDisposition(filename: string): string {
  if (!/^[\x20-\x7e]{1,255}$/.test(filename)) {
    throw new ICloudError('The file name of the attachment must be printable ASCII.', {
      service: 'caldav',
      code: 'invalid',
    });
  }
  return `attachment; filename="${filename.replace(/["\\]/g, '\\$&')}"`;
}

/* --------------------------------------------------------------- sync */

/** Longest sync token the tools accept. iCloud tokens are far shorter. */
export const MAX_SYNC_TOKEN_CHARS = 512;
/** The characters of a URL or a base64 token, nothing that could end the XML element or add markup. */
export const SYNC_TOKEN_PATTERN = /^[A-Za-z0-9\-._~:/?#@!$&'()*+,;=%]+$/;

export interface ChangesOptions {
  /** Most changed and deleted objects returned together, more set `truncated`. */
  limit: number;
  signal?: AbortSignal;
}

export interface CalendarChanges {
  /** The token for the next call. Undefined when `truncated`: the list is incomplete, a token would skip changes. */
  syncToken?: string;
  /** Objects created or changed since the token. */
  changed: Array<{ id: string; etag: string }>;
  /** Ids of objects deleted since the token. */
  deleted: string[];
  truncated: boolean;
}

/** Body of a sync-collection report for ETags only. The token is escaped like any other text. */
export function syncCollectionBody(token: string | undefined): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<d:sync-collection xmlns:d="DAV:">' +
    (token === undefined || token === ''
      ? '<d:sync-token/>'
      : `<d:sync-token>${xmlEscape(token)}</d:sync-token>`) +
    '<d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>'
  );
}

/** Checks a sync token before it goes into a request body. */
export function checkSyncToken(token: string): string {
  if (
    token.length === 0 ||
    token.length > MAX_SYNC_TOKEN_CHARS ||
    !SYNC_TOKEN_PATTERN.test(token)
  ) {
    throw new ICloudError(
      'Invalid sync token, pass the token exactly as icloud_calendar_changes returned it.',
      { service: 'caldav', code: 'invalid' },
    );
  }
  return token;
}

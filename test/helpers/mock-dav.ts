import type { ServerResponse } from 'node:http';
import { decodeXmlText, parseXml, type XmlElement } from '../../src/icloud/dav.js';
import type { KeyPair } from './certs.js';
import { type RecordedRequest, startServer, type TestServer } from './server.js';

/*
 * A small in-memory CalDAV and CardDAV server for tool tests, shaped like
 * iCloud: discovery through current-user-principal, a calendar home with
 * calendars, an address book `card` in the CardDAV home, ETags with
 * If-Match and If-None-Match. As measured on iCloud, a UID exists once per
 * account (a PUT of one that another object has gives 412), and MOVE and the
 * attachment actions ignore If-Match. Time ranges are not evaluated, the
 * tools filter occurrences themselves.
 */

export const PRINCIPAL = '/123/principal/';
export const CAL_HOME = '/123/calendars/';
export const CARD_HOME = '/123/carddavhome/';
export const BOOK = '/123/carddavhome/card/';

export interface StoredObject {
  etag: string;
  data: string;
}

export interface MockCalendar {
  name: string;
  color?: string;
  description?: string;
  components: string[];
  /** False: the privilege set reports read only (a shared calendar). */
  writable: boolean;
  objects: Map<string, StoredObject>;
  /**
   * DAV:owner href. Default PRINCIPAL, the account itself. null leaves the
   * property out, as a server that does not report it.
   */
  owner?: string | null;
  /** CS:shared in the resource type: a calendar someone else shares with the account. */
  sharedIn?: boolean;
  /** CS:shared-owner in the resource type: a calendar of the account shared with others. */
  sharedOwner?: boolean;
  /** CS:invite: the organizer href and the user hrefs. Left out when undefined. */
  invite?: { organizer?: string; users: string[] };
  /** CS:allowed-sharing-modes is reported unless this is false. */
  sharingModes?: boolean;
  /** CS:publish-url with this href: the calendar is published. */
  publishUrl?: string;
  /** CS:pre-publish-url with this href. Default: an href of its own, iCloud sends one on every calendar. */
  prePublishUrl?: string;
  /** CS:publish-url with this XML inside as it is, for forms without a D:href. */
  publishXml?: string;
  /** supported-calendar-component-set is reported unless this is false. */
  reportComponents?: boolean;
  /** CS:getctag is reported unless this is false. */
  reportCtag?: boolean;
  /** CALDAV:max-attachment-size, reported to a PROPFIND of the calendar itself. */
  maxAttachmentSize?: number;
}

export interface MockDav extends TestServer {
  /** Calendars by collection path, for example /123/calendars/work/. */
  calendars: Map<string, MockCalendar>;
  /** Calendar queries received, the request bodies. */
  queries: string[];
  /** vCards by path below BOOK. */
  cards: Map<string, StoredObject>;
  /** calendar-user-address-set hrefs. */
  addresses: string[];
  /** Runs before a PUT, MOVE or DELETE is applied, to simulate a concurrent change. */
  beforeWrite?: (method: string, path: string) => void;
  /** Runs before a POST action is applied. A status it returns is answered instead. */
  beforePost?: (path: string, body: string) => number | undefined;
  /** Runs before any request is answered, to simulate a change between two reads. */
  beforeRequest?: (method: string, path: string) => void;
  /**
   * True answers a calendar-multiget for these paths with 500, as for a broken object. A number
   * answers with that status, 'drop' closes the connection without an answer.
   */
  failMultiget?: (paths: string[]) => boolean | number | 'drop';
  /** Answers every calendar-multiget only after this many ms, as a slow or hanging server. */
  multigetDelayMs?: number;
  /**
   * Status the address book answers a sync token it does not know with. iCloud sends 412 here,
   * calendars send 403 with valid-sync-token. Set 403 to cover a server that follows RFC 6578.
   */
  bookInvalidTokenStatus: 403 | 412;
  /** Content of managed attachments by their managed id, for a stand-in of the gateway. */
  attachments: Map<string, Buffer>;
  /** Absolute URL of a path. */
  href(path: string): string;
  addCalendar(slug: string, calendar: Partial<MockCalendar> & { name: string }): string;
  /** Stores an object, returns its absolute URL. */
  put(collection: string, name: string, data: string): string;
  /** Changes the ETag of an object, as another client would. */
  touch(path: string): void;
  /** Requests of a method, optionally only those to a path. */
  calls(method: string, path?: string): RecordedRequest[];
  /** Deletes an object as another client would, so sync-collection reports it as deleted. */
  remove(path: string): void;
  /** Makes every sync token issued so far invalid (403 with valid-sync-token), as iCloud does after a while. */
  expireSyncTokens(): void;
}

const NS_DECL =
  'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" ' +
  'xmlns:cs="http://calendarserver.org/ns/" xmlns:x="http://apple.com/ns/ical/"';

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function multistatus(responses: Array<{ href: string; props: string }>): string {
  return (
    `<?xml version="1.0" encoding="utf-8"?><d:multistatus ${NS_DECL}>` +
    responses
      .map(
        (r) =>
          `<d:response><d:href>${esc(r.href)}</d:href><d:propstat><d:prop>${r.props}</d:prop>` +
          '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>',
      )
      .join('') +
    '</d:multistatus>'
  );
}

function send(
  res: ServerResponse,
  status: number,
  body = '',
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'Content-Type': body.startsWith('<?xml') ? 'application/xml; charset=utf-8' : 'text/plain',
    'Content-Length': String(Buffer.byteLength(body)),
    ...headers,
  });
  res.end(body);
}

function find(el: XmlElement, name: string): XmlElement | undefined {
  if (el.name === name) return el;
  for (const c of el.children) {
    const f = find(c, name);
    if (f) return f;
  }
  return undefined;
}

function textIn(el: XmlElement | undefined): string | undefined {
  if (!el) return undefined;
  return el.text + el.children.map((c) => textIn(c) ?? '').join('');
}

let etagCounter = 0;
let managedCounter = 0;
const newEtag = () => `"e${++etagCounter}"`;

const SYNC_PREFIX = 'https://sync.mock.invalid/token/';

/** A sync-collection response: changed objects with their ETag, deleted ones with status 404 (RFC 6578). */
function syncResponse(
  changed: Array<{ href: string; etag: string }>,
  deleted: string[],
  token: string,
): string {
  return (
    `<?xml version="1.0" encoding="utf-8"?><d:multistatus ${NS_DECL}>` +
    changed
      .map(
        (c) =>
          `<d:response><d:href>${esc(c.href)}</d:href><d:propstat><d:prop><d:getetag>${esc(c.etag)}</d:getetag></d:prop>` +
          '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>',
      )
      .join('') +
    deleted
      .map(
        (h) =>
          `<d:response><d:href>${esc(h)}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`,
      )
      .join('') +
    `<d:sync-token>${esc(token)}</d:sync-token></d:multistatus>`
  );
}

export async function startMockDav(pair: KeyPair): Promise<MockDav> {
  const calendars = new Map<string, MockCalendar>();
  const cards = new Map<string, StoredObject>();
  // Address book sync tokens (RFC 6578): each token stands for the ETags the book had when it was issued.
  const bookSnapshots = new Map<string, Map<string, string>>();
  // Set once the server runs, the handler only reads it during requests.
  const ref: { mock?: MockDav } = {};

  const inviteXml = (invite: NonNullable<MockCalendar['invite']>) =>
    '<cs:invite>' +
    (invite.organizer !== undefined
      ? `<cs:organizer><d:href>${esc(invite.organizer)}</d:href><cs:common-name>Owner</cs:common-name></cs:organizer>`
      : '') +
    invite.users
      .map(
        (u) =>
          `<cs:user><d:href>${esc(u)}</d:href><cs:invite-accepted/><cs:access><cs:read-write/></cs:access></cs:user>`,
      )
      .join('') +
    '</cs:invite>';

  const calendarProps = (path: string, c: MockCalendar) =>
    '<d:resourcetype><d:collection/><c:calendar/>' +
    (c.sharedIn ? '<cs:shared/>' : '') +
    (c.sharedOwner ? '<cs:shared-owner/>' : '') +
    '</d:resourcetype>' +
    (c.owner === null ? '' : `<d:owner><d:href>${esc(c.owner ?? PRINCIPAL)}</d:href></d:owner>`) +
    (c.invite ? inviteXml(c.invite) : '') +
    // As iCloud answers: publish-url is an empty element unless the calendar is published.
    `<cs:publish-url>${c.publishXml ?? (c.publishUrl ? `<d:href>${esc(c.publishUrl)}</d:href>` : '')}</cs:publish-url>` +
    `<cs:pre-publish-url><d:href>${esc(c.prePublishUrl ?? `webcal://p01-caldav.icloud.com/published/2/pre${path.length}`)}</d:href></cs:pre-publish-url>` +
    (c.sharingModes === false
      ? ''
      : '<cs:allowed-sharing-modes><cs:can-be-shared/><cs:can-be-published/></cs:allowed-sharing-modes>') +
    `<d:displayname>${esc(c.name)}</d:displayname>` +
    (c.color ? `<x:calendar-color>${esc(c.color)}</x:calendar-color>` : '') +
    (c.description
      ? `<c:calendar-description>${esc(c.description)}</c:calendar-description>`
      : '') +
    (c.reportComponents === false
      ? ''
      : `<c:supported-calendar-component-set>${c.components.map((n) => `<c:comp name="${n}"/>`).join('')}</c:supported-calendar-component-set>`) +
    (c.reportCtag === false ? '' : `<cs:getctag>${c.objects.size}-${path.length}</cs:getctag>`) +
    '<d:current-user-privilege-set><d:privilege><d:read/></d:privilege>' +
    (c.writable ? '<d:privilege><d:write/></d:privilege>' : '') +
    '</d:current-user-privilege-set>';

  const objectXml = (href: string, o: StoredObject, dataTag: string) =>
    `<d:getetag>${esc(o.etag)}</d:getetag><${dataTag}>${esc(o.data)}</${dataTag}>`;

  const split = (path: string) => {
    const i = path.lastIndexOf('/');
    return { parent: path.slice(0, i + 1), name: path.slice(i + 1) };
  };

  const collectionOf = (path: string): Map<string, StoredObject> | undefined => {
    const { parent } = split(path);
    if (parent === BOOK) return cards;
    return calendars.get(parent)?.objects;
  };

  // Sync tokens carry a revision number. Every write adds a revision and a log entry, a token
  // older than syncFloor is refused as iCloud does for tokens it no longer keeps.
  let revision = 0;
  let syncFloor = 0;
  const changeLog: Array<{ rev: number; path: string }> = [];
  const logChange = (path: string) => changeLog.push({ rev: ++revision, path });

  const syncReport = (calendarPath: string, calendar: MockCalendar, body: string) => {
    const raw = /<d:sync-token>([^<]*)<\/d:sync-token>/.exec(body)?.[1];
    const issued = `${SYNC_PREFIX}${revision}`;
    if (raw === undefined || raw === '') {
      const all = [...calendar.objects].map(([href, o]) => ({ href, etag: o.etag }));
      return syncResponse(all, [], issued);
    }
    const token = decodeXmlText(raw);
    const rev = token.startsWith(SYNC_PREFIX) ? Number(token.slice(SYNC_PREFIX.length)) : NaN;
    if (!Number.isInteger(rev) || rev < syncFloor || rev > revision) return undefined;
    const latest = new Map<string, number>();
    for (const e of changeLog) {
      if (e.rev > rev && e.path.startsWith(calendarPath)) latest.set(e.path, e.rev);
    }
    const changed: Array<{ href: string; etag: string }> = [];
    const deleted: string[] = [];
    for (const path of latest.keys()) {
      const o = calendar.objects.get(path);
      if (o) changed.push({ href: path, etag: o.etag });
      else deleted.push(path);
    }
    return syncResponse(changed, deleted, issued);
  };

  const uidOf = (data: string) =>
    /^UID(?:;[^:\r\n]*)?:(.*)$/m.exec(data.replace(/\r?\n[ \t]/g, ''))?.[1]?.trim();

  /** Whether another calendar object than the one at `path` has the UID of `data`. */
  const uidTaken = (path: string, data: string) => {
    const uid = uidOf(data);
    return (
      uid !== undefined &&
      [...calendars.values()].some((c) =>
        [...c.objects].some(([p, o]) => p !== path && uidOf(o.data) === uid),
      )
    );
  };

  const hrefsIn = (body: string) =>
    [...body.matchAll(/<d:href>([^<]*)<\/d:href>/g)].map((m) => decodeXmlText(m[1]!));

  /** The POST actions as iCloud answers them: publishing, sharing, managed attachments (RFC 8607). */
  const post = (req: RecordedRequest, path: string, res: ServerResponse) => {
    const query = new URL(req.url, 'https://x').searchParams;
    const refused = ref.mock!.beforePost?.(path, req.body);
    if (refused !== undefined) return send(res, refused);
    const calendar = calendars.get(path);
    if (calendar) {
      const root = parseXml(req.body);
      const CS = '{http://calendarserver.org/ns/}';
      if (root.name === `${CS}publish-calendar`) {
        calendar.publishUrl = `webcal://p01-caldav.icloud.com/published/2/pub${path.length}`;
        return send(res, 202);
      }
      if (root.name === `${CS}unpublish-calendar`) {
        delete calendar.publishUrl;
        return send(res, 202);
      }
      if (root.name !== `${CS}share`) return send(res, 400);
      const users = new Set(calendar.invite?.users ?? []);
      for (const el of root.children) {
        const href = textIn(find(el, '{DAV:}href'))!.trim();
        if (el.name === `${CS}set`) users.add(href);
        else users.delete(href);
      }
      if (users.size > 0) {
        calendar.invite = { users: [...users] };
        calendar.sharedOwner = true;
      } else {
        delete calendar.invite;
        delete calendar.sharedOwner;
      }
      return send(res, 200);
    }
    const existing = collectionOf(path)?.get(path);
    if (!existing) return send(res, 404);
    const action = query.get('action');
    if (action === 'attachment-add') {
      const name = /^attachment; filename="((?:[^"\\]|\\.)*)"$/.exec(
        req.headers['content-disposition'] ?? '',
      )?.[1];
      if (name === undefined) return send(res, 400);
      const id = `4D414E41-0000-4000-8000-${String(++managedCounter).padStart(12, '0')}`;
      const line =
        `ATTACH;FMTTYPE=${req.headers['content-type']!.split(';')[0]};SIZE=${req.raw.length};` +
        `FILENAME="${name}";MANAGED-ID=${id}:https://gateway.icloud.com/calendar/${id}`;
      existing.data = existing.data.replace('END:VEVENT', `${line}\r\nEND:VEVENT`);
      ref.mock!.attachments.set(id, req.raw);
    } else if (action === 'attachment-remove') {
      const id = query.get('managed-id') ?? '';
      const kept = existing.data
        .replace(/\r\n /g, '')
        .split('\r\n')
        .filter((l) => !(l.startsWith('ATTACH') && l.includes(`MANAGED-ID=${id}`)));
      if (kept.length === existing.data.replace(/\r\n /g, '').split('\r\n').length) {
        return send(res, 403);
      }
      existing.data = kept.join('\r\n');
    } else {
      return send(res, 400);
    }
    existing.etag = newEtag();
    logChange(path);
    return send(res, 200);
  };

  const handler = (req: RecordedRequest, res: ServerResponse) => {
    const path = new URL(req.url, 'https://x').pathname;
    if (!req.headers.authorization?.startsWith('Basic ')) return send(res, 401);
    ref.mock!.beforeRequest?.(req.method, path);
    const depth = req.headers.depth;

    if (req.method === 'PROPFIND') {
      if (path === '/' || path === '/caldav/' || path === '/carddav/') {
        return send(
          res,
          207,
          multistatus([
            {
              href: path,
              props: `<d:current-user-principal><d:href>${PRINCIPAL}</d:href></d:current-user-principal>`,
            },
          ]),
        );
      }
      if (path === PRINCIPAL) {
        return send(
          res,
          207,
          multistatus([
            {
              href: path,
              props:
                `<c:calendar-home-set><d:href>${CAL_HOME}</d:href></c:calendar-home-set>` +
                `<c:calendar-user-address-set>${ref.mock!.addresses.map((a) => `<d:href>${esc(a)}</d:href>`).join('')}</c:calendar-user-address-set>` +
                `<card:addressbook-home-set><d:href>${CARD_HOME}</d:href></card:addressbook-home-set>`,
            },
          ]),
        );
      }
      if (path === CAL_HOME) {
        const list = [
          { href: CAL_HOME, props: '<d:resourcetype><d:collection/></d:resourcetype>' },
        ];
        if (depth === '1') {
          for (const [p, c] of calendars) list.push({ href: p, props: calendarProps(p, c) });
        }
        return send(res, 207, multistatus(list));
      }
      if (path === CARD_HOME) {
        return send(
          res,
          207,
          multistatus([
            { href: CARD_HOME, props: '<d:resourcetype><d:collection/></d:resourcetype>' },
            {
              href: BOOK,
              props:
                '<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>card</d:displayname>',
            },
          ]),
        );
      }
      if (path === BOOK) {
        const ctag = `<cs:getctag>${[...cards.values()].map((c) => c.etag).join('')}</cs:getctag>`;
        const list = [{ href: BOOK, props: ctag }];
        if (depth === '1') {
          for (const [p, c] of cards)
            list.push({ href: p, props: `<d:getetag>${esc(c.etag)}</d:getetag>` });
        }
        return send(res, 207, multistatus(list));
      }
      const calendar = calendars.get(path);
      if (calendar && depth === '0') {
        const size =
          calendar.maxAttachmentSize === undefined
            ? ''
            : `<c:max-attachment-size>${calendar.maxAttachmentSize}</c:max-attachment-size>`;
        return send(res, 207, multistatus([{ href: path, props: size }]));
      }
      return send(res, 404);
    }

    if (req.method === 'POST') return post(req, path, res);

    if (req.method === 'REPORT') {
      const calendar = calendars.get(path);
      if (calendar && req.body.includes('calendar-query')) ref.mock!.queries.push(req.body);
      if (calendar && req.body.includes('sync-collection')) {
        const answer = syncReport(path, calendar, req.body);
        if (answer === undefined) {
          return send(
            res,
            403,
            '<?xml version="1.0" encoding="utf-8"?><d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>',
          );
        }
        return send(res, 207, answer);
      }
      if (calendar) {
        if (req.body.includes('calendar-multiget')) {
          const answer = () => {
            const fail = ref.mock!.failMultiget?.(hrefsIn(req.body));
            if (fail === 'drop') return void res.destroy();
            if (fail) return send(res, fail === true ? 500 : fail, 'broken');
            const list = hrefsIn(req.body).flatMap((h) => {
              const o = calendar.objects.get(h);
              return o ? [{ href: h, props: objectXml(h, o, 'c:calendar-data') }] : [];
            });
            return send(res, 207, multistatus(list));
          };
          const delay = ref.mock!.multigetDelayMs;
          if (delay === undefined) return answer();
          // A client that gave up has closed the socket, there is no one to answer then.
          setTimeout(() => {
            if (!res.destroyed) answer();
          }, delay).unref();
          return;
        }
        // Only the VCALENDAR filter: every object of the calendar (RFC 4791, 7.8).
        const comps = [...req.body.matchAll(/comp-filter name="([A-Z]+)"/g)].map((m) => m[1]);
        const comp = comps[1];
        const attendees = req.body.includes('prop-filter name="ATTENDEE"');
        const list = [...calendar.objects]
          .filter(([, o]) => comp === undefined || o.data.includes(`BEGIN:${comp}`))
          .filter(([, o]) => !attendees || o.data.includes('ATTENDEE'))
          .map(([h, o]) => ({
            href: h,
            // A query for ETags and sizes only (fetchObjects) gets no calendar data.
            props: req.body.includes('calendar-data')
              ? objectXml(h, o, 'c:calendar-data')
              : `<d:getetag>${esc(o.etag)}</d:getetag>` +
                (req.body.includes('getcontentlength')
                  ? `<d:getcontentlength>${Buffer.byteLength(o.data)}</d:getcontentlength>`
                  : ''),
          }));
        return send(res, 207, multistatus(list));
      }
      if (path === BOOK && req.body.includes('sync-collection')) {
        const asked = /<d:sync-token>([^<]*)<\/d:sync-token>/.exec(req.body)?.[1];
        const since = asked ? bookSnapshots.get(decodeXmlText(asked)) : undefined;
        if (asked && !since) {
          const status = ref.mock!.bookInvalidTokenStatus;
          return status === 412
            ? send(res, 412)
            : send(
                res,
                403,
                '<?xml version="1.0" encoding="utf-8"?><d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>',
              );
        }
        const issued = `data:,mock-sync-${bookSnapshots.size + 1}`;
        bookSnapshots.set(issued, new Map([...cards].map(([p, c]) => [p, c.etag])));
        const entries: string[] = [];
        for (const [p, c] of cards) {
          if (since?.get(p) === c.etag) continue;
          entries.push(
            `<d:response><d:href>${esc(p)}</d:href><d:propstat><d:prop><d:getetag>${esc(c.etag)}</d:getetag></d:prop>` +
              '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>',
          );
        }
        for (const p of since?.keys() ?? []) {
          if (!cards.has(p)) {
            entries.push(
              `<d:response><d:href>${esc(p)}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`,
            );
          }
        }
        return send(
          res,
          207,
          `<?xml version="1.0" encoding="utf-8"?><d:multistatus ${NS_DECL}>${entries.join('')}` +
            `<d:sync-token>${esc(issued)}</d:sync-token></d:multistatus>`,
        );
      }
      if (path === BOOK) {
        const list = hrefsIn(req.body).flatMap((h) => {
          const o = cards.get(h);
          return o ? [{ href: h, props: objectXml(h, o, 'card:address-data') }] : [];
        });
        return send(res, 207, multistatus(list));
      }
      return send(res, 404);
    }

    if (req.method === 'GET') {
      const o = collectionOf(path)?.get(path);
      if (!o) return send(res, 404);
      return send(res, 200, o.data, { ETag: o.etag, 'Content-Type': 'text/calendar' });
    }

    if (req.method === 'PUT') {
      const collection = collectionOf(path);
      if (!collection) return send(res, 409);
      ref.mock!.beforeWrite?.('PUT', path);
      const existing = collection.get(path);
      const ifMatch = req.headers['if-match'];
      if (req.headers['if-none-match'] === '*' && existing) return send(res, 412);
      if (ifMatch !== undefined && (!existing || existing.etag !== ifMatch)) return send(res, 412);
      if (collection !== cards && uidTaken(path, req.body)) return send(res, 412);
      const etag = newEtag();
      collection.set(path, { etag, data: req.body });
      logChange(path);
      return send(res, existing ? 204 : 201, '', { ETag: etag });
    }

    if (req.method === 'MOVE') {
      const raw = req.headers.destination;
      if (typeof raw !== 'string' || !raw.startsWith(`${server.url}/`)) return send(res, 502);
      const to = new URL(raw).pathname;
      const source = collectionOf(path);
      const target = calendars.get(split(to).parent)?.objects;
      if (!source?.has(path)) return send(res, 404);
      if (!target) return send(res, 409);
      ref.mock!.beforeWrite?.('MOVE', path);
      const moving = source.get(path);
      if (!moving) return send(res, 404);
      if (target.has(to) && req.headers.overwrite === 'F') return send(res, 412);
      if (uidTaken(path, moving.data)) return send(res, 412);
      source.delete(path);
      const etag = newEtag();
      target.set(to, { etag, data: moving.data });
      logChange(path);
      logChange(to);
      return send(res, 201);
    }

    if (req.method === 'DELETE') {
      if (calendars.has(path)) {
        calendars.delete(path);
        return send(res, 204);
      }
      const collection = collectionOf(path);
      const existing = collection?.get(path);
      if (!collection || !existing) return send(res, 404);
      ref.mock!.beforeWrite?.('DELETE', path);
      const current = collection.get(path);
      const ifMatch = req.headers['if-match'];
      if (ifMatch !== undefined && current?.etag !== ifMatch) return send(res, 412);
      collection.delete(path);
      logChange(path);
      return send(res, 204);
    }

    if (req.method === 'MKCALENDAR') {
      if (!path.startsWith(CAL_HOME) || calendars.has(path)) return send(res, 405);
      const doc = parseXml(req.body);
      const comps: string[] = [];
      const walk = (el: XmlElement) => {
        if (el.name === '{urn:ietf:params:xml:ns:caldav}comp' && el.attrs.name)
          comps.push(el.attrs.name);
        el.children.forEach(walk);
      };
      walk(doc);
      const color = textIn(find(doc, '{http://apple.com/ns/ical/}calendar-color'));
      const description = textIn(find(doc, '{urn:ietf:params:xml:ns:caldav}calendar-description'));
      calendars.set(path, {
        name: textIn(find(doc, '{DAV:}displayname')) ?? 'Untitled',
        ...(color ? { color } : {}),
        ...(description ? { description } : {}),
        components: comps.length > 0 ? comps : ['VEVENT'],
        writable: true,
        objects: new Map(),
      });
      return send(res, 201);
    }

    if (req.method === 'PROPPATCH') {
      const calendar = calendars.get(path);
      if (!calendar) return send(res, 404);
      const doc = parseXml(req.body);
      const set = find(doc, '{DAV:}set');
      const remove = find(doc, '{DAV:}remove');
      const name = textIn(find(set ?? doc, '{DAV:}displayname'));
      if (set && name !== undefined) calendar.name = name;
      const color = set
        ? textIn(find(set, '{http://apple.com/ns/ical/}calendar-color'))
        : undefined;
      if (color !== undefined) calendar.color = color;
      if (remove && find(remove, '{http://apple.com/ns/ical/}calendar-color'))
        delete calendar.color;
      return send(res, 207, multistatus([{ href: path, props: '<d:displayname/>' }]));
    }

    return send(res, 405);
  };

  const server = await startServer(pair, handler);
  const mock = Object.assign(server, {
    calendars,
    queries: [] as string[],
    bookInvalidTokenStatus: 412 as 403 | 412,
    attachments: new Map<string, Buffer>(),
    cards,
    addresses: ['mailto:lab@icloud.com', 'urn:uuid:11111111-2222-3333-4444-555555555555'],
    href: (path: string) => `${server.url}${path}`,
    addCalendar(slug: string, c: Partial<MockCalendar> & { name: string }) {
      const path = `${CAL_HOME}${slug}/`;
      calendars.set(path, {
        components: ['VEVENT'],
        writable: true,
        objects: new Map(),
        ...c,
      });
      return `${server.url}${path}`;
    },
    put(collection: string, name: string, data: string) {
      const path = `${new URL(collection, server.url).pathname}${name}`;
      const target = collectionOf(path);
      if (!target) throw new Error(`no collection for ${path}`);
      target.set(path, { etag: newEtag(), data });
      logChange(path);
      return `${server.url}${path}`;
    },
    touch(path: string) {
      const p = new URL(path, server.url).pathname;
      const o = collectionOf(p)?.get(p);
      if (o) {
        o.etag = newEtag();
        logChange(p);
      }
    },
    remove(path: string) {
      const p = new URL(path, server.url).pathname;
      if (collectionOf(p)?.delete(p)) logChange(p);
    },
    expireSyncTokens() {
      syncFloor = ++revision;
    },
    calls(method: string, path?: string) {
      return server.requests.filter(
        (r) =>
          r.method === method &&
          (path === undefined ||
            new URL(r.url, 'https://x').pathname === new URL(path, server.url).pathname),
      );
    },
  }) as MockDav;
  ref.mock = mock;
  return mock;
}

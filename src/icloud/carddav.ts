import { randomUUID } from 'node:crypto';
import { dav, NS, qname, resolveHref, textContent, xmlEscape, type WebDav } from './dav.js';
import { carddavName, discoverHome, propText } from './discovery.js';
import { ICloudError } from './errors.js';
import type { DavHttp } from './http.js';
import { describeContact, isGroup, parseVCard } from './vcard.js';

/*
 * CardDAV on top of WebDav, docs/architecture.md, "DavHttp and WebDAV":
 * discovery through addressbook-home-set, the iCloud address book (usually
 * `card`), all vCards listed with an ETag comparison and fetched in
 * batches. The list is cached per account and checked against getctag, so
 * a repeated listing costs one request. Contacts and groups live in the
 * same address book, groups are vCards with X-ADDRESSBOOKSERVER-KIND:group.
 */

export interface CardObject {
  /** Absolute URL of the vCard, the contact or group id. */
  id: string;
  etag: string;
  /** vCard text. */
  data: string;
}

export interface CardDavClient {
  readonly dav: WebDav;
  readonly http: DavHttp;
  /** Configured CardDAV URL, the start of discovery. */
  readonly serverUrl: URL;
  /** URL of the address book collection, found by discovery and cached. */
  addressBook(): Promise<URL>;
  /** Every vCard of the address book (contacts and groups). Cached, checked against getctag. */
  listCards(options?: { refresh?: boolean }): Promise<CardObject[]>;
  /** One vCard fresh from the server. */
  getCard(id: string): Promise<CardObject>;
  /** Creates `<uuid>.vcf` with If-None-Match: *. */
  createCard(
    data: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ id: string; etag: string }>;
  /** Replaces a vCard with If-Match. A changed card gives ChangedMeanwhileError. */
  updateCard(id: string, data: string, etag: string): Promise<{ etag: string }>;
  /** Deletes a vCard with If-Match. */
  deleteCard(id: string, etag: string): Promise<void>;
  /**
   * The subset of `addresses` (compared as lower case addr-spec) that appear
   * as an email of any contact of the account. Used to mark unknown
   * recipients in confirmation questions. May use a cached contact list.
   * Contacts and addresses in `exclude` do not count, and with `overflow`
   * no address is known.
   */
  knownAddresses(addresses: string[], exclude?: ContactExclusion): Promise<Set<string>>;
  /**
   * Cards added, changed or deleted since `token` (REPORT sync-collection,
   * RFC 6578) and the token for the next call. Without a token only the
   * current token is returned, the changes are empty. A token the server
   * rejects gives an ICloudError with code `invalid`.
   */
  syncChanges(token?: string, options?: { signal?: AbortSignal }): Promise<CardChanges>;
}

export interface CardChanges {
  /** Token for the next call, printable ASCII of at most SYNC_TOKEN_MAX characters. */
  syncToken: string;
  /** Cards added or changed, with their current ETag. */
  changed: Array<{ id: string; etag: string }>;
  /** Ids of cards deleted. Contacts and groups are not told apart, the cards are gone. */
  deleted: string[];
}

/** Contacts that do not make an address known: those the agent itself created or changed. */
export interface ContactExclusion {
  /** Card ids (absolute URLs as URL.href). */
  ids: ReadonlySet<string>;
  /** Lower case addresses. */
  emails: ReadonlySet<string>;
  /** True when too many were recorded to keep, then nothing counts as known. */
  overflow: boolean;
}

export interface CardDavOptions {
  dav: WebDav;
  http: DavHttp;
  serverUrl: URL;
  isAllowed(url: URL): boolean;
  /** How long a cached list is used without asking the server. Default 20 seconds. */
  freshMs?: number;
}

const VCF = 'text/vcard; charset=utf-8';
const MULTIGET_BATCH = 50;
const CTAG = qname(NS.CALSERVER, 'getctag');

/** The most changes one sync answer may hold, more is refused instead of cut (the token would skip them). */
export const MAX_SYNC_CHANGES = 5000;
export const SYNC_TOKEN_MAX = 1024;
/** A sync token is opaque text, only printable ASCII is accepted, in both directions. */
const SYNC_TOKEN = new RegExp(`^[\\x20-\\x7e]{1,${SYNC_TOKEN_MAX}}$`);

/** True for a text that may be used as a sync token. */
export function isSyncToken(token: string): boolean {
  return SYNC_TOKEN.test(token);
}

function protocolError(message: string): ICloudError {
  return new ICloudError(message, { service: 'carddav', code: 'protocol' });
}

export function addressbookMultigetBody(paths: string[]): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<c:addressbook-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav">' +
    '<d:prop><d:getetag/><c:address-data/></d:prop>' +
    paths.map((p) => `<d:href>${xmlEscape(p)}</d:href>`).join('') +
    '</c:addressbook-multiget>'
  );
}

/** Body of a sync-collection REPORT, the token always escaped. */
export function syncCollectionBody(token: string | undefined): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<d:sync-collection xmlns:d="DAV:">' +
    `<d:sync-token>${xmlEscape(token ?? '')}</d:sync-token>` +
    '<d:sync-level>1</d:sync-level>' +
    '<d:prop><d:getetag/></d:prop>' +
    '</d:sync-collection>'
  );
}

/** Lower case emails of all contacts (groups have none) with the ids of the cards that hold them. Cards that do not parse are skipped. */
function emailsOf(cards: Iterable<CardObject>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const c of cards) {
    try {
      const card = parseVCard(c.data);
      if (isGroup(card)) continue;
      for (const e of describeContact(card).emails) {
        const key = e.value.toLowerCase();
        const ids = out.get(key) ?? new Set<string>();
        ids.add(c.id);
        out.set(key, ids);
      }
    } catch {
      // A broken vCard must not hide the others.
    }
  }
  return out;
}

interface Cache {
  at: number;
  ctag: string | undefined;
  cards: Map<string, CardObject>;
  /** Card ids by lower case email. */
  emails: Map<string, Set<string>>;
}

export class CardDavService implements CardDavClient {
  readonly dav: WebDav;
  readonly http: DavHttp;
  readonly serverUrl: URL;
  private readonly isAllowed: (url: URL) => boolean;
  private readonly freshMs: number;
  private book: Promise<URL> | undefined;
  private cache: Cache | undefined;
  /** Set by our own writes: the cached list is stale although the server's ctag was not asked yet. */
  private dirty = false;
  private loading: Promise<CardObject[]> | undefined;

  constructor(options: CardDavOptions) {
    this.dav = options.dav;
    this.http = options.http;
    this.serverUrl = options.serverUrl;
    this.isAllowed = options.isAllowed;
    this.freshMs = options.freshMs ?? 20_000;
  }

  addressBook(): Promise<URL> {
    this.book ??= this.findBook().catch((err: unknown) => {
      this.book = undefined;
      throw err;
    });
    return this.book;
  }

  private async findBook(): Promise<URL> {
    const { home } = await discoverHome(
      { dav: this.dav, service: 'carddav', serverUrl: this.serverUrl, isAllowed: this.isAllowed },
      carddavName('addressbook-home-set'),
    );
    const ms = await this.dav.propfind(home, [dav('resourcetype'), dav('displayname')], '1', {
      within: home,
    });
    const books = ms.resources
      .filter((r) =>
        r.props
          .get(dav('resourcetype'))
          ?.children.some((c) => c.name === carddavName('addressbook')),
      )
      .map((r) => new URL(r.url.pathname.endsWith('/') ? r.url.href : `${r.url.href}/`));
    // iCloud has one address book, named card. Prefer it when a server lists more.
    const book = books.find((u) => u.pathname.endsWith('/card/')) ?? books[0];
    if (!book) throw protocolError('The server reports no address book for this account.');
    return book;
  }

  private async ctagOf(book: URL): Promise<string | undefined> {
    const ms = await this.dav.propfind(book, [CTAG], '0', { within: book });
    for (const r of ms.resources) {
      const t = propText(r, CTAG);
      if (t) return t;
    }
    return undefined;
  }

  private async fetchBatch(book: URL, paths: string[]): Promise<CardObject[]> {
    const out: CardObject[] = [];
    for (let i = 0; i < paths.length; i += MULTIGET_BATCH) {
      const ms = await this.dav.report(
        book,
        addressbookMultigetBody(paths.slice(i, i + MULTIGET_BATCH)),
        '1',
        { within: book },
      );
      for (const r of ms.resources) {
        const data = textContent(r.props.get(carddavName('address-data')));
        const etag = propText(r, dav('getetag'));
        if (data.trim() !== '' && etag) out.push({ id: r.href, etag, data });
      }
    }
    return out;
  }

  /** Lists hrefs with ETags, fetches only new and changed cards, drops vanished ones. */
  private async reload(book: URL): Promise<CardObject[]> {
    const ctag = await this.ctagOf(book);
    const listing = await this.dav.propfind(book, [dav('getetag')], '1', { within: book });
    const current = new Map<string, string>();
    for (const r of listing.resources) {
      const etag = propText(r, dav('getetag'));
      if (etag && !r.url.pathname.endsWith('/')) current.set(r.href, etag);
    }
    const old = this.cache?.cards ?? new Map<string, CardObject>();
    const cards = new Map<string, CardObject>();
    const wanted: string[] = [];
    for (const [href, etag] of current) {
      const known = old.get(href);
      if (known && known.etag === etag) cards.set(href, known);
      else wanted.push(new URL(href).pathname);
    }
    for (const card of await this.fetchBatch(book, wanted)) cards.set(card.id, card);
    this.cache = { at: Date.now(), ctag, cards, emails: emailsOf(cards.values()) };
    this.dirty = false;
    return [...cards.values()];
  }

  async listCards(options: { refresh?: boolean } = {}): Promise<CardObject[]> {
    const cache = this.cache;
    const fresh = cache && !this.dirty && !options.refresh;
    if (cache && fresh && Date.now() - cache.at < this.freshMs) return [...cache.cards.values()];
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const book = await this.addressBook();
      // An unchanged ctag means an unchanged address book.
      if (cache && fresh && cache.ctag && (await this.ctagOf(book)) === cache.ctag) {
        cache.at = Date.now();
        return [...cache.cards.values()];
      }
      return this.reload(book);
    })().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  /** The URL of a card id: a direct child of the address book, nothing else. */
  private async cardUrl(id: string): Promise<URL> {
    const book = await this.addressBook();
    const url = resolveHref(id, book, { isAllowed: this.isAllowed, within: book });
    if (url.pathname.endsWith('/') || new URL('.', url).href !== book.href) {
      throw new ICloudError('Contact not found.', { service: 'carddav', code: 'not-found' });
    }
    return url;
  }

  async getCard(id: string): Promise<CardObject> {
    const url = await this.cardUrl(id);
    const res = await this.dav.get(url);
    if (!res.etag) throw protocolError('The server did not return an ETag for the contact.');
    return { id: url.href, etag: res.etag, data: res.body };
  }

  private async etagOf(url: URL): Promise<string> {
    const res = await this.dav.get(url);
    if (!res.etag) throw protocolError('The server did not return an ETag for the contact.');
    return res.etag;
  }

  async createCard(
    data: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ id: string; etag: string }> {
    const book = await this.addressBook();
    const url = new URL(`${randomUUID()}.vcf`, book);
    // Before the request: a PUT that was cancelled may have been stored all the same.
    this.dirty = true;
    const { etag } = await this.dav.put(url, data, VCF, { ifNoneMatch: '*' }, options);
    return { id: url.href, etag: etag ?? (await this.etagOf(url)) };
  }

  async updateCard(id: string, data: string, etag: string): Promise<{ etag: string }> {
    const url = await this.cardUrl(id);
    const res = await this.dav.put(url, data, VCF, { ifMatch: etag });
    this.dirty = true;
    return { etag: res.etag ?? (await this.etagOf(url)) };
  }

  async deleteCard(id: string, etag: string): Promise<void> {
    const url = await this.cardUrl(id);
    await this.dav.delete(url, { ifMatch: etag });
    this.dirty = true;
  }

  async knownAddresses(addresses: string[], exclude?: ContactExclusion): Promise<Set<string>> {
    if (exclude?.overflow) return new Set();
    await this.listCards();
    const emails = this.cache?.emails ?? new Map<string, Set<string>>();
    const counts = (id: string) => !exclude?.ids.has(id);
    return new Set(
      addresses
        .map((a) => a.toLowerCase())
        .filter((a) => !exclude?.emails.has(a) && [...(emails.get(a) ?? [])].some(counts)),
    );
  }

  async syncChanges(token?: string, options: { signal?: AbortSignal } = {}): Promise<CardChanges> {
    if (token !== undefined && !isSyncToken(token)) {
      throw new ICloudError(
        `The sync token must be printable ASCII text of 1 to ${SYNC_TOKEN_MAX} characters.`,
        { service: 'carddav', code: 'invalid' },
      );
    }
    const book = await this.addressBook();
    let ms;
    try {
      ms = await this.dav.report(book, syncCollectionBody(token), '0', {
        within: book,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      // RFC 6578 answers a token it does not know with 403 and DAV:valid-sync-token, iCloud answers
      // 412 for the address book. WebDav drops the body, so a 403 or 412 to a request that carried
      // a token is read as an invalid token.
      if (
        token !== undefined &&
        err instanceof ICloudError &&
        (err.code === 'forbidden' || err.code === 'changed')
      ) {
        const status = err.code === 'changed' ? 412 : 403;
        throw new ICloudError(
          `The server rejected the sync token (HTTP ${status}), it is invalid or too old. ` +
            'Ask for changes without a token to get a new one and read the contacts again.',
          { service: 'carddav', code: 'invalid', status },
        );
      }
      throw err;
    }
    const syncToken = ms.syncToken;
    if (syncToken === undefined || !isSyncToken(syncToken)) {
      throw protocolError('The server did not return a usable sync token for the address book.');
    }
    // The first call asks for a token only, the full listing it returns is not wanted.
    if (token === undefined) return { syncToken, changed: [], deleted: [] };
    if (ms.resources.length > MAX_SYNC_CHANGES) {
      throw new ICloudError(
        `More than ${MAX_SYNC_CHANGES} cards changed since this token. Read the address book again ` +
          'and ask for changes without a token to start over.',
        { service: 'carddav', code: 'too-large' },
      );
    }
    const changed: CardChanges['changed'] = [];
    const deleted: string[] = [];
    for (const r of ms.resources) {
      if (r.url.pathname.endsWith('/')) continue;
      if (r.status === 404) {
        deleted.push(r.href);
        continue;
      }
      const etag = propText(r, dav('getetag'));
      if (etag) changed.push({ id: r.href, etag });
    }
    return { syncToken, changed, deleted };
  }
}

import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { hasUnsafeControls } from './content-lines.js';
import {
  ChangedMeanwhileError,
  ICloudError,
  type ICloudService,
  markNotSent,
  originOf,
} from './errors.js';
import type { DavHttp, DavResponse } from './http.js';

/*
 * Generic WebDAV primitives for CalDAV and CardDAV (RFC 4918, 4791, 6352,
 * 6578), see docs/architecture.md, "DavHttp and WebDAV". caldav.ts and
 * carddav.ts build on this module, it knows nothing about calendars or
 * contacts.
 *
 * XML from the server is untrusted:
 * - a DOCTYPE is refused, entities other than the five predefined ones and
 *   numeric character references are refused, nothing is ever expanded
 *   from a DTD
 * - namespaces are resolved through the xmlns declarations in scope, never
 *   by guessing from prefixes, so element names are `{namespace}local`
 * - every href is resolved against the request URL and must be https, on
 *   the account's allowlist and (when given) below a base collection, and
 *   must not contain `..`, a query, a fragment or control characters
 */

export const NS = {
  DAV: 'DAV:',
  CALDAV: 'urn:ietf:params:xml:ns:caldav',
  CARDDAV: 'urn:ietf:params:xml:ns:carddav',
  CALSERVER: 'http://calendarserver.org/ns/',
  APPLE_ICAL: 'http://apple.com/ns/ical/',
} as const;

/** `{namespace}local`, the name format of every element in this module. */
export function qname(namespace: string, local: string): string {
  return `{${namespace}}${local}`;
}

/** Shorthand for names in the DAV: namespace. */
export const dav = (local: string) => qname(NS.DAV, local);

/** An element with resolved namespace. */
export interface XmlElement {
  /** `{namespace}local`, or `local` for elements without namespace. */
  name: string;
  /** Attributes without xmlns declarations, keyed like element names. */
  attrs: Record<string, string>;
  children: XmlElement[];
  /** Text directly inside this element, entities decoded, CDATA kept literally. */
  text: string;
}

export type Depth = '0' | '1' | 'infinity';

/* --------------------------------------------------------------- parsing */

const PREDEFINED: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

function xmlError(message: string): ICloudError {
  return new ICloudError(`The server sent invalid XML: ${message}`, {
    service: 'dav',
    code: 'protocol',
  });
}

function isXmlChar(cp: number): boolean {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

/** Decodes the predefined entities and character references, refuses anything else. */
export function decodeXmlText(text: string): string {
  return text.replace(/&([^;&\s]{0,32});/g, (_m, name: string) => {
    if (name in PREDEFINED) return PREDEFINED[name]!;
    const num = /^#(x[0-9a-fA-F]{1,6}|[0-9]{1,7})$/.exec(name);
    if (num) {
      const cp = num[1]!.startsWith('x')
        ? Number.parseInt(num[1]!.slice(1), 16)
        : Number.parseInt(num[1]!, 10);
      if (!isXmlChar(cp)) throw xmlError('a character reference names an invalid character');
      return String.fromCodePoint(cp);
    }
    throw xmlError('the document uses an entity, entities are not processed');
  });
}

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  allowBooleanAttributes: false,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: false,
  htmlEntities: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  cdataPropName: '#cdata',
});

type RawNode = Record<string, unknown>;

function resolveName(raw: string, scope: Map<string, string>, isAttribute: boolean): string {
  const colon = raw.indexOf(':');
  if (colon === -1) {
    if (isAttribute) return raw;
    const ns = scope.get('');
    return ns ? qname(ns, raw) : raw;
  }
  const prefix = raw.slice(0, colon);
  const local = raw.slice(colon + 1);
  if (prefix === 'xml') return qname('http://www.w3.org/XML/1998/namespace', local);
  const ns = scope.get(prefix);
  if (ns === undefined) throw xmlError('a namespace prefix is not declared');
  return qname(ns, local);
}

function convert(nodes: RawNode[], scope: Map<string, string>, depth: number): XmlElement[] {
  if (depth > 64) throw xmlError('the document is nested too deeply');
  const out: XmlElement[] = [];
  for (const node of nodes) {
    const tag = Object.keys(node).find((k) => k !== ':@');
    if (tag === undefined || tag === '#text' || tag === '#cdata') continue;
    const rawAttrs = (node[':@'] ?? {}) as Record<string, string>;
    const local = new Map(scope);
    for (const [key, value] of Object.entries(rawAttrs)) {
      if (key === 'xmlns') local.set('', decodeXmlText(value));
      else if (key.startsWith('xmlns:')) local.set(key.slice(6), decodeXmlText(value));
    }
    const attrs: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawAttrs)) {
      if (key === 'xmlns' || key.startsWith('xmlns:')) continue;
      attrs[resolveName(key, local, true)] = decodeXmlText(String(value));
    }
    const rawChildren = (node[tag] ?? []) as RawNode[];
    let text = '';
    for (const child of rawChildren) {
      if ('#text' in child) text += decodeXmlText(String(child['#text']));
      else if ('#cdata' in child) {
        const cdata = child['#cdata'] as RawNode[];
        for (const part of cdata) if ('#text' in part) text += String(part['#text']);
      }
    }
    out.push({
      name: resolveName(tag, local, false),
      attrs,
      children: convert(rawChildren, local, depth + 1),
      text,
    });
  }
  return out;
}

/**
 * Parses an XML document into elements with resolved namespaces. Refuses
 * a DOCTYPE, undeclared prefixes, entities and malformed XML.
 */
export function parseXml(xml: string): XmlElement {
  if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) {
    throw xmlError('a DOCTYPE is not accepted');
  }
  const valid = XMLValidator.validate(xml, { allowBooleanAttributes: false });
  if (valid !== true) throw xmlError('the document is not well formed');
  let parsed: RawNode[];
  try {
    parsed = parser.parse(xml) as RawNode[];
  } catch {
    throw xmlError('the document could not be parsed');
  }
  const roots = convert(parsed, new Map([['', '']]), 0);
  if (roots.length !== 1) throw xmlError('the document must have exactly one root element');
  return roots[0]!;
}

export function findChild(el: XmlElement | undefined, name: string): XmlElement | undefined {
  return el?.children.find((c) => c.name === name);
}

export function findChildren(el: XmlElement | undefined, name: string): XmlElement[] {
  return el ? el.children.filter((c) => c.name === name) : [];
}

/** Text of the element and all descendants. */
export function textContent(el: XmlElement | undefined): string {
  if (!el) return '';
  return el.text + el.children.map(textContent).join('');
}

/* ------------------------------------------------------------------ hrefs */

export interface HrefRules {
  /** Allowlist of the account, see ResolvedEndpoints.isAllowed. */
  isAllowed(url: URL): boolean;
  /** When set, the href must be this collection or below it, on the same origin. */
  within?: URL;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function hrefError(reason: string): ICloudError {
  return new ICloudError(`Invalid resource id or href: ${reason}.`, {
    service: 'dav',
    code: 'invalid',
  });
}

/**
 * Resolves an href from a response, or an id passed by the agent, against
 * `base` and checks it: https, on the allowlist, below `rules.within` when
 * given, no `.` or `..` segment (also percent encoded), no encoded slash,
 * no backslash, no query, no fragment, no control character. Throws
 * ICloudError with code `invalid` otherwise.
 */
export function resolveHref(href: string, base: URL, rules: HrefRules): URL {
  if (typeof href !== 'string' || href.length === 0 || href.length > 2048) {
    throw hrefError('empty or longer than 2048 characters');
  }
  if (CONTROL.test(href)) throw hrefError('contains control characters');
  if (href.includes('?') || href.includes('#')) throw hrefError('contains a query or fragment');
  if (href.includes('\\')) throw hrefError('contains a backslash');
  const pathPart = href.replace(/^https?:\/\/[^/]*/i, '');
  for (const segment of pathPart.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw hrefError('contains invalid percent encoding');
    }
    if (decoded === '.' || decoded === '..') throw hrefError('contains a "." or ".." segment');
    if (decoded.includes('/') || decoded.includes('\\'))
      throw hrefError('contains an encoded slash');
    if (CONTROL.test(decoded)) throw hrefError('contains encoded control characters');
  }
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    throw hrefError('not a valid URL');
  }
  if (url.protocol !== 'https:') throw hrefError('not an https URL');
  if (url.username || url.password) throw hrefError('contains credentials');
  if (!rules.isAllowed(url)) {
    throw hrefError(`its host ${originOf(url)} is not on the allowlist of this account`);
  }
  if (rules.within) {
    const within = rules.within;
    const root = within.pathname.endsWith('/') ? within.pathname : `${within.pathname}/`;
    const sameOrigin = url.origin.toLowerCase() === within.origin.toLowerCase();
    // The collection itself counts with and without its trailing slash.
    const below = `${url.pathname}/` === root || url.pathname.startsWith(root);
    if (!sameOrigin || !below) throw hrefError('it is outside the expected collection');
  }
  return url;
}

/* ------------------------------------------------------------ multistatus */

export interface DavResource {
  /** Resolved, validated URL of the resource. */
  url: URL;
  /** `url.href`, the id tools return and accept. */
  href: string;
  /** Status of a response without propstat (for example 404 in a sync report). */
  status?: number;
  /** Properties reported with a 2xx status, by `{namespace}local` name. */
  props: Map<string, XmlElement>;
  /** Properties reported with another status, name to status. */
  failed: Map<string, number>;
}

export interface DavMultistatus {
  resources: DavResource[];
  /** Responses dropped because their href failed the checks of resolveHref. */
  rejected: number;
  /** DAV:sync-token of a sync-collection report. */
  syncToken?: string;
}

function statusCode(el: XmlElement | undefined): number | undefined {
  const m = /^\s*HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(textContent(el));
  return m ? Number(m[1]) : undefined;
}

/**
 * Parses a 207 Multi-Status body. Responses whose href fails the checks are
 * dropped and counted in `rejected`, so one hostile entry cannot redirect a
 * later request.
 */
export function parseMultistatus(xml: string, requestUrl: URL, rules: HrefRules): DavMultistatus {
  const root = parseXml(xml);
  if (root.name !== dav('multistatus')) throw xmlError('expected a DAV:multistatus document');
  const resources: DavResource[] = [];
  let rejected = 0;
  for (const response of findChildren(root, dav('response'))) {
    const hrefEl = findChild(response, dav('href'));
    let url: URL;
    try {
      url = resolveHref(textContent(hrefEl).trim(), requestUrl, rules);
    } catch {
      rejected++;
      continue;
    }
    const props = new Map<string, XmlElement>();
    const failed = new Map<string, number>();
    for (const propstat of findChildren(response, dav('propstat'))) {
      const status = statusCode(findChild(propstat, dav('status'))) ?? 0;
      for (const prop of findChild(propstat, dav('prop'))?.children ?? []) {
        if (status >= 200 && status < 300) props.set(prop.name, prop);
        else failed.set(prop.name, status);
      }
    }
    const status = statusCode(findChild(response, dav('status')));
    resources.push({
      url,
      href: url.href,
      ...(status !== undefined ? { status } : {}),
      props,
      failed,
    });
  }
  const token = findChild(root, dav('sync-token'));
  return {
    resources,
    rejected,
    ...(token ? { syncToken: textContent(token).trim() } : {}),
  };
}

/* --------------------------------------------------------------- building */

/** Escapes text for XML element content and attribute values. */
export function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** A property value: text (escaped), or XML built by this code base. */
export type DavPropValue = string | { xml: string };

class Names {
  private readonly prefixes = new Map<string, string>([[NS.DAV, 'd']]);

  tag(name: string): string {
    const m = /^\{([^}]*)\}([A-Za-z_][A-Za-z0-9._-]*)$/.exec(name);
    if (!m) throw new Error(`invalid property name ${JSON.stringify(name)}`);
    const ns = m[1]!;
    let prefix = this.prefixes.get(ns);
    if (prefix === undefined) {
      prefix = `n${this.prefixes.size - 1}`;
      this.prefixes.set(ns, prefix);
    }
    return `${prefix}:${m[2]}`;
  }

  declarations(): string {
    return [...this.prefixes].map(([ns, prefix]) => ` xmlns:${prefix}="${xmlEscape(ns)}"`).join('');
  }
}

function document(rootName: string, build: (names: Names) => string): string {
  const names = new Names();
  const root = names.tag(rootName);
  const inner = build(names);
  return `<?xml version="1.0" encoding="utf-8"?>\n<${root}${names.declarations()}>${inner}</${root}>`;
}

function propElements(names: Names, set: Record<string, DavPropValue>): string {
  return Object.entries(set)
    .map(([name, value]) => {
      const tag = names.tag(name);
      const content = typeof value === 'string' ? xmlEscape(value) : value.xml;
      return `<${tag}>${content}</${tag}>`;
    })
    .join('');
}

/** Body of a PROPFIND for the given property names. */
export function propfindBody(props: readonly string[]): string {
  return document(dav('propfind'), (names) => {
    const tags = props.map((p) => `<${names.tag(p)}/>`).join('');
    return `<${names.tag(dav('prop'))}>${tags}</${names.tag(dav('prop'))}>`;
  });
}

/** Body of a PROPPATCH that sets and removes properties. */
export function proppatchBody(
  set: Record<string, DavPropValue> = {},
  remove: readonly string[] = [],
): string {
  return document(dav('propertyupdate'), (names) => {
    const prop = names.tag(dav('prop'));
    let out = '';
    if (Object.keys(set).length > 0) {
      out += `<${names.tag(dav('set'))}><${prop}>${propElements(names, set)}</${prop}></${names.tag(dav('set'))}>`;
    }
    if (remove.length > 0) {
      const tags = remove.map((r) => `<${names.tag(r)}/>`).join('');
      out += `<${names.tag(dav('remove'))}><${prop}>${tags}</${prop}></${names.tag(dav('remove'))}>`;
    }
    return out;
  });
}

/** Body of an extended MKCOL (RFC 5689) or MKCALENDAR (RFC 4791) with initial properties. */
export function mkcolBody(rootName: string, set: Record<string, DavPropValue>): string {
  return document(rootName, (names) => {
    const prop = names.tag(dav('prop'));
    return `<${names.tag(dav('set'))}><${prop}>${propElements(names, set)}</${prop}></${names.tag(dav('set'))}>`;
  });
}

/* --------------------------------------------------------------- requests */

const ETAG = /^(W\/)?"[\x21\x23-\x7e\u{80}-\u{ffff}]{0,256}"$/u;

/** Checks an ETag before it goes into a header. */
export function checkEtag(etag: string): string {
  if (!ETAG.test(etag)) {
    throw new ICloudError('Invalid etag, pass the etag exactly as it was returned.', {
      service: 'dav',
      code: 'invalid',
    });
  }
  return etag;
}

export type PutCondition = { ifNoneMatch: '*' } | { ifMatch: string };

export interface WebDavOptions {
  service?: ICloudService;
  /** Allowlist of the account, applied to every href in responses. */
  isAllowed(url: URL): boolean;
}

export interface RequestOptions {
  /** Hrefs in the response must be below this collection. */
  within?: URL;
  signal?: AbortSignal;
}

const XML_TYPE = 'application/xml; charset=utf-8';

/** WebDAV requests on top of DavHttp, with status mapping. */
export class WebDav {
  private readonly service: ICloudService;

  constructor(
    private readonly http: DavHttp,
    private readonly options: WebDavOptions,
  ) {
    this.service = options.service ?? 'dav';
  }

  private rules(within: URL | undefined): HrefRules {
    return { isAllowed: this.options.isAllowed, ...(within ? { within } : {}) };
  }

  /**
   * Maps a non-success status to ICloudError: 401 login, 403 forbidden, 404
   * not found, 409 conflict, 412 ChangedMeanwhileError, 429 rate limit, 5xx
   * server error.
   * The response body is never quoted, it may hold user data.
   */
  check(res: DavResponse, method: string, expected: readonly number[]): DavResponse {
    if (expected.includes(res.status)) return res;
    const where = `${method} ${originOf(res.url)}`;
    const init = (code: ConstructorParameters<typeof ICloudError>[1]['code']) => ({
      service: this.service,
      code,
      status: res.status,
    });
    switch (res.status) {
      case 401:
        return this.raise(
          `${where}: login failed (HTTP 401). Check the Apple ID and the app-specific password (not the Apple ID password).`,
          init('auth'),
        );
      case 403:
        return this.raise(`${where}: forbidden (HTTP 403).`, init('forbidden'));
      case 404:
      case 410:
        return this.raise(`${where}: not found (HTTP ${res.status}).`, init('not-found'));
      case 409:
        return this.raise(`${where}: conflict (HTTP 409).`, init('conflict'));
      case 412:
        throw new ChangedMeanwhileError(this.service);
      case 429:
        return this.raise(
          `${where}: too many requests (HTTP 429). Try again later.`,
          init('rate-limited'),
        );
      default:
        return this.raise(
          `${where}: unexpected HTTP ${res.status}.`,
          init(res.status >= 500 ? 'server' : 'protocol'),
        );
    }
  }

  private raise(message: string, init: ConstructorParameters<typeof ICloudError>[1]): never {
    throw new ICloudError(message, init);
  }

  private multistatus(res: DavResponse, method: string, opts: RequestOptions): DavMultistatus {
    this.check(res, method, [207]);
    return parseMultistatus(res.text(), res.url, this.rules(opts.within));
  }

  /** PROPFIND with the named properties (`{namespace}local`). Expects 207. */
  async propfind(
    url: URL,
    props: readonly string[],
    depth: Depth,
    opts: RequestOptions = {},
  ): Promise<DavMultistatus> {
    const res = await this.http.request({
      method: 'PROPFIND',
      url,
      headers: { Depth: depth, 'Content-Type': XML_TYPE },
      body: propfindBody(props),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return this.multistatus(res, 'PROPFIND', opts);
  }

  /** REPORT with a body built by the caller. Expects 207. */
  async report(
    url: URL,
    body: string,
    depth: Depth,
    opts: RequestOptions = {},
  ): Promise<DavMultistatus> {
    const res = await this.http.request({
      method: 'REPORT',
      url,
      headers: { Depth: depth, 'Content-Type': XML_TYPE },
      body,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    return this.multistatus(res, 'REPORT', opts);
  }

  /** GET of one resource with its ETag. */
  async get(
    url: URL,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ body: string; etag?: string; contentType?: string }> {
    const res = this.check(
      await this.http.request({
        method: 'GET',
        url,
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
      'GET',
      [200],
    );
    const etag = res.headers.etag;
    const type = res.headers['content-type'];
    return {
      body: res.text(),
      ...(typeof etag === 'string' ? { etag } : {}),
      ...(typeof type === 'string' ? { contentType: type } : {}),
    };
  }

  /**
   * PUT with a precondition: `ifNoneMatch: '*'` creates and never
   * overwrites, `ifMatch` updates only the version that was read. A 412
   * becomes ChangedMeanwhileError. Every calendar object and vCard is stored
   * through here, so text with a single CR or another control character is
   * refused at this point, whatever tool built it (content-lines.ts).
   */
  async put(
    url: URL,
    body: string,
    contentType: string,
    condition: PutCondition,
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ etag?: string }> {
    const headers: Record<string, string> = { 'Content-Type': contentType };
    if ('ifMatch' in condition) headers['If-Match'] = checkEtag(condition.ifMatch);
    else if (condition.ifNoneMatch === '*') headers['If-None-Match'] = '*';
    else throw new Error('put needs ifMatch or ifNoneMatch: "*"');
    if (hasUnsafeControls(body)) {
      throw markNotSent(
        new ICloudError(
          'The object holds control characters or a single line break character, which could hide content ' +
            'from the checks. It was not stored.',
          { service: this.service, code: 'invalid' },
        ),
      );
    }
    const res = this.check(
      await this.http.request({
        method: 'PUT',
        url,
        headers,
        body,
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
      'PUT',
      [200, 201, 204],
    );
    const etag = res.headers.etag;
    return typeof etag === 'string' ? { etag } : {};
  }

  /**
   * POST to a resource or collection: the sharing actions of
   * calendarserver.org and the attachment actions of RFC 8607. `ifMatch`
   * binds it to the version that was read, a 412 becomes
   * ChangedMeanwhileError.
   */
  async post(
    url: URL,
    body: string | Buffer | undefined,
    options: {
      expected: readonly number[];
      contentType?: string;
      contentDisposition?: string;
      ifMatch?: string;
      signal?: AbortSignal;
    },
  ): Promise<DavResponse> {
    const headers: Record<string, string> = {};
    if (options.contentType !== undefined) headers['Content-Type'] = options.contentType;
    if (options.contentDisposition !== undefined) {
      headers['Content-Disposition'] = options.contentDisposition;
    }
    if (options.ifMatch !== undefined) headers['If-Match'] = checkEtag(options.ifMatch);
    return this.check(
      await this.http.request({
        method: 'POST',
        url,
        headers,
        ...(body !== undefined ? { body } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      }),
      'POST',
      options.expected,
    );
  }

  /** DELETE, with If-Match when an ETag is given. A 412 becomes ChangedMeanwhileError. */
  async delete(url: URL, opts: { ifMatch?: string; signal?: AbortSignal } = {}): Promise<void> {
    const headers: Record<string, string> = {};
    if (opts.ifMatch !== undefined) headers['If-Match'] = checkEtag(opts.ifMatch);
    this.check(
      await this.http.request({
        method: 'DELETE',
        url,
        headers,
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
      'DELETE',
      [200, 202, 204],
    );
  }

  /**
   * MOVE of one resource to a URL that does not exist yet (Overwrite: F).
   * iCloud does not look at If-Match here, the caller compares the ETag
   * before. A 412 means that something is in the way at the target.
   */
  async move(url: URL, destination: URL, opts: { signal?: AbortSignal } = {}): Promise<void> {
    // The server resolves the target, a foreign one would be sent somewhere else.
    if (destination.origin !== url.origin) throw hrefError('the target is on another host');
    const res = await this.http.request({
      method: 'MOVE',
      url,
      headers: { Destination: destination.href, Overwrite: 'F' },
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (res.status === 412) {
      this.raise(`MOVE ${originOf(res.url)}: the target already has this object (HTTP 412).`, {
        service: this.service,
        code: 'conflict',
        status: 412,
      });
    }
    this.check(res, 'MOVE', [201, 204]);
  }

  /** Extended MKCOL (RFC 5689) with initial properties. */
  async mkcol(
    url: URL,
    set: Record<string, DavPropValue> = {},
    opts: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const body = Object.keys(set).length > 0 ? mkcolBody(dav('mkcol'), set) : undefined;
    this.check(
      await this.http.request({
        method: 'MKCOL',
        url,
        ...(body ? { body, headers: { 'Content-Type': XML_TYPE } } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
      'MKCOL',
      [201],
    );
  }

  /** MKCALENDAR (RFC 4791) with initial properties. */
  async mkcalendar(
    url: URL,
    set: Record<string, DavPropValue> = {},
    opts: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const body =
      Object.keys(set).length > 0 ? mkcolBody(qname(NS.CALDAV, 'mkcalendar'), set) : undefined;
    this.check(
      await this.http.request({
        method: 'MKCALENDAR',
        url,
        ...(body ? { body, headers: { 'Content-Type': XML_TYPE } } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
      'MKCALENDAR',
      [201],
    );
  }

  /**
   * PROPPATCH. Returns the names of properties the server refused, an empty
   * array when every change was applied.
   */
  async proppatch(
    url: URL,
    change: { set?: Record<string, DavPropValue>; remove?: readonly string[] },
    opts: { signal?: AbortSignal } = {},
  ): Promise<string[]> {
    const res = await this.http.request({
      method: 'PROPPATCH',
      url,
      headers: { 'Content-Type': XML_TYPE },
      body: proppatchBody(change.set, change.remove),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const ms = this.multistatus(res, 'PROPPATCH', {});
    return ms.resources.flatMap((r) => [...r.failed.keys()]);
  }
}

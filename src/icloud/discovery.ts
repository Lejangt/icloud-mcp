import {
  dav,
  findChild,
  findChildren,
  NS,
  qname,
  resolveHref,
  textContent,
  type DavResource,
  type WebDav,
  type XmlElement,
} from './dav.js';
import { ICloudError, type ICloudService } from './errors.js';

/*
 * Discovery shared by CalDAV and CardDAV (RFC 6764 style, as iCloud does
 * it): the configured URL answers with the current user principal, the
 * principal names the home set, which on iCloud lives on a partition host
 * such as p42-caldav.icloud.com. Every href is checked against the
 * allowlist of the account before it is followed.
 */

export interface DiscoveryOptions {
  dav: WebDav;
  service: ICloudService;
  serverUrl: URL;
  isAllowed(url: URL): boolean;
}

function fail(service: ICloudService, message: string): ICloudError {
  return new ICloudError(message, { service, code: 'protocol' });
}

/** The first `DAV:href` inside a property, resolved and checked, or undefined. */
export function hrefIn(
  prop: XmlElement | undefined,
  base: URL,
  isAllowed: (url: URL) => boolean,
): URL | undefined {
  const href = findChild(prop, dav('href'));
  const text = textContent(href).trim();
  return text === '' ? undefined : resolveHref(text, base, { isAllowed });
}

/** The property `name` of the first resource that reports it. */
export function firstProp(resources: DavResource[], name: string): XmlElement | undefined {
  for (const r of resources) {
    const p = r.props.get(name);
    if (p) return p;
  }
  return undefined;
}

export interface Discovered {
  principal: URL;
  home: URL;
  /** The multistatus resources of the principal request, for extra properties. */
  principalResources: DavResource[];
}

/**
 * Finds the principal and the home set named by `homeSetProp`
 * (`calendar-home-set` or `addressbook-home-set`).
 */
export async function discoverHome(
  options: DiscoveryOptions,
  homeSetProp: string,
  extraProps: readonly string[] = [],
): Promise<Discovered> {
  const { dav: web, serverUrl, isAllowed, service } = options;
  const start = await web.propfind(serverUrl, [dav('current-user-principal')], '0');
  const principal = hrefIn(
    firstProp(start.resources, dav('current-user-principal')),
    serverUrl,
    isAllowed,
  );
  if (!principal) throw fail(service, 'The server did not report a current-user-principal.');
  const info = await web.propfind(principal, [homeSetProp, ...extraProps], '0');
  const home = hrefIn(firstProp(info.resources, homeSetProp), principal, isAllowed);
  if (!home) throw fail(service, 'The server did not report a home set for this account.');
  return {
    principal,
    home: new URL(home.pathname.endsWith('/') ? home.href : `${home.href}/`),
    principalResources: info.resources,
  };
}

export const caldavName = (local: string) => qname(NS.CALDAV, local);
export const carddavName = (local: string) => qname(NS.CARDDAV, local);

/** `mailto:` hrefs of a property such as calendar-user-address-set, as lower case addresses. */
export function mailtoAddresses(prop: XmlElement | undefined): string[] {
  return findChildren(prop, dav('href'))
    .map((h) => /^mailto:(.+)$/i.exec(textContent(h).trim())?.[1]?.trim().toLowerCase())
    .filter((a): a is string => a !== undefined && a.includes('@'));
}

/** Text of a property of a resource, trimmed, or undefined when empty. */
export function propText(resource: DavResource, name: string): string | undefined {
  const t = textContent(resource.props.get(name)).trim();
  return t === '' ? undefined : t;
}

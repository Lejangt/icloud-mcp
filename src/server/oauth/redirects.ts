/*
 * Allowlist of redirect URIs for OAuth clients, http.oauth.redirectUris.
 * Dynamic client registration accepts only redirect URIs that match an
 * entry, so no other service can register a client that receives
 * authorization codes of this server.
 *
 * Entries are URLs. For loopback hosts (localhost, 127.0.0.1, [::1]) the
 * port does not count, because Claude Code and other native clients pick a
 * free port (RFC 8252, section 7.3), and the path "/*" allows any path.
 * Loopback entries are not in the default list, they must be configured.
 *
 * This module has no imports from the rest of the server, the settings
 * schema uses it to validate the entries.
 */

export const DEFAULT_REDIRECT_URIS: readonly string[] = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
];

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_URI = 512;

export interface RedirectPattern {
  protocol: string;
  hostname: string;
  /** Undefined means any port (loopback only). */
  port: string | undefined;
  /** Undefined means any path (loopback only). */
  pathname: string | undefined;
}

export function isLoopbackName(hostname: string): boolean {
  return LOOPBACK.has(hostname);
}

/** The URL when `raw` can be a redirect URI at all: https, or http on loopback, no query or fragment. */
export function parseRedirectUri(raw: unknown): URL | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URI) return undefined;
  // Printable ASCII only, no spaces and no backslash.
  if (!/^[\x21-\x7e]+$/.test(raw) || raw.includes('\\')) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.username !== '' || url.password !== '') return undefined;
  if (url.hash !== '' || raw.includes('#')) return undefined;
  if (url.search !== '' || raw.includes('?')) return undefined;
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && isLoopbackName(url.hostname)) return url;
  return undefined;
}

/** The pattern of one allowlist entry, or the reason it is not valid. */
export function parseRedirectPattern(entry: string): RedirectPattern | string {
  const anyPath = entry.endsWith('/*');
  const url = parseRedirectUri(anyPath ? entry.slice(0, -1) : entry);
  if (url === undefined) {
    return 'must be an https:// URL, or http:// on localhost, 127.0.0.1 or [::1], without query or fragment';
  }
  const loopback = isLoopbackName(url.hostname);
  if (anyPath && !loopback) return 'a path ending in /* is only allowed for loopback hosts';
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    port: loopback ? undefined : url.port,
    pathname: anyPath ? undefined : url.pathname,
  };
}

/** Patterns of valid entries, invalid ones are left out (the schema refuses them before). */
export function redirectPatterns(entries: readonly string[]): RedirectPattern[] {
  return entries
    .map((entry) => parseRedirectPattern(entry))
    .filter((p): p is RedirectPattern => typeof p !== 'string');
}

export function redirectAllowed(patterns: readonly RedirectPattern[], uri: string): boolean {
  const url = parseRedirectUri(uri);
  if (url === undefined) return false;
  return patterns.some(
    (p) =>
      p.protocol === url.protocol &&
      p.hostname === url.hostname &&
      (p.port === undefined || p.port === url.port) &&
      (p.pathname === undefined || p.pathname === url.pathname),
  );
}

/**
 * Compares the redirect URI of an authorization request with a registered
 * one: exactly equal, for loopback hosts without regard to the port.
 */
export function matchesRegistered(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  const r = parseRedirectUri(registered);
  const a = parseRedirectUri(requested);
  if (r === undefined || a === undefined) return false;
  if (!isLoopbackName(r.hostname)) return false;
  return r.protocol === a.protocol && r.hostname === a.hostname && r.pathname === a.pathname;
}

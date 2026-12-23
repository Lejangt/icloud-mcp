import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuditEvent } from '../../audit/audit.js';
import { type ApprovalStore, APPROVE_PATH_PATTERN } from '../approvals.js';
import { addressKey } from '../ip.js';
import {
  type ApproveMessage,
  approveMessagePage,
  approvePage,
  approveSignInPage,
} from './approve-page.js';
import { type ApproveLanguage, approveLanguage } from './approve-texts.js';
import { createFailureLimiter, createGate, createRequestLimiter } from './limits.js';
import {
  clientCodePage,
  clientCreatedPage,
  consentPage,
  CONSENT_FIELDS,
  errorPage,
  setupDonePage,
  setupStartPage,
  setupTotpPage,
} from './pages.js';
import { PASSWORD_MAX_CHARS, PASSWORD_MIN_CHARS, passwordLength } from './password.js';
import { qrSvg } from './qr.js';
import { isLoopbackName, parseRedirectUri } from './redirects.js';
import {
  DEVICE_TTL_MS,
  OAuthError,
  type AuthorizationRequest,
  type BasicCredentials,
  type NewClient,
  type OAuthService,
} from './service.js';
import { otpauthUri } from './totp.js';

/*
 * HTTP side of the OAuth server: metadata (RFC 8414, RFC 9728),
 * registration (RFC 7591, only with registration "open"), authorization
 * with sign-in and consent page, token (code and refresh) and revocation
 * (RFC 7009), the setup page and, with registration "closed", the page that
 * creates one more client with a client code. src/server/http.ts runs its
 * Host and Origin checks first and hands every path of handles() to handle().
 *
 * Registration, token and revocation are called by the client's backend
 * (claude.ai) without cookie. The pages are protected against CSRF by a
 * cookie with a random value and a form token bound to it, an HMAC with a
 * key that lives in memory only (a restart invalidates open forms), plus the
 * Origin and Sec-Fetch-Site headers of the POST. Every page is sent with a
 * CSP without external sources, frame-ancestors 'none' and no-store.
 *
 * The approval page (`/approve/<id>`, src/server/approvals.ts) uses the same
 * sign-in with the same limits, and keeps the owner signed in with a session
 * cookie: random, stored as SHA-256 in memory, ended by PAGE_SESSION_MS, a
 * restart, a new setup and `http oauth revoke --all`. The cookie is only
 * good for that page, it opens neither the MCP path nor the consent.
 *
 * Limits, all per client address (IPv6 per /64, src/server/ip.ts):
 * - Failed sign-ins on the consent page count per address and globally,
 *   see LOGIN_* below. A blocked address, or every address during a global
 *   block, gets 429 without any check of the password. Anyone can trigger
 *   the global block, so a browser that signed in before carries a device
 *   cookie (signed with a key in the state file, renewed with every setup)
 *   that exempts it from the global block, not from the one of its address.
 * - Setup and client page: a wrong setup or client code and a wrong
 *   password or TOTP code after a right code count per address only, see
 *   SETUP_* below. The codes have 100 bits and live 15 minutes, guessing is
 *   hopeless, and a global block would let anyone lock the owner out of the
 *   setup again.
 * - Token endpoint: an address shares the Anthropic egress networks with
 *   every other Anthropic customer, so plain requests per address are not
 *   counted. Only refused requests without a valid confidential client
 *   (failed client authentication, failed grants, a public client of
 *   registration "open") count per address, see TOKEN_FAILURE_* below, and
 *   a blocked address gets 429 for them. A request with a valid client
 *   secret passes a blocked address and counts against its client instead,
 *   see CLIENT_TOKEN_*, so a stranger cannot stop the owner's refreshes.
 */

const FORM_LIMIT = 8 * 1024;
const REGISTER_LIMIT = 16 * 1024;
const CSRF_TTL_MS = 60 * 60_000;
const MINUTE = 60_000;

export const LOGIN_FAILURE_LIMIT = 5;
export const LOGIN_FAILURE_WINDOW_MS = 15 * MINUTE;
export const LOGIN_BLOCK_MS = 15 * MINUTE;
export const GLOBAL_LOGIN_FAILURE_LIMIT = 20;
export const GLOBAL_LOGIN_FAILURE_WINDOW_MS = 60 * MINUTE;
export const GLOBAL_LOGIN_BLOCK_MS = 60 * MINUTE;
export const SETUP_FAILURE_LIMIT = 5;
export const SETUP_FAILURE_WINDOW_MS = 15 * MINUTE;
export const SETUP_BLOCK_MS = 15 * MINUTE;
export const TOKEN_FAILURE_LIMIT = 30;
export const TOKEN_FAILURE_WINDOW_MS = 15 * MINUTE;
export const TOKEN_BLOCK_MS = 15 * MINUTE;
/** Token requests per confidential client, far above what a connector with scheduled tasks needs. */
export const CLIENT_TOKEN_LIMIT = 300;
export const CLIENT_TOKEN_WINDOW_MS = 15 * MINUTE;

/** How long a sign-in on the approval page lasts. */
export const PAGE_SESSION_MS = 12 * 60 * MINUTE;
const MAX_PAGE_SESSIONS = 50;

export interface OAuthRoutesOptions {
  service: OAuthService;
  httpPath: string;
  /** Profile of OAuth tokens, shown on the consent page. */
  profile: string;
  now: () => number;
  record(event: AuditEvent, result: 'ok' | 'refused' | 'error', detail?: string): void;
  /** Writes to stderr, never pass secrets. */
  log(message: string): void;
  /** http.oauth.apiNetworks: whether the token endpoint accepts requests from `address`. */
  apiAllowed(address: string): boolean;
  /** The approvals the page `/approve/<id>` decides, no page without them. */
  approvals?: ApprovalStore;
}

export interface OAuthRoutes {
  /** URL of the protected resource metadata, for WWW-Authenticate. */
  resourceMetadataUrl: string;
  handles(pathname: string): boolean;
  /** Paths without pages and cookies, the Origin check of the server does not apply to them. */
  originFree(pathname: string): boolean;
  handle(req: IncomingMessage, res: ServerResponse, url: URL, address: string): Promise<void>;
}

class BodyError extends Error {
  constructor(readonly status: number) {
    super('bad body');
  }
}

/** Every parameter once (RFC 6749, section 3.1), otherwise undefined. */
export function uniqueParams(params: URLSearchParams): Record<string, string> | undefined {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of params) {
    if (Object.hasOwn(out, key)) return undefined;
    out[key] = value;
  }
  return out;
}

function readLimited(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > max) {
    req.resume();
    return Promise.reject(new BodyError(413));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > max) {
        done = true;
        req.resume();
        reject(new BodyError(413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!done) reject(err);
    });
  });
}

function mediaType(req: IncomingMessage): string {
  return (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
}

/** A form or JSON body as an object of strings. JSON is accepted only when `json` is true. */
async function readParams(req: IncomingMessage, json: boolean): Promise<Record<string, string>> {
  const type = mediaType(req);
  const body = (await readLimited(req, FORM_LIMIT)).toString('utf8');
  if (type === 'application/x-www-form-urlencoded') {
    const params = uniqueParams(new URLSearchParams(body));
    if (!params) throw new BodyError(400);
    return params;
  }
  if (json && type === 'application/json') {
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      throw new BodyError(400);
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new BodyError(400);
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v !== 'string') throw new BodyError(400);
      out[k] = v;
    }
    return out;
  }
  throw new BodyError(415);
}

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
};

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...BASE_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(text)),
    ...headers,
  });
  res.end(text);
}

function sendOAuthError(
  res: ServerResponse,
  err: OAuthError,
  headers: Record<string, string> = {},
) {
  const status = err.code === 'invalid_client' ? 401 : err.status;
  sendJson(res, status, { error: err.code, error_description: err.description }, headers);
}

/**
 * Client credentials of an Authorization: Basic header (RFC 6749, section
 * 2.3.1: both parts form encoded). Undefined without such a header.
 * Throws invalid_client for a malformed one.
 */
export function basicCredentials(req: IncomingMessage): BasicCredentials | undefined {
  const header = req.headers.authorization;
  if (header === undefined || !/^basic(\s|$)/i.test(header.trim())) return undefined;
  const invalid = new OAuthError(
    'invalid_client',
    'Client authentication failed.',
    401,
    'malformed basic credentials',
  );
  const match = /^basic +([A-Za-z0-9+/]+={0,2})$/i.exec(header.trim());
  if (!match || match[1]!.length > 1024) throw invalid;
  const text = Buffer.from(match[1]!, 'base64').toString('utf8');
  const colon = text.indexOf(':');
  if (colon < 0) throw invalid;
  const decode = (v: string): string => decodeURIComponent(v.replace(/\+/g, ' '));
  try {
    return { id: decode(text.slice(0, colon)), secret: decode(text.slice(colon + 1)) };
  } catch {
    throw invalid;
  }
}

export function createOAuthRoutes(options: OAuthRoutesOptions): OAuthRoutes {
  const { service, now, record, log } = options;
  const issuer = service.issuer;
  const secureCookie = issuer.startsWith('https:');
  const cookieName = secureCookie ? '__Host-icmcp-csrf' : 'icmcp-csrf';
  const sessionCookieName = secureCookie ? '__Host-icmcp-session' : 'icmcp-session';
  const deviceCookieName = secureCookie ? '__Host-icmcp-device' : 'icmcp-device';
  const csrfKey = randomBytes(32);
  const prmPath = `/.well-known/oauth-protected-resource${options.httpPath}`;
  const resourceMetadataUrl = `${issuer}${prmPath}`;
  const serverHost = new URL(issuer).host;

  const authorizeLimit = createRequestLimiter(60, 15 * MINUTE, now);
  const approveLimit = createRequestLimiter(120, 15 * MINUTE, now);
  const setupLimit = createRequestLimiter(30, 15 * MINUTE, now);
  const clientTokenLimit = createRequestLimiter(CLIENT_TOKEN_LIMIT, CLIENT_TOKEN_WINDOW_MS, now);
  const tokenFailures = createFailureLimiter({
    limit: TOKEN_FAILURE_LIMIT,
    windowMs: TOKEN_FAILURE_WINDOW_MS,
    blockMs: TOKEN_BLOCK_MS,
    now,
  });
  const revokeLimit = createRequestLimiter(60, 15 * MINUTE, now);
  const registerLimit = createRequestLimiter(10, 60 * MINUTE, now);
  const registerGlobal = createRequestLimiter(30, 60 * MINUTE, now);
  const setupFailures = createFailureLimiter({
    limit: SETUP_FAILURE_LIMIT,
    windowMs: SETUP_FAILURE_WINDOW_MS,
    blockMs: SETUP_BLOCK_MS,
    now,
  });
  const loginFailures = createFailureLimiter({
    limit: LOGIN_FAILURE_LIMIT,
    windowMs: LOGIN_FAILURE_WINDOW_MS,
    blockMs: LOGIN_BLOCK_MS,
    now,
  });
  const globalFailures = createFailureLimiter({
    limit: GLOBAL_LOGIN_FAILURE_LIMIT,
    windowMs: GLOBAL_LOGIN_FAILURE_WINDOW_MS,
    blockMs: GLOBAL_LOGIN_BLOCK_MS,
    now,
  });
  // scrypt takes 32 MiB per derivation: two at a time, a few more waiting, the rest is refused.
  const passwordGate = createGate(2, 8);

  /* ------------------------------------------------------------ helpers */

  const page = (
    res: ServerResponse,
    status: number,
    render: (nonce: string) => string,
    extra: { formTarget?: string; headers?: Record<string, string | string[]> } = {},
  ): void => {
    const nonce = randomBytes(16).toString('base64');
    const formAction = extra.formTarget ? `'self' ${extra.formTarget}` : "'self'";
    const html = render(nonce);
    res.writeHead(status, {
      ...BASE_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(html)),
      'Content-Security-Policy':
        `default-src 'none'; style-src 'nonce-${nonce}'; form-action ${formAction}; ` +
        "frame-ancestors 'none'; base-uri 'none'",
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Cross-Origin-Opener-Policy': 'same-origin',
      ...extra.headers,
    });
    res.end(html);
  };

  const errorPageOf = (res: ServerResponse, status: number, title: string, message: string) =>
    page(res, status, (nonce) => errorPage(nonce, title, message));

  const tooMany = (res: ServerResponse, retryMs: number, json: boolean): void => {
    const headers = { 'Retry-After': String(Math.ceil(retryMs / 1000)) };
    if (json) {
      sendJson(
        res,
        429,
        {
          error: 'temporarily_unavailable',
          error_description: 'Too many requests, try again later.',
        },
        headers,
      );
    } else {
      page(
        res,
        429,
        (nonce) => errorPage(nonce, 'Too many attempts', 'Too many attempts. Try again later.'),
        { headers },
      );
    }
  };

  const unavailable = (res: ServerResponse, err: unknown, json: boolean): void => {
    log(`oauth: request failed: ${err instanceof Error ? err.message : 'error'}`);
    if (json) {
      sendJson(res, 503, {
        error: 'temporarily_unavailable',
        error_description: 'The server cannot handle the request now.',
      });
    } else {
      errorPageOf(
        res,
        503,
        'Not available',
        'The server cannot handle the request now. Check its log.',
      );
    }
  };

  const namedCookie = (
    req: IncomingMessage,
    wanted: string,
    pattern: RegExp,
  ): string | undefined => {
    const header = req.headers.cookie;
    if (header === undefined) return undefined;
    for (const part of header.split(';')) {
      const [name, value] = part.trim().split('=', 2);
      if (name === wanted && value !== undefined && pattern.test(value)) return value;
    }
    return undefined;
  };

  const cookieOf = (req: IncomingMessage): string | undefined =>
    namedCookie(req, cookieName, /^[A-Za-z0-9_-]{43}$/);

  /** True when the request carries a valid device cookie. A broken state counts as none. */
  const knownDevice = (req: IncomingMessage): boolean => {
    const value = namedCookie(
      req,
      deviceCookieName,
      /^[0-9]{1,15}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/,
    );
    if (value === undefined) return false;
    try {
      return service.deviceTokenValid(value);
    } catch {
      return false;
    }
  };

  /** Set-Cookie header of a new device cookie, after a successful sign-in. */
  const deviceCookie = (): { 'Set-Cookie': string } => {
    const attributes = `Path=/; HttpOnly; SameSite=Strict; Max-Age=${DEVICE_TTL_MS / 1000}`;
    return {
      'Set-Cookie': `${deviceCookieName}=${service.deviceToken()}; ${attributes}${secureCookie ? '; Secure' : ''}`,
    };
  };

  /** The CSRF cookie of the request, or a new one with its Set-Cookie header. */
  const ensureCookie = (
    req: IncomingMessage,
  ): { value: string; headers: Record<string, string> } => {
    const existing = cookieOf(req);
    if (existing !== undefined) return { value: existing, headers: {} };
    const value = randomBytes(32).toString('base64url');
    const attributes = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${CSRF_TTL_MS / 1000}`;
    return {
      value,
      headers: {
        'Set-Cookie': `${cookieName}=${value}; ${attributes}${secureCookie ? '; Secure' : ''}`,
      },
    };
  };

  const csrfMac = (cookie: string, purpose: string, issued: number, bind: string[]): string =>
    createHmac('sha256', csrfKey)
      .update(JSON.stringify([purpose, cookie, issued, ...bind]))
      .digest('base64url');

  const csrfToken = (cookie: string, purpose: string, bind: string[]): string => {
    const issued = now();
    return `${issued}.${csrfMac(cookie, purpose, issued, bind)}`;
  };

  /** Origin and Sec-Fetch-Site of a form POST, then cookie and form token. */
  const csrfValid = (
    req: IncomingMessage,
    purpose: string,
    bind: string[],
    token: string | undefined,
  ): boolean => {
    const origin = req.headers.origin;
    if (origin !== undefined && origin.toLowerCase() !== issuer) return false;
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin') return false;
    const cookie = cookieOf(req);
    if (cookie === undefined || token === undefined) return false;
    const match = /^([0-9]{1,15})\.([A-Za-z0-9_-]{43})$/.exec(token);
    if (!match) return false;
    const issued = Number(match[1]);
    const t = now();
    if (issued > t + MINUTE || t - issued > CSRF_TTL_MS) return false;
    const expected = Buffer.from(csrfMac(cookie, purpose, issued, bind));
    const given = Buffer.from(match[2]!);
    return expected.length === given.length && timingSafeEqual(expected, given);
  };

  /** SHA-256 of the session cookie to its end and the sign-in epoch it belongs to. */
  const pageSessions = new Map<string, { expiresAt: number; epoch: string }>();

  const sessionKey = (value: string): string => createHash('sha256').update(value).digest('hex');

  /** Set-Cookie value of a new page session. */
  const newPageSession = (epoch: string): string => {
    const t = now();
    for (const [key, s] of pageSessions) if (s.expiresAt <= t) pageSessions.delete(key);
    const oldest = pageSessions.keys().next().value;
    if (pageSessions.size >= MAX_PAGE_SESSIONS && oldest !== undefined) pageSessions.delete(oldest);
    const value = randomBytes(32).toString('base64url');
    pageSessions.set(sessionKey(value), { expiresAt: t + PAGE_SESSION_MS, epoch });
    const attributes = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${PAGE_SESSION_MS / 1000}`;
    return `${sessionCookieName}=${value}; ${attributes}${secureCookie ? '; Secure' : ''}`;
  };

  /** The key of the valid page session of the request. Throws when the state cannot be read. */
  const pageSessionOf = (req: IncomingMessage): string | undefined => {
    const value = namedCookie(req, sessionCookieName, /^[A-Za-z0-9_-]{43}$/);
    if (value === undefined) return undefined;
    const key = sessionKey(value);
    const s = pageSessions.get(key);
    if (!s) return undefined;
    if (s.expiresAt > now() && s.epoch === service.signInEpoch()) return key;
    pageSessions.delete(key);
    return undefined;
  };

  const consentBind = (q: Record<string, string>): string[] =>
    CONSENT_FIELDS.map((f) => q[f] ?? '');

  /** Retry time of a blocked sign-in, 0 when the address may try. A known device skips the global block. */
  const loginBlocked = (key: string, device: boolean): number =>
    Math.max(loginFailures.blockedFor(key), device ? 0 : globalFailures.blockedFor('*'));

  /** A failed sign-in. One from a known device does not count globally, it cannot be blocked by it. */
  const loginFailed = (event: AuditEvent, address: string, key: string, device: boolean): void => {
    record(event, 'refused', `remote ${address}${device ? ' device known' : ''}`);
    const local = loginFailures.fail(key);
    const global = device ? false : globalFailures.fail('*');
    if (local) {
      record(
        event,
        'refused',
        `remote ${address} reason blocked-for-${LOGIN_BLOCK_MS / MINUTE}-minutes`,
      );
      log(
        `oauth: ${address} is blocked for ${LOGIN_BLOCK_MS / MINUTE} minutes after failed sign-ins`,
      );
    }
    if (global) {
      record(
        event,
        'refused',
        `reason all-sign-ins-blocked-for-${GLOBAL_LOGIN_BLOCK_MS / MINUTE}-minutes`,
      );
      log(
        `oauth: every sign-in is blocked for ${GLOBAL_LOGIN_BLOCK_MS / MINUTE} minutes after ` +
          `${GLOBAL_LOGIN_FAILURE_LIMIT} failed sign-ins`,
      );
    }
  };

  /** A wrong setup or client code, or a wrong sign-in after a right one: per address only. */
  const setupFailed = (event: AuditEvent, address: string, key: string): void => {
    record(event, 'refused', `remote ${address}`);
    if (setupFailures.fail(key)) {
      record(
        event,
        'refused',
        `remote ${address} reason blocked-for-${SETUP_BLOCK_MS / MINUTE}-minutes`,
      );
      log(
        `oauth: ${address} is blocked for ${SETUP_BLOCK_MS / MINUTE} minutes after failed setups`,
      );
    }
  };

  const redirectBack = (
    res: ServerResponse,
    redirectUri: string,
    values: Record<string, string | undefined>,
    headers: Record<string, string> = {},
  ): void => {
    const target = new URL(redirectUri);
    for (const [k, v] of Object.entries(values)) if (v !== undefined) target.searchParams.set(k, v);
    target.searchParams.set('iss', issuer);
    res.writeHead(303, {
      ...BASE_HEADERS,
      Location: target.href,
      'Content-Length': '0',
      ...headers,
    });
    res.end();
  };

  /** Checks an authorization request. Answers and returns undefined when it fails. */
  const checkAuthorization = (
    res: ServerResponse,
    q: Record<string, string>,
  ): AuthorizationRequest | undefined => {
    let base;
    try {
      base = service.checkClientAndRedirect(q);
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      errorPageOf(res, 400, 'Connection not possible', err.description);
      return undefined;
    }
    try {
      return service.checkRequest(q, base);
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      redirectBack(res, base.redirectUri, {
        error: err.code,
        error_description: err.description,
        state: q.state,
      });
      return undefined;
    }
  };

  const showConsent = (
    req: IncomingMessage,
    res: ServerResponse,
    a: AuthorizationRequest,
    q: Record<string, string>,
    status: number,
    error?: string,
  ): void => {
    const cookie = ensureCookie(req);
    const redirect = parseRedirectUri(a.redirectUri);
    const fields: Record<string, string> = {};
    for (const f of CONSENT_FIELDS) if (q[f] !== undefined) fields[f] = q[f];
    page(
      res,
      status,
      (nonce) =>
        consentPage(nonce, {
          clientName: a.client.name,
          redirectHost: redirect?.host ?? '?',
          loopback: redirect !== undefined && isLoopbackName(redirect.hostname),
          serverHost,
          profile: options.profile,
          fields,
          csrf: csrfToken(cookie.value, 'consent', consentBind(q)),
          ...(error !== undefined ? { error } : {}),
        }),
      // The answer to the POST redirects to the client, form-action covers that redirect too.
      { formTarget: new URL(a.redirectUri).origin, headers: cookie.headers },
    );
  };

  const notSetUp = (res: ServerResponse): void =>
    errorPageOf(
      res,
      503,
      'Sign-in is not set up',
      'Run icloud-mcp http oauth setup-code on the server and open /oauth/setup first.',
    );

  /* ------------------------------------------------------------ handlers */

  const authorizeGet = (req: IncomingMessage, res: ServerResponse, url: URL): void => {
    const q = uniqueParams(url.searchParams);
    if (!q) {
      errorPageOf(res, 400, 'Connection not possible', 'A parameter was given more than once.');
      return;
    }
    const a = checkAuthorization(res, q);
    if (!a) return;
    if (!service.ownerReady()) {
      notSetUp(res);
      return;
    }
    showConsent(req, res, a, q, 200);
  };

  const authorizePost = async (
    req: IncomingMessage,
    res: ServerResponse,
    address: string,
    key: string,
  ): Promise<void> => {
    const body = await readParams(req, false);
    const { csrf, decision, password, totp, ...q } = body;
    if (!csrfValid(req, 'consent', consentBind(q), csrf)) {
      errorPageOf(
        res,
        403,
        'Request refused',
        'The form is no longer valid. Start the connection in Claude again.',
      );
      return;
    }
    const a = checkAuthorization(res, q);
    if (!a) return;
    if (decision === 'deny') {
      redirectBack(res, a.redirectUri, {
        error: 'access_denied',
        error_description: 'The owner denied the access.',
        state: a.state,
      });
      return;
    }
    if (decision !== 'allow') {
      errorPageOf(res, 400, 'Connection not possible', 'Invalid request.');
      return;
    }
    const device = knownDevice(req);
    const blocked = loginBlocked(key, device);
    if (blocked > 0) {
      tooMany(res, blocked, false);
      return;
    }
    if (!service.ownerReady()) {
      notSetUp(res);
      return;
    }
    const outcome = await passwordGate.run(() =>
      service.loginAndIssueCode(a, password ?? '', totp ?? ''),
    );
    if (!outcome) {
      errorPageOf(res, 503, 'Busy', 'The server is busy. Try again in a moment.');
      return;
    }
    const code = outcome.value;
    if (code === undefined) {
      loginFailed('oauth_login', address, key, device);
      showConsent(req, res, a, q, 401, 'The password or the code is wrong.');
      return;
    }
    record('oauth_login', 'ok');
    redirectBack(res, a.redirectUri, { code, state: a.state }, deviceCookie());
  };

  const setupGet = (req: IncomingMessage, res: ServerResponse, error?: string, status = 200) => {
    const cookie = ensureCookie(req);
    page(
      res,
      status,
      (nonce) =>
        setupStartPage(nonce, {
          csrf: csrfToken(cookie.value, 'setup', []),
          minChars: PASSWORD_MIN_CHARS,
          ...(error !== undefined ? { error } : {}),
        }),
      { headers: cookie.headers },
    );
  };

  const showTotp = (
    req: IncomingMessage,
    res: ServerResponse,
    code: string,
    secret: string,
    status: number,
    error?: string,
  ): void => {
    const cookie = ensureCookie(req);
    const uri = otpauthUri('iCloud MCP', serverHost, secret);
    page(
      res,
      status,
      (nonce) =>
        setupTotpPage(nonce, {
          csrf: csrfToken(cookie.value, 'setup', []),
          code,
          secret,
          qr: qrSvg(uri, 'QR code for the authenticator app'),
          ...(error !== undefined ? { error } : {}),
        }),
      { headers: cookie.headers },
    );
  };

  const wrongSetupCode = 'The setup code is wrong or has expired. Create a new one on the server.';

  /** Records a new confidential client. Never its secret or name. */
  const clientCreated = (client: NewClient | undefined): void => {
    if (client === undefined) return;
    record('oauth_client', 'ok', `client ${client.id}`);
    log(`oauth: client ${client.id} was created, its secret was shown once on the page`);
  };

  const setupPost = async (
    req: IncomingMessage,
    res: ServerResponse,
    address: string,
    key: string,
  ): Promise<void> => {
    const body = await readParams(req, false);
    if (!csrfValid(req, 'setup', [], body.csrf)) {
      errorPageOf(
        res,
        403,
        'Request refused',
        'The form is no longer valid. Open /oauth/setup again.',
      );
      return;
    }
    // Only the limit of the address: the global sign-in block must not lock the owner out of setup.
    const blocked = setupFailures.blockedFor(key);
    if (blocked > 0) {
      tooMany(res, blocked, false);
      return;
    }
    const code = (body.code ?? '').slice(0, 64);
    if (body.step === 'password') {
      const password = body.password ?? '';
      if (!service.setupCodeValid(code)) {
        setupFailed('oauth_setup', address, key);
        setupGet(req, res, wrongSetupCode, 401);
        return;
      }
      const length = passwordLength(password);
      if (length < PASSWORD_MIN_CHARS || length > PASSWORD_MAX_CHARS) {
        setupGet(
          req,
          res,
          `The password needs ${PASSWORD_MIN_CHARS} to ${PASSWORD_MAX_CHARS} characters.`,
          400,
        );
        return;
      }
      if (password !== body.password2) {
        setupGet(req, res, 'The two passwords differ.', 400);
        return;
      }
      const outcome = await passwordGate.run(() => service.startSetup(code, password));
      if (!outcome) {
        errorPageOf(res, 503, 'Busy', 'The server is busy. Try again in a moment.');
        return;
      }
      if (outcome.value === undefined) {
        setupFailed('oauth_setup', address, key);
        setupGet(req, res, wrongSetupCode, 401);
        return;
      }
      showTotp(req, res, code, outcome.value, 200);
      return;
    }
    if (body.step === 'verify') {
      const result = service.finishSetup(code, (body.totp ?? '').trim());
      if (result.status === 'ok') {
        record('oauth_setup', 'ok');
        log('oauth: sign-in was set up, every earlier grant is revoked');
        clientCreated(result.client);
        page(res, 200, (nonce) => setupDonePage(nonce, service.resource, result.client), {
          headers: deviceCookie(),
        });
        return;
      }
      setupFailed('oauth_setup', address, key);
      const secret = result.status === 'totp' ? service.pendingSecret(code) : undefined;
      if (secret === undefined) {
        setupGet(req, res, wrongSetupCode, 401);
        return;
      }
      showTotp(
        req,
        res,
        code,
        secret,
        401,
        'The code from the app is wrong. Check that the clock of the phone is right.',
      );
      return;
    }
    errorPageOf(res, 400, 'Setup', 'Invalid request.');
  };

  const clientForm = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    v: { code?: string; error?: string } = {},
  ): void => {
    const cookie = ensureCookie(req);
    page(
      res,
      status,
      (nonce) => clientCodePage(nonce, { csrf: csrfToken(cookie.value, 'client', []), ...v }),
      { headers: cookie.headers },
    );
  };

  const clientGet = (req: IncomingMessage, res: ServerResponse): void => {
    if (!service.ownerReady()) {
      notSetUp(res);
      return;
    }
    clientForm(req, res, 200);
  };

  const wrongClientCode =
    'The client code is wrong or has expired. Create a new one on the server.';

  const clientPost = async (
    req: IncomingMessage,
    res: ServerResponse,
    address: string,
    key: string,
  ): Promise<void> => {
    const body = await readParams(req, false);
    if (!csrfValid(req, 'client', [], body.csrf)) {
      errorPageOf(
        res,
        403,
        'Request refused',
        'The form is no longer valid. Open /oauth/client again.',
      );
      return;
    }
    const blocked = setupFailures.blockedFor(key);
    if (blocked > 0) {
      tooMany(res, blocked, false);
      return;
    }
    if (!service.ownerReady()) {
      notSetUp(res);
      return;
    }
    const code = (body.code ?? '').slice(0, 64);
    if (!service.clientCodeValid(code)) {
      setupFailed('oauth_client', address, key);
      clientForm(req, res, 401, { error: wrongClientCode });
      return;
    }
    const outcome = await passwordGate.run(() =>
      service.createClientWithCode(
        code,
        body.password ?? '',
        body.totp ?? '',
        (body.name ?? '').slice(0, 200),
      ),
    );
    if (!outcome) {
      errorPageOf(res, 503, 'Busy', 'The server is busy. Try again in a moment.');
      return;
    }
    const result = outcome.value;
    if (result.status === 'ok') {
      clientCreated(result.client);
      page(res, 200, (nonce) => clientCreatedPage(nonce, service.resource, result.client), {
        headers: deviceCookie(),
      });
      return;
    }
    if (result.status === 'full') {
      errorPageOf(
        res,
        503,
        'Too many clients',
        'There are too many clients. Remove one with icloud-mcp http oauth revoke <client id>.',
      );
      return;
    }
    setupFailed('oauth_client', address, key);
    clientForm(req, res, 401, {
      ...(result.status === 'login' ? { code } : {}),
      error: result.status === 'login' ? 'The password or the code is wrong.' : wrongClientCode,
    });
  };

  /** `/approve/<id>`: sign-in, then the content of the call with Approve and Deny. */
  const approve = async (
    req: IncomingMessage,
    res: ServerResponse,
    approvals: ApprovalStore,
    id: string,
    address: string,
    key: string,
    lang: ApproveLanguage,
  ): Promise<void> => {
    const path = `/approve/${id}`;
    const message = (
      status: number,
      what: ApproveMessage,
      headers: Record<string, string> = {},
    ): void => page(res, status, (nonce) => approveMessagePage(nonce, lang, what), { headers });
    const showSignIn = (status: number, failed = false): void => {
      const cookie = ensureCookie(req);
      const csrf = csrfToken(cookie.value, 'approve-sign-in', [id]);
      page(res, status, (nonce) => approveSignInPage(nonce, lang, { path, csrf, failed }), {
        headers: cookie.headers,
      });
    };
    const back = (cookies: string[] = []): void => {
      res.writeHead(303, {
        ...BASE_HEADERS,
        Location: path,
        'Content-Length': '0',
        ...(cookies.length > 0 ? { 'Set-Cookie': cookies } : {}),
      });
      res.end();
    };

    const limited = approveLimit.hit(key);
    if (limited > 0) {
      message(429, 'tooMany', { 'Retry-After': String(Math.ceil(limited / 1000)) });
      return;
    }
    if (!service.ownerReady()) {
      message(503, 'unavailable');
      return;
    }

    if (req.method === 'GET') {
      const session = pageSessionOf(req);
      if (session === undefined) {
        showSignIn(200);
        return;
      }
      const approval = approvals.view(id);
      if (approval?.status !== 'pending') {
        message(approval ? 200 : 404, approval?.status ?? 'gone');
        return;
      }
      const cookie = ensureCookie(req);
      const csrf = csrfToken(cookie.value, 'approve', [id, session]);
      page(res, 200, (nonce) => approvePage(nonce, lang, { path, csrf, approval, now: now() }), {
        headers: cookie.headers,
      });
      return;
    }

    const body = await readParams(req, false);
    // Browsers send Origin with every form POST, so here a missing one is refused too.
    const csrfOk = (purpose: string, bind: string[]): boolean =>
      req.headers.origin !== undefined && csrfValid(req, purpose, bind, body.csrf);

    if (body.step === 'sign-in') {
      if (!csrfOk('approve-sign-in', [id])) {
        message(403, 'form');
        return;
      }
      const device = knownDevice(req);
      const blocked = loginBlocked(key, device);
      if (blocked > 0) {
        message(429, 'tooMany', { 'Retry-After': String(Math.ceil(blocked / 1000)) });
        return;
      }
      const outcome = await passwordGate.run(() =>
        service.signIn(body.password ?? '', body.totp ?? ''),
      );
      if (!outcome) {
        message(503, 'busy');
        return;
      }
      if (outcome.value === undefined) {
        loginFailed('oauth_login', address, key, device);
        showSignIn(401, true);
        return;
      }
      record('oauth_login', 'ok', 'approval page');
      back([newPageSession(outcome.value), deviceCookie()['Set-Cookie']]);
      return;
    }

    const session = pageSessionOf(req);
    if (session === undefined) {
      showSignIn(401);
      return;
    }
    if (!csrfOk('approve', [id, session])) {
      message(403, 'form');
      return;
    }
    if (body.decision !== 'approve' && body.decision !== 'deny') {
      message(400, 'invalid');
      return;
    }
    // The page after the redirect shows the state, also when the approval has ended meanwhile.
    approvals.decide(id, body.decision === 'approve');
    back();
  };

  const register = async (
    req: IncomingMessage,
    res: ServerResponse,
    address: string,
    key: string,
  ): Promise<void> => {
    if (mediaType(req) !== 'application/json') {
      sendJson(res, 415, { error: 'invalid_client_metadata', error_description: 'Send JSON.' });
      return;
    }
    // Only reached with registration "open", the route does not exist otherwise.
    const retry = Math.max(registerLimit.hit(key), registerGlobal.hit('*'));
    if (retry > 0) {
      record('oauth_register', 'refused', `remote ${address} reason rate-limit`);
      tooMany(res, retry, true);
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse((await readLimited(req, REGISTER_LIMIT)).toString('utf8'));
    } catch (err) {
      if (err instanceof BodyError) throw err;
      sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Invalid JSON.' });
      return;
    }
    try {
      const client = service.register(raw);
      record('oauth_register', 'ok');
      sendJson(res, 201, {
        client_id: client.id,
        client_id_issued_at: Math.floor(client.createdAt / 1000),
        client_name: client.name,
        redirect_uris: client.redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'icloud offline_access',
      });
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      record(
        'oauth_register',
        'refused',
        `remote ${address}${err.auditDetail ? ` reason ${err.auditDetail}` : ''}`,
      );
      sendOAuthError(res, err);
    }
  };

  /** RFC 6749, section 5.2: a failed Basic authentication names the scheme in WWW-Authenticate. */
  const clientErrorHeaders = (err: OAuthError, req: IncomingMessage): Record<string, string> =>
    err.code === 'invalid_client' && /^basic(\s|$)/i.test((req.headers.authorization ?? '').trim())
      ? { 'WWW-Authenticate': 'Basic realm="icloud-mcp"' }
      : {};

  const networkRefused = (req: IncomingMessage, res: ServerResponse): void => {
    req.resume();
    sendJson(res, 403, {
      error: 'access_denied',
      error_description: 'Requests from this network are not accepted.',
    });
  };

  /**
   * The confidential client a token request authenticates as, undefined
   * without valid client credentials. Only decides which limit applies, the
   * service checks the credentials again and answers the errors.
   */
  const confidentialClient = (
    req: IncomingMessage,
    p: Record<string, string>,
  ): string | undefined => {
    try {
      const client = service.authenticateClient(p, basicCredentials(req));
      return client.confidential ? client.id : undefined;
    } catch (err) {
      if (err instanceof OAuthError) return undefined;
      throw err;
    }
  };

  const token = async (
    req: IncomingMessage,
    res: ServerResponse,
    address: string,
    key: string,
  ): Promise<void> => {
    if (!options.apiAllowed(address)) {
      record('oauth_token', 'refused', `remote ${address} reason network`);
      networkRefused(req, res);
      return;
    }
    const p = await readParams(req, true);
    const grantType = p.grant_type;
    const clientId = confidentialClient(req, p);
    const retry =
      clientId !== undefined ? clientTokenLimit.hit(clientId) : tokenFailures.blockedFor(key);
    if (retry > 0) {
      record('oauth_token', 'refused', `remote ${address} reason rate-limit`);
      tooMany(res, retry, true);
      return;
    }
    try {
      const basic = basicCredentials(req);
      let response;
      let grace = false;
      if (grantType === 'authorization_code') response = service.exchangeCode(p, basic);
      else if (grantType === 'refresh_token') {
        const result = service.refreshWithInfo(p, basic);
        response = result.response;
        grace = result.grace;
      } else {
        throw new OAuthError(
          'unsupported_grant_type',
          'Only authorization_code and refresh_token are supported.',
        );
      }
      if (grace) {
        record('oauth_token', 'ok', 'grant refresh_token reason grace, previous pair replaced');
        log(
          'oauth: the refresh token before the last rotation was used again within the grace ' +
            'period, the pair of that rotation is replaced',
        );
      } else {
        record('oauth_token', 'ok', `grant ${grantType}`);
      }
      sendJson(res, 200, response);
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      if (clientId === undefined) tokenFailures.fail(key);
      const kind =
        grantType === 'authorization_code' || grantType === 'refresh_token' ? grantType : 'other';
      record(
        'oauth_token',
        'refused',
        `remote ${address} grant ${kind}${err.auditDetail ? ` reason ${err.auditDetail}` : ''}`,
      );
      if (err.auditDetail === 'refresh token reuse, grant revoked') {
        log('oauth: a rotated refresh token was used again, its grant is revoked');
      }
      sendOAuthError(res, err, clientErrorHeaders(err, req));
    }
  };

  const revoke = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const p = await readParams(req, true);
    if (p.token === undefined) {
      sendOAuthError(res, new OAuthError('invalid_request', 'token is missing.'));
      return;
    }
    try {
      if (service.revoke(p, basicCredentials(req))) record('oauth_revoke', 'ok');
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      sendOAuthError(res, err, clientErrorHeaders(err, req));
      return;
    }
    // RFC 7009 section 2.2: the answer is 200 also for unknown tokens.
    sendJson(res, 200, {});
  };

  const metadata = (res: ServerResponse, body: unknown): void => {
    const text = JSON.stringify(body);
    res.writeHead(200, {
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(text)),
      'Cache-Control': 'public, max-age=300',
    });
    res.end(text);
  };

  /* ------------------------------------------------------------ dispatch */

  const routes: Record<string, { methods: string[]; json: boolean }> = {
    '/.well-known/oauth-authorization-server': { methods: ['GET'], json: true },
    '/.well-known/oauth-protected-resource': { methods: ['GET'], json: true },
    [prmPath]: { methods: ['GET'], json: true },
    ...(service.registrationOpen
      ? { '/oauth/register': { methods: ['POST'], json: true } }
      : { '/oauth/client': { methods: ['GET', 'POST'], json: false } }),
    '/oauth/authorize': { methods: ['GET', 'POST'], json: false },
    '/oauth/token': { methods: ['POST'], json: true },
    '/oauth/revoke': { methods: ['POST'], json: true },
    '/oauth/setup': { methods: ['GET', 'POST'], json: false },
  };

  /** The id of an approval page path, undefined for every other path and without approvals. */
  const approvalId = (pathname: string): string | undefined =>
    options.approvals ? APPROVE_PATH_PATTERN.exec(pathname)?.[1] : undefined;

  const handleApprove = async (
    req: IncomingMessage,
    res: ServerResponse,
    approvals: ApprovalStore,
    id: string,
    address: string,
  ): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.writeHead(405, { ...BASE_HEADERS, Allow: 'GET, POST', 'Content-Length': '0' });
      res.end();
      return;
    }
    const lang = approveLanguage(req.headers['accept-language']);
    try {
      await approve(req, res, approvals, id, address, addressKey(address), lang);
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof BodyError) {
        if (err.status === 413) res.setHeader('Connection', 'close');
        page(res, err.status, (nonce) => approveMessagePage(nonce, lang, 'invalid'));
        return;
      }
      log(`oauth: request failed: ${err instanceof Error ? err.message : 'error'}`);
      page(res, 503, (nonce) => approveMessagePage(nonce, lang, 'unavailable'));
    }
  };

  return {
    resourceMetadataUrl,
    handles: (pathname) => Object.hasOwn(routes, pathname) || approvalId(pathname) !== undefined,
    originFree: (pathname) => Object.hasOwn(routes, pathname) && routes[pathname]!.json,
    async handle(req, res, url, address) {
      const approval = approvalId(url.pathname);
      if (approval !== undefined && options.approvals) {
        await handleApprove(req, res, options.approvals, approval, address);
        return;
      }
      const route = routes[url.pathname]!;
      const method = req.method ?? '';
      if (!route.methods.includes(method)) {
        res.writeHead(405, {
          ...BASE_HEADERS,
          Allow: route.methods.join(', '),
          'Content-Length': '0',
        });
        res.end();
        return;
      }
      try {
        switch (url.pathname) {
          case '/.well-known/oauth-authorization-server':
            metadata(res, service.authorizationServerMetadata());
            return;
          case '/.well-known/oauth-protected-resource':
          case prmPath:
            metadata(res, service.protectedResourceMetadata());
            return;
        }
        const key = addressKey(address);
        const limiter =
          url.pathname === '/oauth/authorize'
            ? authorizeLimit
            : url.pathname === '/oauth/setup' || url.pathname === '/oauth/client'
              ? setupLimit
              : url.pathname === '/oauth/revoke'
                ? revokeLimit
                : undefined;
        const retry = limiter?.hit(key) ?? 0;
        if (retry > 0) {
          tooMany(res, retry, route.json);
          return;
        }
        switch (url.pathname) {
          case '/oauth/register':
            await register(req, res, address, key);
            return;
          case '/oauth/authorize':
            if (method === 'GET') authorizeGet(req, res, url);
            else await authorizePost(req, res, address, key);
            return;
          case '/oauth/token':
            await token(req, res, address, key);
            return;
          case '/oauth/revoke':
            await revoke(req, res);
            return;
          case '/oauth/setup':
            if (method === 'GET') setupGet(req, res);
            else await setupPost(req, res, address, key);
            return;
          case '/oauth/client':
            if (method === 'GET') clientGet(req, res);
            else await clientPost(req, res, address, key);
            return;
        }
      } catch (err) {
        if (res.headersSent) {
          res.end();
          return;
        }
        if (err instanceof BodyError) {
          // After a refused large body the rest is not read, the connection ends with the answer.
          if (err.status === 413) res.setHeader('Connection', 'close');
          if (route.json) {
            sendJson(res, err.status, {
              error: 'invalid_request',
              error_description: 'Invalid body.',
            });
          } else {
            errorPageOf(res, err.status, 'Invalid request', 'The form could not be read.');
          }
          return;
        }
        unavailable(res, err, route.json);
      }
    },
  };
}

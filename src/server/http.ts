import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP, type AddressInfo } from 'node:net';
import path from 'node:path';
import {
  createMcpHandler,
  isInitializeRequest,
  isLegacyRequest,
  type McpHttpHandler,
  type McpServer,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { type AuditEntry, type AuditLog, noopAuditLog } from '../audit/audit.js';
import { untrustedFileProblem } from '../config/file-trust.js';
import { expandHome } from '../config/paths.js';
import { DEFAULT_PROFILE } from '../config/schema.js';
import type { Settings } from '../config/types.js';
import type { AccountRegistry } from '../icloud/accounts.js';
import { ConfigError, redactSecrets } from '../icloud/errors.js';
import { createPolicy } from '../policy/policy.js';
import { createSlidingWindowLimiter } from '../policy/ratelimit.js';
import { printableAscii } from '../safety/display.js';
import {
  createSafetySession,
  createUntrustedMark,
  type SafetySession,
  type UntrustedMark,
} from '../safety/session.js';
import type { UntrustedStore } from '../safety/untrusted-state.js';
import { secretFileProblem } from '../secrets/providers/file.js';
import { type ApprovalAccess, type ApprovalStore, createApprovalStore } from './approvals.js';
import { type ConfirmBinder, createConfirmBinder } from './confirm.js';
import { addressKey, networkContains, parseCidr, type Network } from './ip.js';
import { createRequestLimiter } from './oauth/limits.js';
import { createOAuthRoutes, type OAuthRoutes } from './oauth/routes.js';
import { ACCESS_TOKEN_PATTERN, createOAuthService, type OAuthService } from './oauth/service.js';
import { createOAuthStore } from './oauth/store.js';
import { createDownloadRoute, DownloadDenied, type DownloadRoute } from './downloads/route.js';
import { createDownloadStore, type DownloadLink, type DownloadStore } from './downloads/store.js';
import { type AnyToolDef, assertToolDefinitions } from './registry.js';
import { createServer, selectTools } from './server.js';
import {
  createUploadRoute,
  UPLOAD_BLOCK_MS,
  UPLOAD_FAILURE_LIMIT,
  UPLOAD_FAILURE_WINDOW_MS,
  type UploadRoute,
} from './uploads/route.js';
import { createUploadStore, type UploadStore } from './uploads/store.js';

/*
 * Streamable HTTP transport, docs/architecture.md, "HTTP transport".
 *
 * node:http (or node:https) in front of the SDK's web standard Streamable
 * HTTP transport. Every check that decides who may talk to the server runs
 * here, before the SDK sees the request: Host and Origin against DNS
 * rebinding, the bearer token, the blocklist of addresses with too many
 * failed logins, the binding of a session to its token and the body limit.
 *
 * Behind a tunnel many unrelated clients share one address (claude.ai calls
 * from a few Anthropic networks), so a failure must not lock out a valid
 * OAuth token: a valid OAuth token is accepted without looking at the
 * blocklist, and requests without a token or with an unknown token in the
 * OAuth format (256 random bits, guessing is hopeless) do not count as
 * failed logins. Static tokens count and are blocked as before.
 * The SDK's own (deprecated) Host and Origin options stay off, so there is
 * exactly one implementation of these rules.
 *
 * Every session gets its own McpServer, built from the base settings
 * restricted by the profile of the token that created it, and its own safety
 * session. With http.oauth the built in authorization server
 * (src/server/oauth/) answers its own paths, and its access tokens work on
 * the MCP path like static tokens, with the profile http.oauth.profile.
 * The audit log and the outbound rate limiter are shared, so a
 * client cannot reset the outbound limit by opening a new session. The mark
 * that third party content reached the client is kept per token name for
 * the lifetime of the server, so a new session after the idle timeout or a
 * reconnect still confirms outbound calls (src/safety/session.ts), and with
 * an untrustedStore for 24 hours across restarts of the server.
 *
 * The path serves two protocol eras. A request that names protocol
 * 2026-07-28 in its body is answered on its own, without a session, by the
 * SDK's per request handler, everything else keeps the sessions above. Both
 * pass the same checks first. What a session carries for safety hangs on the
 * principal there (PrincipalState): the untrusted mark with the written
 * contacts, the outbound counters, and the keys and used nonces of the
 * confirmations. Sessions share those keys, so an approval on the page of
 * the OAuth server (src/server/approvals.ts) also survives a reconnect.
 *
 * With a public URL and a state directory, PUT /upload/<token> takes files
 * for draft attachments (src/server/uploads/). It is checked after Host and
 * Origin and before the OAuth paths and the MCP path, with limits of its
 * own instead of the 1 MiB body limit. Every session gets the upload access
 * of its principal, so an upload can only be attached by the OAuth grant or
 * static token that asked for its link.
 *
 * With the same public URL, GET /download/<token> hands out attachments
 * (src/server/downloads/) for links of icloud_attachment_link. Whether the
 * principal of a link still has access is checked again for the download.
 */

export const TOKEN_PREFIX = 'icmcp_';
/** `icmcp_` plus 32 random bytes in base64url without padding (43 characters). */
export const TOKEN_PATTERN = /^icmcp_[A-Za-z0-9_-]{43}$/;
export const MAX_BODY_BYTES = 1024 * 1024;
export const AUTH_FAILURE_LIMIT = 10;
export const AUTH_FAILURE_WINDOW_MS = 5 * 60_000;
export const AUTH_BLOCK_MS = 15 * 60_000;
/** Requests of protocol 2026-07-28 a principal may have in flight, sessions have limits of their own. */
export const MAX_REQUESTS_PER_PRINCIPAL = 16;
const MAX_TRACKED_ADDRESSES = 10_000;
const MAX_TLS_FILE_BYTES = 1024 * 1024;
const DAY_MS = 24 * 60 * 60_000;
/** After a refused oversized body the peer gets this long to read the answer before the socket is destroyed. */
const DRAIN_GRACE_MS = 2_000;

/* ------------------------------------------------------------------ tokens */

/** A new client token: `icmcp_` plus 32 bytes from the CSPRNG. */
export function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

/** The form stored in the settings file: `sha256:<hex>`. */
export function hashToken(token: string): string {
  return `sha256:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

/**
 * A token with `expires: 2027-06-30` is valid through the end of that day in
 * UTC. UTC keeps the meaning of the file independent of the server's zone.
 */
export function tokenExpired(expires: string | undefined, now: number): boolean {
  if (expires === undefined) return false;
  const start = Date.parse(`${expires}T00:00:00Z`);
  if (Number.isNaN(start)) return true;
  return now >= start + DAY_MS;
}

interface TokenEntry {
  name: string;
  digest: Buffer;
  profile: string;
  expires?: string;
}

/** Principal.owner of a static token. */
function tokenOwner(entry: TokenEntry): string {
  return `token:${entry.name}:${entry.digest.toString('hex')}`;
}

function tokenEntries(settings: Settings): TokenEntry[] {
  return Object.entries(settings.http.tokens).map(([name, token]) => ({
    name,
    digest: Buffer.from(token.hash.slice('sha256:'.length), 'hex'),
    profile: token.profile ?? DEFAULT_PROFILE,
    ...(token.expires !== undefined ? { expires: token.expires } : {}),
  }));
}

/**
 * Finds the entry whose hash matches. Every entry is compared with
 * timingSafeEqual and the loop never stops early, so the time taken does not
 * tell which or how many entries were close.
 */
function matchToken(entries: readonly TokenEntry[], token: string): TokenEntry | undefined {
  const digest = createHash('sha256').update(token, 'utf8').digest();
  let found: TokenEntry | undefined;
  for (const entry of entries) {
    if (entry.digest.length === digest.length && timingSafeEqual(entry.digest, digest)) {
      found = entry;
    }
  }
  return found;
}

/* ------------------------------------------------------------ host checks */

/** Host names that only reach this machine. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (bare === 'localhost' || bare === '::1') return true;
  return isIP(bare) === 4 && bare.startsWith('127.');
}

/** `name` lower case (IPv6 in brackets) and an optional port, or undefined when malformed. */
function parseHostSpec(value: string): { name: string; port?: number } | undefined {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::([0-9]{1,5}))?$/.exec(value.toLowerCase());
  if (!match) return undefined;
  const name = match[1] as string;
  if (match[2] === undefined) return { name };
  const port = Number(match[2]);
  if (port < 1 || port > 65535) return undefined;
  return { name, port };
}

/**
 * Normalizes a bind address to the form a Host header uses: lower case and
 * IPv6 in brackets. Returns undefined for anything that is not a host name
 * or IP address.
 */
export function normalizeBindHost(value: string): string | undefined {
  const trimmed = value.trim().toLowerCase();
  const bracketed = isIP(trimmed) === 6 ? `[${trimmed}]` : trimmed;
  if (bracketed.length === 0 || bracketed.length > 255 || /[\s/?#@\\]/.test(bracketed)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(`http://${bracketed}/`);
  } catch {
    return undefined;
  }
  return url.hostname === bracketed ? bracketed : undefined;
}

/**
 * Host header check against DNS rebinding. The bind address, localhost,
 * 127.0.0.1 and [::1] are accepted with the listening port, or without a port
 * when the server listens on the default port of its scheme. An
 * allowedHosts entry with a port must match exactly, an entry without a port
 * accepts any port, because behind a reverse proxy the public port differs
 * from the listening one.
 */
export function createHostCheck(options: {
  bindHost: string;
  port: number;
  tls: boolean;
  allowedHosts: readonly string[];
}): (hostHeader: string | undefined) => boolean {
  const builtin = new Set([options.bindHost, 'localhost', '127.0.0.1', '[::1]']);
  const defaultPort = options.tls ? 443 : 80;
  const extra = options.allowedHosts
    .map((entry) => parseHostSpec(entry))
    .filter((spec): spec is { name: string; port?: number } => spec !== undefined);
  return (hostHeader) => {
    if (hostHeader === undefined) return false;
    const spec = parseHostSpec(hostHeader);
    if (!spec) return false;
    if (builtin.has(spec.name)) {
      if (spec.port === options.port) return true;
      if (spec.port === undefined && options.port === defaultPort) return true;
    }
    return extra.some(
      (entry) => entry.name === spec.name && (entry.port === undefined || entry.port === spec.port),
    );
  };
}

function normalizeOrigin(value: string): string {
  return value.trim().toLowerCase().replace(/\/$/, '');
}

/* ------------------------------------------------------ failed login limit */

export interface AuthFailureLimiter {
  /** Milliseconds until the address may try again, or 0 when it is not blocked. */
  blockedFor(address: string): number;
  /** Counts a failure. True when this failure starts a block. */
  fail(address: string): boolean;
}

/**
 * Failed authentication per remote address (the caller passes addressKey(),
 * so IPv6 counts per /64): AUTH_FAILURE_LIMIT failures in
 * AUTH_FAILURE_WINDOW_MS block the address for AUTH_BLOCK_MS. The table is
 * bounded, the oldest address is dropped when it is full, so a flood of
 * addresses cannot exhaust memory.
 */
export function createAuthFailureLimiter(
  now: () => number,
  limits: { limit: number; windowMs: number; blockMs: number } = {
    limit: AUTH_FAILURE_LIMIT,
    windowMs: AUTH_FAILURE_WINDOW_MS,
    blockMs: AUTH_BLOCK_MS,
  },
): AuthFailureLimiter {
  const table = new Map<string, { failures: number[]; blockedUntil: number }>();
  const entry = (address: string) => {
    const t = now();
    let e = table.get(address);
    if (e) {
      e.failures = e.failures.filter((ts) => ts > t - limits.windowMs);
      if (e.blockedUntil <= t && e.failures.length === 0) {
        table.delete(address);
        e = undefined;
      }
    }
    return e;
  };
  return {
    blockedFor(address) {
      const e = entry(address);
      if (!e) return 0;
      return Math.max(0, e.blockedUntil - now());
    },
    fail(address) {
      const t = now();
      let e = entry(address);
      if (!e) {
        if (table.size >= MAX_TRACKED_ADDRESSES) {
          const oldest = table.keys().next().value;
          if (oldest !== undefined) table.delete(oldest);
        }
        e = { failures: [], blockedUntil: 0 };
        table.set(address, e);
      }
      e.failures.push(t);
      if (e.blockedUntil <= t && e.failures.length >= limits.limit) {
        e.blockedUntil = t + limits.blockMs;
        e.failures = [];
        return true;
      }
      return false;
    },
  };
}

/* --------------------------------------------------------------------- TLS */

async function readTrustedFile(
  file: string,
  what: string,
  check: (info: { path: string; mode: number; uid: number }) => string | undefined,
): Promise<string> {
  const shown = JSON.stringify(file);
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    throw new ConfigError(
      `${what} ${shown} cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'})`,
    );
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ConfigError(`${what} ${shown} is not a file`);
    if (info.size > MAX_TLS_FILE_BYTES) throw new ConfigError(`${what} ${shown} is too large`);
    if (process.platform !== 'win32') {
      const problem = check({ path: file, mode: info.mode, uid: info.uid });
      if (problem) throw new ConfigError(`${what} is not trusted: ${problem}`);
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Reads http.tls.certFile and keyFile. On POSIX the certificate must pass the
 * settings file trust rules (owner, not writable by group or others) and the
 * key the secret file rules (not accessible by group or others at all).
 */
export async function loadTlsFiles(tls: {
  certFile: string;
  keyFile: string;
}): Promise<{ cert: string; key: string }> {
  const certFile = path.resolve(expandHome(tls.certFile));
  const keyFile = path.resolve(expandHome(tls.keyFile));
  const cert = await readTrustedFile(certFile, 'http.tls.certFile', (info) =>
    untrustedFileProblem('http.tls.certFile', info),
  );
  const key = await readTrustedFile(keyFile, 'http.tls.keyFile', (info) => secretFileProblem(info));
  if (!/-----BEGIN [A-Z ]*CERTIFICATE-----/.test(cert)) {
    throw new ConfigError(
      `http.tls.certFile ${JSON.stringify(certFile)} contains no PEM certificate`,
    );
  }
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) {
    throw new ConfigError(
      `http.tls.keyFile ${JSON.stringify(keyFile)} contains no PEM private key`,
    );
  }
  return { cert, key };
}

/* ------------------------------------------------------------------ server */

export interface HttpServerOptions {
  settings: Settings;
  accounts: AccountRegistry;
  tools: AnyToolDef[];
  /** Writes to stderr, never pass secrets. */
  log(message: string): void;
  audit?: AuditLog;
  /** Overrides http.host. */
  host?: string;
  /** Overrides http.port, 0 picks a free port (tests). */
  port?: number;
  /** Clock for expiry, idle timeout and the failed login limit. Default Date.now. */
  now?: () => number;
  /** How often idle sessions are swept. Default: a quarter of the idle time, at most a minute. */
  sweepIntervalMs?: number;
  /**
   * Keeps the untrusted mark of each client (token name) across restarts,
   * src/safety/untrusted-state.ts. Without it the mark lives in memory only.
   */
  untrustedStore?: UntrustedStore;
  /** State file of the OAuth server, required when http.oauth.enabled is true. */
  oauthStateFile?: string;
  /**
   * Directory of the upload links and uploads (src/server/uploads/), the one
   * of own-drafts.json. Without it, or without a public URL
   * (http.uploads.publicUrl or http.oauth.publicUrl), there are no upload links.
   */
  uploadStateDir?: string;
  /** How often expired links and uploads are removed. Default 5 minutes. */
  uploadSweepIntervalMs?: number;
}

export interface RunningHttpServer {
  /** For example `http://127.0.0.1:7337/mcp`. */
  url: string;
  host: string;
  port: number;
  tls: boolean;
  sessionCount(): number;
  /** Closes sessions that are idle for longer than http.sessionIdleMinutes. */
  sweepIdleSessions(): Promise<void>;
  /** Stops accepting requests, closes every session and writes the stop record. */
  close(): Promise<void>;
}

/** Who sent a request: a static token or an OAuth grant. */
interface Principal {
  /** Token name, or `oauth:<grant id>`. Binds sessions and names the client in the audit log. */
  name: string;
  profile: string;
  /** Key of the untrusted mark. All OAuth grants share one, they serve the same owner. */
  mark: string;
  /**
   * Who an upload belongs to: the OAuth grant, or the static token by name
   * and hash, so a new token under an old name gets none of its uploads.
   */
  owner: string;
}

const OAUTH_MARK = 'oauth:owner';

/** What outlives a single request of a principal, by Principal.owner. */
interface PrincipalState {
  binder: ConfirmBinder;
  approvals?: ApprovalAccess;
  /** Safety session of all requests without an MCP session. */
  safety: SafetySession;
  /** Serves protocol 2026-07-28 with a new McpServer per request. */
  handler: McpHttpHandler;
  /** Requests of `handler` in flight. */
  active: number;
}

interface Session {
  id: string;
  token: string;
  server: McpServer;
  transport: WebStandardStreamableHTTPServerTransport;
  /** POST and DELETE requests in flight. */
  active: number;
  lastSeen: number;
  closed: boolean;
}

type AuthFailure = 'missing' | 'malformed' | 'unknown-token' | 'expired' | 'session-token';

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

function sendError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null });
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
    ...headers,
  });
  res.end(body);
}

/** An address in the form used for comparisons: lower case, IPv4 instead of IPv4-mapped IPv6. */
function normalizeAddress(raw: string): string {
  const lower = raw.trim().toLowerCase();
  // An IPv4 client on a dual stack socket must count as the same address.
  return lower.startsWith('::ffff:') && isIP(lower.slice(7)) === 4 ? lower.slice(7) : lower;
}

/**
 * The client address for the failed login limits and the audit log. The
 * TCP peer, unless it is one of http.trustedProxies: then the address in
 * CF-Connecting-IP, which Cloudflare sets and a client cannot pass through
 * the tunnel. A header from any other peer is ignored, otherwise every
 * client could pick the address it is counted under.
 */
export function clientAddressOf(req: IncomingMessage, trustedProxies: ReadonlySet<string>): string {
  const peer = normalizeAddress(req.socket.remoteAddress ?? 'unknown');
  if (!trustedProxies.has(peer)) return peer;
  const header = req.headers['cf-connecting-ip'];
  if (typeof header !== 'string') return peer;
  const forwarded = normalizeAddress(header);
  return isIP(forwarded) !== 0 ? forwarded : peer;
}

/**
 * Reads the request body up to MAX_BODY_BYTES. Returns undefined when the
 * body is larger, the caller then answers 413.
 */
function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) {
    return Promise.resolve(undefined);
  }
  // Listeners instead of for await: leaving a for await loop early destroys the
  // request and with it the socket, and the 413 answer would never arrive.
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        cleanup();
        chunks.length = 0;
        resolve(undefined);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

/** Answers 413 and closes the connection, giving the peer a moment to read the answer. */
function refuseBody(req: IncomingMessage, res: ServerResponse): void {
  // Node detaches the socket from the request once the response is done, keep a reference.
  const socket = req.socket;
  res.once('finish', () => {
    req.resume();
    socket.end();
    setTimeout(() => socket.destroy(), DRAIN_GRACE_MS).unref();
  });
  sendError(res, 413, -32000, 'Request body larger than 1 MB', { Connection: 'close' });
}

function toWebRequest(req: IncomingMessage, url: string, body: Buffer | undefined): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (
      ['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive'].includes(name)
    ) {
      continue;
    }
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return new Request(url, {
    method: req.method ?? 'GET',
    headers,
    ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
  });
}

/** Streams a web Response into the node response. SSE chunks are written as they come. */
async function writeWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = { ...SECURITY_HEADERS };
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  const cancel = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  res.once('close', cancel);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed) break;
      res.write(value);
    }
  } catch {
    // The stream was cancelled because the client went away or the session closed.
  } finally {
    res.off('close', cancel);
    res.end();
  }
}

export async function startHttpServer(options: HttpServerOptions): Promise<RunningHttpServer> {
  const { settings, accounts, tools, log } = options;
  const audit = options.audit ?? noopAuditLog;
  const now = options.now ?? Date.now;
  const httpSettings = settings.http;
  const record = (entry: Omit<AuditEntry, 'ts' | 'transport'>): void => {
    audit.record({ ts: new Date(now()).toISOString(), transport: 'http', ...entry });
  };
  const bindHost = normalizeBindHost(options.host ?? httpSettings.host);
  if (bindHost === undefined) {
    throw new ConfigError('http host must be a host name or IP address');
  }
  const requestedPort = options.port ?? httpSettings.port;
  const idleMs = httpSettings.sessionIdleMinutes * 60_000;
  const entries = tokenEntries(settings);
  const oauthSettings = httpSettings.oauth?.enabled === true ? httpSettings.oauth : undefined;
  if (entries.length === 0 && !oauthSettings) {
    throw new ConfigError(
      'No HTTP tokens are configured. Create one with `icloud-mcp http token add <name>`, ' +
        'or enable http.oauth.',
    );
  }
  // Fail at start, not at the first request, when a token names a profile that does not exist
  // or a tool is declared in a way the framework refuses (createServer runs per session).
  for (const entry of entries) createPolicy(settings, entry.profile);
  if (oauthSettings) createPolicy(settings, oauthSettings.profile);
  assertToolDefinitions(tools);

  let oauth: { service: OAuthService; routes: OAuthRoutes; profile: string } | undefined;
  let approvals: ApprovalStore | undefined;
  if (oauthSettings) {
    const publicUrl = oauthSettings.publicUrl;
    if (publicUrl === undefined) throw new ConfigError('http.oauth.publicUrl is required');
    if (options.oauthStateFile === undefined) {
      throw new ConfigError('http.oauth needs a settings file, its state lies next to it');
    }
    const store = createOAuthStore(options.oauthStateFile);
    const service = createOAuthService({
      settings: { ...oauthSettings, publicUrl },
      httpPath: httpSettings.path,
      store,
      now,
    });
    let ready: boolean;
    try {
      ready = service.ownerReady();
    } catch (err) {
      throw new ConfigError(`OAuth state cannot be used: ${(err as Error).message}`);
    }
    if (!ready) {
      log(
        'OAuth sign-in is not set up yet. Run `icloud-mcp http oauth setup-code` and open ' +
          `${service.issuer}/oauth/setup`,
      );
    }
    if (oauthSettings.approvals) {
      approvals = createApprovalStore({
        publicUrl: service.issuer,
        now,
        available: () => {
          try {
            return service.ownerReady();
          } catch {
            // Fail closed: with a broken state the call waits for a page nobody can use yet.
            return true;
          }
        },
        record: ({ step, client, tool, account: alias, ref }) =>
          record({
            event: 'approval',
            client,
            account: alias,
            tool,
            result: step === 'created' || step === 'approved' ? 'ok' : 'refused',
            detail: `${step} ref ${ref}`,
          }),
      });
    }
    const routes = createOAuthRoutes({
      service,
      ...(approvals ? { approvals } : {}),
      httpPath: httpSettings.path,
      profile: oauthSettings.profile,
      now,
      record: (event, result, detail) =>
        record({ event, result, ...(detail !== undefined ? { detail } : {}) }),
      log,
      apiAllowed: (address) => apiAllowed(address),
    });
    oauth = { service, routes, profile: oauthSettings.profile };
  }
  const trustedProxies = new Set(httpSettings.trustedProxies.map(normalizeAddress));
  /*
   * http.oauth.apiNetworks: OAuth access tokens on the MCP path and the token
   * endpoint only from these networks. The pages are left out, the owner's
   * browser opens them from anywhere.
   */
  const apiNetworks: Network[] = (oauthSettings?.apiNetworks ?? [])
    .map((entry) => parseCidr(entry))
    .filter((n): n is Network => n !== undefined);
  const apiAllowed = (address: string): boolean =>
    apiNetworks.length === 0 || apiNetworks.some((n) => networkContains(n, address));

  /*
   * Upload links, src/server/uploads/: with a public URL for the links and a
   * state directory. The route has its own failure counter, so unknown links
   * do not block static tokens and failed logins do not block upload links.
   */
  const uploadsUrl = httpSettings.uploads.publicUrl ?? oauthSettings?.publicUrl;
  let uploads: { store: UploadStore; route: UploadRoute; publicUrl: string } | undefined;
  if (uploadsUrl !== undefined && options.uploadStateDir !== undefined) {
    const store = createUploadStore({
      dir: options.uploadStateDir,
      settings: httpSettings.uploads,
      maxUploadBytes: settings.attachments.maxUploadBytes,
      now,
      log,
    });
    const route = createUploadRoute({
      store,
      failures: createAuthFailureLimiter(now, {
        limit: UPLOAD_FAILURE_LIMIT,
        windowMs: UPLOAD_FAILURE_WINDOW_MS,
        blockMs: UPLOAD_BLOCK_MS,
      }),
      record: (result, detail) => record({ event: 'upload', result, detail }),
      log,
    });
    uploads = { store, route, publicUrl: uploadsUrl };
  }

  /*
   * Download links, src/server/downloads/: with a public URL. The settings
   * are fixed while the process runs, a grant can be revoked and a token can
   * expire at any time.
   */
  const principalActive = ({ owner }: DownloadLink['principal']): boolean => {
    const grantId = /^oauth:(.+)$/.exec(owner)?.[1];
    if (grantId !== undefined) return oauth?.service.grantActive(grantId) === true;
    const entry = entries.find((e) => tokenOwner(e) === owner);
    return entry !== undefined && !tokenExpired(entry.expires, now());
  };
  const loadDownload = async (link: DownloadLink): Promise<Buffer> => {
    if (!principalActive(link.principal)) throw new DownloadDenied('principal');
    const policy = createPolicy(settings, link.principal.profile);
    if (
      !policy.allowsAccount(link.account) ||
      !policy.canReadMailbox(link.account, link.ref.mailbox) ||
      !selectTools(tools, settings, policy).some((t) => t.name === 'icloud_attachment_link')
    ) {
      throw new DownloadDenied('policy');
    }
    const mail = await (await accounts.get(link.account)).imap();
    const { maxDownloadBytes } = settings.attachments;
    const part = await mail.fetchPart(link.ref, link.partId, { maxBytes: maxDownloadBytes });
    // Reading can take a while, a grant revoked meanwhile gets nothing.
    if (!principalActive(link.principal)) throw new DownloadDenied('principal');
    return part.content;
  };
  let downloads: { store: DownloadStore; route: DownloadRoute; publicUrl: string } | undefined;
  if (uploadsUrl !== undefined) {
    const recordDownload = (
      result: 'ok' | 'refused' | 'error',
      detail: string,
      link?: DownloadLink,
    ): void =>
      record({
        event: 'download',
        ...(link ? { client: link.principal.name, account: link.account } : {}),
        result,
        detail,
      });
    const store = createDownloadStore({
      now,
      issued: (link) => recordDownload('ok', `created ${link.id}`, link),
    });
    const route = createDownloadRoute({
      store,
      failures: createAuthFailureLimiter(now, {
        limit: UPLOAD_FAILURE_LIMIT,
        windowMs: UPLOAD_FAILURE_WINDOW_MS,
        blockMs: UPLOAD_BLOCK_MS,
      }),
      load: loadDownload,
      record: recordDownload,
      log,
    });
    downloads = { store, route, publicUrl: uploadsUrl };
  }

  const tlsFiles = httpSettings.tls ? await loadTlsFiles(httpSettings.tls) : undefined;
  const allowedOrigins = new Set(httpSettings.allowedOrigins.map(normalizeOrigin));
  // The pages of the OAuth server post to their own origin.
  if (oauth) allowedOrigins.add(normalizeOrigin(oauth.service.issuer));
  const outboundLimiter = createSlidingWindowLimiter(settings.safety.outbound.maxPerHour);
  const failures = createAuthFailureLimiter(now);
  // Failures that do not count are still recorded, at most this often per address.
  const quietRecords = createRequestLimiter(AUTH_FAILURE_LIMIT, AUTH_FAILURE_WINDOW_MS, now);
  const sessions = new Map<string, Session>();
  // Per token name, never removed: the content stays in the client's model context. With a
  // store it also outlives the process, for 24 hours after the last third party content.
  const untrustedByClient = new Map<string, UntrustedMark>();
  const store = options.untrustedStore;
  const untrustedMarkOf = (client: string): UntrustedMark => {
    let mark = untrustedByClient.get(client);
    if (!mark) {
      mark = createUntrustedMark(store ? { store, client } : undefined);
      untrustedByClient.set(client, mark);
    }
    return mark;
  };

  /** The name the approval page shows for a principal: the OAuth client, or the static token. */
  const clientLabel = (token: Principal): string => {
    try {
      const grant = oauth?.service.listGrants().find((g) => `oauth:${g.id}` === token.name);
      return grant?.clientName ?? token.name;
    } catch {
      return token.name;
    }
  };

  const serverFor = (
    token: Principal,
    state: Pick<PrincipalState, 'binder' | 'approvals'>,
    safety: SafetySession,
    singleRequest: boolean,
  ): McpServer =>
    createServer({
      settings,
      accounts,
      tools,
      log,
      policy: createPolicy(settings, token.profile),
      session: safety,
      audit,
      outboundLimiter,
      transport: 'http',
      client: token.name,
      binder: state.binder,
      singleRequest,
      ...(state.approvals ? { approvals: state.approvals } : {}),
      ...(uploads ? { uploads: uploads.store.accessFor(token.owner, uploads.publicUrl) } : {}),
      ...(downloads ? { downloads: downloads.store.accessFor(token, downloads.publicUrl) } : {}),
    });

  // Never removed, like the marks: a new principal needs a new token or a consent of the owner.
  const principalStates = new Map<string, PrincipalState>();
  const stateOf = (token: Principal): PrincipalState => {
    const existing = principalStates.get(token.owner);
    if (existing) return existing;
    const shared = {
      binder: createConfirmBinder(),
      ...(approvals
        ? {
            approvals: approvals.accessFor({
              owner: token.owner,
              name: token.name,
              label: () => clientLabel(token),
            }),
          }
        : {}),
    };
    const safety = createSafetySession(untrustedMarkOf(token.mark));
    const state: PrincipalState = {
      ...shared,
      safety,
      handler: createMcpHandler(() => serverFor(token, shared, safety, true), {
        legacy: 'reject',
        maxRequestBodySize: MAX_BODY_BYTES,
        // The message can quote the request, so it is escaped and cut.
        onerror: (err) =>
          log(`http: request refused: ${printableAscii(redactSecrets(err.message)).slice(0, 200)}`),
      }),
      active: 0,
    };
    principalStates.set(token.owner, state);
    return state;
  };

  /** Answers one request of protocol 2026-07-28. A client that goes away aborts the call. */
  const serveSingle = async (
    token: Principal,
    webRequest: Request,
    parsedBody: unknown,
    res: ServerResponse,
  ): Promise<void> => {
    const state = stateOf(token);
    if (state.active >= MAX_REQUESTS_PER_PRINCIPAL) {
      sendError(
        res,
        429,
        -32000,
        `Too many requests at once: at most ${MAX_REQUESTS_PER_PRINCIPAL} per client`,
        { 'Retry-After': '1' },
      );
      return;
    }
    state.active++;
    const gone = new AbortController();
    const onClose = (): void => gone.abort();
    res.once('close', onClose);
    try {
      const request = new Request(webRequest, { signal: gone.signal });
      await writeWebResponse(res, await state.handler.fetch(request, { parsedBody }));
    } finally {
      res.off('close', onClose);
      state.active--;
    }
  };

  let pendingSessions = 0;
  const pendingByToken = new Map<string, number>();
  /*
   * With more than one token no token may hold more than half of
   * http.maxSessions (at least one), so one client, or a leaked token, cannot
   * take every session and lock the others out.
   */
  const principals = entries.length + (oauth ? 1 : 0);
  const perTokenSessions =
    principals > 1
      ? Math.max(1, Math.floor(httpSettings.maxSessions / 2))
      : httpSettings.maxSessions;
  const sessionsOfToken = (name: string): number => {
    let n = pendingByToken.get(name) ?? 0;
    for (const s of sessions.values()) if (s.token === name) n++;
    return n;
  };
  let stopping = false;
  let hostAllowed: (host: string | undefined) => boolean = () => false;

  const closeSession = async (session: Session): Promise<void> => {
    if (session.closed) return;
    session.closed = true;
    sessions.delete(session.id);
    try {
      await session.server.close();
    } catch (err) {
      log(`http: closing session failed: ${redactSecrets((err as Error).message)}`);
    }
  };

  const challenge = oauth
    ? `Bearer realm="icloud-mcp", resource_metadata="${oauth.routes.resourceMetadataUrl}"`
    : 'Bearer realm="icloud-mcp"';

  /**
   * A refusal that does not count as a failed login: no token (the first
   * step of OAuth discovery), an unknown or expired OAuth access token, an
   * OAuth token from outside http.oauth.apiNetworks.
   */
  const authRefused = (
    res: ServerResponse,
    address: string,
    reason: 'missing' | 'unknown-oauth-token' | 'expired' | 'network',
  ): void => {
    if (reason !== 'expired' && quietRecords.hit(addressKey(address)) === 0) {
      record({
        event: 'http_auth_failed',
        result: 'refused',
        detail: `remote ${address} reason ${reason}`,
      });
    }
    if (reason === 'network') {
      sendError(res, 403, -32001, 'Forbidden: OAuth tokens are not accepted from this network');
      return;
    }
    if (reason === 'missing') {
      sendError(res, 401, -32001, 'Unauthorized: send Authorization: Bearer <token>', {
        'WWW-Authenticate': challenge,
      });
      return;
    }
    // An expired OAuth access token is the normal signal to refresh, not a guess.
    sendError(
      res,
      401,
      -32001,
      reason === 'expired'
        ? 'Unauthorized: the access token has expired'
        : 'Unauthorized: send Authorization: Bearer <token>',
      { 'WWW-Authenticate': `${challenge}, error="invalid_token"` },
    );
  };

  /** A failed login with a static token: recorded and counted against the address. */
  const authFailed = (
    res: ServerResponse,
    address: string,
    reason: AuthFailure,
    client?: string,
  ): void => {
    record({
      event: 'http_auth_failed',
      ...(client !== undefined ? { client } : {}),
      result: 'refused',
      detail: `remote ${address} reason ${reason}`,
    });
    const blocked = failures.fail(addressKey(address));
    log(`http: authentication failed from ${address} (${reason})`);
    if (blocked) {
      record({
        event: 'http_auth_failed',
        result: 'refused',
        detail: `remote ${address} reason blocked-for-${AUTH_BLOCK_MS / 60_000}-minutes`,
      });
      log(
        `http: ${address} is blocked for ${AUTH_BLOCK_MS / 60_000} minutes after ${AUTH_FAILURE_LIMIT} failed logins`,
      );
    }
    if (reason === 'session-token') {
      // Same answer as for an unknown session, so a guessed id does not confirm that it exists.
      sendError(res, 404, -32001, 'Session not found');
      return;
    }
    sendError(res, 401, -32001, 'Unauthorized: send Authorization: Bearer <token>', {
      'WWW-Authenticate': `${challenge}, error="invalid_token"`,
    });
  };

  let oauthStateBroken = false;

  /**
   * The principal of the request, or undefined after answering the failure.
   * OAuth access tokens are checked before the blocklist, static tokens
   * after it.
   */
  const authenticate = (
    req: IncomingMessage,
    res: ServerResponse,
    address: string,
  ): Principal | undefined => {
    const header = req.headers.authorization;
    if (header === undefined || header === '') {
      authRefused(res, address, 'missing');
      return undefined;
    }
    const match = /^Bearer +(\S+)$/i.exec(header);
    const token = match?.[1];
    if (token !== undefined && oauth && ACCESS_TOKEN_PATTERN.test(token)) {
      if (!apiAllowed(address)) {
        authRefused(res, address, 'network');
        return undefined;
      }
      let check;
      try {
        check = oauth.service.checkAccess(token);
        oauthStateBroken = false;
      } catch (err) {
        // Fail closed: without a readable state no OAuth token is accepted.
        if (!oauthStateBroken) {
          log(
            `http: OAuth state cannot be read, OAuth tokens are refused: ${(err as Error).message}`,
          );
        }
        oauthStateBroken = true;
        check = { ok: false as const, known: false };
      }
      if (check.ok) {
        return {
          name: `oauth:${check.grantId}`,
          profile: oauth.profile,
          mark: OAUTH_MARK,
          owner: `oauth:${check.grantId}`,
        };
      }
      authRefused(res, address, check.known ? 'expired' : 'unknown-oauth-token');
      return undefined;
    }
    const blockedMs = failures.blockedFor(addressKey(address));
    if (blockedMs > 0) {
      sendError(res, 429, -32000, 'Too many failed logins from this address, try again later', {
        'Retry-After': String(Math.ceil(blockedMs / 1000)),
      });
      return undefined;
    }
    if (token === undefined || !TOKEN_PATTERN.test(token)) {
      authFailed(res, address, 'malformed');
      return undefined;
    }
    const entry = matchToken(entries, token);
    if (!entry) {
      authFailed(res, address, 'unknown-token');
      return undefined;
    }
    if (tokenExpired(entry.expires, now())) {
      authFailed(res, address, 'expired', entry.name);
      return undefined;
    }
    return {
      name: entry.name,
      profile: entry.profile,
      mark: entry.name,
      owner: tokenOwner(entry),
    };
  };

  const newSession = async (
    token: Principal,
    webRequest: Request,
    parsedBody: unknown,
  ): Promise<{ response: Response; session?: Session }> => {
    const safety = createSafetySession(untrustedMarkOf(token.mark));
    const server = serverFor(token, stateOf(token), safety, false);
    let session: Session | undefined;
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      maxRequestBodySize: MAX_BODY_BYTES,
      onsessioninitialized: (id) => {
        session = {
          id,
          token: token.name,
          server,
          transport,
          active: 1,
          lastSeen: now(),
          closed: false,
        };
        sessions.set(id, session);
      },
      // A DELETE closes the transport, transport.onclose below removes the session.
    });
    transport.onclose = () => {
      if (session) {
        session.closed = true;
        sessions.delete(session.id);
      }
    };
    await server.connect(transport);
    const response = await transport.handleRequest(webRequest, { parsedBody });
    if (!session) await server.close();
    return session ? { response, session } : { response };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const address = clientAddressOf(req, trustedProxies);
    if (!hostAllowed(req.headers.host)) {
      sendError(res, 403, -32000, 'Forbidden: Host header not allowed');
      return;
    }
    let target: URL;
    try {
      target = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendError(res, 400, -32000, 'Bad request');
      return;
    }
    const origin = req.headers.origin;
    if (
      origin !== undefined &&
      !allowedOrigins.has(normalizeOrigin(origin)) &&
      // Metadata, registration, token and revocation carry no cookie or other ambient credential,
      // a client backend may call them with its own Origin.
      !oauth?.routes.originFree(target.pathname)
    ) {
      sendError(res, 403, -32000, 'Forbidden: Origin not allowed');
      return;
    }
    if (stopping) {
      sendError(res, 503, -32000, 'Server is shutting down', { Connection: 'close' });
      return;
    }
    // Upload links, before the MCP path and its 1 MiB body limit (src/server/uploads/route.ts).
    if (uploads?.route.handles(target.pathname)) {
      await uploads.route.handle(req, res, target.pathname, address);
      return;
    }
    if (downloads?.route.handles(target.pathname)) {
      await downloads.route.handle(req, res, target.pathname, address);
      return;
    }
    // The OAuth paths have their own limits (src/server/oauth/routes.ts).
    if (oauth?.routes.handles(target.pathname)) {
      await oauth.routes.handle(req, res, target, address);
      return;
    }
    if (target.pathname !== httpSettings.path) {
      sendError(res, 404, -32000, 'Not found');
      return;
    }
    const method = req.method ?? '';
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      sendError(res, 405, -32000, 'Method not allowed', { Allow: 'GET, POST, DELETE' });
      return;
    }

    const token = authenticate(req, res, address);
    if (!token) return;

    const sessionHeader = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
    let session: Session | undefined;
    if (sessionId !== undefined) {
      session = sessions.get(sessionId);
      if (!session || session.closed) {
        sendError(res, 404, -32001, 'Session not found');
        return;
      }
      if (session.token !== token.name) {
        authFailed(res, address, 'session-token', token.name);
        return;
      }
    }

    let body: Buffer | undefined;
    let parsed: unknown;
    if (method === 'POST') {
      body = await readBody(req);
      if (body === undefined) {
        refuseBody(req, res);
        return;
      }
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        sendError(res, 400, -32700, 'Parse error: Invalid JSON');
        return;
      }
    }
    const scheme = tlsFiles ? 'https' : 'http';
    // Rebuilt from path and query only: an absolute-form request target must not pick the URL.
    const webRequest = toWebRequest(
      req,
      `${scheme}://localhost${target.pathname}${target.search}`,
      body,
    );

    // The SDK's own classification: true for every request that names no 2026-07-28 envelope.
    if (method === 'POST' && !(await isLegacyRequest(webRequest, parsed))) {
      await serveSingle(token, webRequest, parsed, res);
      return;
    }

    if (!session) {
      const isInit =
        method === 'POST' &&
        (Array.isArray(parsed)
          ? parsed.some((m) => isInitializeRequest(m))
          : isInitializeRequest(parsed));
      if (!isInit) {
        sendError(res, 400, -32000, 'Bad Request: Mcp-Session-Id header is required');
        return;
      }
      const full = (): boolean =>
        sessions.size + pendingSessions >= httpSettings.maxSessions ||
        sessionsOfToken(token.name) >= perTokenSessions;
      if (full()) await sweepIdleSessions();
      if (sessions.size + pendingSessions >= httpSettings.maxSessions) {
        sendError(res, 503, -32000, 'Too many sessions, close one or try again later', {
          'Retry-After': '60',
        });
        return;
      }
      if (sessionsOfToken(token.name) >= perTokenSessions) {
        sendError(
          res,
          503,
          -32000,
          `Too many sessions for this token: it may hold ${perTokenSessions}, half of http.maxSessions ` +
            'while more than one token is configured. Close one of its sessions or try again later',
          { 'Retry-After': '60' },
        );
        return;
      }
      pendingSessions++;
      pendingByToken.set(token.name, (pendingByToken.get(token.name) ?? 0) + 1);
      let result: { response: Response; session?: Session };
      try {
        result = await newSession(token, webRequest, parsed);
      } finally {
        pendingSessions--;
        const left = (pendingByToken.get(token.name) ?? 1) - 1;
        if (left > 0) pendingByToken.set(token.name, left);
        else pendingByToken.delete(token.name);
      }
      const created = result.session;
      try {
        await writeWebResponse(res, result.response);
      } finally {
        if (created) {
          created.active--;
          created.lastSeen = now();
        }
      }
      return;
    }

    const counts = method !== 'GET';
    if (counts) {
      session.active++;
      session.lastSeen = now();
    }
    try {
      const response = await session.transport.handleRequest(
        webRequest,
        method === 'POST' ? { parsedBody: parsed } : undefined,
      );
      await writeWebResponse(res, response);
    } finally {
      if (counts) {
        session.active--;
        session.lastSeen = now();
      }
    }
  };

  const sweepIdleSessions = async (): Promise<void> => {
    const t = now();
    const idle = [...sessions.values()].filter((s) => s.active <= 0 && t - s.lastSeen >= idleMs);
    await Promise.all(idle.map((s) => closeSession(s)));
  };

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    handle(req, res).catch((err: unknown) => {
      log(
        `http: request failed: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
      );
      sendError(res, 500, -32603, 'Internal server error');
    });
  };
  const server = tlsFiles
    ? https.createServer({ ...tlsFiles, minVersion: 'TLSv1.2' }, listener)
    : http.createServer(listener);
  server.headersTimeout = 30_000;
  server.requestTimeout = 60_000;
  // TLS handshake errors from scanners are not worth a stack trace.
  server.on('tlsClientError', () => undefined);
  server.on('clientError', (_err, socket) => {
    socket.destroy();
  });

  const listenHost = bindHost.replace(/^\[|\]$/g, '');
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, listenHost, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  hostAllowed = createHostCheck({
    bindHost,
    port,
    tls: tlsFiles !== undefined,
    // The public hosts of the OAuth server and the upload and download links, as the tunnel or reverse
    // proxy passes them on.
    allowedHosts: [
      ...httpSettings.allowedHosts,
      ...(oauth ? [new URL(oauth.service.issuer).host] : []),
      ...(downloads ? [new URL(downloads.publicUrl).host] : []),
    ],
  });

  const sweepEvery = options.sweepIntervalMs ?? Math.min(60_000, Math.max(1_000, idleMs / 4));
  const sweeper = setInterval(() => {
    void sweepIdleSessions();
    approvals?.sweep();
    downloads?.store.sweep();
  }, sweepEvery);
  sweeper.unref();
  const sweepUploads = (): void => {
    if (!uploads) return;
    const removed = uploads.store.sweep();
    if (removed.links + removed.uploads + removed.files > 0) {
      record({
        event: 'upload',
        result: 'ok',
        detail: `removed links ${removed.links} uploads ${removed.uploads} files ${removed.files}`,
      });
    }
  };
  sweepUploads();
  const uploadSweeper = uploads
    ? setInterval(sweepUploads, options.uploadSweepIntervalMs ?? 5 * 60_000)
    : undefined;
  uploadSweeper?.unref();

  const scheme = tlsFiles ? 'https' : 'http';
  const url = `${scheme}://${bindHost}:${port}${httpSettings.path}`;
  record({
    event: 'server_start',
    detail: `bind ${bindHost}:${port} tls ${tlsFiles ? 'on' : 'off'}`,
  });
  const warning = insecureBindWarning(bindHost, tlsFiles !== undefined);
  if (warning) {
    log(`warning: ${warning}`);
    record({ event: 'warning', detail: `no TLS on non-loopback address ${bindHost}` });
  }

  let closing: Promise<void> | undefined;
  return {
    url,
    host: bindHost,
    port,
    tls: tlsFiles !== undefined,
    sessionCount: () => sessions.size,
    sweepIdleSessions,
    close() {
      closing ??= (async () => {
        stopping = true;
        clearInterval(sweeper);
        if (uploadSweeper) clearInterval(uploadSweeper);
        const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
        await Promise.all([
          ...[...sessions.values()].map((s) => closeSession(s)),
          ...[...principalStates.values()].map((s) => s.handler.close()),
        ]);
        approvals?.clear();
        downloads?.store.clear();
        server.closeIdleConnections();
        // Streams end when their session closes, anything still open after a grace period is cut.
        const force = setTimeout(() => server.closeAllConnections(), DRAIN_GRACE_MS);
        force.unref();
        await stopped;
        clearTimeout(force);
        record({ event: 'server_stop' });
      })();
      return closing;
    },
  };
}

/**
 * The warning for plain HTTP on an address other machines can reach, or
 * undefined. Tokens and all data then cross the network unencrypted.
 */
export function insecureBindWarning(bindHost: string, tls: boolean): string | undefined {
  if (tls || isLoopbackHost(bindHost)) return undefined;
  return (
    `HTTP without TLS on ${bindHost}, which is not a loopback address. Tokens and iCloud data ` +
    'cross the network unencrypted. Set http.tls.certFile and http.tls.keyFile, or bind to 127.0.0.1.'
  );
}

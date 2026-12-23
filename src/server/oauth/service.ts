import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { OAuthSettings } from '../../config/types.js';
import { hashPassword, verifyAgainstDummy, verifyPassword } from './password.js';
import {
  isLoopbackName,
  matchesRegistered,
  parseRedirectUri,
  redirectAllowed,
  redirectPatterns,
  type RedirectPattern,
} from './redirects.js';
import type { ClientRecord, GrantRecord, OAuthState, OAuthStore } from './store.js';
import { newTotpSecret, verifyTotp } from './totp.js';

/*
 * OAuth 2.1 authorization server for one owner, docs/architecture.md,
 * "OAuth". Authorization code with PKCE S256, refresh tokens with rotation,
 * one protected resource (RFC 8707).
 *
 * Clients: with registration "closed" (the default) only confidential
 * clients exist, created on the setup page or with a client code, and they
 * authenticate with client_secret_post or client_secret_basic. Nobody else
 * can obtain a client, so a link to the consent page cannot be crafted for
 * a client the owner did not create. With registration "open" public
 * clients register themselves (RFC 7591) and use no secret, PKCE protects
 * the code exchange.
 *
 * Codes, client secrets, access and refresh tokens are 32 random bytes with
 * a prefix, stored as SHA-256 only. A refresh token also carries the ID of
 * its grant, see REFRESH_PATTERN. A grant (one consent of the owner for one
 * client) ends when it was not refreshed for refreshIdleDays, or
 * refreshMaxDays after the consent, whichever comes first. A refresh token
 * that was rotated away and comes back means that someone else holds a
 * copy: the whole grant ends. One exception, REFRESH_GRACE_MS: when the
 * answer to a refresh got lost, the client may use the token before once
 * more, see refresh().
 *
 * Token and revocation requests come from the network without any other
 * proof, so they look up their code or token without the lock first and
 * take the lock and write only when it exists (for a refresh token: when
 * its grant exists).
 */

export const CODE_PREFIX = 'icmcp_ac_';
export const ACCESS_PREFIX = 'icmcp_at_';
export const REFRESH_PREFIX = 'icmcp_rt_';
export const CLIENT_SECRET_PREFIX = 'icmcp_cs_';
export const ACCESS_TOKEN_PATTERN = /^icmcp_at_[A-Za-z0-9_-]{43}$/;
const CLIENT_SECRET_PATTERN = /^icmcp_cs_[A-Za-z0-9_-]{43}$/;
const CODE_PATTERN = /^icmcp_ac_[A-Za-z0-9_-]{43}$/;
/**
 * A refresh token is icmcp_rt_, the grant ID, a dot and 32 random bytes.
 * The grant ID makes every refresh token that was ever issued for a grant
 * attributable to it, also after any number of rotations: a well formed
 * token naming a grant that is neither its current nor its previous token
 * is a rotated away copy (or a forgery by someone who saw a token of that
 * grant), and the grant ends. A list of rotated hashes would be bounded, so
 * a thief who rotates past its end would turn the owner's next refresh into
 * an unknown token instead of a detected reuse. The grant ID is no secret
 * beyond the token it is part of, ending the grant needs a token of it.
 */
const REFRESH_PATTERN = /^icmcp_rt_([A-Za-z0-9_-]{22})\.[A-Za-z0-9_-]{43}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/**
 * True for C0 and C1 controls, line and paragraph separators and the bidi
 * controls that can reorder a displayed name.
 */
function unsafeText(text: string): boolean {
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (
      c <= 0x1f ||
      (c >= 0x7f && c <= 0x9f) ||
      c === 0x2028 ||
      c === 0x2029 ||
      c === 0x200e ||
      c === 0x200f ||
      (c >= 0x202a && c <= 0x202e) ||
      (c >= 0x2066 && c <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

export const SCOPE = 'icloud';
export const SCOPES = [SCOPE, 'offline_access'] as const;
export const CODE_TTL_MS = 60_000;
export const SETUP_CODE_TTL_MS = 15 * 60_000;
export const CLIENT_CODE_TTL_MS = 15 * 60_000;
/** How long after a rotation the refresh token before may be used once more. */
export const REFRESH_GRACE_MS = 60_000;
/** Lifetime of the device cookie. */
export const DEVICE_TTL_MS = 365 * 24 * 60 * 60_000;
/** Name of the client the setup page creates with registration "closed". */
export const SETUP_CLIENT_NAME = 'claude.ai';
export const MAX_CLIENTS = 50;
export const MAX_GRANTS = 50;
export const MAX_REDIRECT_URIS = 5;
/**
 * Rotated refresh tokens remembered per grant, so revocation also works with
 * one of them. Reuse detection does not depend on this list, see REFRESH_PATTERN.
 */
export const USED_REFRESH_KEPT = 20;
/** An unused client registration may be replaced after this long when the table is full. */
const CLIENT_EVICT_AFTER_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const SETUP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'unauthorized_client'
  | 'unsupported_grant_type'
  | 'invalid_scope'
  | 'invalid_target'
  | 'invalid_redirect_uri'
  | 'invalid_client_metadata'
  | 'access_denied'
  | 'unsupported_response_type'
  | 'temporarily_unavailable';

export class OAuthError extends Error {
  override name = 'OAuthError';
  constructor(
    readonly code: OAuthErrorCode,
    readonly description: string,
    readonly status = 400,
    /** Fixed text for the audit record, never request data. */
    readonly auditDetail?: string,
  ) {
    super(description);
  }
}

export interface ClientInfo {
  id: string;
  name: string;
  /** Empty for confidential clients, they may use every redirect URI of the allowlist. */
  redirectUris: string[];
  createdAt: number;
  confidential: boolean;
}

/** A confidential client right after its creation, the only moment its secret exists in clear. */
export interface NewClient {
  id: string;
  secret: string;
  name: string;
}

export interface ClientListEntry {
  id: string;
  name: string;
  confidential: boolean;
  createdAt: number;
  grants: number;
}

/** Credentials of a token or revocation request from the Authorization: Basic header. */
export interface BasicCredentials {
  id: string;
  secret: string;
}

export type SetupResult =
  { status: 'ok'; client?: NewClient } | { status: 'code' } | { status: 'totp' };

export type ClientCodeResult =
  | { status: 'ok'; client: NewClient }
  | { status: 'code' }
  | { status: 'login' }
  | { status: 'full' };

export interface AuthorizationRequest {
  client: ClientInfo;
  redirectUri: string;
  redirectUriGiven: boolean;
  codeChallenge: string;
  state: string | undefined;
  resource: string;
  scope: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface GrantInfo {
  id: string;
  clientId: string;
  clientName: string;
  redirectHosts: string[];
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
}

export type AccessCheck = { ok: true; grantId: string } | { ok: false; known: boolean };

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function equalText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function s256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function newSecret(prefix: string): string {
  return prefix + randomBytes(32).toString('base64url');
}

function newId(): string {
  return randomBytes(16).toString('base64url');
}

/** Hash compared against when a client is unknown, so the time does not tell. */
const DUMMY_SECRET_HASH = sha256('icmcp_cs_unknown-client');

/** A name from a registration for display: NFC, no control or bidi characters, at most 100 characters. */
export function cleanClientName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Unnamed client';
  const text = raw.normalize('NFC').trim();
  if (text.length === 0 || text.length > 100 || unsafeText(text)) return 'Unnamed client';
  return text;
}

/** Checks the scope parameter. Empty means the default scope. */
export function checkScope(raw: unknown): string {
  if (raw === undefined || raw === '') return SCOPE;
  if (typeof raw !== 'string' || raw.length > 200) {
    throw new OAuthError('invalid_scope', 'Invalid scope.');
  }
  const parts = raw.split(' ').filter((p) => p.length > 0);
  for (const part of parts) {
    if (!(SCOPES as readonly string[]).includes(part)) {
      throw new OAuthError('invalid_scope', 'Unknown scope.');
    }
  }
  const set = new Set(parts);
  set.add(SCOPE);
  return SCOPES.filter((s) => set.has(s)).join(' ');
}

/** Normalizes a typed setup code: upper case, without spaces and dashes. */
function normalizeSetupCode(raw: string): string {
  return raw.replace(/[\s-]/g, '').toUpperCase();
}

/** A setup code like ABCDE-FGHJK-LMNPQ-RSTUV: 20 characters from 32, 100 bits. */
function newSetupCode(): string {
  const bytes = randomBytes(20);
  let out = '';
  for (const b of bytes) out += SETUP_ALPHABET[b & 31];
  return out.match(/.{5}/g)!.join('-');
}

export interface OAuthServiceOptions {
  settings: OAuthSettings & { publicUrl: string };
  /** http.path, the protected resource is publicUrl plus this path. */
  httpPath: string;
  store: OAuthStore;
  now?: () => number;
}

export type OAuthService = ReturnType<typeof createOAuthService>;

export function createOAuthService(options: OAuthServiceOptions) {
  const { settings, store } = options;
  const now = options.now ?? Date.now;
  const issuer = new URL(settings.publicUrl).origin;
  const resource = `${issuer}${options.httpPath}`;
  const patterns: readonly RedirectPattern[] = redirectPatterns(settings.redirectUris);
  const registrationOpen = settings.registration === 'open';
  const accessMs = settings.accessTokenMinutes * 60_000;
  const idleMs = settings.refreshIdleDays * DAY_MS;
  const maxMs = settings.refreshMaxDays * DAY_MS;

  const grantExpiresAt = (g: GrantRecord): number =>
    Math.min(g.lastUsedAt + idleMs, g.createdAt + maxMs);

  /** Drops what has expired. Runs inside every update. */
  const prune = (state: OAuthState, t: number): void => {
    for (const [hash, code] of Object.entries(state.codes)) {
      if (code.expiresAt <= t) delete state.codes[hash];
    }
    for (const [id, grant] of Object.entries(state.grants)) {
      if (grantExpiresAt(grant) <= t) {
        delete state.grants[id];
        continue;
      }
      for (const [hash, expires] of Object.entries(grant.access)) {
        if (expires <= t) delete grant.access[hash];
      }
    }
    if (state.setup && state.setup.expiresAt <= t) delete state.setup;
    if (state.clientCode && state.clientCode.expiresAt <= t) delete state.clientCode;
  };

  const update = <T>(fn: (state: OAuthState, t: number) => T): T =>
    store.update((state) => {
      const t = now();
      prune(state, t);
      return fn(state, t);
    });

  const clientInfo = (id: string, c: ClientRecord): ClientInfo => ({
    id,
    name: c.name,
    redirectUris: [...c.redirectUris],
    createdAt: c.createdAt,
    confidential: c.secretHash !== undefined,
  });

  /**
   * Whether a client may be used at all: confidential clients always,
   * public ones only while registration is open. A public client left from
   * an earlier open setting is refused once it is closed.
   */
  const clientAllowed = (c: ClientRecord | undefined): c is ClientRecord =>
    c !== undefined && (c.secretHash !== undefined || registrationOpen);

  /** Adds a confidential client to `state`. Undefined when the table is full. */
  const addConfidentialClient = (
    state: OAuthState,
    name: string,
    t: number,
  ): NewClient | undefined => {
    if (Object.keys(state.clients).length >= MAX_CLIENTS) return undefined;
    const id = newId();
    const secret = newSecret(CLIENT_SECRET_PREFIX);
    state.clients[id] = { name, redirectUris: [], createdAt: t, secretHash: sha256(secret) };
    return { id, secret, name };
  };

  /** Hosts of the allowlist, shown for confidential clients. */
  const allowlistHosts = [
    ...new Set(patterns.filter((p) => !isLoopbackName(p.hostname)).map((p) => p.hostname)),
  ].sort();

  const deviceMac = (key: string, payload: string): string =>
    createHmac('sha256', Buffer.from(key, 'hex')).update(`device:${payload}`).digest('base64url');

  /** Names the current device key without giving it away. */
  const epochOf = (deviceKey: string): string => sha256(`icloud-mcp sign-in epoch\n${deviceKey}`);

  /** New access and refresh token for grant `id`, written into it. The refresh token before is replaced. */
  const issueTokens = (id: string, grant: GrantRecord, scope: string, t: number): TokenResponse => {
    const accessExpires = Math.min(t + accessMs, grantExpiresAt(grant));
    const access = newSecret(ACCESS_PREFIX);
    const refresh = newSecret(`${REFRESH_PREFIX}${id}.`);
    grant.access[sha256(access)] = accessExpires;
    grant.accessHash = sha256(access);
    grant.refreshHash = sha256(refresh);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.floor((accessExpires - t) / 1000)),
      refresh_token: refresh,
      scope,
    };
  };

  /**
   * Checks password and TOTP code of the owner and runs `fn` under the
   * lock. Undefined when either is wrong or `fn` answers undefined, the TOTP
   * step is used up only otherwise. The password check runs before the lock
   * (scrypt is slow), the TOTP check and `fn` run under it, so the same TOTP
   * step cannot be used by two requests at once.
   */
  const withSignIn = async <T>(
    password: string,
    totp: string,
    fn: (state: OAuthState, t: number) => T | undefined,
  ): Promise<T | undefined> => {
    const owner = store.read().owner;
    if (!owner) {
      await verifyAgainstDummy(password);
      return undefined;
    }
    const passwordOk = await verifyPassword(password, owner.passwordHash);
    // Runs the same steps for a wrong password as for a right one, so the time does not tell.
    return update((state, t) => {
      const current = state.owner;
      const step =
        current === undefined
          ? undefined
          : verifyTotp(current.totpSecret, totp.trim(), t, current.totpLastStep);
      if (
        !passwordOk ||
        step === undefined ||
        current === undefined ||
        current.passwordHash !== owner.passwordHash
      ) {
        return undefined;
      }
      const result = fn(state, t);
      if (result !== undefined) current.totpLastStep = step;
      return result;
    });
  };

  /** Index of access token hashes per state object, rebuilt when the file changes. */
  const accessIndex = new WeakMap<OAuthState, Map<string, string>>();
  const indexOf = (state: OAuthState): Map<string, string> => {
    let index = accessIndex.get(state);
    if (!index) {
      index = new Map();
      for (const [id, grant] of Object.entries(state.grants)) {
        for (const hash of Object.keys(grant.access)) index.set(hash, id);
      }
      accessIndex.set(state, index);
    }
    return index;
  };

  return {
    issuer,
    resource,

    registrationOpen,

    authorizationServerMetadata() {
      const methods = registrationOpen ? ['none'] : ['client_secret_post', 'client_secret_basic'];
      return {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        ...(registrationOpen ? { registration_endpoint: `${issuer}/oauth/register` } : {}),
        revocation_endpoint: `${issuer}/oauth/revoke`,
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: methods,
        revocation_endpoint_auth_methods_supported: methods,
        scopes_supported: [...SCOPES],
        authorization_response_iss_parameter_supported: true,
      };
    },

    protectedResourceMetadata() {
      return {
        resource,
        authorization_servers: [issuer],
        scopes_supported: [SCOPE],
        bearer_methods_supported: ['header'],
        resource_name: 'iCloud MCP',
      };
    },

    /* ------------------------------------------------------------ setup */

    /** Replaces any earlier setup code. The code is returned once and stored as a hash. */
    createSetupCode(): { code: string; expiresAt: number } {
      const code = newSetupCode();
      return update((state, t) => {
        state.setup = {
          codeHash: sha256(normalizeSetupCode(code)),
          expiresAt: t + SETUP_CODE_TTL_MS,
        };
        return { code, expiresAt: t + SETUP_CODE_TTL_MS };
      });
    },

    /** True when `code` is the current, unexpired setup code. */
    setupCodeValid(code: string): boolean {
      const setup = store.read().setup;
      const hash = sha256(normalizeSetupCode(code));
      return setup !== undefined && setup.expiresAt > now() && equalText(hash, setup.codeHash);
    },

    /**
     * Step one: checks the code, hashes the password and creates a TOTP
     * secret, kept as pending until step two. Undefined when the code is not valid.
     */
    async startSetup(code: string, password: string): Promise<string | undefined> {
      if (!this.setupCodeValid(code)) return undefined;
      const passwordHash = await hashPassword(password);
      const totpSecret = newTotpSecret();
      const hash = sha256(normalizeSetupCode(code));
      return update((state) => {
        if (!state.setup || !equalText(hash, state.setup.codeHash)) return undefined;
        state.setup.pending = { passwordHash, totpSecret };
        return totpSecret;
      });
    },

    /** The pending TOTP secret of a valid setup code, to show the QR code again. */
    pendingSecret(code: string): string | undefined {
      if (!this.setupCodeValid(code)) return undefined;
      return store.read().setup?.pending?.totpSecret;
    },

    /**
     * Step two: a valid TOTP code makes the pending password and secret the
     * owner's. Every grant and code ends, the setup code is used up, and the
     * device cookies of earlier sign-ins stop counting (new key). Earlier
     * confidential clients are removed: a new setup is how the owner takes
     * the server back, and a client secret copied before must not survive
     * it. With registration "closed" a confidential client for claude.ai is
     * created, its secret is in the result and nowhere else.
     */
    finishSetup(code: string, totp: string): SetupResult {
      const hash = sha256(normalizeSetupCode(code));
      const setup = store.read().setup;
      // Without the right code nothing is locked or written.
      if (!setup || !equalText(hash, setup.codeHash) || !setup.pending) return { status: 'code' };
      return update((state, t): SetupResult => {
        const setup = state.setup;
        if (!setup || setup.expiresAt <= t || !equalText(hash, setup.codeHash) || !setup.pending) {
          return { status: 'code' };
        }
        const step = verifyTotp(setup.pending.totpSecret, totp, t, undefined);
        if (step === undefined) return { status: 'totp' };
        state.owner = {
          passwordHash: setup.pending.passwordHash,
          totpSecret: setup.pending.totpSecret,
          totpLastStep: step,
          createdAt: t,
        };
        delete state.setup;
        delete state.clientCode;
        state.grants = {};
        state.codes = {};
        state.deviceKey = randomBytes(32).toString('hex');
        for (const [id, c] of Object.entries(state.clients)) {
          if (c.secretHash !== undefined) delete state.clients[id];
        }
        if (registrationOpen) return { status: 'ok' };
        const client = addConfidentialClient(state, SETUP_CLIENT_NAME, t);
        return client ? { status: 'ok', client } : { status: 'ok' };
      });
    },

    /* ------------------------------------------------------------ client codes */

    /** A one time code for one more confidential client. Replaces an earlier one. */
    createClientCode(): { code: string; expiresAt: number } {
      const code = newSetupCode();
      return update((state, t) => {
        state.clientCode = {
          codeHash: sha256(normalizeSetupCode(code)),
          expiresAt: t + CLIENT_CODE_TTL_MS,
        };
        return { code, expiresAt: t + CLIENT_CODE_TTL_MS };
      });
    },

    clientCodeValid(code: string): boolean {
      const entry = store.read().clientCode;
      const hash = sha256(normalizeSetupCode(code));
      return entry !== undefined && entry.expiresAt > now() && equalText(hash, entry.codeHash);
    },

    /**
     * Checks client code, password and TOTP code of the owner and creates a
     * confidential client. The code is used up only on success. The password
     * check runs before the lock (scrypt is slow), the rest under it.
     */
    async createClientWithCode(
      code: string,
      password: string,
      totp: string,
      rawName: string,
    ): Promise<ClientCodeResult> {
      if (!this.clientCodeValid(code)) return { status: 'code' };
      const owner = store.read().owner;
      if (!owner) {
        await verifyAgainstDummy(password);
        return { status: 'login' };
      }
      const passwordOk = await verifyPassword(password, owner.passwordHash);
      const hash = sha256(normalizeSetupCode(code));
      const name = rawName.trim() === '' ? SETUP_CLIENT_NAME : cleanClientName(rawName);
      return update((state, t): ClientCodeResult => {
        const entry = state.clientCode;
        if (!entry || entry.expiresAt <= t || !equalText(hash, entry.codeHash)) {
          return { status: 'code' };
        }
        const current = state.owner;
        const step =
          current === undefined
            ? undefined
            : verifyTotp(current.totpSecret, totp.trim(), t, current.totpLastStep);
        if (
          !passwordOk ||
          step === undefined ||
          current === undefined ||
          current.passwordHash !== owner.passwordHash
        ) {
          return { status: 'login' };
        }
        const client = addConfidentialClient(state, name, t);
        if (!client) return { status: 'full' };
        current.totpLastStep = step;
        delete state.clientCode;
        return { status: 'ok', client };
      });
    },

    /* ------------------------------------------------------------ device cookie */

    /**
     * A signed value for the device cookie: issue time, nonce and an HMAC
     * with the key in the state. The key is created when it is missing.
     */
    deviceToken(): string {
      let key = store.read().deviceKey;
      key ??= update((state) => (state.deviceKey ??= randomBytes(32).toString('hex')));
      const payload = `${now()}.${randomBytes(16).toString('base64url')}`;
      return `${payload}.${deviceMac(key, payload)}`;
    },

    /** True for a device cookie value signed with the current key and not older than DEVICE_TTL_MS. */
    deviceTokenValid(value: string | undefined): boolean {
      if (value === undefined) return false;
      const match = /^([0-9]{1,15})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(value);
      if (!match) return false;
      const key = store.read().deviceKey;
      if (key === undefined) return false;
      const issued = Number(match[1]);
      const t = now();
      if (issued > t + 60_000 || t - issued > DEVICE_TTL_MS) return false;
      return equalText(deviceMac(key, `${match[1]}.${match[2]}`), match[3]!);
    },

    ownerReady(): boolean {
      return store.read().owner !== undefined;
    },

    /* ------------------------------------------------------------ registration */

    /** Dynamic client registration (RFC 7591), public clients only, with registration "open". */
    register(raw: unknown): ClientInfo {
      if (!registrationOpen) {
        throw new OAuthError(
          'invalid_request',
          'Registration is closed.',
          403,
          'registration closed',
        );
      }
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new OAuthError('invalid_client_metadata', 'Expected a JSON object.');
      }
      const m = raw as Record<string, unknown>;
      const uris = m.redirect_uris;
      if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
        throw new OAuthError(
          'invalid_redirect_uri',
          `redirect_uris must hold 1 to ${MAX_REDIRECT_URIS} URIs.`,
        );
      }
      const list: string[] = [];
      for (const uri of uris) {
        if (typeof uri !== 'string' || !redirectAllowed(patterns, uri)) {
          throw new OAuthError(
            'invalid_redirect_uri',
            'This redirect URI is not allowed by the server.',
            400,
            'redirect uri not allowed',
          );
        }
        if (!list.includes(uri)) list.push(uri);
      }
      const grantTypes = m.grant_types;
      if (
        grantTypes !== undefined &&
        (!Array.isArray(grantTypes) ||
          grantTypes.some((g) => g !== 'authorization_code' && g !== 'refresh_token'))
      ) {
        throw new OAuthError(
          'invalid_client_metadata',
          'Only authorization_code and refresh_token are supported.',
        );
      }
      const responseTypes = m.response_types;
      if (
        responseTypes !== undefined &&
        (!Array.isArray(responseTypes) || responseTypes.some((r) => r !== 'code'))
      ) {
        throw new OAuthError('invalid_client_metadata', 'Only response_type code is supported.');
      }
      if (m.scope !== undefined) checkScope(m.scope);
      // token_endpoint_auth_method is always none (RFC 7591 lets the server replace values).
      // There are no client secrets, PKCE protects the code exchange.
      const name = cleanClientName(m.client_name);
      return update((state, t) => {
        const ids = Object.keys(state.clients);
        if (ids.length >= MAX_CLIENTS) {
          const used = new Set<string>([
            ...Object.values(state.grants).map((g) => g.clientId),
            ...Object.values(state.codes).map((c) => c.clientId),
          ]);
          const evictable = ids
            .filter(
              (id) => !used.has(id) && t - state.clients[id]!.createdAt >= CLIENT_EVICT_AFTER_MS,
            )
            .sort((a, b) => state.clients[a]!.createdAt - state.clients[b]!.createdAt);
          const oldest = evictable[0];
          if (oldest === undefined) {
            throw new OAuthError(
              'temporarily_unavailable',
              'Too many clients are registered. Try again later.',
              503,
              'client table full',
            );
          }
          delete state.clients[oldest];
        }
        const id = newId();
        state.clients[id] = { name, redirectUris: list, createdAt: t };
        return clientInfo(id, state.clients[id]);
      });
    },

    /** A client that may be used now, see clientAllowed. */
    client(id: unknown): ClientInfo | undefined {
      if (typeof id !== 'string' || !CLIENT_ID_PATTERN.test(id)) return undefined;
      const c = store.read().clients[id];
      return clientAllowed(c) ? clientInfo(id, c) : undefined;
    },

    /**
     * Client authentication at the token and revocation endpoint (RFC 6749,
     * section 2.3.1): client_secret_basic, client_secret_post, or for public
     * clients with registration "open" the client_id alone. Reads without
     * the lock. Throws invalid_client (401) or invalid_request.
     */
    authenticateClient(p: Record<string, string>, basic?: BasicCredentials): ClientInfo {
      if (basic && p.client_secret !== undefined) {
        throw new OAuthError('invalid_request', 'Use one client authentication method only.');
      }
      if (basic && p.client_id !== undefined && p.client_id !== basic.id) {
        throw new OAuthError('invalid_client', 'Client authentication failed.');
      }
      const id = basic?.id ?? p.client_id;
      const secret = basic?.secret ?? p.client_secret;
      const record =
        id !== undefined && CLIENT_ID_PATTERN.test(id) ? store.read().clients[id] : undefined;
      const fail = (detail: string) =>
        new OAuthError('invalid_client', 'Client authentication failed.', 401, detail);
      if (secret !== undefined || record?.secretHash !== undefined) {
        // Always one comparison, also for an unknown client, so the time does not tell.
        const given = secret !== undefined && CLIENT_SECRET_PATTERN.test(secret) ? secret : '';
        const ok = equalText(sha256(given), record?.secretHash ?? DUMMY_SECRET_HASH);
        if (!ok || record?.secretHash === undefined) throw fail('client authentication failed');
        return clientInfo(id!, record);
      }
      if (!record || !clientAllowed(record)) throw fail('unknown client');
      return clientInfo(id!, record);
    },

    /* ------------------------------------------------------------ authorization */

    /**
     * Checks client_id and redirect_uri. When this fails the server must not
     * redirect, the answer is an error page.
     */
    checkClientAndRedirect(q: Record<string, string>): {
      client: ClientInfo;
      redirectUri: string;
      given: boolean;
    } {
      const client = this.client(q.client_id);
      if (!client) throw new OAuthError('invalid_client', 'Unknown client.');
      const requested = q.redirect_uri;
      if (requested === undefined) {
        const only = client.redirectUris[0];
        if (client.redirectUris.length !== 1 || only === undefined) {
          throw new OAuthError('invalid_request', 'redirect_uri is missing.');
        }
        return { client, redirectUri: only, given: false };
      }
      // A confidential client has no own list, the allowlist of the settings is its list.
      if (
        parseRedirectUri(requested) === undefined ||
        !redirectAllowed(patterns, requested) ||
        (!client.confidential && !client.redirectUris.some((r) => matchesRegistered(r, requested)))
      ) {
        throw new OAuthError(
          'invalid_request',
          'The redirect_uri is not registered for this client.',
        );
      }
      return { client, redirectUri: requested, given: true };
    },

    /** The remaining parameters, after client and redirect are known. Errors go back to the client. */
    checkRequest(
      q: Record<string, string>,
      base: { client: ClientInfo; redirectUri: string; given: boolean },
    ): AuthorizationRequest {
      if (q.response_type !== 'code') {
        throw new OAuthError('unsupported_response_type', 'Only response_type=code is supported.');
      }
      const challenge = q.code_challenge;
      if (challenge === undefined || !CHALLENGE_PATTERN.test(challenge)) {
        throw new OAuthError(
          'invalid_request',
          'PKCE is required: code_challenge is missing or invalid.',
        );
      }
      if (q.code_challenge_method !== 'S256') {
        throw new OAuthError(
          'invalid_request',
          'PKCE is required with code_challenge_method=S256.',
        );
      }
      const state = q.state;
      if (state !== undefined && (state.length > 1024 || unsafeText(state))) {
        throw new OAuthError('invalid_request', 'state is invalid.');
      }
      return {
        client: base.client,
        redirectUri: base.redirectUri,
        redirectUriGiven: base.given,
        codeChallenge: challenge,
        state,
        resource: this.checkResource(q.resource),
        scope: checkScope(q.scope),
      };
    },

    /** RFC 8707: there is one protected resource. Absent means it, anything else is refused. */
    checkResource(raw: string | undefined): string {
      if (raw === undefined) return resource;
      if (raw !== resource) throw new OAuthError('invalid_target', 'Unknown resource.');
      return raw;
    },

    /**
     * Checks password and TOTP code of the owner and issues an authorization
     * code for `a`. Undefined when either is wrong, without saying which.
     */
    loginAndIssueCode(
      a: AuthorizationRequest,
      password: string,
      totp: string,
    ): Promise<string | undefined> {
      const code = newSecret(CODE_PREFIX);
      return withSignIn(password, totp, (state, t) => {
        if (!clientAllowed(state.clients[a.client.id])) return undefined;
        state.codes[sha256(code)] = {
          clientId: a.client.id,
          redirectUri: a.redirectUri,
          redirectUriGiven: a.redirectUriGiven,
          challenge: a.codeChallenge,
          resource: a.resource,
          scope: a.scope,
          expiresAt: t + CODE_TTL_MS,
        };
        return code;
      });
    },

    /**
     * Checks password and TOTP code of the owner for the approval page.
     * Answers the sign-in epoch the new page session belongs to, undefined
     * when either is wrong.
     */
    signIn(password: string, totp: string): Promise<string | undefined> {
      return withSignIn(password, totp, (state) =>
        epochOf((state.deviceKey ??= randomBytes(32).toString('hex'))),
      );
    },

    /**
     * Changes with every setup and with revokeAll, like the device cookie.
     * A page session of an earlier epoch is over.
     */
    signInEpoch(): string | undefined {
      const key = store.read().deviceKey;
      return key === undefined ? undefined : epochOf(key);
    },

    /* ------------------------------------------------------------ tokens */

    /** grant_type=authorization_code. `basic` holds the credentials of an Authorization: Basic header. */
    exchangeCode(p: Record<string, string>, basic?: BasicCredentials): TokenResponse {
      const code = p.code;
      const verifier = p.code_verifier;
      if (code === undefined || !CODE_PATTERN.test(code)) {
        throw new OAuthError('invalid_grant', 'The code is invalid.');
      }
      if (verifier === undefined || !VERIFIER_PATTERN.test(verifier)) {
        throw new OAuthError('invalid_request', 'code_verifier is missing or invalid.');
      }
      const client = this.authenticateClient(p, basic);
      const hash = sha256(code);
      // An unknown code is refused without taking the lock or writing.
      if (!(hash in store.read().codes)) {
        throw new OAuthError('invalid_grant', 'The code is invalid or expired.');
      }
      const consumed = update((state) => {
        // Single use: the code is gone after the first attempt, also when a check below fails.
        const record = state.codes[hash];
        delete state.codes[hash];
        return record;
      });
      if (!consumed) throw new OAuthError('invalid_grant', 'The code is invalid or expired.');
      if (client.id !== consumed.clientId) {
        throw new OAuthError('invalid_grant', 'The code belongs to another client.');
      }
      const redirect = p.redirect_uri;
      if (
        (consumed.redirectUriGiven || redirect !== undefined) &&
        redirect !== consumed.redirectUri
      ) {
        throw new OAuthError('invalid_grant', 'redirect_uri does not match.');
      }
      if (!equalText(s256(verifier), consumed.challenge)) {
        throw new OAuthError(
          'invalid_grant',
          'code_verifier does not match.',
          400,
          'pkce mismatch',
        );
      }
      if (p.resource !== undefined && p.resource !== consumed.resource) {
        throw new OAuthError('invalid_target', 'resource does not match.');
      }
      return update((state, t) => {
        if (!state.owner || !clientAllowed(state.clients[consumed.clientId])) {
          throw new OAuthError('invalid_grant', 'The code is invalid or expired.');
        }
        if (Object.keys(state.grants).length >= MAX_GRANTS) {
          throw new OAuthError(
            'temporarily_unavailable',
            `There are already ${MAX_GRANTS} grants. Revoke old ones with icloud-mcp http oauth revoke.`,
            503,
            'grant table full',
          );
        }
        const id = newId();
        const grant: GrantRecord = {
          clientId: consumed.clientId,
          resource: consumed.resource,
          scope: consumed.scope,
          createdAt: t,
          lastUsedAt: t,
          refreshHash: '',
          usedRefresh: [],
          access: {},
        };
        const response = issueTokens(id, grant, grant.scope, t);
        state.grants[id] = grant;
        return response;
      });
    },

    /** grant_type=refresh_token, see refreshWithInfo. */
    refresh(p: Record<string, string>, basic?: BasicCredentials): TokenResponse {
      return this.refreshWithInfo(p, basic).response;
    },

    /**
     * grant_type=refresh_token with rotation and reuse detection.
     *
     * Grace for a lost answer: a scheduled task whose refresh reached the
     * server but whose answer got lost still holds the token before. That
     * token is accepted once more when the rotation is at most
     * REFRESH_GRACE_MS ago, the client is the same and the new refresh token
     * was not used yet. The pair issued by the rotation is then ended (its
     * refresh token counts as rotated away) and a new pair issued. Any other
     * reuse of a rotated token ends the grant, also one rotated away long
     * ago, see REFRESH_PATTERN. `grace` tells the caller to record the case.
     */
    refreshWithInfo(
      p: Record<string, string>,
      basic?: BasicCredentials,
    ): { response: TokenResponse; grace: boolean } {
      const token = p.refresh_token;
      const parsed = token === undefined ? null : REFRESH_PATTERN.exec(token);
      if (token === undefined || !parsed) {
        throw new OAuthError('invalid_grant', 'The refresh token is invalid.');
      }
      const client = this.authenticateClient(p, basic);
      const hash = sha256(token);
      const grantId = parsed[1]!;
      type Match = { id: string; kind: 'current' | 'previous' | 'reused' };
      // Every token naming an existing grant belongs to it, see REFRESH_PATTERN.
      const find = (state: OAuthState): Match | undefined => {
        if (!Object.hasOwn(state.grants, grantId)) return undefined;
        const g = state.grants[grantId]!;
        if (equalText(g.refreshHash, hash)) return { id: grantId, kind: 'current' };
        if (g.prevRefreshHash !== undefined && equalText(g.prevRefreshHash, hash)) {
          return { id: grantId, kind: 'previous' };
        }
        return { id: grantId, kind: 'reused' };
      };
      const invalid = () => new OAuthError('invalid_grant', 'The refresh token is invalid.');
      // A token of no existing grant is refused without taking the lock or writing.
      if (!find(store.read())) throw invalid();
      const outcome = update(
        (state, t): { error: OAuthError } | { response: TokenResponse; grace: boolean } => {
          const match = find(state);
          const grant = match ? state.grants[match.id] : undefined;
          if (!match || !grant) return { error: invalid() };
          if (client.id !== grant.clientId) {
            return {
              error: new OAuthError(
                'invalid_grant',
                'The refresh token belongs to another client.',
              ),
            };
          }
          const grace =
            match.kind === 'previous' &&
            grant.graceUsed !== true &&
            grant.rotatedAt !== undefined &&
            t - grant.rotatedAt <= REFRESH_GRACE_MS;
          if (match.kind !== 'current' && !grace) {
            // Someone else holds a copy of a rotated token: the whole grant ends.
            delete state.grants[match.id];
            return {
              error: new OAuthError(
                'invalid_grant',
                'The refresh token is invalid.',
                400,
                'refresh token reuse, grant revoked',
              ),
            };
          }
          if (p.resource !== undefined && p.resource !== grant.resource) {
            return { error: new OAuthError('invalid_target', 'resource does not match.') };
          }
          let scope = grant.scope;
          if (p.scope !== undefined) {
            const wanted = checkScope(p.scope).split(' ');
            const granted = grant.scope.split(' ');
            if (wanted.some((s) => !granted.includes(s))) {
              return { error: new OAuthError('invalid_scope', 'More than the granted scope.') };
            }
            scope = wanted.join(' ');
          }
          if (!state.owner) return { error: invalid() };
          grant.lastUsedAt = t;
          // The current refresh token is rotated away in both cases, its return ends the grant.
          grant.usedRefresh = [...grant.usedRefresh, grant.refreshHash].slice(-USED_REFRESH_KEPT);
          if (grace) {
            // The pair of the rotation never reached the client, or a copy did: end it.
            if (grant.accessHash !== undefined) delete grant.access[grant.accessHash];
            grant.graceUsed = true;
          } else {
            grant.prevRefreshHash = grant.refreshHash;
            grant.rotatedAt = t;
            grant.graceUsed = false;
          }
          return { response: issueTokens(match.id, grant, scope, t), grace };
        },
      );
      if ('error' in outcome) throw outcome.error;
      return outcome;
    },

    /**
     * RFC 7009. Ends the whole grant of an access or refresh token. Whoever
     * holds the token may revoke it. A given client_id must match, given
     * client credentials must be right.
     */
    revoke(p: Record<string, string>, basic?: BasicCredentials): boolean {
      const token = p.token;
      if (
        token === undefined ||
        !(ACCESS_TOKEN_PATTERN.test(token) || REFRESH_PATTERN.test(token))
      ) {
        return false;
      }
      const clientId =
        basic !== undefined || p.client_secret !== undefined
          ? this.authenticateClient(p, basic).id
          : p.client_id;
      const hash = sha256(token);
      const find = (state: OAuthState): string | undefined => {
        for (const [id, g] of Object.entries(state.grants)) {
          if (
            g.refreshHash === hash ||
            g.prevRefreshHash === hash ||
            g.usedRefresh.includes(hash) ||
            hash in g.access
          ) {
            return clientId === undefined || clientId === g.clientId ? id : undefined;
          }
        }
        return undefined;
      };
      // An unknown token is answered without taking the lock or writing.
      if (find(store.read()) === undefined) return false;
      return update((state) => {
        const id = find(state);
        if (id === undefined) return false;
        delete state.grants[id];
        return true;
      });
    },

    /** Checks an access token for the MCP endpoint. Reads the state without the lock. */
    checkAccess(token: string): AccessCheck {
      if (!ACCESS_TOKEN_PATTERN.test(token)) return { ok: false, known: false };
      const state = store.read();
      const hash = sha256(token);
      const grantId = indexOf(state).get(hash);
      const grant = grantId !== undefined ? state.grants[grantId] : undefined;
      if (grantId === undefined || !grant) return { ok: false, known: false };
      const t = now();
      const expires = grant.access[hash];
      if (
        expires === undefined ||
        expires <= t ||
        grantExpiresAt(grant) <= t ||
        grant.resource !== resource ||
        !state.owner ||
        !clientAllowed(state.clients[grant.clientId])
      ) {
        return { ok: false, known: true };
      }
      return { ok: true, grantId };
    },

    /** Whether a grant can still be used: not revoked or expired, its client and the owner in place. */
    grantActive(grantId: string): boolean {
      const state = store.read();
      const grant = Object.hasOwn(state.grants, grantId) ? state.grants[grantId] : undefined;
      return (
        grant !== undefined &&
        grantExpiresAt(grant) > now() &&
        grant.resource === resource &&
        state.owner !== undefined &&
        clientAllowed(state.clients[grant.clientId])
      );
    },

    /* ------------------------------------------------------------ CLI */

    /** Grants that are still valid, oldest first. Never tokens or hashes. */
    listGrants(): GrantInfo[] {
      const state = store.read();
      const t = now();
      return Object.entries(state.grants)
        .filter(([, g]) => grantExpiresAt(g) > t)
        .map(([id, g]) => {
          const client = state.clients[g.clientId];
          return {
            id,
            clientId: g.clientId,
            clientName: client?.name ?? 'Unknown client',
            redirectHosts:
              client?.secretHash !== undefined
                ? [...allowlistHosts]
                : [
                    ...new Set(
                      (client?.redirectUris ?? []).map((u) => parseRedirectUri(u)?.host ?? '?'),
                    ),
                  ].sort(),
            createdAt: g.createdAt,
            lastUsedAt: g.lastUsedAt,
            expiresAt: grantExpiresAt(g),
          };
        })
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    },

    /** Registered clients, oldest first, with the number of their valid grants. Never secrets. */
    listClients(): ClientListEntry[] {
      const state = store.read();
      const t = now();
      return Object.entries(state.clients)
        .map(([id, c]) => ({
          id,
          name: c.name,
          confidential: c.secretHash !== undefined,
          createdAt: c.createdAt,
          grants: Object.values(state.grants).filter(
            (g) => g.clientId === id && grantExpiresAt(g) > t,
          ).length,
        }))
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    },

    revokeGrant(id: string): boolean {
      return update((state) => {
        if (!(id in state.grants)) return false;
        delete state.grants[id];
        return true;
      });
    },

    /** Removes a client with its grants and codes. */
    removeClient(id: string): boolean {
      return update((state) => {
        if (!Object.hasOwn(state.clients, id)) return false;
        delete state.clients[id];
        for (const [gid, g] of Object.entries(state.grants)) {
          if (g.clientId === id) delete state.grants[gid];
        }
        for (const [hash, c] of Object.entries(state.codes)) {
          if (c.clientId === id) delete state.codes[hash];
        }
        return true;
      });
    },

    /**
     * Ends every grant and code and renews the key of the device cookie, so
     * a browser that signed in before (possibly not the owner's) loses its
     * exemption from the global sign-in block. Clients stay.
     */
    revokeAll(): number {
      return update((state) => {
        const count = Object.keys(state.grants).length;
        state.grants = {};
        state.codes = {};
        state.deviceKey = randomBytes(32).toString('hex');
        return count;
      });
    },
  };
}

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { untrustedDirProblem, untrustedFileProblem } from '../../config/file-trust.js';
import { withStateLock } from '../../safety/untrusted-state.js';

/*
 * State of the OAuth authorization server: owner credentials, the pending
 * setup, registered clients, authorization codes and grants. One JSON file
 * next to the settings file (OAUTH_STATE_FILE), shared by `http serve` and
 * the CLI commands `http oauth setup-code|client-code|list|revoke`.
 *
 * File rules as for the untrusted content state (src/safety/untrusted-state.ts):
 * mode 0600 in a directory with 0700, a regular file and not a symlink, not
 * writable by group or others, owned by the server user or root, in a
 * directory others cannot write to. Every change runs under the lock file
 * of withStateLock and replaces the file atomically (temporary file, fsync,
 * rename), so a reader without the lock always sees a complete state. An
 * update that changes nothing writes nothing, and the callers look up a
 * code or token without the lock first, so a request without a valid
 * secret never rewrites the file.
 *
 * Secrets in the file: the scrypt hash of the password, the TOTP secret,
 * which must be kept in clear to compute codes, and the key that signs the
 * device cookie. Setup and client codes, client secrets, authorization
 * codes, access and refresh tokens are stored as SHA-256 only.
 *
 * Fail closed: a file that is broken, untrusted or cannot be read throws
 * OAuthStateError, and the callers refuse the request.
 */

export const OAUTH_STATE_FILE = 'oauth-state.json';
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const POSIX = process.platform !== 'win32';
const NOFOLLOW = POSIX ? (constants.O_NOFOLLOW ?? 0) : 0;

export class OAuthStateError extends Error {
  override name = 'OAuthStateError';
}

const HEX64 = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9_-]{22}$/;
const time = z.number().int().nonnegative();
const hex = z.string().regex(HEX64);

const ownerSchema = z.strictObject({
  passwordHash: z.string().max(512),
  totpSecret: z.string().regex(/^[A-Z2-7]{16,128}$/),
  totpLastStep: z.number().int().nonnegative().optional(),
  createdAt: time,
});

const setupSchema = z.strictObject({
  codeHash: hex,
  expiresAt: time,
  pending: z
    .strictObject({
      passwordHash: z.string().max(512),
      totpSecret: z.string().regex(/^[A-Z2-7]{16,128}$/),
    })
    .optional(),
});

const clientSchema = z
  .strictObject({
    name: z.string().max(200),
    /** Empty for confidential clients, they may use every redirect URI of the allowlist. */
    redirectUris: z.array(z.string().max(512)).max(5),
    createdAt: time,
    /** SHA-256 of the client secret. Present for confidential clients only. */
    secretHash: hex.optional(),
  })
  .refine((c) => c.secretHash !== undefined || c.redirectUris.length > 0, {
    message: 'a public client needs a redirect URI',
  });

const codeSchema = z.strictObject({
  clientId: z.string().regex(ID),
  redirectUri: z.string().max(512),
  redirectUriGiven: z.boolean(),
  challenge: z.string().max(128),
  resource: z.string().max(2048),
  scope: z.string().max(200),
  expiresAt: time,
});

const grantSchema = z.strictObject({
  clientId: z.string().regex(ID),
  resource: z.string().max(2048),
  scope: z.string().max(200),
  createdAt: time,
  lastUsedAt: time,
  refreshHash: hex,
  /** Refresh tokens that were rotated away, newest last, to detect their reuse. */
  usedRefresh: z.array(hex).max(64),
  /** Access token hash to its expiry. */
  access: z.record(z.string().regex(HEX64), time),
  /** The refresh token before the last rotation, for the grace of a lost answer. */
  prevRefreshHash: hex.optional(),
  /** When the last rotation happened. */
  rotatedAt: time.optional(),
  /** True when the grace of prevRefreshHash was used. */
  graceUsed: z.boolean().optional(),
  /** The access token issued last, ended when the grace replaces its pair. */
  accessHash: hex.optional(),
});

const stateSchema = z.strictObject({
  version: z.literal(1),
  owner: ownerSchema.optional(),
  setup: setupSchema.optional(),
  /** One time code of `http oauth client-code` for one more confidential client. */
  clientCode: z.strictObject({ codeHash: hex, expiresAt: time }).optional(),
  /** HMAC key of the device cookie, renewed with every setup. */
  deviceKey: hex.optional(),
  clients: z.record(z.string().regex(ID), clientSchema),
  codes: z.record(z.string().regex(HEX64), codeSchema),
  grants: z.record(z.string().regex(ID), grantSchema),
});

export type OAuthState = z.output<typeof stateSchema>;
export type OwnerRecord = z.output<typeof ownerSchema>;
export type ClientRecord = z.output<typeof clientSchema>;
export type CodeRecord = z.output<typeof codeSchema>;
export type GrantRecord = z.output<typeof grantSchema>;

export function emptyOAuthState(): OAuthState {
  return { version: 1, clients: {}, codes: {}, grants: {} };
}

function checkDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!POSIX) return;
  const dirs = new Set([dir]);
  try {
    dirs.add(realpathSync(dir));
  } catch {
    // Created or checked just now, a failing realpath adds nothing to check.
  }
  for (const d of dirs) {
    const info = statSync(d);
    const problem = untrustedDirProblem('OAuth state', { path: d, mode: info.mode, uid: info.uid });
    if (problem) throw new OAuthStateError(problem);
  }
}

/**
 * Reads and validates the file. An absent file is an empty state. When the
 * text equals the cached one the parsed state is reused: comparing the
 * content is cheap for a file of a few KB and, unlike inode and mtime, it
 * cannot miss a change made within one timestamp tick.
 */
function readFile(
  file: string,
  cached?: { text: string; state: OAuthState },
): { text?: string; state: OAuthState } {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { state: emptyOAuthState() };
    if (code === 'ELOOP') throw new OAuthStateError(`${JSON.stringify(file)} is a symlink`);
    throw new OAuthStateError(`${JSON.stringify(file)} cannot be read (${code ?? 'error'})`);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new OAuthStateError(`${JSON.stringify(file)} is not a regular file`);
    if (POSIX) {
      const problem = untrustedFileProblem('OAuth state', {
        path: file,
        mode: info.mode,
        uid: info.uid,
      });
      if (problem) throw new OAuthStateError(problem);
    }
    if (info.size > MAX_STATE_BYTES)
      throw new OAuthStateError(`${JSON.stringify(file)} is too large`);
    const text = readFileSync(fd, 'utf8');
    if (cached && cached.text === text) return cached;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new OAuthStateError(`${JSON.stringify(file)} is not valid JSON`);
    }
    const parsed = stateSchema.safeParse(raw);
    if (!parsed.success) throw new OAuthStateError(`${JSON.stringify(file)} has an unknown format`);
    return { text, state: parsed.data };
  } finally {
    closeSync(fd);
  }
}

function writeFile(file: string, state: OAuthState): void {
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`,
  );
  const fd = openSync(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
    0o600,
  );
  try {
    const data = Buffer.from(JSON.stringify(state));
    let written = 0;
    while (written < data.length) written += writeSync(fd, data, written);
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    rmSync(temp, { force: true });
    throw err;
  }
  closeSync(fd);
  try {
    renameSync(temp, file);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

export interface OAuthStore {
  readonly path: string;
  /** The current state. Do not change the object, use update. */
  read(): OAuthState;
  /**
   * Reads the state under the lock, lets `fn` change it and writes it back.
   * When `fn` throws or changes nothing, nothing is written.
   */
  update<T>(fn: (state: OAuthState) => T): T;
}

export function createOAuthStore(file: string): OAuthStore {
  const resolved = path.resolve(file);
  let cache: { text: string; state: OAuthState } | undefined;
  const load = (): OAuthState => {
    const result = readFile(resolved, cache);
    cache = result.text !== undefined ? { text: result.text, state: result.state } : undefined;
    return result.state;
  };
  return {
    path: resolved,
    read() {
      return load();
    },
    update(fn) {
      try {
        checkDirectory(path.dirname(resolved));
      } catch (err) {
        if (err instanceof OAuthStateError) throw err;
        throw new OAuthStateError(
          `the directory of ${JSON.stringify(resolved)} cannot be used (${(err as NodeJS.ErrnoException).code ?? 'error'})`,
        );
      }
      let lockFailed = true;
      try {
        return withStateLock(resolved, () => {
          lockFailed = false;
          // A fresh copy: fn changes it, and the cache must not see a change that is not written.
          const current = readFile(resolved).state;
          const before = JSON.stringify(current);
          const state = structuredClone(current);
          const result = fn(state);
          if (JSON.stringify(state) !== before) {
            writeFile(resolved, state);
            cache = undefined;
          }
          return result;
        });
      } catch (err) {
        if (lockFailed) {
          throw new OAuthStateError(`the OAuth state is locked (${(err as Error).message})`);
        }
        throw err;
      }
    },
  };
}

/** Where the OAuth state of a settings file lives: next to it. */
export function oauthStatePath(settingsDir: string): string {
  return path.join(settingsDir, OAUTH_STATE_FILE);
}

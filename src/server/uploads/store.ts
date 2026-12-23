import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import type { UploadSettings } from '../../config/types.js';
import { PolicyError } from '../../icloud/errors.js';
import {
  attachmentName,
  draftAttachmentType,
  extensionOf,
} from '../../policy/draft-attachments.js';
import {
  checkStateDirectory,
  readStateFile,
  StateError,
  withStateLock,
  writeStateFile,
  type StateFileFormat,
} from '../../safety/state-file.js';

/*
 * Upload links for draft attachments, docs/architecture.md, "Upload links".
 *
 * An agent that runs in a sandbox of its own (a Claude Code cloud
 * environment) has the files it built on disk, but can reach this server
 * only through tool calls, where a file costs its base64 in output tokens.
 * icloud_draft_upload issues a link instead, the agent PUTs the file to it
 * with curl, and icloud_draft_create or icloud_draft_update attach the
 * upload by its id.
 *
 * The link is the credential, so it is treated like one: 32 random bytes
 * (256 bits), only its SHA-256 is kept, it works once and for
 * http.uploads.linkMinutes. A PUT consumes the link whatever its outcome,
 * a failed upload needs a new link. The upload is bound to the principal
 * that asked for the link (the OAuth grant or the static token, as the
 * SHA-256 of its owner key) and only that principal can attach it, as often
 * as it likes, for http.uploads.keepHours after the upload.
 *
 * State: uploads.json next to own-drafts.json (same directory, same trust
 * checks and lock file pattern, src/safety/state-file.ts). Files: one per
 * upload in the directory `uploads` beside it, mode 0700, files 0600,
 * named by the upload id, which the server makes from random bytes. A
 * broken, untrusted or too large state file is never overwritten: no link
 * is issued, no PUT is accepted and no upload can be attached until it is
 * fixed or deleted (fail closed). Every file is checked against the size
 * and SHA-256 recorded at the upload before it is attached.
 *
 * Limits: http.uploads.maxFiles counts open links and kept uploads
 * together, http.uploads.maxTotalBytes the bytes of kept uploads and of
 * uploads in flight. The largest file is the smaller of
 * http.uploads.maxFileBytes and attachments.maxUploadBytes.
 */

export const UPLOADS_FILE = 'uploads.json';
export const UPLOADS_DIR = 'uploads';
/** 32 random bytes in base64url without padding. */
export const UPLOAD_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** `up_` plus 16 random bytes in base64url. Not a secret, the owner binding protects an upload. */
export const UPLOAD_ID_PATTERN = /^up_[A-Za-z0-9_-]{22}$/;
/** A used or expired link stays known this long after it expired, so a retry learns why. */
export const LINK_GRACE_MS = 60 * 60_000;
/** A partial file of a crashed upload is removed when it is older than this. */
export const ORPHAN_AGE_MS = 10 * 60_000;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_TYPE_CHARS = 200;
const POSIX = process.platform !== 'win32';
const NOFOLLOW = POSIX ? (constants.O_NOFOLLOW ?? 0) : 0;
const PDF_MAGIC = Buffer.from('%PDF-', 'latin1');

interface LinkEntry {
  /** SHA-256 of the link token, hex. */
  hash: string;
  id: string;
  /** SHA-256 of the owner key, hex. */
  owner: string;
  filename: string;
  contentType: string;
  sha256?: string;
  bytes?: number;
  created: number;
  expires: number;
  /** When a PUT consumed the link. */
  used?: number;
}

interface UploadEntry {
  id: string;
  owner: string;
  filename: string;
  contentType: string;
  bytes: number;
  sha256: string;
  uploaded: number;
  expires: number;
}

interface UploadsState {
  version: 1;
  links: LinkEntry[];
  uploads: UploadEntry[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isTime(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isSize(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** A file name the draft rules accept. The draft tools check it again when they attach it. */
function validName(v: unknown): v is string {
  if (typeof v !== 'string' || v === '' || v.length > 255) return false;
  try {
    attachmentName(v, 'name');
    return true;
  } catch {
    return false;
  }
}

function validType(v: unknown, filename: string): v is string {
  if (typeof v !== 'string' || v === '' || v.length > MAX_TYPE_CHARS) return false;
  try {
    draftAttachmentType(v, filename, 'type');
    return true;
  } catch {
    return false;
  }
}

function validLink(e: unknown): LinkEntry {
  if (
    !isRecord(e) ||
    typeof e.hash !== 'string' ||
    !SHA256_HEX.test(e.hash) ||
    typeof e.id !== 'string' ||
    !UPLOAD_ID_PATTERN.test(e.id) ||
    typeof e.owner !== 'string' ||
    !SHA256_HEX.test(e.owner) ||
    !validName(e.filename) ||
    !validType(e.contentType, e.filename) ||
    (e.sha256 !== undefined && (typeof e.sha256 !== 'string' || !SHA256_HEX.test(e.sha256))) ||
    (e.bytes !== undefined && !isSize(e.bytes)) ||
    !isTime(e.created) ||
    !isTime(e.expires) ||
    (e.used !== undefined && !isTime(e.used))
  ) {
    throw new StateError('broken link entry');
  }
  return {
    hash: e.hash,
    id: e.id,
    owner: e.owner,
    filename: e.filename,
    contentType: e.contentType,
    ...(e.sha256 !== undefined ? { sha256: e.sha256 as string } : {}),
    ...(e.bytes !== undefined ? { bytes: e.bytes as number } : {}),
    created: e.created,
    expires: e.expires,
    ...(e.used !== undefined ? { used: e.used as number } : {}),
  };
}

function validUpload(e: unknown): UploadEntry {
  if (
    !isRecord(e) ||
    typeof e.id !== 'string' ||
    !UPLOAD_ID_PATTERN.test(e.id) ||
    typeof e.owner !== 'string' ||
    !SHA256_HEX.test(e.owner) ||
    !validName(e.filename) ||
    !validType(e.contentType, e.filename) ||
    !isSize(e.bytes) ||
    typeof e.sha256 !== 'string' ||
    !SHA256_HEX.test(e.sha256) ||
    !isTime(e.uploaded) ||
    !isTime(e.expires)
  ) {
    throw new StateError('broken upload entry');
  }
  return {
    id: e.id,
    owner: e.owner,
    filename: e.filename,
    contentType: e.contentType,
    bytes: e.bytes,
    sha256: e.sha256,
    uploaded: e.uploaded,
    expires: e.expires,
  };
}

function validState(raw: unknown): UploadsState {
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    !Array.isArray(raw.links) ||
    !Array.isArray(raw.uploads)
  ) {
    throw new StateError('unknown format');
  }
  if (raw.links.length > 10_000 || raw.uploads.length > 10_000) {
    throw new StateError('too many entries');
  }
  const state: UploadsState = {
    version: 1,
    links: raw.links.map(validLink),
    uploads: raw.uploads.map(validUpload),
  };
  const ids = new Set<string>();
  for (const u of state.uploads) {
    if (ids.has(u.id)) throw new StateError('duplicate upload id');
    ids.add(u.id);
  }
  return state;
}

const FORMAT: StateFileFormat<UploadsState> = {
  label: 'Upload state',
  maxBytes: MAX_STATE_BYTES,
  empty: () => ({ version: 1, links: [], uploads: [] }),
  validate: validState,
};

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The key an owner is stored under. */
export function ownerHash(owner: string): string {
  return sha256Hex(`icloud-mcp upload owner\n${owner}`);
}

/** True when `content` must start with `%PDF-`: a .pdf name or the type application/pdf. */
export function needsPdfMagic(filename: string, contentType: string): boolean {
  return (
    extensionOf(filename) === 'pdf' ||
    contentType.split(';')[0]!.trim().toLowerCase() === 'application/pdf'
  );
}

export function hasPdfMagic(head: Buffer): boolean {
  return head.length >= PDF_MAGIC.length && head.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC);
}

/* ------------------------------------------------------------------ types */

export interface LinkRequest {
  /** Checked with the draft rules (attachmentName). */
  filename: string;
  /** Checked with the draft rules (draftAttachmentType). */
  contentType: string;
  sha256?: string;
  bytes?: number;
}

export interface IssuedLink {
  uploadId: string;
  url: string;
  expiresAt: string;
  maxBytes: number;
}

export interface UploadedFile {
  uploadId: string;
  filename: string;
  contentType: string;
  content: Buffer;
}

/** What a tool call of one principal may do with upload links, ToolContext.uploads. */
export interface UploadAccess {
  /** Largest file a link accepts. */
  readonly maxBytes: number;
  readonly linkMinutes: number;
  readonly keepHours: number;
  /** Issues a link for this principal. Throws a PolicyError when it cannot. */
  issue(request: LinkRequest): IssuedLink;
  /**
   * The uploads of this principal, content read and checked against the
   * recorded size and SHA-256. Throws a PolicyError for an id that is
   * unknown, expired or of another principal (one message for all three).
   */
  take(ids: readonly string[]): UploadedFile[];
}

/** A link a PUT may use, as lookup() answers. */
export interface PendingLink {
  id: string;
  owner: string;
  filename: string;
  contentType: string;
  sha256?: string;
  bytes?: number;
  expires: number;
}

export type LinkLookup =
  { kind: 'valid'; link: PendingLink } | { kind: 'used' | 'expired' | 'unknown' };

export interface UploadStore {
  /** Largest file a link accepts: the smaller of maxFileBytes and attachments.maxUploadBytes. */
  readonly maxBytes: number;
  /** http.uploads.maxTotalBytes. */
  readonly maxTotalBytes: number;
  readonly stagingDir: string;
  readonly stateFile: string;
  /** The access of one principal, `publicUrl` is the origin the links point to. */
  accessFor(owner: string, publicUrl: string): UploadAccess;
  /** Read only lookup of a link token. Throws StateError when the state cannot be used. */
  lookup(token: string): LinkLookup;
  /**
   * Consumes the link under the lock. Answers the link when this call
   * consumed it, otherwise why not. Throws StateError like lookup.
   */
  claim(token: string): LinkLookup;
  /** Bytes of the kept uploads. */
  usedBytes(): number;
  /**
   * Records a finished upload whose content lies in `partial` (a file in
   * stagingDir), renaming it to its final name. Throws PolicyError when the
   * staging limits do not allow it, the partial file is then removed.
   */
  commit(link: PendingLink, partial: string, bytes: number, sha256: string): { expires: number };
  /** A new partial file name in stagingDir for the link. */
  partialPath(link: PendingLink): string;
  /** Bytes received so far by the PUT of a claimed link, counted by usedBytes. */
  progress(id: string, bytes: number): void;
  /** A claimed upload that failed: forgets its bytes in flight and removes the partial file. */
  abandon(id: string, partial?: string): void;
  /** Removes expired links and uploads, their files and orphaned files. Answers what was removed. */
  sweep(): { links: number; uploads: number; files: number };
}

export interface UploadStoreOptions {
  /** Directory of the state, the one of own-drafts.json. */
  dir: string;
  settings: UploadSettings;
  /** attachments.maxUploadBytes, bounds every upload as well. */
  maxUploadBytes: number;
  now?: () => number;
  /** Receives why the state cannot be used. Never tokens or content. */
  log?: (message: string) => void;
  lockWaitMs?: number;
}

/* ------------------------------------------------------------------ store */

/**
 * Creates the staging directory with 0700 when it is missing and refuses
 * anything else than a private directory of the server user.
 */
function ensureStagingDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const info = lstatSync(dir);
  if (!info.isDirectory()) throw new StateError(`${JSON.stringify(dir)} is not a directory`);
  if (!POSIX) return;
  if ((info.mode & 0o077) !== 0) {
    throw new StateError(
      `the upload directory ${JSON.stringify(dir)} is accessible by group or others ` +
        `(mode ${(info.mode & 0o777).toString(8)}), run: chmod 700 ${JSON.stringify(dir)}`,
    );
  }
  const self = process.getuid?.();
  if (self !== undefined && info.uid !== self) {
    throw new StateError(`the upload directory ${JSON.stringify(dir)} belongs to another user`);
  }
}

/** Reads a staged file without following links, checks owner, mode, size and hash. */
function readStaged(file: string, bytes: number, sha256: string): Buffer {
  const fd = openSync(file, constants.O_RDONLY | NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new StateError('not a regular file');
    if (POSIX) {
      const self = process.getuid?.();
      if ((info.mode & 0o077) !== 0 || (self !== undefined && info.uid !== self)) {
        throw new StateError('the file is not private to the server user');
      }
    }
    if (info.size !== bytes) throw new StateError('the file size changed');
    const content = Buffer.alloc(bytes);
    let read = 0;
    while (read < bytes) {
      const n = readSync(fd, content, read, bytes - read, null);
      if (n === 0) throw new StateError('the file size changed');
      read += n;
    }
    if (sha256Hex(content) !== sha256) throw new StateError('the file content changed');
    return content;
  } finally {
    closeSync(fd);
  }
}

function unavailable(): PolicyError {
  return new PolicyError(
    'Upload links cannot be used right now: the upload state of the server cannot be read or ' +
      'written (see the server log or icloud-mcp doctor). Attach the file with attachmentContent ' +
      'instead, or tell the user.',
    'unavailable',
  );
}

function notFound(id: string): PolicyError {
  return new PolicyError(
    `Upload ${JSON.stringify(id)} does not exist, has expired or belongs to another client. ` +
      'Request a new link with icloud_draft_upload and upload the file again.',
    'not-found',
  );
}

export function createUploadStore(options: UploadStoreOptions): UploadStore {
  const dir = path.resolve(options.dir);
  const stateFile = path.join(dir, UPLOADS_FILE);
  const stagingDir = path.join(dir, UPLOADS_DIR);
  const now = options.now ?? Date.now;
  const settings = options.settings;
  const maxBytes = Math.min(settings.maxFileBytes, options.maxUploadBytes);
  const linkMs = settings.linkMinutes * 60_000;
  const keepMs = settings.keepHours * 60 * 60_000;
  /** Bytes of PUTs in flight in this process, per upload id. */
  const inFlight = new Map<string, number>();
  let lastProblem: string | undefined;

  const problem = (err: unknown): void => {
    const detail =
      err instanceof StateError
        ? err.message
        : ((err as NodeJS.ErrnoException).code ?? 'unknown error');
    const message =
      `upload state ${JSON.stringify(stateFile)} cannot be used (${detail}). No upload link is ` +
      'issued or accepted until it is fixed, a broken file can be deleted (open links and uploads ' +
      'are then lost).';
    if (message === lastProblem) return;
    lastProblem = message;
    options.log?.(message);
  };
  const recovered = (): void => {
    if (lastProblem === undefined) return;
    lastProblem = undefined;
    options.log?.(`upload state ${JSON.stringify(stateFile)} can be used again.`);
  };

  const prepare = (): void => {
    checkStateDirectory(dir, 'upload state');
    ensureStagingDir(stagingDir);
  };
  const read = (): UploadsState => readStateFile(stateFile, FORMAT);
  const locked = <T>(fn: () => T): T => {
    prepare();
    return withStateLock(stateFile, fn, options.lockWaitMs);
  };
  const stagedPath = (id: string): string => {
    if (!UPLOAD_ID_PATTERN.test(id)) throw new StateError('invalid upload id');
    return path.join(stagingDir, id);
  };

  /** Drops what expired. Answers the uploads that were dropped, their files are removed after the write. */
  const prune = (state: UploadsState, t: number): UploadEntry[] => {
    state.links = state.links.filter((l) => t < l.expires + LINK_GRACE_MS);
    const gone = state.uploads.filter((u) => t >= u.expires);
    state.uploads = state.uploads.filter((u) => t < u.expires);
    // Known but no longer usable links are kept for a while only, the oldest go first.
    const dead = state.links.filter((l) => l.used !== undefined || t >= l.expires);
    const cap = settings.maxFiles * 4;
    if (dead.length > cap) {
      const drop = new Set(dead.sort((a, b) => a.created - b.created).slice(0, dead.length - cap));
      state.links = state.links.filter((l) => !drop.has(l));
    }
    return gone;
  };
  const removeFiles = (entries: readonly { id: string }[]): void => {
    for (const e of entries) rmSync(stagedPath(e.id), { force: true });
  };
  const openLinks = (state: UploadsState, t: number): number =>
    state.links.filter((l) => l.used === undefined && t < l.expires).length;
  const flightBytes = (): number => [...inFlight.values()].reduce((n, b) => n + b, 0);

  const lookupIn = (state: UploadsState, token: string, t: number): LinkLookup => {
    if (!UPLOAD_TOKEN_PATTERN.test(token)) return { kind: 'unknown' };
    // Compared by the SHA-256 of the token: how long a comparison takes tells nothing about the token.
    const hash = sha256Hex(token);
    const link = state.links.find((l) => l.hash === hash);
    if (!link) return { kind: 'unknown' };
    if (link.used !== undefined) return { kind: 'used' };
    if (t >= link.expires) return { kind: 'expired' };
    return {
      kind: 'valid',
      link: {
        id: link.id,
        owner: link.owner,
        filename: link.filename,
        contentType: link.contentType,
        ...(link.sha256 !== undefined ? { sha256: link.sha256 } : {}),
        ...(link.bytes !== undefined ? { bytes: link.bytes } : {}),
        expires: link.expires,
      },
    };
  };

  const store: UploadStore = {
    maxBytes,
    maxTotalBytes: settings.maxTotalBytes,
    stagingDir,
    stateFile,

    accessFor(owner, publicUrl) {
      const key = ownerHash(owner);
      const base = publicUrl.replace(/\/+$/, '');
      return {
        maxBytes,
        linkMinutes: settings.linkMinutes,
        keepHours: settings.keepHours,
        issue(request) {
          if (request.bytes !== undefined && request.bytes > maxBytes) {
            throw new PolicyError(
              `The file has ${request.bytes} bytes, an upload may have at most ${maxBytes} ` +
                '(http.uploads.maxFileBytes and attachments.maxUploadBytes). Attach large files in the Mail app.',
              'too-large',
            );
          }
          const token = randomBytes(32).toString('base64url');
          const id = `up_${randomBytes(16).toString('base64url')}`;
          let expires = 0;
          try {
            locked(() => {
              const state = read();
              const t = now();
              const gone = prune(state, t);
              if (openLinks(state, t) + state.uploads.length >= settings.maxFiles) {
                writeStateFile(stateFile, state);
                removeFiles(gone);
                throw new PolicyError(
                  `No upload link was issued: the server keeps at most ${settings.maxFiles} open links and ` +
                    'uploads together (http.uploads.maxFiles). Use the uploads you have, or wait until ' +
                    `older ones expire (links after ${settings.linkMinutes} minutes, uploads after ` +
                    `${settings.keepHours} hours).`,
                  'rate-limited',
                );
              }
              expires = t + linkMs;
              state.links.push({
                hash: sha256Hex(token),
                id,
                owner: key,
                filename: request.filename,
                contentType: request.contentType,
                ...(request.sha256 !== undefined ? { sha256: request.sha256 } : {}),
                ...(request.bytes !== undefined ? { bytes: request.bytes } : {}),
                created: t,
                expires,
              });
              writeStateFile(stateFile, state);
              removeFiles(gone);
            });
            recovered();
          } catch (err) {
            if (err instanceof PolicyError) throw err;
            problem(err);
            throw unavailable();
          }
          return {
            uploadId: id,
            url: `${base}/upload/${token}`,
            expiresAt: new Date(expires).toISOString(),
            maxBytes: request.bytes ?? maxBytes,
          };
        },
        take(ids) {
          let state: UploadsState;
          try {
            prepare();
            state = read();
            recovered();
          } catch (err) {
            problem(err);
            throw unavailable();
          }
          const t = now();
          return ids.map((id) => {
            const entry = state.uploads.find((u) => u.id === id);
            if (!entry || entry.owner !== key || t >= entry.expires) throw notFound(id);
            let content: Buffer;
            try {
              content = readStaged(stagedPath(id), entry.bytes, entry.sha256);
            } catch (err) {
              const why =
                err instanceof StateError
                  ? err.message
                  : ((err as NodeJS.ErrnoException).code ?? 'error');
              options.log?.(`upload ${id} cannot be attached: ${why}`);
              throw new PolicyError(
                `Upload ${JSON.stringify(id)} cannot be read on the server any more. Request a new link ` +
                  'with icloud_draft_upload and upload the file again.',
                'unavailable',
              );
            }
            return {
              uploadId: id,
              filename: entry.filename,
              contentType: entry.contentType,
              content,
            };
          });
        },
      };
    },

    lookup(token) {
      prepare();
      return lookupIn(read(), token, now());
    },

    claim(token) {
      return locked(() => {
        const state = read();
        const t = now();
        const found = lookupIn(state, token, t);
        if (found.kind !== 'valid') return found;
        const hash = sha256Hex(token);
        const link = state.links.find((l) => l.hash === hash)!;
        link.used = t;
        writeStateFile(stateFile, state);
        inFlight.set(link.id, 0);
        return found;
      });
    },

    usedBytes() {
      prepare();
      const t = now();
      return (
        read()
          .uploads.filter((u) => t < u.expires)
          .reduce((n, u) => n + u.bytes, 0) + flightBytes()
      );
    },

    progress(id, bytes) {
      if (inFlight.has(id)) inFlight.set(id, bytes);
    },

    abandon(id, partial) {
      inFlight.delete(id);
      if (partial !== undefined) rmSync(partial, { force: true });
    },

    partialPath(link) {
      if (!UPLOAD_ID_PATTERN.test(link.id)) throw new StateError('invalid upload id');
      return path.join(stagingDir, `.${link.id}.${randomBytes(6).toString('hex')}.part`);
    },

    commit(link, partial, bytes, sha256) {
      let expires = 0;
      try {
        locked(() => {
          const state = read();
          const t = now();
          const gone = prune(state, t);
          const kept = state.uploads.reduce((n, u) => n + u.bytes, 0);
          if (state.uploads.length + 1 > settings.maxFiles) {
            throw new PolicyError(
              `the server keeps at most ${settings.maxFiles} uploads (http.uploads.maxFiles)`,
              'rate-limited',
            );
          }
          if (kept + bytes > settings.maxTotalBytes) {
            throw new PolicyError(
              `the uploads kept on the server would have more than ${settings.maxTotalBytes} bytes ` +
                'together (http.uploads.maxTotalBytes)',
              'rate-limited',
            );
          }
          if (state.uploads.some((u) => u.id === link.id)) {
            throw new PolicyError('the upload exists already', 'conflict');
          }
          expires = t + keepMs;
          renameSync(partial, stagedPath(link.id));
          state.uploads.push({
            id: link.id,
            owner: link.owner,
            filename: link.filename,
            contentType: link.contentType,
            bytes,
            sha256,
            uploaded: t,
            expires,
          });
          try {
            writeStateFile(stateFile, state);
          } catch (err) {
            rmSync(stagedPath(link.id), { force: true });
            throw err;
          }
          removeFiles(gone);
        });
      } finally {
        inFlight.delete(link.id);
        rmSync(partial, { force: true });
      }
      return { expires };
    },

    sweep() {
      const removed = { links: 0, uploads: 0, files: 0 };
      try {
        locked(() => {
          const state = read();
          const t = now();
          const links = state.links.length;
          const gone = prune(state, t);
          removed.links = links - state.links.length;
          removed.uploads = gone.length;
          if (removed.links > 0 || gone.length > 0) writeStateFile(stateFile, state);
          removeFiles(gone);
          // Files no entry names: partial files of crashed uploads, files of a deleted state.
          const known = new Set(state.uploads.map((u) => u.id));
          for (const name of readdirSync(stagingDir)) {
            if (known.has(name)) continue;
            const file = path.join(stagingDir, name);
            const partialOf = /^\.(up_[A-Za-z0-9_-]{22})\.[0-9a-f]{12}\.part$/.exec(name)?.[1];
            if (partialOf !== undefined && inFlight.has(partialOf)) continue;
            let age: number;
            try {
              const info = lstatSync(file);
              age = t - info.mtimeMs;
              if (info.isDirectory()) continue;
            } catch {
              continue;
            }
            if (UPLOAD_ID_PATTERN.test(name) || age >= ORPHAN_AGE_MS) {
              rmSync(file, { force: true });
              removed.files++;
            }
          }
        });
        recovered();
      } catch (err) {
        problem(err);
      }
      return removed;
    },
  };
  return store;
}

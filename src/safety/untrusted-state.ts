import { closeSync, constants, lstatSync, openSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { LoadedSettings } from '../config/load.js';
import { defaultConfigDir, expandHome } from '../config/paths.js';
import {
  checkStateDirectory,
  LockError,
  readStateFile,
  StateError,
  withStateLock,
  writeStateFile,
  type StateFileFormat,
} from './state-file.js';

export { STALE_LOCK_MS, withStateLock } from './state-file.js';

/*
 * The untrusted mark of a client across restarts of the server, see
 * src/safety/session.ts. The model context of a client outlives the server
 * process: after a crash, a restart by systemd or a client that starts the
 * stdio server again, the injected text is still in the conversation. So
 * the time a client last received third party content is kept in a state
 * file, per client (HTTP: the token name, stdio: the key `stdio`), and the
 * client counts as marked for UNTRUSTED_MARK_TTL_MS after it. The contacts
 * a client wrote (UntrustedMark.noteContact) are kept the same way.
 *
 * The file lies next to the audit log, or in the directory of the settings
 * file when the audit log is off, with mode 0600 in a directory with 0700,
 * and must pass the trust checks of the audit log: a regular file, not a
 * symlink, not writable by group or others, owned by the server user or
 * root, in a directory others cannot write to (src/config/file-trust.ts).
 *
 * Fail closed: when the file cannot be read, is broken or untrusted, or
 * cannot be written, every client counts as marked and no written contact
 * counts as known, until the server is started with a usable file again.
 * Writes replace the file atomically (temporary file plus rename) and merge
 * what another process wrote meanwhile, under a lock file (withStateLock).
 *
 * Marks and contacts that a closed store could not write are gone when its
 * process ends, and nothing in the file tells the next process which
 * clients they belonged to. So the file has one entry for all clients,
 * `unsavedAt`: until UNTRUSTED_MARK_TTL_MS after it every client counts as
 * marked and no written contact counts as known. It is set by the first
 * write after a closed period: when the store recovers from the lock, and
 * when the trace file `<state>.unsaved` exists. A closed store leaves that
 * trace with every change it cannot write and when it fails, so a process
 * that starts after the lock was cleared or the file was fixed or deleted
 * still learns that changes were lost. Under the lock the trace is renamed
 * to `<state>.unsaved.taken` before the time is taken, a change noted after
 * that creates `<state>.unsaved` again. The taken trace is removed only
 * after the state with `unsavedAt` was written, and counts as a trace too,
 * so a process that dies in between leaves it for the next one. Without a
 * usable directory (not writable, others may write it) no trace is left,
 * the gap remains for that case.
 *
 * A repeated mark within
 * MARK_WRITE_INTERVAL_MS is not written again, so a busy client does not
 * rewrite the file on every call. The mark may then expire up to that long
 * early after a restart, which is small against 24 hours.
 */

export const UNTRUSTED_STATE_FILE = 'untrusted-state.json';
/** A client counts as marked for this long after the last third party content it received. */
export const UNTRUSTED_MARK_TTL_MS = 24 * 60 * 60 * 1000;
/** A newer mark of the same client is written only when the stored one is older than this. */
export const MARK_WRITE_INTERVAL_MS = 60_000;
/** A larger state file is not read, the state counts as unusable. */
const MAX_STATE_BYTES = 32 * 1024 * 1024;
/** Most contact ids plus addresses kept per client and account, as in session.ts. */
const MAX_CONTACT_ENTRIES = 10_000;

export interface StoredContacts {
  ids: string[];
  emails: string[];
  overflow: boolean;
}

/** Persistent part of the untrusted marks of all clients. */
export interface UntrustedStore {
  /** False when the state cannot be used, then every client counts as marked. */
  readonly usable: boolean;
  /**
   * True when the client received third party content within the TTL, the
   * state is unusable, or changes of some process were lost within the TTL.
   */
  isMarked(client: string): boolean;
  /** Records that the client received third party content now. */
  mark(client: string): void;
  /**
   * Contacts the client wrote within the TTL, per account. Undefined when
   * they are not known: the state is unusable, or changes of some process
   * were lost within the TTL. Then no written contact counts as known.
   */
  contactsOf(client: string): Map<string, StoredContacts> | undefined;
  /** Replaces the stored contacts of one account of the client. */
  saveContacts(client: string, account: string, contacts: StoredContacts): void;
}

interface ClientRecord {
  seenAt?: number;
  contactsAt?: number;
  contacts?: Record<string, StoredContacts>;
}

export interface StateFile {
  version: 1;
  /** When changes of a closed store were lost, see the comment at the top. Optional, older files lack it. */
  unsavedAt?: number;
  clients: Record<string, ClientRecord>;
}

function emptyState(): StateFile {
  return { version: 1, clients: Object.create(null) as Record<string, ClientRecord> };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === 'string');

/** The state of a parsed file, or a StateError when anything in it is not as written by this module. */
export function validState(raw: unknown): StateFile {
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.clients)) {
    throw new StateError('unknown format');
  }
  const state = emptyState();
  if (raw.unsavedAt !== undefined) {
    if (!isTime(raw.unsavedAt)) throw new StateError('broken time');
    state.unsavedAt = raw.unsavedAt;
  }
  for (const [client, rec] of Object.entries(raw.clients)) {
    if (!isRecord(rec)) throw new StateError('broken client entry');
    const out: ClientRecord = {};
    if (rec.seenAt !== undefined) {
      if (!isTime(rec.seenAt)) throw new StateError('broken time');
      out.seenAt = rec.seenAt;
    }
    if (rec.contactsAt !== undefined) {
      if (!isTime(rec.contactsAt)) throw new StateError('broken time');
      out.contactsAt = rec.contactsAt;
    }
    if (rec.contacts !== undefined) {
      if (!isRecord(rec.contacts)) throw new StateError('broken contacts');
      const contacts: Record<string, StoredContacts> = Object.create(null) as Record<
        string,
        StoredContacts
      >;
      for (const [account, c] of Object.entries(rec.contacts)) {
        if (!isRecord(c) || !isStrings(c.ids) || !isStrings(c.emails)) {
          throw new StateError('broken contacts');
        }
        if (typeof c.overflow !== 'boolean') throw new StateError('broken contacts');
        contacts[account] = { ids: c.ids, emails: c.emails, overflow: c.overflow };
      }
      out.contacts = contacts;
    }
    state.clients[client] = out;
  }
  return state;
}

const STATE_FORMAT: StateFileFormat<StateFile> = {
  label: 'Untrusted content state',
  maxBytes: MAX_STATE_BYTES,
  empty: emptyState,
  validate: validState,
};

/** The state in the file, an empty state when there is none. Throws when it must not be used. */
function readState(file: string): StateFile {
  return readStateFile(file, STATE_FORMAT);
}

function checkDirectory(dir: string): void {
  checkStateDirectory(dir, 'untrusted content state');
}

/** The trace a closed store leaves, see the comment at the top. */
const unsavedTrace = (file: string): string => `${file}.unsaved`;
/** The trace while a write that sets unsavedAt for it is under way. */
const takenTrace = (file: string): string => `${file}.unsaved.taken`;
/** Both names of the trace, either one means that changes were lost. */
export const unsavedTraces = (file: string): string[] => [unsavedTrace(file), takenTrace(file)];

/** Leaves the trace that a change could not be written. Best effort, never throws. */
function noteUnsaved(file: string): void {
  try {
    // Only in a directory that passes the trust checks, the same as for the state file.
    checkDirectory(path.dirname(file));
    closeSync(
      openSync(
        unsavedTrace(file),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      ),
    );
  } catch {
    // Exists already (EEXIST), or the directory is not usable: then no trace, see the comment at the top.
  }
}

const exists = (p: string): boolean => {
  try {
    lstatSync(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
};

/**
 * Renames the trace to the taken name and answers whether there was one,
 * also a taken trace left by a process that died before its write. Runs
 * under the lock, the caller removes the taken trace after its write.
 */
function takeUnsaved(file: string): boolean {
  if (exists(unsavedTrace(file))) {
    renameSync(unsavedTrace(file), takenTrace(file));
    return true;
  }
  return exists(takenTrace(file));
}

function union(a: StoredContacts | undefined, b: StoredContacts | undefined): StoredContacts {
  const overflow = (a?.overflow ?? false) || (b?.overflow ?? false);
  const ids = new Set([...(a?.ids ?? []), ...(b?.ids ?? [])]);
  const emails = new Set([...(a?.emails ?? []), ...(b?.emails ?? [])]);
  if (overflow || ids.size + emails.size > MAX_CONTACT_ENTRIES) {
    return { ids: [], emails: [], overflow: true };
  }
  return { ids: [...ids], emails: [...emails], overflow: false };
}

const later = (a: number | undefined, b: number | undefined): number | undefined =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b);

/** Both states in one: the later times and every contact, without entries past the TTL. */
function merge(disk: StateFile, own: StateFile, now: number): StateFile {
  const out = emptyState();
  const unsavedAt = later(disk.unsavedAt, own.unsavedAt);
  if (unsavedAt !== undefined && valid(unsavedAt, now)) out.unsavedAt = unsavedAt;
  const clients = new Set([...Object.keys(disk.clients), ...Object.keys(own.clients)]);
  for (const client of clients) {
    const a = disk.clients[client];
    const b = own.clients[client];
    const seenAt = later(a?.seenAt, b?.seenAt);
    const contactsAt = later(a?.contactsAt, b?.contactsAt);
    const rec: ClientRecord = {};
    if (seenAt !== undefined && valid(seenAt, now)) rec.seenAt = seenAt;
    if (contactsAt !== undefined && valid(contactsAt, now)) {
      rec.contactsAt = contactsAt;
      const accounts = new Set([
        ...Object.keys(a?.contacts ?? {}),
        ...Object.keys(b?.contacts ?? {}),
      ]);
      const contacts = Object.create(null) as Record<string, StoredContacts>;
      for (const account of accounts) {
        contacts[account] = union(a?.contacts?.[account], b?.contacts?.[account]);
      }
      rec.contacts = contacts;
    }
    if (rec.seenAt !== undefined || rec.contactsAt !== undefined) out.clients[client] = rec;
  }
  return out;
}

/** Within the TTL. A time in the future (clock moved back, edited file) counts as valid: fail closed. */
function valid(at: number, now: number): boolean {
  return now - at < UNTRUSTED_MARK_TTL_MS;
}

export interface FileUntrustedStoreOptions {
  path: string;
  /** Clock, for tests. Default Date.now. */
  now?: () => number;
  /** Receives why the state is unusable, once. Never content. */
  log?: (message: string) => void;
  /** How long a write waits for the lock of another process, default 2 seconds. */
  lockWaitMs?: number;
}

/** While the lock cannot be taken, a check of the mark tries the write again at most this often. */
export const LOCK_RETRY_MS = 5_000;

/**
 * The state file at `options.path`. Reads it once at the start and checks
 * that it can be written, from then on it keeps the state in memory and
 * writes changes through.
 */
export function createFileUntrustedStore(options: FileUntrustedStoreOptions): UntrustedStore {
  const file = path.resolve(options.path);
  const now = options.now ?? Date.now;
  let state = emptyState();
  let usable = true;
  /*
   * Set while the lock cannot be taken (another process holds it too long,
   * an orphaned break lock, a lock that is no regular file). The store is
   * closed then like after a failure, but it keeps the marks in memory and
   * tries the write again with the next mark or contact change, and with a
   * check of the mark at most every LOCK_RETRY_MS, so deleting an orphaned
   * lock file is enough, no restart is needed. The write that ends this
   * sets `unsavedAt`: other processes may have ended during the same time
   * with marks only in their memory.
   */
  let blockedAt: number | undefined;
  let blockedReason: string | undefined;

  const fail = (err: unknown): void => {
    if (!usable) return;
    usable = false;
    // Whatever the file held is unknown now, also to a process that starts after it was fixed or deleted.
    noteUnsaved(file);
    const detail =
      err instanceof StateError
        ? err.message
        : ((err as NodeJS.ErrnoException).code ?? 'unknown error');
    options.log?.(
      `untrusted content state ${JSON.stringify(file)} cannot be used (${detail}). Every client counts ` +
        'as having seen third party content, outbound calls are confirmed, until the file is fixed and ' +
        'the server is restarted, and for 24 hours after that when its directory can be written.',
    );
  };

  const persist = (): void => {
    if (!usable) return;
    const recovering = blockedAt !== undefined;
    try {
      checkDirectory(path.dirname(file));
      withStateLock(
        file,
        () => {
          const disk = readState(file);
          // The trace goes before the time is taken, so a change noted meanwhile is covered or traced again.
          const unsaved = takeUnsaved(file);
          const t = now();
          if (recovering || unsaved) state.unsavedAt = later(state.unsavedAt, t);
          state = merge(disk, state, t);
          writeStateFile(file, state);
          // Only now: until the state holds unsavedAt, the taken trace stands for it.
          if (unsaved) rmSync(takenTrace(file), { force: true });
        },
        options.lockWaitMs,
      );
      if (recovering) {
        blockedAt = undefined;
        blockedReason = undefined;
        options.log?.(
          `untrusted content state ${JSON.stringify(file)} can be written again. Every client counts as ` +
            'having seen third party content for 24 hours, marks of other processes may have been lost.',
        );
      }
    } catch (err) {
      if (!(err instanceof LockError)) {
        fail(err);
        return;
      }
      blockedAt = now();
      if (blockedReason !== err.message) {
        blockedReason = err.message;
        options.log?.(
          `untrusted content state ${JSON.stringify(file)} cannot be written now (${err.message}). Every ` +
            'client counts as having seen third party content, outbound calls are confirmed, until it can. ' +
            'The server tries again with the next write, no restart is needed.',
        );
      }
    }
  };
  /** Closed: failed for good, or blocked by the lock. */
  const closed = (): boolean => !usable || blockedAt !== undefined;
  /** A change: written now, or kept in memory for the next retry while the lock blocks. */
  const write = (): void => {
    if (blockedAt === undefined) persist();
    else retry();
    // Still in memory only: the next process must not take this client as unmarked.
    if (closed()) noteUnsaved(file);
  };
  /** Changes of some process were lost within the TTL, see the comment at the top. */
  const lost = (): boolean => state.unsavedAt !== undefined && valid(state.unsavedAt, now());
  /** A blocked store tries the write again, at most every LOCK_RETRY_MS. */
  const retry = (): void => {
    if (usable && blockedAt !== undefined && now() - blockedAt >= LOCK_RETRY_MS) persist();
  };

  try {
    checkDirectory(path.dirname(file));
    state = readState(file);
    // Proves that the file can be written now, an unwritable state would be lost at the next restart.
    persist();
  } catch (err) {
    fail(err);
  }

  const recordOf = (client: string): ClientRecord => {
    let rec = state.clients[client];
    if (!rec) state.clients[client] = rec = {};
    return rec;
  };

  return {
    get usable() {
      retry();
      return !closed();
    },
    isMarked(client) {
      retry();
      if (closed() || lost()) return true;
      const seenAt = state.clients[client]?.seenAt;
      return seenAt !== undefined && valid(seenAt, now());
    },
    mark(client) {
      if (!usable) {
        noteUnsaved(file);
        return;
      }
      const rec = recordOf(client);
      const t = now();
      if (rec.seenAt !== undefined && rec.seenAt <= t && t - rec.seenAt < MARK_WRITE_INTERVAL_MS) {
        retry();
        return;
      }
      rec.seenAt = rec.seenAt !== undefined && rec.seenAt > t ? rec.seenAt : t;
      write();
    },
    contactsOf(client) {
      const out = new Map<string, StoredContacts>();
      retry();
      if (closed() || lost()) return undefined;
      const rec = state.clients[client];
      if (!rec?.contacts || rec.contactsAt === undefined || !valid(rec.contactsAt, now())) {
        return out;
      }
      for (const [account, c] of Object.entries(rec.contacts)) out.set(account, c);
      return out;
    },
    saveContacts(client, account, contacts) {
      if (!usable) {
        noteUnsaved(file);
        return;
      }
      const rec = recordOf(client);
      rec.contactsAt = now();
      rec.contacts ??= Object.create(null) as Record<string, StoredContacts>;
      rec.contacts[account] = {
        ids: [...contacts.ids],
        emails: [...contacts.emails],
        overflow: contacts.overflow,
      };
      write();
    },
  };
}

/**
 * Where the state of a server with these settings lives: next to the audit
 * log when it is on (audit.path or its default), otherwise in the directory
 * of the settings file, in env-only mode in the default config directory.
 */
export function untrustedStatePath(
  loaded: Pick<LoadedSettings, 'settings' | 'path'>,
  env?: NodeJS.ProcessEnv,
): string {
  const configDir =
    loaded.path !== undefined
      ? path.dirname(loaded.path)
      : defaultConfigDir(env !== undefined ? { env } : {});
  const audit = loaded.settings.audit;
  const dir =
    audit.enabled && audit.path !== undefined
      ? path.dirname(path.resolve(expandHome(audit.path)))
      : configDir;
  return path.join(dir, UNTRUSTED_STATE_FILE);
}

/** The state file of a server with these settings, see untrustedStatePath. */
export function openUntrustedStore(
  loaded: Pick<LoadedSettings, 'settings' | 'path'>,
  options: { log?: (message: string) => void; env?: NodeJS.ProcessEnv } = {},
): UntrustedStore {
  return createFileUntrustedStore({
    path: untrustedStatePath(loaded, options.env),
    ...(options.log ? { log: options.log } : {}),
  });
}

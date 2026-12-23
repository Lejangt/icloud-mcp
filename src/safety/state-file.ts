import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import { untrustedDirProblem, untrustedFileProblem } from '../config/file-trust.js';

/*
 * Shared parts of the state files of the server (untrusted-state.json, see
 * src/safety/untrusted-state.ts, and own-drafts.json, see
 * src/safety/own-drafts.ts): the trust checks of file and directory, reading
 * without following symlinks, atomic writes (temporary file plus rename)
 * and the lock file that serializes read, merge and write across processes.
 */

/** The state file must not be used: missing trust, broken content, an I/O error. */
export class StateError extends Error {
  override name = 'StateError';
}

/** The lock cannot be taken now. A store may try again later. */
export class LockError extends StateError {
  override name = 'LockError';
}

const POSIX = process.platform !== 'win32';
const NOFOLLOW = POSIX ? (constants.O_NOFOLLOW ?? 0) : 0;

/**
 * Creates the directory of a state file with mode 0700 when it is missing
 * and refuses one that others can write to. `label` names the state in the
 * message, for example "untrusted content state".
 */
export function checkStateDirectory(dir: string, label: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!POSIX) return;
  const dirs = new Set([dir]);
  try {
    dirs.add(realpathSync(dir));
  } catch {
    // The directory was just created or checked, a failing realpath adds nothing to check.
  }
  for (const d of dirs) {
    const info = statSync(d);
    const problem = untrustedDirProblem(label, {
      path: d,
      mode: info.mode,
      uid: info.uid,
    });
    if (problem) throw new StateError(problem);
  }
}

function checkFile(file: string, info: Stats, label: string): void {
  if (!info.isFile()) throw new StateError(`${JSON.stringify(file)} is not a regular file`);
  if (!POSIX) return;
  const problem = untrustedFileProblem(label, {
    path: file,
    mode: info.mode,
    uid: info.uid,
  });
  if (problem) throw new StateError(problem);
}

export interface StateFileFormat<T> {
  /** Names the state in messages, starting with a capital, for example "Untrusted content state". */
  label: string;
  /** A larger file is not read, the state counts as unusable. */
  maxBytes: number;
  /** The state when there is no file yet. */
  empty(): T;
  /** The state of a parsed file. Throws a StateError for anything not written by the owner module. */
  validate(raw: unknown): T;
}

/** The state in the file, the empty state when there is none. Throws when it must not be used. */
export function readStateFile<T>(file: string, format: StateFileFormat<T>): T {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return format.empty();
    if (code === 'ELOOP') throw new StateError(`${JSON.stringify(file)} is a symlink`);
    throw err;
  }
  try {
    const info = fstatSync(fd);
    checkFile(file, info, format.label);
    if (info.size > format.maxBytes) throw new StateError('the file is too large');
    return format.validate(JSON.parse(readFileSync(fd, 'utf8')) as unknown);
  } catch (err) {
    if (err instanceof SyntaxError) throw new StateError('the file is not valid JSON');
    throw err;
  } finally {
    closeSync(fd);
  }
}

/** Writes the state to a new file in the same directory and renames it over the old one. */
export function writeStateFile(file: string, state: unknown): void {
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

/*
 * Several server processes (stdio clients, the HTTP server) can share one
 * state file. Reading, merging and renaming run under the lock file
 * `<state>.lock`, created with O_EXCL. It holds the process id and a random
 * token and is removed on release only while lstat still shows the own
 * device and inode and the file still holds the own token.
 *
 * A lock older than STALE_LOCK_MS was left by a crashed process. POSIX has
 * no "remove this path only if it is still this file", so removing it needs
 * a second lock: a process removes a stale `.lock` only while it holds
 * `.lock.break` (O_EXCL), and only when lstat under that lock still shows
 * the device, inode and mtime it saw stale. The break lock is never removed
 * by anyone but its creator, a stale break lock (its creator died in the few
 * system calls it is held) fails closed and names the file to delete.
 *
 * Why no two processes hold `.lock`: `.lock` is created only with O_EXCL,
 * so at most one process created the file that is there. It disappears only
 * (1) on release by its creator, after checking it is still its own file,
 * or (2) by a holder of `.lock.break` after checking it is still the stale
 * file S. There is at most one break holder, since the break lock is only
 * created with O_EXCL and only removed by its creator. Between that check
 * and the removal `.lock` cannot change: S is not released (its creator is
 * gone), no other process removes it (no other break holder), and no
 * process can create over it (O_EXCL). So (2) removes exactly S. The
 * argument assumes that a holder releases within STALE_LOCK_MS: the lock is
 * held for one read, merge and write of a state file of at most 32 MiB.
 *
 * Waiting sleeps between attempts (Atomics.wait, no busy loop), also while
 * another process holds `.lock.break` for a stale `.lock`, and ends at
 * LOCK_WAIT_MS or MAX_LOCK_ATTEMPTS, whichever comes first. Whatever goes
 * wrong (no lock, a lock that is not a regular file, a stale break lock)
 * throws, and the store fails closed.
 */
export const LOCK_WAIT_MS = 2_000;
export const STALE_LOCK_MS = 10_000;
const MAX_LOCK_ATTEMPTS = 500;
const SLEEP = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP, 0, 0, ms);
}

const EXCL = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW;

/** Creates `lock` with O_EXCL and the token, or answers false when it exists. */
function tryCreate(lock: string, token: string): { dev: number; ino: number } | false {
  let fd: number;
  try {
    fd = openSync(lock, EXCL, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  let ok = false;
  try {
    writeSync(fd, token);
    const st = fstatSync(fd);
    ok = true;
    return { dev: st.dev, ino: st.ino };
  } finally {
    closeSync(fd);
    if (!ok) rmSync(lock, { force: true });
  }
}

/** Removes `lock` only when it is still the file this process created. */
function release(lock: string, own: { dev: number; ino: number }, token: string): void {
  try {
    const st = lstatSync(lock);
    if (st.dev !== own.dev || st.ino !== own.ino) return;
    if (readFileSync(lock, 'utf8') !== token) return;
    rmSync(lock, { force: true });
  } catch {
    // Gone already, or taken over as stale by another process.
  }
}

/** The lock state: missing, held (fresh) or stale with its identity. Throws for anything but a regular file. */
function inspect(lock: string): 'missing' | 'held' | { dev: number; ino: number; mtimeMs: number } {
  let st: Stats;
  try {
    st = lstatSync(lock);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw new LockError(`the lock ${JSON.stringify(lock)} cannot be checked`);
  }
  if (!st.isFile()) throw new LockError(`the lock ${JSON.stringify(lock)} is not a regular file`);
  if (Date.now() - st.mtimeMs <= STALE_LOCK_MS) return 'held';
  return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs };
}

/**
 * Removes a stale lock under the break lock, only when it is still the same
 * stale file. Answers false when another process holds the break lock.
 */
function breakStale(lock: string, stale: { dev: number; ino: number; mtimeMs: number }): boolean {
  const brk = `${lock}.break`;
  const token = `${process.pid}.${randomBytes(8).toString('hex')}\n`;
  const own = tryCreate(brk, token);
  if (own === false) {
    // Another process is breaking the lock, or one died while doing so: never removed here.
    if (typeof inspect(brk) === 'object') {
      throw new LockError(
        `a process died while it removed a stale lock, delete ${JSON.stringify(brk)}`,
      );
    }
    return false;
  }
  try {
    const now = inspect(lock);
    if (
      typeof now === 'object' &&
      now.dev === stale.dev &&
      now.ino === stale.ino &&
      now.mtimeMs === stale.mtimeMs
    ) {
      rmSync(lock, { force: true });
    }
  } finally {
    release(brk, own, token);
  }
  return true;
}

/** Runs `fn` while holding `<file>.lock`. Throws StateError when the lock cannot be taken. */
export function withStateLock<T>(file: string, fn: () => T, waitMs = LOCK_WAIT_MS): T {
  const lock = `${file}.lock`;
  const token = `${process.pid}.${randomBytes(8).toString('hex')}\n`;
  const deadline = Date.now() + waitMs;
  let own: { dev: number; ino: number } | false;
  for (let attempt = 0; ; attempt++) {
    if (attempt >= MAX_LOCK_ATTEMPTS || (attempt > 0 && Date.now() >= deadline)) {
      throw new LockError('the state file is locked by another process');
    }
    own = tryCreate(lock, token);
    if (own !== false) break;
    const state = inspect(lock);
    // Waits while the lock is held, and while another process breaks a stale one: without the
    // sleep the attempts ran out within milliseconds, whatever waitMs said.
    const progress = typeof state === 'object' ? breakStale(lock, state) : state === 'missing';
    if (!progress) sleepSync(Math.min(2 + attempt, 25));
  }
  try {
    return fn();
  } finally {
    release(lock, own, token);
  }
}

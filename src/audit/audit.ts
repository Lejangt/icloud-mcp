import { constants, type Stats } from 'node:fs';
import { mkdir, open, realpath, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { untrustedDirProblem, untrustedFileProblem } from '../config/file-trust.js';
import { cleanMessage, redactSecrets } from '../icloud/errors.js';

/*
 * Audit log, docs/architecture.md, "Audit log": JSONL, one record per tool
 * call (level `all`) or per write, destructive and outbound call (level
 * `changes`), plus server start and stop, failed HTTP authentication and
 * the OAuth events (event, result and the client address only) and the
 * upload and download events (link id, size, result and the client address only).
 *
 * Never in a record: passwords, tokens, message bodies, subjects, event
 * descriptions, notes, search texts or any other free text argument. Every
 * record passes a strict whitelist (toAuditRecord): unknown fields are
 * dropped, `args` keeps argument names only, `target` keeps the documented
 * identifier fields only, every text is cut and scrubbed of known secrets.
 *
 * The file is written with mode 0600 in a directory created with 0700. On
 * POSIX the directory and the file must pass the trust checks of the
 * settings file (src/config/file-trust.ts), and the file must be a regular
 * file, not a symlink, so a planted link cannot redirect the log. All
 * writes to one path go through one queue per process, because HTTP mode
 * runs many sessions with their own AuditLog in one process.
 */

export type AuditEvent =
  | 'tool_call'
  | 'server_start'
  | 'server_stop'
  | 'http_auth_failed'
  | 'warning'
  | 'oauth_register'
  | 'oauth_setup'
  | 'oauth_login'
  | 'oauth_token'
  | 'oauth_revoke'
  | 'oauth_client'
  | 'approval'
  | 'upload'
  | 'download';
export type AuditConfirmation =
  'not-needed' | 'accepted' | 'declined' | 'refused' | 'unavailable' | 'pending';

/** Identifiers of what a call touched. No free text. */
export interface AuditTarget {
  calendarId?: string;
  calendarName?: string;
  eventId?: string;
  reminderId?: string;
  contactId?: string;
  groupId?: string;
  mailbox?: string;
  targetMailbox?: string;
  messageIds?: string[];
  sender?: string;
  recipients?: string[];
  attachments?: string[];
  /** Ids of upload links and uploads (src/server/uploads/), never the link itself. */
  uploadIds?: string[];
  /** Ids of download links (src/server/downloads/), never the link itself. */
  downloadIds?: string[];
}

export interface AuditEntry {
  ts: string;
  event: AuditEvent;
  transport?: 'stdio' | 'http';
  /** Token name in HTTP mode. */
  client?: string;
  session?: string;
  account?: string;
  tool?: string;
  access?: 'read' | 'write' | 'destructive';
  outbound?: boolean;
  /** Argument names without values. */
  args?: string[];
  target?: AuditTarget;
  confirmation?: AuditConfirmation;
  result?: 'ok' | 'error' | 'refused';
  /** Short scrubbed message. */
  error?: string;
  durationMs?: number;
  /** For server events: a short fixed text, never user data. */
  detail?: string;
}

export interface AuditHealth {
  ok: boolean;
  /** Short reason when not ok, an error code or "untrusted directory", never record content. */
  reason?: string;
}

export interface AuditLog {
  record(entry: AuditEntry): void;
  /** Resolves when every record so far is written. */
  flush(): Promise<void>;
  /**
   * Whether a record can be written now. The server asks before every
   * write, destructive and outbound call and refuses the call when the
   * answer is not ok (fail closed). Logs without a file answer ok.
   * Required, so a new log type cannot silently skip the check.
   */
  ready(): Promise<AuditHealth>;
}

// ---------------------------------------------------------------- whitelist

const EVENTS = new Set<AuditEvent>([
  'tool_call',
  'server_start',
  'server_stop',
  'http_auth_failed',
  'warning',
  'oauth_register',
  'oauth_setup',
  'oauth_login',
  'oauth_token',
  'oauth_revoke',
  'oauth_client',
  'approval',
  'upload',
  'download',
]);
const CONFIRMATIONS = new Set<AuditConfirmation>([
  'not-needed',
  'accepted',
  'declined',
  'refused',
  'unavailable',
  'pending',
]);
const ACCESS = new Set(['read', 'write', 'destructive']);
const RESULTS = new Set(['ok', 'error', 'refused']);
const TRANSPORTS = new Set(['stdio', 'http']);

const TARGET_STRINGS = [
  'calendarId',
  'calendarName',
  'eventId',
  'reminderId',
  'contactId',
  'groupId',
  'mailbox',
  'targetMailbox',
  'sender',
] as const;
const TARGET_LISTS = [
  'messageIds',
  'recipients',
  'attachments',
  'uploadIds',
  'downloadIds',
] as const;

const MAX_ID_CHARS = 512;
const MAX_LIST_ITEMS = 100;
const MAX_ERROR_CHARS = 200;
const ARG_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return cleanMessage(redactSecrets(value), max).replace(/[\n\t]+/g, ' ');
}

function oneOf<T extends string>(set: Set<string>, value: unknown): T | undefined {
  return typeof value === 'string' && set.has(value) ? (value as T) : undefined;
}

function cleanTarget(target: unknown): AuditTarget | undefined {
  if (target === null || typeof target !== 'object') return undefined;
  const source = target as Record<string, unknown>;
  const out: AuditTarget = {};
  for (const key of TARGET_STRINGS) {
    const v = text(source[key], MAX_ID_CHARS);
    if (v !== undefined) out[key] = v;
  }
  for (const key of TARGET_LISTS) {
    const list = source[key];
    if (!Array.isArray(list)) continue;
    const items = list
      .map((v) => text(v, MAX_ID_CHARS))
      .filter((v): v is string => v !== undefined)
      .slice(0, MAX_LIST_ITEMS);
    if (items.length > 0) out[key] = items;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * A short error text for the audit log: secrets and the given argument
 * values replaced by [REDACTED], control characters removed, the first line
 * only, at most 200 characters. Pass the string values of the call's
 * arguments as `values`, so an error that echoes a subject or a search
 * text does not carry it into the log.
 */
export function scrubAuditError(message: string, values: Iterable<string> = []): string {
  const firstLine = redactSecrets(message, values).split('\n')[0] ?? '';
  return cleanMessage(firstLine, MAX_ERROR_CHARS).replace(/\t+/g, ' ');
}

/** The record as it is written: whitelisted fields, cut and scrubbed. */
export function toAuditRecord(entry: AuditEntry): AuditEntry {
  const e = entry as unknown as Record<string, unknown>;
  const out: AuditEntry = {
    ts: text(e.ts, 64) ?? new Date().toISOString(),
    event: oneOf<AuditEvent>(EVENTS as Set<string>, e.event) ?? 'warning',
  };
  const transport = oneOf<'stdio' | 'http'>(TRANSPORTS, e.transport);
  if (transport) out.transport = transport;
  const client = text(e.client, 64);
  if (client) out.client = client;
  const session = text(e.session, 32);
  if (session) out.session = session;
  const account = text(e.account, 64);
  if (account) out.account = account;
  const tool = text(e.tool, 64);
  if (tool) out.tool = tool;
  const access = oneOf<'read' | 'write' | 'destructive'>(ACCESS, e.access);
  if (access) out.access = access;
  if (typeof e.outbound === 'boolean') out.outbound = e.outbound;
  if (Array.isArray(e.args)) {
    out.args = e.args
      .filter((a): a is string => typeof a === 'string' && ARG_NAME.test(a))
      .slice(0, MAX_LIST_ITEMS);
  }
  const target = cleanTarget(e.target);
  if (target) out.target = target;
  const confirmation = oneOf<AuditConfirmation>(CONFIRMATIONS as Set<string>, e.confirmation);
  if (confirmation) out.confirmation = confirmation;
  const result = oneOf<'ok' | 'error' | 'refused'>(RESULTS, e.result);
  if (result) out.result = result;
  if (typeof e.error === 'string') out.error = scrubAuditError(e.error);
  if (typeof e.durationMs === 'number' && Number.isFinite(e.durationMs)) {
    out.durationMs = Math.max(0, Math.round(e.durationMs));
  }
  const detail = text(e.detail, MAX_ERROR_CHARS);
  if (detail) out.detail = detail;
  return out;
}

// ------------------------------------------------------------- simple logs

/** Audit log that drops everything, used when audit.enabled is false and in tests. */
export const noopAuditLog: AuditLog = {
  record: () => undefined,
  flush: () => Promise.resolve(),
  ready: () => Promise.resolve({ ok: true }),
};

/** In memory audit log for tests, applies the same whitelist as the file log. */
export function memoryAuditLog(): AuditLog & { entries: AuditEntry[] } {
  const entries: AuditEntry[] = [];
  return {
    entries,
    record: (entry) => void entries.push(toAuditRecord(structuredClone(entry))),
    flush: () => Promise.resolve(),
    ready: () => Promise.resolve({ ok: true }),
  };
}

// ---------------------------------------------------------------- file log

export interface FileAuditLogOptions {
  path: string;
  maxBytes: number;
  keep: number;
  /** Receives write failures, never record content. */
  log?: (message: string) => void;
}

class AuditWriteError extends Error {
  override name = 'AuditWriteError';
  constructor(
    readonly reason: string,
    readonly detail: string,
  ) {
    super(detail);
  }
}

function reasonOf(err: unknown): string {
  if (err instanceof AuditWriteError) return err.reason;
  return (err as NodeJS.ErrnoException).code ?? 'error';
}

function detailOf(err: unknown): string {
  if (err instanceof AuditWriteError) return err.detail;
  return (err as NodeJS.ErrnoException).code ?? 'error';
}

interface Writer {
  file: string;
  maxBytes: number;
  keep: number;
  chain: Promise<unknown>;
  failing: boolean;
}

/* One writer, and with it one queue, per audit file in this process. */
const writers = new Map<string, Writer>();

const POSIX = process.platform !== 'win32';
const APPEND_FLAGS = POSIX
  ? constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0)
  : 'a';

async function checkDirectory(file: string): Promise<void> {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!POSIX) return;
  const dirs = new Set([dir]);
  try {
    dirs.add(await realpath(dir));
  } catch {
    // The directory was just created or checked, a failing realpath adds nothing to check.
  }
  for (const d of dirs) {
    const info = await stat(d);
    const problem = untrustedDirProblem('audit log', { path: d, mode: info.mode, uid: info.uid });
    if (problem) throw new AuditWriteError('untrusted directory', problem);
  }
}

function checkFile(file: string, info: Stats): void {
  if (!info.isFile()) {
    throw new AuditWriteError(
      'not a regular file',
      `audit log ${JSON.stringify(file)} is not a regular file`,
    );
  }
  if (!POSIX) return;
  const problem = untrustedFileProblem('Audit log', { path: file, mode: info.mode, uid: info.uid });
  if (problem) throw new AuditWriteError('untrusted file', problem);
}

async function openChecked(file: string): Promise<{ handle: FileHandle; size: number }> {
  let handle: FileHandle;
  try {
    handle = await open(file, APPEND_FLAGS, 0o600);
  } catch (err) {
    // O_NOFOLLOW makes a symlink fail with ELOOP, name it.
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new AuditWriteError('symlink', `audit log ${JSON.stringify(file)} is a symlink`);
    }
    throw err;
  }
  try {
    const info = await handle.stat();
    checkFile(file, info);
    if (POSIX && (info.mode & 0o077) !== 0) await handle.chmod(0o600);
    return { handle, size: info.size };
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}

async function rotate(w: Writer): Promise<void> {
  if (w.keep === 0) {
    await rm(w.file, { force: true });
    return;
  }
  await rm(`${w.file}.${w.keep}`, { force: true });
  for (let i = w.keep - 1; i >= 1; i--) {
    await rename(`${w.file}.${i}`, `${w.file}.${i + 1}`).catch(() => undefined);
  }
  // A failed rename (a reader holds the file open on Windows) keeps appending to the current file,
  // a log that grows beyond maxBytes is better than refusing every change.
  await rename(w.file, `${w.file}.1`).catch(() => undefined);
}

async function appendLine(w: Writer, line: string): Promise<void> {
  await checkDirectory(w.file);
  const bytes = Buffer.byteLength(line);
  let { handle, size } = await openChecked(w.file);
  try {
    if (size > 0 && size + bytes > w.maxBytes) {
      await handle.close();
      await rotate(w);
      ({ handle, size } = await openChecked(w.file));
    }
    await handle.appendFile(line, 'utf8');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function probe(w: Writer): Promise<void> {
  await checkDirectory(w.file);
  const { handle } = await openChecked(w.file);
  await handle.close();
}

function writerFor(options: FileAuditLogOptions): Writer {
  const file = path.resolve(options.path);
  const key = POSIX ? file : file.toLowerCase();
  let w = writers.get(key);
  if (!w) {
    w = {
      file,
      maxBytes: options.maxBytes,
      keep: options.keep,
      chain: Promise.resolve(),
      failing: false,
    };
    writers.set(key, w);
  } else {
    // The latest settings win, all sessions of a process share them anyway.
    w.maxBytes = options.maxBytes;
    w.keep = options.keep;
  }
  return w;
}

/**
 * Appends records as JSON lines. All logs of one path share one queue. A
 * failed write is reported through `log` once per failure streak (and once
 * more when writing works again) and never fails the caller. Every line is
 * whitelisted by toAuditRecord and passes redactSecrets as a last line of
 * defence.
 */
export function createFileAuditLog(options: FileAuditLogOptions): AuditLog {
  const w = writerFor(options);
  let pending: Promise<unknown> = Promise.resolve();

  const run = <T>(
    op: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; err: unknown }> => {
    const result = w.chain.then(async () => {
      try {
        const value = await op();
        if (w.failing) {
          w.failing = false;
          options.log?.('audit log is writable again');
        }
        return { ok: true as const, value };
      } catch (err) {
        if (!w.failing) {
          w.failing = true;
          options.log?.(
            `audit log write failed: ${detailOf(err)}. Write, destructive and outbound calls are refused ` +
              'until the audit log can be written again.',
          );
        }
        return { ok: false as const, err };
      }
    });
    // The chain never rejects, every operation handles its own failure.
    w.chain = result;
    pending = result;
    return result;
  };

  return {
    record(entry) {
      const line = `${redactSecrets(JSON.stringify(toAuditRecord(entry)))}\n`;
      void run(() => appendLine(w, line));
    },
    async flush() {
      await pending;
      await w.chain;
    },
    async ready() {
      const r = await run(() => probe(w));
      return r.ok ? { ok: true } : { ok: false, reason: reasonOf(r.err) };
    },
  };
}

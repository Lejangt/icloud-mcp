import { createHash } from 'node:crypto';
import path from 'node:path';
import type { LoadedSettings } from '../config/load.js';
import {
  checkStateDirectory,
  readStateFile,
  StateError,
  withStateLock,
  writeStateFile,
  type StateFileFormat,
} from './state-file.js';
import { untrustedStatePath } from './untrusted-state.js';

/*
 * The drafts this server stored, so icloud_draft_update and
 * icloud_draft_delete change or trash only those and never a draft the
 * user wrote (src/tools/mail/drafts.ts). icloud_draft_create and
 * icloud_draft_update record the Message-ID of every draft they store,
 * which buildMessage (src/icloud/smtp.ts) makes from 16 random bytes: no
 * argument of a tool sets it, so a caller cannot make a draft of the user
 * count as one of its own by choosing the same id. The drafts themselves
 * carry no mark of this server, nothing can reach a recipient when the
 * user sends one of them.
 *
 * icloud_draft_send sends such a draft, and only as this server stored it:
 * an entry also holds a digest of the content (draftDigest in
 * src/tools/mail/drafts.ts). The Mail app may keep the Message-ID when the
 * user edits a draft, the digest tells the two apart: an edited draft is not
 * sent, and changed or deleted only after the user confirmed it. Entries of
 * an older version have no digest, their drafts count as edited.
 *
 * Only the SHA-256 of each Message-ID is kept, with that digest, the account
 * alias and the time it was recorded, in own-drafts.json next to
 * untrusted-state.json (same directory, same trust checks, mode 0600, the
 * same lock file pattern, src/safety/state-file.ts). An entry is dropped
 * after OWN_DRAFT_TTL_MS, and at most MAX_OWN_DRAFTS entries are kept, the
 * oldest go first. icloud_draft_update replaces the entry of the old
 * version with the new one, icloud_draft_delete removes the entries of the
 * drafts it trashed.
 *
 * Fail closed: when the file cannot be read, is broken, too large or
 * untrusted, no draft counts as one of this server's, so update and delete
 * refuse every draft until the file is fixed or deleted. Reading mail and
 * icloud_draft_create keep working, a draft that cannot be recorded is
 * stored anyway and the result says it cannot be changed with the draft
 * tools. A broken file is never overwritten. The file is read again for
 * every check, so drafts stored by another server process (stdio and HTTP
 * share the directory) count as well.
 */

export const OWN_DRAFTS_FILE = 'own-drafts.json';
/** An entry is kept this long after it was recorded. */
export const OWN_DRAFT_TTL_MS = 400 * 24 * 60 * 60 * 1000;
/** Most entries kept, over all accounts. */
export const MAX_OWN_DRAFTS = 2000;
/** A larger file is not read. 2000 entries take about 200 KB. */
export const MAX_OWN_DRAFTS_BYTES = 4 * 1024 * 1024;
const MAX_ACCOUNT_CHARS = 256;
const SHA256_HEX = /^[0-9a-f]{64}$/;

interface Entry {
  account: string;
  /** SHA-256 of the normalized Message-ID, hex. */
  id: string;
  at: number;
  /** Digest of the content as it was stored, hex. */
  digest?: string;
}

interface OwnDraftsFile {
  version: 1;
  drafts: Entry[];
}

function emptyState(): OwnDraftsFile {
  return { version: 1, drafts: [] };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The state of a parsed file, or a StateError when anything in it is not as written by this module. */
function validState(raw: unknown): OwnDraftsFile {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.drafts)) {
    throw new StateError('unknown format');
  }
  if (raw.drafts.length > MAX_OWN_DRAFTS) throw new StateError('too many entries');
  const drafts: Entry[] = [];
  for (const e of raw.drafts) {
    if (
      !isRecord(e) ||
      typeof e.account !== 'string' ||
      e.account === '' ||
      e.account.length > MAX_ACCOUNT_CHARS ||
      typeof e.id !== 'string' ||
      !SHA256_HEX.test(e.id) ||
      typeof e.at !== 'number' ||
      !Number.isFinite(e.at) ||
      (e.digest !== undefined && (typeof e.digest !== 'string' || !SHA256_HEX.test(e.digest)))
    ) {
      throw new StateError('broken entry');
    }
    drafts.push({
      account: e.account,
      id: e.id,
      at: e.at,
      ...(e.digest !== undefined ? { digest: e.digest } : {}),
    });
  }
  return { version: 1, drafts };
}

const FORMAT: StateFileFormat<OwnDraftsFile> = {
  label: 'Own drafts list',
  maxBytes: MAX_OWN_DRAFTS_BYTES,
  empty: emptyState,
  validate: validState,
};

/**
 * The hash a Message-ID is kept as. Surrounding white space and case do not
 * count: the domain is case insensitive, the random part is lower case hex.
 */
export function messageIdHash(messageId: string): string {
  return createHash('sha256').update(messageId.trim().toLowerCase(), 'utf8').digest('hex');
}

export interface OwnDraftChange {
  /** Message-ID of a draft just stored. */
  add?: string;
  /** Digest of the content of `add`, without it the draft counts as edited by the user. */
  digest?: string;
  /** Message-IDs of drafts that were replaced or trashed. */
  remove?: string[];
}

/** The list of drafts this server stored, see above. */
export interface OwnDraftStore {
  /** True when `messageId` was recorded for `account` within the TTL. False when the list cannot be used. */
  isOwn(account: string, messageId: string): boolean;
  /** The digest recorded with an own draft, undefined when there is none or the list cannot be used. */
  digestOf(account: string, messageId: string): string | undefined;
  /** Applies the change. False when the list cannot be written, the reason is logged. */
  record(account: string, change: OwnDraftChange): boolean;
}

/** A store that knows no draft and records nothing, for registries without a list. */
export const CLOSED_OWN_DRAFTS: OwnDraftStore = {
  isOwn: () => false,
  digestOf: () => undefined,
  record: () => false,
};

export interface FileOwnDraftStoreOptions {
  path: string;
  /** Clock, for tests. Default Date.now. */
  now?: () => number;
  /** Receives why the list cannot be used. Never Message-IDs or hashes. */
  log?: (message: string) => void;
  /** How long a write waits for the lock of another process, default 2 seconds. */
  lockWaitMs?: number;
}

/** Entries within the TTL, newest last, at most MAX_OWN_DRAFTS. */
function pruned(drafts: Entry[], now: number): Entry[] {
  const valid = drafts.filter((e) => now - e.at < OWN_DRAFT_TTL_MS);
  valid.sort((a, b) => a.at - b.at);
  return valid.slice(-MAX_OWN_DRAFTS);
}

/** The list in the file at `options.path`. Touches the disk only when it is used. */
export function createFileOwnDraftStore(options: FileOwnDraftStoreOptions): OwnDraftStore {
  const file = path.resolve(options.path);
  const now = options.now ?? Date.now;
  let lastProblem: string | undefined;

  const problem = (err: unknown, action: string): void => {
    const detail =
      err instanceof StateError
        ? err.message
        : ((err as NodeJS.ErrnoException).code ?? 'unknown error');
    const message =
      `own drafts list ${JSON.stringify(file)} cannot be ${action} (${detail}). ` +
      'icloud_draft_update and icloud_draft_delete refuse every draft until it can, ' +
      "a broken file can be deleted (the drafts recorded in it then count as the user's).";
    if (message === lastProblem) return;
    lastProblem = message;
    options.log?.(message);
  };
  const recovered = (): void => {
    if (lastProblem === undefined) return;
    lastProblem = undefined;
    options.log?.(`own drafts list ${JSON.stringify(file)} can be used again.`);
  };

  const find = (account: string, messageId: string): Entry | undefined => {
    try {
      checkStateDirectory(path.dirname(file), 'own drafts list');
      const state = readStateFile(file, FORMAT);
      recovered();
      const id = messageIdHash(messageId);
      const t = now();
      return state.drafts.find(
        (e) => e.account === account && e.id === id && t - e.at < OWN_DRAFT_TTL_MS,
      );
    } catch (err) {
      problem(err, 'read');
      return undefined;
    }
  };

  return {
    isOwn: (account, messageId) => find(account, messageId) !== undefined,
    digestOf: (account, messageId) => find(account, messageId)?.digest,
    record(account, change) {
      if (account === '' || account.length > MAX_ACCOUNT_CHARS) return false;
      try {
        checkStateDirectory(path.dirname(file), 'own drafts list');
        withStateLock(
          file,
          () => {
            const state = readStateFile(file, FORMAT);
            const t = now();
            const removed = new Set((change.remove ?? []).map(messageIdHash));
            let drafts = state.drafts.filter((e) => !(e.account === account && removed.has(e.id)));
            if (change.add !== undefined) {
              const id = messageIdHash(change.add);
              drafts = drafts.filter((e) => !(e.account === account && e.id === id));
              drafts.push({
                account,
                id,
                at: t,
                ...(change.digest !== undefined ? { digest: change.digest } : {}),
              });
            }
            writeStateFile(file, { version: 1, drafts: pruned(drafts, t) });
          },
          options.lockWaitMs,
        );
        recovered();
        return true;
      } catch (err) {
        problem(err, 'written');
        return false;
      }
    },
  };
}

/** Where the list of a server with these settings lives: next to untrusted-state.json. */
export function ownDraftsPath(
  loaded: Pick<LoadedSettings, 'settings' | 'path'>,
  env?: NodeJS.ProcessEnv,
): string {
  return path.join(path.dirname(untrustedStatePath(loaded, env)), OWN_DRAFTS_FILE);
}

/**
 * The number of entries within the TTL in the file, for `icloud-mcp
 * doctor`. 0 when there is no file. Throws when the server could not use it.
 */
export function countOwnDrafts(file: string, now = Date.now()): number {
  const state = readStateFile(file, FORMAT);
  return state.drafts.filter((e) => now - e.at < OWN_DRAFT_TTL_MS).length;
}

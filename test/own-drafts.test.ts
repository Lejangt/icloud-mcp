import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAccountRegistry } from '../src/icloud/accounts.js';
import { protectedFilesOf } from '../src/policy/attachments.js';
import {
  countOwnDrafts,
  createFileOwnDraftStore,
  MAX_OWN_DRAFTS,
  messageIdHash,
  OWN_DRAFT_TTL_MS,
  OWN_DRAFTS_FILE,
  ownDraftsPath,
  type OwnDraftStore,
} from '../src/safety/own-drafts.js';
import { STALE_LOCK_MS } from '../src/safety/state-file.js';
import { UNTRUSTED_STATE_FILE, untrustedStatePath } from '../src/safety/untrusted-state.js';
import { tempDir } from './helpers/cli.js';
import { fakeSettings } from './helpers/fixtures.js';

/*
 * The list of drafts icloud_draft_create and icloud_draft_update stored
 * (src/safety/own-drafts.ts): hashes of Message-IDs in a private state
 * file, bounded by count and age, closed when the file cannot be trusted.
 */

const POSIX = process.platform !== 'win32';
const START = Date.parse('2026-11-06T12:00:00Z');
const MID = '<0123456789abcdef0123456789abcdef@icloud.com>';

let tmp: ReturnType<typeof tempDir>;
let clock: { now: number };
let logs: string[];
let file: string;

beforeEach(() => {
  tmp = tempDir();
  clock = { now: START };
  logs = [];
  file = path.join(tmp.dir, 'state', OWN_DRAFTS_FILE);
});
afterEach(() => {
  tmp.cleanup();
});

function store(options: { lockWaitMs?: number } = {}): OwnDraftStore {
  return createFileOwnDraftStore({
    path: file,
    now: () => clock.now,
    log: (m) => logs.push(m),
    ...options,
  });
}

const midOf = (n: number) => `<${n.toString(16).padStart(32, '0')}@icloud.com>`;

describe('the list of own drafts', () => {
  it('keeps hashes only, per account, in a 0600 file in a 0700 directory', () => {
    const s = store();
    expect(s.isOwn('lab', MID)).toBe(false);
    expect(s.record('lab', { add: MID })).toBe(true);
    expect(s.isOwn('lab', MID)).toBe(true);
    // Case and white space of the id do not count, the account does.
    expect(s.isOwn('lab', ` ${MID.toUpperCase()} `)).toBe(true);
    expect(s.isOwn('work', MID)).toBe(false);
    expect(s.isOwn('lab', midOf(1))).toBe(false);

    const raw = readFileSync(file, 'utf8');
    expect(JSON.parse(raw)).toEqual({
      version: 1,
      drafts: [{ account: 'lab', id: messageIdHash(MID), at: START }],
    });
    expect(raw).not.toContain('0123456789abcdef0123456789abcdef');
    if (POSIX) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    }
    // A new process reads the same list, no temporary file is left behind.
    expect(store().isOwn('lab', MID)).toBe(true);
    expect(readdirSync(path.dirname(file))).toEqual([OWN_DRAFTS_FILE]);
    expect(logs).toEqual([]);
  });

  it('replaces and removes entries', () => {
    const s = store();
    s.record('lab', { add: midOf(1) });
    s.record('lab', { add: midOf(2), remove: [midOf(1)] });
    expect(s.isOwn('lab', midOf(1))).toBe(false);
    expect(s.isOwn('lab', midOf(2))).toBe(true);
    // Removing in one account leaves the same id of another account alone.
    s.record('work', { add: midOf(2) });
    s.record('lab', { remove: [midOf(2)] });
    expect(s.isOwn('lab', midOf(2))).toBe(false);
    expect(s.isOwn('work', midOf(2))).toBe(true);
  });

  it('keeps the digest of a draft, entries without one stay valid', () => {
    const s = store();
    const digest = 'a'.repeat(64);
    s.record('lab', { add: midOf(1) });
    s.record('lab', { add: midOf(2), digest });
    expect(s.digestOf('lab', midOf(1))).toBeUndefined();
    expect(s.isOwn('lab', midOf(1))).toBe(true);
    expect(store().digestOf('lab', midOf(2))).toBe(digest);
    expect(s.digestOf('work', midOf(2))).toBeUndefined();
    clock.now += OWN_DRAFT_TTL_MS;
    expect(s.digestOf('lab', midOf(2))).toBeUndefined();
  });

  it('forgets an entry after the TTL and drops it at the next write', () => {
    const s = store();
    s.record('lab', { add: midOf(1) });
    clock.now += OWN_DRAFT_TTL_MS - 1;
    expect(s.isOwn('lab', midOf(1))).toBe(true);
    clock.now += 1;
    expect(s.isOwn('lab', midOf(1))).toBe(false);
    s.record('lab', { add: midOf(2) });
    expect(JSON.parse(readFileSync(file, 'utf8')).drafts).toHaveLength(1);
    expect(countOwnDrafts(file, clock.now)).toBe(1);
  });

  it('keeps at most MAX_OWN_DRAFTS entries, the oldest go first', () => {
    // A full list as the server writes it, then five more records.
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        drafts: Array.from({ length: MAX_OWN_DRAFTS }, (_, i) => ({
          account: 'lab',
          id: messageIdHash(midOf(i)),
          at: START + i,
        })),
      }),
      { mode: 0o600 },
    );
    clock.now = START + MAX_OWN_DRAFTS;
    const s = store();
    for (let i = MAX_OWN_DRAFTS; i < MAX_OWN_DRAFTS + 5; i++) {
      clock.now += 1;
      expect(s.record('lab', { add: midOf(i) })).toBe(true);
    }
    expect(JSON.parse(readFileSync(file, 'utf8')).drafts).toHaveLength(MAX_OWN_DRAFTS);
    for (let i = 0; i < 5; i++) expect(s.isOwn('lab', midOf(i))).toBe(false);
    expect(s.isOwn('lab', midOf(5))).toBe(true);
    expect(s.isOwn('lab', midOf(MAX_OWN_DRAFTS + 4))).toBe(true);
  });

  it('merges what another process recorded meanwhile', () => {
    const a = store();
    const b = store();
    a.record('lab', { add: midOf(1) });
    b.record('lab', { add: midOf(2) });
    expect(a.isOwn('lab', midOf(2))).toBe(true);
    expect(b.isOwn('lab', midOf(1))).toBe(true);
  });
});

describe('fail closed', () => {
  const broken: Array<[string, string]> = [
    ['not JSON', '{"version":1,'],
    ['another version', JSON.stringify({ version: 2, drafts: [] })],
    [
      'an id that is not a hash',
      JSON.stringify({ version: 1, drafts: [{ account: 'lab', id: MID, at: START }] }),
    ],
    [
      'a time that is not a number',
      JSON.stringify({ version: 1, drafts: [{ account: 'lab', id: messageIdHash(MID), at: 'x' }] }),
    ],
    [
      'a digest that is not a hash',
      JSON.stringify({
        version: 1,
        drafts: [{ account: 'lab', id: messageIdHash(MID), at: START, digest: 'x' }],
      }),
    ],
    [
      'too many entries',
      JSON.stringify({
        version: 1,
        drafts: Array.from({ length: MAX_OWN_DRAFTS + 1 }, (_, i) => ({
          account: 'lab',
          id: messageIdHash(midOf(i)),
          at: START,
        })),
      }),
    ],
  ];

  for (const [what, content] of broken) {
    it(`counts no draft as own and never overwrites a file with ${what}`, () => {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, content, { mode: 0o600 });
      const s = store();
      expect(s.isOwn('lab', MID)).toBe(false);
      expect(s.isOwn('lab', midOf(0))).toBe(false);
      expect(s.record('lab', { add: midOf(9) })).toBe(false);
      expect(readFileSync(file, 'utf8')).toBe(content);
      expect(() => countOwnDrafts(file, clock.now)).toThrow();
      // Logged once per reason, never with an id or a hash.
      expect(logs.length).toBeGreaterThanOrEqual(1);
      expect(logs.length).toBeLessThanOrEqual(2);
      expect(logs.join('\n')).toContain('refuse every draft');
      expect(logs.join('\n')).not.toContain(messageIdHash(MID));
      expect(logs.join('\n')).not.toContain('@icloud.com');
    });
  }

  it('works again once the broken file is deleted, with an empty list', async () => {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, 'garbage', { mode: 0o600 });
    const s = store();
    expect(s.record('lab', { add: MID })).toBe(false);
    const { rmSync } = await import('node:fs');
    rmSync(file);
    expect(s.isOwn('lab', MID)).toBe(false);
    expect(s.record('lab', { add: MID })).toBe(true);
    expect(s.isOwn('lab', MID)).toBe(true);
    expect(logs.at(-1)).toContain('can be used again');
  });

  it.skipIf(!POSIX)(
    'refuses a symlink, a file others can write and a directory others can write',
    () => {
      const real = store();
      real.record('lab', { add: MID });
      chmodSync(file, 0o620);
      expect(store().isOwn('lab', MID)).toBe(false);
      chmodSync(file, 0o600);
      expect(store().isOwn('lab', MID)).toBe(true);

      chmodSync(path.dirname(file), 0o777);
      expect(store().isOwn('lab', MID)).toBe(false);
      expect(store().record('lab', { add: midOf(1) })).toBe(false);
      chmodSync(path.dirname(file), 0o700);

      const target = path.join(tmp.dir, 'elsewhere.json');
      writeFileSync(target, readFileSync(file), { mode: 0o600 });
      const linked = path.join(tmp.dir, 'state', 'linked.json');
      symlinkSync(target, linked);
      const s = createFileOwnDraftStore({ path: linked, log: (m) => logs.push(m) });
      expect(s.isOwn('lab', MID)).toBe(false);
      expect(s.record('lab', { add: midOf(1) })).toBe(false);
      expect(readFileSync(target, 'utf8')).not.toContain(messageIdHash(midOf(1)));
    },
  );

  it('does not record while another process holds the lock, and takes over a stale lock', () => {
    const s = store({ lockWaitMs: 50 });
    s.record('lab', { add: midOf(1) });
    const lock = `${file}.lock`;
    writeFileSync(lock, 'other\n', { mode: 0o600 });
    expect(s.record('lab', { add: MID })).toBe(false);
    expect(s.isOwn('lab', MID)).toBe(false);
    // Reading needs no lock.
    expect(s.isOwn('lab', midOf(1))).toBe(true);
    const old = (Date.now() - STALE_LOCK_MS - 1000) / 1000;
    utimesSync(lock, old, old);
    expect(s.record('lab', { add: MID })).toBe(true);
    expect(s.isOwn('lab', MID)).toBe(true);
  });
});

describe('where the list lives', () => {
  it('lies next to untrusted-state.json and is protected from uploads', () => {
    const settings = fakeSettings();
    const configPath = path.join(tmp.dir, 'conf', 'config.yaml');
    const loaded = { settings, path: configPath };
    expect(ownDraftsPath(loaded)).toBe(
      path.join(path.dirname(untrustedStatePath(loaded)), OWN_DRAFTS_FILE),
    );
    expect(path.basename(untrustedStatePath(loaded))).toBe(UNTRUSTED_STATE_FILE);
    expect(
      protectedFilesOf(settings, { settingsDir: path.join(tmp.dir, 'conf'), home: tmp.dir }),
    ).toContain(ownDraftsPath(loaded));
  });

  it('is shared by the account registry of a process, one store for every session', () => {
    const settings = fakeSettings();
    settings.audit = { ...settings.audit, enabled: false };
    const registry = createAccountRegistry(settings, {
      settingsDir: path.join(tmp.dir, 'conf'),
      log: (m) => logs.push(m),
    });
    const own = registry.ownDrafts!();
    expect(registry.ownDrafts!()).toBe(own);
    expect(own.record('personal', { add: MID })).toBe(true);
    expect(readFileSync(path.join(tmp.dir, 'conf', OWN_DRAFTS_FILE), 'utf8')).toContain(
      messageIdHash(MID),
    );
  });
});

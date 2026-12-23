import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PolicyError } from '../src/icloud/errors.js';
import { createAttachmentStore } from '../src/policy/attachments.js';

/*
 * A directory between the upload directory and the file is swapped for a
 * symlink while an upload is checked (upload/sub to a credentials
 * directory). O_NOFOLLOW only covers the last path element, so only a
 * comparison of the open handle with the checked path notices. The swap is
 * driven from inside realpath, at the exact point between check and open.
 */

const hooks = vi.hoisted(() => ({
  before: undefined as ((p: string) => void) | undefined,
  after: undefined as ((p: string) => void) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:fs/promises')>();
  const realpath = async (p: Parameters<typeof orig.realpath>[0]): Promise<string> => {
    hooks.before?.(String(p));
    const result = await orig.realpath(p);
    hooks.after?.(String(p));
    return result;
  };
  return { ...orig, realpath, default: { ...orig, realpath } };
});

const windows = process.platform === 'win32';

let root: string;
let uploads: string;
let sub: string;
let parked: string;
let secretDir: string;
let target: string;

function swapToSecret(): void {
  renameSync(sub, parked);
  symlinkSync(secretDir, sub, 'dir');
}

function swapBack(): void {
  unlinkSync(sub);
  renameSync(parked, sub);
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'icloud-mcp-race-'));
  uploads = path.join(root, 'uploads');
  sub = path.join(uploads, 'sub');
  parked = path.join(uploads, 'sub-parked');
  secretDir = path.join(root, 'aws');
  mkdirSync(sub, { recursive: true });
  mkdirSync(secretDir);
  target = path.join(sub, 'notes.txt');
  writeFileSync(target, 'harmless');
  writeFileSync(path.join(secretDir, 'notes.txt'), 'SECRET-KEY');
});

afterEach(() => {
  hooks.before = undefined;
  hooks.after = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function store() {
  return createAttachmentStore({
    downloadDir: path.join(root, 'downloads'),
    uploadDirs: [uploads],
    maxDownloadBytes: 1000,
    maxUploadBytes: 1000,
    keepDangerousExtensions: false,
  });
}

async function outcome(p: Promise<{ content: Buffer }>): Promise<string> {
  try {
    return (await p).content.toString('utf8');
  } catch (err) {
    expect(err).toBeInstanceOf(PolicyError);
    return `refused: ${String(err)}`;
  }
}

describe.skipIf(windows)('upload checks against a swapped directory', () => {
  it('reads the checked file when nothing is swapped and shows its real path', async () => {
    const s = store();
    expect(await outcome(s.readUploadFile(target))).toBe('harmless');
    const checked = await s.resolveUploadFile(target);
    expect(checked.path.endsWith(path.join('uploads', 'sub', 'notes.txt'))).toBe(true);
  });

  it('refuses when the directory is swapped after the path check', async () => {
    let swapped = false;
    hooks.after = (p) => {
      if (p === target && !swapped) {
        swapped = true;
        swapToSecret();
      }
    };
    const result = await outcome(store().readUploadFile(target));
    expect(swapped).toBe(true);
    expect(result).not.toContain('SECRET-KEY');
    expect(result).toMatch(/^refused: .*changed while it was checked/);
  });

  it.skipIf(process.platform !== 'linux')(
    'refuses when the directory is swapped back only while the path is checked again',
    async () => {
      let calls = 0;
      hooks.after = (p) => {
        if (p !== target) return;
        calls++;
        // Evil at the open, genuine for the second realpath, evil again for its stat.
        if (calls === 1) swapToSecret();
        if (calls === 2) swapToSecret();
      };
      hooks.before = (p) => {
        if (p === target && calls === 1) swapBack();
      };
      const result = await outcome(store().readUploadFile(target));
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(result).not.toContain('SECRET-KEY');
      expect(result).toMatch(/^refused: .*changed while it was checked/);
    },
  );
});

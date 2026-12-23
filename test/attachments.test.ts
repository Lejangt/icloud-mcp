import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AttachmentSettings } from '../src/config/types.js';
import { loadSettings } from '../src/config/load.js';
import { createAccountRegistry } from '../src/icloud/accounts.js';
import { PolicyError } from '../src/icloud/errors.js';
import {
  createAttachmentStore,
  DANGEROUS_EXTENSIONS,
  deniedUploadReason,
  isDangerousName,
  isInside,
  protectedFilesOf,
  sanitizeFileName,
} from '../src/policy/attachments.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';
import { FAKE_PASSWORD, settingsFrom } from './helpers/fixtures.js';

const cp = (...codes: number[]) => String.fromCodePoint(...codes);
const windows = process.platform === 'win32';

let root: string;
let uploads: string;
let downloads: string;
let outside: string;

function settings(extra: Partial<AttachmentSettings> = {}): AttachmentSettings {
  return {
    downloadDir: downloads,
    uploadDirs: [uploads],
    maxDownloadBytes: 1000,
    maxUploadBytes: 1000,
    keepDangerousExtensions: false,
    ...extra,
  };
}

function file(dir: string, name: string, content = 'data'): string {
  const full = path.join(dir, name);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

/** Creates a symlink, or returns false where the OS does not allow it (Windows without rights). */
function trySymlink(target: string, link: string, type?: 'dir' | 'file' | 'junction'): boolean {
  try {
    symlinkSync(target, link, type);
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'icloud-mcp-att-'));
  uploads = path.join(root, 'uploads');
  downloads = path.join(root, 'downloads');
  outside = path.join(root, 'outside');
  mkdirSync(uploads);
  mkdirSync(outside);
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const refused = async (p: Promise<unknown>, message: RegExp) => {
  const err = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(PolicyError);
  expect(String(err)).toMatch(message);
};

describe('resolveUploadFile', () => {
  it('returns the real path, name and size of a file inside an upload directory', async () => {
    const f = file(uploads, 'report.pdf', 'x'.repeat(10));
    const store = createAttachmentStore(settings());
    const result = await store.resolveUploadFile(f);
    expect(result.name).toBe('report.pdf');
    expect(result.size).toBe(10);
    expect(isInside(uploads, result.path)).toBe(true);
    const read = await store.readUploadFile(f);
    expect(read.content.toString()).toBe('x'.repeat(10));
  });

  it('refuses everything when uploadDirs is empty', async () => {
    const f = file(uploads, 'a.txt');
    await refused(
      createAttachmentStore(settings({ uploadDirs: [] })).resolveUploadFile(f),
      /uploadDirs is empty/,
    );
  });

  it('refuses relative paths, control characters and missing files', async () => {
    const store = createAttachmentStore(settings());
    await refused(store.resolveUploadFile('uploads/a.txt'), /must be absolute/);
    await refused(store.resolveUploadFile(path.join(uploads, 'a\n.txt')), /control/);
    await refused(store.resolveUploadFile(path.join(uploads, 'missing.txt')), /cannot be read/);
  });

  it('refuses files outside the upload directories, also through ..', async () => {
    const secret = file(outside, 'secret.txt');
    const store = createAttachmentStore(settings());
    await refused(store.resolveUploadFile(secret), /outside attachments.uploadDirs/);
    await refused(
      store.resolveUploadFile(path.join(uploads, '..', 'outside', 'secret.txt')),
      /outside attachments.uploadDirs/,
    );
    // A sibling directory whose name starts with the upload directory name is not inside it.
    const sibling = file(`${uploads}-evil`, 'x.txt');
    await refused(store.resolveUploadFile(sibling), /outside attachments.uploadDirs/);
  });

  it('follows file symlinks before the containment check', async (ctx) => {
    const secret = file(outside, 'secret.txt');
    const link = path.join(uploads, 'innocent.txt');
    if (!trySymlink(secret, link, 'file')) return ctx.skip();
    await refused(
      createAttachmentStore(settings()).resolveUploadFile(link),
      /outside attachments.uploadDirs/,
    );
  });

  it('follows directory links (junctions on Windows) before the containment check', async (ctx) => {
    file(outside, 'secret.txt');
    const dirLink = path.join(uploads, 'linked');
    if (!trySymlink(outside, dirLink, windows ? 'junction' : 'dir')) return ctx.skip();
    await refused(
      createAttachmentStore(settings()).resolveUploadFile(path.join(dirLink, 'secret.txt')),
      /outside attachments.uploadDirs/,
    );
  });

  it('applies the deny list inside allowed directories', async () => {
    const store = createAttachmentStore(settings());
    for (const name of [
      '.ssh/id_rsa',
      'project/.env',
      'project/.env.local',
      'certs/server.PEM',
      'certs/tls.key',
      'store.p12',
      'store.PFX',
      'id_ed25519',
      'keys/id_ecdsa.pub',
      'vault.kdbx',
      'login.keychain-db',
      'vpn/office.ovpn',
      '.netrc',
      '.npmrc',
      '.git-credentials',
      '.gnupg/pubring.kbx',
      '.aws/credentials',
      '.kube/config',
      '.docker/config.json',
      '.config/icloud-mcp/config.yaml',
    ]) {
      const f = file(uploads, name);
      await refused(store.resolveUploadFile(f), /refused/);
    }
  });

  it('denies the settings directory even when it lies inside an upload directory', async () => {
    const settingsDir = path.join(uploads, 'conf');
    const f = file(settingsDir, 'notes.txt');
    await refused(
      createAttachmentStore(settings(), { settingsDir }).resolveUploadFile(f),
      /settings directory/,
    );
  });

  it('refuses the files the settings name as secret or state, by inode and real path', async (ctx) => {
    const password = file(uploads, 'icloud-app-password.txt', FAKE_PASSWORD);
    const key = file(uploads, 'server-tls.pem.bak', '-----BEGIN PRIVATE KEY-----');
    const later = path.join(uploads, 'untrusted-state.json');
    const other = file(uploads, 'notes.txt');
    const store = createAttachmentStore(settings(), {
      protectedFiles: [password, key, later, path.join(root, 'missing.txt')],
    });
    for (const f of [password, key]) {
      await refused(store.readUploadFile(f), /name as a secret or as server state/);
    }
    // A protected file created after the store is protected too.
    file(uploads, 'untrusted-state.json', '{}');
    await refused(store.resolveUploadFile(later), /secret or as server state/);
    // Another spelling of the path.
    mkdirSync(path.join(uploads, 'sub'));
    await refused(
      store.resolveUploadFile(path.join(uploads, 'sub', '..', 'icloud-app-password.txt')),
      /secret or as server state/,
    );
    expect((await store.readUploadFile(other)).content.toString()).toBe('data');
    if (trySymlink(password, path.join(uploads, 'link.txt'))) {
      await refused(store.resolveUploadFile(path.join(uploads, 'link.txt')), /server state/);
    }
    // A hard link is the same inode under a name the deny list does not know.
    try {
      linkSync(password, path.join(uploads, 'harmless.txt'));
    } catch {
      ctx.skip();
    }
    await refused(store.readUploadFile(path.join(uploads, 'harmless.txt')), /server state/);
  });

  it('protects every file secret, the TLS key, the audit logs and the state file', () => {
    const secret = (p: string) => ({ source: 'file' as const, path: p });
    const s = settingsFrom({
      accounts: {
        a: { appleId: 'a@icloud.com', password: secret('/s/pw.txt') },
        b: {
          appleId: 'b@icloud.com',
          password: {
            source: 'bws',
            secretId: '00000000-0000-4000-8000-000000000000',
            accessToken: secret('/s/bws.txt'),
          },
        },
        c: {
          appleId: 'c@icloud.com',
          password: { source: 'vault', path: 'p', field: 'f', token: secret('~/vault.txt') },
        },
      },
      http: { tls: { certFile: '/t/cert.pem', keyFile: '/t/key.pem' } },
      audit: { enabled: true, path: '/var/log/icloud/audit.jsonl', keep: 2 },
    });
    const files = protectedFilesOf(s, { settingsDir: '/conf', home: '/home/u' });
    for (const f of [
      '/s/pw.txt',
      '/s/bws.txt',
      path.resolve('/home/u/vault.txt'),
      path.resolve('/t/key.pem'),
      path.resolve('/var/log/icloud/audit.jsonl'),
      `${path.resolve('/var/log/icloud/audit.jsonl')}.2`,
      path.join('/conf', 'audit.jsonl'),
      path.join(path.resolve('/var/log/icloud'), 'untrusted-state.json'),
    ]) {
      expect(files, f).toContain(path.resolve(f));
    }
    expect(files).not.toContain(path.resolve('/t/cert.pem'));
  });

  it('the account registry refuses the password file of env-only mode and the TLS key', async () => {
    const password = file(uploads, 'icloud-app-password.txt', FAKE_PASSWORD);
    const env = {
      ICLOUD_APPLE_ID: 'me@icloud.com',
      ICLOUD_APP_PASSWORD_FILE: password,
      XDG_CONFIG_HOME: path.join(root, 'xdg'),
      APPDATA: path.join(root, 'appdata'),
    };
    const loaded = await loadSettings({ env, catalog: ALL_TOOLS });
    expect(loaded.source).toBe('env');
    const key = file(uploads, 'server-tls.pem.bak', 'KEY');
    const registry = createAccountRegistry(
      {
        ...loaded.settings,
        attachments: settings(),
        http: { ...loaded.settings.http, tls: { certFile: key, keyFile: key } },
      },
      { env, log: () => undefined },
    );
    const store = (await registry.get()).attachments!();
    await refused(store.readUploadFile(password), /secret or as server state/);
    await refused(store.readUploadFile(key), /secret or as server state/);
    await registry.close();
  });

  it('refuses directories and files above maxUploadBytes', async () => {
    mkdirSync(path.join(uploads, 'folder'));
    const store = createAttachmentStore(settings());
    await refused(store.resolveUploadFile(path.join(uploads, 'folder')), /not a regular file/);
    const big = file(uploads, 'big.bin', 'x'.repeat(1001));
    await refused(store.resolveUploadFile(big), /maxUploadBytes/);
  });

  it.skipIf(!windows)(
    'refuses alternate data streams and matches names case insensitively on Windows',
    async () => {
      const store = createAttachmentStore(settings());
      const f = file(uploads, 'a.txt');
      await refused(store.resolveUploadFile(`${f}:hidden`), /alternate data stream/);
      file(uploads, '.npmrc');
      await refused(store.resolveUploadFile(path.join(uploads, '.NPMRC')), /deny list/);
      await refused(
        store.resolveUploadFile(path.join(uploads.toUpperCase(), '..', 'outside')),
        /outside|not a regular file|cannot be read/,
      );
    },
  );

  it('denies the stores of the supported secret sources and other credential files', () => {
    const opts = { home: '/home/u', platform: 'linux' as const };
    for (const [real, relative] of [
      ['/home/u/.vault-token', '.vault-token'],
      ['/home/u/.password-store/icloud.gpg', '.password-store/icloud.gpg'],
      ['/home/u/.op/config', '.op/config'],
      ['/home/u/.config/op/config', '.config/op/config'],
      ['/home/u/.config/Bitwarden CLI/data.json', '.config/Bitwarden CLI/data.json'],
      ['/home/u/.config/bws/state/x', '.config/bws/state/x'],
      ['/home/u/.local/share/keyrings/login.keyring', '.local/share/keyrings/login.keyring'],
      ['/home/u/.pgpass', '.pgpass'],
      ['/home/u/.my.cnf', '.my.cnf'],
      ['/home/u/.config/gh/hosts.yml', '.config/gh/hosts.yml'],
      ['/home/u/.config/gcloud/credentials.db', '.config/gcloud/credentials.db'],
      ['/home/u/.terraform.d/credentials.tfrc.json', '.terraform.d/credentials.tfrc.json'],
    ]) {
      expect(deniedUploadReason(real!, relative!, opts), real).toMatch(/credentials/);
    }
    const win = { home: 'C:\\Users\\u', platform: 'win32' as const };
    const roaming = 'C:\\Users\\u\\AppData\\Roaming';
    for (const rest of [
      'gcloud\\credentials.db',
      'GitHub CLI\\hosts.yml',
      'postgresql\\pgpass.conf',
    ]) {
      expect(deniedUploadReason(`${roaming}\\${rest}`, rest, win), rest).toMatch(/credentials/);
    }
    // Neighbours of the stores stay allowed.
    for (const [real, relative] of [
      ['/home/u/.config/gh/config.yml', '.config/gh/config.yml'],
      ['/home/u/docs/op/notes.txt', 'docs/op/notes.txt'],
      ['/home/u/hosts.yml', 'hosts.yml'],
    ]) {
      expect(deniedUploadReason(real!, relative!, opts), real).toBeUndefined();
    }
  });

  it('deny reasons ignore trailing dots and spaces and case', () => {
    const opts = { home: '/home/u', platform: 'linux' as const };
    expect(deniedUploadReason('/u/id_rsa.', 'id_rsa.', opts)).toMatch(/deny list/);
    expect(deniedUploadReason('/u/X.PEM ', 'X.PEM ', opts)).toMatch(/deny list/);
    expect(deniedUploadReason('/home/u/.SSH/known', '.SSH/known', opts)).toMatch(
      /credentials directory/,
    );
    expect(deniedUploadReason('/u/report.pdf', 'report.pdf', opts)).toBeUndefined();
    expect(
      deniedUploadReason('C:\\Users\\u\\AppData\\Roaming\\icloud-mcp\\audit.jsonl', 'audit.jsonl', {
        home: 'C:\\Users\\u',
        platform: 'win32',
      }),
    ).toMatch(/configuration directory/);
  });
});

describe('sanitizeFileName', () => {
  it('keeps ordinary names', () => {
    expect(sanitizeFileName('Report 2026.pdf')).toBe('Report 2026.pdf');
  });

  it('removes path separators so no name leaves the directory', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(sanitizeFileName('..\\..\\Windows\\System32\\x.dll')).toBe('_.._Windows_System32_x.dll');
    expect(sanitizeFileName('/etc/shadow')).toBe('_etc_shadow');
    expect(sanitizeFileName('C:\\Users\\x\\evil.txt')).toBe('C__Users_x_evil.txt');
    expect(sanitizeFileName('..')).toBe('attachment');
    expect(sanitizeFileName('')).toBe('attachment');
  });

  it('removes leading dots, trailing dots and spaces and Windows reserved characters', () => {
    expect(sanitizeFileName('.bashrc')).toBe('bashrc');
    expect(sanitizeFileName('  ..hidden')).toBe('hidden');
    expect(sanitizeFileName('evil.exe. . ')).toBe('evil.exe');
    expect(sanitizeFileName('a<b>c:d"e|f?g*h.txt')).toBe('a_b_c_d_e_f_g_h.txt');
    expect(sanitizeFileName('line\nbreak\ttab.txt')).toBe('line break tab.txt');
  });

  it('prefixes reserved Windows device names, in any case and with an extension', () => {
    for (const name of [
      'CON',
      'con.txt',
      'Nul.tar.gz',
      'COM1.log',
      'lpt9',
      'AUX',
      `COM${cp(0xb9)}.txt`,
      'CONIN$',
    ]) {
      expect(sanitizeFileName(name).startsWith('_'), name).toBe(true);
    }
    expect(sanitizeFileName('CONSOLE.txt')).toBe('CONSOLE.txt');
  });

  it('removes invisible and bidirectional characters that disguise extensions', () => {
    // "invoice" RIGHT-TO-LEFT OVERRIDE "fdp.exe" displays as invoiceexe.pdf
    const name = sanitizeFileName(`invoice${cp(0x202e)}fdp.exe`);
    expect(name).toBe('invoicefdp.exe');
    expect(isDangerousName(name)).toBe(true);
    expect(sanitizeFileName(`a${cp(0x200b)}b${cp(0xe0041)}.txt`)).toBe('ab.txt');
  });

  it('limits names to 120 characters and keeps the extension', () => {
    const name = sanitizeFileName(`${'a'.repeat(300)}.pdf`);
    expect([...name]).toHaveLength(120);
    expect(name.endsWith('.pdf')).toBe(true);
    const emoji = sanitizeFileName(`${cp(0x1f600).repeat(200)}.txt`);
    expect([...emoji].length).toBeLessThanOrEqual(120);
  });

  it('recognizes dangerous extensions case insensitively', () => {
    for (const n of ['a.exe', 'a.EXE', 'a.Ps1', 'a.js', 'a.lnk', 'b.tar.sh', 'x.vhdx', 'y.appx']) {
      expect(isDangerousName(n), n).toBe(true);
    }
    for (const n of ['a.pdf', 'a.txt', 'exe', 'a.exe.blocked', 'a.json']) {
      expect(isDangerousName(n), n).toBe(false);
    }
  });

  it('recognizes shortcuts, script containers, desktop launchers and Office files with macros', () => {
    const added = [
      'pif', 'chm', 'url', 'scf', 'msp', 'application', 'appref-ms', 'library-ms', 'search-ms',
      'settingcontent-ms', 'xll', 'wsc', 'sct', 'inf', 'desktop', 'terminal', 'fileloc', 'inetloc',
      'webloc', 'workflow', 'scpt', 'action', 'docm', 'xlsm', 'pptm',
      'dotm', 'xltm', 'xlam', 'xla', 'xlm', 'ppam', 'ppa', 'ppsm', 'potm', 'sldm',
      'msc', 'mst', 'psm1', 'vb', 'ws', 'tool', 'jnlp', 'shs', 'shb', 'gadget',
      'xlsb', 'xls', 'doc', 'dot', 'xlt', 'ppt', 'pps', 'vsdm', 'vstm', 'accdb', 'mdb', 'accde',
      'mde', 'adp', 'one', 'appimage', 'ps1xml', 'psd1', 'diagcab', 'hlp',
      'pot', 'vsd', 'vss', 'vst', 'pub', 'xlw', 'mda', 'ade', 'slk', 'iqy',
      'msu', 'cab', 'cer', 'py', 'pyw', 'pl', 'ksh', 'wsb', 'xbap', 'vsmacros', 'printerexport',
      'applescript', 'mpkg', 'prefpane', 'deb', 'rpm', 'flatpakref',
    ]; // prettier-ignore
    for (const ext of added) {
      expect(isDangerousName(`invoice.${ext}`), ext).toBe(true);
      expect(isDangerousName(`invoice.${ext.toUpperCase()}`), ext).toBe(true);
    }
    for (const n of ['a.docx', 'a.xlsx', 'a.pptx', 'a.ppsx', 'a.vsdx', 'a.urls', 'a.information']) {
      expect(isDangerousName(n), n).toBe(false);
    }
  });
});

describe('the documentation of .blocked', () => {
  it('names the usually harmless types the list catches and how to open them', () => {
    const harmless = [
      'cer',
      'crt',
      'pst',
      'theme',
      'tmp',
      'mat',
      'pcd',
      'doc',
      'pub',
      'vsd',
      'py',
      'cab',
    ];
    for (const ext of harmless) expect(DANGEROUS_EXTENSIONS.has(ext), ext).toBe(true);
    const save = ALL_TOOLS.find((t) => t.name === 'icloud_attachment_save')!;
    expect(save.description).toMatch(/may run code or that Outlook blocks.*certificates.*renaming/);
    const config = readFileSync(new URL('../docs/configuration.md', import.meta.url), 'utf8');
    const security = readFileSync(new URL('../SECURITY.md', import.meta.url), 'utf8');
    for (const text of [config, security]) {
      for (const ext of ['cer', 'pst', 'tmp', 'doc', 'py', 'cab'])
        expect(text).toContain(`\`${ext}\``);
      expect(text).toMatch(/renam/i);
    }
  });
});

describe('saveDownload', () => {
  it('writes into the download directory and creates it', async () => {
    const store = createAttachmentStore(settings());
    const saved = await store.saveDownload('Report.pdf', Buffer.from('pdf'));
    expect(saved).toMatchObject({ name: 'Report.pdf', size: 3, blocked: false });
    expect(path.dirname(saved.path)).toBe(path.resolve(downloads));
    expect(readFileSync(saved.path, 'utf8')).toBe('pdf');
    if (!windows) {
      expect(statSync(saved.path).mode & 0o777).toBe(0o600);
      expect(statSync(downloads).mode & 0o777).toBe(0o700);
    }
  });

  it('never overwrites, a counter is appended', async () => {
    const store = createAttachmentStore(settings());
    const a = await store.saveDownload('notes.txt', Buffer.from('1'));
    const b = await store.saveDownload('notes.txt', Buffer.from('2'));
    const c = await store.saveDownload('notes.txt', Buffer.from('3'));
    expect([a.name, b.name, c.name]).toEqual(['notes.txt', 'notes (1).txt', 'notes (2).txt']);
    expect(readFileSync(a.path, 'utf8')).toBe('1');
  });

  it('keeps hostile names inside the download directory', async () => {
    const store = createAttachmentStore(settings());
    for (const name of [
      '../../escape.txt',
      '..\\..\\escape.txt',
      '/abs/escape.txt',
      'C:\\x\\escape.txt',
    ]) {
      const saved = await store.saveDownload(name, Buffer.from('x'));
      expect(path.dirname(saved.path)).toBe(path.resolve(downloads));
    }
    expect(existsSync(path.join(root, 'escape.txt'))).toBe(false);
    expect(readdirSync(root).sort()).toEqual(['downloads', 'outside', 'uploads']);
  });

  it('appends .blocked to dangerous extensions unless keepDangerousExtensions is set', async () => {
    const blocked = await createAttachmentStore(settings()).saveDownload(
      'setup.EXE',
      Buffer.from('MZ'),
    );
    expect(blocked).toMatchObject({ name: 'setup.EXE.blocked', blocked: true });
    // Same case as above: on a case sensitive file system 'setup.exe.blocked'
    // would not collide, and the counter is what this checks.
    const again = await createAttachmentStore(settings()).saveDownload(
      'setup.EXE',
      Buffer.from('MZ'),
    );
    expect(again.name).toBe('setup (1).EXE.blocked');
    const kept = await createAttachmentStore(
      settings({ keepDangerousExtensions: true }),
    ).saveDownload('tool.ps1', Buffer.from('x'));
    expect(kept).toMatchObject({ name: 'tool.ps1', blocked: false });
  });

  it('refuses attachments above maxDownloadBytes', async () => {
    await refused(
      createAttachmentStore(settings()).saveDownload('big.bin', Buffer.alloc(1001)),
      /maxDownloadBytes/,
    );
  });

  it.skipIf(windows)('does not follow a symlink planted at the target name', async () => {
    mkdirSync(downloads);
    const victim = file(outside, 'victim.txt', 'original');
    symlinkSync(victim, path.join(downloads, 'report.txt'));
    const saved = await createAttachmentStore(settings()).saveDownload(
      'report.txt',
      Buffer.from('new'),
    );
    expect(saved.name).toBe('report (1).txt');
    expect(readFileSync(victim, 'utf8')).toBe('original');
  });

  it('sets com.apple.quarantine on macOS without a shell', async () => {
    const calls: string[][] = [];
    const saved = await createAttachmentStore(settings(), {
      platform: 'darwin',
      xattr: (args) => {
        calls.push(args);
        return Promise.resolve();
      },
    }).saveDownload('a "b"; $(x).pdf', Buffer.from('x'));
    expect(saved).toMatchObject({ quarantine: true, warnings: [] });
    expect(calls).toHaveLength(1);
    const [flag, attr, value, target] = calls[0] ?? [];
    expect([flag, attr]).toEqual(['-w', 'com.apple.quarantine']);
    expect(value).toMatch(/^0081;[0-9a-f]{8,};icloud-mcp;$/);
    expect(target).toBe(saved.path);
  });

  it('saves the file with a warning when the quarantine attribute cannot be set', async () => {
    const saved = await createAttachmentStore(settings(), {
      platform: 'darwin',
      xattr: () => Promise.reject(Object.assign(new Error('nope'), { code: 'ENOENT' })),
    }).saveDownload('doc.pdf', Buffer.from('x'));
    expect(saved.quarantine).toBe(false);
    expect(readFileSync(saved.path, 'utf8')).toBe('x');
    expect(saved.warnings.join(' ')).toMatch(/com\.apple\.quarantine, ENOENT/);
  });

  it('leaves the quarantine attribute alone on other systems', async () => {
    let called = false;
    const saved = await createAttachmentStore(settings(), {
      platform: 'linux',
      xattr: () => {
        called = true;
        return Promise.resolve();
      },
    }).saveDownload('doc.pdf', Buffer.from('x'));
    expect(called).toBe(false);
    expect(saved).toMatchObject({ quarantine: false, warnings: [] });
  });

  it.skipIf(process.platform !== 'darwin')(
    'marks saved files with com.apple.quarantine on macOS',
    async () => {
      const saved = await createAttachmentStore(settings()).saveDownload(
        'doc.pdf',
        Buffer.from('x'),
      );
      expect(saved.quarantine).toBe(true);
      const { execFileSync } = await import('node:child_process');
      const value = execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', saved.path], {
        encoding: 'utf8',
      });
      expect(value).toMatch(/^0081;[0-9a-f]+;icloud-mcp;/);
    },
  );

  it.skipIf(!windows)('marks saved files with Zone.Identifier ZoneId=3 on Windows', async () => {
    const saved = await createAttachmentStore(settings()).saveDownload('doc.pdf', Buffer.from('x'));
    expect(saved.zoneIdentifier).toBe(true);
    expect(readFileSync(`${saved.path}:Zone.Identifier`, 'utf8')).toContain('ZoneId=3');
  });
});

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import {
  mkdir,
  open,
  readlink,
  realpath,
  stat,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CONFIG_FILE_NAME, defaultConfigDir, expandHome } from '../config/paths.js';
import type { AttachmentSettings, Settings } from '../config/types.js';
import { PolicyError } from '../icloud/errors.js';
import type { SecretRef } from '../secrets/types.js';
import { ownDraftsPath } from '../safety/own-drafts.js';
import { untrustedStatePath } from '../safety/untrusted-state.js';

/** The state file of the upload links, src/server/uploads/store.ts (UPLOADS_FILE). */
const UPLOADS_STATE_FILE = 'uploads.json';
import { sanitizeText } from '../safety/untrusted.js';

/*
 * Where attachments may be read from and written to, docs/architecture.md,
 * "Untrusted content and prompt injection", item 5:
 *
 * - Downloads go only into attachments.downloadDir, with a sanitized name,
 *   never overwriting, dangerous extensions get `.blocked`, and the file is
 *   marked as downloaded from the internet: a Zone.Identifier stream on
 *   Windows, the com.apple.quarantine attribute on macOS.
 * - Uploads are read only from attachments.uploadDirs. The real path (after
 *   symlinks) must be inside one of them, the file must be a regular file
 *   below maxUploadBytes, and a fixed deny list applies inside the allowed
 *   directories too. So do the files the settings name as secret or state
 *   (protectedFilesOf), compared by device and inode of the opened file, so
 *   a hard link or another spelling of the path does not get around it.
 *
 * An agent that follows instructions from a mail decides the file names on
 * both sides, so every name is treated as hostile.
 */

/**
 * Extensions that run code, open a location or a program, or change the
 * system on a double click (Windows, macOS and Linux desktops), and Office
 * files with macros.
 */
export const DANGEROUS_EXTENSIONS = new Set([
  'exe', 'com', 'scr', 'bat', 'cmd', 'ps1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh',
  'msi', 'msix', 'lnk', 'hta', 'cpl', 'jar', 'reg', 'sh', 'command', 'app', 'pkg',
  'dmg', 'iso', 'img', 'vhd', 'vhdx', 'appx',
  'pif', 'chm', 'url', 'scf', 'msp', 'application', 'appref-ms', 'library-ms',
  'search-ms', 'settingcontent-ms', 'xll', 'wsc', 'sct', 'inf', 'desktop', 'terminal',
  'fileloc', 'inetloc', 'webloc', 'workflow', 'scpt', 'action', 'tool',
  // Script hosts and consoles: PowerShell modules, VBScript, Windows Script, MMC, Java Web Start.
  'psm1', 'ps1xml', 'psd1', 'vb', 'ws', 'msc', 'mst', 'jnlp', 'shs', 'shb', 'gadget',
  'diagcab', 'hlp', 'appimage', 'one',
  /*
   * The rest of the attachment types Outlook blocks as level 1 (Microsoft's list of file types
   * that run code or change the system when opened), checked against this list as the source.
   */
  'ade', 'adp', 'appcontent-ms', 'asp', 'aspx', 'asx', 'bas', 'bgi', 'cab', 'cer', 'cnt',
  'crt', 'csh', 'der', 'fxp', 'grp', 'hpj', 'htc', 'ins', 'isp', 'its', 'ksh', 'mad', 'maf',
  'mag', 'mam', 'maq', 'mar', 'mas', 'mat', 'mau', 'mav', 'maw', 'mcf', 'mda', 'mdt', 'mdw',
  'mdz', 'msh', 'msh1', 'msh2', 'mshxml', 'msh1xml', 'msh2xml', 'msu', 'ops', 'osd', 'pcd',
  'pl', 'plg', 'prf', 'prg', 'printerexport', 'ps2', 'ps2xml', 'psc1', 'psc2', 'psdm1', 'pst',
  'py', 'pyc', 'pyo', 'pyw', 'pyz', 'pyzw', 'theme', 'tmp', 'udl', 'vbp', 'vsmacros', 'vsw',
  'webpnp', 'website', 'wsb', 'xbap', 'xnk', 'iqy', 'slk',
  // macOS and Linux bundles and installers that run code when opened.
  'applescript', 'scptd', 'mpkg', 'prefpane', 'osax', 'saver', 'kext', 'deb', 'rpm',
  'flatpakref', 'snap', 'run',
  // Office formats that can carry macros: the macro enabled ones, the binary formats of
  // Office 97 to 2003 (any of them can hold VBA), templates, add-ins, shows, Visio,
  // Publisher and Access.
  'docm', 'dotm', 'doc', 'dot', 'xlsm', 'xltm', 'xlsb', 'xls', 'xlt', 'xlw', 'xlam', 'xla',
  'xlm', 'pptm', 'potm', 'ppsm', 'ppam', 'ppa', 'ppt', 'pps', 'pot', 'sldm', 'vsdm', 'vstm',
  'vsd', 'vss', 'vst', 'pub', 'accdb', 'mdb', 'accde', 'mde',
]); // prettier-ignore

/** Directory names that are never read, wherever they appear in the path. */
const DENIED_DIRS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  // pass, the password store of the `pass` secret source.
  '.password-store',
  // 1Password CLI before version 2 kept its sessions here.
  '.op',
  // Bitwarden CLI data, also under Library/Application Support and AppData.
  'bitwarden cli',
]);

/*
 * Runs of path elements that hold credentials, matched anywhere in the real
 * path: the stores of the secret sources this server supports (1Password
 * CLI, Bitwarden Secrets Manager, desktop keyrings) and other common ones.
 */
const DENIED_RUNS: string[][] = [
  ['.config', 'op'],
  ['.config', 'bws'],
  ['.config', 'gcloud'],
  ['appdata', 'roaming', 'gcloud'],
  ['.config', 'gh', 'hosts.yml'],
  ['github cli', 'hosts.yml'],
  ['.local', 'share', 'keyrings'],
  ['.local', 'share', 'kwalletd'],
  ['microsoft', 'credentials'],
  ['.terraform.d', 'credentials.tfrc.json'],
];

/*
 * Name patterns refused for every path element below the upload directory.
 * Checked on the lower cased name with trailing dots and spaces removed,
 * because Windows ignores those (`id_rsa.` opens `id_rsa`).
 */
const DENIED_NAMES: RegExp[] = [
  /^\.env/,
  /\.pem$/,
  /\.key$/,
  /\.p12$/,
  /\.pfx$/,
  /^id_/,
  /\.kdbx$/,
  /\.keychain/,
  /\.ovpn$/,
  /^\.netrc$/,
  /^\.npmrc$/,
  /^\.git-credentials$/,
  /^\.vault-token$/,
  /^\.pgpass$/,
  /^pgpass\.conf$/,
  /^\.my\.cnf$/,
  /^\.mylogin\.cnf$/,
  /^credentials\.tfrc\.json$/,
];

const WINDOWS_RESERVED =
  /^(con|prn|aux|nul|com[0-9\u{b9}\u{b2}\u{b3}]|lpt[0-9\u{b9}\u{b2}\u{b3}]|conin\$|conout\$|clock\$)$/iu;
const MAX_NAME_CHARS = 120;
const ZONE_IDENTIFIER = '[ZoneTransfer]\r\nZoneId=3\r\n';
/** Flags of com.apple.quarantine: 0x0001 quarantined, 0x0080 downloaded by an agent. */
const QUARANTINE_FLAGS = '0081';
const XATTR = '/usr/bin/xattr';

const execFileAsync = promisify(execFile);

/** The value of com.apple.quarantine: flags, hex seconds since 1970, agent name. */
export function quarantineValue(now: Date = new Date()): string {
  return `${QUARANTINE_FLAGS};${Math.floor(now.getTime() / 1000).toString(16)};icloud-mcp;`;
}

async function runXattr(args: string[]): Promise<void> {
  // No shell: the path is one argument, whatever characters it has.
  await execFileAsync(XATTR, args, { timeout: 5000, windowsHide: true });
}

export interface AttachmentStoreOptions {
  /** Directory of the settings file, denied for uploads. */
  settingsDir?: string;
  /**
   * Absolute paths of files that are never uploaded, see protectedFilesOf.
   * Resolved on every upload, a file created later is protected too.
   */
  protectedFiles?: readonly string[];
  home?: string;
  platform?: NodeJS.Platform;
  /** Runs /usr/bin/xattr with these arguments, replaceable in tests. */
  xattr?: (args: string[]) => Promise<void>;
}

export interface UploadFile {
  /** Real path of the file. */
  path: string;
  /** File name to use in the message. */
  name: string;
  size: number;
}

export interface SavedDownload {
  /** Absolute path of the written file. */
  path: string;
  /** Final file name, after sanitizing, `.blocked` and the counter. */
  name: string;
  size: number;
  /** True when `.blocked` was appended. */
  blocked: boolean;
  /** True when the Windows Zone.Identifier stream was written. */
  zoneIdentifier: boolean;
  /** True when the macOS com.apple.quarantine attribute was set. */
  quarantine: boolean;
  /** Problems that did not stop the download, such as a mark that could not be set. */
  warnings: string[];
}

export interface AttachmentStore {
  /**
   * Checks an outbound attachment path and returns its real path and size.
   * Throws PolicyError when the path is not allowed. The file is opened and
   * the checks are repeated against the open handle (see openUpload), so the
   * path returned is the one the file was verified under. Use
   * readUploadFile to read the content.
   */
  resolveUploadFile(file: string): Promise<UploadFile>;
  /** resolveUploadFile plus the content, read through the checked handle. */
  readUploadFile(file: string): Promise<UploadFile & { content: Buffer }>;
  /** Writes an attachment into the download directory, see the module comment. */
  saveDownload(name: string, bytes: Uint8Array): Promise<SavedDownload>;
}

/** Lower case comparison on file systems that usually ignore case. */
function caseFold(p: string, platform: NodeJS.Platform): string {
  return platform === 'win32' || platform === 'darwin' ? p.toLowerCase() : p;
}

function pathApi(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** True when `child` is `parent` or below it. Both must be real, absolute paths. */
export function isInside(parent: string, child: string, platform = process.platform): boolean {
  const api = pathApi(platform);
  const rel = api.relative(caseFold(parent, platform), caseFold(child, platform));
  return rel === '' || (!rel.startsWith('..') && !api.isAbsolute(rel));
}

function deniedNameIn(segment: string): boolean {
  const name = segment.toLowerCase().replace(/[. ]+$/, '');
  return DENIED_DIRS.has(name) || DENIED_NAMES.some((re) => re.test(name));
}

/**
 * The reason a real upload path is refused by the fixed deny list, or
 * undefined. `relative` is the part below the upload directory.
 */
export function deniedUploadReason(
  real: string,
  relative: string,
  options: { settingsDir?: string; home: string; platform: NodeJS.Platform },
): string | undefined {
  const api = pathApi(options.platform);
  const all = real.split(/[\\/]+/).map((s) => s.toLowerCase().replace(/[. ]+$/, ''));
  if (all.some((s) => DENIED_DIRS.has(s))) return 'it is inside a credentials directory';
  for (let i = 0; i + 1 < all.length; i++) {
    if (all[i] === '.config' && all[i + 1] === 'icloud-mcp') {
      return 'it is inside the icloud-mcp configuration directory';
    }
    for (const run of DENIED_RUNS) {
      if (run.every((name, j) => all[i + j] === name)) {
        return 'it is a credentials file or inside a credentials directory';
      }
    }
  }
  if (options.settingsDir && isInside(options.settingsDir, real, options.platform)) {
    return 'it is inside the settings directory';
  }
  const appData = api.join(options.home, 'AppData', 'Roaming', 'icloud-mcp');
  if (options.platform === 'win32' && isInside(appData, real, options.platform)) {
    return 'it is inside the icloud-mcp configuration directory';
  }
  if (relative.split(/[\\/]+/).some(deniedNameIn)) {
    return 'its name is on the deny list for credentials and keys';
  }
  return undefined;
}

/** The paths of every `file` secret in a reference, including nested tokens. */
function secretFiles(ref: SecretRef | undefined, home: string): string[] {
  if (ref === undefined) return [];
  switch (ref.source) {
    case 'file':
      // As the file provider resolves it, src/secrets/providers/file.ts.
      return [path.resolve(expandHome(ref.path, home))];
    case 'bws':
      return secretFiles(ref.accessToken, home);
    case 'vault':
      return secretFiles(ref.token, home);
    default:
      return [];
  }
}

/**
 * The files of these settings that hold a secret or the server's own state,
 * none of them may leave as an attachment: every `file` secret (the app
 * password, ICLOUD_APP_PASSWORD_FILE in env-only mode, bws and vault tokens),
 * the TLS key of the HTTP server, the audit log at audit.path and at its
 * default place with their rotated copies, untrusted-state.json,
 * own-drafts.json and uploads.json (the hashes of the upload links).
 * `settingsDir` is the directory of the settings file, undefined in env-only
 * mode (then the default config directory, as openAuditLog does).
 */
export function protectedFilesOf(
  settings: Settings,
  options: { settingsDir?: string; env?: NodeJS.ProcessEnv; home?: string } = {},
): string[] {
  const home = options.home ?? homedir();
  const env = options.env !== undefined ? { env: options.env } : {};
  const configDir = options.settingsDir ?? defaultConfigDir({ ...env, home });
  const out: string[] = [];
  for (const account of Object.values(settings.accounts)) {
    out.push(...secretFiles(account.password, home));
  }
  const keyFile = settings.http.tls?.keyFile;
  if (keyFile) out.push(path.resolve(expandHome(keyFile, home)));
  const audit = settings.audit;
  const logs = [path.join(configDir, 'audit.jsonl')];
  if (audit.path !== undefined) logs.push(path.resolve(expandHome(audit.path, home)));
  for (const log of logs) {
    out.push(log);
    // Rotated copies, src/audit/audit.ts rotate(). A smaller keep can leave older ones behind.
    for (let i = 1; i <= Math.max(audit.keep, 10); i++) out.push(`${log}.${i}`);
  }
  const settingsPath =
    options.settingsDir !== undefined
      ? path.join(options.settingsDir, CONFIG_FILE_NAME)
      : undefined;
  const state = { settings, ...(settingsPath !== undefined ? { path: settingsPath } : {}) };
  const stateDir = path.dirname(untrustedStatePath(state, options.env));
  out.push(
    untrustedStatePath(state, options.env),
    ownDraftsPath(state, options.env),
    path.join(stateDir, UPLOADS_STATE_FILE),
  );
  return [...new Set(out)];
}

/**
 * A file name that is safe to create in the download directory: one path
 * element, no control or invisible characters, no characters Windows
 * refuses, no leading dots or spaces, no trailing dots or spaces, no
 * reserved Windows device name, at most 120 characters with the extension
 * kept. Never empty.
 */
export function sanitizeFileName(raw: string): string {
  let name = sanitizeText(raw).text.normalize('NFC');
  // Line breaks survive the text normalization, they have no place in a name.
  name = name.replace(/[\t\n]/g, ' ');
  name = name.replace(/[\\/]/g, '_');
  name = name.replace(/[<>:"|?*]/g, '_');
  name = name.replace(/^[. ]+/, '').replace(/[. ]+$/, '');
  name = name.replace(/\s+/g, ' ');
  const chars = [...name];
  if (chars.length > MAX_NAME_CHARS) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? [...name.slice(dot)] : [];
    if (ext.length > 0 && ext.length <= 16) {
      name = chars.slice(0, MAX_NAME_CHARS - ext.length).join('') + ext.join('');
    } else {
      name = chars.slice(0, MAX_NAME_CHARS).join('');
    }
    name = name.replace(/[. ]+$/, '');
  }
  const stem = name.split('.')[0] ?? '';
  if (WINDOWS_RESERVED.test(stem.trim())) name = `_${name}`;
  return name === '' ? 'attachment' : name;
}

/** The lower case last extension, or undefined. */
function extensionOf(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : undefined;
}

/** True when opening the name could run code. */
export function isDangerousName(name: string): boolean {
  const ext = extensionOf(name.replace(/[. ]+$/, ''));
  return ext !== undefined && DANGEROUS_EXTENSIONS.has(ext);
}

function withCounter(name: string, n: number): string {
  if (n === 0) return name;
  const blocked = name.endsWith('.blocked');
  const base = blocked ? name.slice(0, -'.blocked'.length) : name;
  const dot = base.lastIndexOf('.');
  const numbered = dot > 0 ? `${base.slice(0, dot)} (${n})${base.slice(dot)}` : `${base} (${n})`;
  return blocked ? `${numbered}.blocked` : numbered;
}

// eslint-disable-next-line no-control-regex
const PATH_CONTROL = /[\u0000-\u001f\u007f]/;

export function createAttachmentStore(
  settings: AttachmentSettings,
  options: AttachmentStoreOptions = {},
): AttachmentStore {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const api = pathApi(platform);

  async function realDirs(): Promise<string[]> {
    const out: string[] = [];
    for (const dir of settings.uploadDirs) {
      const expanded = expandHome(dir, home);
      if (!api.isAbsolute(expanded)) continue;
      try {
        out.push(await realpath(expanded));
      } catch {
        // A missing upload directory allows nothing.
      }
    }
    return out;
  }

  /**
   * Whether the open file is one of options.protectedFiles: same device and
   * inode (a hard link or another path to the same file), or the same real
   * path where the file system reports no inode. Missing files protect nothing.
   */
  async function isProtected(handle: FileHandle, real: string): Promise<boolean> {
    const files = options.protectedFiles ?? [];
    if (files.length === 0) return false;
    const opened = await handle.stat({ bigint: true });
    for (const file of files) {
      let other;
      try {
        other = await stat(file, { bigint: true });
      } catch {
        continue;
      }
      if (opened.ino !== 0n && opened.dev === other.dev && opened.ino === other.ino) return true;
      const otherReal = await realpath(file).catch(() => undefined);
      if (otherReal !== undefined && caseFold(otherReal, platform) === caseFold(real, platform)) {
        return true;
      }
    }
    return false;
  }

  /** Checks of the input string that need no file system access. */
  function expandUploadPath(file: string): string {
    if (settings.uploadDirs.length === 0) {
      throw new PolicyError(
        'Outbound attachments are switched off: attachments.uploadDirs is empty in the settings file.',
      );
    }
    if (typeof file !== 'string' || file.length === 0 || file.length > 4096) {
      throw new PolicyError('The attachment path is empty or too long.', 'invalid');
    }
    if (PATH_CONTROL.test(file)) {
      throw new PolicyError('The attachment path contains control characters.', 'invalid');
    }
    const expanded = expandHome(file, home);
    if (!api.isAbsolute(expanded)) {
      throw new PolicyError(
        'The attachment path must be absolute (or start with ~), relative paths are refused.',
        'invalid',
      );
    }
    // On Windows a colon after the drive letter names an alternate data stream.
    if (platform === 'win32' && expanded.slice(2).includes(':')) {
      throw new PolicyError('The attachment path names an alternate data stream.', 'invalid');
    }
    return expanded;
  }

  async function realOf(expanded: string): Promise<string> {
    try {
      return await realpath(expanded);
    } catch (err) {
      throw new PolicyError(
        `The attachment file cannot be read (${(err as NodeJS.ErrnoException).code ?? 'error'}).`,
        'not-found',
      );
    }
  }

  /** Refuses a real path outside attachments.uploadDirs or on the deny list. */
  async function checkRealPath(real: string): Promise<void> {
    const dir = (await realDirs()).find((d) => isInside(d, real, platform));
    if (dir === undefined) {
      throw new PolicyError(
        'The attachment is outside attachments.uploadDirs (symlinks are followed before the check).',
      );
    }
    const relative = api.relative(dir, real);
    const denied = deniedUploadReason(real, relative, {
      ...(options.settingsDir !== undefined ? { settingsDir: options.settingsDir } : {}),
      home,
      platform,
    });
    if (denied) throw new PolicyError(`The attachment is refused: ${denied}.`);
  }

  function changed(): PolicyError {
    return new PolicyError('The attachment changed while it was checked, try again.', 'changed');
  }

  /*
   * Opens an upload and proves that the open handle is the file at a path
   * that passes the checks. A check of the path alone does not hold:
   * O_NOFOLLOW only covers the last path element, so a directory between
   * the upload directory and the file (upload/sub) can be swapped for a
   * symlink (to ~/.aws) after the check and before the open. Order:
   *
   * 1. realpath and the checks, so nothing outside the upload directories
   *    is even opened in the normal case,
   * 2. open the real path with O_NOFOLLOW and fstat the handle,
   * 3. realpath again: it must give the same path, which is checked again,
   *    and stat of that path must give the device and inode of the handle,
   * 4. on Linux the kernel's path of the descriptor (/proc/self/fd) must be
   *    that path too, which no later swap can change.
   *
   * Any difference refuses the call.
   */
  async function openUpload(file: string): Promise<{ handle: FileHandle; checked: UploadFile }> {
    const expanded = expandUploadPath(file);
    const real = await realOf(expanded);
    await checkRealPath(real);
    const pre = await stat(real);
    if (!pre.isFile()) throw new PolicyError('The attachment is not a regular file.', 'invalid');
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    let handle: FileHandle;
    try {
      handle = await open(real, flags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // ELOOP: the last element became a symlink after realpath.
      if (code === 'ELOOP' || code === 'ENOENT') throw changed();
      throw new PolicyError(
        `The attachment file cannot be read (${code ?? 'error'}).`,
        'not-found',
      );
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new PolicyError('The attachment is not a regular file.', 'invalid');
      const again = await realOf(expanded);
      if (again !== real) throw changed();
      await checkRealPath(again);
      const now = await stat(again);
      if (now.dev !== info.dev || now.ino !== info.ino) throw changed();
      if (platform === 'linux' && process.platform === 'linux') {
        let kernelPath: string | undefined;
        try {
          kernelPath = await readlink(`/proc/self/fd/${handle.fd}`);
        } catch {
          // No /proc (a sandbox without it): steps 1 to 3 still apply.
        }
        if (kernelPath !== undefined && kernelPath !== again) throw changed();
      }
      if (await isProtected(handle, again)) {
        throw new PolicyError(
          'The attachment is refused: it is a file the settings name as a secret or as server state ' +
            '(password or token file, TLS key, audit log or untrusted-state.json).',
        );
      }
      if (info.size > settings.maxUploadBytes) {
        throw new PolicyError(
          `The attachment has ${info.size} bytes, attachments.maxUploadBytes allows ${settings.maxUploadBytes}.`,
          'too-large',
        );
      }
      return {
        handle,
        checked: { path: again, name: sanitizeFileName(api.basename(again)), size: info.size },
      };
    } catch (err) {
      await handle.close();
      throw err;
    }
  }

  async function resolveUploadFile(file: string): Promise<UploadFile> {
    const { handle, checked } = await openUpload(file);
    await handle.close();
    return checked;
  }

  async function readUploadFile(file: string): Promise<UploadFile & { content: Buffer }> {
    const { handle, checked } = await openUpload(file);
    try {
      const content = await handle.readFile();
      if (content.length > settings.maxUploadBytes) {
        throw new PolicyError('The attachment grew above attachments.maxUploadBytes.', 'too-large');
      }
      return { ...checked, size: content.length, content };
    } finally {
      await handle.close();
    }
  }

  async function saveDownload(name: string, bytes: Uint8Array): Promise<SavedDownload> {
    if (bytes.length > settings.maxDownloadBytes) {
      throw new PolicyError(
        `The attachment has ${bytes.length} bytes, attachments.maxDownloadBytes allows ${settings.maxDownloadBytes}.`,
        'too-large',
      );
    }
    const dir = expandHome(settings.downloadDir, home);
    if (!api.isAbsolute(dir)) {
      throw new PolicyError('attachments.downloadDir must be an absolute path.', 'invalid');
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const realDir = await realpath(dir);
    let safe = sanitizeFileName(name);
    const blocked = !settings.keepDangerousExtensions && isDangerousName(safe);
    if (blocked) safe = `${safe}.blocked`;

    for (let n = 0; n < 1000; n++) {
      const candidate = withCounter(safe, n);
      const target = api.join(realDir, candidate);
      if (api.dirname(target) !== realDir) {
        throw new PolicyError('The attachment name would leave the download directory.');
      }
      let handle;
      try {
        // wx: never overwrite, and never follow a symlink planted at the name.
        handle = await open(target, 'wx', 0o600);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw err;
      }
      try {
        await handle.writeFile(bytes);
      } finally {
        await handle.close();
      }
      let zoneIdentifier = false;
      if (platform === 'win32') {
        try {
          await writeFile(`${target}:Zone.Identifier`, ZONE_IDENTIFIER, { flag: 'w' });
          zoneIdentifier = true;
        } catch {
          // File systems without alternate data streams (FAT, network shares) cannot carry it.
        }
      }
      const warnings: string[] = [];
      let quarantine = false;
      if (platform === 'darwin') {
        try {
          await (options.xattr ?? runXattr)([
            '-w',
            'com.apple.quarantine',
            quarantineValue(),
            target,
          ]);
          quarantine = true;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          warnings.push(
            `the file was saved but not marked as downloaded (com.apple.quarantine, ${String(code ?? 'error')}), ` +
              'macOS will not warn before opening it',
          );
        }
      }
      return {
        path: target,
        name: candidate,
        size: bytes.length,
        blocked,
        zoneIdentifier,
        quarantine,
        warnings,
      };
    }
    throw new PolicyError('Too many files with this name in the download directory.', 'conflict');
  }

  return { resolveUploadFile, readUploadFile, saveDownload };
}

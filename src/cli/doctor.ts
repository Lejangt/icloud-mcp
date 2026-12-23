import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { untrustedDirProblem, untrustedFileProblem } from '../config/file-trust.js';
import type { LoadedSettings } from '../config/load.js';
import { expandHome } from '../config/paths.js';
import type { Settings } from '../config/types.js';
import { createPolicy } from '../policy/policy.js';
import {
  STALE_LOCK_MS,
  UNTRUSTED_MARK_TTL_MS,
  unsavedTraces,
  untrustedStatePath,
  validState,
} from '../safety/untrusted-state.js';
import { countOwnDrafts, ownDraftsPath } from '../safety/own-drafts.js';
import { insecureBindWarning, loadTlsFiles, tokenExpired } from '../server/http.js';
import { probeAccount, type AccountProbe } from './checks.js';
import { maxPositionals, runCommand, type ContextInput } from './common.js';
import type { CliContext } from './context.js';
import { CliError, messageOf } from './errors.js';
import { renderLine, renderReport, type CheckLine } from './report.js';
import { configLocation, loadForCli } from './settings-file.js';
import { computeToolStates, type ToolState } from './tools.js';

export interface DoctorResult {
  settings: CheckLine[];
  accounts: AccountProbe[];
  files: CheckLine[];
  http: CheckLine[];
  failures: number;
  warnings: number;
}

export interface DoctorOptions {
  /** Clock, for tests. */
  now?: number;
}

const POSIX_ONLY = 'not checked on Windows';

/** Owner and mode of a settings file and its directories, as the loader checks them. */
async function trustLines(ctx: CliContext, file: string): Promise<CheckLine[]> {
  if (ctx.platform === 'win32' || process.platform === 'win32') {
    return [{ status: 'skip', label: 'File trust', detail: POSIX_ONLY }];
  }
  const lines: CheckLine[] = [];
  try {
    const info = await stat(file);
    const problem = untrustedFileProblem('Settings file', {
      path: file,
      mode: info.mode,
      uid: info.uid,
    });
    if (problem) lines.push({ status: 'fail', label: 'File trust', detail: problem });
    else if ((info.mode & 0o044) !== 0) {
      lines.push({
        status: 'warn',
        label: 'File trust',
        detail: `${file} is readable by group or others (mode ${(info.mode & 0o777).toString(8)}). Run: chmod 600 ${JSON.stringify(file)}`,
      });
    }
    const dirs = new Set([path.dirname(file)]);
    dirs.add(await realpath(path.dirname(file)).catch(() => path.dirname(file)));
    for (const dir of dirs) {
      const d = await stat(dir);
      const dirProblem = untrustedDirProblem('settings file', {
        path: dir,
        mode: d.mode,
        uid: d.uid,
      });
      if (dirProblem) lines.push({ status: 'fail', label: 'File trust', detail: dirProblem });
    }
  } catch (err) {
    lines.push({ status: 'fail', label: 'File trust', detail: messageOf(err) });
  }
  if (lines.length === 0) {
    lines.push({
      status: 'ok',
      label: 'File trust',
      detail: 'owned by you, not writable by group or others',
    });
  }
  return lines;
}

/**
 * The audit log path: the directory must be private to the server user,
 * the file (when it exists) a regular file that passes the trust rules.
 * Nothing is created or written.
 */
async function auditLines(
  settings: Settings,
  loaded: LoadedSettings,
  ctx: CliContext,
): Promise<CheckLine[]> {
  if (!settings.audit.enabled) {
    return [{ status: 'warn', label: 'Audit log', detail: 'disabled (audit.enabled: false)' }];
  }
  const dir =
    loaded.path !== undefined ? path.dirname(loaded.path) : path.dirname(configLocation(ctx).path);
  const file =
    settings.audit.path !== undefined
      ? path.resolve(expandHome(settings.audit.path, ctx.home))
      : path.join(dir, 'audit.jsonl');
  return [(await privateFile('Audit log', file, ctx, 'created on the first server start')).line];
}

/** Checks a file the server writes next to the settings: trust, type, existence. */
async function privateFile(
  label: string,
  file: string,
  ctx: CliContext,
  missing: string,
): Promise<{ line: CheckLine; exists: boolean }> {
  const line = await privateFileLine(label, file, ctx, missing);
  return { line, exists: line.status === 'ok' && line.detail === file };
}

async function privateFileLine(
  label: string,
  file: string,
  ctx: CliContext,
  missing: string,
): Promise<CheckLine> {
  const posix = ctx.platform !== 'win32' && process.platform !== 'win32';
  const dir = path.dirname(file);
  try {
    const d = await stat(dir);
    if (posix) {
      const problem = untrustedDirProblem(label.toLowerCase(), {
        path: dir,
        mode: d.mode,
        uid: d.uid,
      });
      if (problem) return { status: 'fail', label, detail: problem };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'ok', label, detail: `${file}, ${missing}` };
    return { status: 'fail', label, detail: `${dir} cannot be read (${code ?? 'error'})` };
  }
  let info;
  try {
    info = await lstat(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'ok', label, detail: `${file}, ${missing}` };
    return { status: 'fail', label, detail: `${file} cannot be read (${code ?? 'error'})` };
  }
  if (info.isSymbolicLink()) {
    return { status: 'fail', label, detail: `${file} is a symlink, the server refuses it` };
  }
  if (!info.isFile()) return { status: 'fail', label, detail: `${file} is not a regular file` };
  if (posix) {
    const problem = untrustedFileProblem(label, { path: file, mode: info.mode, uid: info.uid });
    if (problem) return { status: 'fail', label, detail: problem };
  }
  return { status: 'ok', label, detail: file };
}

/**
 * untrusted-state.json: present and well formed, or not created yet. An
 * unusable file makes the server treat every client as having seen third
 * party content, so outbound calls are confirmed until it is fixed.
 */
async function untrustedStateLines(
  loaded: LoadedSettings,
  ctx: CliContext,
  now: number,
): Promise<CheckLine[]> {
  const file = untrustedStatePath(loaded, ctx.env);
  const label = 'Untrusted';
  const locks = [
    ...(await staleLockLines(label, file, now, UNTRUSTED_LOCK_HINTS)),
    ...(await unsavedLines(label, file)),
  ];
  const base = await privateFile(
    label,
    file,
    ctx,
    'created when a client first reads third party content',
  );
  if (!base.exists) return [base.line, ...locks];
  const lines = await untrustedStateContent(label, file, now);
  return [...lines, ...locks];
}

/** What to do about a stale `.lock.break` and a stale `.lock` of a state file. */
interface LockHints {
  brk: string;
  lock: string;
}

const UNTRUSTED_LOCK_HINTS: LockHints = {
  brk:
    'it keeps the state closed, every outbound call is confirmed. Delete it, the server uses the ' +
    'state again with its next write, no restart is needed',
  lock:
    'the server removes it itself unless an orphaned .lock.break blocks it. If the server reports ' +
    'the state as locked, delete both, no restart is needed',
};

const OWN_DRAFTS_LOCK_HINTS: LockHints = {
  brk:
    'new drafts are not recorded while it exists, so the draft tools cannot change them. Delete it, ' +
    'no restart is needed',
  lock:
    'the server removes it itself unless an orphaned .lock.break blocks it. If the server reports ' +
    'the list as locked, delete both, no restart is needed',
};

/**
 * The trace a server leaves when it could not save marks
 * (src/safety/untrusted-state.ts). Its next write takes it and counts every
 * client as marked for 24 hours, also when the state file was deleted.
 */
async function unsavedLines(label: string, file: string): Promise<CheckLine[]> {
  const found: string[] = [];
  for (const trace of unsavedTraces(file)) {
    let info;
    try {
      info = await lstat(trace);
    } catch {
      continue;
    }
    if (!info.isFile()) {
      return [{ status: 'fail', label, detail: `${trace} is not a regular file, delete it` }];
    }
    found.push(trace);
  }
  if (found.length === 0) return [];
  return [
    {
      status: 'warn',
      label,
      detail:
        `${found.join(' and ')}: a server could not save marks. With its next write the server ` +
        'counts every client as having received third party content for 24 hours',
    },
  ];
}

/**
 * Lock files of a state file older than STALE_LOCK_MS, left by a crashed
 * process. An orphaned `.lock.break` blocks every write until it is
 * deleted, the server then writes again without a restart. An old `.lock`
 * alone is removed by the server itself.
 */
async function staleLockLines(
  label: string,
  file: string,
  now: number,
  hints: LockHints,
): Promise<CheckLine[]> {
  const lines: CheckLine[] = [];
  for (const [lock, hint] of [
    [`${file}.lock.break`, hints.brk],
    [`${file}.lock`, hints.lock],
  ] as const) {
    let info;
    try {
      info = await lstat(lock);
    } catch {
      continue;
    }
    if (!info.isFile()) {
      lines.push({ status: 'fail', label, detail: `${lock} is not a regular file, delete it` });
    } else if (now - info.mtimeMs > STALE_LOCK_MS) {
      lines.push({
        status: 'fail',
        label,
        detail: `${lock} was left by a process that stopped: ${hint}`,
      });
    }
  }
  return lines;
}

async function untrustedStateContent(
  label: string,
  file: string,
  now: number,
): Promise<CheckLine[]> {
  try {
    const info = await stat(file);
    if (info.size > 32 * 1024 * 1024) {
      return [{ status: 'fail', label, detail: `${file} is larger than 32 MiB` }];
    }
    // The same check as the server's, a file it would not use is reported as such.
    const state = validState(JSON.parse(await readFile(file, 'utf8')) as unknown);
    const unsavedAt = state.unsavedAt;
    if (unsavedAt !== undefined && now - unsavedAt < UNTRUSTED_MARK_TTL_MS) {
      // Marks of a process that could not write were lost, so they hold for every client.
      return [
        {
          status: 'ok',
          label,
          detail:
            `${file}, every client counts as having received third party content until ` +
            `${new Date(unsavedAt + UNTRUSTED_MARK_TTL_MS).toISOString()} (marks could not be saved ` +
            'earlier, outbound calls are confirmed)',
        },
      ];
    }
    const marked = Object.values(state.clients).filter(
      (c) => c.seenAt !== undefined && now - c.seenAt < UNTRUSTED_MARK_TTL_MS,
    ).length;
    return [
      {
        status: 'ok',
        label,
        detail:
          `${file}, ${marked} client${marked === 1 ? '' : 's'} received third party content ` +
          'in the last 24 hours (their outbound calls are confirmed)',
      },
    ];
  } catch (err) {
    return [
      {
        status: 'fail',
        label,
        detail:
          `${file} cannot be used (${err instanceof SyntaxError ? 'not valid JSON' : messageOf(err)}). ` +
          'The server then confirms every outbound call. Delete the file to start fresh.',
      },
    ];
  }
}

/**
 * own-drafts.json, the list of drafts the server stored: present and well
 * formed, or not created yet. An unusable list makes icloud_draft_update
 * and icloud_draft_delete refuse every draft.
 */
async function ownDraftsLines(
  loaded: LoadedSettings,
  ctx: CliContext,
  now: number,
): Promise<CheckLine[]> {
  const file = ownDraftsPath(loaded, ctx.env);
  const label = 'Own drafts';
  const locks = await staleLockLines(label, file, now, OWN_DRAFTS_LOCK_HINTS);
  const base = await privateFile(
    label,
    file,
    ctx,
    'created with the first draft the server stores',
  );
  if (!base.exists) return [base.line, ...locks];
  try {
    const count = countOwnDrafts(file, now);
    return [
      {
        status: 'ok',
        label,
        detail: `${file}, ${count} draft${count === 1 ? '' : 's'} the server stored and may change`,
      },
      ...locks,
    ];
  } catch (err) {
    return [
      {
        status: 'fail',
        label,
        detail:
          `${file} cannot be used (${messageOf(err)}). icloud_draft_update and icloud_draft_delete ` +
          'refuse every draft until it is fixed. Delete the file to start fresh, the drafts in it then ' +
          "count as the user's.",
      },
      ...locks,
    ];
  }
}

async function httpLines(settings: Settings, now: number): Promise<CheckLine[]> {
  const http = settings.http;
  const lines: CheckLine[] = [];
  const tokens = Object.entries(http.tokens);
  const bind = `${http.host}:${http.port}${http.path}`;
  const oauth = http.oauth?.enabled === true ? http.oauth : undefined;
  if (oauth) {
    lines.push({
      status: 'ok',
      label: 'HTTP OAuth',
      detail:
        `public URL ${oauth.publicUrl ?? 'missing'}, profile ${oauth.profile}, ` +
        `registration ${oauth.registration}` +
        (oauth.apiNetworks.length > 0 ? `, API networks ${oauth.apiNetworks.join(' ')}` : ''),
    });
  }
  if (tokens.length === 0 && !oauth) {
    lines.push({
      status: 'skip',
      label: 'HTTP',
      detail: `no tokens, http serve is not set up (icloud-mcp http token add <name>)`,
    });
  } else if (tokens.length > 0) {
    lines.push({
      status: 'ok',
      label: 'HTTP',
      detail: `${tokens.length} token${tokens.length === 1 ? '' : 's'}, bind ${bind}, TLS ${http.tls ? 'on' : 'off'}`,
    });
  }
  const insecure = insecureBindWarning(http.host, http.tls !== undefined);
  if (insecure) lines.push({ status: 'warn', label: 'HTTP', detail: insecure });
  if (http.tls) {
    try {
      await loadTlsFiles(http.tls);
      lines.push({
        status: 'ok',
        label: 'HTTP TLS',
        detail: 'certificate and key readable and private',
      });
    } catch (err) {
      lines.push({ status: 'fail', label: 'HTTP TLS', detail: messageOf(err) });
    }
  }
  const expired = tokens.filter(([, t]) => tokenExpired(t.expires, now)).map(([name]) => name);
  if (expired.length > 0) {
    lines.push({
      status: 'warn',
      label: 'HTTP',
      detail: `expired token${expired.length === 1 ? '' : 's'}: ${expired.join(', ')}. Remove with icloud-mcp http token remove <name>`,
    });
  }
  return lines;
}

/** Tools that are off only because the older tool they follow is (src/config/follows.ts). */
function olderToolLines(settings: Settings): CheckLine[] {
  const lines: CheckLine[] = [];
  const add = (where: string, list: Array<{ tool: string; follows: string }>) => {
    if (list.length === 0) return;
    const shown = list.map((f) => `${f.tool} (${f.follows})`).join(', ');
    lines.push({
      status: 'ok',
      label: 'Tools',
      detail: `off ${where} without an entry, because the older tool they follow is off: ${shown}`,
    });
  };
  const base = createPolicy(settings).summary().disabledByOlderTool;
  add('in categories', base);
  for (const name of Object.keys(settings.profiles)) {
    const all = createPolicy(settings, name).summary().disabledByOlderTool;
    add(
      `in profile ${name}`,
      all.filter((f) => f.in === 'profile'),
    );
  }
  return lines;
}

/** How the active tools that change something ask, with the ones that may run unasked by name. */
function levelLines(settings: Settings, states: readonly ToolState[]): CheckLine[] {
  const changing = states.filter((s) => s.active && s.access !== 'read');
  if (changing.length === 0) return [];
  const allow = changing.filter((s) => s.level?.startsWith('allow'));
  const auto = changing.filter((s) => s.level?.includes('auto'));
  const lines: CheckLine[] = [
    {
      status: 'ok',
      label: 'Questions',
      detail:
        `${changing.filter((s) => s.level === 'ask').length} of ${changing.length} tools that change something ask ` +
        'before every call' +
        (allow.length > 0 ? `, without a question: ${allow.map((s) => s.name).join(', ')}` : ''),
    },
  ];
  if (auto.length > 0) {
    const set = [
      ...(settings.confirmChanges === 'auto' ? ['confirmChanges'] : []),
      ...(settings.confirmDestructive === 'auto' ? ['confirmDestructive'] : []),
      ...(settings.safety.outbound.confirm === 'auto' ? ['safety.outbound.confirm'] : []),
    ];
    lines.push({
      status: 'warn',
      label: 'Questions',
      detail:
        `${auto.length} tools run without a question when the client cannot ask (${set.join(', ')}: auto). ` +
        'Set always to have such calls refused',
    });
  }
  return lines;
}

/** Runs every check. Never puts a secret value into the result. */
export async function runDoctor(
  ctx: CliContext,
  only?: string,
  options: DoctorOptions = {},
): Promise<DoctorResult> {
  const now = options.now ?? Date.now();
  const lines: CheckLine[] = [];
  const location = configLocation(ctx);
  const fileExists = await stat(location.path).then(
    (s) => s.isFile(),
    () => false,
  );
  if (fileExists) lines.push(...(await trustLines(ctx, location.path)));

  let loaded: LoadedSettings;
  try {
    loaded = await loadForCli(ctx);
  } catch (err) {
    lines.push({ status: 'fail', label: 'Settings', detail: messageOf(err) });
    return {
      settings: lines,
      accounts: [],
      files: [],
      http: [],
      failures: lines.filter((l) => l.status === 'fail').length,
      warnings: lines.filter((l) => l.status === 'warn').length,
    };
  }
  const settings = loaded.settings;
  lines.unshift({
    status: 'ok',
    label: 'Settings',
    detail:
      loaded.source === 'file'
        ? `${loaded.path} is valid`
        : 'environment variables (env-only mode, no settings file)',
  });
  for (const warning of loaded.warnings) {
    // Reported by the file trust line already.
    if (/is readable by group or others/.test(warning)) continue;
    lines.push({ status: 'warn', label: 'Settings', detail: warning });
  }
  if (loaded.source === 'env' && ctx.env.ICLOUD_APP_PASSWORD) {
    lines.push({
      status: 'warn',
      label: 'Password',
      detail:
        'ICLOUD_APP_PASSWORD holds the password in plain text in the environment. ' +
        'Prefer ICLOUD_APP_PASSWORD_FILE or a settings file with a secret store.',
    });
  }
  const states = computeToolStates(settings, await ctx.catalog());
  lines.push({
    status: 'ok',
    label: 'Tools',
    detail:
      `${states.filter((s) => s.active).length} of ${states.length} active` +
      `${settings.readOnly ? ', global read-only' : ''} (details: icloud-mcp tools)`,
  });

  lines.push(...levelLines(settings, states), ...olderToolLines(settings));

  const usesKeyring = Object.values(settings.accounts).some(
    (a) =>
      a.password.source === 'keyring' ||
      (a.password.source === 'bws' && a.password.accessToken?.source === 'keyring') ||
      (a.password.source === 'vault' && a.password.token?.source === 'keyring'),
  );
  if (usesKeyring) {
    lines.push(
      (await ctx.keyring.available())
        ? { status: 'ok', label: 'Keychain', detail: 'OS keychain is available' }
        : {
            status: 'fail',
            label: 'Keychain',
            detail:
              'an account uses the OS keychain, but it is not available (optional package @napi-rs/keyring or no keychain service)',
          },
    );
  }

  const aliases = Object.keys(settings.accounts);
  if (only !== undefined && !aliases.includes(only)) {
    throw new CliError(
      `Unknown account "${only.slice(0, 40)}". Known accounts: ${aliases.join(', ') || 'none'}`,
    );
  }
  if (aliases.length === 0) {
    lines.push({
      status: 'fail',
      label: 'Accounts',
      detail: 'no accounts are configured, add one with icloud-mcp account add',
    });
  }
  const selected = only !== undefined ? [only] : aliases;
  const accounts = await Promise.all(
    selected.map((alias) =>
      probeAccount(ctx, alias, settings.accounts[alias]!, {
        settings,
        deep: true,
        ...(loaded.path !== undefined ? { settingsDir: path.dirname(loaded.path) } : {}),
      }),
    ),
  );

  const files = [
    ...(await auditLines(settings, loaded, ctx)),
    ...(await untrustedStateLines(loaded, ctx, now)),
    ...(await ownDraftsLines(loaded, ctx, now)),
  ];
  const http = await httpLines(settings, now);

  const all = [...lines, ...accounts.flatMap((a) => a.lines), ...files, ...http];
  return {
    settings: lines,
    accounts,
    files,
    http,
    failures: all.filter((l) => l.status === 'fail').length,
    warnings: all.filter((l) => l.status === 'warn').length,
  };
}

const HELP = `Usage: icloud-mcp doctor [alias] [--config <path>]

Checks the settings file and its permissions, then for every account (or
only [alias]): that the password can be read (the value is never shown) and
looks like an app-specific password, CalDAV, CardDAV, IMAP and SMTP login
(nothing is sent), allowlist patterns that match no calendar or mailbox,
reminder lists (none found means the account uses the new Reminders app,
which CalDAV does not expose) and duplicate messages in Sent (a hint for
mail.saveToSent). Finally the audit log path, untrusted-state.json and the
HTTP settings (plain HTTP on a non-loopback address, expired tokens).
Exits with 1 when a check fails.

Options:
  --config <path>   settings file
  -h, --help        show this help
`;

export function run(args: string[], ctx?: ContextInput): Promise<number> {
  return runCommand(
    {
      help: HELP,
      async run(parsed, ctx) {
        maxPositionals(parsed, 1);
        const c = ctx.color;
        const result = await runDoctor(ctx, parsed.positionals[0]);
        ctx.stdout(`${c.bold('icloud-mcp doctor')}  ${c.dim(configLocation(ctx).path)}\n\n`);
        for (const line of result.settings) ctx.stdout(renderLine(line, c));
        for (const report of result.accounts) {
          ctx.stdout('\n');
          ctx.stdout(renderReport(report.alias, report.appleId, report.lines, c));
        }
        if (result.files.length > 0 || result.http.length > 0) {
          ctx.stdout(`\n${c.bold('Server files and HTTP')}\n`);
          for (const line of [...result.files, ...result.http]) ctx.stdout(renderLine(line, c));
        }
        const warn = result.warnings
          ? `, ${result.warnings} warning${result.warnings === 1 ? '' : 's'}`
          : '';
        const summary =
          result.failures === 0
            ? c.green(`All checks passed${warn}.`)
            : c.red(`${result.failures} check${result.failures === 1 ? '' : 's'} failed${warn}.`);
        ctx.stdout(`\n${summary}\n`);
        return result.failures === 0 ? 0 : 1;
      },
    },
    args,
    ctx,
  );
}

import { constants, type Stats } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { ConfigError } from '../icloud/errors.js';
import type { SecretRef } from '../secrets/types.js';
import { untrustedDirProblem, untrustedFileProblem } from './file-trust.js';
import { followersOfList } from './follows.js';
import { resolveConfigPath } from './paths.js';
import {
  CATEGORY_IDS,
  type CatalogEntry,
  formatIssues,
  mailAddressOf,
  settingsSchema,
  type SettingsInput,
} from './schema.js';
import type { Settings } from './types.js';

export interface LoadSettingsOptions {
  /** Value of --config. */
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Tool catalog used to reject unknown tool names in the file and in
   * ICLOUD_MCP_DISABLE. Defaults to ALL_TOOLS from src/tools/catalog.ts.
   */
  catalog?: readonly CatalogEntry[];
}

export interface LoadedSettings {
  settings: Settings;
  source: 'file' | 'env';
  path?: string;
  warnings: string[];
}

const MAX_CONFIG_BYTES = 1024 * 1024;
const ENV_ACCOUNT_ALIAS = 'default';
const SETUP_HINT = 'Run `icloud-mcp setup` to create one.';

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off', '']);

/**
 * Parses a boolean environment variable. Unknown values are an error instead
 * of being guessed, so a typo cannot turn a safety switch off.
 */
function envFlag(env: NodeJS.ProcessEnv, name: string): boolean | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(value)) return true;
  if (FALSE_VALUES.has(value)) return false;
  throw new ConfigError(
    `${name} must be 1 or 0 (true/false, yes/no, on/off), got an unknown value`,
  );
}

async function defaultCatalog(): Promise<readonly CatalogEntry[]> {
  const mod = await import('../tools/catalog.js');
  return mod.ALL_TOOLS;
}

/**
 * Parses and validates settings YAML. Duplicate keys, YAML errors and schema
 * violations are errors. Values are never echoed in messages because a
 * misplaced secret could be one of them.
 */
export function parseSettingsText(text: string, origin = 'settings file'): Settings {
  const doc = parseDocument(text, { prettyErrors: true, uniqueKeys: true, merge: false });
  if (doc.errors.length > 0) {
    const first = doc.errors[0]!;
    throw new ConfigError(`${origin} is not valid YAML: ${first.message.split('\n')[0]}`);
  }
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 50 });
  } catch (err) {
    throw new ConfigError(`${origin} could not be read: ${(err as Error).message}`);
  }
  if (data === null || data === undefined) {
    throw new ConfigError(`${origin} is empty. ${SETUP_HINT}`);
  }
  return validateSettings(data, origin);
}

export function validateSettings(data: unknown, origin = 'settings'): Settings {
  const result = settingsSchema.safeParse(data);
  if (!result.success) {
    throw new ConfigError(`${origin} is invalid:\n${formatIssues(result.error)}`);
  }
  return result.data;
}

/**
 * Rejects tool names that the catalog does not know or that sit in the
 * wrong category, in the categories and in the lists of profiles.
 */
export function checkToolNames(settings: Settings, catalog: readonly CatalogEntry[]): void {
  if (catalog.length === 0) return;
  const byName = new Map(catalog.map((t) => [t.name, t]));
  const categoryIds = new Set<string>(CATEGORY_IDS);
  const problems: string[] = [];
  for (const [profile, value] of Object.entries(settings.profiles)) {
    for (const key of ['disable', 'ask'] as const) {
      for (const name of value[key] ?? []) {
        if (!categoryIds.has(name) && !byName.has(name)) {
          problems.push(
            `profiles.${profile}.${key}: unknown category or tool "${name.slice(0, 64)}"`,
          );
        }
      }
    }
  }
  for (const [category, value] of Object.entries(settings.categories)) {
    for (const name of Object.keys(value.tools)) {
      const tool = byName.get(name);
      if (!tool) problems.push(`categories.${category}.tools.${name}: unknown tool`);
      else if (tool.category !== category) {
        problems.push(
          `categories.${category}.tools.${name}: tool belongs to category "${tool.category}"`,
        );
      }
    }
  }
  if (problems.length > 0) {
    throw new ConfigError(
      `settings list tools that do not exist in this version (a typo would leave a tool enabled):\n${problems.join('\n')}`,
    );
  }
}

/**
 * Applies ICLOUD_MCP_READ_ONLY and ICLOUD_MCP_DISABLE. Both can only make
 * the settings stricter. Unknown names in ICLOUD_MCP_DISABLE are an error.
 */
export function applyEnvTightening(
  settings: Settings,
  env: NodeJS.ProcessEnv,
  catalog: readonly CatalogEntry[],
): Settings {
  const out: Settings = structuredClone(settings);
  if (envFlag(env, 'ICLOUD_MCP_READ_ONLY') === true) out.readOnly = true;
  const disable = env.ICLOUD_MCP_DISABLE;
  if (disable !== undefined) {
    const categoryIds = new Set<string>(CATEGORY_IDS);
    const byName = new Map(catalog.map((t) => [t.name, t]));
    const unknown: string[] = [];
    const names: string[] = [];
    for (const raw of disable.split(',')) {
      const name = raw.trim();
      if (name === '') continue;
      if (categoryIds.has(name)) {
        const current = out.categories[name] ?? { enabled: true, tools: {} };
        out.categories[name] = { ...current, enabled: false };
        continue;
      }
      const tool = byName.get(name);
      if (tool) {
        names.push(name);
        const current = out.categories[tool.category] ?? { enabled: true, tools: {} };
        out.categories[tool.category] = { ...current, tools: { ...current.tools, [name]: false } };
        continue;
      }
      unknown.push(name);
    }
    if (unknown.length > 0) {
      throw new ConfigError(
        `ICLOUD_MCP_DISABLE names unknown categories or tools: ${unknown
          .map((n) => JSON.stringify(n.slice(0, 64)))
          .join(', ')}`,
      );
    }
    // A tool without an entry follows by itself (toolSwitch), an entry of the file must not win.
    for (const { tool } of followersOfList(names, settings.categories)) {
      for (const category of Object.values(out.categories)) {
        if (Object.hasOwn(category.tools, tool)) category.tools[tool] = false;
      }
    }
  }
  return out;
}

function present(env: NodeJS.ProcessEnv, name: string): boolean {
  return env[name] !== undefined && env[name] !== '';
}

/**
 * Builds settings for env-only mode with a single account named "default":
 * ICLOUD_APPLE_ID, ICLOUD_APP_PASSWORD or ICLOUD_APP_PASSWORD_FILE (the 0.1
 * name ICLOUD_APP_SPECIFIC_PASSWORD with a warning), optional
 * ICLOUD_MAIL_ADDRESS. Read-only unless ICLOUD_MCP_ALLOW_WRITE=1.
 */
export function settingsFromEnv(env: NodeJS.ProcessEnv, warnings: string[] = []): Settings {
  const appleId = env.ICLOUD_APPLE_ID?.trim();
  if (!appleId) throw new ConfigError('Env-only mode needs ICLOUD_APPLE_ID.');
  const sources = [
    'ICLOUD_APP_PASSWORD',
    'ICLOUD_APP_PASSWORD_FILE',
    'ICLOUD_APP_SPECIFIC_PASSWORD',
  ].filter((name) => present(env, name));
  if (sources.length > 1) {
    throw new ConfigError(`Set only one of ${sources.join(', ')}.`);
  }
  if (sources.length === 0) {
    throw new ConfigError(
      'Env-only mode needs ICLOUD_APP_PASSWORD_FILE or ICLOUD_APP_PASSWORD (an app-specific password, not the Apple ID password).',
    );
  }
  const source = sources[0]!;
  if (source === 'ICLOUD_APP_SPECIFIC_PASSWORD') {
    warnings.push(
      'ICLOUD_APP_SPECIFIC_PASSWORD is deprecated, rename it to ICLOUD_APP_PASSWORD (or use ICLOUD_APP_PASSWORD_FILE).',
    );
  }
  // The plaintext password stays in the environment and is referenced, it is
  // never copied into the settings object.
  const password: SecretRef =
    source === 'ICLOUD_APP_PASSWORD_FILE'
      ? { source: 'file', path: env.ICLOUD_APP_PASSWORD_FILE! }
      : { source: 'env', name: source };
  const mailAddress = env.ICLOUD_MAIL_ADDRESS?.trim();
  const input: SettingsInput = {
    version: 1,
    readOnly: envFlag(env, 'ICLOUD_MCP_ALLOW_WRITE') !== true,
    defaultAccount: ENV_ACCOUNT_ALIAS,
    // Off as in a fresh settings file, env-only mode has no way to opt in to an action that cannot be undone.
    categories: { mail: { enabled: true, tools: { icloud_message_delete: false } } },
    accounts: {
      [ENV_ACCOUNT_ALIAS]: {
        appleId,
        password,
        ...(mailAddress ? { mail: { address: mailAddress } } : {}),
      },
    },
  };
  return validateSettings(input, 'environment configuration');
}

/**
 * Refuses directories through which another user could replace the
 * settings file: the directory as configured and, for a symlink, the
 * directory of the real file.
 */
async function checkSettingsDirs(file: string): Promise<void> {
  const dirs = new Set([path.dirname(path.resolve(file))]);
  try {
    dirs.add(path.dirname(await realpath(file)));
  } catch {
    // The file itself is opened and checked below, this only adds a directory.
  }
  for (const dir of dirs) {
    let info: Stats;
    try {
      info = await stat(dir);
    } catch {
      continue;
    }
    const problem = untrustedDirProblem('settings file', {
      path: dir,
      mode: info.mode,
      uid: info.uid,
    });
    if (problem) throw new ConfigError(problem);
  }
}

/**
 * Reads the settings file through one handle, so the checks apply to the
 * content that is parsed. On POSIX a file that is writable by group or
 * others, or owned by another user than the server user or root, is
 * refused, as is a directory through which it could be replaced. Readable
 * by group or others only gives a warning, the file holds no secrets.
 * Returns undefined when the file does not exist. The server and every CLI
 * command that reads the file before rewriting it use this function, so a
 * rewrite (mode 0600) can never turn untrusted content into trusted content.
 */
export async function readTrustedSettingsFile(
  file: string,
  warnings: string[] = [],
): Promise<string | undefined> {
  const posix = process.platform !== 'win32';
  if (posix) await checkSettingsDirs(file);
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw new ConfigError(
      `Cannot read settings file ${file}: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
    );
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ConfigError(`Settings path ${file} is not a file.`);
    if (info.size > MAX_CONFIG_BYTES) {
      throw new ConfigError(`Settings file ${file} is larger than 1 MiB.`);
    }
    if (posix) {
      const problem = untrustedFileProblem('Settings file', {
        path: file,
        mode: info.mode,
        uid: info.uid,
      });
      if (problem) throw new ConfigError(problem);
      if ((info.mode & 0o044) !== 0) {
        warnings.push(
          `Settings file ${file} is readable by group or others (mode ${(info.mode & 0o777).toString(8)}). Run: chmod 600 ${file}`,
        );
      }
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Loads the settings file (or env-only settings), validates it and applies
 * the env tightening switches.
 */
export async function loadSettings(options: LoadSettingsOptions = {}): Promise<LoadedSettings> {
  const env = options.env ?? process.env;
  const warnings: string[] = [];
  const resolved = resolveConfigPath({
    env,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });

  let fileStat: Stats | undefined;
  try {
    fileStat = await stat(resolved.path);
  } catch (err) {
    if (!isMissing(err)) {
      throw new ConfigError(
        `Cannot read settings file ${resolved.path}: ${(err as NodeJS.ErrnoException).code ?? 'error'}`,
      );
    }
  }

  let settings: Settings;
  let source: 'file' | 'env';
  if (fileStat) {
    if (!fileStat.isFile()) throw new ConfigError(`Settings path ${resolved.path} is not a file.`);
    if (env.ICLOUD_APPLE_ID) {
      warnings.push(
        `Both a settings file (${resolved.path}) and ICLOUD_APPLE_ID are present. The settings file wins, the ICLOUD_* account variables are ignored.`,
      );
    }
    const text = await readTrustedSettingsFile(resolved.path, warnings);
    if (text === undefined) {
      throw new ConfigError(`Settings file ${resolved.path} disappeared while it was read.`);
    }
    settings = parseSettingsText(text, `Settings file ${resolved.path}`);
    source = 'file';
  } else if (resolved.explicit) {
    throw new ConfigError(`Settings file ${resolved.path} does not exist. ${SETUP_HINT}`);
  } else if (env.ICLOUD_APPLE_ID) {
    settings = settingsFromEnv(env, warnings);
    source = 'env';
  } else {
    throw new ConfigError(
      `No settings found: ${resolved.path} does not exist and ICLOUD_APPLE_ID is not set. ${SETUP_HINT} ` +
        'Alternatively set ICLOUD_APPLE_ID and ICLOUD_APP_PASSWORD_FILE (or ICLOUD_APP_PASSWORD).',
    );
  }

  const catalog = options.catalog ?? (await defaultCatalog());
  checkToolNames(settings, catalog);
  settings = applyEnvTightening(settings, env, catalog);

  const mailEnabled = settings.categories.mail?.enabled !== false;
  for (const [alias, account] of Object.entries(settings.accounts)) {
    if (mailEnabled && mailAddressOf(account) === undefined) {
      warnings.push(
        `Account "${alias}": the Apple ID is not an iCloud Mail address and mail.address is not set, so mail tools fail for this account. Set mail.address or disable the mail category.`,
      );
    }
  }
  if (settings.http.oauth?.approvals !== undefined) {
    warnings.push(
      'http.oauth.approvals has no effect, there is no approval page any more. Remove it from the settings file.',
    );
  }
  if (Object.keys(settings.accounts).length === 0) {
    warnings.push(`No accounts are configured. ${SETUP_HINT}`);
  }

  return {
    settings,
    source,
    ...(source === 'file' ? { path: resolved.path } : {}),
    warnings,
  };
}

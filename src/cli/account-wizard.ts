import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import pc from 'picocolors';
import { validateSettings } from '../config/load.js';
import { expandHome } from '../config/paths.js';
import {
  ACCOUNT_ALIAS_PATTERN,
  accountSchema,
  type AccountSettingsInput,
  type CatalogEntry,
  formatIssues,
  ICLOUD_MAIL_DOMAINS,
  secretRefSchema,
} from '../config/schema.js';
import { OFF_WITHOUT_ENTRY } from '../config/levels.js';
import { DRAFT_TOOL_PREFIX, isDraftTool, type ToolPreset } from '../config/preset.js';
import type { AccountSettings, Settings, ToolSwitch } from '../config/types.js';
import {
  renderSettingsDocument,
  setDefaultAccountInDocument,
  upsertAccountInDocument,
  writeSettingsFile,
} from '../config/write.js';
import { registerSecret } from '../icloud/errors.js';
import { isAddress } from '../policy/glob.js';
import type { SecretRef } from '../secrets/types.js';
import { APPLE_ID_PASSWORD_WARNING, probeAccount, type AccountProbe } from './checks.js';
import type { CliContext } from './context.js';
import { describeSecretRef, printable } from './describe.js';
import { CancelledError, CliError, messageOf } from './errors.js';
import { KEYRING_SERVICE } from './keyring.js';
import type { Prompter, SelectOption } from './prompts.js';
import { renderLine } from './report.js';
import { checkSecretValue, looksLikeAppPassword } from './secret.js';
import { configDir, readConfigText, validateText, type ConfigLocation } from './settings-file.js';
import { resolveSecret } from '../secrets/resolve.js';

/*
 * The interactive steps shared by setup, account add and account edit. A
 * password typed here lives in memory only: it is registered for redaction,
 * reaches the login test through a private environment object and is
 * written to the OS keychain when the account is saved, never to the
 * settings file, stdout or an error text.
 */

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export const BWS_SERVERS = {
  us: 'https://vault.bitwarden.com',
  eu: 'https://vault.bitwarden.eu',
} as const;

export const APP_PASSWORD_HELP = [
  'icloud-mcp signs in with an app-specific password, never with your Apple ID password.',
  '',
  '  1. Open https://appleid.apple.com and sign in.',
  '  2. Go to Sign-In and Security > App-Specific Passwords.',
  '  3. Create one, for example named "icloud-mcp".',
  '',
  'It looks like xxxx-xxxx-xxxx-xxxx (16 lower case letters) and is shown once.',
  'Two-factor authentication must be on for your Apple ID. You can revoke the',
  'password there at any time, which locks icloud-mcp out without touching',
  'anything else.',
].join('\n');

export interface PendingKeyring {
  service: string;
  account: string;
  value: string;
  label: string;
}

export interface SecretChoice {
  /** The reference written to the settings file. */
  ref: SecretRef;
  /** Reference and environment used for the test before anything is stored. */
  testRef: SecretRef;
  testEnv: NodeJS.ProcessEnv;
  /** Keychain entries to write when the account is saved. */
  keyring: PendingKeyring[];
}

export interface AccountDraft {
  alias: string;
  account: AccountSettings;
  secret: SecretChoice;
}

/** Secret choice for an existing reference that is not changed. */
export function existingSecret(ref: SecretRef, env: NodeJS.ProcessEnv): SecretChoice {
  return { ref, testRef: ref, testEnv: env, keyring: [] };
}

/** Account settings with every default applied, as the loader would produce them. */
export function accountFrom(input: AccountSettingsInput, alias = 'account'): AccountSettings {
  const parsed = accountSchema.safeParse(input);
  if (!parsed.success) {
    throw new CliError(`account "${alias}" is invalid:\n${formatIssues(parsed.error)}`);
  }
  return parsed.data as AccountSettings;
}

/** Plain input of an account, for the document writers. */
export function accountInput(account: AccountSettings): AccountSettingsInput {
  return JSON.parse(JSON.stringify(account)) as AccountSettingsInput;
}

// ---------------------------------------------------------------------------
// Single steps

export async function promptAlias(
  p: Prompter,
  existing: ReadonlySet<string>,
  initial = 'personal',
): Promise<string> {
  const value = await p.text({
    message: 'Alias for this account (what tools accept as "account")',
    placeholder: 'personal',
    initialValue: existing.has(initial) ? '' : initial,
    validate: (v) => {
      const t = v.trim();
      if (!ACCOUNT_ALIAS_PATTERN.test(t)) {
        return 'Use lower case letters, digits, "_" and "-" (max 32, starting with a letter or digit).';
      }
      if (existing.has(t)) return `"${t}" already exists. Use icloud-mcp account edit.`;
      return undefined;
    },
  });
  return value.trim();
}

export async function promptAppleId(p: Prompter, initial?: string): Promise<string> {
  const value = await p.text({
    message: 'Apple ID (the mail address you sign in to iCloud with)',
    placeholder: 'jane@icloud.com',
    ...(initial !== undefined ? { initialValue: initial } : {}),
    validate: (v) =>
      isAddress(v.trim()) ? undefined : 'Enter a plain mail address like jane@icloud.com.',
  });
  return value.trim();
}

function isICloudDomain(address: string): boolean {
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  return ICLOUD_MAIL_DOMAINS.includes(domain);
}

/**
 * The iCloud Mail address, used for IMAP and SMTP login. Defaults to the
 * Apple ID when that is an icloud.com, me.com or mac.com address. Undefined
 * when the user has none (then the mail tools cannot be used).
 */
export async function promptMailAddress(
  p: Prompter,
  appleId: string,
  initial?: string,
): Promise<string | undefined> {
  const icloud = isICloudDomain(appleId);
  const value = await p.text({
    message: icloud
      ? 'iCloud Mail address (login for IMAP and SMTP)'
      : 'iCloud Mail address (your Apple ID is not an iCloud address, empty: no mail)',
    placeholder: 'jane@icloud.com',
    ...(initial !== undefined
      ? { initialValue: initial }
      : icloud
        ? { initialValue: appleId }
        : {}),
    defaultValue: '',
    validate: (v) => {
      const t = v.trim();
      if (t === '' && !icloud) return undefined;
      return isAddress(t) ? undefined : 'Enter a plain mail address like jane@icloud.com.';
    },
  });
  const t = value.trim();
  if (t === '') {
    p.warn(
      'Without an iCloud Mail address the mail tools cannot be used for this account. ' +
        'Calendars, reminders and contacts work.',
    );
    return undefined;
  }
  return t;
}

/**
 * Asks for the app-specific password with a hidden prompt. A value that does
 * not look like one is only taken after an explicit yes, because the Apple ID
 * password does not work and must not end up in the keychain.
 */
export async function promptPasswordValue(p: Prompter, alias: string): Promise<string> {
  for (;;) {
    const raw = await p.password({
      message: `App-specific password for "${alias}" (input is hidden)`,
      validate: (v) => {
        try {
          checkSecretValue(v);
          return undefined;
        } catch (err) {
          return (err as Error).message;
        }
      },
    });
    const value = checkSecretValue(raw);
    // Registered so it is scrubbed from anything printed later.
    registerSecret(value);
    if (looksLikeAppPassword(value)) return value;
    p.warn(APPLE_ID_PASSWORD_WARNING);
    const keep = await p.confirm({
      message: 'Use this value anyway? Never use your Apple ID password here.',
      initialValue: false,
    });
    if (keep) return value;
  }
}

// ---------------------------------------------------------------------------
// Secret source

type SourceId = 'keyring' | 'bws' | '1password' | 'vault' | 'pass' | 'file' | 'env' | 'command';

function checkRef(ref: unknown): SecretRef {
  const parsed = secretRefSchema.safeParse(ref);
  if (!parsed.success) throw new CliError(formatIssues(parsed.error));
  return parsed.data as SecretRef;
}

async function promptTokenValue(p: Prompter, message: string): Promise<string> {
  const value = await p.password({
    message,
    validate: (v) => {
      try {
        checkSecretValue(v);
        return undefined;
      } catch (err) {
        return (err as Error).message;
      }
    },
  });
  const trimmed = checkSecretValue(value);
  registerSecret(trimmed);
  return trimmed;
}

const testEnvName = () => `ICLOUD_MCP_SETUP_${randomBytes(4).toString('hex').toUpperCase()}`;

async function buildSource(
  ctx: CliContext,
  alias: string,
  source: SourceId,
  keyringAvailable: boolean,
): Promise<SecretChoice> {
  const p = ctx.prompter;
  const env = ctx.env;
  switch (source) {
    case 'keyring': {
      const value = await promptPasswordValue(p, alias);
      const name = testEnvName();
      return {
        ref: { source: 'keyring' },
        testRef: { source: 'env', name },
        testEnv: { [name]: value },
        keyring: [
          { service: KEYRING_SERVICE, account: alias, value, label: 'app-specific password' },
        ],
      };
    }
    case 'bws': {
      const secretId = await p.text({
        message: 'Bitwarden secret ID (UUID)',
        placeholder: '00000000-0000-0000-0000-000000000000',
        validate: (v) => (UUID_PATTERN.test(v.trim()) ? undefined : 'Enter a UUID.'),
      });
      const server = await p.select({
        message: 'Bitwarden server',
        options: [
          { value: 'us', label: 'US cloud', hint: BWS_SERVERS.us },
          { value: 'eu', label: 'EU cloud', hint: BWS_SERVERS.eu },
          { value: 'custom', label: 'Self-hosted or other URL' },
        ],
      });
      let serverUrl: string | undefined;
      if (server === 'eu') serverUrl = BWS_SERVERS.eu;
      if (server === 'custom') {
        serverUrl = (
          await p.text({
            message: 'Server URL',
            placeholder: 'https://bitwarden.example.com',
            validate: (v) => {
              try {
                const u = new URL(v.trim());
                return u.protocol === 'https:' && !u.username && !u.password
                  ? undefined
                  : 'Enter an https:// URL without credentials.';
              } catch {
                return 'Enter an https:// URL.';
              }
            },
          })
        ).trim();
      }
      const tokenOptions: SelectOption<string>[] = [
        {
          value: 'env',
          label: 'Environment variable BWS_ACCESS_TOKEN',
          hint: 'must be set in the environment of the MCP client',
        },
      ];
      if (keyringAvailable) {
        tokenOptions.unshift({ value: 'keyring', label: 'OS keychain', hint: 'recommended' });
      }
      const where = await p.select({
        message: 'Where does the Bitwarden access token come from?',
        options: tokenOptions,
      });
      const base = {
        source: 'bws' as const,
        secretId: secretId.trim(),
        ...(serverUrl !== undefined ? { serverUrl } : {}),
      };
      if (where === 'keyring') {
        const value = await promptTokenValue(p, 'Bitwarden access token (input is hidden)');
        const account = `${alias}-bws-access-token`;
        const name = testEnvName();
        return {
          ref: checkRef({ ...base, accessToken: { source: 'keyring', account } }),
          testRef: checkRef({ ...base, accessToken: { source: 'env', name } }),
          testEnv: { ...env, [name]: value },
          keyring: [{ service: KEYRING_SERVICE, account, value, label: 'Bitwarden access token' }],
        };
      }
      if (!env.BWS_ACCESS_TOKEN) {
        p.warn('BWS_ACCESS_TOKEN is not set in this shell, so the test below will fail.');
      }
      return existingSecret(checkRef(base), env);
    }
    case '1password': {
      const ref = await p.text({
        message: '1Password secret reference',
        placeholder: 'op://Private/iCloud MCP/password',
        validate: (v) =>
          v.trim().startsWith('op://') ? undefined : 'A reference starts with op://',
      });
      const account = (
        await p.text({
          message: '1Password account (optional, empty for the default)',
          defaultValue: '',
        })
      ).trim();
      return existingSecret(
        checkRef({ source: '1password', ref: ref.trim(), ...(account ? { account } : {}) }),
        env,
      );
    }
    case 'vault': {
      const binary = await p.select({
        message: 'Which CLI?',
        options: [
          { value: 'vault', label: 'HashiCorp Vault (vault)' },
          { value: 'bao', label: 'OpenBao (bao)' },
        ],
      });
      const mount = (await p.text({ message: 'KV mount', initialValue: 'secret' })).trim();
      const secretPath = await p.text({
        message: 'Secret path',
        placeholder: 'icloud/mcp',
        validate: (v) => (v.trim() === '' ? 'Enter a path.' : undefined),
      });
      const field = (await p.text({ message: 'Field', initialValue: 'password' })).trim();
      const address = (
        await p.text({
          message: 'Server address (optional, empty uses VAULT_ADDR or BAO_ADDR)',
          defaultValue: '',
        })
      ).trim();
      return existingSecret(
        checkRef({
          source: 'vault',
          path: secretPath.trim(),
          field,
          ...(mount ? { mount } : {}),
          ...(address ? { address } : {}),
          ...(binary === 'bao' ? { binary: 'bao' } : {}),
        }),
        env,
      );
    }
    case 'pass': {
      const name = await p.text({
        message: 'pass entry name',
        placeholder: 'icloud/app-password',
        validate: (v) => (v.trim() === '' ? 'Enter a name.' : undefined),
      });
      return existingSecret(checkRef({ source: 'pass', name: name.trim() }), env);
    }
    case 'file': {
      const input = (
        await p.text({
          message: 'Path of the file that holds the app-specific password',
          placeholder: '~/.config/icloud-mcp/personal.secret',
          validate: (v) => (v.trim() === '' ? 'Enter a path.' : undefined),
        })
      ).trim();
      // Relative paths would depend on the working directory of the MCP client.
      const filePath =
        input.startsWith('~') || path.isAbsolute(input) ? input : path.resolve(input);
      return existingSecret(checkRef({ source: 'file', path: filePath }), env);
    }
    case 'env': {
      const name = (
        await p.text({
          message: 'Name of the environment variable',
          initialValue: 'ICLOUD_APP_PASSWORD',
          validate: (v) =>
            ENV_NAME_PATTERN.test(v.trim())
              ? undefined
              : 'Enter a variable name like ICLOUD_APP_PASSWORD.',
        })
      ).trim();
      p.warn(
        'The variable must be set in the environment of the MCP client, which usually means ' +
          'the password sits in plain text in its config file. Prefer the keychain or a file.',
      );
      return existingSecret(checkRef({ source: 'env', name }), env);
    }
    case 'command': {
      const raw = await p.text({
        message: 'Command as JSON array, it prints the password on stdout',
        placeholder: '["my-tool", "get", "icloud"]',
        validate: (v) => {
          try {
            const parsed: unknown = JSON.parse(v);
            return Array.isArray(parsed) &&
              parsed.length > 0 &&
              parsed.every((a) => typeof a === 'string') &&
              parsed[0] !== ''
              ? undefined
              : 'Enter a non-empty array of strings.';
          } catch {
            return 'This is not valid JSON.';
          }
        },
      });
      p.info('The command runs without a shell and with a minimal environment.');
      return existingSecret(checkRef({ source: 'command', command: JSON.parse(raw) }), env);
    }
  }
}

/**
 * Asks where the app-specific password lives. A typed password (keychain)
 * is checked for its form, any other source is read once to check that it
 * works and has the right form. The value is never shown.
 */
export async function promptSecret(
  ctx: CliContext,
  alias: string,
  keyringAvailable: boolean,
): Promise<SecretChoice> {
  const p = ctx.prompter;
  const options: SelectOption<SourceId>[] = [
    { value: 'bws', label: 'Bitwarden Secrets Manager', hint: 'bws CLI' },
    { value: '1password', label: '1Password', hint: 'op CLI' },
    { value: 'vault', label: 'HashiCorp Vault or OpenBao', hint: 'vault or bao CLI' },
    { value: 'pass', label: 'pass', hint: 'the standard unix password manager' },
    { value: 'file', label: 'File', hint: 'readable by you only (chmod 600)' },
    { value: 'env', label: 'Environment variable', hint: 'set by the MCP client' },
    { value: 'command', label: 'Custom command', hint: 'prints the password on stdout' },
  ];
  if (keyringAvailable) {
    options.unshift({ value: 'keyring', label: 'OS keychain', hint: 'recommended' });
  } else {
    p.info('The OS keychain is not available here, so it is not offered.');
  }
  for (;;) {
    const source = await p.select({
      message: 'Where should the app-specific password live?',
      options,
    });
    let choice: SecretChoice;
    try {
      choice = await buildSource(ctx, alias, source, keyringAvailable);
    } catch (err) {
      if (err instanceof CancelledError) throw err;
      p.error(messageOf(err));
      continue;
    }
    if (source === 'keyring') return choice;
    const spin = p.spinner();
    spin.start(`Reading the password from ${describeSecretRef(choice.ref, alias)}`);
    try {
      const value = await resolveSecret(choice.testRef, { account: alias, env: choice.testEnv });
      registerSecret(value);
      spin.stop('The password could be read.');
      if (!looksLikeAppPassword(value)) p.warn(APPLE_ID_PASSWORD_WARNING);
      return choice;
    } catch (err) {
      spin.error(messageOf(err));
    }
    const next = await p.select({
      message: 'The password could not be read. What now?',
      options: [
        { value: 'again', label: 'Choose the source again' },
        {
          value: 'keep',
          label: 'Keep it anyway',
          hint: 'for example when only the MCP client has the variable or login',
        },
      ],
    });
    if (next === 'keep') return choice;
  }
}

// ---------------------------------------------------------------------------
// Login test

const MAX_LISTED = 25;

function listing(title: string, names: string[]): string {
  const shown = names.slice(0, MAX_LISTED).map((n) => `  ${printable(n, 80)}`);
  if (names.length > MAX_LISTED) shown.push(`  ... and ${names.length - MAX_LISTED} more`);
  return `${title}:\n${shown.length > 0 ? shown.join('\n') : '  (none)'}`;
}

/** Runs the login test for a draft and shows the result and what was found. */
export async function runChecks(
  ctx: CliContext,
  alias: string,
  account: AccountSettings,
  secret: SecretChoice,
  settings?: Settings,
): Promise<AccountProbe> {
  const p = ctx.prompter;
  const spin = p.spinner();
  spin.start('Testing CalDAV, CardDAV, IMAP and SMTP login (nothing is sent)');
  const probe = await probeAccount(ctx, alias, account, {
    settings: settings ?? validateSettings({ version: 1 }),
    secret: { ref: secret.testRef, env: secret.testEnv },
  });
  if (probe.failed) spin.error('The login test found problems.');
  else spin.stop('Login test finished.');
  const plain = pc.createColors(false);
  p.note(
    probe.lines.map((l) => renderLine(l, plain).replace(/^ {2}/, '').trimEnd()).join('\n'),
    `Account ${alias}`,
  );
  const found: string[] = [];
  if (probe.calendars) {
    found.push(
      listing(
        'Calendars',
        probe.calendars.map(
          (c) =>
            `${c.name}${c.components.includes('VTODO') && !c.components.includes('VEVENT') ? ' (reminders)' : ''}${c.writable ? '' : ' (read only)'}`,
        ),
      ),
    );
  }
  if (probe.mailboxes) {
    found.push(
      listing(
        'Mailboxes',
        probe.mailboxes.map((m) => m.path),
      ),
    );
  }
  if (found.length > 0) p.note(found.join('\n\n'), 'Found');
  return probe;
}

// ---------------------------------------------------------------------------
// Whole account

export interface PromptAccountOptions {
  existingAliases: ReadonlySet<string>;
  keyringAvailable: boolean;
  /** Settings of an existing file, for the categories the test respects. */
  settings?: Settings;
}

/** The full interactive flow for one new account: identity, password, login test. */
export async function promptNewAccount(
  ctx: CliContext,
  options: PromptAccountOptions,
): Promise<AccountDraft> {
  const p = ctx.prompter;
  let appleId = await promptAppleId(p);
  let mailAddress = await promptMailAddress(p, appleId);
  const alias = await promptAlias(p, options.existingAliases);
  let secret = await promptSecret(ctx, alias, options.keyringAvailable);
  for (;;) {
    const account = accountFrom(
      {
        appleId,
        password: secret.ref as AccountSettingsInput['password'],
        ...(mailAddress !== undefined ? { mail: { address: mailAddress } } : {}),
      },
      alias,
    );
    const probe = await runChecks(ctx, alias, account, secret, options.settings);
    if (probe.failed) {
      const next = await p.select({
        message: 'What now?',
        options: [
          { value: 'secret', label: 'Enter the password or choose its source again' },
          { value: 'identity', label: 'Change the Apple ID or the mail address' },
          { value: 'retest', label: 'Test again' },
          {
            value: 'save',
            label: 'Save anyway',
            hint: 'fix it later with icloud-mcp account edit',
          },
        ],
      });
      if (next === 'secret') secret = await promptSecret(ctx, alias, options.keyringAvailable);
      if (next === 'identity') {
        appleId = await promptAppleId(p, appleId);
        mailAddress = await promptMailAddress(p, appleId, mailAddress);
      }
      if (next !== 'save') continue;
    }
    const description = (
      await p.text({ message: 'Description (optional)', defaultValue: '' })
    ).trim();
    if (description) account.description = description;
    return { alias, account, secret };
  }
}

// ---------------------------------------------------------------------------
// Fresh settings file

export type Profile = 'readonly' | 'drafts' | 'everyday' | 'full';

// The drafts preset lives in src/config/preset.ts, the server evaluates it at run time.
export { DRAFT_TOOL_PREFIX, isDraftTool };

/**
 * True only for tools that always send (`outbound: true`). A function means
 * outbound depends on the call, as for icloud_event_delete, which deletes in
 * every case and only sometimes mails a cancellation, so it does not count.
 */
function isAlwaysOutbound(tool: CatalogEntry): boolean {
  return (tool as { outbound?: unknown }).outbound === true;
}

/**
 * Tool switches of a profile. readonly: global read-only. drafts: every read
 * plus the draft tools (isDraftTool), every other tool that is not a read is
 * switched off, so nothing is sent and no other mail, calendar, reminder or
 * contact is changed. The user sends the drafts from the mail app. The
 * profile is also stored as `toolPreset: drafts`, which the server evaluates
 * at run time: a tool of a later version that is not a read stays off
 * although no switch names it, and `config sync` adds it as off. everyday: changes and
 * mail with confirmation, but every destructive tool that is not purely
 * outbound is off (deleting calendars, events, reminders, contacts, groups,
 * mailboxes, mail for good), as are sharing and publishing calendars, trash
 * still works. full: nothing is off.
 *
 * Every tool that is not named here gets its preset when the file is
 * written. The tools a missing entry leaves off (OFF_WITHOUT_ENTRY) are
 * named: in a new file they ask, unless the profile leaves them out.
 */
export function profileSettings(
  profile: Profile,
  catalog: readonly CatalogEntry[],
): {
  readOnly: boolean;
  toolPreset?: ToolPreset;
  categories: Record<string, { tools: Record<string, ToolSwitch> }>;
} {
  const off = (tool: CatalogEntry): boolean => {
    if (profile === 'drafts') return tool.access !== 'read' && !isDraftTool(tool);
    if (profile !== 'everyday') return false;
    return (
      OFF_WITHOUT_ENTRY.has(tool.name) || (tool.access === 'destructive' && !isAlwaysOutbound(tool))
    );
  };
  const categories: Record<string, { tools: Record<string, ToolSwitch> }> = {};
  for (const tool of catalog) {
    if (!off(tool) && !OFF_WITHOUT_ENTRY.has(tool.name)) continue;
    (categories[tool.category] ??= { tools: {} }).tools[tool.name] = off(tool) ? 'off' : 'ask';
  }
  return {
    readOnly: profile === 'readonly',
    ...(profile === 'drafts' ? { toolPreset: 'drafts' } : {}),
    categories,
  };
}

export async function promptProfile(p: Prompter): Promise<Profile> {
  return p.select<Profile>({
    message: 'What may the agent do?',
    options: [
      {
        value: 'readonly',
        label: 'Read only',
        hint: 'recommended to start: read calendars, reminders, contacts and mail, change nothing',
      },
      {
        value: 'drafts',
        label: 'Read and drafts',
        hint: 'read everything, create, edit and delete mail drafts with attachments, send nothing',
      },
      {
        value: 'everyday',
        label: 'Everyday',
        hint: 'also create and change, move mail to the trash and send, each needs your confirmation, nothing is deleted',
      },
      {
        value: 'full',
        label: 'Full',
        hint: 'everything, every change, deletion and send needs your confirmation',
      },
    ],
    initialValue: 'readonly',
  });
}

/*
 * Credential directories below the home directory that an upload directory
 * must not contain. Mirrors DENIED_DIRS and the ".config/icloud-mcp" rule of
 * src/policy/attachments.ts, test/cli-setup.test.ts checks that every entry
 * is refused there as well.
 */
export const UPLOAD_DENIED_HOME_DIRS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  path.join('.config', 'icloud-mcp'),
] as const;

const UPLOAD_DENIED_NAMES = new Set<string>(
  UPLOAD_DENIED_HOME_DIRS.filter((d) => !d.includes(path.sep)),
);

/**
 * Resolves symlinks of the longest existing part of an absolute path and
 * appends the rest, so a link like ~/outbox -> ~/.ssh is judged by its
 * target. Paths that do not exist yet keep their missing tail as typed.
 */
function realPathOf(absolute: string): string {
  let existing = absolute;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync.native(existing), ...rest.reverse());
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return absolute;
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

/** True when `dir` is `target` or one of its parent directories. */
function containsOrIs(dir: string, target: string): boolean {
  return dir === target || target.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
}

/** Problem of an upload directory, or undefined when it may be used. */
export function uploadDirProblem(
  dir: string,
  home: string,
  settingsDir: string,
): string | undefined {
  if (!dir.startsWith('~') && !path.isAbsolute(dir)) {
    return `"${dir}" is not an absolute path (or one starting with ~).`;
  }
  const typed = path.resolve(expandHome(dir, home));
  const resolved = realPathOf(typed);
  const shown = resolved === typed ? dir : `${dir} (which resolves to ${resolved})`;
  if (resolved === path.parse(resolved).root)
    return 'The root directory cannot be an upload directory.';
  const homeDirs = new Set([path.resolve(home), realPathOf(path.resolve(home))]);
  if (homeDirs.has(resolved)) {
    return 'Your whole home directory holds keys and credentials, choose a subdirectory.';
  }
  for (const settings of new Set([
    path.resolve(settingsDir),
    realPathOf(path.resolve(settingsDir)),
  ])) {
    if (containsOrIs(resolved, settings)) {
      return `${shown} contains the settings directory ${settings}, choose another directory.`;
    }
  }
  const name = path
    .basename(resolved)
    .toLowerCase()
    .replace(/[. ]+$/, '');
  if (UPLOAD_DENIED_NAMES.has(name)) {
    return `${shown} is a credentials directory, choose another directory.`;
  }
  for (const base of homeDirs) {
    for (const name of UPLOAD_DENIED_HOME_DIRS) {
      const denied = path.join(base, name);
      for (const target of new Set([denied, realPathOf(denied)])) {
        if (containsOrIs(resolved, target)) {
          return `${shown} contains the credentials directory ${target}, choose another directory.`;
        }
      }
    }
  }
  return undefined;
}

/** Directories from which mail attachments may be sent. Empty: none. */
export async function promptUploadDirs(
  ctx: CliContext,
  location: ConfigLocation,
): Promise<string[]> {
  const p = ctx.prompter;
  const split = (v: string) =>
    v
      .split(',')
      .map((d) => d.trim())
      .filter((d) => d !== '');
  const raw = await p.text({
    message: 'Directories from which attachments may be sent, separated by commas (empty: none)',
    placeholder: '~/Documents/outbox',
    defaultValue: '',
    validate: (v) => {
      for (const dir of split(v)) {
        const problem = uploadDirProblem(dir, ctx.home, configDir(location));
        if (problem) return problem;
      }
      return undefined;
    },
  });
  const dirs = split(raw).map((d) => (d.startsWith('~') ? d : path.resolve(d)));
  for (const dir of dirs) {
    const info = await stat(path.resolve(expandHome(dir, ctx.home))).catch(() => undefined);
    if (!info?.isDirectory())
      p.warn(`${dir} does not exist yet, create it before sending attachments.`);
  }
  return dirs;
}

// ---------------------------------------------------------------------------
// Saving

export interface FreshFileOptions {
  profile: Profile;
  uploadDirs: string[];
}

export interface SaveResult {
  path: string;
  created: boolean;
  keyringStored: string[];
}

/**
 * Stores pending keychain entries, then writes the settings file: a new,
 * complete commented document, or the account added to or replaced in the
 * existing one. The final text is validated before anything is stored.
 */
export async function saveAccount(
  ctx: CliContext,
  location: ConfigLocation,
  draft: AccountDraft,
  options: { makeDefault?: boolean; fresh?: FreshFileOptions } = {},
): Promise<SaveResult> {
  const catalog = await ctx.catalog();
  const existing = await readConfigText(location.path);
  let text: string;
  if (existing === undefined) {
    const fresh = options.fresh ?? { profile: 'readonly', uploadDirs: [] };
    const profile = profileSettings(fresh.profile, catalog);
    const settings = validateSettings(
      {
        version: 1,
        readOnly: profile.readOnly,
        ...(profile.toolPreset !== undefined ? { toolPreset: profile.toolPreset } : {}),
        defaultAccount: draft.alias,
        accounts: { [draft.alias]: accountInput(draft.account) },
        attachments: { uploadDirs: fresh.uploadDirs },
        categories: profile.categories,
      },
      'the new settings',
    );
    text = renderSettingsDocument(settings, catalog);
  } else {
    validateText(existing, catalog, `Settings file ${location.path}`);
    text = upsertAccountInDocument(existing, draft.alias, accountInput(draft.account));
    if (options.makeDefault) text = setDefaultAccountInDocument(text, draft.alias);
  }
  // Validate before any side effect.
  validateText(text, catalog, 'the new settings');
  const stored: string[] = [];
  for (const entry of draft.secret.keyring) {
    try {
      await ctx.keyring.set(entry.service, entry.account, entry.value);
    } catch (err) {
      throw new CliError(`Cannot store the ${entry.label} in the OS keychain: ${messageOf(err)}`);
    }
    stored.push(`${entry.label} (${entry.service}/${entry.account})`);
  }
  await writeSettingsFile(location.path, text);
  return { path: location.path, created: existing === undefined, keyringStored: stored };
}

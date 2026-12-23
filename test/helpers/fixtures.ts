import { memoryAuditLog } from '../../src/audit/audit.js';
import { validateSettings } from '../../src/config/load.js';
import type { SettingsInput } from '../../src/config/schema.js';
import type { Settings, ToolSwitch } from '../../src/config/types.js';
import { OFF_WITHOUT_ENTRY } from '../../src/config/levels.js';
import type { AccountClients, AccountInfo, AccountRegistry } from '../../src/icloud/accounts.js';
import { resolveEndpoints } from '../../src/icloud/endpoints.js';
import { createPolicy } from '../../src/policy/policy.js';
import { createSafetySession } from '../../src/safety/session.js';
import type { ToolContext } from '../../src/server/registry.js';
import { ALL_TOOLS } from '../../src/tools/catalog.js';

/**
 * `categories` that let every tool run without a question, for tests of what
 * a tool does. The tools that are off without an entry stay off.
 */
export function allowTools(): Record<string, { tools: Record<string, ToolSwitch> }> {
  const out: Record<string, { tools: Record<string, ToolSwitch> }> = {};
  for (const tool of ALL_TOOLS) {
    if (OFF_WITHOUT_ENTRY.has(tool.name)) continue;
    (out[tool.category] ??= { tools: {} }).tools[tool.name] = 'allow';
  }
  return out;
}

/** A fake app-specific password, never a real one. */
export const FAKE_PASSWORD = 'abcd-efgh-ijkl-mnop';

/** Settings from schema input, with writes allowed unless the input says otherwise. */
export function settingsFrom(input: Partial<SettingsInput> = {}): Settings {
  return validateSettings({ version: 1, readOnly: false, ...input }, 'test settings');
}

/** Settings with one or more accounts named by alias. */
export function fakeSettings(
  aliases: string[] = ['personal'],
  input: Partial<SettingsInput> = {},
): Settings {
  const accounts: NonNullable<SettingsInput['accounts']> = {};
  for (const alias of aliases) {
    accounts[alias] = {
      appleId: `${alias}@icloud.com`,
      password: { source: 'env', name: 'TEST_PASSWORD' },
    };
  }
  return settingsFrom({ accounts, ...input });
}

function notUsed(alias: string, what: string): never {
  throw new Error(`fake account ${alias}: ${what} is not faked in this test`);
}

/** Fake clients for one account. Override the service methods a test needs. */
export function fakeAccountClients(
  alias: string,
  overrides: Partial<AccountClients> = {},
): AccountClients {
  return {
    alias,
    readOnly: false,
    endpoints: resolveEndpoints({}),
    caldav: async () => notUsed(alias, 'caldav'),
    carddav: async () => notUsed(alias, 'carddav'),
    imap: async () => notUsed(alias, 'imap'),
    smtp: async () => notUsed(alias, 'smtp'),
    imapConnection: async () => notUsed(alias, 'imapConnection'),
    smtpConnection: async () => notUsed(alias, 'smtpConnection'),
    ...overrides,
  };
}

/** Registry over fake clients, built to match `settings`. */
export function fakeAccounts(
  settings: Settings,
  clients: Record<string, AccountClients> = {},
): AccountRegistry & { requested: string[] } {
  const aliases = Object.keys(settings.accounts);
  const def = settings.defaultAccount ?? (aliases.length === 1 ? aliases[0] : undefined);
  const requested: string[] = [];
  return {
    requested,
    list: (): AccountInfo[] =>
      aliases.map((alias) => ({
        alias,
        appleId: settings.accounts[alias]!.appleId,
        readOnly: settings.readOnly || settings.accounts[alias]!.readOnly,
        isDefault: alias === def,
      })),
    aliases: () => [...aliases],
    defaultAlias: () => def,
    async get(alias?: string) {
      const key = alias ?? def;
      if (key === undefined || !aliases.includes(key)) {
        throw new Error(`Unknown account "${String(key)}". Known accounts: ${aliases.join(', ')}`);
      }
      requested.push(key);
      return clients[key] ?? fakeAccountClients(key);
    },
  };
}

/** A tool context for calling handlers directly. */
export function fakeContext(
  settings: Settings = fakeSettings(),
  overrides: Partial<ToolContext> = {},
): ToolContext {
  const accounts = fakeAccounts(settings);
  const alias = Object.keys(settings.accounts)[0] ?? 'personal';
  return {
    account: fakeAccountClients(alias),
    accounts,
    settings,
    policy: createPolicy(settings),
    session: createSafetySession(),
    audit: () => undefined,
    signal: new AbortController().signal,
    log: () => undefined,
    ...overrides,
  };
}

export { memoryAuditLog };

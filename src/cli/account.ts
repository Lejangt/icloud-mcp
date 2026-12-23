import { mailAddressOf } from '../config/schema.js';
import type { AccountSettings, Settings } from '../config/types.js';
import { removeAccountFromDocument, writeSettingsFile } from '../config/write.js';
import type { SecretRef } from '../secrets/types.js';
import {
  accountFrom,
  accountInput,
  existingSecret,
  promptAppleId,
  promptMailAddress,
  promptNewAccount,
  promptSecret,
  runChecks,
  saveAccount,
  type SecretChoice,
} from './account-wizard.js';
import { probeAccount } from './checks.js';
import {
  maxPositionals,
  renderTable,
  requireInteractive,
  runCommand,
  type ContextInput,
} from './common.js';
import type { CliContext } from './context.js';
import { describeAccount, describeSecretRef } from './describe.js';
import { CliError, messageOf, UsageError } from './errors.js';
import { KEYRING_SERVICE } from './keyring.js';
import { renderReport } from './report.js';
import {
  configDir,
  configLocation,
  loadForCli,
  readConfigText,
  requireConfigText,
  validateText,
  type ConfigLocation,
} from './settings-file.js';

export interface AccountRow {
  alias: string;
  appleId: string;
  mailAddress: string | null;
  readOnly: string;
  password: string;
  default: boolean;
  description?: string;
}

export function accountRows(settings: Settings): AccountRow[] {
  const aliases = Object.keys(settings.accounts);
  const def =
    settings.defaultAccount !== undefined && aliases.includes(settings.defaultAccount)
      ? settings.defaultAccount
      : aliases.length === 1
        ? aliases[0]
        : undefined;
  return aliases.map((alias) => {
    const account = settings.accounts[alias]!;
    const row: AccountRow = {
      alias,
      appleId: account.appleId,
      mailAddress: mailAddressOf(account) ?? null,
      readOnly: settings.readOnly ? 'yes (global)' : account.readOnly ? 'yes' : 'no',
      password: describeSecretRef(account.password, alias),
      default: alias === def,
    };
    if (account.description !== undefined) row.description = account.description;
    return row;
  });
}

function keyringTarget(
  ref: SecretRef,
  alias: string,
): { service: string; account: string } | undefined {
  if (ref.source !== 'keyring') return undefined;
  return { service: ref.service ?? KEYRING_SERVICE, account: ref.account ?? alias };
}

/**
 * Other accounts whose password is the same keychain entry. Deleting the
 * entry would break them, so account edit and account remove keep it.
 */
function keyringUsers(
  accounts: Settings['accounts'],
  target: { service: string; account: string },
  except: string,
): string[] {
  return Object.entries(accounts)
    .filter(([other, acc]) => {
      if (other === except) return false;
      const t = keyringTarget(acc.password, other);
      return t !== undefined && t.service === target.service && t.account === target.account;
    })
    .map(([other]) => other);
}

function keptMessage(target: { service: string; account: string }, users: string[]): string {
  return (
    `The keychain entry ${target.service}/${target.account} was kept, account${users.length === 1 ? '' : 's'} ` +
    `${users.map((a) => `"${a}"`).join(', ')} still use${users.length === 1 ? 's' : ''} it.`
  );
}

async function loadFile(ctx: CliContext): Promise<{
  location: ConfigLocation;
  text: string;
  settings: Settings;
}> {
  const location = configLocation(ctx);
  const text = await requireConfigText(location.path);
  const settings = validateText(text, await ctx.catalog(), `Settings file ${location.path}`);
  return { location, text, settings };
}

function unknownAccount(given: string, aliases: string[]): CliError {
  return new CliError(
    `Unknown account "${given.slice(0, 40)}". Known accounts: ${aliases.join(', ') || 'none'}`,
  );
}

async function pickAlias(
  ctx: CliContext,
  settings: Settings,
  given: string | undefined,
  verb: string,
): Promise<string> {
  const aliases = Object.keys(settings.accounts);
  if (given !== undefined) {
    if (!(given in settings.accounts)) throw unknownAccount(given, aliases);
    return given;
  }
  if (aliases.length === 0) throw new CliError('No accounts are configured. Run icloud-mcp setup.');
  if (aliases.length === 1) return aliases[0]!;
  if (!ctx.interactive) throw new UsageError(`name the account to ${verb}`);
  return ctx.prompter.select({
    message: `Which account do you want to ${verb}?`,
    options: aliases.map((a) => ({ value: a, label: a, hint: settings.accounts[a]!.appleId })),
  });
}

// ---------------------------------------------------------------------------

async function cmdList(ctx: CliContext, json: boolean): Promise<number> {
  const loaded = await loadForCli(ctx);
  const rows = accountRows(loaded.settings);
  if (json) {
    ctx.stdout(`${JSON.stringify(rows, null, 2)}\n`);
    return 0;
  }
  const c = ctx.color;
  ctx.stderr(`${c.dim(`Settings: ${loaded.path ?? 'environment (ICLOUD_APPLE_ID)'}`)}\n\n`);
  if (rows.length === 0) {
    ctx.stdout('No accounts are configured. Add one with: icloud-mcp account add\n');
    return 0;
  }
  ctx.stdout(
    renderTable(
      ['ALIAS', 'APPLE ID', 'MAIL', 'READ-ONLY', 'PASSWORD', 'DEFAULT'],
      rows.map((r) => [
        r.alias,
        r.appleId,
        r.mailAddress ?? '-',
        r.readOnly,
        r.password,
        r.default ? 'yes' : '',
      ]),
      (cell, _row, col) => (col === 0 ? c.bold(cell) : cell),
    ),
  );
  return 0;
}

async function cmdAdd(ctx: CliContext): Promise<number> {
  requireInteractive(ctx, 'account add');
  const location = configLocation(ctx);
  const text = await readConfigText(location.path);
  const settings =
    text === undefined
      ? undefined
      : validateText(text, await ctx.catalog(), `Settings file ${location.path}`);
  const p = ctx.prompter;
  p.intro('icloud-mcp account add');
  if (!settings) {
    p.info('There is no settings file yet. It is created read-only, see icloud-mcp setup.');
  }
  const aliases = new Set(Object.keys(settings?.accounts ?? {}));
  const draft = await promptNewAccount(ctx, {
    existingAliases: aliases,
    keyringAvailable: await ctx.keyring.available(),
    ...(settings ? { settings } : {}),
  });
  draft.account.readOnly = await p.confirm({
    message: `Make "${draft.alias}" read-only? (every change is refused before it is sent)`,
    initialValue: settings?.readOnly ?? true,
  });
  let makeDefault = false;
  if (aliases.size > 0) {
    makeDefault = await p.confirm({
      message: `Make "${draft.alias}" the default account?`,
      initialValue: settings?.defaultAccount === undefined,
    });
  }
  const saved = await saveAccount(ctx, location, draft, { makeDefault });
  for (const entry of saved.keyringStored) p.success(`Stored the ${entry} in the OS keychain.`);
  p.outro(`Account "${draft.alias}" saved to ${saved.path}`);
  return 0;
}

async function cmdEdit(ctx: CliContext, given: string | undefined): Promise<number> {
  requireInteractive(ctx, 'account edit');
  const { location, settings } = await loadFile(ctx);
  const alias = await pickAlias(ctx, settings, given, 'edit');
  const original = settings.accounts[alias]!;
  const p = ctx.prompter;
  p.intro(`icloud-mcp account edit ${alias}`);

  const account: AccountSettings = structuredClone(original);
  let secret: SecretChoice = existingSecret(original.password, ctx.env);
  let keyringAvailable: boolean | undefined;
  for (;;) {
    p.note(describeAccount(alias, account).join('\n'), alias);
    const field = await p.select({
      message: 'What do you want to change?',
      options: [
        { value: 'appleId', label: 'Apple ID' },
        { value: 'mail', label: 'iCloud Mail address' },
        {
          value: 'secret',
          label: 'Password',
          hint: 'a new app-specific password or another source',
        },
        { value: 'readOnly', label: `Read-only (now ${account.readOnly ? 'yes' : 'no'})` },
        { value: 'description', label: 'Description' },
        { value: 'timeout', label: `Timeout (now ${account.timeoutSeconds}s)` },
        { value: 'test', label: 'Test the login' },
        { value: 'save', label: 'Save and exit' },
        { value: 'cancel', label: 'Exit without saving' },
      ],
    });
    if (field === 'cancel') {
      p.outro('Nothing was changed.');
      return 0;
    }
    if (field === 'save') break;
    if (field === 'appleId') account.appleId = await promptAppleId(p, account.appleId);
    if (field === 'mail') {
      const address = await promptMailAddress(p, account.appleId, mailAddressOf(account));
      if (address !== undefined) account.mail.address = address;
      else delete account.mail.address;
      // Senders default to the address, a list of the old address would refuse the new one.
      if (account.mail.senders !== undefined && address !== undefined) {
        if (!account.mail.senders.includes(address)) {
          p.warn(
            `mail.senders does not contain ${address}. Edit the list with icloud-mcp config edit.`,
          );
        }
      }
    }
    if (field === 'secret') {
      keyringAvailable ??= await ctx.keyring.available();
      secret = await promptSecret(ctx, alias, keyringAvailable);
      account.password = secret.ref;
    }
    if (field === 'readOnly') {
      account.readOnly = await p.confirm({
        message: 'Make this account read-only?',
        initialValue: account.readOnly,
      });
    }
    if (field === 'description') {
      const description = (
        await p.text({
          message: 'Description (empty removes it)',
          defaultValue: '',
          ...(account.description !== undefined ? { initialValue: account.description } : {}),
        })
      ).trim();
      if (description) account.description = description;
      else delete account.description;
    }
    if (field === 'timeout') {
      const value = await p.text({
        message: 'Timeout per request in seconds (1 to 300)',
        initialValue: String(account.timeoutSeconds),
        validate: (v) =>
          /^\d+$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= 300
            ? undefined
            : 'Enter a whole number from 1 to 300.',
      });
      account.timeoutSeconds = Number(value);
    }
    if (field === 'test') await runChecks(ctx, alias, account, secret, settings);
  }

  const checked = accountFrom(accountInput(account), alias);
  const saved = await saveAccount(ctx, location, { alias, account: checked, secret });
  for (const entry of saved.keyringStored) p.success(`Stored the ${entry} in the OS keychain.`);
  const oldTarget = keyringTarget(original.password, alias);
  const newTarget = keyringTarget(checked.password, alias);
  if (
    oldTarget &&
    (!newTarget ||
      newTarget.service !== oldTarget.service ||
      newTarget.account !== oldTarget.account)
  ) {
    const users = keyringUsers(settings.accounts, oldTarget, alias);
    if (users.length > 0) {
      p.info(keptMessage(oldTarget, users));
    } else {
      const remove = await p.confirm({
        message: `The old password is still in the OS keychain (${oldTarget.service}/${oldTarget.account}). Delete it?`,
        initialValue: false,
      });
      if (remove) await ctx.keyring.delete(oldTarget.service, oldTarget.account);
    }
  }
  p.outro(`Account "${alias}" saved to ${saved.path}`);
  return 0;
}

async function cmdRemove(
  ctx: CliContext,
  given: string | undefined,
  options: { yes: boolean; deleteSecret: boolean },
): Promise<number> {
  const { location, text, settings } = await loadFile(ctx);
  const alias = await pickAlias(ctx, settings, given, 'remove');
  const account = settings.accounts[alias]!;
  const p = ctx.prompter;
  if (!options.yes) {
    if (!ctx.interactive) throw new UsageError('pass --yes to remove an account without a prompt');
    const sure = await p.confirm({
      message: `Remove account "${alias}" (${account.appleId}) from ${location.path}?`,
      initialValue: false,
    });
    if (!sure) {
      ctx.stdout('Nothing was removed.\n');
      return 0;
    }
  }
  const target = keyringTarget(account.password, alias);
  // Another account may read the same keychain entry, deleting it would break that account.
  const sharedWith = target ? keyringUsers(settings.accounts, target, alias) : [];
  let deleteSecret = options.deleteSecret && sharedWith.length === 0;
  if (target && sharedWith.length === 0 && !deleteSecret && !options.yes && ctx.interactive) {
    deleteSecret = await p.confirm({
      message: `Also delete the app-specific password from the OS keychain (${target.service}/${target.account})?`,
      initialValue: false,
    });
  }
  const next = removeAccountFromDocument(text, alias);
  validateText(next, await ctx.catalog(), 'the new settings');
  await writeSettingsFile(location.path, next);
  ctx.stdout(`Removed account "${alias}" from ${location.path}\n`);
  if (settings.defaultAccount === alias) {
    ctx.stdout('It was the default account, defaultAccount was removed as well.\n');
  }
  if (target && deleteSecret) {
    try {
      const existed = await ctx.keyring.delete(target.service, target.account);
      ctx.stdout(
        existed
          ? 'Deleted the app-specific password from the OS keychain.\n'
          : 'There was no keychain entry to delete.\n',
      );
    } catch (err) {
      throw new CliError(
        `The account was removed, but the keychain entry could not be deleted: ${messageOf(err)}`,
      );
    }
  } else if (target && sharedWith.length > 0) {
    ctx.stdout(`${keptMessage(target, sharedWith)}\n`);
  } else if (target) {
    ctx.stdout(
      `The app-specific password stays in the OS keychain (${target.service}/${target.account}). ` +
        'Revoke it at appleid.apple.com when it is no longer needed.\n',
    );
  }
  return 0;
}

async function cmdTest(ctx: CliContext, given: string | undefined): Promise<number> {
  const loaded = await loadForCli(ctx);
  const aliases = Object.keys(loaded.settings.accounts);
  if (given !== undefined && !aliases.includes(given)) throw unknownAccount(given, aliases);
  const selected = given !== undefined ? [given] : aliases;
  if (selected.length === 0) {
    throw new CliError('No accounts are configured. Run icloud-mcp setup.');
  }
  const location = configLocation(ctx);
  const reports = await Promise.all(
    selected.map((alias) =>
      probeAccount(ctx, alias, loaded.settings.accounts[alias]!, {
        settings: loaded.settings,
        ...(loaded.path !== undefined ? { settingsDir: configDir(location) } : {}),
      }),
    ),
  );
  let failed = false;
  reports.forEach((report, i) => {
    if (i > 0) ctx.stdout('\n');
    const account = loaded.settings.accounts[report.alias]!;
    ctx.stdout(renderReport(report.alias, account.appleId, report.lines, ctx.color));
    failed ||= report.failed;
  });
  return failed ? 1 : 0;
}

const HELP = `Usage: icloud-mcp account <command> [alias] [options]

Commands:
  list                show all accounts (--json for machine readable output)
  add                 add an account interactively (Apple ID, mail address,
                      password source, login test)
  edit [alias]        change Apple ID, mail address, password, read-only,
                      description or timeout
  remove [alias]      remove an account (--yes skips the prompt, --delete-secret
                      also deletes its OS keychain entry)
  test [alias]        read the password (never shown) and test CalDAV, CardDAV,
                      IMAP and SMTP login, nothing is sent

Calendar and mailbox allowlists, senders and recipients are edited in the
settings file: icloud-mcp config edit.

Options:
  --json              machine readable list
  -y, --yes           remove without a prompt
  --delete-secret     with remove: delete the keychain entry too
  --config <path>     settings file
  -h, --help          show this help
`;

export function run(args: string[], ctx?: ContextInput): Promise<number> {
  return runCommand(
    {
      help: HELP,
      options: {
        json: { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        'delete-secret': { type: 'boolean' },
      },
      async run(parsed, ctx) {
        maxPositionals(parsed, 2);
        const [sub, alias] = parsed.positionals;
        switch (sub) {
          case 'list':
            maxPositionals(parsed, 1);
            return cmdList(ctx, parsed.values.json === true);
          case 'add':
            maxPositionals(parsed, 1);
            return cmdAdd(ctx);
          case 'edit':
            return cmdEdit(ctx, alias);
          case 'remove':
          case 'rm':
            return cmdRemove(ctx, alias, {
              yes: parsed.values.yes === true,
              deleteSecret: parsed.values['delete-secret'] === true,
            });
          case 'test':
            return cmdTest(ctx, alias);
          case undefined:
            throw new UsageError('name a subcommand: list, add, edit, remove or test');
          default:
            throw new UsageError(`unknown subcommand "${sub.slice(0, 40)}"`);
        }
      },
    },
    args,
    ctx,
  );
}

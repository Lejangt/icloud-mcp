import {
  APP_PASSWORD_HELP,
  promptNewAccount,
  promptProfile,
  promptUploadDirs,
  saveAccount,
  type FreshFileOptions,
} from './account-wizard.js';
import {
  CLIENT_TITLES,
  CLIENTS,
  renderClientSnippet,
  snippetOptionsFor,
  type ClientId,
} from './client-config.js';
import { maxPositionals, requireInteractive, runCommand, type ContextInput } from './common.js';
import type { CliContext } from './context.js';
import { configLocation, readConfigText, validateText } from './settings-file.js';

async function showClientSnippet(ctx: CliContext): Promise<void> {
  const p = ctx.prompter;
  const client = await p.select<ClientId | 'skip'>({
    message: 'Which MCP client do you use?',
    options: [
      ...CLIENTS.map((id) => ({ value: id, label: CLIENT_TITLES[id] })),
      { value: 'skip' as const, label: 'Skip', hint: 'later: icloud-mcp client-config <client>' },
    ],
  });
  if (client === 'skip') return;
  const snippet = renderClientSnippet(client, snippetOptionsFor(ctx));
  p.note(
    `${snippet.locations.join('\nor ')}\n\n${snippet.snippet}${
      snippet.notes.length > 0 ? `\n\n${snippet.notes.join('\n')}` : ''
    }`,
    snippet.title,
  );
}

const HELP = `Usage: icloud-mcp setup [--config <path>]

Interactive setup. Explains how to create an app-specific password, asks for
the Apple ID, the iCloud Mail address, an alias and where the password
should live (OS keychain, Bitwarden Secrets Manager, 1Password, Vault or
OpenBao, pass, a file, an environment variable or a custom command), tests
CalDAV, CardDAV, IMAP and SMTP login (nothing is sent), shows the calendars
and mailboxes it found, asks what the agent may do (read only, read and
drafts, everyday, full) and from where attachments may be sent, then writes
the settings file with every category and tool listed. Run it again to add
another account.

The password is typed into a hidden prompt and never written to the
settings file. The Apple ID password does not work and must not be used.

Options:
  --config <path>   settings file (default: platform config directory, or ICLOUD_MCP_CONFIG)
  -h, --help        show this help
`;

export function run(args: string[], ctx?: ContextInput): Promise<number> {
  return runCommand(
    {
      help: HELP,
      async run(parsed, ctx) {
        maxPositionals(parsed, 0);
        requireInteractive(ctx, 'setup');
        const p = ctx.prompter;
        const c = ctx.color;
        const location = configLocation(ctx);
        p.intro(c.inverse(' icloud-mcp setup '));

        const text = await readConfigText(location.path);
        const existing =
          text === undefined
            ? undefined
            : validateText(text, await ctx.catalog(), `Settings file ${location.path}`);
        if (existing) {
          const aliases = Object.keys(existing.accounts);
          p.info(
            `Settings file ${location.path} already exists with ${aliases.length} account${aliases.length === 1 ? '' : 's'}${
              aliases.length > 0 ? ` (${aliases.join(', ')})` : ''
            }.`,
          );
          const next = await p.select({
            message: 'What do you want to do?',
            options: [
              { value: 'add', label: 'Add another account' },
              { value: 'client', label: 'Show the MCP client configuration' },
              {
                value: 'exit',
                label: 'Exit',
                hint: 'change accounts with icloud-mcp account edit',
              },
            ],
          });
          if (next === 'exit') {
            p.outro('Nothing was changed.');
            return 0;
          }
          if (next === 'client') {
            await showClientSnippet(ctx);
            p.outro(`Check everything with: ${c.cyan('icloud-mcp doctor')}`);
            return 0;
          }
        } else {
          p.note(
            `${APP_PASSWORD_HELP}\n\nNothing is saved until the end, Ctrl+C cancels at any time.\n` +
              `Settings file: ${location.path}`,
            'App-specific password',
          );
        }

        const aliases = new Set(Object.keys(existing?.accounts ?? {}));
        const draft = await promptNewAccount(ctx, {
          existingAliases: aliases,
          keyringAvailable: await ctx.keyring.available(),
          ...(existing ? { settings: existing } : {}),
        });

        let fresh: FreshFileOptions | undefined;
        let makeDefault = false;
        if (existing) {
          draft.account.readOnly = await p.confirm({
            message: `Make "${draft.alias}" read-only? (every change is refused before it is sent)`,
            initialValue: existing.readOnly,
          });
          if (aliases.size > 0) {
            makeDefault = await p.confirm({
              message: `Make "${draft.alias}" the default account (used when a tool call names no account)?`,
              initialValue: existing.defaultAccount === undefined,
            });
          }
        } else {
          const profile = await promptProfile(p);
          const uploadDirs = profile === 'readonly' ? [] : await promptUploadDirs(ctx, location);
          fresh = { profile, uploadDirs };
        }

        const saved = await saveAccount(ctx, location, draft, {
          makeDefault,
          ...(fresh ? { fresh } : {}),
        });
        for (const entry of saved.keyringStored) {
          p.success(`Stored the ${entry} in the OS keychain.`);
        }
        p.success(
          `${saved.created ? 'Created' : 'Updated'} ${saved.path}` +
            (saved.created
              ? ' (every tool is listed there with its level, change it with icloud-mcp tools set)'
              : ''),
        );
        if (fresh?.profile === 'readonly') {
          p.info(
            'Only read tools are active. Set readOnly: false in the settings file to allow changes.',
          );
        } else if (fresh?.profile === 'drafts') {
          p.info(
            'Only read tools and the mail draft tools are active. Nothing is sent, send the drafts from the Mail app. ' +
              'Attachments are taken only from the upload directories.',
          );
        }

        await showClientSnippet(ctx);
        p.outro(`Done. Check everything with: ${c.cyan('icloud-mcp doctor')}`);
        return 0;
      },
    },
    args,
    ctx,
  );
}

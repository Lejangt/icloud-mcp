import pc from 'picocolors';
import type { Colors } from './context.js';

const COMMANDS: [string, string][] = [
  ['setup', 'interactive first time setup: app-specific password, login test, settings file'],
  ['account list|add|edit|remove|test', 'manage accounts and test their login ([alias] for one)'],
  ['doctor [alias]', 'check settings, secrets, logins, policy, audit log and HTTP'],
  ['secret set <alias> [--stdin]', 'store or replace an app-specific password in the OS keychain'],
  ['tools [--json]', 'list categories and tools with access and level (off, ask, allow)'],
  [
    'tools set <tool|category> <level>',
    'switch a tool off, let it ask before every call, or allow it',
  ],
  ['config path|validate|sync|edit', 'work with the settings file'],
  ['client-config <client> [--name <n>] [--npx]', 'print the snippet for an MCP client'],
  ['http serve [--host <h>] [--port <p>]', 'start the Streamable HTTP server (token per client)'],
  [
    'http token add <name> [--profile <p>]',
    'create a client token, shown once (also --expires <date>)',
  ],
  ['http token list [--json]', 'list tokens with profile and expiry'],
  ['http token remove <name>', 'delete a client token'],
  ['http oauth setup-code', 'one time code to set up OAuth sign-in for remote connectors'],
  ['http oauth client-code', 'one time code for one more OAuth client with a secret'],
  ['http oauth list [--json]', 'list OAuth clients and grants with expiry'],
  ['http oauth revoke <id>|--all', 'end one OAuth grant, remove a client, or end all grants'],
  ['help [command]', 'show help, also: <command> --help'],
];

export function renderHelp(version: string, c: Colors): string {
  const width = Math.max(...COMMANDS.map(([cmd]) => cmd.length));
  const lines = [
    `${c.bold('icloud-mcp')} ${c.dim(version)}  MCP server for iCloud Calendar, Reminders, Contacts and Mail`,
    '',
    c.bold('Usage'),
    `  icloud-mcp ${c.dim('[--config <path>]')}         start the MCP server on stdio (what MCP clients run)`,
    `  icloud-mcp <command> ${c.dim('[options]')}`,
    '',
    c.bold('Commands'),
    ...COMMANDS.map(([cmd, text]) => `  ${c.cyan(cmd.padEnd(width))}  ${text}`),
    '',
    c.bold('Options'),
    `  ${'--config <path>'.padEnd(width)}  settings file (default: platform config directory, or ICLOUD_MCP_CONFIG)`,
    `  ${'-v, --version'.padEnd(width)}  print the version`,
    `  ${'-h, --help'.padEnd(width)}  show this help`,
    '',
    c.bold('Without a settings file'),
    '  ICLOUD_APPLE_ID and ICLOUD_APP_PASSWORD_FILE (or ICLOUD_APP_PASSWORD) configure one',
    '  read-only account. ICLOUD_MCP_ALLOW_WRITE=1 allows changes.',
    '',
    `Clients: claude-code, claude-desktop, cursor, vscode, codex, windsurf`,
    '',
  ];
  return lines.join('\n');
}

export function plainColors(): Colors {
  return pc.createColors(false);
}

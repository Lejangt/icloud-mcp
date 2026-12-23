import { realpathSync } from 'node:fs';
import path from 'node:path';
import { runCommand, maxPositionals, type ContextInput } from './common.js';
import type { CliContext } from './context.js';
import { UsageError } from './errors.js';
import { configLocation } from './settings-file.js';

/*
 * Snippet formats, checked against the official documentation (2026-11):
 * - Claude Code: `claude mcp add [options] <name> -- <command> [args...]`
 *   https://code.claude.com/docs/en/mcp
 * - Claude Desktop: claude_desktop_config.json with "mcpServers"
 *   https://modelcontextprotocol.io/docs/develop/connect-local-servers
 * - Cursor: ~/.cursor/mcp.json or .cursor/mcp.json with "mcpServers"
 *   https://cursor.com/docs/context/mcp
 * - VS Code: .vscode/mcp.json with "servers" and "type": "stdio"
 *   https://code.visualstudio.com/docs/copilot/reference/mcp-configuration
 * - Codex: ~/.codex/config.toml with [mcp_servers.<name>]
 *   https://learn.chatgpt.com/docs/extend/mcp?surface=cli
 * - Windsurf: ~/.codeium/windsurf/mcp_config.json with "mcpServers". The
 *   official page (docs.windsurf.com/windsurf/cascade/mcp) now redirects to
 *   other product docs, so this path follows the established convention.
 */

export const CLIENTS = [
  'claude-code',
  'claude-desktop',
  'cursor',
  'vscode',
  'codex',
  'windsurf',
] as const;
export type ClientId = (typeof CLIENTS)[number];

export const CLIENT_TITLES: Record<ClientId, string> = {
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor',
  vscode: 'VS Code',
  codex: 'Codex',
  windsurf: 'Windsurf',
};

export const PACKAGE_NAME = '@lejangt/icloud-mcp';
export const DEFAULT_SERVER_NAME = 'icloud';
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export interface ClientSnippet {
  client: ClientId;
  title: string;
  /** Where the snippet goes, one entry per location. */
  locations: string[];
  /** Text to paste or run. Never contains a secret. */
  snippet: string;
  /** Language hint for the snippet: shell, json or toml. */
  language: 'shell' | 'json' | 'toml';
  notes: string[];
}

/** The command and leading arguments that start the server, before an optional --config. */
export interface Launch {
  command: string;
  args: string[];
}

export interface SnippetOptions {
  name?: string;
  /** Only set when a non-default settings path is used. */
  configPath?: string;
  platform?: NodeJS.Platform;
  /** How the client starts the server. Defaults to the npx form. */
  launch?: Launch;
}

export const NPX_LAUNCH: Launch = { command: 'npx', args: ['-y', PACKAGE_NAME] };

export interface LaunchInput {
  /** Resolved path of the running entry script (dist/index.js), when known. */
  scriptPath: string | undefined;
  /** Absolute path of the running Node binary. */
  execPath: string;
  platform: NodeJS.Platform;
  /** Always use the npx form, for a package that is installed from npm later. */
  forceNpx?: boolean;
}

/**
 * Picks how an MCP client should start this server. The package may not be on
 * npm, so a clone or a global install must be started by its own files:
 * `npx -y @lejangt/icloud-mcp` would fail there. Only a run from the npx cache
 * (a `_npx` path segment) means the package really came from the registry.
 * Without absolute paths there is nothing reliable to point at, so npx stays.
 */
export function detectLaunch(input: LaunchInput): Launch {
  const { scriptPath, execPath, platform } = input;
  if (input.forceNpx === true || scriptPath === undefined) return NPX_LAUNCH;
  const flavor = platform === 'win32' ? path.win32 : path.posix;
  if (!flavor.isAbsolute(scriptPath) || !flavor.isAbsolute(execPath)) return NPX_LAUNCH;
  if (scriptPath.split(/[\\/]/).includes('_npx')) return NPX_LAUNCH;
  return { command: execPath, args: [scriptPath] };
}

export function isClientId(value: string): value is ClientId {
  return (CLIENTS as readonly string[]).includes(value);
}

export function validateServerName(name: string): string {
  if (!SERVER_NAME_PATTERN.test(name)) {
    throw new UsageError(
      '--name may only contain letters, digits, "_" and "-" (max 64 characters)',
    );
  }
  return name;
}

/**
 * Quotes one argument for a command that is pasted into PowerShell or cmd. Both
 * keep spaces, `&` and parentheses literal between double quotes. Where they
 * differ, a wrong path is preferred over running a part of it as a command:
 * - Programs read a backslash before a quote as an escape, so such a run is
 *   doubled, also before the closing quote. PowerShell doubles a trailing run
 *   itself, there the path ends in extra separators, which Windows ignores.
 * - A quote is written as "" because \" would end the string in both shells.
 * - PowerShell expands `$` and the backtick and also treats curly quotes as
 *   quotes, so they get a backtick. cmd keeps that backtick and the path is not
 *   found, which is safer than running `$(...)`. A `$` before a backslash or at
 *   the end (\\host\c$\dir) is literal in both and stays.
 * - cmd expands %NAME% even in quotes and has no escape for it at the prompt.
 *   The quotes at least keep the expanded value in one argument.
 */
function windowsQuote(arg: string): string {
  if (/^[A-Za-z0-9_@+=:,./\\-]+$/.test(arg)) return arg;
  const escaped = arg
    .replace(/\\+(?="|$)/g, '$&$&')
    .replace(/"/g, '""')
    .replace(/[`\u201c-\u201e]|\$(?!\\|$)/g, '`$&');
  return `"${escaped}"`;
}

/** Quotes one argument for display in a shell command. */
export function shellQuote(arg: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') return windowsQuote(arg);
  if (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function serverArgs(launch: Launch, configPath: string | undefined): string[] {
  return [...launch.args, ...(configPath !== undefined ? ['--config', configPath] : [])];
}

function jsonSnippet(
  key: 'mcpServers' | 'servers',
  name: string,
  command: string,
  args: string[],
  withType: boolean,
): string {
  const entry: Record<string, unknown> = withType
    ? { type: 'stdio', command, args }
    : { command, args };
  return JSON.stringify({ [key]: { [name]: entry } }, null, 2);
}

function homePath(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? `%USERPROFILE%\\${parts.join('\\')}` : `~/${parts.join('/')}`;
}

/** Builds the configuration snippet for one MCP client. */
export function renderClientSnippet(client: ClientId, options: SnippetOptions = {}): ClientSnippet {
  const name = validateServerName(options.name ?? DEFAULT_SERVER_NAME);
  const platform = options.platform ?? process.platform;
  const launch = options.launch ?? NPX_LAUNCH;
  const command = launch.command;
  const args = serverArgs(launch, options.configPath);
  const title = CLIENT_TITLES[client];
  const base = { client, title };
  const mergeNote =
    'If the file already has other servers, add only the inner entry to the existing object.';

  switch (client) {
    case 'claude-code': {
      const argv = ['claude', 'mcp', 'add', '--transport', 'stdio', name, '--', command, ...args];
      return {
        ...base,
        locations: ['Run in a terminal'],
        snippet: argv.map((a) => shellQuote(a, platform)).join(' '),
        language: 'shell',
        notes: [
          'Add --scope user (before the name) to use the server in every project, the default scope is the current project only.',
        ],
      };
    }
    case 'claude-desktop': {
      const file =
        platform === 'darwin'
          ? '~/Library/Application Support/Claude/claude_desktop_config.json'
          : platform === 'win32'
            ? '%APPDATA%\\Claude\\claude_desktop_config.json'
            : '~/.config/Claude/claude_desktop_config.json';
      return {
        ...base,
        locations: [file],
        snippet: jsonSnippet('mcpServers', name, command, args, false),
        language: 'json',
        notes: [
          'Open it from Claude Desktop: Settings > Developer > Edit Config.',
          mergeNote,
          'Restart Claude Desktop completely afterwards.',
        ],
      };
    }
    case 'cursor':
      return {
        ...base,
        locations: [
          `${homePath(platform, '.cursor', 'mcp.json')} (all projects)`,
          '.cursor/mcp.json in the project (this project only)',
        ],
        snippet: jsonSnippet('mcpServers', name, command, args, true),
        language: 'json',
        notes: [mergeNote],
      };
    case 'vscode':
      return {
        ...base,
        locations: ['.vscode/mcp.json in the workspace'],
        snippet: jsonSnippet('servers', name, command, args, true),
        language: 'json',
        notes: [
          'For all workspaces use the command palette: MCP: Add Server.',
          'VS Code uses "servers", not "mcpServers".',
          mergeNote,
        ],
      };
    case 'codex': {
      const toml = [
        `[mcp_servers.${name}]`,
        `command = ${JSON.stringify(command)}`,
        `args = [${args.map((a) => JSON.stringify(a)).join(', ')}]`,
      ].join('\n');
      const cli = ['codex', 'mcp', 'add', name, '--', command, ...args]
        .map((a) => shellQuote(a, platform))
        .join(' ');
      return {
        ...base,
        locations: [homePath(platform, '.codex', 'config.toml')],
        snippet: toml,
        language: 'toml',
        notes: [`Or run: ${cli}`],
      };
    }
    case 'windsurf':
      return {
        ...base,
        locations: [homePath(platform, '.codeium', 'windsurf', 'mcp_config.json')],
        snippet: jsonSnippet('mcpServers', name, command, args, false),
        language: 'json',
        notes: [mergeNote, 'Restart Windsurf or refresh the MCP servers afterwards.'],
      };
  }
}

/** Entry script of the running process with symlinks resolved, as a global install links it. */
function runningScriptPath(): string | undefined {
  const script = process.argv[1];
  if (script === undefined) return undefined;
  try {
    return realpathSync(script);
  } catch {
    return undefined;
  }
}

/**
 * Snippet options for the current settings path (adds --config only for a custom path).
 * The start command comes from the running process unless the context names one.
 */
export function snippetOptionsFor(
  ctx: CliContext,
  name?: string,
  forceNpx = false,
): SnippetOptions {
  const location = configLocation(ctx);
  const launcher = ctx.launcher ?? { scriptPath: runningScriptPath(), execPath: process.execPath };
  return {
    platform: ctx.platform,
    launch: detectLaunch({ ...launcher, platform: ctx.platform, forceNpx }),
    ...(name !== undefined ? { name } : {}),
    ...(location.custom ? { configPath: location.path } : {}),
  };
}

export const HELP = `Usage: icloud-mcp client-config <client> [--name <name>] [--npx] [--config <path>]

Prints the configuration snippet that registers this server in an MCP client.
The snippet goes to stdout, where to put it goes to stderr.

Clients: ${CLIENTS.join(', ')}

The snippet starts the server with the Node binary and the dist/index.js of this
installation (a clone or a global install). Run from the npx cache, it uses npx.

Options:
  --name <name>     server name in the client (default: ${DEFAULT_SERVER_NAME})
  --npx             always use "npx -y @lejangt/icloud-mcp" instead of the path of this installation
  --config <path>   settings file, only added to the snippet when it is not the default
  -h, --help        show this help
`;

export function run(args: string[], ctx?: ContextInput): Promise<number> {
  return runCommand(
    {
      help: HELP,
      options: { name: { type: 'string' }, npx: { type: 'boolean' } },
      async run(parsed, ctx) {
        maxPositionals(parsed, 1);
        const client = parsed.positionals[0];
        if (client === undefined) throw new UsageError(`name a client: ${CLIENTS.join(', ')}`);
        if (!isClientId(client)) {
          throw new UsageError(
            `unknown client "${client.slice(0, 40)}", known: ${CLIENTS.join(', ')}`,
          );
        }
        const name = parsed.values.name as string | undefined;
        const result = renderClientSnippet(
          client,
          snippetOptionsFor(ctx, name, parsed.values.npx === true),
        );
        const c = ctx.color;
        ctx.stderr(`${c.bold(result.title)}: ${result.locations.join(' or ')}\n\n`);
        ctx.stdout(`${result.snippet}\n`);
        if (result.notes.length > 0) {
          ctx.stderr(`\n${result.notes.map((n) => c.dim(n)).join('\n')}\n`);
        }
        return 0;
      },
    },
    args,
    ctx,
  );
}

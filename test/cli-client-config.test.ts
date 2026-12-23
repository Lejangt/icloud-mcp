import { describe, expect, it } from 'vitest';
import {
  CLIENTS,
  detectLaunch,
  renderClientSnippet,
  run as runClientConfig,
  shellQuote,
} from '../src/cli/client-config.js';
import path from 'node:path';
import { defaultConfigPath } from '../src/config/paths.js';
import { testCli } from './helpers/cli.js';

describe('client snippets', () => {
  it('claude-code prints the mcp add command', () => {
    const s = renderClientSnippet('claude-code', { platform: 'linux' });
    expect(s.snippet).toBe('claude mcp add --transport stdio icloud -- npx -y @lejangt/icloud-mcp');
    expect(s.language).toBe('shell');
  });

  it('adds --config only when a path is given and quotes it for the shell', () => {
    const s = renderClientSnippet('claude-code', {
      platform: 'linux',
      configPath: "/srv/my dir/it's.yaml",
    });
    expect(s.snippet).toBe(
      `claude mcp add --transport stdio icloud -- npx -y @lejangt/icloud-mcp --config '/srv/my dir/it'\\''s.yaml'`,
    );
    expect(shellQuote('C:\\a b\\c.yaml', 'win32')).toBe('"C:\\a b\\c.yaml"');
  });

  it.each([
    // Usual paths stay readable, a backslash is only special before a quote.
    ['C:\\nodejs\\node.exe', 'C:\\nodejs\\node.exe'],
    ['C:\\nodejs\\', 'C:\\nodejs\\'],
    ['C:\\Program Files\\nodejs\\node.exe', '"C:\\Program Files\\nodejs\\node.exe"'],
    ['C:\\R&D (x86)\\c.yaml', '"C:\\R&D (x86)\\c.yaml"'],
    // A trailing backslash must not escape the closing quote.
    ['C:\\my dir\\', '"C:\\my dir\\\\"'],
    ['C:\\my dir\\\\', '"C:\\my dir\\\\\\\\"'],
    // Quotes, with and without backslashes before them.
    ['a "b" c', '"a ""b"" c"'],
    ['a\\"b', '"a\\\\""b"'],
    ['a\\\\"& calc', '"a\\\\\\\\""& calc"'],
    // PowerShell expansion.
    ['C:\\a$env\\c.yaml', '"C:\\a`$env\\c.yaml"'],
    ['C:\\$(calc)\\c.yaml', '"C:\\`$(calc)\\c.yaml"'],
    ['C:\\a`b', '"C:\\a``b"'],
    ['C:\\a\u201d; calc; \u201c', '"C:\\a`\u201d; calc; `\u201c"'],
    // The administrative share is literal in both shells.
    ['\\\\host\\c$\\dir', '"\\\\host\\c$\\dir"'],
    ['\\\\host\\c$', '"\\\\host\\c$"'],
    // cmd expands %NAME%, the value has to stay one argument.
    ['%USERPROFILE%\\c.yaml', '"%USERPROFILE%\\c.yaml"'],
  ])('quotes %j for PowerShell and cmd', (arg, quoted) => {
    expect(shellQuote(arg, 'win32')).toBe(quoted);
  });

  it('keeps the arguments after a Windows path with a trailing backslash apart', () => {
    const launch = { command: 'C:\\my node\\', args: ['C:\\app\\index.js'] };
    const options = { platform: 'win32' as const, launch, configPath: 'C:\\my dir\\c.yaml' };
    const command = '"C:\\my node\\\\" C:\\app\\index.js --config "C:\\my dir\\c.yaml"';
    expect(renderClientSnippet('claude-code', options).snippet).toBe(
      `claude mcp add --transport stdio icloud -- ${command}`,
    );
    expect(renderClientSnippet('codex', options).notes).toEqual([
      `Or run: codex mcp add icloud -- ${command}`,
    ]);
  });

  it('claude-desktop uses mcpServers and the per OS file', () => {
    const mac = renderClientSnippet('claude-desktop', { platform: 'darwin' });
    expect(mac.locations[0]).toBe(
      '~/Library/Application Support/Claude/claude_desktop_config.json',
    );
    expect(renderClientSnippet('claude-desktop', { platform: 'win32' }).locations[0]).toBe(
      '%APPDATA%\\Claude\\claude_desktop_config.json',
    );
    expect(renderClientSnippet('claude-desktop', { platform: 'linux' }).locations[0]).toBe(
      '~/.config/Claude/claude_desktop_config.json',
    );
    expect(JSON.parse(mac.snippet)).toEqual({
      mcpServers: { icloud: { command: 'npx', args: ['-y', '@lejangt/icloud-mcp'] } },
    });
  });

  it('vscode uses servers with type stdio', () => {
    const s = renderClientSnippet('vscode', { name: 'mail', configPath: '/etc/icloud-mcp.yaml' });
    expect(JSON.parse(s.snippet)).toEqual({
      servers: {
        mail: {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@lejangt/icloud-mcp', '--config', '/etc/icloud-mcp.yaml'],
        },
      },
    });
    expect(s.locations[0]).toContain('.vscode/mcp.json');
  });

  it('cursor and windsurf use mcpServers', () => {
    expect(JSON.parse(renderClientSnippet('cursor', {}).snippet).mcpServers.icloud.command).toBe(
      'npx',
    );
    const w = renderClientSnippet('windsurf', { platform: 'linux' });
    expect(w.locations[0]).toBe('~/.codeium/windsurf/mcp_config.json');
    expect(JSON.parse(w.snippet).mcpServers.icloud.args).toEqual(['-y', '@lejangt/icloud-mcp']);
  });

  it('codex prints a TOML table', () => {
    const s = renderClientSnippet('codex', { platform: 'linux', configPath: '/a "b".yaml' });
    expect(s.snippet).toBe(
      [
        '[mcp_servers.icloud]',
        'command = "npx"',
        'args = ["-y", "@lejangt/icloud-mcp", "--config", "/a \\"b\\".yaml"]',
      ].join('\n'),
    );
    expect(s.locations[0]).toBe('~/.codex/config.toml');
  });

  it('never contains anything secret-like and only ASCII', () => {
    for (const client of CLIENTS) {
      const s = renderClientSnippet(client, { platform: 'linux' });
      const all = [s.snippet, ...s.locations, ...s.notes].join('\n');
      expect(all).not.toMatch(/token|secret|password|env/i);
      expect(all).toMatch(/^[\x20-\x7e\n]*$/);
    }
  });

  it('rejects names that would break the snippet', () => {
    expect(() => renderClientSnippet('codex', { name: 'a b' })).toThrow(/--name/);
    expect(() => renderClientSnippet('codex', { name: 'x]\n[evil' })).toThrow(/--name/);
  });

  it('command writes the snippet to stdout and the location to stderr', async () => {
    const cli = testCli({ configPath: '/srv/custom.yaml' });
    expect(await runClientConfig(['cursor', '--name', 'lab'], cli.ctx)).toBe(0);
    const parsed = JSON.parse(cli.out());
    expect(parsed.mcpServers.lab.args).toEqual([
      '-y',
      '@lejangt/icloud-mcp',
      '--config',
      path.resolve('/srv/custom.yaml'),
    ]);
    expect(cli.err()).toContain('Cursor');
  });

  it('command leaves out --config for the default path', async () => {
    const env = { XDG_CONFIG_HOME: path.resolve('/xdg'), APPDATA: path.resolve('/xdg') };
    const cli = testCli({ env, platform: process.platform, home: path.resolve('/home/test') });
    cli.ctx.configPath = defaultConfigPath({ env, platform: process.platform });
    expect(await runClientConfig(['claude-code'], cli.ctx)).toBe(0);
    expect(cli.out().trim()).toBe(
      'claude mcp add --transport stdio icloud -- npx -y @lejangt/icloud-mcp',
    );
  });

  it('command fails with exit code 2 for an unknown client', async () => {
    const cli = testCli();
    expect(await runClientConfig(['emacs'], cli.ctx)).toBe(2);
    expect(cli.err()).toMatch(/unknown client/);
    expect(cli.err()).not.toMatch(/\n\s+at /);
  });
});

const WIN_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const WIN_SCRIPT = 'C:\\Users\\Max Muster\\icloud-mcp\\dist\\index.js';
const POSIX_NODE = '/opt/my node/bin/node';
const POSIX_SCRIPT = '/home/max/icloud mcp/dist/index.js';

describe('launch detection', () => {
  it('points at the local installation outside the npx cache', () => {
    expect(
      detectLaunch({ scriptPath: POSIX_SCRIPT, execPath: POSIX_NODE, platform: 'linux' }),
    ).toEqual({ command: POSIX_NODE, args: [POSIX_SCRIPT] });
    expect(detectLaunch({ scriptPath: WIN_SCRIPT, execPath: WIN_NODE, platform: 'win32' })).toEqual(
      { command: WIN_NODE, args: [WIN_SCRIPT] },
    );
  });

  it('keeps npx for the npx cache on both path styles', () => {
    const npx = { command: 'npx', args: ['-y', '@lejangt/icloud-mcp'] };
    expect(
      detectLaunch({
        scriptPath: '/home/a/.npm/_npx/9f/node_modules/@lejangt/icloud-mcp/dist/index.js',
        execPath: '/usr/bin/node',
        platform: 'linux',
      }),
    ).toEqual(npx);
    expect(
      detectLaunch({
        scriptPath:
          'C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\9f\\node_modules\\@lejangt\\icloud-mcp\\dist\\index.js',
        execPath: WIN_NODE,
        platform: 'win32',
      }),
    ).toEqual(npx);
  });

  it('does not mistake a name that merely contains _npx for the cache', () => {
    expect(
      detectLaunch({
        scriptPath: '/home/a/my_npx/dist/index.js',
        execPath: '/usr/bin/node',
        platform: 'linux',
      }).command,
    ).toBe('/usr/bin/node');
  });

  it('falls back to npx for --npx, a missing script or relative paths', () => {
    for (const input of [
      {
        scriptPath: POSIX_SCRIPT,
        execPath: POSIX_NODE,
        platform: 'linux' as const,
        forceNpx: true,
      },
      { scriptPath: undefined, execPath: POSIX_NODE, platform: 'linux' as const },
      { scriptPath: 'dist/index.js', execPath: POSIX_NODE, platform: 'linux' as const },
      { scriptPath: POSIX_SCRIPT, execPath: 'node', platform: 'linux' as const },
    ]) {
      expect(detectLaunch(input).command).toBe('npx');
    }
  });
});

describe('snippets for a local installation', () => {
  const win = {
    platform: 'win32' as const,
    launch: detectLaunch({ scriptPath: WIN_SCRIPT, execPath: WIN_NODE, platform: 'win32' }),
  };
  const posix = {
    platform: 'linux' as const,
    launch: detectLaunch({ scriptPath: POSIX_SCRIPT, execPath: POSIX_NODE, platform: 'linux' }),
  };

  it('claude-desktop on Windows escapes the paths in valid JSON', () => {
    const s = renderClientSnippet('claude-desktop', { ...win, configPath: 'D:\\my cfg\\c.yaml' });
    expect(s.snippet).toContain('C:\\\\Program Files\\\\nodejs\\\\node.exe');
    expect(JSON.parse(s.snippet)).toEqual({
      mcpServers: {
        icloud: { command: WIN_NODE, args: [WIN_SCRIPT, '--config', 'D:\\my cfg\\c.yaml'] },
      },
    });
  });

  it('claude-code quotes paths with spaces for the shell', () => {
    expect(renderClientSnippet('claude-code', win).snippet).toBe(
      `claude mcp add --transport stdio icloud -- "${WIN_NODE}" "${WIN_SCRIPT}"`,
    );
    expect(renderClientSnippet('claude-code', posix).snippet).toBe(
      `claude mcp add --transport stdio icloud -- '${POSIX_NODE}' '${POSIX_SCRIPT}'`,
    );
  });

  it('codex quotes the paths in TOML and in the CLI hint', () => {
    const s = renderClientSnippet('codex', win);
    expect(s.snippet).toBe(
      [
        '[mcp_servers.icloud]',
        'command = "C:\\\\Program Files\\\\nodejs\\\\node.exe"',
        'args = ["C:\\\\Users\\\\Max Muster\\\\icloud-mcp\\\\dist\\\\index.js"]',
      ].join('\n'),
    );
    expect(s.notes[0]).toBe(`Or run: codex mcp add icloud -- "${WIN_NODE}" "${WIN_SCRIPT}"`);
  });

  it('all six clients use the local node and script, JSON stays valid', () => {
    for (const options of [win, posix]) {
      const node = options.launch.command;
      const script = options.launch.args[0] as string;
      for (const client of CLIENTS) {
        const s = renderClientSnippet(client, options);
        if (s.language === 'json') {
          const parsed = JSON.parse(s.snippet);
          const entry = Object.values(
            parsed[client === 'vscode' ? 'servers' : 'mcpServers'],
          )[0] as {
            command: string;
            args: string[];
          };
          expect(entry.command).toBe(node);
          expect(entry.args).toEqual([script]);
        } else if (s.language === 'toml') {
          expect(s.snippet).toContain(JSON.stringify(node));
          expect(s.snippet).toContain(JSON.stringify(script));
        } else {
          expect(s.snippet).toContain(node);
          expect(s.snippet).toContain(script);
        }
        expect(s.snippet).not.toContain('npx');
      }
    }
  });

  it('command uses the context launcher and --npx forces the old output', async () => {
    const launcher = { scriptPath: POSIX_SCRIPT, execPath: POSIX_NODE };
    const local = testCli({ launcher });
    expect(await runClientConfig(['claude-desktop'], local.ctx)).toBe(0);
    expect(JSON.parse(local.out()).mcpServers.icloud).toEqual({
      command: POSIX_NODE,
      args: [POSIX_SCRIPT],
    });
    const forced = testCli({ launcher });
    expect(await runClientConfig(['claude-desktop', '--npx'], forced.ctx)).toBe(0);
    expect(JSON.parse(forced.out()).mcpServers.icloud).toEqual({
      command: 'npx',
      args: ['-y', '@lejangt/icloud-mcp'],
    });
  });
});

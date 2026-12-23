import { accessLetter, type CatalogEntry } from '../config/schema.js';
import { applyEnvTightening, validateSettings } from '../config/load.js';
import { type Settings, TOOL_LEVELS, type ToolLevel } from '../config/types.js';
import { allowedByPreset } from '../config/preset.js';
import { toolSwitch } from '../config/levels.js';
import { setToolLevelsInDocument } from '../config/write.js';
import { createPolicy } from '../policy/policy.js';
import { CATEGORIES } from '../server/registry.js';
import { maxPositionals, pad, runCommand, type ContextInput } from './common.js';
import type { CliContext } from './context.js';
import { CliError, UsageError } from './errors.js';
import {
  configExists,
  configLocation,
  loadForCli,
  requireConfigText,
  validateText,
  writeValidated,
} from './settings-file.js';

export type ToolOffReason =
  'category' | 'tool' | 'older-tool' | 'read-only' | 'all-accounts-read-only' | 'preset';

export interface ToolState {
  name: string;
  category: string;
  access: 'read' | 'write' | 'destructive';
  title: string;
  active: boolean;
  /** Of an active tool: ask, allow or auto (EffectivePolicy.levelText). */
  level?: string;
  reason?: ToolOffReason;
  /** With reason `older-tool`: the tool whose switch applies (src/config/follows.ts). */
  follows?: string;
}

export const REASON_TEXT: Record<ToolOffReason, string> = {
  category: 'category disabled',
  tool: 'tool disabled',
  'older-tool': 'follows an older tool that is disabled',
  'read-only': 'global read-only',
  'all-accounts-read-only': 'all accounts read-only',
  preset: 'not in toolPreset',
};

/**
 * Mirrors selectTools in src/server/server.ts: core is always enabled, a
 * tool is off when its category or its own switch is off, read-only
 * mode (global or on every account) keeps only read tools, and a tool
 * preset keeps only the tools it allows.
 */
export function computeToolStates(
  settings: Settings,
  catalog: readonly CatalogEntry[],
): ToolState[] {
  const accounts = Object.values(settings.accounts);
  const policy = createPolicy(settings);
  const allAccountsReadOnly = accounts.length > 0 && accounts.every((a) => a.readOnly);
  return catalog.map((tool) => {
    const state: ToolState = {
      name: tool.name,
      category: tool.category,
      access: tool.access,
      title: tool.title,
      active: true,
    };
    const category = settings.categories[tool.category];
    const own = toolSwitch(category?.tools, tool.name);
    let reason: ToolOffReason | undefined;
    if (tool.category !== 'core' && category?.enabled === false) reason = 'category';
    else if (!own.on) reason = own.follows !== undefined ? 'older-tool' : 'tool';
    else if (tool.access !== 'read' && settings.readOnly) reason = 'read-only';
    else if (tool.access !== 'read' && allAccountsReadOnly) reason = 'all-accounts-read-only';
    else if (!allowedByPreset(settings.toolPreset, tool)) reason = 'preset';
    if (reason !== undefined) {
      state.active = false;
      state.reason = reason;
      if (reason === 'older-tool') state.follows = own.follows!;
    } else {
      state.level = policy.levelText(tool);
    }
    return state;
  });
}

function levelColor(level: string, access: ToolState['access'], c: CliContext['color']): string {
  const text = pad(level, 5);
  if (level.startsWith('ask') || access === 'read') return c.green(text);
  return c.yellow(text);
}

export function renderToolStates(
  states: ToolState[],
  settings: Settings,
  c: CliContext['color'],
): string {
  const nameWidth = Math.max(...states.map((s) => s.name.length), 4);
  let out = '';
  for (const category of CATEGORIES) {
    const tools = states.filter((s) => s.category === category.id);
    if (tools.length === 0) continue;
    const enabled = category.id === 'core' || settings.categories[category.id]?.enabled !== false;
    const active = tools.filter((t) => t.active).length;
    out += `${c.bold(category.title)} ${c.dim(`(${category.id})`)}  ${
      enabled ? c.dim(`${active}/${tools.length} active`) : c.yellow('category disabled')
    }\n`;
    for (const tool of tools) {
      const letter = accessLetter(tool.access);
      const access =
        letter === 'R' ? c.green(letter) : letter === 'W' ? c.yellow(letter) : c.red(letter);
      const state = tool.active
        ? levelColor(tool.level ?? 'allow', tool.access, c)
        : c.dim(
            `off (${tool.follows !== undefined ? `follows ${tool.follows}, which is disabled` : REASON_TEXT[tool.reason ?? 'tool']})`,
          );
      const name = tool.active ? pad(tool.name, nameWidth) : c.dim(pad(tool.name, nameWidth));
      out += `  ${access}  ${name}  ${state}  ${c.dim(tool.title)}\n`;
    }
    out += '\n';
  }
  const total = states.filter((s) => s.active).length;
  out +=
    `${total} of ${states.length} tools active. Access: R read, W write, D destructive or outbound.\n` +
    'ask: you confirm every call, refused when nobody can be asked. auto: asks when the client can, else runs. ' +
    'allow: runs without a question.\n';
  return out;
}

/** Sets the level of one tool, or of the tools of a category, in the settings file. */
async function setLevel(ctx: CliContext, target: string, level: string): Promise<number> {
  if (!(TOOL_LEVELS as readonly string[]).includes(level)) {
    throw new UsageError('the level is off, ask or allow');
  }
  const catalog = await ctx.catalog();
  const location = configLocation(ctx);
  const text = await requireConfigText(location.path);
  const before = validateText(text, catalog, `Settings file ${location.path}`);
  const byCategory = CATEGORIES.some((cat) => cat.id === target);
  const matching = catalog.filter((t) => (byCategory ? t.category : t.name) === target);
  if (matching.length === 0) {
    throw new CliError(
      `Unknown tool or category "${target.slice(0, 60)}". List them with: icloud-mcp tools`,
    );
  }
  // One word for a whole category must not switch on what the user took out, nor put a question
  // before every read. Both work for a tool that is named.
  const isOn = (t: CatalogEntry) => toolSwitch(before.categories[t.category]?.tools, t.name).on;
  const chosen =
    byCategory && level !== 'off'
      ? matching.filter((t) => isOn(t) && (level === 'allow' || t.access !== 'read'))
      : matching;
  const after = await writeValidated(
    location.path,
    setToolLevelsInDocument(text, chosen, level as ToolLevel, byCategory),
    catalog,
  );
  const old = new Map(computeToolStates(before, catalog).map((s) => [s.name, stateText(s)]));
  const changed = computeToolStates(after, catalog).filter((s) => old.get(s.name) !== stateText(s));
  for (const s of changed) ctx.stdout(`${s.name}: ${old.get(s.name)} -> ${stateText(s)}\n`);
  if (changed.length === 0) {
    const same = computeToolStates(after, catalog).filter((s) => !byCategory && s.name === target);
    ctx.stdout('No tool changed what it does.\n');
    for (const s of same) ctx.stdout(`${s.name}: ${stateText(s)}\n`);
  }
  const leftOff = byCategory && level !== 'off' ? matching.filter((t) => !isOn(t)) : [];
  if (leftOff.length > 0) {
    ctx.stdout(
      `Still off, name them to switch them on: ${leftOff.map((t) => t.name).join(', ')}\n`,
    );
  }
  if (byCategory && level === 'ask') {
    ctx.stdout('Tools that only read keep their level, name one to let it ask as well.\n');
  }
  ctx.stderr(`${ctx.color.dim('A running server uses the change after a restart.')}\n`);
  return 0;
}

function stateText(s: ToolState): string {
  return s.active ? (s.level ?? 'allow') : `off (${REASON_TEXT[s.reason ?? 'tool']})`;
}

const HELP = `Usage: icloud-mcp tools [--json] [--config <path>]
       icloud-mcp tools set <tool|category> off|ask|allow [--config <path>]

Lists every category and tool with its access level (R read, W write,
D destructive or outbound) and what it does with the current settings: off,
ask, auto or allow. Without a settings file the defaults are shown.

set changes the level in the settings file:
  off     the tool does not exist for the client
  ask     you confirm every call, refused when nobody can be asked
  allow   no question. Sharing and publishing a calendar still ask, as does
          sending after the client read third party content
          (safety.outbound.confirmAfterUntrustedContent)
For a category, ask changes only the tools that change something. Ask and
allow never switch on what is off.

Options:
  --json            machine readable output
  -h, --help        show this help
`;

export function run(args: string[], ctx?: ContextInput): Promise<number> {
  return runCommand(
    {
      help: HELP,
      options: { json: { type: 'boolean' } },
      async run(parsed, ctx) {
        if (parsed.positionals[0] === 'set') {
          maxPositionals(parsed, 3);
          const [, target, level] = parsed.positionals;
          if (target === undefined || level === undefined) {
            throw new UsageError(
              'name a tool or category and a level: tools set <name> off|ask|allow',
            );
          }
          if (parsed.values.json) throw new UsageError('--json only applies to the list');
          return setLevel(ctx, target, level);
        }
        maxPositionals(parsed, 0);
        const catalog = await ctx.catalog();
        const location = configLocation(ctx);
        let settings: Settings;
        let source: string;
        const exists = await configExists(location.path);
        if (exists || ctx.env.ICLOUD_APPLE_ID) {
          const loaded = await loadForCli(ctx);
          settings = loaded.settings;
          source = loaded.path ?? 'environment';
        } else {
          settings = applyEnvTightening(
            validateSettings({ version: 1 }, 'defaults'),
            ctx.env,
            catalog,
          );
          source = 'defaults (no settings file)';
        }
        const states = computeToolStates(settings, catalog);
        if (parsed.values.json) {
          ctx.stdout(`${JSON.stringify(states, null, 2)}\n`);
          return 0;
        }
        ctx.stderr(`${ctx.color.dim(`Settings: ${source}`)}\n\n`);
        ctx.stdout(renderToolStates(states, settings, ctx.color));
        return 0;
      },
    },
    args,
    ctx,
  );
}

import { isOff, modelAsks, modelOff } from './follows.js';
import type { CatalogEntry } from './schema.js';
import type { ToolSwitch } from './types.js';

/*
 * The level of a tool, docs/architecture.md, "Settings file". The entry of
 * a tool under `categories` is `off`, `ask` (the user confirms every call,
 * and a call nobody can confirm is refused) or `allow` (no question). The
 * booleans of older files stay valid: `false` is `off`, and `true`, like no
 * entry at all, is on with the preset of the tool. What the preset `ask`
 * does then is up to the global switches confirmChanges,
 * confirmDestructive and safety.outbound.confirm.
 */

/**
 * Tools that are off when a file does not name them: a file from before
 * they were on never allowed deleting for good, nor opening every future
 * event of a calendar to other people. A new settings file names them
 * (profileSettings in src/cli/account-wizard.ts).
 */
export const OFF_WITHOUT_ENTRY: ReadonlySet<string> = new Set([
  'icloud_message_delete',
  'icloud_calendar_share',
  'icloud_calendar_unshare',
  'icloud_calendar_publish',
]);

/**
 * The tools that change something and still run without a question by
 * preset: they only touch drafts this server stored, nothing is sent, and
 * scheduled tasks use them while nobody is there to ask. A draft the user
 * edited since asks whatever the level is (ToolDef.alwaysConfirm). Listed by
 * name, so a later draft tool asks until someone decides otherwise.
 */
const OWN_DRAFT_TOOLS: ReadonlySet<string> = new Set([
  'icloud_draft_upload',
  'icloud_draft_create',
  'icloud_draft_update',
  'icloud_draft_delete',
]);

/**
 * Of these, the ones that ask by preset when they take a file from
 * attachments.uploadDirs (ToolDef.needsConfirmation). `allow` would switch
 * that question off, so a file gets `true` for them.
 */
const ASKS_FOR_LOCAL_FILES: ReadonlySet<string> = new Set([
  'icloud_draft_create',
  'icloud_draft_update',
]);

export type PresetLevel = 'ask' | 'allow';

/** The preset of a tool: reads and the tools for own drafts are allowed, everything else asks. */
export function presetLevel(tool: Pick<CatalogEntry, 'name' | 'access'>): PresetLevel {
  return tool.access === 'read' || OWN_DRAFT_TOOLS.has(tool.name) ? 'allow' : 'ask';
}

/** The entry a file gets for a tool that is on with its preset. */
export function presetEntry(tool: Pick<CatalogEntry, 'name' | 'access'>): ToolSwitch {
  return ASKS_FOR_LOCAL_FILES.has(tool.name) ? true : presetLevel(tool);
}

export interface ToolSwitchState {
  on: boolean;
  /** Set when the entry (or the one of the model) names a level, which goes before the global switches. */
  level?: PresetLevel;
  /** The older tool whose entry decided (src/config/follows.ts). */
  follows?: string;
}

/**
 * The switch of a tool from the entries of its category: its own entry,
 * else off or `ask` when the older tool it follows is, else on with its
 * preset unless it is in OFF_WITHOUT_ENTRY. `allow` of the older tool does
 * not carry over: it was given for that tool only.
 */
export function toolSwitch(
  tools: Readonly<Record<string, ToolSwitch>> | undefined,
  name: string,
): ToolSwitchState {
  const own = tools !== undefined && Object.hasOwn(tools, name) ? tools[name] : undefined;
  if (own !== undefined) {
    if (isOff(own)) return { on: false };
    return own === 'ask' || own === 'allow' ? { on: true, level: own } : { on: true };
  }
  const off = modelOff(tools, name);
  if (off !== undefined) return { on: false, follows: off };
  if (OFF_WITHOUT_ENTRY.has(name)) return { on: false };
  const asks = modelAsks(tools, name);
  return asks !== undefined ? { on: true, level: 'ask', follows: asks } : { on: true };
}

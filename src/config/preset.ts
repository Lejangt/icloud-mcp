import type { CatalogEntry } from './schema.js';

/*
 * Tool presets, docs/architecture.md, "Settings file" and "CLI". A preset
 * is stored in the settings file (`toolPreset`) and evaluated at run time,
 * so it also covers tools of later versions that the file does not name:
 * the switches under `categories` can switch a tool of the preset off, never
 * one outside it on.
 *
 * `drafts` (setup profile "Read and drafts"): every tool with access `read`
 * and the draft tools (isDraftTool), nothing else.
 */

export const TOOL_PRESETS = ['drafts'] as const;
export type ToolPreset = (typeof TOOL_PRESETS)[number];

/** Name prefix of the mail tools that the drafts preset keeps on besides the reads. */
export const DRAFT_TOOL_PREFIX = 'icloud_draft_';

/**
 * A draft tool of the drafts preset: a mail tool whose name starts with
 * DRAFT_TOOL_PREFIX and that has no outbound hook. The outbound check keeps
 * the promise of the preset that nothing is sent: icloud_draft_send has this
 * prefix and sends. A catalog entry without the field counts as not
 * outbound, the tool definitions (src/tools/catalog.ts) carry it.
 */
export function isDraftTool(tool: CatalogEntry): boolean {
  return (
    tool.category === 'mail' &&
    tool.name.startsWith(DRAFT_TOOL_PREFIX) &&
    (tool as { outbound?: unknown }).outbound === undefined
  );
}

/** Whether `preset` allows `tool`. Without a preset every tool is allowed. */
export function allowedByPreset(preset: ToolPreset | undefined, tool: CatalogEntry): boolean {
  if (preset === undefined) return true;
  return tool.access === 'read' || isDraftTool(tool);
}

/** The preset value of a parsed settings file, undefined for none or an unknown value. */
export function presetOf(value: unknown): ToolPreset | undefined {
  return (TOOL_PRESETS as readonly unknown[]).includes(value) ? (value as ToolPreset) : undefined;
}

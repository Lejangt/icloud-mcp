import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TOOL_NAME_PATTERN } from '../src/config/schema.js';
import { type AnyToolDef, CATEGORIES, defineTool, mayBeOutbound } from '../src/server/registry.js';
import { annotationsFor } from '../src/server/server.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';
import { missingHooks } from './helpers/catalog-rules.js';

interface ContractRow {
  category: string;
  name: string;
  access: 'read' | 'write' | 'destructive';
  outbound: boolean;
}

/*
 * Marked D in the table, outbound per the paragraph below it: iCloud mails
 * cancellations when the account organizes an event with attendees.
 */
const OUTBOUND_BY_TEXT = new Set(['icloud_event_delete']);

/**
 * Rows of the "Categories and tools" table in docs/architecture.md: the
 * contract. `W/O` is a write tool with an outbound function, `O` is an
 * outbound tool with access destructive.
 */
function contractRows(): ContractRow[] {
  const doc = readFileSync(new URL('../docs/architecture.md', import.meta.url), 'utf8');
  const rows: ContractRow[] = [];
  for (const line of doc.split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    // | category | tool | access | purpose |
    if (cells.length < 5 || !/^icloud_[a-z0-9_]+$/.test(cells[2] ?? '')) continue;
    const letter = cells[3] ?? '';
    const access = letter.startsWith('R')
      ? 'read'
      : letter.startsWith('W')
        ? 'write'
        : 'destructive';
    rows.push({
      category: cells[1] ?? '',
      name: cells[2] ?? '',
      access,
      outbound: letter.includes('O') || OUTBOUND_BY_TEXT.has(cells[2] ?? ''),
    });
  }
  return rows;
}

describe('tool catalog', () => {
  const rows = contractRows();

  it('reads the full contract table', () => {
    expect(rows.length).toBe(76);
  });

  it('lists every tool name exactly once', () => {
    const names = ALL_TOOLS.map((t) => t.name);
    const duplicates = names.filter((n, i) => names.indexOf(n) !== i);
    expect(duplicates).toEqual([]);
  });

  it('names follow the icloud_ pattern the settings file accepts', () => {
    for (const tool of ALL_TOOLS) expect(tool.name).toMatch(TOOL_NAME_PATTERN);
  });

  /*
   * Categories are added one module at a time. Once a category has any tool
   * in the catalog, it must have every tool of the contract table.
   */
  it('contains every contract tool of each category that is implemented', () => {
    const implemented = new Set(ALL_TOOLS.map((t) => t.category));
    expect(implemented.has('core')).toBe(true);
    const byName = new Map(ALL_TOOLS.map((t) => [t.name, t]));
    for (const row of rows.filter((r) => implemented.has(r.category as never))) {
      const tool = byName.get(row.name);
      expect(tool, `${row.name} is missing from the catalog`).toBeDefined();
      expect(`${tool?.name}:${tool?.category}:${tool?.access}`).toBe(
        `${row.name}:${row.category}:${row.access}`,
      );
      expect(mayBeOutbound(tool!), `${row.name} outbound`).toBe(row.outbound);
    }
  });

  it('has no tool outside the contract table', () => {
    const contract = new Set(rows.map((r) => r.name));
    expect(ALL_TOOLS.map((t) => t.name).filter((n) => !contract.has(n))).toEqual([]);
  });

  it('every category of the table is a known category', () => {
    const ids = new Set(CATEGORIES.map((c) => c.id));
    expect(rows.filter((r) => !ids.has(r.category as never))).toEqual([]);
  });

  it('every tool that is not a read has a confirmTarget, each can stand on ask', () => {
    const missing = ALL_TOOLS.filter(
      (t) =>
        (t.access !== 'read' || t.needsConfirmation !== undefined || mayBeOutbound(t)) &&
        t.confirmTarget === undefined,
    ).map((t) => t.name);
    expect(missing).toEqual([]);
  });

  it('every outbound tool reports its recipients and has a confirmTarget', () => {
    expect(missingHooks(ALL_TOOLS)).toEqual([]);
  });

  describe('the hook rule itself', () => {
    const base = {
      category: 'mail' as const,
      title: 'Synthetic',
      description: 'synthetic tool for the catalog rule test',
      input: { to: z.string() },
      handler: async () => ({}),
    };
    const tools: AnyToolDef[] = [
      defineTool({ ...base, name: 'icloud_x_send_bare', access: 'destructive', outbound: true }),
      defineTool({
        ...base,
        name: 'icloud_x_send_no_recipients',
        access: 'destructive',
        outbound: true,
        confirmTarget: (a) => a.to,
      }),
      defineTool({
        ...base,
        name: 'icloud_x_invite',
        access: 'write',
        outbound: () => true,
        recipients: (a) => [a.to],
      }),
      defineTool({
        ...base,
        name: 'icloud_x_send_ok',
        access: 'destructive',
        outbound: true,
        recipients: (a) => [a.to],
        confirmTarget: (a) => a.to,
      }),
      defineTool({ ...base, name: 'icloud_x_note', access: 'write', outbound: false }),
      defineTool({
        ...base,
        name: 'icloud_x_send_with_sender',
        access: 'destructive',
        outbound: true,
        recipients: (a) => [a.to],
        sender: () => 'me@example.com',
        confirmTarget: (a) => a.to,
      }),
      defineTool({
        ...base,
        category: 'calendar',
        name: 'icloud_x_event_invite',
        access: 'write',
        outbound: () => true,
        recipients: (a) => [a.to],
        confirmTarget: (a) => a.to,
      }),
      defineTool({
        ...base,
        category: 'calendar',
        name: 'icloud_x_respond_read',
        access: 'read',
        outbound: true,
        recipients: (a) => [a.to],
        confirmTarget: (a) => a.to,
      }),
      defineTool({
        ...base,
        category: 'calendar',
        name: 'icloud_x_local_send',
        access: 'destructive',
        local: true,
        outbound: true,
        recipients: (a) => [a.to],
        confirmTarget: (a) => a.to,
      }),
    ];

    it('names every missing hook and every forbidden combination, and only those', () => {
      expect(missingHooks(tools)).toEqual([
        'icloud_x_send_bare: confirmTarget',
        'icloud_x_send_bare: recipients',
        'icloud_x_send_bare: sender',
        'icloud_x_send_no_recipients: recipients',
        'icloud_x_send_no_recipients: sender',
        'icloud_x_invite: confirmTarget',
        'icloud_x_invite: sender',
        'icloud_x_send_ok: sender',
        'icloud_x_note: confirmTarget',
        // Calendar invitations go out from the account itself, no sender hook needed.
        'icloud_x_respond_read: outbound with access read',
        'icloud_x_local_send: outbound and local',
      ]);
    });
  });

  it('announces read tools that write local files as neither read-only nor idempotent', () => {
    const local = ALL_TOOLS.filter((t) => t.writesLocalFiles === true);
    expect(local.map((t) => t.name)).toEqual(['icloud_attachment_save']);
    for (const tool of local) {
      // Read access keeps the tool in read-only mode, it changes nothing in iCloud.
      expect(tool.access, tool.name).toBe('read');
      expect(annotationsFor(tool), tool.name).toEqual({
        title: tool.title,
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      });
    }
    for (const tool of ALL_TOOLS.filter((t) => t.access === 'read' && !t.writesLocalFiles)) {
      if (mayBeOutbound(tool)) continue;
      expect(annotationsFor(tool), tool.name).toMatchObject({
        readOnlyHint: true,
        idempotentHint: true,
      });
    }
  });

  it('descriptions are static text of a useful length', () => {
    for (const tool of ALL_TOOLS) {
      expect(tool.description.length, tool.name).toBeGreaterThan(40);
      expect(tool.description, tool.name).not.toMatch(/\$\{/);
    }
  });
});

import { z } from 'zod';
import type { AuditEntry, AuditHealth, AuditLog } from '../../src/audit/audit.js';
import type { Settings } from '../../src/config/types.js';
import { defineTool, type AnyToolDef } from '../../src/server/registry.js';
import { createServer, type CreateServerOptions } from '../../src/server/server.js';
import { fakeAccounts, fakeSettings } from './fixtures.js';

/*
 * Synthetic tools and a server builder for tests of the tool framework in
 * src/server/server.ts. The tools do nothing but count their runs, so a test
 * can tell whether a refused call reached the handler.
 */

export const elicitation = { elicitation: { form: {} } };
export const accept = () => ({ action: 'accept', content: { decision: 'allow' } });

export interface Counted {
  tool: AnyToolDef;
  /** Handler runs so far. */
  runs(): number;
}

export interface SendToolOptions {
  name?: string;
  /** Called by the handler, may throw to simulate a failure. */
  onRun?: () => void;
  /** Counts confirmTarget calls, the question is only built when asked. */
  onTarget?: () => void;
  sender?: boolean;
}

/** Outbound mail-like tool: to, cc, optional from, subject, body. */
export function sendTool(options: SendToolOptions = {}): Counted {
  let runs = 0;
  const tool = defineTool({
    name: options.name ?? 'icloud_test_send',
    category: 'mail',
    title: 'Send',
    description: 'synthetic outbound tool',
    access: 'destructive',
    outbound: true,
    input: {
      to: z.array(z.string()),
      cc: z.array(z.string()).optional(),
      from: z.string().optional(),
      subject: z.string(),
      body: z.string(),
    },
    recipients: (a) => [...a.to, ...(a.cc ?? [])],
    ...(options.sender ? { sender: (a: { from?: string }) => a.from ?? '' } : {}),
    confirmTarget: (a) => {
      options.onTarget?.();
      return `to ${a.to.join(', ')}`;
    },
    handler: async () => {
      runs++;
      options.onRun?.();
      return { sent: true };
    },
  });
  return { tool, runs: () => runs };
}

/** Untrusted read tool that returns whatever the test gives it. */
export function untrustedTool(data: () => unknown, name = 'icloud_test_read'): AnyToolDef {
  return defineTool({
    name,
    category: 'mail',
    title: 'Read',
    description: 'synthetic untrusted read tool',
    access: 'read',
    untrusted: true,
    input: {},
    handler: async () => data(),
  });
}

/** Plain write tool that counts its runs. */
export function writeTool(name = 'icloud_test_write'): Counted {
  let runs = 0;
  const tool = defineTool({
    name,
    category: 'calendar',
    title: 'Write',
    description: 'synthetic write tool',
    access: 'write',
    input: { title: z.string().optional() },
    handler: async () => (runs++, { ok: true }),
  });
  return { tool, runs: () => runs };
}

/** Plain read tool that counts its runs. */
export function readTool(name = 'icloud_test_get'): Counted {
  let runs = 0;
  const tool = defineTool({
    name,
    category: 'calendar',
    title: 'Get',
    description: 'synthetic read tool',
    access: 'read',
    input: { query: z.string().optional() },
    handler: async () => (runs++, { ok: true }),
  });
  return { tool, runs: () => runs };
}

export function buildServer(
  tools: AnyToolDef[],
  settings: Settings = fakeSettings(['lab']),
  extra: Partial<CreateServerOptions> = {},
) {
  const accounts = fakeAccounts(settings);
  const logs: string[] = [];
  const server = createServer({
    settings,
    accounts,
    tools,
    log: (m) => logs.push(m),
    ...extra,
  });
  return { server, accounts, settings, logs };
}

/** Audit log whose ready() answers `health` and whose record() may throw. */
export function brokenAuditLog(
  health: AuditHealth,
  options: { throwOnRecord?: boolean } = {},
): AuditLog & { entries: AuditEntry[] } {
  const entries: AuditEntry[] = [];
  return {
    entries,
    record(entry) {
      if (options.throwOnRecord) throw new Error('disk full');
      entries.push(entry);
    },
    flush: () => Promise.resolve(),
    ready: () => Promise.resolve(health),
  };
}

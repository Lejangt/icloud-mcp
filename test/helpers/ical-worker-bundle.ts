import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type { TestProject } from 'vitest/node';

/*
 * Global setup: builds src/icloud/ical-worker.ts with its imports into one
 * JavaScript file. Started from source, the runner would load the worker
 * through the tsx loader, which costs more than half a second per worker.
 */

declare module 'vitest' {
  export interface ProvidedContext {
    icalWorkerEntry: string;
  }
}

export default async function setup(project: TestProject): Promise<() => void> {
  const dir = mkdtempSync(join(tmpdir(), 'icloud-mcp-ical-worker-'));
  const outfile = join(dir, 'ical-worker.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../../src/icloud/ical-worker.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile,
    logLevel: 'silent',
  });
  project.provide('icalWorkerEntry', pathToFileURL(outfile).href);
  return () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

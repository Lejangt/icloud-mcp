import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type { TestProject } from 'vitest/node';

/*
 * Global setup: builds the untrusted state store and the safety session with
 * their imports into one JavaScript file. The multi-process tests in
 * untrusted-state.test.ts start many child processes and worker threads,
 * and started from source each one would load the tsx loader, which costs
 * about 0.5 s of CPU per start. Under load that made the stale lock test
 * overrun its time limit.
 */

declare module 'vitest' {
  export interface ProvidedContext {
    untrustedStateEntry: string;
  }
}

export default async function setup(project: TestProject): Promise<() => void> {
  const dir = mkdtempSync(join(tmpdir(), 'icloud-mcp-untrusted-state-'));
  const outfile = join(dir, 'untrusted-state.mjs');
  await build({
    // One file for both modules, so they share a single copy of the store code.
    stdin: {
      contents: "export * from './untrusted-state.ts';\nexport * from './session.ts';\n",
      resolveDir: fileURLToPath(new URL('../../src/safety/', import.meta.url)),
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile,
    logLevel: 'silent',
  });
  project.provide('untrustedStateEntry', pathToFileURL(outfile).href);
  return () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

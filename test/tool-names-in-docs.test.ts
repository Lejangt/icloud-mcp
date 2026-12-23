import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ALL_TOOLS } from '../src/tools/catalog.js';

/*
 * Every tool name that README.md, SECURITY.md, docs/ and scripts/ mention
 * must exist in the catalog, so a renamed tool cannot leave a hint behind
 * that sends the user or an agent to a tool that does not exist.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Placeholders in the text that stand for any tool name. */
const PLACEHOLDERS = new Set(['icloud_something']);

function filesBelow(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(path.join(ROOT, dir))) {
    const rel = path.join(dir, name);
    if (statSync(path.join(ROOT, rel)).isDirectory()) out.push(...filesBelow(rel));
    else if (/\.(md|ts|mjs|js)$/.test(name)) out.push(rel);
  }
  return out;
}

describe('tool names in the documentation and scripts', () => {
  it('name only tools of the catalog', () => {
    const known = new Set(ALL_TOOLS.map((t) => t.name));
    const files = ['README.md', 'SECURITY.md', ...filesBelow('docs'), ...filesBelow('scripts')];
    const unknown: string[] = [];
    for (const file of files) {
      const text = readFileSync(path.join(ROOT, file), 'utf8');
      for (const m of text.matchAll(/\bicloud_[a-z0-9_]+/g)) {
        if (!known.has(m[0]) && !PLACEHOLDERS.has(m[0])) unknown.push(`${file}: ${m[0]}`);
      }
    }
    expect(unknown).toEqual([]);
  });
});

/*
 * Generates the files derived from the tool catalog:
 *   config.schema.json  JSON Schema of the settings file
 *   docs/tools.md       tool reference, one section per category
 *
 * `npm run generate` writes the files. `npm run generate -- --check` writes
 * nothing and exits with 1 when a file is missing or out of date, which CI uses.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { accessLetter, type CatalogEntry, settingsJsonSchema } from '../src/config/schema.js';
import { OFF_WITHOUT_ENTRY, presetEntry, presetLevel } from '../src/config/levels.js';
import { type AnyToolDef, CATEGORIES, mayBeOutbound } from '../src/server/registry.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const catalog: CatalogEntry[] = ALL_TOOLS.map(({ name, category, access, title }) => ({
  name,
  category,
  access,
  title,
}));

interface ParamSchema {
  properties?: Record<string, { description?: string }>;
  required?: string[];
}

function paramsOf(tool: AnyToolDef): ParamSchema {
  return z.toJSONSchema(z.object(tool.input), {
    io: 'input',
    unrepresentable: 'any',
  }) as ParamSchema;
}

/* Access letter, with O when the tool sends to other people. */
function accessCell(tool: AnyToolDef): string {
  const letter = accessLetter(tool.access);
  if (!mayBeOutbound(tool)) return letter;
  return tool.outbound === true ? `${letter}, O` : `${letter}, O (some arguments)`;
}

function toolsMarkdown(): string {
  const localNames = ALL_TOOLS.filter((t) => t.local)
    .map((t) => `\`${t.name}\``)
    .join(', ');
  const offNames = ALL_TOOLS.filter((t) => OFF_WITHOUT_ENTRY.has(t.name))
    .map((t) => `\`${t.name}\``)
    .join(', ');
  const out: string[] = [
    '# Tools',
    '',
    'Access: R = read, W = write, D = destructive. O = outbound: the call sends something to other people (mail, invitations), so it counts against the outbound rate limit. `O (some arguments)` means the tool is outbound only for certain arguments. `untrusted` means the result contains content from third parties and is returned wrapped in the untrusted data envelope.',
    '',
    `Every tool also takes the optional parameter \`account\`, except local tools (${localNames}), which never contact iCloud.`,
    '',
    'Preset: what a tool does unless the settings file says otherwise. `ask` means the user confirms every call, and a call that nobody can confirm is refused. `allow` means no question. Every tool can be set to `off`, `ask` or `allow` in the settings file or with `icloud-mcp tools set <tool> <level>`. Sharing and publishing a calendar ask in every case, and so does sending after the session received third party content (`safety.outbound.confirmAfterUntrustedContent`).',
    '',
    `A settings file that does not name them leaves these tools off: ${offNames}. A new file sets them to \`ask\`.`,
    '',
  ];

  for (const category of CATEGORIES) {
    const tools = ALL_TOOLS.filter((t) => t.category === category.id);
    if (tools.length === 0) continue;

    out.push(`## ${category.title}`, '', category.description, '');

    for (const tool of tools) {
      const params = paramsOf(tool);
      const lines = Object.entries(params.properties ?? {}).map(([key, value]) => {
        const required = params.required?.includes(key) ? 'required' : 'optional';
        const description = (value.description ?? 'No description.').replace(/\s+/g, ' ');
        return `- \`${key}\` (${required}): ${description}`;
      });
      if (lines.length === 0) {
        lines.push(
          tool.local ? '- None. Local tool, no `account` parameter.' : '- None besides `account`.',
        );
      }
      const flags = [`Access: ${accessCell(tool)}`];
      const note =
        presetEntry(tool) === true ? ', `ask` for files from `attachments.uploadDirs`' : '';
      flags.push(`Preset: \`${presetLevel(tool)}\`${note}`);
      if (tool.untrusted) flags.push('untrusted');
      if (OFF_WITHOUT_ENTRY.has(tool.name)) flags.push('off in a file that does not name it');
      out.push(
        `### \`${tool.name}\``,
        '',
        flags.join('. ') + '.',
        '',
        tool.description.trim().replace(/\s+/g, ' '),
        '',
        '**Parameters**',
        '',
        ...lines,
        '',
      );
    }
  }

  return out.join('\n');
}

const files = [
  {
    path: 'config.schema.json',
    content: `${JSON.stringify(settingsJsonSchema(catalog), null, 2)}\n`,
  },
  { path: 'docs/tools.md', content: toolsMarkdown() },
];

const check = process.argv.includes('--check');
let stale = false;

for (const file of files) {
  const target = join(root, file.path);
  if (check) {
    const current = existsSync(target) ? readFileSync(target, 'utf8') : undefined;
    if (current !== file.content) {
      console.error(`out of date: ${file.path}`);
      stale = true;
    }
    continue;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, file.content);
  console.log(`wrote ${file.path}`);
}

if (check && stale) {
  console.error('Run "npm run generate" and commit the result.');
  process.exitCode = 1;
} else if (check) {
  console.log('generated files are up to date');
}

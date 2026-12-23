import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CATEGORIES, defineTool, mayBeOutbound, type AnyToolDef } from '../src/server/registry.js';

describe('defineTool', () => {
  it('keeps the input types and fits into AnyToolDef, outbound functions included', () => {
    const tool = defineTool({
      name: 'icloud_example',
      category: 'mail',
      title: 'Example',
      description: 'Example tool.',
      access: 'write',
      input: { to: z.array(z.string()) },
      outbound: (args) => args.to.length > 0,
      confirmTarget: (args) => args.to.join(', '),
      handler: async (args) => args.to.length + (args.account ? 1 : 0),
    });
    const list: AnyToolDef[] = [tool];
    expect(list).toHaveLength(1);
    expect(mayBeOutbound(tool)).toBe(true);
    expect(mayBeOutbound({ ...tool, outbound: false })).toBe(false);
  });

  it('has the five categories of the contract', () => {
    expect(CATEGORIES.map((c) => c.id)).toEqual([
      'core',
      'calendar',
      'reminders',
      'contacts',
      'mail',
    ]);
  });
});

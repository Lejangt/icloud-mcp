import { describe, expect, it } from 'vitest';
import { sanitizeUntrusted } from '../src/safety/untrusted.js';
import { underLimit } from './helpers/timing.js';

/*
 * Keys that become equal after normalization are renamed `k (2)`, `k (3)`
 * and so on. Searching the next free number from 2 for every key made
 * 20,000 such keys take about a minute.
 */

/** Zero width and other removed characters, so every key below normalizes to "k". */
const INVISIBLE = [0x200b, 0x200c, 0x2060, 0x2061, 0x2062, 0x2063, 0xfeff, 0x00ad].map((c) =>
  String.fromCodePoint(c),
);

/** The n-th distinct key: "k" followed by n written in base 8 with invisible digits. */
function invisibleKey(n: number): string {
  let suffix = '';
  let rest = n;
  do {
    suffix += INVISIBLE[rest % INVISIBLE.length];
    rest = Math.floor(rest / INVISIBLE.length);
  } while (rest > 0);
  return `k${suffix}`;
}

describe('renaming keys that become equal', () => {
  it('renames 20,000 keys that all become "k" in linear time', () => {
    const input: Record<string, number> = { k: 0 };
    for (let i = 1; i <= 20_000; i++) input[invisibleKey(i)] = i;
    expect(Object.keys(input)).toHaveLength(20_001);
    const { value: result, ms: took } = underLimit(
      () => sanitizeUntrusted(input, { detectInjection: false }),
      3_000,
    );
    const { value } = result;
    const out = value as Record<string, number>;
    expect(Object.keys(out)).toHaveLength(20_001);
    expect(out.k).toBe(0);
    expect(out['k (2)']).toBe(1);
    expect(out['k (20001)']).toBe(20_000);
    expect(took).toBeLessThan(3_000);
  });

  it('still skips names that are taken by real keys', () => {
    const z = INVISIBLE[0]!;
    const { value } = sanitizeUntrusted({
      'k (3)': 'real',
      k: 1,
      [`k${z}`]: 2,
      [`k${z}${z}`]: 3,
      [`k${z}${z}${z}`]: 4,
      [`k (2)${z}`]: 5,
    });
    expect(value).toEqual({
      'k (3)': 'real',
      k: 1,
      'k (2)': 2,
      'k (4)': 3,
      'k (5)': 4,
      'k (2) (2)': 5,
    });
  });
});

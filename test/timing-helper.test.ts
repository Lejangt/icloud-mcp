import { describe, expect, it } from 'vitest';
import { linearReference, loadScaledLimit } from './helpers/timing.js';

/*
 * The time limits of test/safety-html-nesting.test.ts grow with the load of
 * the host through a reference run. When the reference ran the checked code
 * itself, a regression that made every input superlinear (plain text too)
 * grew the limit with it and passed. The reference is now linear work of its
 * own, so such a regression misses the limit.
 */

const unit = 2_000_000;

/**
 * A converter with an extra cost quadratic in its input, on every input alike.
 * On a fast CI runner it takes about 4 s for 2 MB, twice the limit there,
 * and about 17 s on a slower idle host. The test timeout leaves room for load.
 */
function regressed(s: string): number {
  const n = Math.floor(s.length / 60);
  let acc = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) acc += s.charCodeAt((i * j) % s.length);
  return acc;
}

describe('loadScaledLimit with linearReference', () => {
  it('lets a superlinear regression miss the limit', () => {
    const input = '<div>x</div>'.repeat(Math.floor(unit / 12));
    const limit = loadScaledLimit(2000, () => linearReference(unit), 6);
    const start = performance.now();
    regressed(input);
    expect(performance.now() - start).toBeGreaterThan(limit);
  }, 180_000);
});

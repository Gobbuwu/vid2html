import { describe, expect, it } from 'vitest';
import { judgeLeak } from '../../src/verify/leak.js';

const iterations = Array.from({ length: 19 }, (_, i) => 10 + i * 5);
const noise = [0, 7, -5, 3, -8, 6, 2, -4, 9, -7, 1, 5, -6, 8, -3, 4, -9, 0, 3];

describe('judgeLeak', () => {
  it('catches one handle lost per reload under noise', () => {
    const v = judgeLeak({ iterations, values: iterations.map((n, i) => 2400 + n + noise[i]!) }, 0.5);
    expect(v.leaked).toBe(true);
    expect(v.perIteration).toBeCloseTo(1, 0);
  });

  it('accepts a flat noisy series and one step early on', () => {
    expect(judgeLeak({ iterations, values: noise.map((x) => 2400 + x) }, 0.5).leaked).toBe(false);
    expect(judgeLeak({ iterations, values: iterations.map((n) => (n < 15 ? 2400 : 2420)) }, 0.5).leaked).toBe(false);
  });

  it('needs enough samples', () => {
    expect(() => judgeLeak({ iterations: [1, 2], values: [1, 2] }, 0.5)).toThrow(/6 samples/);
  });
});

import { describe, expect, it } from 'vitest';
import { perTradeInterval } from '../src/zeropoint/stats';

describe('zero-point per-trade interval', () => {
  it('pools trades by weight and clusters the error by path', () => {
    const r = perTradeInterval([
      { sum: 1, count: 1 },
      { sum: 4, count: 2 },
      { sum: 4, count: 3 },
      { sum: 0, count: 0 },
    ]);
    expect(r.paths).toBe(3);
    expect(r.trades).toBe(6);
    expect(r.mean).toBe(1.5);
    expect(r.se).toBe(0.25);
    expect(r.halfWidth).toBeCloseTo(0.49, 12);
    expect(r.lower).toBeCloseTo(1.01, 12);
    expect(r.upper).toBeCloseTo(1.99, 12);
    expect(r.status).toBe('not precise enough');
  });

  it.each([
    ['no paths', []],
    ['only empty paths', [{ sum: 0, count: 0 }, { sum: 0, count: 0 }]],
    ['one path', [{ sum: 3, count: 2 }]],
    ['one path with trades', [{ sum: 3, count: 2 }, { sum: 0, count: 0 }]],
  ])('is not computable with %s', (_, input) => {
    const r = perTradeInterval(input);
    expect(r.mean).toBeNull();
    expect(r.se).toBeNull();
    expect(r.lower).toBeNull();
    expect(r.upper).toBeNull();
    expect(r.halfWidth).toBeNull();
    expect(r.status).toBe('not computable');
  });

  it('is ok at a half-width of exactly 0.005 and not precise enough just above', () => {
    const v = 0.005 / 1.96;
    const at = perTradeInterval([
      { sum: v, count: 1 },
      { sum: -v, count: 1 },
    ]);
    expect(at.mean).toBe(0);
    expect(at.halfWidth).toBe(0.005);
    expect(at.lower).toBe(-0.005);
    expect(at.upper).toBe(0.005);
    expect(at.status).toBe('ok');
    const w = v * (1 + 1e-12);
    const above = perTradeInterval([
      { sum: w, count: 1 },
      { sum: -w, count: 1 },
    ]);
    expect(above.halfWidth).toBeGreaterThan(0.005);
    expect(above.status).toBe('not precise enough');
  });

  it('keeps non-finite values out of the result', () => {
    for (const bad of [NaN, Infinity, -Infinity, Number.MAX_VALUE]) {
      const r = perTradeInterval([
        { sum: bad, count: 1 },
        { sum: -1, count: 1 },
        { sum: 1, count: 1 },
      ]);
      expect(r.status).toBe('not computable');
      for (const v of [r.mean, r.se, r.lower, r.upper, r.halfWidth]) expect(v).toBeNull();
      expect(Number.isFinite(r.trades)).toBe(true);
    }
  });
});

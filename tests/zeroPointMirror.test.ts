import { describe, expect, it } from 'vitest';
import type { Candle } from '../src/core/candles';
import { atr } from '../src/core/indicators';
import type { Dataset } from '../src/core/lab';
import { FIXED } from '../src/zeropoint/config';
import { classifyExit, classSummary, isZeroViolation, measurePair, newMirrorTotals, recordPair, sampleSignalBars } from '../src/zeropoint/mirror';

const T0 = Date.UTC(2020, 0, 6);
const H = 3_600_000;
const P = 1.1;
/** Signal bar: ATR(14) is warmed up through it on narrow, identical bars. */
const M = 20;

function flat(i: number, half = 0.0005): Candle {
  return { t: T0 + i * H, o: P, h: P + half, l: P - half, c: P, v: 1 };
}

/** Flat bars; optionally one wider (but level-free) bar so that ATR at e - 1 differs from ATR at m. */
function base(n: number, wideAt?: number): Candle[] {
  return Array.from({ length: n }, (_, i) => flat(i, i === wideAt ? 0.0008 : 0.0005));
}

function dsOf(candles: Candle[]): Dataset {
  return { symbol: 'EURUSD', pip: 0.0001, spreadPips: 0, conv: { kind: 'one' }, candles };
}

/** Levels of a pair at signal bar M with distance k, before the exit bar is set. */
function levels(c: Candle[], k: number) {
  const a = atr(c, 14);
  const d = k * a[M];
  const entry = c[M + 1].o;
  return { a, d, entry, upper: entry + d, lower: entry - d };
}

function setBar(c: Candle[], e: number, o: number, h: number, l: number, close = o) {
  c[e] = { t: T0 + e * H, o, h, l, c: close, v: 1 };
}

function measure(c: Candle[], k: number, X: number) {
  const ds = dsOf(c);
  const a = atr(c, 14);
  return { r: measurePair(ds, a, M, k, X), a };
}

describe('zero-point mirror pairs, X = 0', () => {
  const k = 1;

  it('cancels exactly when only the upper level is touched', () => {
    const c = base(30);
    const { upper, lower, entry } = levels(c, k);
    const e = 23;
    setBar(c, e, P, upper + 0.0002, P - 0.0003, P);
    const { r } = measure(c, k, 0);
    expect(r.exitIdx).toBe(e);
    expect(r.entry).toBe(entry);
    expect(r.buy.entry).toBe(entry);
    expect(r.sell.entry).toBe(entry);
    expect(r.buy.reason).toBe('tp');
    expect(r.sell.reason).toBe('sl');
    expect(r.buy.exit).toBe(upper);
    expect(r.sell.exit).toBe(upper);
    expect(r.cls).toBe('A');
    expect(r.pairSum).toBe(0);
    expect(c[e].l).toBeGreaterThan(lower);
  });

  it('cancels exactly when only the lower level is touched', () => {
    const c = base(30);
    const { lower } = levels(c, k);
    const e = 22;
    setBar(c, e, P, P + 0.0003, lower - 0.0002, P);
    const { r } = measure(c, k, 0);
    expect(r.exitIdx).toBe(e);
    expect(r.buy.reason).toBe('sl');
    expect(r.sell.reason).toBe('tp');
    expect(r.buy.exit).toBe(lower);
    expect(r.sell.exit).toBe(lower);
    expect(r.cls).toBe('A');
    expect(r.pairSum).toBe(0);
  });

  it('closes both legs at the last close with end and cancels exactly', () => {
    const c = base(30);
    c[29] = { ...c[29], c: P + 0.0003 };
    const { r } = measure(c, k, 0);
    expect(r.exitIdx).toBe(29);
    expect(r.buy.reason).toBe('end');
    expect(r.sell.reason).toBe('end');
    expect(r.buy.exit).toBe(P + 0.0003);
    expect(r.sell.exit).toBe(P + 0.0003);
    expect(r.buy.R).toBeGreaterThan(0);
    expect(r.cls).toBe('A');
    expect(r.pairSum).toBe(0);
  });

  it('fills both legs at the gap open over one level and cancels exactly', () => {
    for (const dir of [1, -1]) {
      const c = base(30);
      const { upper, lower, entry } = levels(c, k);
      const e = 24;
      const o = dir > 0 ? upper + 0.0003 : lower - 0.0003;
      setBar(c, e, o, o + 0.0001, o - 0.0001);
      const { r } = measure(c, k, 0);
      expect(o).not.toBe(entry);
      expect(r.exitIdx).toBe(e);
      expect(r.buy.exit).toBe(o);
      expect(r.sell.exit).toBe(o);
      expect(r.buy.reason).toBe(dir > 0 ? 'tp' : 'sl');
      expect(r.sell.reason).toBe(dir > 0 ? 'sl' : 'tp');
      expect(r.cls).toBe('A');
      expect(r.pairSum).toBe(0);
    }
  });

  it('stops both legs on a bar that touches both levels from an inside open (B)', () => {
    const c = base(30);
    const { upper, lower } = levels(c, k);
    const e = 22;
    setBar(c, e, P, upper + 0.0001, lower - 0.0001, P);
    const { r } = measure(c, k, 0);
    expect(r.exitIdx).toBe(e);
    expect(r.buy.reason).toBe('sl');
    expect(r.sell.reason).toBe('sl');
    expect(r.cls).toBe('B');
    expect(r.pairSum).toBeCloseTo(-2, 9);
  });

  it('stops both legs when the open is beyond a level and both are touched (C)', () => {
    const c = base(30);
    const { upper, lower } = levels(c, k);
    const e = 23;
    const o = upper + 0.0004;
    setBar(c, e, o, o + 0.0001, lower - 0.0001, P);
    const { r } = measure(c, k, 0);
    expect(r.exitIdx).toBe(e);
    expect(r.buy.reason).toBe('sl');
    expect(r.sell.reason).toBe('sl');
    expect(r.buy.exit).toBe(lower);
    expect(r.sell.exit).toBe(o);
    expect(r.cls).toBe('C');
    expect(r.pairSum).toBeLessThan(-2);
  });

  it('counts an open exactly at a level as C (inclusive boundary)', () => {
    for (const at of ['upper', 'lower'] as const) {
      const c = base(30);
      const { upper, lower } = levels(c, k);
      const e = 22;
      const o = at === 'upper' ? upper : lower;
      setBar(c, e, o, upper + 0.0001, lower - 0.0001, P);
      const { r } = measure(c, k, 0);
      expect(r.upper).toBe(upper);
      expect(r.lower).toBe(lower);
      expect(r.exitIdx).toBe(e);
      expect(r.buy.reason).toBe('sl');
      expect(r.sell.reason).toBe('sl');
      expect(r.cls).toBe('C');
    }
    // Touching a level exactly counts as a hit.
    expect(classifyExit({ t: 0, o: 1, h: 1.01, l: 0.99, c: 1, v: 1 }, 1.01, 0.99, 'sl', 'sl')).toBe('B');
    expect(classifyExit({ t: 0, o: 1, h: 1.01, l: 0.995, c: 1, v: 1 }, 1.01, 0.99, 'tp', 'sl')).toBe('A');
    expect(classifyExit({ t: 0, o: 1, h: 1.02, l: 0.98, c: 1, v: 1 }, 1.01, 0.99, 'end', 'end')).toBe('A');
  });
});

describe('zero-point mirror pairs, X = 0.2', () => {
  const k = 1;
  const X = 0.2;
  const e = 23;

  function fixture(hAbove: number) {
    const c = base(30, e - 1);
    const { upper, d } = levels(c, k);
    setBar(c, e, P, upper + hAbove, P - 0.0003, P);
    const { r, a } = measure(c, k, X);
    return { r, a, upper, d, c };
  }

  it('uses the previous bar ATR for an unconstrained slipped stop', () => {
    const { r, a, upper, d, c } = fixture(0.002);
    expect(a[e - 1]).not.toBe(a[M]);
    expect(a[e - 1]).toBeGreaterThan(a[M]);
    expect(r.d).toBe(d);
    expect(r.exitIdx).toBe(e);
    expect(r.buy.reason).toBe('tp');
    expect(r.sell.reason).toBe('sl');
    expect(r.cls).toBe('A');
    const slip = X * a[e - 1];
    expect(c[e].h - upper).toBeGreaterThan(slip);
    expect(r.sell.exit).toBeCloseTo(upper + slip, 12);
    expect(Math.abs(r.pairSum - -Math.min(X * a[e - 1], c[e].h - upper) / d)).toBeLessThan(1e-9);
    // With the signal bar's ATR it would be another number.
    expect(Math.abs(r.pairSum - -(X * a[M]) / d)).toBeGreaterThan(1e-6);
  });

  it('clips a slipped stop to the bar extreme', () => {
    const { r, a, upper, d, c } = fixture(0.00005);
    expect(r.exitIdx).toBe(e);
    expect(r.sell.reason).toBe('sl');
    expect(r.cls).toBe('A');
    expect(c[e].h - upper).toBeLessThan(X * a[e - 1]);
    expect(r.sell.exit).toBe(c[e].h);
    expect(Math.abs(r.pairSum - -Math.min(X * a[e - 1], c[e].h - upper) / d)).toBeLessThan(1e-9);
  });

  it('fills both legs at the gap open over one level and cancels exactly', () => {
    const c = base(30, e - 1);
    const { upper, entry } = levels(c, k);
    const o = upper + 0.0003;
    setBar(c, e, o, o + 0.0001, o - 0.0001);
    const { r } = measure(c, k, X);
    expect(o).not.toBe(entry);
    expect(r.exitIdx).toBe(e);
    expect(r.buy.exit).toBe(o);
    expect(r.sell.exit).toBe(o);
    expect(r.cls).toBe('A');
    expect(r.pairSum).toBe(0);
  });
});

describe('zero-point mirror bookkeeping', () => {
  it('reports a null mean for an empty class', () => {
    expect(classSummary(newMirrorTotals().C)).toEqual({ count: 0, meanPairSum: null });
    expect(classSummary({ count: 2, sum: -3 })).toEqual({ count: 2, meanPairSum: -1.5 });
  });

  it('counts only a nonzero class-A pair at X = 0 as a violation, without throwing', () => {
    const t = newMirrorTotals();
    expect(() => {
      recordPair(t, 0, 'A', 1e-12);
      recordPair(t, 0, 'B', -0.37);
      recordPair(t, 0, 'C', -2.1);
      recordPair(t, 0, 'A', 0);
      recordPair(t, 0.2, 'A', -0.05);
    }).not.toThrow();
    expect(t.violations).toBe(1);
    expect(t.A).toEqual({ count: 3, sum: 1e-12 - 0.05 });
    expect(t.B).toEqual({ count: 1, sum: -0.37 });
    expect(t.C).toEqual({ count: 1, sum: -2.1 });
    expect(isZeroViolation(0, 'A', -1e-15)).toBe(true);
    expect(isZeroViolation(0, 'B', 1)).toBe(false);
    expect(isZeroViolation(0.2, 'A', 1)).toBe(false);
  });

  it('samples signal bars with replacement from [20, hours - 2], repeatably', () => {
    const cfg = { ...FIXED, hours: 24, mirrorPerPath: 400 };
    const bars = sampleSignalBars(cfg, 5);
    expect(bars).toEqual(sampleSignalBars(cfg, 5));
    expect(bars.length).toBe(400);
    expect(Math.min(...bars)).toBe(20);
    expect(Math.max(...bars)).toBe(22);
    expect(new Set(bars).size).toBe(3);
    const big = sampleSignalBars(FIXED, 0);
    expect(big.length).toBe(20);
    for (const m of big) expect(m >= 20 && m <= FIXED.hours - 2 && Number.isInteger(m)).toBe(true);
  });
});

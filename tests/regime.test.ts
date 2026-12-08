import { describe, expect, it } from 'vitest';
import { byRegime, regimes, type Regime } from '../src/core/analytics';
import type { BtTrade } from '../src/core/backtest';
import type { Candle } from '../src/core/candles';
import { Rng } from '../src/core/rng';

const T0 = Date.UTC(2024, 0, 2, 0, 0, 0);
const H = 3_600_000;

/** Seeded random-walk candles at fixed hourly timestamps. */
function walk(seed: number, n: number): Candle[] {
  const rng = new Rng(seed);
  const out: Candle[] = [];
  let c = 1.1;
  for (let i = 0; i < n; i++) {
    const o = c;
    // Volatility drifts slowly so the ATR baseline produces low / normal / high labels.
    const vol = 0.0005 * (1 + 0.8 * Math.sin(i / 37));
    c = o + rng.normal() * vol + 0.0002 * Math.sin(i / 23);
    const h = Math.max(o, c) + rng.next() * vol;
    const l = Math.min(o, c) - rng.next() * vol;
    out.push({ t: T0 + i * H, o, h, l, c, v: 100 });
  }
  return out;
}

/** Candles from close/half-width pairs at fixed hourly timestamps. */
function bars(closes: readonly number[], half: (i: number) => number): Candle[] {
  return closes.map((c, i) => ({ t: T0 + i * H, o: c, h: c + half(i), l: c - half(i), c, v: 100 }));
}

const rising = (n: number) => bars(Array.from({ length: n }, (_, i) => 100 + i), () => 1);
const falling = (n: number) => bars(Array.from({ length: n }, (_, i) => 1000 - i), () => 1);
const alternating = (n: number) => bars(Array.from({ length: n }, (_, i) => 100 + (i % 2)), () => 1);

function expectPrefixStable(candles: readonly Candle[], opts?: { atrWindow?: number }) {
  const full = regimes(candles, opts);
  expect(full).toHaveLength(candles.length);
  for (let len = 0; len <= candles.length; len++) {
    expect(regimes(candles.slice(0, len), opts)).toEqual(full.slice(0, len));
  }
  return full;
}

describe('regimes — prefix consistency', () => {
  it('short window: every prefix equals the slice of the full labels, incl. 28 and 29 bars', () => {
    for (const seed of [1, 42, 20240102]) {
      const candles = walk(seed, 160);
      const full = expectPrefixStable(candles, { atrWindow: 8 });
      expect(full.slice(0, 28).every((r) => r === 'unknown')).toBe(true);
      expect(full[28]).not.toBe('unknown');
      expect(full.slice(28).every((r) => r !== 'unknown')).toBe(true);
      expect(regimes(candles.slice(0, 28), { atrWindow: 8 })).toEqual(Array(28).fill('unknown'));
      const p29 = regimes(candles.slice(0, 29), { atrWindow: 8 });
      expect(p29[27]).toBe('unknown');
      expect(p29[28]).toBe(full[28]);
      expect(p29[28]).not.toBe('unknown');
    }
  });

  it('short window fixtures produce several distinct known labels', () => {
    const seen = new Set<Regime>();
    for (const seed of [1, 42, 20240102]) for (const r of regimes(walk(seed, 160), { atrWindow: 8 })) seen.add(r);
    seen.delete('unknown');
    expect(seen.size).toBeGreaterThanOrEqual(3);
  });

  it('default window: every prefix equals the slice of the full labels beyond index 512', () => {
    for (const seed of [7, 99]) {
      const candles = walk(seed, 530);
      const full = expectPrefixStable(candles);
      expect(full.slice(0, 512).every((r) => r === 'unknown')).toBe(true);
      expect(full.slice(512).every((r) => r !== 'unknown')).toBe(true);
    }
  });
});

describe('regimes — hand-made fixtures', () => {
  it('steady rising bars are up-normal', () => {
    const r = regimes(rising(60), { atrWindow: 8 });
    expect(r.slice(0, 28).every((x) => x === 'unknown')).toBe(true);
    expect(r.slice(28).every((x) => x === 'up-normal')).toBe(true);
  });

  it('steady falling bars are down-normal', () => {
    const r = regimes(falling(60), { atrWindow: 8 });
    expect(r.slice(0, 28).every((x) => x === 'unknown')).toBe(true);
    expect(r.slice(28).every((x) => x === 'down-normal')).toBe(true);
  });

  it('alternating closes are range-normal', () => {
    const r = regimes(alternating(60), { atrWindow: 8 });
    expect(r.slice(0, 28).every((x) => x === 'unknown')).toBe(true);
    expect(r.slice(28).every((x) => x === 'range-normal')).toBe(true);
  });

  it('default warm-up: unknown through index 511, classifiable at 512', () => {
    const r = regimes(rising(520));
    expect(r[511]).toBe('unknown');
    expect(r.slice(0, 512).every((x) => x === 'unknown')).toBe(true);
    expect(r[512]).toBe('up-normal');
    const w = regimes(walk(3, 520));
    expect(w[511]).toBe('unknown');
    expect(w[512]).not.toBe('unknown');
  });

  it('ADX threshold override changes the trend classification', () => {
    // The rising fixture has ADX exactly 100: trend needs ADX strictly above the threshold.
    expect(regimes(rising(40), { atrWindow: 8, adxThreshold: 99.9 })[35]).toBe('up-normal');
    expect(regimes(rising(40), { atrWindow: 8, adxThreshold: 100 })[35]).toBe('range-normal');
    expect(regimes(falling(40), { atrWindow: 8, adxThreshold: 100 })[35]).toBe('range-normal');
  });

  it('infinite ADX thresholds follow the strict comparison; empty input never throws', () => {
    const tail = (r: Regime[]) => r.slice(28);
    const opts = (adxThreshold: number) => ({ atrWindow: 8, adxThreshold });
    expect(tail(regimes(rising(40), opts(Infinity)))).toEqual(Array(12).fill('range-normal'));
    expect(tail(regimes(falling(40), opts(Infinity)))).toEqual(Array(12).fill('range-normal'));
    expect(tail(regimes(rising(40), opts(-Infinity)))).toEqual(Array(12).fill('up-normal'));
    expect(tail(regimes(falling(40), opts(-Infinity)))).toEqual(Array(12).fill('down-normal'));
    expect(regimes(rising(40), opts(-Infinity)).slice(0, 28)).toEqual(Array(28).fill('unknown'));
    for (const t of [Infinity, -Infinity, Number.NaN]) expect(regimes([], { adxThreshold: t })).toEqual([]);
    expect(regimes([], { atrWindow: 0 })).toEqual([]);
    expect(() => regimes(rising(5), { adxThreshold: Number.NaN })).toThrow(RangeError);
  });

  it('a sustained threefold range increase becomes high, a decrease becomes low', () => {
    const base = 600;
    const after = 60;
    const n = base + after;
    const flat = Array<number>(n).fill(100);
    const up = regimes(bars(flat, (i) => (i < base ? 1 : 3)));
    expect(up[base - 1]).toBe('range-normal');
    expect(up.slice(base + 20)).toEqual(Array(after - 20).fill('range-high'));
    const down = regimes(bars(flat, (i) => (i < base ? 3 : 1)));
    expect(down[base - 1]).toBe('range-normal');
    expect(down.slice(base + 20)).toEqual(Array(after - 20).fill('range-low'));
  });

  it('empty input returns an empty array and the input is not modified', () => {
    expect(regimes([])).toEqual([]);
    const c = Object.freeze(rising(40).map((b) => Object.freeze(b)));
    const before = JSON.stringify(c);
    regimes(c, { atrWindow: 8 });
    expect(JSON.stringify(c)).toBe(before);
  });

  it('rejects an invalid atrWindow', () => {
    for (const w of [0, -1, 2.5, Number.NaN]) expect(() => regimes(rising(5), { atrWindow: w })).toThrow(RangeError);
  });
});

function trade(entryIdx: number, exitIdx: number, net: number, risk: number): BtTrade {
  return { side: 'buy', entryIdx, exitIdx, entry: 1, exit: 1, units: 1, pips: 0, net, risk, reason: 'signal' };
}

describe('byRegime', () => {
  const labels: Regime[] = ['up-normal', 'down-high', 'range-low', 'unknown', 'up-normal', 'down-high', 'range-low', 'up-normal'];
  labels[9] = 'down-high'; // index 8 stays a gap: a missing entry label followed by a known exit label
  const trades: BtTrade[] = [
    trade(0, 1, 30, 10), // up-normal, R 3
    trade(1, 2, 15, 0), // down-high, zero risk
    trade(2, 3, 0, 5), // range-low, break-even, R 0
    trade(3, 4, 8, 4), // explicit unknown, R 2
    trade(4, 5, -10, 20), // up-normal, R -0.5
    trade(8, 9, -2, 8), // missing entry label (exit down-high) → unknown, R -0.25
    trade(5, 6, -5, 0), // down-high, zero risk
    trade(6, 7, 12, 6), // range-low, R 2
    trade(7, 2, 0, 0), // up-normal, break-even and zero risk
  ];

  it('groups by entry regime with hand-computed figures', () => {
    const rows = byRegime(trades, labels);
    expect(rows.map((r) => r.regime)).toEqual(['up-normal', 'down-high', 'range-low', 'unknown']);
    const [up, down, range, unknown] = rows;
    expect(up.trades).toBe(3);
    expect(up.winRate).toBeCloseTo(1 / 3, 12);
    expect(up.avgR).toBeCloseTo(1.25, 12);
    expect(up.net).toBe(20);
    expect(down).toEqual({ regime: 'down-high', trades: 2, winRate: 0.5, avgR: null, net: 10 });
    expect(range.trades).toBe(2);
    expect(range.winRate).toBe(0.5);
    expect(range.avgR).toBeCloseTo(1, 12);
    expect(range.net).toBe(12);
    expect(unknown.trades).toBe(2);
    expect(unknown.winRate).toBe(0.5);
    expect(unknown.avgR).toBeCloseTo(0.875, 12);
    expect(unknown.net).toBe(6);
  });

  it('grouped counts and net reconcile to the input totals; inputs are not mutated', () => {
    const fl = Object.freeze(labels.slice());
    const ft = Object.freeze(trades.map((t) => Object.freeze({ ...t })));
    const rows = byRegime(ft, fl);
    expect(rows.reduce((s, r) => s + r.trades, 0)).toBe(trades.length);
    expect(rows.reduce((s, r) => s + r.net, 0)).toBe(trades.reduce((s, t) => s + t.net, 0));
    expect(fl).toEqual(labels);
  });

  it('empty inputs return an empty array', () => {
    expect(byRegime([], labels)).toEqual([]);
    expect(byRegime([], [])).toEqual([]);
    const gap: Regime[] = [];
    gap[1] = 'up-high'; // entry index 0 is missing, the exit bar at index 1 has a known label
    expect(byRegime([trade(0, 1, 1, 1)], gap)).toEqual([{ regime: 'unknown', trades: 1, winRate: 1, avgR: 1, net: 1 }]);
  });
});

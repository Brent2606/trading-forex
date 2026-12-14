import { describe, expect, it } from 'vitest';
import { regimes, type Regime } from '../src/core/analytics';
import type { BtTrade } from '../src/core/backtest';
import type { Candle } from '../src/core/candles';
import { Rng } from '../src/core/rng';
import { labelAtEntry, REGIME_LABELS, regimeForward, type ForwardRow } from '../src/regime/forward';

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** Monday 5 January 2026, 00:00 UTC. */
const T0 = Date.UTC(2026, 0, 5);

/** abs(actual - expected) <= 1e-9 * abs(expected) + 1e-12 */
function near(actual: number | null, expected: number) {
  expect(actual).not.toBeNull();
  expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(1e-9 * Math.abs(expected) + 1e-12);
}

/**
 * Candles of width 1 around exact binary closes (high = close + 0.5, low = close - 0.5): with steps of at most 0.5
 * every true range is 1, so ATR(14) is exactly 1 from index 13 on and NaN before. Hourly times unless given.
 */
function bars(closes: readonly number[], times?: readonly number[]): Candle[] {
  return closes.map((c, i) => ({ t: times ? times[i] : T0 + i * HOUR, o: c, h: c + 0.5, l: c - 0.5, c, v: 0 }));
}

/** `unknown` everywhere except the given indices. */
function only(length: number, at: Record<number, Regime>): Regime[] {
  return Array.from({ length }, (_, i) => at[i] ?? 'unknown');
}

const rowOf = (rows: readonly ForwardRow[], h: number, label: string) => {
  const r = rows.find((x) => x.h === h && x.label === label);
  expect(r).toBeDefined();
  return r as ForwardRow;
};

/** n of one label at one horizon. */
const countOf = (candles: Candle[], labels: Regime[], h = 1, label = 'up-low') => rowOf(regimeForward(candles, labels, [h]).rows, h, label).n;

/**
 * The hand-worked fixture: 22 bars, indices 0..13 at 100, then the closes below; origins 13..20 labelled; 13..15 on
 * day one, 16..18 on day two, 19..21 on day three.
 */
const HAND_CLOSES = [...Array<number>(14).fill(100), 100.5, 100.25, 100.75, 100.5, 101, 101, 100.5, 100.75];
const HAND_TIMES = HAND_CLOSES.map((_, i) => (i < 16 ? T0 + i * HOUR : i < 19 ? T0 + DAY + (i - 16) * HOUR : T0 + 2 * DAY + (i - 19) * HOUR));
const U = 'up-low';
const D = 'down-high';
const HAND_LABELS = only(22, { 13: U, 14: U, 15: D, 16: U, 17: U, 18: D, 19: D, 20: U, 21: D });

describe('regimeForward: hand-worked fixture', () => {
  const candles = bars(HAND_CLOSES, HAND_TIMES);
  const result = regimeForward(candles, HAND_LABELS, [4, 1]);

  it('keeps the supplied horizon order and nine rows per horizon in label order', () => {
    expect(result.horizons).toEqual([4, 1]);
    expect(result.rows.map((r) => [r.h, r.label])).toEqual([...REGIME_LABELS.map((l) => [4, l]), ...REGIME_LABELS.map((l) => [1, l])]);
    expect(REGIME_LABELS).toEqual(['up-low', 'up-normal', 'up-high', 'down-low', 'down-normal', 'down-high', 'range-low', 'range-normal', 'range-high']);
  });

  it('computes counts, persistence, moves, clustered se and size ratios after 1 bar', () => {
    // up-low origins 13, 14, 16, 17, 20: moves +0.5, -0.25, -0.25, +0.5, +0.25; next labels match at 13 and 16.
    const up = rowOf(result.rows, 1, U);
    expect(up.n).toBe(5);
    near(up.baseRate, 5 / 8);
    near(up.persistence, 2 / 5);
    near(up.move.mean, 0.15);
    expect(up.move.days).toBe(3);
    // Day sums 0.25 (2), 0.25 (2), 0.25 (1): residuals -0.05, -0.05, 0.1; se = sqrt(1.5 * 0.015) / 5.
    near(up.move.se, 0.03);
    near(up.move.t, 5);
    near(up.size, 0.35);
    near(up.sizeRatio, 0.35 / (2.75 / 8));
    // down-high origins 15, 18, 19: moves +0.5, 0, -0.5, one per day; next label matches at 18 only.
    const down = rowOf(result.rows, 1, D);
    expect(down.n).toBe(3);
    near(down.baseRate, 3 / 8);
    near(down.persistence, 1 / 3);
    near(down.move.mean, 0);
    expect(down.move.days).toBe(3);
    near(down.move.se, Math.sqrt(0.75) / 3);
    near(down.move.t, 0);
    near(down.size, 1 / 3);
    near(down.sizeRatio, 1 / 3 / (2.75 / 8));
  });

  it('computes the 4-bar horizon with two day clusters and a single-day label', () => {
    // up-low origins 13, 14, 16, 17: moves 0.5, 0.5, -0.25, 0.25; labels 4 bars later match at 13 and 16 and 17's is down-high.
    const up = rowOf(result.rows, 4, U);
    expect(up.n).toBe(4);
    near(up.baseRate, 0.8);
    near(up.persistence, 0.5);
    near(up.move.mean, 0.25);
    expect(up.move.days).toBe(2);
    // Day sums 1.0 and 0 over 2 bars each: residuals 0.5, -0.5; se = sqrt(2 * 0.5) / 4.
    near(up.move.se, 0.25);
    near(up.move.t, 1);
    near(up.size, 0.375);
    near(up.sizeRatio, 0.375 / 0.45);
    const down = rowOf(result.rows, 4, D);
    expect(down.n).toBe(1);
    near(down.baseRate, 0.2);
    near(down.persistence, 1);
    near(down.move.mean, 0.75);
    expect(down.move.days).toBe(1);
    expect(down.move.se).toBeNull();
    expect(down.move.t).toBeNull();
    near(down.size, 0.75);
    near(down.sizeRatio, 0.75 / 0.45);
  });

  it('leaves the other labels empty while two labels have data', () => {
    for (const r of result.rows.filter((x) => x.label !== U && x.label !== D)) {
      expect(r).toEqual({ label: r.label, h: r.h, n: 0, baseRate: 0, persistence: null, move: { mean: null, se: null, t: null, days: 0 }, size: null, sizeRatio: null });
    }
  });

  it('uses the default horizons 1, 4, 24 and gives nine all-null rows where no origin fits', () => {
    const d = regimeForward(candles, HAND_LABELS);
    expect(d.horizons).toEqual([1, 4, 24]);
    expect(d.rows.map((r) => r.h)).toEqual([...Array<number>(9).fill(1), ...Array<number>(9).fill(4), ...Array<number>(9).fill(24)]);
    expect(d.rows.slice(0, 18)).toEqual(regimeForward(candles, HAND_LABELS, [1, 4]).rows);
    for (const r of d.rows.slice(18)) {
      expect(r).toEqual({ label: r.label, h: 24, n: 0, baseRate: null, persistence: null, move: { mean: null, se: null, t: null, days: 0 }, size: null, sizeRatio: null });
    }
  });
});

describe('regimeForward: moves in units of the origin ATR', () => {
  /**
   * Bars 0..13 are flat at 100 with width 2, so ATR(14) is 2 at index 13. Bars 14..17 have true ranges 16, 17, 18
   * and 19 (each contains the previous close), so Wilder's ATR becomes (13*2+16)/14 = 3, (13*3+17)/14 = 4,
   * (13*4+18)/14 = 5 and (13*5+19)/14 = 6: every origin has a different ATR from its destination.
   * Closes 13..17: 100, 101, 99.5, 101.5, 102.75. Indices 0..14 on day one, 15..17 on day two.
   */
  const flat = Array.from({ length: 14 }, (_, i) => ({ t: T0 + i * HOUR, o: 100, h: 101, l: 99, c: 100, v: 0 }));
  const tail = [
    { o: 100, h: 108, l: 92, c: 101 },
    { o: 101, h: 108, l: 91, c: 99.5 },
    { o: 99.5, h: 109, l: 91, c: 101.5 },
    { o: 101.5, h: 109, l: 90, c: 102.75 },
  ].map((b, k) => ({ ...b, t: k === 0 ? T0 + 14 * HOUR : T0 + DAY + (k - 1) * HOUR, v: 0 }));
  const candles: Candle[] = [...flat, ...tail];
  const labels = only(18, { 13: U, 14: U, 15: U, 16: D });
  const result = regimeForward(candles, labels, [1, 2]);

  it('divides each 1-bar move by the ATR at its origin', () => {
    // up-low: (101-100)/2 = 0.5, (99.5-101)/3 = -0.5 on day one, (101.5-99.5)/4 = 0.5 on day two.
    // down-high: (102.75-101.5)/5 = 0.25. Raw differences would give 1, -1.5, 2 and 1.25.
    const up = rowOf(result.rows, 1, U);
    expect(up.n).toBe(3);
    near(up.baseRate, 3 / 4);
    near(up.persistence, 2 / 3);
    near(up.move.mean, 1 / 6);
    expect(up.move.days).toBe(2);
    // Day sums 0 (2 moves) and 0.5 (1 move): residuals -1/3 and 1/3; se = sqrt(2 * 2/9) / 3 = 2/9.
    near(up.move.se, 2 / 9);
    near(up.move.t, 0.75);
    near(up.size, 0.5);
    // Horizon mean absolute move (0.5 + 0.5 + 0.5 + 0.25) / 4 = 0.4375.
    near(up.sizeRatio, 0.5 / 0.4375);
    const down = rowOf(result.rows, 1, D);
    expect(down.n).toBe(1);
    near(down.move.mean, 0.25);
    near(down.size, 0.25);
    near(down.sizeRatio, 0.25 / 0.4375);
  });

  it('divides each 2-bar move by the ATR at its origin, not at its destination', () => {
    // up-low: (99.5-100)/2 = -1/4, (101.5-101)/3 = 1/6 on day one, (102.75-99.5)/4 = 13/16 on day two.
    const up = rowOf(result.rows, 2, U);
    const mean = (-1 / 4 + 1 / 6 + 13 / 16) / 3;
    expect(up.n).toBe(3);
    near(up.baseRate, 1);
    near(up.persistence, 1 / 3);
    near(up.move.mean, mean);
    expect(up.move.days).toBe(2);
    const se = Math.sqrt(2 * ((-1 / 12 - 2 * mean) ** 2 + (13 / 16 - mean) ** 2)) / 3;
    near(up.move.se, se);
    near(up.move.t, mean / se);
    near(up.size, (1 / 4 + 1 / 6 + 13 / 16) / 3);
    near(up.sizeRatio, 1);
  });
});

describe('regimeForward: eligibility', () => {
  /** 40 bars of width 1 rising by 0.25 an hour; ATR is 1 from index 13. */
  const base = () => bars(Array.from({ length: 40 }, (_, i) => 100 + i * 0.25));

  it('counts every labelled origin with ATR and a bar h later, and skips unknown and past-end origins', () => {
    const candles = base();
    const all = Array<Regime>(40).fill(U);
    // Origins 13..38 at h = 1, 13..35 at h = 4.
    expect(countOf(candles, all, 1)).toBe(26);
    expect(countOf(candles, all, 4)).toBe(23);
    const holes = [...all];
    holes[20] = 'unknown';
    holes[30] = 'unknown';
    expect(countOf(candles, holes, 1)).toBe(24);
    // A large horizon is accepted and simply has no origins left.
    expect(countOf(candles, all, 1000)).toBe(0);
    expect(countOf(candles, all, 26)).toBe(1);
  });

  it('counts an origin whose future label is unknown, as a nonmatch', () => {
    const labels = only(40, { 20: U });
    const r = rowOf(regimeForward(base(), labels, [1]).rows, 1, U);
    expect(r.n).toBe(1);
    expect(r.persistence).toBe(0);
    near(r.move.mean, 0.25);
  });

  it('skips origins whose ATR is NaN, zero, below 1e-9 or above 1e9', () => {
    const candles = base();
    expect(countOf(candles, only(40, { 12: U }))).toBe(0);
    expect(countOf(candles, only(40, { 13: U }))).toBe(1);
    const flat = Array.from({ length: 40 }, (_, i) => ({ t: T0 + i * HOUR, o: 100, h: 100, l: 100, c: 100, v: 0 }));
    expect(countOf(flat, only(40, { 20: U }))).toBe(0);
    const narrow = (w: number) => Array.from({ length: 40 }, (_, i) => ({ t: T0 + i * HOUR, o: 1, h: 1 + w / 2, l: 1 - w / 2, c: 1, v: 0 }));
    expect(countOf(narrow(1e-11), only(40, { 20: U }))).toBe(0);
    expect(countOf(narrow(4e-9), only(40, { 20: U }))).toBe(1);
    const wide = base();
    wide[20] = { ...wide[20], h: 1e11 };
    // ATR at 20 is about 7e9; origin 19 still has ATR 1.
    expect(countOf(wide, only(40, { 20: U }))).toBe(0);
    expect(countOf(wide, only(40, { 19: U }))).toBe(1);
    const large = base();
    large[20] = { ...large[20], h: 7e9 };
    // ATR at 20 is just under 5e8: inside the bounds.
    expect(countOf(large, only(40, { 20: U }))).toBe(1);
  });

  it('skips origins whose own close or future close is outside [1e-6, 1e9], and a NaN origin time', () => {
    for (const bad of [2e9, 1e-7, Number.NaN, Infinity]) {
      const cur = base();
      cur[20] = { ...cur[20], c: bad };
      expect(countOf(cur, only(40, { 20: U })), `current ${bad}`).toBe(0);
      const fut = base();
      fut[21] = { ...fut[21], c: bad };
      expect(countOf(fut, only(40, { 20: U })), `future ${bad}`).toBe(0);
      expect(countOf(fut, only(40, { 20: U }), 2), `skipped future ${bad}`).toBe(1);
    }
    const nanTime = base();
    nanTime[20] = { ...nanTime[20], t: Number.NaN };
    expect(countOf(nanTime, only(40, { 20: U }))).toBe(0);
    // A NaN time on the future bar does not matter: only the origin time is used.
    expect(countOf(nanTime, only(40, { 19: U }))).toBe(1);
    // A close exactly on the bounds is accepted.
    const edge = bars([...Array<number>(30).fill(1)]).map((b, i) => (i === 21 ? { ...b, c: 1e-6 } : b));
    expect(countOf(edge, only(30, { 20: U }))).toBe(1);
  });
});

describe('regimeForward: null rules and the se threshold', () => {
  it('gives nulls without observations, se and t null on one day, on equal moves and on all-zero moves', () => {
    const rising = bars(Array.from({ length: 60 }, (_, i) => 100 + i * 0.25));
    // Origins at hours 14, 15 and 16 of day one.
    const oneDay = rowOf(regimeForward(rising, only(60, { 14: U, 15: U, 16: U }), [1]).rows, 1, U);
    expect(oneDay.move.days).toBe(1);
    near(oneDay.move.mean, 0.25);
    expect(oneDay.move.se).toBeNull();
    expect(oneDay.move.t).toBeNull();
    // Equal moves over two days: se is 0.
    const equal = rowOf(regimeForward(rising, only(60, { 14: U, 30: U, 50: U }), [1]).rows, 1, U);
    expect(equal.move.days).toBe(3);
    near(equal.move.mean, 0.25);
    expect(equal.move.se).toBeNull();
    expect(equal.move.t).toBeNull();
    near(equal.sizeRatio, 1);
    // All-zero moves: size 0, ratio null.
    const flat = bars(Array<number>(60).fill(100));
    const zero = rowOf(regimeForward(flat, only(60, { 14: U, 30: U, 50: U }), [1]).rows, 1, U);
    expect(zero).toEqual({ label: U, h: 1, n: 3, baseRate: 1, persistence: 0, move: { mean: 0, se: null, t: null, days: 3 }, size: 0, sizeRatio: null });
    // No observations at all.
    const none = regimeForward(flat, Array<Regime>(60).fill('unknown'), [1]);
    for (const r of none.rows) expect(r).toEqual({ label: r.label, h: 1, n: 0, baseRate: null, persistence: null, move: { mean: null, se: null, t: null, days: 0 }, size: null, sizeRatio: null });
  });

  /**
   * ATR exactly 1. Moves of 0.25 from origins 13 and 14 on day one, and of 0.25 and 0.25 + eps from origins 16 and
   * 17 on day two; origin 15 is unknown. Every close is an exact double.
   */
  function threshold(eps: number) {
    const closes = [...Array<number>(14).fill(100), 100.25, 100.5, 100.5, 100.75, 101 + eps];
    const times = closes.map((_, i) => (i <= 15 ? T0 + i * HOUR : T0 + DAY + (i - 16) * HOUR));
    return rowOf(regimeForward(bars(closes, times), only(closes.length, { 13: U, 14: U, 16: U, 17: U }), [1]).rows, 1, U);
  }

  it('suppresses a positive se at or below 1e-12 * size and keeps a larger one', () => {
    // Mean 0.25 + eps/4, day residuals -eps/2 and +eps/2: se = sqrt(2 * 2 * (eps/2)^2) / 4 = eps / 4.
    const tiny = threshold(2 ** -42);
    expect(tiny.n).toBe(4);
    expect(tiny.move.days).toBe(2);
    near(tiny.move.mean, 0.25 + 2 ** -44);
    // se = 2**-44 is positive but below 1e-12 * size (about 2.5e-13).
    expect(tiny.move.se).toBeNull();
    expect(tiny.move.t).toBeNull();
    const big = threshold(2 ** -30);
    expect(big.n).toBe(4);
    expect(big.move.days).toBe(2);
    near(big.move.se, 2 ** -32);
    // t = (0.25 + 2**-32) / 2**-32 = 2**30 + 1.
    near(big.move.t, 2 ** 30 + 1);
  });

  it('gives persistence 1 for a label that never changes', () => {
    const candles = bars(Array.from({ length: 60 }, (_, i) => 100 + (i % 2) * 0.5));
    const r = regimeForward(candles, Array<Regime>(60).fill('range-normal'), [1, 7]);
    for (const h of [1, 7]) {
      expect(rowOf(r.rows, h, 'range-normal').persistence).toBe(1);
      expect(rowOf(r.rows, h, 'range-normal').baseRate).toBe(1);
    }
  });
});

describe('regimeForward: generated series and validation', () => {
  it('gives finite results and base rates summing to 1 on a seeded random walk with the real classifier', () => {
    const rng = new Rng(20260105);
    const candles: Candle[] = [];
    let c = 1.1;
    for (let i = 0; i < 3000; i++) {
      const o = c;
      c = o + rng.normal() * 0.001;
      const h = Math.max(o, c) + Math.abs(rng.normal()) * 0.0004;
      const l = Math.min(o, c) - Math.abs(rng.normal()) * 0.0004;
      candles.push({ t: T0 + i * HOUR, o, h, l, c, v: 0 });
    }
    const labels = regimes(candles);
    const r = regimeForward(candles, labels);
    for (const h of [1, 4, 24]) {
      const rows = r.rows.filter((x) => x.h === h);
      expect(rows).toHaveLength(9);
      const populated = rows.filter((x) => x.n > 0);
      expect(populated.length).toBeGreaterThanOrEqual(3);
      expect(populated.reduce((s, x) => s + x.n, 0)).toBeGreaterThan(2000);
      expect(Math.abs(rows.reduce((s, x) => s + (x.baseRate ?? 0), 0) - 1)).toBeLessThanOrEqual(1e-12);
      for (const x of populated) {
        for (const v of [x.baseRate, x.persistence, x.move.mean, x.size, x.sizeRatio]) expect(Number.isFinite(v)).toBe(true);
        if (x.move.days >= 2) {
          expect(Number.isFinite(x.move.se)).toBe(true);
          expect(Number.isFinite(x.move.t)).toBe(true);
        }
      }
    }
  });

  it('throws RangeError for a length mismatch and bad horizons', () => {
    const candles = bars(Array<number>(20).fill(100));
    const labels = Array<Regime>(20).fill('unknown');
    expect(() => regimeForward(candles, labels.slice(1))).toThrow(RangeError);
    for (const hs of [[], [1, 1], [0], [-1], [1.5], [Number.NaN], [Infinity], ['2' as unknown as number], [4, 1, 4]]) {
      expect(() => regimeForward(candles, labels, hs), JSON.stringify(hs)).toThrow(RangeError);
    }
    expect(() => regimeForward(candles, labels, [25, 100])).not.toThrow();
  });
});

describe('labelAtEntry', () => {
  const trade = (entryIdx: number): BtTrade => ({ side: 'buy', entryIdx, exitIdx: entryIdx + 1, entry: 1, exit: 1, units: 1, pips: 0, net: 0, risk: 0, reason: 'signal' });

  it('uses the signal bar before the entry bar, never the entry bar', () => {
    const labels: Regime[] = ['up-low', 'down-high', 'range-normal', 'up-high'];
    expect(labelAtEntry([trade(2), trade(1), trade(3), trade(4)], labels)).toEqual(['down-high', 'up-low', 'range-normal', 'up-high']);
    // The entry bar's own label differs in every case above.
    expect([labels[2], labels[1], labels[3]]).toEqual(['range-normal', 'down-high', 'up-high']);
  });

  it('gives unknown when the bar before the entry is not an index of the labels', () => {
    const labels: Regime[] = ['up-low', 'down-high'];
    expect(labelAtEntry([trade(0), trade(3), trade(-1), trade(1.5), trade(Number.NaN), trade(Infinity), trade(2)], labels)).toEqual([
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'unknown',
      'down-high',
    ]);
    expect(labelAtEntry([], labels)).toEqual([]);
  });
});

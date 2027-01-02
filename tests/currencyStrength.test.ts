import { describe, expect, it } from 'vitest';
import { currencyStrength } from '../src/core/analytics';
import type { Candle } from '../src/core/candles';
import { CURRENCIES, getInstrument } from '../src/core/instruments';
import { fromCloses } from './helpers';

// Invented hourly closes on fixed UTC timestamps. No real data, no network, no host clock.
const START = Date.UTC(2026, 0, 5);
const STEP = 3_600_000;
const candles = (closes: number[]): Candle[] => fromCloses(closes, START, STEP);

function strength(data: Record<string, number[]>, lookback: number) {
  const series = Object.fromEntries(Object.entries(data).map(([sym, closes]) => [sym, candles(closes)]));
  return currencyStrength(
    Object.keys(data).map((sym) => getInstrument(sym)),
    (sym) => series[sym] ?? [],
    lookback,
  );
}

function expectAllNaN(s: Record<string, number>, except: readonly string[] = []) {
  for (const c of CURRENCIES) {
    expect(c in s, `${c} present`).toBe(true);
    if (!except.includes(c)) expect(s[c], c).toBeNaN();
  }
}

describe.each([4, 24, 120])('currency strength with lookback %i', (n) => {
  it('returns NaN for every currency on an empty history', () => {
    expectAllNaN(strength({ EURUSD: [] }, n));
    expectAllNaN(currencyStrength([], () => [], n));
  });

  it('skips a one-candle history', () => {
    expectAllNaN(strength({ EURUSD: [1.1] }, n));
  });

  it('skips an N-candle history (incomplete lookback)', () => {
    const closes = Array.from({ length: n }, (_, i) => 1 + i * 0.001);
    expectAllNaN(strength({ EURUSD: closes }, n));
  });

  it('skips an incomplete pair in both sum and count while a complete pair still counts', () => {
    const shortCloses = [1, ...Array.from({ length: n - 1 }, () => 1.5)]; // N candles, would be +50%
    const full = [...Array.from({ length: n }, () => 1), 1.01]; // N + 1 candles, +1%
    const s = strength({ EURUSD: shortCloses, EURGBP: full }, n);
    expect(s.EUR).toBeCloseTo(1, 9);
    expect(s.GBP).toBeCloseTo(-1, 9);
    expect(s.USD).toBeNaN();
  });

  it('uses the normal percentage return for N + 1 candles', () => {
    const closes = [...Array.from({ length: n }, () => 1.25), 1.3];
    const s = strength({ EURUSD: closes }, n);
    expect(s.EUR).toBeCloseTo(4, 9);
    expect(s.USD).toBeCloseTo(-4, 9);
    expectAllNaN(s, ['EUR', 'USD']);
  });

  it('measures a longer series from the close exactly N intervals before the latest', () => {
    // Two deliberately different older closes (2), then the window start (1), then the latest (1.05).
    const closes = [2, 2, 1, ...Array.from({ length: n - 1 }, () => 3), 1.05];
    expect(closes.length).toBe(n + 3);
    const s = strength({ EURUSD: closes }, n);
    expect(s.EUR).toBeCloseTo(5, 9);
    expect(s.USD).toBeCloseTo(-5, 9);
  });
});

describe('currency strength', () => {
  it('reproduces the 24-hour regression: a 2-candle pair no longer mixes into a 24-candle lookback', () => {
    const eurgbp = Array.from({ length: 25 }, (_, i) => 1 + (0.02 * i) / 24);
    expect(eurgbp[0]).toBe(1);
    expect(eurgbp[24]).toBeCloseTo(1.02, 12);
    const s = strength({ EURUSD: [1, 1.1], EURGBP: eurgbp }, 24);
    expect(s.EUR).toBeCloseTo(2, 9);
    expect(s.GBP).toBeCloseTo(-2, 9);
    expect(s.USD).toBeNaN();
    expectAllNaN(s, ['EUR', 'GBP']);
  });

  it('averages complete pairs arithmetically with base added and quote subtracted', () => {
    const s = strength(
      {
        EURUSD: [1, 1, 1.01], // +1%
        EURGBP: [1, 1, 1.03], // +3%
        USDJPY: [100, 100, 102], // +2%
      },
      2,
    );
    expect(s.EUR).toBeCloseTo(2, 9); // (1 + 3) / 2, base in both
    expect(s.GBP).toBeCloseTo(-3, 9); // quote of EURGBP
    expect(s.USD).toBeCloseTo(0.5, 9); // (-1 + 2) / 2, quote of EURUSD, base of USDJPY
    expect(s.JPY).toBeCloseTo(-2, 9);
    expectAllNaN(s, ['EUR', 'GBP', 'USD', 'JPY']);
  });

  it('gives numeric zero for a flat eligible pair', () => {
    const s = strength({ AUDNZD: Array.from({ length: 25 }, () => 1.08) }, 24);
    expect(s.AUD).toBe(0);
    expect(s.NZD).toBe(0);
    expect(Number.isFinite(s.AUD) && Number.isFinite(s.NZD)).toBe(true);
    expectAllNaN(s, ['AUD', 'NZD']);
  });
});

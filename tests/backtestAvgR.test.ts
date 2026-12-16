import { describe, expect, it } from 'vitest';
import { runBacktest, type BacktestConfig, type BacktestResult, type Strategy } from '../src/core/backtest';
import { computeStats } from '../src/core/stats';
import { bar } from './helpers';

// Invented prices and fixed timestamps only. Nothing here reads real data, the network or the clock.

/** A strategy that fires fixed signals at given bar indices. */
function scripted(sig: Record<number, 1 | -1>): Strategy {
  return {
    id: 'scripted',
    name: 'Scripted',
    blurb: '',
    params: [],
    signals: (c) => {
      const out = new Int8Array(c.length);
      for (const [i, s] of Object.entries(sig)) out[Number(i)] = s;
      return out;
    },
  };
}

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 5); // Monday 5 Jan 2026, 00:00 UTC (fixed, not the host clock)
const at = (i: number) => T0 + i * H;
/** Flat bars: every bar opens and closes at `price` with a fixed range, so ATR(14) = range. */
function flat(n: number, price = 1.1, range = 0.001) {
  return Array.from({ length: n }, (_, i) => bar(at(i), price, price + range / 2, price - range / 2, price));
}

function cfg(over: Partial<BacktestConfig>): BacktestConfig {
  return {
    candles: [],
    strategy: scripted({}),
    params: {},
    pip: 0.0001,
    spreadPips: 0,
    commissionPerLot: 0,
    startBalance: 10_000,
    riskPct: 1,
    fixedLots: 1,
    slAtr: 2,
    tpAtr: 0,
    exitOnOpposite: false,
    allowLong: true,
    allowShort: true,
    trendFilter: 0,
    leverage: 100,
    quoteToUsd: () => 1,
    stopSlipAtr: 0,
    ...over,
  };
}

/** Trade count, net and ending equity agree with the trade list. */
function expectConsistent(r: BacktestResult, start = 10_000) {
  const sum = r.trades.reduce((a, t) => a + t.net, 0);
  expect(r.stats.trades).toBe(r.trades.length);
  expect(r.stats.net).toBeCloseTo(sum, 8);
  expect(r.equity[r.equity.length - 1]).toBeCloseTo(start + sum, 8);
  expect(r.returnPct).toBeCloseTo((sum / start) * 100, 8);
  // The statistics input still carries every trade: same as computeStats on net/closeTime alone.
  const plain = computeStats(
    r.trades.map((t) => ({ net: t.net, closeTime: at(t.exitIdx) })),
    start,
  );
  expect(r.stats.curve).toEqual(plain.curve);
  expect(r.stats.wins).toBe(plain.wins);
  expect(r.stats.losses).toBe(plain.losses);
  expect(r.stats.sqn).toBe(plain.sqn);
}

describe('backtest average R', () => {
  it('a single non-gapping stop-out with commission is -1R', () => {
    const c = flat(40);
    // Bar 23 opens above the stop and trades through it: a non-gapping stop hit.
    c[23] = bar(at(23), 1.1, 1.1005, 1.097, 1.1);
    const r = runBacktest(
      cfg({ candles: c, strategy: scripted({ 20: 1 }), spreadPips: 1, commissionPerLot: 7, quoteToUsd: () => 1, stopSlipAtr: 0 }),
    );
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t.reason).toBe('sl');
    expect(c[23].o).toBeGreaterThan(t.exit); // not a gap fill at the open
    expect(t.risk).toBeGreaterThan(0);
    expect(t.net).toBeCloseTo(-t.risk, 8);
    expect(r.stats.avgR).toBeCloseTo(-1, 10);
    expectConsistent(r);
  });

  it('averages individual R multiples, including a break-even trade, without weighting by risk', () => {
    const c = flat(40);
    // Stop-out of trade 1; its wide range also raises ATR, so trade 2 gets a wider stop.
    c[23] = bar(at(23), 1.1, 1.1005, 1.09, 1.1);
    const r = runBacktest(cfg({ candles: c, strategy: scripted({ 20: 1, 30: 1 }) }));
    expect(r.trades).toHaveLength(2);
    const [a, b] = r.trades;
    expect(a.reason).toBe('sl');
    expect(b.reason).toBe('end');
    expect(a.risk).toBeGreaterThan(0);
    expect(b.risk).toBeGreaterThan(0);
    // Sizing after the loss plus the wider stop give a demonstrably different risk.
    expect(Math.abs(a.risk - b.risk)).toBeGreaterThan(1);
    expect(b.units).not.toBe(a.units);
    expect(b.net).toBe(0);
    expect(a.net / a.risk).toBeCloseTo(-1, 10);

    const mean = (a.net / a.risk + b.net / b.risk) / 2;
    const aggregate = (a.net + b.net) / (a.risk + b.risk);
    expect(mean).toBeCloseTo(-0.5, 10);
    expect(Math.abs(mean - aggregate)).toBeGreaterThan(1e-3);
    expect(r.stats.avgR).toBeCloseTo(mean, 10);
    expect(Math.abs(r.stats.avgR - aggregate)).toBeGreaterThan(1e-3);
    expectConsistent(r);
  });

  it('a closed trade without a stop counts for trades and net but not for avgR', () => {
    const c = flat(40);
    c[39] = bar(at(39), 1.1, 1.1025, 1.0995, 1.102);
    const r = runBacktest(cfg({ candles: c, strategy: scripted({ 20: 1 }), slAtr: 0, fixedLots: 0.1 }));
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t.risk).toBe(0);
    expect(t.reason).toBe('end');
    expect(t.net).toBeCloseTo(10_000 * 0.002, 8);
    expect(r.stats.trades).toBe(1);
    expect(r.stats.net).toBeCloseTo(t.net, 8);
    expect(r.stats.avgR).toBeNaN();
    expectConsistent(r);
  });

  it('an empty run has NaN avgR', () => {
    const r = runBacktest(cfg({ candles: flat(40) }));
    expect(r.trades).toHaveLength(0);
    expect(r.stats.trades).toBe(0);
    expect(r.stats.avgR).toBeNaN();
    expectConsistent(r);
  });

  it('a non-finite R multiple is left out of the mean', () => {
    // Pathological conversion, isolated to this test: finite everywhere except at the final
    // exit price, which only the last bar's close reaches.
    const EXIT = 1.2;
    const quoteToUsd = (p: number) => (p === EXIT ? Infinity : 1);
    const c = flat(40);
    c[23] = bar(at(23), 1.1, 1.1005, 1.09, 1.1);
    c[39] = bar(at(39), 1.1, EXIT, 1.1, EXIT);
    const r = runBacktest(cfg({ candles: c, strategy: scripted({ 20: 1, 30: 1 }), quoteToUsd }));
    expect(r.trades).toHaveLength(2);
    const [a, b] = r.trades;
    // The ordinary trade is untouched.
    expect(a.reason).toBe('sl');
    expect(a.risk).toBeGreaterThan(0);
    expect(Number.isFinite(a.risk)).toBe(true);
    expect(a.net / a.risk).toBeCloseTo(-1, 10);
    // The fixture reaches the intended condition: a valid entry and risk, a non-finite quotient.
    expect(b.reason).toBe('end');
    expect(b.exit).toBe(EXIT);
    expect(b.risk).toBeGreaterThan(0);
    expect(Number.isFinite(b.risk)).toBe(true);
    expect(Number.isFinite(b.net / b.risk)).toBe(false);
    expect(r.stats.trades).toBe(2);
    expect(r.stats.avgR).toBeCloseTo(-1, 10);
  });

  it('a run with only a non-finite R multiple has NaN avgR', () => {
    const EXIT = 1.2;
    const quoteToUsd = (p: number) => (p === EXIT ? Number.NaN : 1);
    const c = flat(40);
    c[39] = bar(at(39), 1.1, EXIT, 1.1, EXIT);
    const r = runBacktest(cfg({ candles: c, strategy: scripted({ 20: 1 }), quoteToUsd }));
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0].risk).toBeGreaterThan(0);
    expect(r.trades[0].net).toBeNaN();
    expect(r.stats.trades).toBe(1);
    expect(r.stats.avgR).toBeNaN();
  });
});

import { describe, expect, it } from 'vitest';
import { rolloverSessionSpreadMult, runBacktest, type BacktestConfig, type Strategy } from '../src/core/backtest';
import type { Candle } from '../src/core/candles';
import { isRollover, sessionMultiplier } from '../src/core/time';
import { bar } from './helpers';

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
/** Fixed start: Wednesday 25 Nov 2026, 12:00 UTC. */
const T0 = Date.UTC(2026, 10, 25, 12);
const at = (i: number) => T0 + i * H;

/** Flat bid candles: open and close at `price`, high/low `half` either side. */
function flat(n: number, price = 1.1, half = 0): Candle[] {
  return Array.from({ length: n }, (_, i) => bar(at(i), price, price + half, price - half, price));
}

/** 4× spread on exactly the bar opening at `t`, 1× elsewhere. */
const wideAt = (t: number) => (x: number) => (x === t ? 4 : 1);

function cfg(over: Partial<BacktestConfig>): BacktestConfig {
  return {
    candles: [],
    strategy: scripted({}),
    params: {},
    pip: 0.0001,
    spreadPips: 1,
    commissionPerLot: 0,
    startBalance: 10_000,
    riskPct: 1,
    fixedLots: 1,
    slAtr: 0,
    tpAtr: 0,
    exitOnOpposite: true,
    allowLong: true,
    allowShort: true,
    trendFilter: 0,
    leverage: 100,
    quoteToUsd: () => 1,
    ...over,
  };
}

describe('backtest variable spread (spreadMult)', () => {
  it('a 1× callback gives exactly the same result as no callback', () => {
    const closes = [1.1, 1.1012, 1.1025, 1.1008, 1.0991, 1.0975, 1.0988, 1.1003, 1.1021, 1.1017, 1.0996, 1.1002];
    const c = closes.map((x, i) => {
      const o = i === 0 ? x : closes[i - 1];
      return bar(at(i), o, Math.max(o, x) + 0.0003, Math.min(o, x) - 0.0003, x);
    });
    const base = cfg({ candles: c, strategy: scripted({ 1: 1, 4: -1, 8: 1 }), commissionPerLot: 7, stopSlipAtr: 0.1 });
    const a = runBacktest(base);
    const b = runBacktest({ ...base, spreadMult: () => 1 });
    expect(a.trades.length).toBeGreaterThanOrEqual(3);
    expect(b).toStrictEqual(a);
  });

  it('a long entry on a 4× bar fills at bid + 4 pips', () => {
    const c = flat(4);
    const base = cfg({ candles: c, strategy: scripted({ 0: 1 }) });
    const normal = runBacktest(base);
    const wide = runBacktest({ ...base, spreadMult: wideAt(c[1].t) });
    expect(normal.trades).toHaveLength(1);
    expect(wide.trades).toHaveLength(1);
    expect(normal.trades[0].entryIdx).toBe(1);
    expect(wide.trades[0].entryIdx).toBe(1);
    expect(normal.trades[0].entry).toBeCloseTo(1.1001, 10);
    expect(wide.trades[0].entry).toBeCloseTo(1.1004, 10);
    expect(normal.trades[0].exit).toBeCloseTo(1.1, 10);
    expect(wide.trades[0].exit).toBeCloseTo(1.1, 10);
    expect(normal.trades[0].net).toBeCloseTo(-10, 6);
    expect(wide.trades[0].net).toBeCloseTo(-40, 6);
  });

  describe('short protective orders use the bar ask', () => {
    // ATR(14) warms up at 0.0002 on these bars; the short enters at bar 16 open (1.1000).
    const warm = () => flat(24, 1.1, 0.0001);

    it('a short stop is missed at the normal ask high but gaps through on the widened ask open', () => {
      const c = warm();
      c[18] = bar(at(18), 1.1007, 1.1008, 1.1006, 1.1007);
      const base = cfg({ candles: c, strategy: scripted({ 15: -1 }), slAtr: 5 });
      const normal = runBacktest(base);
      const wide = runBacktest({ ...base, spreadMult: wideAt(c[18].t) });

      expect(normal.trades).toHaveLength(1);
      expect(normal.trades[0].entry).toBeCloseTo(1.1, 10);
      expect(normal.trades[0].reason).toBe('end');
      expect(normal.trades[0].exitIdx).toBe(23);

      expect(wide.trades).toHaveLength(1);
      expect(wide.trades[0].entry).toBeCloseTo(1.1, 10);
      expect(wide.trades[0].reason).toBe('sl');
      expect(wide.trades[0].exitIdx).toBe(18);
      expect(wide.trades[0].exit).toBeCloseTo(1.1011, 10);
    });

    it('a short target is hit at the normal ask low but missed on the widened ask low', () => {
      const c = warm();
      c[18] = bar(at(18), 1.1, 1.1, 1.0988, 1.1);
      const base = cfg({ candles: c, strategy: scripted({ 15: -1 }), tpAtr: 5 });
      const normal = runBacktest(base);
      const wide = runBacktest({ ...base, spreadMult: wideAt(c[18].t) });

      expect(normal.trades).toHaveLength(1);
      expect(normal.trades[0].reason).toBe('tp');
      expect(normal.trades[0].exitIdx).toBe(18);
      expect(normal.trades[0].exit).toBeCloseTo(1.099, 10);

      expect(wide.trades).toHaveLength(1);
      expect(wide.trades[0].reason).toBe('end');
      expect(wide.trades[0].exitIdx).toBe(23);
    });
  });

  it('marks an open short at the widened ask on the bar close', () => {
    const c = flat(4);
    const base = cfg({ candles: c, strategy: scripted({ 0: -1 }) });
    const normal = runBacktest(base);
    const wide = runBacktest({ ...base, spreadMult: wideAt(c[2].t) });
    expect(wide.trades[0].entry).toBeCloseTo(1.1, 10);
    expect(normal.equity[2]).toBeCloseTo(9_990, 6);
    expect(wide.equity[2]).toBeCloseTo(9_960, 6);
    expect(wide.equity[1]).toBeCloseTo(9_990, 6);
    expect(wide.equity[3]).toBeCloseTo(9_990, 6);
  });

  it('a short signal exit at the next open pays that bar’s widened ask', () => {
    const c = flat(5);
    const base = cfg({ candles: c, strategy: scripted({ 0: -1, 2: 1 }), allowLong: false });
    const normal = runBacktest(base);
    const wide = runBacktest({ ...base, spreadMult: wideAt(c[3].t) });
    for (const r of [normal, wide]) {
      expect(r.trades).toHaveLength(1);
      expect(r.trades[0].reason).toBe('signal');
      expect(r.trades[0].exitIdx).toBe(3);
    }
    expect(normal.trades[0].exit).toBeCloseTo(1.1001, 10);
    expect(wide.trades[0].exit).toBeCloseTo(1.1004, 10);
    expect(wide.trades[0].net).toBeCloseTo(-40, 6);
  });

  it('the forced final short close uses the last bar’s widened ask', () => {
    const c = flat(3);
    const base = cfg({ candles: c, strategy: scripted({ 0: -1 }) });
    const normal = runBacktest(base);
    const wide = runBacktest({ ...base, spreadMult: wideAt(c[2].t) });
    for (const r of [normal, wide]) {
      expect(r.trades).toHaveLength(1);
      expect(r.trades[0].reason).toBe('end');
      expect(r.trades[0].exitIdx).toBe(2);
    }
    expect(normal.trades[0].exit).toBeCloseTo(1.1001, 10);
    expect(wide.trades[0].exit).toBeCloseTo(1.1004, 10);
    expect(wide.trades[0].net).toBeCloseTo(-40, 6);
    expect(wide.equity[2]).toBeCloseTo(9_960, 6);
    expect(wide.returnPct).toBeCloseTo(-0.4, 8);
  });
});

describe('rolloverSessionSpreadMult', () => {
  it('is exactly 4 at the winter and summer rollover', () => {
    const winter = Date.UTC(2026, 10, 25, 22); // 17:00 EST
    const summer = Date.UTC(2026, 6, 15, 21); // 17:00 EDT
    expect(isRollover(winter)).toBe(true);
    expect(isRollover(summer)).toBe(true);
    expect(rolloverSessionSpreadMult(winter)).toBe(4);
    expect(rolloverSessionSpreadMult(summer)).toBe(4);
  });

  it('follows the reciprocal session profile outside the rollover', () => {
    const quiet = Date.UTC(2026, 10, 25, 22, 20); // 17:20 EST, just after the rollover window
    const active = Date.UTC(2026, 10, 25, 14);
    expect(isRollover(quiet)).toBe(false);
    expect(isRollover(active)).toBe(false);
    expect(rolloverSessionSpreadMult(quiet)).toBe(1 / sessionMultiplier(quiet));
    expect(rolloverSessionSpreadMult(active)).toBe(1 / sessionMultiplier(active));
    expect(rolloverSessionSpreadMult(quiet)).toBeGreaterThan(rolloverSessionSpreadMult(active));
    expect(rolloverSessionSpreadMult(active)).toBeLessThan(1);
    expect(rolloverSessionSpreadMult(quiet)).toBeGreaterThan(1);
  });
});

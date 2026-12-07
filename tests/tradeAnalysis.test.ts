import { describe, expect, it } from 'vitest';
import { tradeProfile, type TradeGroupSummary } from '../src/core/analytics';
import type { BtTrade } from '../src/core/backtest';
import type { Candle } from '../src/core/candles';

const T0 = Date.UTC(2024, 0, 2, 0, 0, 0);
const H = 3_600_000;

/** Bid candles at fixed hourly timestamps. */
function bars(ohlc: [number, number, number, number][]): Candle[] {
  return ohlc.map(([o, h, l, c], i) => ({ t: T0 + i * H, o, h, l, c, v: 100 }));
}

function trade(p: Partial<BtTrade> & Pick<BtTrade, 'side' | 'entryIdx' | 'exitIdx' | 'entry' | 'exit' | 'reason'>): BtTrade {
  const dir = p.side === 'buy' ? 1 : -1;
  const units = p.units ?? 10;
  return {
    units,
    pips: (p.exit - p.entry) * dir,
    net: (p.exit - p.entry) * dir * units,
    risk: 100,
    ...p,
  };
}

function expectShares(g: TradeGroupSummary, s: { sl: number; tp: number; signal: number; end: number }) {
  for (const k of ['sl', 'tp', 'signal', 'end'] as const) expect(g.exitReasonShares[k]).toBeCloseTo(s[k], 12);
  expect(Object.keys(g.exitReasonShares).sort()).toEqual(['end', 'signal', 'sl', 'tp']);
}

describe('tradeProfile — three-trade fixture', () => {
  // Spread 1, 10 units, risk 100, identity conversion, zero commission → 1 price unit = 0.1R.
  const candles = bars([
    // Trade 1: long, entry 101 (ask at open 100), planned stop 91, slipped fill at 90 on bar 2.
    [100, 105, 98, 102],
    [102, 104, 95, 96],
    [92, 110, 85, 88], // exit bar: high/low beyond the expected extrema
    // Trade 2: long, entry 101, dips to 96, target fill at 121 on bar 6.
    [100, 103, 96, 102],
    [102, 110, 100, 108],
    [108, 118, 106, 116],
    [116, 130, 90, 125], // exit bar: high/low beyond the expected extrema
    // Trade 3: short, entry 100 (bid open), holding bar bid 102/92, next-bar signal at ask 102.
    [100, 102, 92, 95],
    [101, 110, 80, 90], // exit bar: high/low beyond the expected extrema
  ]);
  const trades: BtTrade[] = [
    trade({ side: 'buy', entryIdx: 0, exitIdx: 2, entry: 101, exit: 90, reason: 'sl' }),
    trade({ side: 'buy', entryIdx: 3, exitIdx: 6, entry: 101, exit: 121, reason: 'tp' }),
    trade({ side: 'sell', entryIdx: 7, exitIdx: 8, entry: 100, exit: 102, reason: 'signal' }),
  ];

  it('computes bars held and MAE/MFE per trade in input order', () => {
    const snapshot = JSON.parse(JSON.stringify({ trades, candles }));
    const r = tradeProfile(trades, candles, 1);
    expect(r.trades.map((x) => x.barsHeld)).toEqual([2, 3, 1]);
    const expected: [number, number][] = [
      [-1.1, 0.4], // slipped stop: actual fill 90 (not planned 91), exit-bar low 85 ignored
      [-0.5, 2], // target: exit-bar high 130 and low 90 ignored
      [-0.3, 0.7], // signal: ask range of holding bar, exit-bar range ignored
    ];
    r.trades.forEach((row, i) => {
      expect(row.maeR).toBeCloseTo(expected[i][0], 12);
      expect(row.mfeR).toBeCloseTo(expected[i][1], 12);
      expect(row.maeR!).toBeLessThanOrEqual(0);
      expect(row.mfeR!).toBeGreaterThanOrEqual(0);
    });
    // Inputs untouched.
    expect(JSON.parse(JSON.stringify({ trades, candles }))).toEqual(snapshot);
  });

  it('summarizes winners and losers', () => {
    const r = tradeProfile(trades, candles, 1, () => 1);
    expect(r.winners.count).toBe(1);
    expect(r.winners.avgBarsHeld).toBeCloseTo(3, 12);
    expect(r.winners.avgMaeR).toBeCloseTo(-0.5, 12);
    expect(r.winners.avgMfeR).toBeCloseTo(2, 12);
    expectShares(r.winners, { sl: 0, tp: 1, signal: 0, end: 0 });

    expect(r.losers.count).toBe(2);
    expect(r.losers.avgBarsHeld).toBeCloseTo(1.5, 12);
    expect(r.losers.avgMaeR).toBeCloseTo(-0.7, 12);
    expect(r.losers.avgMfeR).toBeCloseTo(0.55, 12);
    expectShares(r.losers, { sl: 0.5, tp: 0, signal: 0.5, end: 0 });
  });
});

describe('tradeProfile — focused cases', () => {
  it('includes the exit-bar range for a same-bar end exit and converts at the entry price', () => {
    // Single bar: bid 100/104/97/98. Short at bid open 100, closed at ask close 99.
    const candles = bars([[100, 104, 97, 98]]);
    const t = trade({ side: 'sell', entryIdx: 0, exitIdx: 0, entry: 100, exit: 99, reason: 'end', risk: 50 });
    // Conversion p/50 → 2 at entry (1.98 at exit would give different numbers). Scale = 10*2/50 = 0.4.
    const r = tradeProfile([t], candles, 1, (p) => p / 50);
    expect(r.trades[0].barsHeld).toBe(0);
    expect(r.trades[0].maeR).toBeCloseTo(-2, 12); // ask high 105 → -5 × 0.4
    expect(r.trades[0].mfeR).toBeCloseTo(0.8, 12); // ask low 98 → +2 × 0.4
    expect(r.winners.count).toBe(1);
    expectShares(r.winners, { sl: 0, tp: 0, signal: 0, end: 1 });
  });

  it('ignores the rest of the exit bar for a same-bar stop', () => {
    const candles = bars([[100, 120, 80, 100]]);
    // Long entry 101 stopped at 95 within the entry bar: only open (100) and fill (95) count.
    const t = trade({ side: 'buy', entryIdx: 0, exitIdx: 0, entry: 101, exit: 95, reason: 'sl' });
    const r = tradeProfile([t], candles, 1);
    expect(r.trades[0].barsHeld).toBe(0);
    expect(r.trades[0].maeR).toBeCloseTo(-0.6, 12);
    expect(r.trades[0].mfeR).toBe(0);
  });

  it('averages R over stopped trades only while counting no-stop trades elsewhere', () => {
    const candles = bars([
      [100, 102, 96, 97],
      [97, 98, 94, 95],
      [95, 99, 90, 92],
    ]);
    const stopped = trade({ side: 'buy', entryIdx: 0, exitIdx: 1, entry: 101, exit: 94, reason: 'sl' });
    const noStop = trade({ side: 'buy', entryIdx: 0, exitIdx: 2, entry: 101, exit: 92, reason: 'end', risk: 0 });
    const noStopWin = trade({ side: 'sell', entryIdx: 0, exitIdx: 2, entry: 100, exit: 93, reason: 'end', risk: 0 });
    const r = tradeProfile([stopped, noStop, noStopWin], candles, 1);
    expect(r.trades[1]).toEqual({ barsHeld: 2, maeR: null, mfeR: null });
    expect(r.trades[2]).toEqual({ barsHeld: 2, maeR: null, mfeR: null });
    // Stopped: bar 0 bid 102/96, exit-bar open 97 and fill 94 → MAE -0.7, MFE 0.1.
    expect(r.trades[0].maeR).toBeCloseTo(-0.7, 12);
    expect(r.trades[0].mfeR).toBeCloseTo(0.1, 12);

    expect(r.losers.count).toBe(2);
    expect(r.losers.avgBarsHeld).toBeCloseTo(1.5, 12);
    expect(r.losers.avgMaeR).toBeCloseTo(-0.7, 12);
    expect(r.losers.avgMfeR).toBeCloseTo(0.1, 12);
    expectShares(r.losers, { sl: 0.5, tp: 0, signal: 0, end: 0.5 });

    expect(r.winners).toEqual({
      count: 1,
      avgBarsHeld: 2,
      avgMaeR: null,
      avgMfeR: null,
      exitReasonShares: { sl: 0, tp: 0, signal: 0, end: 1 },
    });
  });

  it('keeps a break-even trade only in the per-trade rows', () => {
    const candles = bars([
      [100, 103, 99, 101],
      [101, 104, 100, 102],
    ]);
    const t = trade({ side: 'buy', entryIdx: 0, exitIdx: 1, entry: 101, exit: 101, reason: 'signal', net: 0 });
    const r = tradeProfile([t], candles, 1);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0].barsHeld).toBe(1);
    expect(r.trades[0].maeR).toBeCloseTo(-0.2, 12);
    expect(r.trades[0].mfeR).toBeCloseTo(0.2, 12);
    expect(r.winners.count).toBe(0);
    expect(r.losers.count).toBe(0);
  });

  it('returns empty rows and zero summaries for empty input', () => {
    const empty: TradeGroupSummary = {
      count: 0,
      avgBarsHeld: null,
      avgMaeR: null,
      avgMfeR: null,
      exitReasonShares: { sl: 0, tp: 0, signal: 0, end: 0 },
    };
    expect(tradeProfile([], [], 1)).toEqual({ trades: [], winners: empty, losers: empty });
  });

  it('clamps excursions at zero when all eligible prices stay on one side of entry', () => {
    const candles = bars([
      [101, 106, 102, 105],
      [105, 109, 103, 108],
      [108, 120, 50, 110], // signal exit: range ignored
    ]);
    // Long entry 101 with every eligible bid >= 102: MAE stays 0.
    const up = trade({ side: 'buy', entryIdx: 0, exitIdx: 2, entry: 101, exit: 108, reason: 'signal' });
    // Short entry 101 with every eligible ask >= 103: MFE stays 0.
    const down = trade({ side: 'sell', entryIdx: 0, exitIdx: 2, entry: 101, exit: 109, reason: 'signal' });
    const r = tradeProfile([up, down], candles, 1);
    expect(r.trades[0].maeR).toBe(0);
    expect(r.trades[0].mfeR).toBeCloseTo(0.8, 12); // bid high 109
    expect(r.trades[1].mfeR).toBe(0);
    expect(r.trades[1].maeR).toBeCloseTo(-0.9, 12); // ask high 110
    for (const row of r.trades) {
      expect(row.maeR!).toBeLessThanOrEqual(0);
      expect(row.mfeR!).toBeGreaterThanOrEqual(0);
    }
  });
});

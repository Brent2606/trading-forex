import { describe, expect, it } from 'vitest';
import { defaultParams, rolloverSessionSpreadMult, runBacktest, STRATEGIES, type BacktestConfig, type BtTrade } from '../src/core/backtest';
import type { Candle } from '../src/core/candles';
import { financeTrades } from '../src/core/financing';
import { ALL_SESSIONS, genomeId, normalize, type Genome } from '../src/core/genome';
import { HOUR, isFxOpen } from '../src/core/time';
import { combine, countedTrades, coverageProblem, cutSeries, drawdown, hourlyDeviation, runPair, runPopulation, testConfig, type Costs, type PairMeta, type PairRun, type RuleRun } from '../scripts/holdout/backtest';
import { decide } from '../scripts/holdout/decision';
import { calendar, GROUP_T, holmThresholds, nyLocal, scheduledClosures, TEST_COSTS } from '../scripts/holdout/protocol';
import { inventedSeries } from '../scripts/holdout/invented';
import { buildTables } from '../scripts/holdout/tables';

const cal = calendar();
const costs: Costs = { ...TEST_COSTS };
const EUR: PairMeta = { symbol: 'NEOUSD', pip: 0.0001, spreadPips: 1, conv: { kind: 'one' } };
const S = STRATEGIES[0];
const genome: Genome = normalize({ strategy: S.id, params: defaultParams(S), slAtr: 50, tpAtr: 0, trend: 0, exitOnOpposite: true, sessions: ALL_SESSIONS, vol: 0 });

/** Flat-ish market-hour bars from `from` to `to`. */
function bars(from: number, to: number, base = 1.1): Candle[] {
  const out: Candle[] = [];
  let k = 0;
  for (let t = from; t < to; t += HOUR) {
    if (!isFxOpen(t)) continue;
    const o = base * (1 + 0.0004 * Math.sin(k++ / 5));
    out.push({ t, o, h: o * 1.0005, l: o * 0.9995, c: o, v: 1 });
  }
  return out;
}

/** The shared config with signals placed by hand. */
function signalled(candles: Candle[], at: Record<number, 1 | -1>, start = cal.start, run: Parameters<typeof testConfig>[5] = 'vast'): BacktestConfig {
  const cfg = testConfig(genome, candles, EUR, costs, start, run);
  const sig = new Int8Array(candles.length);
  for (const [i, s] of Object.entries(at)) sig[Number(i)] = s;
  return { ...cfg, strategy: { ...cfg.strategy, signals: () => sig } };
}

describe('window boundaries', () => {
  const c = cutSeries(bars(cal.start - 200 * HOUR, cal.start + 120 * HOUR), cal.end);
  const iStart = c.findIndex((x) => x.t === cal.start);

  it('starts flat and takes no entry from a signal before the start', () => {
    expect(new Date(c[iStart - 1].t).getUTCDay()).toBe(5); // the last bar before is Friday's
    expect(runBacktest(signalled(c, { [iStart - 1]: 1 })).trades).toEqual([]);
    expect(runBacktest(signalled(c, { [iStart - 30]: 1 })).trades).toEqual([]);
    const on = runBacktest(signalled(c, { [iStart]: 1 })).trades;
    expect(on.map((t) => [t.entryIdx, t.reason])).toEqual([[iStart + 1, 'end']]);
    const after = runBacktest(signalled(c, { [iStart + 1]: -1 })).trades;
    expect(after.map((t) => [t.entryIdx, t.side])).toEqual([[iStart + 2, 'sell']]);
  });

  it('cuts at the exclusive end and closes what is open on the last bar', () => {
    const tail = bars(cal.end - 100 * HOUR, cal.end + 60 * HOUR);
    const cut = cutSeries(tail, cal.end);
    expect(cut.at(-1)!.t).toBe(cal.end - HOUR);
    expect(cut.every((x) => x.t < cal.end)).toBe(true);
    const n = cut.length;
    const tr = runBacktest(signalled(cut, { [n - 10]: 1, [n - 1]: -1 }, cut[0].t)).trades;
    expect(tr.map((t) => [t.entryIdx, t.exitIdx, t.reason])).toEqual([[n - 9, n - 1, 'end']]);
    expect(() => cutSeries([tail[1], tail[0]], cal.end)).toThrow(/order/);
  });

  it('attributes a trade to the week of its signal bar, also around the DST change', () => {
    const mar = cal.weeks.findIndex((w) => new Date(w).toISOString() === '2027-03-14T21:00:00.000Z');
    const wk = bars(cal.weeks[mar] - 60 * HOUR, cal.weeks[mar] + 30 * HOUR);
    const j = wk.findIndex((x) => x.t === cal.weeks[mar]);
    // Signal on the last bar before the boundary (Friday 16:00 New York) and on the first bar after it.
    const trades: BtTrade[] = [
      { side: 'buy', entryIdx: j, exitIdx: j + 2, entry: 1.1, exit: 1.1, units: 1000, pips: 0, net: 1, risk: 10, reason: 'signal' },
      { side: 'sell', entryIdx: j + 1, exitIdx: j + 3, entry: 1.1, exit: 1.1, units: 1000, pips: 0, net: -2, risk: 10, reason: 'signal' },
    ];
    const pr: PairRun = { symbol: 'NEOUSD', trades, fin: financeTrades(trades, { candles: wk, pip: 0.0001, quoteToUsd: () => 1 }, { longPipsPerNight: 0, shortPipsPerNight: 0 }), t: [], dev: [] };
    const ct = countedTrades(3, pr, wk, cal);
    expect(ct.map((t) => [t.week, t.signalT, t.u])).toEqual([
      [mar - 1, wk[j - 1].t, 100_000n],
      [mar, cal.weeks[mar], -200_000n],
    ]);
    expect(new Date(wk[j - 1].t).toISOString()).toBe('2027-03-12T21:00:00.000Z');
  });
});

describe('coverage', () => {
  const full = bars(cal.start - 48 * HOUR, cal.end + 5 * HOUR);
  it('accepts complete market hours and refuses gaps, a late first bar or nothing', () => {
    expect(coverageProblem(cutSeries(full, cal.end), cal)).toBe('');
    const gap = full.filter((x) => x.t !== cal.start + 30 * 24 * HOUR + 3 * HOUR || !isFxOpen(x.t));
    const missing = full.filter((_, k) => k !== 4000);
    expect(coverageProblem(missing, cal)).toMatch(/1 market hours without a bar/);
    expect(coverageProblem(full.filter((x) => x.t !== cal.start), cal)).toMatch(/without a bar/);
    expect(coverageProblem(full.filter((x) => x.t < cal.end - 24 * HOUR), cal)).toMatch(/without a bar/);
    expect(coverageProblem([], cal)).toBe('no bars');
    expect(gap.length).toBeLessThanOrEqual(full.length);
  });
});

describe('cost variants and parity', () => {
  const c = cutSeries(inventedSeries(3, 0, cal.start - 400 * HOUR, cal.start + 4000 * HOUR), cal.end);
  const rates = { longPipsPerNight: 0.6, shortPipsPerNight: -0.3 };
  const g = normalize({ ...genome, slAtr: 1.5, tpAtr: 3, exitOnOpposite: false });

  it('uses fixed, variable and doubled spreads, and the multiplier-one check', () => {
    expect(testConfig(g, c, EUR, costs, cal.start, 'vast').spreadMult).toBeUndefined();
    expect(testConfig(g, c, EUR, costs, cal.start, 'variabel').spreadMult).toBe(rolloverSessionSpreadMult);
    const d = testConfig(g, c, EUR, costs, cal.start, 'variabel-dubbel');
    expect([d.spreadPips, d.spreadMult]).toEqual([2, rolloverSessionSpreadMult]);
    expect(testConfig(g, c, EUR, costs, cal.start, 'vast-dubbel').spreadPips).toBe(2);
    const vast = runPair(g, c, EUR, costs, cal, 'vast', rates);
    const dubbel = runPair(g, c, EUR, costs, cal, 'vast-dubbel', rates);
    expect(vast.trades.length).toBeGreaterThan(3);
    // A real rerun, not a subtraction: entries and costs are those of the doubled spread.
    const sum = (p: PairRun) => p.trades.reduce((a, t) => a + t.net, 0);
    // Longs fill one extra pip higher (the target moves with the fill, so a target exit can net the same).
    const buy = vast.trades.findIndex((t) => t.side === 'buy');
    expect(dubbel.trades[buy].entry - vast.trades[buy].entry).toBeCloseTo(0.0001, 12);
    expect(sum(dubbel)).toBeLessThanOrEqual(sum(vast));
    expect(dubbel.trades.every((t) => t.entryIdx > 0 && c[t.entryIdx - 1].t >= cal.start)).toBe(true);
    // A backtester whose multiplier-one run differs is refused.
    const odd: typeof runBacktest = (cfg) => {
      const r = runBacktest(cfg);
      return cfg.spreadMult ? { ...r, trades: r.trades.slice(1) } : r;
    };
    expect(() => runPair(g, c, EUR, costs, cal, 'vast', rates, odd)).toThrow(/multiplier 1/);
    expect(() => runPair(g, c, EUR, costs, cal, 'vast-dubbel', rates, odd)).toThrow(/multiplier 1/);
  });

  it('gives a rule identical trades whether it runs as one of the eight or as a control', () => {
    const series = { NEOUSD: c };
    const short = { ...cal, weeks: cal.weeks };
    const a = runPopulation([{ id: genomeId(g), genome: g }], [EUR], series, costs, short, { NEOUSD: rates }, 0);
    const b = runPopulation([{ id: 'other', genome: genome }, { id: genomeId(g), genome: g }], [EUR], series, costs, short, { NEOUSD: rates }, 8);
    for (const run of ['vast', 'variabel', 'vast-dubbel', 'variabel-dubbel'] as const) {
      expect(b[run][1].trades.map(({ rule: _r, ...t }) => t)).toEqual(a[run][0].trades.map(({ rule: _r, ...t }) => t));
      expect(b[run][1].rule).toBe(9);
      expect(b[run][1].equity).toEqual(a[run][0].equity);
    }
  });
});

describe('financing over a Wednesday, hourly equity and drawdowns (hand-checked)', () => {
  // Wednesday 2027-02-03 10:00 to Thursday 10:00 New York: one cutoff, on Wednesday, counts three nights.
  const from = nyLocal(2027, 1, 3, 0);
  const c = bars(from, from + 48 * HOUR);
  const iEntry = c.findIndex((x) => x.t === nyLocal(2027, 1, 3, 10));
  const iExit = c.findIndex((x) => x.t === nyLocal(2027, 1, 4, 10));
  const iCut = c.findIndex((x) => x.t === nyLocal(2027, 1, 3, 16)); // the bar that ends at 17:00

  it('charges a long three nights on one pair and credits a short three nights on another, in both variants', () => {
    for (const net of [25, 20]) {
      // 'vast' and 'variabel' differ only in the trade's own net: financing is the same.
      const long: BtTrade = { side: 'buy', entryIdx: iEntry, exitIdx: iExit, entry: 1.1, exit: 1.1, units: 100_000, pips: 0, net, risk: 500, reason: 'signal' };
      const fl = financeTrades([long], { candles: c, pip: 0.0001, quoteToUsd: () => 1 }, { longPipsPerNight: 0.6, shortPipsPerNight: 9 })[0];
      expect(fl).toEqual({ nights: 3, financing: 3 * 0.6 * 0.0001 * 100_000, net: net - 18, r: (net - 18) / 500 });
      const cj = c.map((x) => ({ ...x, o: 150, h: 150.1, l: 149.9, c: 150 }));
      const short: BtTrade = { side: 'sell', entryIdx: iEntry, exitIdx: iExit, entry: 150, exit: 150, units: 100_000, pips: 0, net, risk: 500, reason: 'tp' };
      const fs = financeTrades([short], { candles: cj, pip: 0.01, quoteToUsd: (p) => 1 / p }, { longPipsPerNight: 9, shortPipsPerNight: -2.5 })[0];
      expect(fs.nights).toBe(3);
      expect(fs.financing).toBeCloseTo((3 * -2.5 * 0.01 * 100_000) / 150, 12); // -50 USD: a credit
      expect(fs.r).toBeCloseTo((net + 50) / 500, 12);
    }
  });

  it('accrues open trades per hour, books closed ones at their exit, and keeps null-r dollars', () => {
    const cfg = { candles: c, pip: 0.0001, quoteToUsd: (_p: number) => 1, startBalance: 1000 } as unknown as BacktestConfig;
    const long: BtTrade = { side: 'buy', entryIdx: iEntry, exitIdx: iExit, entry: 1.1, exit: 1.1, units: 100_000, pips: 0, net: 10, risk: 5, reason: 'signal' };
    // A second trade enters on the bar the first one exits, without a stop: r is null.
    const free: BtTrade = { side: 'buy', entryIdx: iExit, exitIdx: c.length - 1, entry: 1.1, exit: 1.1, units: 100_000, pips: 0, net: -4, risk: 0, reason: 'end' };
    const rates = { longPipsPerNight: 0.6, shortPipsPerNight: 0 };
    const fin = financeTrades([long, free], cfg, rates);
    expect(fin[1].r).toBeNull();
    const equity = new Float64Array(c.length).fill(1000);
    const h = hourlyDeviation(cfg, equity, [long, free], fin, rates, c[0].t);
    expect(h.dev[iCut - 1]).toBe(0);
    expect(h.dev[iCut]).toBeCloseTo(-18, 9); // open, three nights accrued from the 17:00 cutoff
    expect(h.dev[iExit - 1]).toBeCloseTo(-18, 9);
    expect(h.dev[iExit]).toBeCloseTo(-fin[0].financing, 9); // closed: its own financing, the new one not yet charged
    expect(h.dev.at(-1)).toBeCloseTo(-18 - fin[1].financing, 9);
    const pr: PairRun = { symbol: 'NEOUSD', trades: [long, free], fin, ...h };
    const counted = countedTrades(0, pr, c, { weeks: [c[0].t, c.at(-1)!.t + HOUR] });
    expect(counted).toHaveLength(1);
    expect(counted[0].u).toBe(BigInt(Math.round(((10 - 18) / 5) * 1e6)));
  });

  it('sums synchronized lines carrying the last value and measures drawdown from the start balance', () => {
    const a = { t: [0, 2, 3], dev: [10, -20, 5] };
    const b = { t: [1, 2], dev: [-5, 7] };
    expect(combine([a, b])).toEqual({ t: [0, 1, 2, 3], dev: [10, 5, -13, 12] });
    const dd = drawdown([10, 5, -13, 12], TEST_COSTS);
    expect(dd).toEqual({ usd: 23, pct: 0.023, r: 23 / 500 });
    const neg = drawdown([-7000, -3000], TEST_COSTS);
    expect(neg.usd).toBe(7000);
    expect(neg.pct).toBeCloseTo(7, 12);
    expect(neg.r).toBeCloseTo(14, 12);
  });

  it('builds every table, with zero-trade rows, paired differences and unmatched trades', () => {
    const t = (rule: number, pair: string, signalT: number, side: 'buy' | 'sell', r: number) => ({ rule, pair, week: 0, u: BigInt(Math.round(r * 1e6)), side, signalT, r, net: r * 500 });
    const rr = (rule: number, trades: ReturnType<typeof t>[], dev: number[]): RuleRun => ({ rule, id: `r${rule}`, trades, usd: trades.reduce((a, x) => a + x.net, 0), allTrades: trades.length, financing: { costUsd: 0, creditUsd: 0, wednesdayTrades: 0 }, equity: { t: dev.map((_, k) => k), dev } });
    const runs = (vast: RuleRun[], variabel: RuleRun[]) => ({ vast, variabel, 'vast-dubbel': vast, 'variabel-dubbel': variabel });
    const eight = runs(
      [rr(0, [t(0, 'A', 1, 'buy', 1), t(0, 'B', 2, 'sell', -0.5)], [0, 500, 250]), rr(1, [], [0, 0, 0])],
      [rr(0, [t(0, 'A', 1, 'buy', 0.9), t(0, 'A', 3, 'buy', 0.2)], [0, 450, 550]), rr(1, [], [0, 0, 0])],
    );
    const controls = runs([2, 3, 4].map((k) => rr(k, [t(k, 'A', 1, 'buy', k - 3)], [0, (k - 3) * 500])), [2, 3, 4].map((k) => rr(k, [t(k, 'A', 1, 'buy', k - 3)], [0, (k - 3) * 500])));
    const tab = buildTables(eight, controls, costs, 50);
    const r0 = tab.rules[0];
    expect(r0.vast).toEqual({ trades: 2, sumR: 0.5, meanR: 0.25, usd: 250, ddPct: 0.25, ddR: 0.5, unmatched: 1 });
    expect(r0.variabel).toMatchObject({ trades: 2, unmatched: 1, ddPct: 0, usd: 550 });
    expect(r0.verschil.usd).toBe(300);
    expect(tab.rules[1].vast).toEqual({ trades: 0, sumR: 0, meanR: 0, usd: 0, ddPct: 0, ddR: 0, unmatched: 0 });
    expect(tab.eight.vast).toMatchObject({ trades: 2, sumR: 0.5, unmatched: 1 });
    expect(tab.controls.vast.sumR).toEqual({ median: 0, q1: -1, q3: 1, min: -1, max: 1 });
    expect(tab.weekly.vast[0]).toBeCloseTo(0.5, 12);
    expect(tab.weekly.vast.slice(1).every((x) => x === 0)).toBe(true);
    expect(tab.rules.map((r) => r.group)).toEqual(['acht', 'acht', 'controle', 'controle', 'controle']);
    // Descriptive weeks are fixed-order doubles of r; the decision's weeks are whole micro-R per trade.
    const tiny = runs([rr(0, [t(0, 'A', 1, 'buy', 0.0000004), t(0, 'B', 2, 'buy', 0.0000004)], [0])], [rr(0, [t(0, 'A', 1, 'buy', 0.0000004)], [0])]);
    const tt = buildTables(tiny, controls, costs, 50);
    expect(tt.weekly.vast[0]).toBe(0.0000004 + 0.0000004);
    expect(tt.weeklyExactMicroR.vast[0]).toBe('0');
    expect(tt.weeklyDifference.eight[0]).toBe(0.0000004 - (0.0000004 + 0.0000004));
    expect(tt.weeklyControls.vast[0]).toBe(-1 + 0 + 1);
    expect(tt.weeklyControls.vast).toHaveLength(50);
  });
});

describe('the shared paths over a Wednesday, both variants, two pairs (hand-checked)', () => {
  const from = nyLocal(2027, 1, 3, 0);
  // Bars from Monday 00:00 New York (every hour open) for indicator warm-up; no signals before Wednesday.
  const iEntry = 58; // Wednesday 10:00 New York
  const iExit = 82; // Thursday 10:00
  const ZED: PairMeta = { symbol: 'USDZED', pip: 0.01, spreadPips: 1.5, conv: { kind: 'inverse' } };
  const cases = [
    { pair: EUR, c: bars(from - 48 * HOUR, from + 48 * HOUR), side: 1 as const, rates: { longPipsPerNight: 0.6, shortPipsPerNight: 9 } },
    { pair: ZED, c: bars(from - 48 * HOUR, from + 48 * HOUR, 150), side: -1 as const, rates: { longPipsPerNight: 9, shortPipsPerNight: -2.5 } },
  ];
  for (const { pair, c, side, rates } of cases) {
    for (const run of ['vast', 'variabel'] as const) {
      it(`${pair.symbol} ${side > 0 ? 'long' : 'short'} in '${run}': three nights, financed r and USD, hourly accrual at the moving conversion, exit and end booking`, () => {
        expect(c[iEntry].t).toBe(nyLocal(2027, 1, 3, 10));
        expect(c[iExit].t).toBe(nyLocal(2027, 1, 4, 10));
        const sig = new Int8Array(c.length);
        sig[iEntry - 1] = side;
        sig[iExit - 1] = -side as 1 | -1;
        const bt: typeof runBacktest = (cfg) => runBacktest({ ...cfg, strategy: { ...cfg.strategy, signals: () => sig } });
        const pr = runPair(genome, c, pair, costs, { start: c[0].t }, run, rates, bt);
        const res = bt(testConfig(genome, c, pair, costs, c[0].t, run));
        const tr = pr.trades[0];
        expect([tr.entryIdx, tr.exitIdx, tr.side]).toEqual([iEntry, iExit, side > 0 ? 'buy' : 'sell']);
        const conv = pair.conv.kind === 'inverse' ? (p: number) => 1 / p : () => 1;
        const rate = side > 0 ? rates.longPipsPerNight : rates.shortPipsPerNight;
        const f = pr.fin[0];
        expect(f.nights).toBe(3);
        expect(f.financing).toBeCloseTo(3 * rate * pair.pip * tr.units * conv(tr.exit), 9);
        expect(Math.sign(f.financing)).toBe(side > 0 ? 1 : -1); // a cost on the long, a credit on the short
        expect(f.net).toBeCloseTo(tr.net - f.financing, 9);
        expect(f.r).toBeCloseTo((tr.net - f.financing) / tr.risk, 12);
        // Hourly: nothing before the 17:00 cutoff, three nights at each hour's own conversion while open.
        const iCut = c.findIndex((x) => x.t === nyLocal(2027, 1, 3, 16));
        expect(pr.dev[iCut - 1]).toBeCloseTo(res.equity[iCut - 1] - 100_000, 6);
        for (const i of [iCut, iCut + 5, iExit - 1]) expect(pr.dev[i]).toBeCloseTo(res.equity[i] - 100_000 - 3 * rate * pair.pip * tr.units * conv(c[i].c), 6);
        if (pair.conv.kind === 'inverse') expect(c[iCut].c).not.toBe(c[iExit - 1].c);
        expect(pr.dev[iExit]).toBeCloseTo(res.equity[iExit] - 100_000 - f.financing, 6);
        // The reversed trade runs to the last bar and is booked there with its own financing.
        const end = pr.trades.at(-1)!;
        expect([end.exitIdx, end.reason]).toEqual([c.length - 1, 'end']);
        expect(pr.dev.at(-1)).toBeCloseTo(res.equity[c.length - 1] - 100_000 - pr.fin.reduce((a, x) => a + x.financing, 0), 6);
        const counted = countedTrades(0, pr, c, { weeks: [c[0].t, c.at(-1)!.t + HOUR] });
        expect(counted[0].u).toBe(BigInt(Math.round(f.r! * 1e6)));
        // Without a stop the r is null: not counted, its dollars stay.
        const free = runPair(genome, c, pair, costs, { start: c[0].t }, run, rates, (cfg) => {
          const r = bt(cfg);
          return { ...r, trades: r.trades.map((x) => ({ ...x, risk: 0 })) };
        });
        expect(free.fin[0].r).toBeNull();
        expect(free.fin[0].net).toBeCloseTo(f.net, 9);
        expect(countedTrades(0, free, c, { weeks: [c[0].t, c.at(-1)!.t + HOUR] })).toEqual([]);
      });
    }
  }
});

describe('bars the backtester must never see', () => {
  const full = bars(cal.start - 200 * HOUR, cal.end + 5 * HOUR);
  it('refuses a bar while the market is closed and impossible warm-up prices', () => {
    const saturday = nyLocal(2027, 1, 6, 12);
    expect(isFxOpen(saturday)).toBe(false);
    const withSat = cutSeries([...full.filter((x) => x.t < saturday), { t: saturday, o: 1.1, h: 1.1, l: 1.1, c: 1.1, v: 1 }, ...full.filter((x) => x.t > saturday)], cal.end);
    expect(coverageProblem(withSat, cal)).toMatch(/market is closed/);
    const warm = cutSeries(full.map((x, k) => (k === 3 ? { ...x, h: x.c * 0.5 } : x)), cal.end);
    expect(warm[3].t).toBeLessThan(cal.start);
    expect(coverageProblem(warm, cal)).toMatch(/impossible prices/);
  });
  it('refuses a valid-looking Saturday bar in the warm-up before the window', () => {
    const saturday = nyLocal(2027, 0, 30, 12);
    expect(saturday).toBeGreaterThan(full[0].t);
    expect(saturday).toBeLessThan(cal.start);
    expect(isFxOpen(saturday)).toBe(false);
    const withSaturday = [...full.filter((x) => x.t < saturday), { t: saturday, o: 1.1, h: 1.1, l: 1.1, c: 1.1, v: 1 }, ...full.filter((x) => x.t > saturday)];
    expect(coverageProblem(cutSeries(withSaturday, cal.end), cal)).toMatch(/market is closed/);
    expect(coverageProblem(cutSeries(full, cal.end), cal)).toBe('');
  });
});

describe('tables for an unassessable round', () => {
  it("gives all 8 + 200 rows with zero figures for a 'niet te beoordelen' decision", () => {
    const rr = (rule: number): RuleRun => ({ rule, id: `r${rule}`, trades: [], usd: 0, allTrades: 0, financing: { costUsd: 0, creditUsd: 0, wednesdayTrades: 0 }, equity: { t: [], dev: [] } });
    const runs = (list: RuleRun[]) => ({ vast: list, variabel: list, 'vast-dubbel': list, 'variabel-dubbel': list });
    const eight = runs(Array.from({ length: 8 }, (_, k) => rr(k)));
    const controls = runs(Array.from({ length: 200 }, (_, k) => rr(8 + k)));
    const none = { eight: [], eightDouble: [], controls: { n: 0, sum: 0n }, complete: false };
    const decision = decide({ W: 50, groupT: GROUP_T, holmT: holmThresholds(), rules: 8, variants: { vast: none, variabel: none } });
    expect(decision.outcome).toBe('niet te beoordelen');
    const tables = buildTables(eight, controls, costs, 50, decision);
    expect(tables.rules).toHaveLength(208);
    expect(tables.rules.map((r) => r.group)).toEqual([...Array.from({ length: 8 }, () => 'acht'), ...Array.from({ length: 200 }, () => 'controle')]);
    const zero = { trades: 0, sumR: 0, meanR: 0, usd: 0, ddPct: 0, ddR: 0, unmatched: 0 };
    for (const row of tables.rules) {
      expect(row.vast).toEqual(zero);
      expect(row.variabel).toEqual(zero);
      expect(row.verschil).toEqual(zero);
    }
    expect(tables.decision).toBe(decision);
  });
});

describe('scheduled closures (choice A)', () => {
  const outside = (cs: [number, number][]) => (c: Candle) => !cs.some(([a, b]) => a <= c.t && c.t < b);
  it('need no bar inside a closure, and use optional bars there as supplied', () => {
    const cal = calendar(0);
    const cs = scheduledClosures(cal.start, cal.end);
    const all = bars(cal.start - 48 * HOUR, cal.end);
    const open = all.filter(outside(cs));
    expect(coverageProblem(open, cal)).toBe('10 market hours without a bar, first 2027-12-24T17:00:00.000Z');
    expect(coverageProblem(open, cal, cs)).toBe('');
    expect(coverageProblem(open.filter((c) => c.t !== Date.parse('2027-12-24T16:00:00.000Z')), cal, cs)).toBe('1 market hours without a bar, first 2027-12-24T16:00:00.000Z');
    expect(coverageProblem(all, cal, cs)).toBe('');
  });
  it('skips the first-bar check only for a start inside a closure', () => {
    const cal = { start: nyLocal(2028, 11, 24, 17), end: nyLocal(2028, 11, 29, 17) };
    const cs = scheduledClosures(cal.start, cal.end);
    const open = bars(cal.start - 120 * HOUR, cal.end).filter(outside(cs));
    expect(coverageProblem(open, cal, cs)).toBe('');
    expect(coverageProblem(open, cal)).toBe('24 market hours without a bar, first 2028-12-24T22:00:00.000Z');
  });
});

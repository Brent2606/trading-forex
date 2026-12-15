/**
 * One shared backtest for the eight and the controls on the test window, with both cost variants,
 * doubled-spread reruns, financing per trade (financeTrades) and an hourly equity line that also
 * accrues financing on open positions.
 */
import { rolloverSessionSpreadMult, runBacktest, type BacktestConfig, type BtTrade } from '../../src/core/backtest';
import type { Candle } from '../../src/core/candles';
import { seriesProblem } from '../../src/core/dataQuality';
import { financeTrades, rolloverNights, type FinancingRates, type TradeFinancing } from '../../src/core/financing';
import { entryAllowed, strategyById, type Genome } from '../../src/core/genome';
import { convFn, featuresFor, type QuoteConv } from '../../src/core/lab';
import { DAY, HOUR, isFxOpen } from '../../src/core/time';
import { weekOf, type Calendar, type Closure } from './protocol';
import { microR, type TradeU, type Variant } from './decision';

export interface PairMeta {
  symbol: string;
  pip: number;
  spreadPips: number;
  conv: QuoteConv;
}

export interface Costs {
  startBalance: number;
  riskPct: number;
  leverage: number;
  fixedLots: number;
  allowLong: boolean;
  allowShort: boolean;
  commissionPerLot: number;
  stopSlipAtr: number;
}

export type RunKind = Variant | 'vast-dubbel' | 'variabel-dubbel';
export const RUNS: readonly RunKind[] = ['vast', 'variabel', 'vast-dubbel', 'variabel-dubbel'];

/**
 * Problems with the prices of one pair, '' when complete: every bar the backtester sees (warm-up
 * included) must be a possible H1 bar in order and in market hours, and the window must hold
 * exactly the market hours. Hours inside the scheduled closures (choice A) need no bar; optional
 * bars there are used as supplied.
 */
export function coverageProblem(candles: readonly Candle[], cal: Pick<Calendar, 'start' | 'end'>, closures: readonly Closure[] = []): string {
  const outside = (t: number) => !closures.some(([from, to]) => from <= t && t < to);
  const sq = seriesProblem(candles, 'H1');
  if (sq) return sq;
  const inside = candles.filter((c) => c.t >= cal.start && c.t < cal.end);
  if (!inside.length) return 'no bars in the window';
  const closed = candles.find((c) => !isFxOpen(c.t));
  if (closed) return `a bar while the market is closed, ${new Date(closed.t).toISOString()}`;
  const have = new Set(inside.map((c) => c.t));
  let missing = 0;
  let first = -1;
  for (let t = cal.start; t < cal.end; t += HOUR) {
    if (isFxOpen(t) && outside(t) && !have.has(t)) {
      if (first < 0) first = t;
      missing++;
    }
  }
  if (missing) return `${missing} market hours without a bar, first ${new Date(first).toISOString()}`;
  if (outside(cal.start) && inside[0].t !== cal.start) return 'the first bar is not at the start of the window';
  return '';
}

/** Bars strictly before the exclusive end; earlier bars stay for indicator warm-up only. */
export function cutSeries(candles: readonly Candle[], end: number): Candle[] {
  for (let i = 1; i < candles.length; i++) if (!(candles[i].t > candles[i - 1].t)) throw new Error('bars are not in strictly increasing time order');
  return candles.filter((c) => c.t < end);
}

/** The shared backtest configuration for one rule on one pair. */
export function testConfig(g: Genome, candles: Candle[], pair: PairMeta, costs: Costs, start: number, run: RunKind | 'een'): BacktestConfig {
  const strategy = strategyById(g.strategy);
  if (!strategy) throw new Error(`unknown strategy ${g.strategy}`);
  const f = featuresFor(candles);
  const doubled = run === 'vast-dubbel' || run === 'variabel-dubbel';
  const cfg: BacktestConfig = {
    candles,
    strategy,
    params: g.params,
    pip: pair.pip,
    spreadPips: doubled ? 2 * pair.spreadPips : pair.spreadPips,
    commissionPerLot: costs.commissionPerLot,
    startBalance: costs.startBalance,
    riskPct: costs.riskPct,
    fixedLots: costs.fixedLots,
    slAtr: g.slAtr,
    tpAtr: g.tpAtr,
    exitOnOpposite: g.exitOnOpposite,
    allowLong: costs.allowLong,
    allowShort: costs.allowShort,
    trendFilter: g.trend,
    leverage: costs.leverage,
    quoteToUsd: convFn(pair.conv),
    stopSlipAtr: costs.stopSlipAtr,
    // i is the signal bar: no entry from a signal before the window.
    allowEntry: (i) => candles[i].t >= start && entryAllowed(g, f, i),
  };
  if (run === 'variabel' || run === 'variabel-dubbel') cfg.spreadMult = rolloverSessionSpreadMult;
  if (run === 'een') cfg.spreadMult = () => 1;
  return cfg;
}

export interface PairRun {
  symbol: string;
  trades: BtTrade[];
  fin: TradeFinancing[];
  /** Hour timestamps (>= start) and the equity deviation from the start balance after financing. */
  t: number[];
  dev: number[];
}

/** Equity minus cumulative financing (closed trades exact, open ones accrued per hour). */
export function hourlyDeviation(cfg: BacktestConfig, equity: Float64Array, trades: readonly BtTrade[], fin: readonly TradeFinancing[], rates: FinancingRates, start: number): { t: number[]; dev: number[] } {
  const c = cfg.candles;
  const closedAt: number[] = Array.from({ length: c.length }, () => 0);
  for (let k = 0; k < trades.length; k++) closedAt[trades[k].exitIdx] += fin[k].financing;
  const t: number[] = [];
  const dev: number[] = [];
  let closed = 0;
  const byEntry = [...trades].sort((a, b) => a.entryIdx - b.entryIdx);
  let next = 0;
  let active: BtTrade[] = [];
  for (let i = 0; i < c.length; i++) {
    closed += closedAt[i];
    while (next < byEntry.length && byEntry[next].entryIdx <= i) active.push(byEntry[next++]);
    active = active.filter((tr) => i < tr.exitIdx);
    if (c[i].t < start) continue;
    let open = 0;
    for (const tr of active) {
      {
        const rate = tr.side === 'buy' ? rates.longPipsPerNight : rates.shortPipsPerNight;
        const nights = rolloverNights(c[tr.entryIdx].t, c[i].t + HOUR);
        if (nights) open += nights * rate * cfg.pip * tr.units * cfg.quoteToUsd(c[i].c);
      }
    }
    t.push(c[i].t);
    dev.push(equity[i] - cfg.startBalance - closed - open);
  }
  return { t, dev };
}

const sameTrades = (a: readonly BtTrade[], b: readonly BtTrade[]) =>
  a.length === b.length && a.every((x, i) => (Object.keys(x) as (keyof BtTrade)[]).every((k) => Object.is(x[k], b[i][k])));

/** Runs one rule on one pair for one run kind. Variants check the multiplier-one parity first. */
export function runPair(g: Genome, candles: Candle[], pair: PairMeta, costs: Costs, cal: Pick<Calendar, 'start'>, run: RunKind, rates: FinancingRates, bt: typeof runBacktest = runBacktest): PairRun {
  const cfg = testConfig(g, candles, pair, costs, cal.start, run);
  const res = bt(cfg);
  if (run === 'vast' || run === 'vast-dubbel') {
    const one = bt({ ...cfg, spreadMult: () => 1 });
    if (!sameTrades(res.trades, one.trades)) throw new Error(`spread multiplier 1 does not give the fixed trades (${pair.symbol})`);
  }
  const fin = financeTrades(res.trades, cfg, rates);
  return { symbol: pair.symbol, trades: res.trades, fin, ...hourlyDeviation(cfg, res.equity, res.trades, fin, rates, cal.start) };
}

export interface CountedTrade extends TradeU {
  side: 'buy' | 'sell';
  signalT: number;
  r: number;
  net: number;
}

/** Counted trades (non-null r) by signal week; the signal bar is candles[entryIdx - 1]. */
export function countedTrades(rule: number, pr: PairRun, candles: readonly Candle[], cal: Pick<Calendar, 'weeks'>): CountedTrade[] {
  const out: CountedTrade[] = [];
  pr.trades.forEach((tr, k) => {
    const r = pr.fin[k].r;
    if (r === null) return;
    const signalT = candles[tr.entryIdx - 1].t;
    const week = weekOf(cal, signalT);
    if (week < 0) throw new Error('a trade with a signal outside the window');
    out.push({ rule, pair: pr.symbol, week, u: microR(r), side: tr.side, signalT, r, net: pr.fin[k].net });
  });
  return out;
}

/** Sum of synchronized deviations, carrying each line's last value through missing hours. */
export function combine(lines: readonly { t: readonly number[]; dev: readonly number[] }[]): { t: number[]; dev: number[] } {
  const times = [...new Set(lines.flatMap((l) => l.t))].sort((a, b) => a - b);
  const pos = lines.map(() => 0);
  const last = lines.map(() => 0);
  const dev = times.map((h) => {
    let s = 0;
    lines.forEach((l, k) => {
      while (pos[k] < l.t.length && l.t[pos[k]] <= h) last[k] = l.dev[pos[k]++];
      s += last[k];
    });
    return s;
  });
  return { t: times, dev };
}

/** Largest fall from a running peak (starting at the start balance) to a later trough. */
export function drawdown(dev: readonly number[], costs: Pick<Costs, 'startBalance' | 'riskPct'>): { usd: number; pct: number; r: number } {
  let peak = 0;
  let worst = 0;
  for (const d of dev) {
    if (d > peak) peak = d;
    if (peak - d > worst) worst = peak - d;
  }
  return { usd: worst, pct: (worst / costs.startBalance) * 100, r: worst / ((costs.startBalance * costs.riskPct) / 100) };
}

export interface RuleRun {
  rule: number;
  id: string;
  trades: CountedTrade[];
  /** Dollars of every trade, also those with null r. */
  usd: number;
  allTrades: number;
  /** Financing of every trade in USD: costs (> 0) and credits (< 0), and trades held over a Wednesday 17:00 New York. */
  financing: { costUsd: number; creditUsd: number; wednesdayTrades: number };
  equity: { t: number[]; dev: number[] };
}

/** Whether a trade's financing period (entry bar open, exit bar open] holds a Wednesday cutoff. */
export function overWednesday(entryT: number, exitT: number): boolean {
  // A Wednesday cutoff counts three nights, every other one at most one.
  for (let t = entryT; t < exitT; t += DAY) {
    const b = Math.min(t + DAY, exitT);
    if (rolloverNights(t, b) >= 3) return true;
  }
  return false;
}

export type PopulationRuns = Record<RunKind, RuleRun[]>;

/** Runs a population (identical inputs and order for every rule) through every run kind. */
export function runPopulation(
  rules: readonly { id: string; genome: Genome }[],
  pairs: readonly PairMeta[],
  series: Readonly<Record<string, Candle[]>>,
  costs: Costs,
  cal: Pick<Calendar, 'start' | 'weeks'>,
  financing: Readonly<Record<string, FinancingRates>>,
  offset = 0,
): PopulationRuns {
  const out = {} as PopulationRuns;
  for (const run of RUNS) {
    out[run] = rules.map((r, k) => {
      const per = pairs.map((p) => runPair(r.genome, series[p.symbol], p, costs, cal, run, financing[p.symbol]));
      return {
        rule: offset + k,
        id: r.id,
        trades: per.flatMap((pr) => countedTrades(offset + k, pr, series[pr.symbol], cal)),
        usd: per.reduce((a, pr) => a + pr.fin.reduce((b, f) => b + f.net, 0), 0),
        allTrades: per.reduce((a, pr) => a + pr.trades.length, 0),
        financing: {
          costUsd: per.reduce((a, pr) => a + pr.fin.reduce((b, f) => b + Math.max(0, f.financing), 0), 0),
          creditUsd: per.reduce((a, pr) => a + pr.fin.reduce((b, f) => b + Math.min(0, f.financing), 0), 0),
          wednesdayTrades: per.reduce((a, pr) => a + pr.trades.filter((tr) => overWednesday(series[pr.symbol][tr.entryIdx].t, series[pr.symbol][tr.exitIdx].t)).length, 0),
        },
        equity: combine(per),
      };
    });
  }
  return out;
}

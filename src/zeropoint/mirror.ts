import { runBacktest, type BtExitReason, type BtTrade, type Strategy } from '../core/backtest';
import type { Candle } from '../core/candles';
import { atr } from '../core/indicators';
import { convFn, DEFAULT_LAB, scoreSettings, type Dataset } from '../core/lab';
import { Rng } from '../core/rng';
import type { ZeroPointConfig } from './config';

/**
 * MIRRORED PAIRS
 *
 * At a sampled signal bar m a buy and a sell are run as two separate whole-path backtests with
 * the lab's settings mapping, a stop and a target both k × ATR(14) of bar m away. Without costs
 * and slippage, a pair that exits at one level (or at the end) cancels exactly. Whatever is left
 * comes from the engine: a bar that touches both levels (B: open inside, C: open at or beyond a
 * level) stops both legs, and stop slippage widens every stop-out.
 */

export type MirrorClass = 'A' | 'B' | 'C';

/** The signal bars of path p, drawn with replacement from [20, hours - 2]. The same for every group. */
export function sampleSignalBars(cfg: ZeroPointConfig, p: number): number[] {
  if (!Number.isInteger(cfg.hours) || cfg.hours < 22) throw new Error(`hours must be an integer of at least 22, got ${cfg.hours}`);
  const rng = new Rng(cfg.seeds.mirror + p);
  const out: number[] = [];
  for (let i = 0; i < cfg.mirrorPerPath; i++) out.push(20 + Math.floor(rng.next() * (cfg.hours - 21)));
  return out;
}

/** A strategy with a single signal: `side` on the close of bar m. */
function single(m: number, side: 1 | -1): Strategy {
  return {
    id: 'zero-point-mirror',
    name: 'Zero-point mirror leg',
    blurb: '',
    params: [],
    signals: (c) => {
      const out = new Int8Array(c.length);
      if (m >= 0 && m < c.length) out[m] = side;
      return out;
    },
  };
}

/** One leg on the whole dataset with the lab's settings mapping (see genomeR). */
function runLeg(ds: Dataset, m: number, side: 1 | -1, k: number, X: number): BtTrade[] {
  const s = scoreSettings({ ...DEFAULT_LAB, commissionPerLot: 0, score: { stopSlipAtr: X } });
  return runBacktest({
    candles: ds.candles,
    strategy: single(m, side),
    params: {},
    pip: ds.pip,
    spreadPips: ds.spreadPips,
    commissionPerLot: s.commissionPerLot,
    startBalance: s.startBalance,
    riskPct: s.riskPct,
    fixedLots: s.fixedLots,
    slAtr: k,
    tpAtr: k,
    exitOnOpposite: false,
    allowLong: s.allowLong,
    allowShort: s.allowShort,
    trendFilter: 0,
    leverage: s.leverage,
    quoteToUsd: convFn(ds.conv),
    stopSlipAtr: s.stopSlipAtr,
  }).trades;
}

export interface LegResult {
  reason: BtExitReason;
  entry: number;
  exit: number;
  R: number;
}

export interface PairResult {
  m: number;
  exitIdx: number;
  /** k × ATR(14) of the signal bar. */
  d: number;
  entry: number;
  upper: number;
  lower: number;
  buy: LegResult;
  sell: LegResult;
  /** R of the buy plus R of the sell, unrounded. */
  pairSum: number;
  cls: MirrorClass;
}

/** Which of the three cases the exit bar is (see the module comment). */
export function classifyExit(bar: Candle, upper: number, lower: number, buyReason: BtExitReason, sellReason: BtExitReason): MirrorClass {
  if (buyReason === 'end' && sellReason === 'end') return 'A';
  const hitUpper = bar.h >= upper;
  const hitLower = bar.l <= lower;
  if (!(hitUpper && hitLower)) return 'A';
  return lower < bar.o && bar.o < upper ? 'B' : 'C';
}

function legOf(trades: readonly BtTrade[], what: string): BtTrade {
  if (trades.length !== 1) throw new Error(`mirror ${what} leg: expected exactly one trade, got ${trades.length}`);
  return trades[0];
}

/**
 * Runs the pair at signal bar m. `a` is ATR(14) of ds.candles (computed once per dataset and
 * reused for every pair on it). Throws when a leg does not make exactly one trade, when the legs
 * exit on different bars, or when an R is not finite: then the pair is not a measurement.
 */
export function measurePair(ds: Dataset, a: Float64Array, m: number, k: number, X: number): PairResult {
  const c = ds.candles;
  if (!Number.isInteger(m) || m < 0 || m + 1 >= c.length) throw new Error(`mirror: signal bar ${m} has no next bar`);
  const buy = legOf(runLeg(ds, m, 1, k, X), 'buy');
  const sell = legOf(runLeg(ds, m, -1, k, X), 'sell');
  if (buy.exitIdx !== sell.exitIdx) throw new Error(`mirror at ${m}: legs exit on bars ${buy.exitIdx} and ${sell.exitIdx}`);
  const rBuy = buy.net / buy.risk;
  const rSell = sell.net / sell.risk;
  if (!Number.isFinite(rBuy) || !Number.isFinite(rSell)) throw new Error(`mirror at ${m}: R is not finite`);
  const d = k * a[m];
  const entry = c[m + 1].o;
  const upper = entry + d;
  const lower = entry - d;
  const e = buy.exitIdx;
  return {
    m,
    exitIdx: e,
    d,
    entry,
    upper,
    lower,
    buy: { reason: buy.reason, entry: buy.entry, exit: buy.exit, R: rBuy },
    sell: { reason: sell.reason, entry: sell.entry, exit: sell.exit, R: rSell },
    pairSum: rBuy + rSell,
    cls: classifyExit(c[e], upper, lower, buy.reason, sell.reason),
  };
}

/** ATR(14) as the classification uses it; compute once per dataset. */
export function classificationAtr(ds: Dataset): Float64Array {
  return atr(ds.candles, 14);
}

export interface ClassTotals {
  count: number;
  sum: number;
}

/** Class totals and zero-point violations of one group (resolution × X × k). */
export interface MirrorTotals {
  A: ClassTotals;
  B: ClassTotals;
  C: ClassTotals;
  violations: number;
}

export function newMirrorTotals(): MirrorTotals {
  return { A: { count: 0, sum: 0 }, B: { count: 0, sum: 0 }, C: { count: 0, sum: 0 }, violations: 0 };
}

/** A class-A pair without slippage must cancel exactly; anything else is a violation. */
export function isZeroViolation(X: number, cls: MirrorClass, pairSum: number): boolean {
  return X === 0 && cls === 'A' && pairSum !== 0;
}

/** Adds one pair to the group's class totals and counts a violation. Never throws on a violation. */
export function recordPair(t: MirrorTotals, X: number, cls: MirrorClass, pairSum: number): void {
  t[cls].count++;
  t[cls].sum += pairSum;
  if (isZeroViolation(X, cls, pairSum)) t.violations++;
}

export interface ClassSummary {
  count: number;
  /** Mean pair sum in R; null without pairs. */
  meanPairSum: number | null;
}

export function classSummary(t: ClassTotals): ClassSummary {
  if (t.count === 0) return { count: 0, meanPairSum: null };
  const mean = t.sum / t.count;
  return { count: t.count, meanPairSum: Number.isFinite(mean) ? mean : null };
}

import { runBacktest, type BtExitReason, type BtTrade } from '../core/backtest';
import { entryAllowed, randomGenome, strategyById, type Features, type Genome } from '../core/genome';
import { convFn, DEFAULT_LAB, scoreSettings, type Dataset } from '../core/lab';
import { Rng } from '../core/rng';
import type { ScoreSettings } from '../core/scoreSettings';
import type { ZeroPointConfig } from './config';
import { referenceTrade } from './reference';
import { perTradeInterval, type PathSummary, type PerTradeInterval } from './stats';

/**
 * RANDOM LAB RULES
 *
 * The first `rules` random genomes of one seeded Rng, each run as one whole-path backtest with
 * the lab's mapping (see genomeR) on every synthetic path, and every stop or target exit compared
 * with the step reference. Only per-path sums and counts are kept.
 */

/** The rules of one measurement: draw once, reuse for every path, resolution and X. */
export function drawGenomes(cfg: Pick<ZeroPointConfig, 'rules' | 'ruleSeed'>): Genome[] {
  const rng = new Rng(cfg.ruleSeed);
  const out: Genome[] = [];
  for (let i = 0; i < cfg.rules; i++) out.push(randomGenome(rng));
  return out;
}

/** The lab's score settings without commission, with stop slippage X. */
export function ruleSettings(X: number): ScoreSettings {
  return scoreSettings({ ...DEFAULT_LAB, commissionPerLot: 0, score: { stopSlipAtr: X } });
}

export interface RuleTrade {
  trade: BtTrade;
  R: number;
}

/** Accepted trades of genome g on ds, in engine order, with the same backtest and filter as genomeR. */
export function runRuleTrades(ds: Dataset, g: Genome, f: Features, s: ScoreSettings): RuleTrade[] {
  const strategy = strategyById(g.strategy);
  if (!strategy) return [];
  const r = runBacktest({
    candles: ds.candles,
    strategy,
    params: g.params,
    pip: ds.pip,
    spreadPips: ds.spreadPips,
    commissionPerLot: s.commissionPerLot,
    startBalance: s.startBalance,
    riskPct: s.riskPct,
    fixedLots: s.fixedLots,
    slAtr: g.slAtr,
    tpAtr: g.tpAtr,
    exitOnOpposite: g.exitOnOpposite,
    allowLong: s.allowLong,
    allowShort: s.allowShort,
    trendFilter: g.trend,
    leverage: s.leverage,
    quoteToUsd: convFn(ds.conv),
    stopSlipAtr: s.stopSlipAtr,
    allowEntry: (i) => entryAllowed(g, f, i),
  });
  const out: RuleTrade[] = [];
  for (const trade of r.trades) {
    if (!(trade.risk > 0)) continue;
    const R = trade.net / trade.risk;
    if (!Number.isFinite(R)) continue;
    out.push({ trade, R });
  }
  return out;
}

export const RULE_REASONS: readonly BtExitReason[] = ['sl', 'tp', 'signal', 'end'];

/** Sums and counts of one path in one rule group. */
export interface RulePathSums {
  D: PathSummary;
  Rref: PathSummary;
  R: PathSummary;
  byReason: Record<BtExitReason, PathSummary>;
}

export function newRulePathSums(): RulePathSums {
  const z = (): PathSummary => ({ sum: 0, count: 0 });
  return { D: z(), Rref: z(), R: z(), byReason: { sl: z(), tp: z(), signal: z(), end: z() } };
}

/** Adds one accepted trade, under its original engine exit reason. */
export function addRuleTrade(p: RulePathSums, reason: BtExitReason, D: number, Rref: number, R: number): void {
  p.D.sum += D;
  p.D.count++;
  p.Rref.sum += Rref;
  p.Rref.count++;
  p.R.sum += R;
  p.R.count++;
  p.byReason[reason].sum += D;
  p.byReason[reason].count++;
}

/**
 * All rules on one path at one resolution and one X. `a` is classificationAtr(ds), `f`
 * featuresFor(ds.candles), `steps` the path's step prices. Mismatches count walked trades only.
 */
export function measureRulesOnPath(
  ds: Dataset,
  a: Float64Array,
  f: Features,
  steps: Float64Array,
  stepsPerHour: number,
  genomes: readonly Genome[],
  s: ScoreSettings,
): { sums: RulePathSums; mismatches: number } {
  const sums = newRulePathSums();
  let mismatches = 0;
  for (const g of genomes) {
    for (const { trade, R } of runRuleTrades(ds, g, f, s)) {
      const ref = referenceTrade(trade, R, g.slAtr, g.tpAtr, a, steps, stepsPerHour);
      if (ref.mismatch) mismatches++;
      addRuleTrade(sums, trade.reason, ref.D, ref.Rref, R);
    }
  }
  return { sums, mismatches };
}

export interface ReasonRow {
  trades: number;
  /** Interval of D for this exit reason. */
  stats: PerTradeInterval;
}

export interface RuleRow {
  stepsPerHour: number;
  stopSlipAtr: number;
  D: PerTradeInterval;
  Rref: PerTradeInterval;
  R: PerTradeInterval;
  byReason: Record<BtExitReason, ReasonRow>;
}

/** Pools the per-path sums of one group: trade-weighted means, clustered by path. */
export function poolRuleGroup(stepsPerHour: number, stopSlipAtr: number, perPath: readonly RulePathSums[]): RuleRow {
  const reason = (r: BtExitReason): ReasonRow => {
    const list = perPath.map((p) => p.byReason[r]);
    let trades = 0;
    for (const p of list) trades += p.count;
    return { trades, stats: perTradeInterval(list) };
  };
  return {
    stepsPerHour,
    stopSlipAtr,
    D: perTradeInterval(perPath.map((p) => p.D)),
    Rref: perTradeInterval(perPath.map((p) => p.Rref)),
    R: perTradeInterval(perPath.map((p) => p.R)),
    byReason: { sl: reason('sl'), tp: reason('tp'), signal: reason('signal'), end: reason('end') },
  };
}

import { runBacktest } from './backtest';
import type { Candle } from './candles';
import { dataIdentity, scoreIdentity, settingsIdentity } from './dataId';
import {
  computeFeatures,
  contextAt,
  similarSignal,
  crossover,
  describeGenome,
  entryAllowed,
  genomeId,
  mutate,
  randomGenome,
  strategyById,
  type Features,
  type Genome,
  type TradeContext,
} from './genome';
import { Rng } from './rng';
import { sameSettings, STANDARD_SCORE, type ScoreSettings } from './scoreSettings';

/**
 * STRATEGY LAB
 *
 * A genetic search over strategy genomes with walk-forward validation:
 *   train   (first 60% of every dataset)  – the only data evolution optimises on
 *   valid.  (next 20%)                    – ranks the hall of fame
 *   holdout (last 20%)                    – never used for ranking; a final honesty gate
 * Results are measured in R (profit / money risked), pooled across all datasets, so a
 * rule must work on many pairs at once. Testing thousands of variants always produces
 * lucky winners; that is why the autopilot still demands live proof before full risk.
 *
 * A score counts only for the prices it was made on. When the prices change (see dataIdentity),
 * and after every restart, all scores are void: the leaderboard and the population are scored
 * again before anything is ranked, chosen or bred from them.
 */

export type QuoteConv = { kind: 'one' } | { kind: 'inverse' } | { kind: 'const'; k: number };

export interface Dataset {
  symbol: string;
  candles: Candle[];
  pip: number;
  spreadPips: number;
  conv: QuoteConv;
}

export interface SegmentStats {
  n: number;
  meanR: number;
  sdR: number;
  /** Van Tharp SQN: mean/sd × √min(n, 100). */
  sqn: number;
  /** Sum of winning R / |sum of losing R|. */
  pf: number;
  netR: number;
  winRate: number;
}

export interface Evaluation {
  id: string;
  genome: Genome;
  desc: string;
  train: SegmentStats;
  val: SegmentStats;
  hold: SegmentStats;
  /** Evolution fitness (train only). */
  fitness: number;
  /** Hall-of-fame rank: consistency across train and validation. */
  score: number;
  /**
   * The same measure for a rule that has too few validation trades for a score (−Infinity) but
   * enough to say something (plainMinValTrades); otherwise equal to the score. It ranks and
   * picks nothing. It only serves to compare a strategy that trades with a candidate: one trade
   * fewer takes the score away, but hardly changes this.
   */
  estimate?: number;
  /** Share of pairs (with 3+ out-of-sample trades) that were profitable out-of-sample. */
  breadth: number;
  breadthN: number;
  validated: boolean;
  robust: boolean;
  at: number;
  /** The data version this was scored on, or -1 when the score is void: other data or settings. */
  dataVersion: number;
  /** The prices and settings this was scored with (see scoreIdentity). */
  dataId?: string;
}

export interface LabStats {
  generation: number;
  tested: number;
  bestScore: number;
  lastImprovement: number;
  dataKind: 'sim' | 'real';
  dataLabel: string;
  bars: number;
  /** Goes up with every change of the prices or the score settings. */
  dataVersion: number;
  /** Identity of the prices and the score settings in use, together (see scoreIdentity). */
  dataId: string;
  /** Identity of the score settings in use, whatever the prices (see settingsIdentity). */
  settingsId: string;
  /** Start of the newest closed bar in use (UTC ms), 0 without data. */
  lastBar: number;
  /** The data only stands in until the broker's long history is loaded. */
  provisional: boolean;
  /** Rules still waiting for a new score after a change of data or score settings. */
  retest: number;
}

/**
 * What a score was made on and with. Scores of the lab carry the identity of their prices and
 * score settings (see scoreIdentity). A score without one, as in a test that does not name its
 * data, is known only by its data version. Two scores can be compared only when this is the
 * same for both.
 */
export function dataOf(e: Pick<Evaluation, 'dataId' | 'dataVersion'>): string {
  return e.dataId ?? `data version ${e.dataVersion}`;
}

/**
 * The leaderboard rules that may decide anything: scored on the data and with the settings in
 * use, with nothing left to re-test, and not on stand-in data. Empty otherwise, so an old or
 * temporary score never picks a strategy. The same holds for any other list of the lab's
 * scores, such as watched().
 */
export function usableBoard(hof: readonly Evaluation[], stats: LabStats | null): Evaluation[] {
  if (!stats || stats.provisional || stats.retest > 0) return [];
  return hof.filter((e) => e.dataVersion === stats.dataVersion && (e.dataId === undefined || e.dataId === stats.dataId));
}

/** What the scores that may decide something are made with (LabStats.dataId). Undefined while there are none. */
export function scoreId(stats: LabStats | null): string | undefined {
  return !stats || stats.provisional || stats.retest > 0 ? undefined : stats.dataId;
}

export interface LabConfig {
  popSize: number;
  hofSize: number;
  commissionPerLot: number;
  minTrades: number;
  /**
   * Rank on the cautious SQN and only rank strategies with enough validation trades
   * (default on). Off gives the plain SQN ranking, kept for comparison.
   */
  cautious?: boolean;
  /** Other values than the standard ones for the remaining score settings (see ScoreSettings). */
  score?: Partial<Omit<ScoreSettings, 'commissionPerLot' | 'minTrades' | 'cautious'>>;
}

export const DEFAULT_LAB: LabConfig = { popSize: 24, hofSize: 12, commissionPerLot: 3.5, minTrades: 30, cautious: true };

/**
 * Everything a rule is scored with, apart from the data. All code that scores takes its values
 * from here. The lab compares them with the ones its scores were made with (checkSettings), so
 * it does not matter where or how one of them was changed.
 */
export function scoreSettings(cfg: Pick<LabConfig, 'commissionPerLot' | 'minTrades' | 'cautious' | 'score'>): ScoreSettings {
  return Object.freeze({
    ...STANDARD_SCORE,
    stopSlipAtr: LAB_STOP_SLIP_ATR,
    ...cfg.score,
    commissionPerLot: cfg.commissionPerLot,
    minTrades: cfg.minTrades,
    cautious: cfg.cautious !== false,
  });
}

/** A strategy needs this many validation trades before it can be validated or ranked. */
export const MIN_VAL_TRADES = STANDARD_SCORE.minValTrades;
/** Trades that count towards the ranking's sample-size factor (the plain SQN stops at 100). */
export const RANK_TRADES_CAP = STANDARD_SCORE.rankTradesCap;

export function convFn(c: QuoteConv): (p: number) => number {
  if (c.kind === 'inverse') return (p) => 1 / p;
  if (c.kind === 'const') {
    const k = c.k;
    return () => k;
  }
  return () => 1;
}

export function segmentStats(rs: readonly number[], sqnTradesCap = STANDARD_SCORE.sqnTradesCap): SegmentStats {
  const n = rs.length;
  if (n === 0) return { n: 0, meanR: 0, sdR: 0, sqn: 0, pf: NaN, netR: 0, winRate: 0 };
  let sum = 0;
  let win = 0;
  let loss = 0;
  let wins = 0;
  for (const r of rs) {
    sum += r;
    if (r > 0) {
      win += r;
      wins++;
    } else loss -= r;
  }
  const mean = sum / n;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, r) => a + (r - mean) ** 2, 0) / (n - 1)) : 0;
  return {
    n,
    meanR: mean,
    sdR: sd,
    sqn: sd > 0 ? (mean / sd) * Math.sqrt(Math.min(n, sqnTradesCap)) : 0,
    pf: loss > 0 ? win / loss : win > 0 ? Infinity : NaN,
    netR: sum,
    winRate: wins / n,
  };
}

/**
 * SQN for ranking: the sample plus one hypothetical full loss (−1R, see assumedLossR), with the
 * sample-size factor running up to RANK_TRADES_CAP trades.
 *
 * A handful of trades that never lost has almost no spread, so its plain SQN explodes (ten
 * wins of 0.29R score 200) and the search drifts to "wide stop, tiny target" rules whose rare
 * big loss is simply not in the sample yet. Assuming the next trade is a full loss keeps those
 * honest while barely moving a strategy that already has losses on record.
 */
export function cautiousSqn(rs: readonly number[], set: Pick<ScoreSettings, 'assumedLossR' | 'rankTradesCap'> = STANDARD_SCORE): number {
  if (!rs.length) return 0;
  const s = segmentStats([...rs, -set.assumedLossR]);
  // More trades are more evidence (and more activity): let them count up to RANK_TRADES_CAP.
  return s.sdR > 0 ? (s.meanR / s.sdR) * Math.sqrt(Math.min(s.n, set.rankTradesCap)) : 0;
}

/**
 * validated: positive in training and validation with a decent profit factor.
 * robust: also positive on the untouched holdout, with SQN ≥ 1, and (with 3+ pairs)
 * profitable out-of-sample on at least 60% of the pairs, so one lucky trend can't carry it.
 */
export function gates(
  train: SegmentStats,
  val: SegmentStats,
  hold: SegmentStats,
  breadth = NaN,
  breadthN = 0,
  s: Omit<ScoreSettings, 'commissionPerLot' | 'stopSlipAtr' | 'cautious' | 'minTrades'> = STANDARD_SCORE,
): { validated: boolean; robust: boolean } {
  const validated = train.meanR > 0 && val.meanR > 0 && val.n >= s.minValTrades && val.pf >= s.minProfitFactor;
  const broad = breadthN < s.minPairs || breadth >= s.minPairShare;
  const robust = validated && hold.meanR > 0 && hold.n >= s.minHoldTrades && val.sqn >= s.minSqn && train.sqn >= s.minSqn && broad;
  return { validated, robust };
}

/** Which of the checks in gates() a rule did not pass, in words (for the dashboard). */
export function gateMisses(
  e: Pick<Evaluation, 'train' | 'val' | 'hold' | 'breadth' | 'breadthN'>,
  s: Omit<ScoreSettings, 'commissionPerLot' | 'stopSlipAtr' | 'cautious' | 'minTrades'> = STANDARD_SCORE,
): { validated: string[]; robust: string[] } {
  const n2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '-');
  const validated: string[] = [];
  if (!(e.train.meanR > 0)) validated.push('no profit on the training data');
  if (!(e.val.meanR > 0)) validated.push('no profit on the validation data');
  if (!(e.val.n >= s.minValTrades)) validated.push(`${e.val.n} validation trades (needs ${s.minValTrades})`);
  if (!(e.val.pf >= s.minProfitFactor)) validated.push(`profit factor ${n2(e.val.pf)} (needs ${s.minProfitFactor.toFixed(2)})`);
  const robust: string[] = [];
  if (!(e.hold.meanR > 0)) robust.push('no profit on the last part of the data');
  if (!(e.hold.n >= s.minHoldTrades)) robust.push(`${e.hold.n} trades on the last part of the data (needs ${s.minHoldTrades})`);
  const low = Math.min(e.train.sqn, e.val.sqn);
  if (!(low >= s.minSqn)) robust.push(`SQN ${n2(low)} (needs ${s.minSqn.toFixed(2)})`);
  if (!(e.breadthN < s.minPairs || e.breadth >= s.minPairShare)) robust.push(`profitable on ${Math.round(e.breadth * e.breadthN)} of ${e.breadthN} pairs (needs ${Math.round(s.minPairShare * 100)}%)`);
  return { validated, robust };
}

/** Extra veto on an entry (used to test "lessons" against history). */
export type ExtraFilter = (ctx: TradeContext) => boolean;

const featureCache = new WeakMap<Candle[], Features>();
export function featuresFor(candles: Candle[]): Features {
  let f = featureCache.get(candles);
  if (!f) {
    f = computeFeatures(candles);
    featureCache.set(candles, f);
  }
  return f;
}

export interface SegmentedR {
  train: number[];
  val: number[];
  hold: number[];
  /** Out-of-sample (validation + holdout) result per dataset. */
  perSet: { oosSum: number; oosN: number }[];
}

/**
 * Stop slippage used by the lab, in ATR multiples. Calibrated so that random strategies on
 * random (simulated) prices break even before costs instead of showing a false edge.
 */
export let LAB_STOP_SLIP_ATR = 0.2;
/** A lab that is running notices this by itself: its scores are void from then on. */
export function setLabStopSlip(v: number): void {
  LAB_STOP_SLIP_ATR = v;
}

/**
 * Runs the genome on every dataset and splits trade R-multiples into the three segments. With
 * only a commission, all other settings are the standard ones.
 */
export function genomeR(g: Genome, datasets: readonly Dataset[], settings: ScoreSettings | number, extra?: ExtraFilter): SegmentedR {
  const s = typeof settings === 'number' ? scoreSettings({ ...DEFAULT_LAB, commissionPerLot: settings }) : settings;
  const out: SegmentedR = { train: [], val: [], hold: [], perSet: [] };
  const strategy = strategyById(g.strategy);
  if (!strategy) return out;
  for (const ds of datasets) {
    const c = ds.candles;
    const n = c.length;
    if (n < s.minBars) continue;
    const f = featuresFor(c);
    const b1 = Math.floor(n * s.trainEnd);
    const b2 = Math.floor(n * s.valEnd);
    const r = runBacktest({
      candles: c,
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
      allowEntry: (i, side) => entryAllowed(g, f, i) && (!extra || extra(contextAt(f, c, i, side))),
    });
    const set = { oosSum: 0, oosN: 0 };
    for (const t of r.trades) {
      if (!(t.risk > 0)) continue;
      const R = t.net / t.risk;
      if (!Number.isFinite(R)) continue;
      // Entry happens on the bar after the signal; attribute by the signal bar.
      const i = t.entryIdx - 1;
      (i < b1 ? out.train : i < b2 ? out.val : out.hold).push(R);
      if (i >= b1) {
        set.oosSum += R;
        set.oosN++;
      }
    }
    out.perSet.push(set);
  }
  return out;
}

export function evaluateGenome(g: Genome, datasets: readonly Dataset[], cfg: LabConfig, dataVersion = 0): Evaluation {
  return scoreGenome(g, datasets, scoreSettings(cfg), dataVersion);
}

/** Scores a rule on the data, with these settings and nothing else. */
export function scoreGenome(g: Genome, datasets: readonly Dataset[], s: ScoreSettings, dataVersion = 0): Evaluation {
  const seg = genomeR(g, datasets, s);
  const train = segmentStats(seg.train, s.sqnTradesCap);
  const val = segmentStats(seg.val, s.sqnTradesCap);
  const hold = segmentStats(seg.hold, s.sqnTradesCap);
  const penalty = train.n < s.minTrades ? (s.minTrades - train.n) * s.missingTradePenalty : 0;
  const tSqn = s.cautious ? cautiousSqn(seg.train, s) : train.sqn;
  const vSqn = s.cautious ? cautiousSqn(seg.val, s) : val.sqn;
  const fitness = tSqn - penalty;
  // Only strategies that can be validated are ranked, so the leaderboard holds deployable ones.
  const both = Math.min(tSqn, vSqn);
  const score = train.n < s.minTrainTrades || val.n < (s.cautious ? s.minValTrades : s.plainMinValTrades) ? -Infinity : both;
  const estimate = Number.isFinite(score) || (train.n >= s.minTrainTrades && val.n >= s.plainMinValTrades) ? both : -Infinity;
  const counted = seg.perSet.filter((p) => p.oosN >= s.minPairTrades);
  const breadthN = counted.length;
  const breadth = breadthN ? counted.filter((p) => p.oosSum > 0).length / breadthN : NaN;
  return {
    id: genomeId(g),
    genome: g,
    desc: describeGenome(g),
    train,
    val,
    hold,
    fitness,
    score,
    estimate,
    breadth,
    breadthN,
    ...gates(train, val, hold, breadth, breadthN, s),
    at: Date.now(),
    dataVersion,
  };
}

/**
 * Leaderboard order: strategies that also passed the holdout first, then validated ones, then
 * the rest; by score within each group. On real data the highest scores were the most
 * over-fitted: picks from the top of a score-only board lost about 0.13R per trade on data the
 * lab never saw, while holdout-tested strategies roughly broke even.
 */
export function leaderboardOrder(a: Evaluation, b: Evaluation): number {
  const tier = (e: Evaluation) => (e.robust ? 2 : e.validated ? 1 : 0);
  return tier(b) - tier(a) || b.score - a.score;
}

/** Rules whose scores are void, each once (the first stays). */
const voided = (list: readonly Evaluation[]): Evaluation[] => {
  const ids = new Set<string>();
  return list.filter((e) => !ids.has(e.id) && ids.add(e.id)).map((e) => ({ ...e, dataVersion: -1 }));
};

export class Lab {
  /** This lab's own copy. Use configure() to change it: checkSettings() would also notice. */
  readonly cfg: LabConfig;
  stats: LabStats = {
    generation: 0,
    tested: 0,
    bestScore: -Infinity,
    lastImprovement: 0,
    dataKind: 'sim',
    dataLabel: '',
    bars: 0,
    dataVersion: 0,
    dataId: '',
    settingsId: '',
    lastBar: 0,
    provisional: false,
    retest: 0,
  };
  readonly blacklist = new Set<string>();
  private readonly rng: Rng;
  private datasets: Dataset[] = [];
  /** What the scores of now are made with: part of stats.dataId. */
  private settings: ScoreSettings;
  /** The data as it was handed over (with the series that are too short), and where it is from. */
  private given: { datasets: readonly Dataset[]; source: string } | null = null;
  private pop: Evaluation[] = [];
  private queue: Genome[] = [];
  /** The leaderboard: only rules scored on the data in use. */
  private hofList: Evaluation[] = [];
  /**
   * Leaderboard rules with a void score (other data, or from before a restart): they wait here
   * for a new one. Never a rule that was only found on stand-in prices.
   */
  private stale: Evaluation[] = [];
  /** Population rules, and finds on stand-in prices, waiting for a new score. */
  private stalePop: Genome[] = [];
  /** The leaderboard from before stand-in data, set aside until the real data is there. */
  private kept: Evaluation[] = [];
  /** Rules outside the search that must have a score on the data in use: see watch(). */
  private watchList: { id: string; genome: Genome }[] = [];
  /** Their scores on the data in use; empty after every change of data until they are scored again. */
  private watchScores = new Map<string, Evaluation>();
  private seen = new Set<string>();

  constructor(seed: number, cfg: LabConfig = DEFAULT_LAB) {
    this.rng = new Rng(seed);
    this.cfg = { ...cfg };
    this.settings = scoreSettings(this.cfg);
    this.stats.settingsId = settingsIdentity(this.settings);
  }

  /** The settings the scores of now are made with. */
  scoreSettings(): ScoreSettings {
    this.checkSettings();
    return this.settings;
  }

  /** Changes settings of a lab that may be running. Returns true when that makes its scores void. */
  configure(changes: Partial<LabConfig>): boolean {
    Object.assign(this.cfg, changes);
    return this.checkSettings();
  }

  /**
   * Compares the score settings with the ones the scores of now were made with. When one
   * differs, every score is void, as with other prices: step() first makes them again.
   *
   * Everything that hands out scores, makes one or takes new data calls this first. So a change
   * is noticed whichever way it came: configure(), setLabStopSlip() or an edit of `cfg`.
   */
  checkSettings(): boolean {
    const now = scoreSettings(this.cfg);
    if (sameSettings(now, this.settings)) return false;
    this.settings = now;
    this.stats.settingsId = settingsIdentity(now);
    if (this.given) this.load(this.given.datasets, this.given.source, this.stats.provisional);
    this.countRetests();
    return true;
  }

  /**
   * Gives the lab its prices. Returns false when it already has exactly these and scores with
   * the same settings, so its scores stay valid. Otherwise every score is void, and step()
   * first scores all rules the search builds on (the leaderboard and the population) again.
   *
   * Provisional prices only stand in until the real ones are there. Rules found on them become
   * candidates to test on the real data, but they never replace a saved rule.
   */
  setData(datasets: Dataset[], kind: 'sim' | 'real', label: string, source = `${kind}: ${label}`, provisional = false): boolean {
    const otherSettings = this.checkSettings();
    /** The scores of this moment were made on stand-in prices. */
    const standIn = this.stats.provisional;
    if (provisional && !standIn) this.kept = this.hof();
    this.stats.provisional = provisional;
    this.stats.dataKind = kind;
    this.stats.dataLabel = label;
    this.given = { datasets: [...datasets], source };
    const changed = this.load(datasets, source, standIn) || otherSettings;
    if (!provisional && this.kept.length) {
      // The real data is there: the rules from before the stand-in prices wait for their re-test.
      const scored = new Set(this.hofList.map((e) => e.id));
      this.stale = voided([...this.kept.filter((e) => !scored.has(e.id)), ...this.stale]);
      this.kept = [];
    }
    this.countRetests();
    return changed;
  }

  /**
   * Puts data to use with the settings of now. Returns false when neither has changed, so the
   * scores stay valid. Otherwise they are void, and the lab has a new identity and version.
   */
  private load(datasets: readonly Dataset[], source: string, standIn: boolean): boolean {
    const usable = datasets.filter((d) => d.candles.length >= this.settings.minBars);
    const identity = scoreIdentity(dataIdentity(source, usable), this.settings);
    if (identity.id === this.stats.dataId) return false;
    this.datasets = usable;
    this.stats.bars = identity.bars;
    this.stats.lastBar = identity.lastBar;
    this.stats.dataId = identity.id;
    this.stats.dataVersion++;
    this.voidScores(standIn);
    return true;
  }

  /**
   * Scores on other prices, or made with other settings, don't compare: nothing may be ranked,
   * chosen or bred by them.
   *
   * With `standIn` the scores were made on stand-in prices. A rule found there is only a
   * candidate: it waits with the population for a score on the next prices and is never listed
   * among the leaderboard rules, which are what gets saved.
   */
  private voidScores(standIn: boolean): void {
    const found = standIn ? this.hofList.map((e) => e.genome) : [];
    if (!standIn) this.stale = voided([...this.stale, ...this.hofList]);
    this.hofList = [];
    const waiting = new Map([...this.stalePop, ...this.pop.map((e) => e.genome), ...found].map((g) => [genomeId(g), g]));
    this.stalePop = [...waiting.values()];
    this.pop = [];
    this.watchScores.clear();
    // These were bred from parents chosen by their old scores: breed again after the re-test.
    for (const g of this.queue) this.seen.delete(genomeId(g));
    this.queue = [];
    this.stats.bestScore = -Infinity;
  }

  private countRetests(): void {
    // A rule on the leaderboard, in the population or watched is scored once.
    const waiting = new Set(this.stale.map((e) => e.id));
    for (const g of this.stalePop) waiting.add(genomeId(g));
    for (const w of this.watchList) if (!this.watchScores.has(w.id)) waiting.add(w.id);
    this.stats.retest = waiting.size;
  }

  /**
   * Names the rules that must have a score on the data in use even when the search has dropped
   * them: the strategies the autopilot trades. A candidate can then be compared with them on
   * the same prices. They are scored again after every change of data, with the re-test and
   * before anything is chosen. This only measures: a watched rule is not added to the
   * leaderboard or the population, so the search itself stays as it is.
   */
  watch(genomes: readonly Genome[]): void {
    const next = new Map(genomes.map((g) => [genomeId(g), g]));
    for (const id of [...this.watchScores.keys()]) if (!next.has(id)) this.watchScores.delete(id);
    this.watchList = [...next].map(([id, genome]) => ({ id, genome }));
    // A rule that already has a score on the data in use needs no second test.
    for (const e of [...this.hofList, ...this.pop]) this.noteWatched(e);
    this.countRetests();
  }

  /** The watched rules that have a score on the data in use (all of them once nothing waits). */
  watched(): Evaluation[] {
    this.checkSettings();
    return this.watchList.flatMap((w) => this.watchScores.get(w.id) ?? []);
  }

  private noteWatched(e: Evaluation): void {
    if (!this.watchScores.has(e.id) && this.watchList.some((w) => w.id === e.id)) this.watchScores.set(e.id, e);
  }

  hasData(): boolean {
    return this.datasets.length > 0;
  }

  data(): readonly Dataset[] {
    return this.datasets;
  }

  restore(hof: Evaluation[], stats?: Partial<LabStats>): void {
    // Saved scores are void, even with a known data id: every rule is tested again first.
    this.hofList = [];
    this.stale = voided(hof.filter((e) => e && e.genome && strategyById(e.genome.strategy)));
    this.kept = this.stats.provisional ? this.stale : [];
    if (stats) {
      this.stats.generation = stats.generation ?? 0;
      this.stats.tested = stats.tested ?? 0;
      this.stats.lastImprovement = stats.lastImprovement ?? 0;
    }
    for (const e of this.stale) this.seen.add(e.id);
    this.countRetests();
  }

  /** The leaderboard, followed by the rules that still wait for a new score (dataVersion -1). */
  hof(): Evaluation[] {
    this.checkSettings();
    return [...this.hofList, ...this.stale];
  }

  /**
   * The rules to store: on stand-in data the leaderboard from before it, so a restart loses
   * nothing. Otherwise the leaderboard and the rules that wait for their re-test. Either way
   * never a rule that has only been scored on stand-in prices.
   */
  saved(): Evaluation[] {
    return this.stats.provisional ? this.kept : this.hof();
  }

  /** The rules the next round may be bred from: all scored on the data in use. */
  parents(): Evaluation[] {
    this.checkSettings();
    return [...this.elite(), ...this.hofList];
  }

  private elite(): Evaluation[] {
    return [...this.pop].sort((a, b) => b.fitness - a.fitness).slice(0, Math.ceil(this.cfg.popSize / 2));
  }

  ban(id: string): void {
    this.blacklist.add(id);
    const keep = (e: Evaluation) => e.id !== id;
    this.hofList = this.hofList.filter(keep);
    this.stale = this.stale.filter(keep);
    this.kept = this.kept.filter(keep);
    this.countRetests();
  }

  /** Scores one rule: first those waiting for a new score, then new candidates. Returns null without data. */
  step(): Evaluation | null {
    this.checkSettings();
    if (!this.datasets.length) return null;
    const again = this.retestNext();
    if (again) return again;
    if (!this.queue.length) this.breed();
    const g = this.queue.shift()!;
    const e = this.score(g);
    this.stats.tested++;
    this.pop.push(e);
    this.addToHof(e);
    this.noteWatched(e);
    return e;
  }

  private score(g: Genome): Evaluation {
    return { ...scoreGenome(g, this.datasets, this.settings, this.stats.dataVersion), dataId: this.stats.dataId };
  }

  /** Scores one waiting rule on the data in use. A re-test is not a new attempt, so it isn't counted as one. */
  private retestNext(): Evaluation | null {
    const onBoard = this.stale.length > 0;
    const g = onBoard ? this.stale[0].genome : this.stalePop[0];
    if (!g) {
      // Last the watched rules that are in neither list: scored, and nothing else.
      const w = this.watchList.find((x) => !this.watchScores.has(x.id));
      if (!w) return null;
      const scored = this.score(w.genome);
      this.watchScores.set(w.id, scored);
      this.countRetests();
      return scored;
    }
    const e = this.score(g);
    if (onBoard) this.stale = this.stale.slice(1);
    const inPop = this.stalePop.filter((x) => genomeId(x) !== e.id);
    if (inPop.length < this.stalePop.length) {
      this.stalePop = inPop;
      this.pop.push(e);
    }
    this.addToHof(e);
    this.noteWatched(e);
    this.countRetests();
    return e;
  }

  private addToHof(e: Evaluation): void {
    if (this.blacklist.has(e.id) || !(e.score > 0) || e.train.meanR <= 0) return;
    // One entry per signal rule keeps the leaderboard diverse instead of 12 near-copies.
    const twins = this.hofList.filter((x) => x.id !== e.id && similarSignal(x.genome, e.genome));
    if (twins.some((t) => leaderboardOrder(t, e) <= 0)) return;
    this.hofList = this.hofList.filter((x) => x.id !== e.id && !twins.includes(x));
    this.hofList.push(e);
    this.hofList.sort(leaderboardOrder);
    // One family gets at most a third of the board (minimum two), so the search and the
    // autopilot keep a choice of different kinds of strategies.
    const cap = Math.max(2, Math.ceil(this.cfg.hofSize / 3));
    const perFamily = new Map<string, number>();
    this.hofList = this.hofList.filter((x) => {
      const n = (perFamily.get(x.genome.strategy) ?? 0) + 1;
      perFamily.set(x.genome.strategy, n);
      return n <= cap;
    });
    this.hofList.length = Math.min(this.hofList.length, this.cfg.hofSize);
    if (e.score > this.stats.bestScore && this.hofList.includes(e)) {
      this.stats.bestScore = e.score;
      this.stats.lastImprovement = Date.now();
    }
  }

  private fresh(g: Genome): Genome {
    let x = g;
    for (let k = 0; k < 6 && (this.seen.has(genomeId(x)) || this.blacklist.has(genomeId(x))); k++) x = mutate(x, this.rng, 0.5);
    if (this.seen.size > 20_000) this.seen.clear();
    this.seen.add(genomeId(x));
    return x;
  }

  private breed(): void {
    const size = this.cfg.popSize;
    const elite = this.elite();
    // Half a population is enough to breed from: that is what a re-test can leave.
    if (elite.length < Math.ceil(size / 2)) {
      // First generation: random genomes plus mutations of the restored hall of fame.
      for (const e of this.hofList.slice(0, 4)) this.queue.push(this.fresh(mutate(e.genome, this.rng)));
      while (this.queue.length < size) this.queue.push(this.fresh(randomGenome(this.rng)));
      if (this.stats.generation === 0) this.stats.generation = 1;
      return;
    }
    this.stats.generation++;
    const parents = this.parents();
    const tournament = (): Genome => {
      let best: Evaluation | null = null;
      for (let k = 0; k < 3; k++) {
        const c = parents[Math.floor(this.rng.next() * parents.length) % parents.length];
        if (!best || c.fitness > best.fitness) best = c;
      }
      return best!.genome;
    };
    for (let k = 0; k < size; k++) {
      const roll = this.rng.next();
      let child: Genome;
      if (roll < 0.15) child = randomGenome(this.rng);
      else if (roll < 0.5) child = mutate(crossover(tournament(), tournament(), this.rng), this.rng, 0.2);
      else child = mutate(tournament(), this.rng);
      this.queue.push(this.fresh(child));
    }
    this.pop = elite;
  }
}

/**
 * Tests a lesson ("avoid trades in condition X") against history: compares the total R
 * on validation + holdout data with and without the veto. The lesson is confirmed only
 * when the vetoed trades lost money in history too.
 */
export function checkLessonOnHistory(
  genomes: readonly Genome[],
  datasets: readonly Dataset[],
  settings: ScoreSettings | number,
  blocks: (ctx: TradeContext) => boolean,
): { before: number; after: number; removed: number } {
  // before - after = the total R of the trades the lesson would have vetoed.
  let before = 0;
  let after = 0;
  let nBefore = 0;
  let nAfter = 0;
  for (const g of genomes) {
    const a = genomeR(g, datasets, settings);
    const b = genomeR(g, datasets, settings, (ctx) => !blocks(ctx));
    for (const r of [...a.val, ...a.hold]) {
      before += r;
      nBefore++;
    }
    for (const r of [...b.val, ...b.hold]) {
      after += r;
      nAfter++;
    }
  }
  return { before, after, removed: nBefore - nAfter };
}

/** What history says about a lesson. */
export interface LessonCheck {
  ok: boolean;
  detail: string;
  /**
   * True when history has enough of these trades and they made money. Not `ok` without this
   * only means that history can't tell, which says nothing against the lesson.
   */
  refuted?: boolean;
}

/** Lesson validator shared by the browser worker and the 24/7 bot. */
export function validateLessonOnHistory(
  genomes: readonly Genome[],
  datasets: readonly Dataset[],
  settings: ScoreSettings | number,
  blocks: (ctx: TradeContext) => boolean,
): LessonCheck {
  if (!genomes.length || !datasets.length) return { ok: false, detail: 'No strategies or history to check against' };
  const { before, after, removed } = checkLessonOnHistory(genomes, datasets, settings, blocks);
  const vetoed = before - after;
  if (removed < 10) return { ok: false, detail: `History has only ${removed} such trades: not enough to confirm` };
  return vetoed < 0
    ? { ok: true, detail: `History agrees: those ${removed} trades lost ${vetoed.toFixed(1)}R in total` }
    : { ok: false, refuted: true, detail: `History disagrees: those ${removed} trades made ${vetoed >= 0 ? '+' : ''}${vetoed.toFixed(1)}R in total` };
}

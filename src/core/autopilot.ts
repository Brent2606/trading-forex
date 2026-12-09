import type { ClosedTrade, Position, TradingEngine } from './account';
import { TF_MS, type Candle, type Timeframe } from './candles';
import { atr } from './indicators';
import { explainEntry, rebuildEntry, type TradeNote } from './explain';
import { ALL_SESSIONS, computeFeatures, contextAt, describeGenome, similarSignal, SESSION_NAMES, signalAt, VOL_NAMES, type Genome, type TradeContext } from './genome';
import { findInstrument, getInstrument, INSTRUMENTS, lotsToUnits } from './instruments';
import { dataOf, gateMisses, type Evaluation, type LessonCheck } from './lab';
import { pipValuePerLot, type MidLookup, type Quote } from './rates';
import { isNum, isRecord } from './record';
import { lotsForRisk } from './risk';
import { readSignalLog, recordSignal, type SignalLog } from './signalLog';

/**
 * AUTOPILOT
 *
 * Trades the lab's best genomes on the paper account and learns from the outcome:
 *  1. Deploy:   strategies start on PROBATION at reduced risk.
 *  2. Promote:  after ≥15 live trades with a positive average R they go ACTIVE at full risk,
 *               scaled by how well they do.
 *  3. Bench:    a significantly negative live record, 7 losses in a row or a 10R drawdown
 *               benches the strategy for good (and the lab will never propose it again).
 *  4. Lessons:  losing trades are journaled with their context (session, volatility, trend,
 *               spread). When losses cluster in one condition, a lesson ("avoid X") is
 *               proposed, tested against history, and only adopted if history agrees.
 *               It only stays in force while history confirms it on the prices and costs in
 *               use, and expires after 21 days so stale beliefs do not pile up.
 */

export interface AutopilotConfig {
  /** Place trades automatically. */
  enabled: boolean;
  /** Keep the strategy lab searching. */
  lab: boolean;
  /** strict: deploy only strategies that pass every historical test incl. holdout. explore: validated ones. */
  mode: 'strict' | 'explore';
  riskPct: number;
  probationRiskPct: number;
  maxDeployments: number;
  maxOpen: number;
  maxPerCurrency: number;
  tf: Timeframe;
  universe: string[];
  labData: 'sim' | 'csv';
}

export interface LiveStats {
  n: number;
  sumR: number;
  sumR2: number;
  wins: number;
  net: number;
  consecLoss: number;
  cumR: number;
  peakR: number;
  maxDdR: number;
}

/**
 * What a strategy's paper results are held against after the score settings (such as the
 * commission) changed: a promise made with the settings of now, and the trades since then.
 */
export interface Basis {
  /** The settings both are made with (see settingsIdentity). */
  settings: string;
  /** Mean result per validation trade; null until the lab has scored the strategy with these settings. */
  valMeanR: number | null;
  /** The data and settings that was scored with (see dataOf). Missing when not known. */
  on?: string;
  /** Paper trades closed with these settings, since the last change of status. */
  live: LiveStats;
}

/**
 * A strategy that trades. Three things are kept apart:
 *
 *   `expected`          what history promised when it was chosen; never changed afterwards
 *   Autopilot.current   what a backtest says now, on the data and settings in use; not saved
 *   `live`, `stage`     what it really did in the paper account
 */
export interface Deployment {
  id: string;
  genome: Genome;
  desc: string;
  /** What history promised when the strategy was deployed. */
  expected: { valMeanR: number; holdMeanR: number; score: number; robust: boolean };
  /**
   * The data and settings `expected` was scored with (see dataOf). Missing on a strategy
   * deployed before this was recorded: its old score then compares with nothing.
   */
  scoredOn?: string;
  /** The score settings `expected` was made with (see settingsIdentity). Missing when not known. */
  settings?: string;
  /** Only after the score settings changed: see Basis. */
  basis?: Basis;
  since: number;
  status: 'probation' | 'active' | 'benched';
  note: string;
  /** All live trades since deployment. */
  live: LiveStats;
  /** Live trades since the last status change, with known settings (promotion and demotion use these, see basisOf). */
  stage: LiveStats;
}

export interface JournalEntry {
  positionId: number;
  dep: string;
  symbol: string;
  side: 'buy' | 'sell';
  openTime: number;
  closeTime: number;
  r: number;
  net: number;
  reason: string;
  ctx: TradeContext;
  /** The timeframe of the strategy's bars (missing in older entries). */
  tf?: Timeframe;
}

export type LessonKey = { f: 'session'; v: number } | { f: 'vol'; v: number } | { f: 'trend'; v: false } | { f: 'spread'; v: true };

export interface Lesson {
  id: string;
  key: LessonKey;
  label: string;
  n: number;
  meanR: number;
  restMeanR: number;
  t: number;
  status: 'pending' | 'active' | 'rejected' | 'expired';
  createdAt: number;
  detail: string;
  /**
   * The last check against history: on which prices and settings, and what came of it. History
   * of other prices or settings is no evidence for now, so the lesson is then checked again
   * (recheckLessons). Missing when it was never checked that way.
   */
  check?: { on: string; at: number; result: 'confirmed' | 'refuted' | 'unclear'; detail: string };
  /** Since when no such check confirms it for the prices and settings in use. Missing when one does. */
  unsure?: number;
}

/** The last swap that was made. */
export interface SwapRecord {
  at: number;
  out: string;
  in: string;
  note: string;
}

export interface AutopilotState {
  version: 1;
  config: AutopilotConfig;
  deployments: Deployment[];
  retired: Deployment[];
  owned: Record<string, { dep: string; ctx: TradeContext; tf?: Timeframe }>;
  /** Why each autopilot trade was taken, by position id (newest NOTES_CAP kept). */
  notes: Record<string, TradeNote>;
  journal: JournalEntry[];
  lessons: Lesson[];
  lastBar: Record<string, number>;
  blacklist: string[];
  counters: { signals: number; orders: number; rejected: number; skipped: number; vetoed: number };
  /** Last time a probation strategy was swapped for a stronger candidate. */
  lastSwap: number;
  /** What that swap was. Missing when it was made before this was recorded. */
  swapped?: SwapRecord;
  /**
   * Every signal judged for an entry and what came of it, per deployment, kept over restarts
   * (newest SIGNAL_LOG_CAP). Only a record for the dashboard: no decision reads it. Missing
   * until the first decision of a version that keeps it.
   */
  signalLog?: SignalLog;
}

export type ApLogKind = 'ok' | 'warn' | 'err' | 'info';

export interface AutopilotDeps {
  engine: TradingEngine;
  series(symbol: string, tf: Timeframe): readonly Candle[];
  quote(symbol: string): Quote | undefined;
  mid: MidLookup;
  now(): number;
  /** Tests a lesson against historical data. `on`: the prices and settings it was tested with. */
  validate(lesson: Lesson, genomes: Genome[]): Promise<LessonCheck & { on?: string }>;
  log(msg: string, kind: ApLogKind): void;
  /**
   * The score settings in use (LabStats.settingsId), undefined while they are not known. When
   * this is left out altogether, they are taken to be always the same.
   */
  settings?(): string | undefined;
  /**
   * The prices and settings that the scores which may decide something are made with now (see
   * scoreId), undefined while there are none. When this is left out altogether, they are taken
   * to be always the same.
   */
  scores?(): string | undefined;
  /**
   * Open new trades only when the next bar has just begun, as the backtest does. After a
   * restart or a gap in the prices the signal of the last bar may be long past.
   */
  punctual?: boolean;
}

/**
 * The last signal of a deployment that was judged for an entry, and what came of it. Kept in
 * memory only (for the dashboard): it is never saved and starts empty with every run.
 */
export interface LastDecision {
  /** When the outcome was reached (deps.now()). */
  at: number;
  symbol: string;
  side: 'buy' | 'sell';
  outcome: 'opened' | 'skipped' | 'rejected';
  reason: string;
  /** The position that was opened (only for 'opened'). */
  positionId?: number;
}

export const DEFAULT_AUTOPILOT: AutopilotConfig = {
  enabled: false,
  lab: true,
  mode: 'explore',
  riskPct: 0.5,
  probationRiskPct: 0.25,
  maxDeployments: 3,
  maxOpen: 6,
  maxPerCurrency: 3,
  tf: 'H1',
  universe: INSTRUMENTS.map((i) => i.symbol),
  labData: 'sim',
};

const COUNTABLE = new Set(['sl', 'tp', 'trail', 'signal', 'stopout', 'guard']);
/** With `punctual`: a new trade opens within this share of the bar, or not at all. */
const ENTRY_WINDOW = 0.25;
/** A lesson check that gave no answer is not asked for again before this time has passed. */
const RECHECK_AFTER = 3_600_000;
/** For this long a lesson that waits for a check on the prices and settings in use still blocks trades. */
const LESSON_WAIT = 86_400_000;
const JOURNAL_CAP = 600;
const NOTES_CAP = 800;
const LESSON_TTL = 21 * 86_400_000;
const MAX_ACTIVE_LESSONS = 4;
const SLICE = 900;
/** The lab must have tested this many strategies before anything is deployed. */
export const MIN_TESTED_BEFORE_DEPLOY = 150;
const SWAP_EVERY = 10 * 60_000;

/**
 * How much better a candidate must score than the strategy it would replace, both on the same
 * data: at least `least`, plus `share` of the size of that strategy's score.
 */
export const SWAP_MARGIN = { least: 0.1, share: 0.25 } as const;

/**
 * The lowest score with which a candidate may take the place of a strategy that scores `score`
 * on the same data. It lies above that score by the margin, whatever the sign of the score:
 *
 *   positive   2.00 →  2.60   2.00 + 0.25 × 2.00 + 0.10, the same as before
 *   zero       0.00 →  0.10   the same as before
 *   negative  −1.00 → −0.65   −1.00 + 0.25 × 1.00 + 0.10
 *
 * Before, the share was taken of the score itself (score × 1.25 + 0.1). Below zero that lowered
 * the bar instead of raising it: −1.00 gave −1.15, so a candidate at −1.10 got in.
 */
export function scoreToBeat(score: number): number {
  return score + SWAP_MARGIN.share * Math.abs(score) + SWAP_MARGIN.least;
}

/**
 * True when a candidate's score is clearly better than a strategy's score on the same data: at
 * or above scoreToBeat(score). Never with a lower or an equal score.
 *
 * It takes two ordinary numbers. No score (−Infinity) is not a bad score: it means that there
 * is nothing to compare, so a candidate never beats a strategy without one, and a candidate
 * without one beats nothing.
 */
export function clearlyBetter(candidate: number, score: number): boolean {
  return Number.isFinite(candidate) && Number.isFinite(score) && candidate >= scoreToBeat(score);
}

export function emptyLive(): LiveStats {
  return { n: 0, sumR: 0, sumR2: 0, wins: 0, net: 0, consecLoss: 0, cumR: 0, peakR: 0, maxDdR: 0 };
}

export function freshAutopilotState(config: Partial<AutopilotConfig> = {}): AutopilotState {
  return {
    version: 1,
    config: { ...DEFAULT_AUTOPILOT, ...config },
    deployments: [],
    retired: [],
    owned: {},
    notes: {},
    journal: [],
    lessons: [],
    lastBar: {},
    blacklist: [],
    counters: { signals: 0, orders: 0, rejected: 0, skipped: 0, vetoed: 0 },
    lastSwap: 0,
  };
}

const LIVE_FIELDS = Object.keys(emptyLive());
const liveIsSound = (l: unknown) => isRecord(l) && LIVE_FIELDS.every((f) => isNum(l[f]));

function deploymentIsSound(d: unknown): boolean {
  if (!isRecord(d) || typeof d.id !== 'string' || !isRecord(d.genome) || typeof d.genome.strategy !== 'string' || !isRecord(d.genome.params)) return false;
  if (!isRecord(d.expected) || !['probation', 'active', 'benched'].includes(d.status as string)) return false;
  return liveIsSound(d.live) && (d.stage === undefined || liveIsSound(d.stage)) && (d.basis === undefined || (isRecord(d.basis) && liveIsSound(d.basis.live)));
}

const lessonIsSound = (l: unknown) =>
  isRecord(l) && typeof l.id === 'string' && isRecord(l.key) && ['session', 'vol', 'trend', 'spread'].includes(l.key.f as string) && ['pending', 'active', 'rejected', 'expired'].includes(l.status as string) && isNum(l.createdAt) && (l.unsure === undefined || isNum(l.unsure));

/**
 * The saved state of the autopilot, or null when it can't be trusted. What older versions did
 * not have may be missing. But what is there and can't be read is never replaced by something
 * empty: that would allow a benched strategy again, or forget a lesson or whose a position is.
 */
export function parseAutopilotState(raw: unknown): AutopilotState | null {
  if (!isRecord(raw)) return null;
  const s = raw as unknown as AutopilotState;
  if (s.version !== 1 || !Array.isArray(s.deployments) || !Array.isArray(s.journal)) return null;
  if (![s.retired, s.lessons, s.blacklist].every((x) => x === undefined || Array.isArray(x))) return null;
  if (![s.config, s.owned, s.notes, s.lastBar, s.counters].every((x) => x === undefined || isRecord(x))) return null;
  if (![s.lastSwap, ...Object.values(s.counters ?? {}), ...Object.values(s.lastBar ?? {})].every((x) => x === undefined || isNum(x))) return null;
  const deployments = [...s.deployments, ...(s.retired ?? [])];
  if (!deployments.every(deploymentIsSound) || !(s.lessons ?? []).every(lessonIsSound) || !(s.blacklist ?? []).every((id) => typeof id === 'string')) return null;
  if (!s.journal.every((e) => isRecord(e) && isNum(e.r) && isRecord(e.ctx))) return null;
  if (!Object.values(s.owned ?? {}).every((o) => isRecord(o) && typeof o.dep === 'string' && isRecord(o.ctx))) return null;
  const fresh = freshAutopilotState();
  const universe = Array.isArray(s.config?.universe) ? s.config.universe.filter((x) => findInstrument(x)) : fresh.config.universe;
  for (const d of deployments) {
    if (!d.stage) d.stage = { ...d.live };
  }
  // The signal log never makes the rest unusable: it is copied apart from the other fields, and
  // read with care (a log that can't be read becomes an empty one that says records are missing).
  let hasLog = false;
  let log: SignalLog | undefined;
  try {
    hasLog = Object.prototype.hasOwnProperty.call(raw, 'signalLog');
  } catch {
    hasLog = true;
  }
  if (hasLog) {
    try {
      log = readSignalLog(raw.signalLog);
    } catch {
      log = { entries: [], dropped: 1 };
    }
  }
  const rest = Object.fromEntries(
    Reflect.ownKeys(raw)
      .filter((k) => k !== 'signalLog' && Object.prototype.propertyIsEnumerable.call(raw, k))
      .map((k) => [k, (raw as Record<PropertyKey, unknown>)[k]]),
  ) as unknown as AutopilotState;
  return {
    ...fresh,
    ...rest,
    config: { ...fresh.config, ...s.config, universe: universe.length ? universe : fresh.config.universe },
    counters: { ...fresh.counters, ...s.counters },
    ...(hasLog ? { signalLog: log } : {}),
  };
}

/** Shown with a lesson that is in force but not sure (see Autopilot.precautionUntil). */
export const PRECAUTION = 'Waits for a check on the prices and costs of now. Until then, and for at most a day, it only blocks trades as a precaution';

export function lessonLabel(k: LessonKey): string {
  switch (k.f) {
    case 'session':
      return `Avoid entries in the ${SESSION_NAMES[k.v]} session`;
    case 'vol':
      return `Avoid entries in ${VOL_NAMES[k.v]} volatility`;
    case 'trend':
      return 'Avoid trades against the 200 EMA';
    case 'spread':
      return 'Avoid entries when the spread is wide';
  }
}

export function lessonMatches(k: LessonKey, ctx: TradeContext): boolean {
  switch (k.f) {
    case 'session':
      return ctx.session === k.v;
    case 'vol':
      return ctx.vol === k.v;
    case 'trend':
      return !ctx.withTrend;
    case 'spread':
      return ctx.wideSpread;
  }
}

const lessonId = (k: LessonKey) => `${k.f}:${String(k.v)}`;

function addLive(l: LiveStats, r: number, net: number): void {
  l.n++;
  l.sumR += r;
  l.sumR2 += r * r;
  l.net += net;
  if (r > 0) {
    l.wins++;
    l.consecLoss = 0;
  } else l.consecLoss++;
  l.cumR += r;
  l.peakR = Math.max(l.peakR, l.cumR);
  l.maxDdR = Math.max(l.maxDdR, l.peakR - l.cumR);
}

export function liveMean(l: LiveStats): number {
  return l.n ? l.sumR / l.n : 0;
}

/** t-statistic of the live mean R against zero. */
export function liveT(l: LiveStats): number {
  if (l.n < 2) return 0;
  const mean = l.sumR / l.n;
  const variance = (l.sumR2 - l.n * mean * mean) / (l.n - 1);
  const sd = Math.sqrt(Math.max(variance, 1e-12));
  return mean / (sd / Math.sqrt(l.n));
}

export class Autopilot {
  state: AutopilotState;
  private readonly deps: AutopilotDeps;
  private sinceLearn = 0;
  /** The data for which a held-back swap was last reported, so the log says it once. */
  private heldOn = '';
  /**
   * Strategies deployed in this run. Only for these can the score they were deployed with still
   * be the score of now: it came from the lab that is running, with its settings. A strategy
   * loaded from a saved state was scored by an earlier run, whose costs may have been others.
   */
  private readonly deployedThisRun = new Set<string>();
  /** What a backtest says now about the strategies that trade, and the settings it was made with. */
  private now = new Map<string, Evaluation>();
  private nowWith: string | undefined;
  /** Why the last look for a swap changed nothing, or what it changed (for the dashboard). */
  swapLook: { at: number; swapped: boolean; reason: string } | null = null;
  /** What a candidate had to score at that look, and against which strategy. */
  private swapBar: { needed: number; desc: string } | null = null;
  /** Lessons that are being checked against history now. */
  private readonly checking = new Set<string>();
  private rechecking = false;
  private recheckAfter = 0;
  private learning: Promise<void> | null = null;
  private rerun = false;
  /** The last judged signal per deployment id, in this run only (see LastDecision). */
  private readonly lastDecisions = new Map<string, LastDecision>();

  constructor(state: AutopilotState, deps: AutopilotDeps) {
    this.state = state;
    this.deps = deps;
  }

  /** The last signal judged for an entry for a deployment in this run, or null when there is none. */
  lastDecisionFor(id: string): LastDecision | null {
    const r = this.lastDecisions.get(id);
    return r ? { ...r } : null;
  }

  private decide(d: Deployment, symbol: string, side: 'buy' | 'sell', outcome: LastDecision['outcome'], reason: string, positionId?: number): void {
    const decision: LastDecision = { at: this.deps.now(), symbol, side, outcome, reason, ...(positionId === undefined ? {} : { positionId }) };
    this.lastDecisions.set(d.id, decision);
    // Only a record: recordSignal never throws, and nothing that decides reads the log.
    recordSignal(this.state, { ...decision, dep: d.id, desc: d.desc, strategy: d.genome.strategy });
  }

  get config(): AutopilotConfig {
    return this.state.config;
  }

  liveDeployments(): Deployment[] {
    return this.state.deployments.filter((d) => d.status !== 'benched');
  }

  /**
   * What a backtest says about a strategy on the data and settings in use now. Null while the
   * lab has no such score, so an old result is never shown or used as one of now.
   */
  current(d: Deployment): Evaluation | null {
    const e = this.now.get(d.id);
    if (!e || this.nowWith !== this.deps.settings?.()) return null;
    return !this.deps.scores || dataOf(e) === this.deps.scores() ? e : null;
  }

  /** Money risked per trade (% of equity) for a deployment. */
  riskFor(d: Deployment): number {
    const c = this.config;
    if (d.status === 'probation') return c.probationRiskPct;
    const m = liveMean(d.live);
    const w = Math.min(1.5, Math.max(0.5, 1 + m * (Math.min(d.live.n, 30) / 30)));
    return Math.round(c.riskPct * w * 100) / 100;
  }

  /**
   * Hall-of-fame entries this mode is allowed to deploy. Never one without a real score (no
   * score, an endless one or one that is not a number): it can't be compared with anything. The
   * lab only puts rules with a score above zero on the board (Lab.addToHof); this holds also when
   * a list comes from somewhere else.
   */
  eligible(hof: readonly Evaluation[]): Evaluation[] {
    const banned = new Set(this.state.blacklist);
    const deployed = new Set(this.state.deployments.map((d) => d.id));
    const scored = (e: Evaluation) => Number.isFinite(e.score);
    const ok = hof.filter((e) => scored(e) && !banned.has(e.id) && !deployed.has(e.id) && (this.config.mode === 'strict' ? e.robust : e.validated));
    // Explore mode: strategies that also passed the holdout go first (the order within each group stays).
    return [...ok.filter((e) => e.robust), ...ok.filter((e) => !e.robust)];
  }

  /**
   * Fills free deployment slots from the lab's hall of fame (best first), and swaps an
   * untested probation strategy for a clearly stronger candidate at most every 10 minutes.
   *
   * `scored`: the scores the lab has on the data in use for the strategies that trade now
   * (Lab.watched). They let a candidate be compared with such a strategy on the same prices.
   */
  sync(hof: readonly Evaluation[], tested = Infinity, scored: readonly Evaluation[] = []): void {
    const st = this.state;
    this.now = new Map(scored.map((e) => [e.id, e]));
    this.nowWith = this.deps.settings?.();
    if (tested < MIN_TESTED_BEFORE_DEPLOY) return;
    this.retireBenched();
    const live = this.liveDeployments();
    let free = this.config.maxDeployments - live.length;
    const eligible = this.eligible(hof);
    if (free <= 0) {
      this.maybeSwap(eligible, scored);
      return;
    }
    const deployed = new Set(st.deployments.map((d) => d.id));
    // Prefer variety: first one genome per strategy family, then fill remaining slots.
    const families = new Set(live.map((d) => d.genome.strategy));
    const chosen = live.map((d) => d.genome);
    for (const sameFamily of [false, true]) {
      for (const e of eligible) {
        if (free <= 0) return;
        if (deployed.has(e.id) || !this.fits(e.genome, chosen) || (!sameFamily && families.has(e.genome.strategy))) continue;
        chosen.push(e.genome);
        this.deploy(e);
        deployed.add(e.id);
        families.add(e.genome.strategy);
        free--;
      }
    }
  }

  /** Moves benched deployments to the retired list once their positions are closed. */
  private retireBenched(): void {
    const st = this.state;
    for (const d of [...st.deployments]) {
      if (d.status !== 'benched') continue;
      if (Object.values(st.owned).some((o) => o.dep === d.id)) continue;
      st.deployments.splice(st.deployments.indexOf(d), 1);
      this.lastDecisions.delete(d.id);
      st.retired.unshift(d);
      st.retired.length = Math.min(st.retired.length, 12);
    }
  }

  /**
   * Whether a rule may trade beside the given strategies: it is not the same bet as one of them
   * and its family is not full. Strategies of one family tend to trade the same moves, so a
   * family gets at most a third of the places (minimum two) and the others keep room.
   */
  private fits(g: Genome, beside: readonly Genome[]): boolean {
    if (beside.some((x) => similarSignal(x, g))) return false;
    const perFamily = Math.max(2, Math.ceil(this.config.maxDeployments / 3));
    return beside.filter((x) => x.strategy === g.strategy).length < perFamily;
  }

  /**
   * What a rule did in the paper account before, as far back as the journal goes. A rule that
   * comes back keeps it: otherwise its losses would be forgotten every time it was swapped out.
   * On bars of another length the same rule is another strategy, so those trades don't count.
   * Entries of before the timeframe was noted do.
   */
  private recordOf(id: string): LiveStats {
    const live = emptyLive();
    for (const j of this.state.journal) if (j.dep === id && (j.tf === undefined || j.tf === this.config.tf)) addLive(live, j.r, j.net);
    return live;
  }

  /**
   * Why a rule on the leaderboard does not trade now, or '' when it does (for the dashboard).
   * It follows the same steps as sync() and maybeSwap().
   */
  whyNot(e: Evaluation): string {
    const live = this.liveDeployments();
    if (live.some((d) => d.id === e.id)) return '';
    if (this.state.blacklist.includes(e.id)) return 'Benched before, on its own results';
    if (this.state.deployments.some((d) => d.id === e.id)) return 'Leaving: waits for its position to close';
    const missed = gateMisses(e);
    if (!e.validated) return `Not validated: ${missed.validated.join('; ') || 'checks on history not passed'}`;
    if (this.config.mode === 'strict' && !e.robust) return `Strict mode also asks for the last check: ${missed.robust.join('; ') || 'not passed'}`;
    const twin = live.find((d) => similarSignal(d.genome, e.genome));
    if (twin) return `The same bet as ${twin.desc}`;
    if (!this.fits(e.genome, live.map((d) => d.genome))) return 'Its family already has its share of the places';
    if (live.length < this.config.maxDeployments) return 'A place is free: it is among the next to be chosen';
    if (this.deps.now() - this.state.lastSwap < SWAP_EVERY) return 'All places are taken. At most one strategy is replaced every ten minutes';
    if (!this.swapBar) return this.swapLook ? `All places are taken. ${this.swapLook.reason}` : 'All places are taken';
    return e.score >= this.swapBar.needed
      ? `Its score is high enough to replace ${this.swapBar.desc}, but the rules above it come first`
      : `All places are taken: it takes a score of ${this.swapBar.needed.toFixed(2)} to replace ${this.swapBar.desc}`;
  }

  /** Puts a rule to work on probation. The caller has made sure that it fits and that there is a place. */
  private deploy(e: Evaluation): Deployment {
    const settings = this.deps.settings?.();
    const d: Deployment = {
      id: e.id,
      genome: e.genome,
      desc: describeGenome(e.genome),
      expected: { valMeanR: e.val.meanR, holdMeanR: e.hold.meanR, score: e.score, robust: e.robust },
      scoredOn: dataOf(e),
      ...(settings === undefined ? {} : { settings }),
      since: this.deps.now(),
      status: 'probation',
      stage: emptyLive(),
      note: e.robust ? 'Passed every historical test; now proving itself live' : 'Validated in history, not on the holdout; small risk',
      live: this.recordOf(e.id),
    };
    this.state.deployments.push(d);
    this.deployedThisRun.add(d.id);
    this.deps.log(`AUTOPILOT deployed ${d.desc} on probation (${this.config.probationRiskPct}% risk)`, 'info');
    return d;
  }

  /**
   * The score a deployed strategy has on the given data, or null when there is none. "Data" is
   * what dataOf tells apart: the prices and the settings a score is made with.
   *
   * A score compares only with a score made on the same data. So this is the score the lab made
   * for the strategy on that data (`scored`). Failing that, it is the score the strategy was
   * deployed with, but only when that was in this run and on the same data: then nothing it was
   * made of has changed. A score from other data, or from an earlier run, is never used.
   *
   * A strategy with too few validation trades for a score has none, and nothing takes its
   * place. The same measure over those few trades is no fair comparison: it is cautious, so
   * fewer trades alone make it lower, and a candidate with more trades then seems better.
   */
  private scoreOn(d: Deployment, data: string, scored: readonly Evaluation[]): number | null {
    const now = scored.find((e) => e.id === d.id && dataOf(e) === data);
    const score = now ? now.score : this.deployedThisRun.has(d.id) && d.scoredOn === data ? d.expected.score : NaN;
    return Number.isFinite(score) ? score : null;
  }

  /**
   * Swaps a strategy on probation that has hardly traded and has no open position for a clearly
   * stronger candidate (see clearlyBetter). Both are judged on the candidate's data. A strategy
   * without a score on that data is left alone: no fair comparison, no swap.
   *
   * A swap is one move: the strategy leaves only when the candidate takes its place. A candidate
   * that could not be deployed in that place (it is the same bet as another strategy that
   * trades, or its family is full) replaces nothing, and the next candidate is looked at. So a
   * swap never leaves a place open for a rule that was not compared with the strategy that left.
   */
  private maybeSwap(eligible: Evaluation[], scored: readonly Evaluation[]): void {
    const now = this.deps.now();
    if (now - this.state.lastSwap < SWAP_EVERY) return;
    const look = (reason: string, swapped = false) => void (this.swapLook = { at: now, swapped, reason });
    this.swapBar = null;
    const live = this.liveDeployments();
    // More strategies than places (the limit was lowered): a strategy that left would not be replaced.
    if (live.length > this.config.maxDeployments) return look('There are more strategies than places, so none is replaced');
    if (!eligible.length) return look('The leaderboard has no candidate now');
    const untested = live.filter((d) => d.status === 'probation' && d.live.n < 5 && this.openOf(d.id).length === 0);
    if (!untested.length) return look('No strategy can make room: each has traded five times, is active or has an open position');
    for (const candidate of eligible) {
      if (live.some((d) => similarSignal(d.genome, candidate.genome) && d.live.n >= 5)) continue;
      const data = dataOf(candidate);
      const comparable = untested
        .map((d) => ({ d, score: this.scoreOn(d, data, scored) }))
        .filter((x): x is { d: Deployment; score: number } => x.score !== null)
        .sort((a, b) => a.score - b.score);
      if (!comparable.length) {
        const known = untested.some((d) => scored.some((e) => e.id === d.id && dataOf(e) === data));
        const why = known ? 'have too few trades in history for a fair comparison' : 'have no score on the prices in use yet';
        if (this.heldOn !== data) {
          this.heldOn = data;
          this.deps.log(`AUTOPILOT holds back a swap: ${untested.length} strategies on probation ${why}`, 'info');
        }
        return look(`${untested.length} strategies on probation ${why}`);
      }
      const { d: replaceable, score } = comparable[0];
      // Could the candidate trade beside the strategies that stay? If not, it replaces nothing.
      const staying = live.filter((d) => d !== replaceable).map((d) => d.genome);
      if (!this.fits(candidate.genome, staying)) continue;
      if (!clearlyBetter(candidate.score, score)) {
        this.swapBar = { needed: scoreToBeat(score), desc: replaceable.desc };
        return look(`The best candidate scores ${candidate.score.toFixed(2)}; it takes ${this.swapBar.needed.toFixed(2)} to replace ${replaceable.desc} (${score.toFixed(2)})`);
      }
      replaceable.status = 'benched';
      replaceable.note = `Replaced by a stronger candidate (score ${candidate.score.toFixed(2)} vs ${score.toFixed(2)})`;
      this.state.lastSwap = now;
      this.deps.log(`AUTOPILOT upgrade: ${replaceable.desc} makes room for a stronger candidate`, 'info');
      this.retireBenched();
      const came = this.deploy(candidate);
      this.state.swapped = { at: now, out: replaceable.desc, in: came.desc, note: replaceable.note };
      return look(replaceable.note, true);
    }
    look('No candidate fits beside the strategies that stay (the same bet, or a full family)');
  }

  private openOf(depId: string): Position[] {
    const owned = this.state.owned;
    return this.deps.engine.state.positions.filter((p) => owned[String(p.id)]?.dep === depId);
  }

  private autopilotPositions(): Position[] {
    const owned = this.state.owned;
    return this.deps.engine.state.positions.filter((p) => owned[String(p.id)]);
  }

  /** Call after every price update. Acts once per newly closed bar of the configured timeframe. */
  onTick(): void {
    const c = this.config;
    if (!c.enabled) return;
    const live = this.liveDeployments();
    for (const symbol of c.universe) {
      const series = this.deps.series(symbol, c.tf);
      if (series.length < 300) continue;
      const closed = series[series.length - 2];
      const key = `${symbol}:${c.tf}`;
      const seen = this.state.lastBar[key];
      if (seen === closed.t) continue;
      this.state.lastBar[key] = closed.t;
      // On first sight, just remember the bar: acting on an old bar would enter late.
      if (seen === undefined || !live.length) continue;
      const age = this.deps.now() - series[series.length - 1].t;
      const late = !!this.deps.punctual && age > TF_MS[c.tf] * ENTRY_WINDOW;
      this.onBar(symbol, series.slice(Math.max(0, series.length - 1 - SLICE), series.length - 1), live, late ? age : 0);
    }
  }

  /** `late`: how long ago the bar after this one began, when that is too long to open a trade (else 0). */
  private onBar(symbol: string, slice: Candle[], live: Deployment[], late = 0): void {
    const inst = getInstrument(symbol);
    const f = computeFeatures(slice);
    const i = slice.length - 1;
    const a = atr(slice, 14)[i];
    const q = this.deps.quote(symbol);
    if (!q || !Number.isFinite(a)) return;
    for (const d of live) {
      const side = signalAt(d.genome, slice, f, i);
      // Exits on an opposite signal.
      if (d.genome.exitOnOpposite) {
        const raw = signalAt({ ...d.genome, trend: 0, sessions: ALL_SESSIONS, vol: 0 }, slice, f, i);
        for (const p of this.openOf(d.id)) {
          if (p.symbol === symbol && raw && raw !== p.side) {
            const r = this.deps.engine.close(p.id, undefined, 'signal');
            if (r.ok) this.deps.log(`AUTOPILOT exit #${p.id} ${symbol} on opposite signal (${d.desc})`, 'info');
          }
        }
      }
      if (!side) continue;
      this.state.counters.signals++;
      if (late) {
        this.state.counters.skipped++;
        const reason = `the moment to enter was ${Math.round(late / 60_000)} minutes ago`;
        this.deps.log(`AUTOPILOT skipped ${side.toUpperCase()} ${symbol}: ${reason}`, 'info');
        this.decide(d, symbol, side, 'skipped', reason);
        continue;
      }
      const ctx = contextAt(f, slice, i, side, q.spread > inst.spread * 1.5);
      const veto = this.lessonAgainst(ctx);
      if (veto) {
        // Only a lesson that history confirms now counts as one that was applied.
        const sure = this.precautionUntil(veto) === null;
        this.state.counters[sure ? 'vetoed' : 'skipped']++;
        const reason = `lesson "${veto.label}"${sure ? '' : ', as a precaution until it is checked on the prices and costs of now'}`;
        this.deps.log(`AUTOPILOT skipped ${side.toUpperCase()} ${symbol}: ${reason}`, 'info');
        this.decide(d, symbol, side, 'skipped', reason);
        continue;
      }
      const why = this.blockReason(d, symbol, side);
      if (why) {
        this.state.counters.skipped++;
        this.deps.log(`AUTOPILOT skipped ${side.toUpperCase()} ${symbol}: ${why}`, 'info');
        this.decide(d, symbol, side, 'skipped', why);
        continue;
      }
      const slPips = Math.round(((d.genome.slAtr * a) / inst.pip) * 10) / 10;
      const tpPips = d.genome.tpAtr > 0 ? Math.round(((d.genome.tpAtr * a) / inst.pip) * 10) / 10 : null;
      const risk = this.riskFor(d);
      const lots = lotsForRisk({
        equity: this.deps.engine.metrics().equity,
        riskPct: risk,
        slPips,
        pipValuePerLot: pipValuePerLot(inst, this.deps.mid),
        commissionPerLotRoundTrip: 2 * this.deps.engine.state.settings.commissionPerLot,
      });
      if (lots <= 0) {
        this.state.counters.skipped++;
        const reason = `${risk}% risk is below 0.01 lots with a ${slPips}-pip stop`;
        this.deps.log(`AUTOPILOT skipped ${symbol}: ${reason}`, 'warn');
        this.decide(d, symbol, side, 'skipped', reason);
        continue;
      }
      const r = this.deps.engine.submit({ symbol, side, units: lotsToUnits(lots), type: 'market', slPips, tpPips });
      if (!r.ok) {
        this.state.counters.rejected++;
        const reason = r.error;
        this.deps.log(`AUTOPILOT order rejected (${symbol}): ${reason}`, 'warn');
        this.decide(d, symbol, side, 'rejected', reason);
        continue;
      }
      this.state.counters.orders++;
      this.state.owned[String(r.value.id)] = { dep: d.id, ctx, tf: this.config.tf };
      this.addNote(r.value.id, {
        dep: d.id,
        desc: d.desc,
        strategy: d.genome.strategy,
        why: explainEntry(d.genome, slice, i, side, this.config.tf),
        slPips,
        tpPips,
        riskPct: risk,
      });
      this.decide(d, symbol, side, 'opened', `${side.toUpperCase()} signal; no check stopped it`, r.value.id);
    }
  }

  /** Bumped whenever a note is added, so a remote terminal knows to fetch them again. */
  notesRev = 0;

  private addNote(positionId: number, note: TradeNote): void {
    const notes = this.state.notes;
    notes[String(positionId)] = note;
    this.notesRev++;
    const ids = Object.keys(notes);
    if (ids.length > NOTES_CAP) {
      ids.sort((a, b) => Number(a) - Number(b));
      for (const id of ids.slice(0, ids.length - NOTES_CAP)) delete notes[id];
    }
  }

  /**
   * Writes notes for autopilot trades that have none yet (trades from before notes existed):
   * the strategy is known from the journal, the readings are rebuilt from price history.
   * Call once at start-up, while the price history is still the one the trades were taken on.
   */
  backfillNotes(): number {
    const st = this.state;
    const deps = new Map([...st.deployments, ...st.retired].map((d) => [d.id, d]));
    const todo: { id: number; dep: string; symbol: string; side: 'buy' | 'sell'; openTime: number }[] = [];
    for (const j of st.journal) todo.push({ id: j.positionId, dep: j.dep, symbol: j.symbol, side: j.side, openTime: j.openTime });
    for (const p of this.deps.engine.state.positions) {
      const own = st.owned[String(p.id)];
      if (own) todo.push({ id: p.id, dep: own.dep, symbol: p.symbol, side: p.side, openTime: p.openTime });
    }
    let added = 0;
    for (const t of todo) {
      if (st.notes[String(t.id)]) continue;
      const d = deps.get(t.dep);
      if (!d) continue;
      const inst = findInstrument(t.symbol);
      const why = inst ? rebuildEntry(d.genome, this.deps.series(t.symbol, this.config.tf), t.openTime, t.side, this.config.tf, SLICE) : null;
      const pips = (mult: number) => (why && inst && mult > 0 ? Math.round(((mult * why.atr) / inst.pip) * 10) / 10 : null);
      this.addNote(t.id, { dep: d.id, desc: d.desc, strategy: d.genome.strategy, why, slPips: pips(d.genome.slAtr), tpPips: pips(d.genome.tpAtr), riskPct: null });
      added++;
    }
    return added;
  }

  /** Portfolio-level checks before a new autopilot trade. */
  private blockReason(d: Deployment, symbol: string, side: 'buy' | 'sell'): string | null {
    const c = this.config;
    const mine = this.autopilotPositions();
    if (this.openOf(d.id).some((p) => p.symbol === symbol)) return 'already in a trade on this pair';
    if (mine.length >= c.maxOpen) return `max ${c.maxOpen} autopilot positions open`;
    if (mine.some((p) => p.symbol === symbol && p.side !== side)) return 'another strategy holds the opposite side';
    const inst = getInstrument(symbol);
    const dir = side === 'buy' ? 1 : -1;
    const exposure = new Map<string, number>();
    for (const p of mine) {
      const pi = getInstrument(p.symbol);
      const pd = p.side === 'buy' ? 1 : -1;
      exposure.set(pi.base, (exposure.get(pi.base) ?? 0) + pd);
      exposure.set(pi.quote, (exposure.get(pi.quote) ?? 0) - pd);
    }
    for (const [ccy, add] of [
      [inst.base, dir],
      [inst.quote, -dir],
    ] as const) {
      const next = (exposure.get(ccy) ?? 0) + add;
      if (Math.abs(next) > c.maxPerCurrency) return `${ccy} exposure would exceed ${c.maxPerCurrency} positions`;
    }
    return null;
  }

  /** Call for every closed trade (the engine's close event). */
  onClose(t: ClosedTrade): void {
    const key = String(t.positionId);
    const own = this.state.owned[key];
    if (!own) return;
    if (!this.deps.engine.state.positions.some((p) => p.id === t.positionId)) delete this.state.owned[key];
    const dep = [...this.state.deployments, ...this.state.retired].find((d) => d.id === own.dep);
    if (!COUNTABLE.has(t.reason) || t.r === null || !Number.isFinite(t.r)) {
      this.deps.log(`AUTOPILOT #${t.positionId} closed by hand (${t.reason}); not counted in learning`, 'info');
      return;
    }
    this.state.journal.push({
      positionId: t.positionId,
      dep: own.dep,
      symbol: t.symbol,
      side: t.side,
      openTime: t.openTime,
      closeTime: t.closeTime,
      r: t.r,
      net: t.net,
      reason: t.reason,
      ctx: own.ctx,
      ...(own.tf ? { tf: own.tf } : {}),
    });
    if (this.state.journal.length > JOURNAL_CAP) this.state.journal.splice(0, this.state.journal.length - JOURNAL_CAP);
    if (dep) {
      const basis = this.basisOf(dep);
      addLive(dep.live, t.r, t.net);
      // A trade with unknown settings never counts as one with those of now.
      if (basis?.settings !== '') addLive(dep.stage, t.r, t.net);
      if (basis) addLive(basis.live, t.r, t.net);
      this.judge(dep);
    }
    if (++this.sinceLearn >= 10) {
      this.sinceLearn = 0;
      void this.learn();
    }
  }

  /**
   * The basis for comparing paper results with history, or null when the score settings are
   * still those the strategy was chosen with: then `expected` and `stage` are that basis.
   *
   * With other settings (such as a higher commission) the promise of then says nothing about
   * the trades of now, and the trades of before the change say nothing about a promise of now.
   * So from the first look after a change on, only new trades count, against a promise made
   * with the settings of now. Until there is one, nothing is held against the strategy here.
   */
  private basisOf(d: Deployment): Basis | null {
    if (!this.deps.settings) return null;
    const settings = this.deps.settings();
    if (settings === undefined) return { settings: '', valMeanR: null, live: emptyLive() };
    if (!d.basis && d.settings === settings) return null;
    if (d.basis?.settings !== settings) {
      d.basis = { settings, live: emptyLive(), ...(d.settings === settings ? { valMeanR: d.expected.valMeanR, on: d.scoredOn } : { valMeanR: null }) };
    }
    if (d.basis.valMeanR === null) {
      const now = this.current(d);
      if (now && Number.isFinite(now.score)) Object.assign(d.basis, { valMeanR: now.val.meanR, on: dataOf(now) });
    }
    return d.basis;
  }

  /**
   * What the paper results of a strategy may be held against, or null when there is nothing
   * that is sure to apply now: what history promised, as long as that was on the prices and
   * settings in use. With other ones that is only a promise of then. It still counts, but only
   * down to what history says now, so results that history now expects are no reason to go
   * back. Without a score of now nothing is held against the strategy.
   */
  private promiseOf(d: Deployment, basis: Basis | null): number | null {
    const promise = basis ? basis.valMeanR : d.expected.valMeanR;
    if (promise === null || !this.deps.scores) return promise;
    const on = this.deps.scores();
    if (on !== undefined && (basis ? basis.on : d.scoredOn) === on) return promise;
    const now = this.current(d);
    return now && Number.isFinite(now.score) ? Math.min(promise, now.val.meanR) : null;
  }

  /**
   * Promotion and benching rules. Both go by paper results alone, whatever history said or says
   * now. Benching is the protection against losses, so it counts every paper trade. A promotion
   * raises the risk, so it counts only trades with the settings of now: with lower costs a
   * strategy can have earned what it would lose now. Only going back from active to probation
   * compares paper results with history (see promiseOf).
   */
  judge(d: Deployment): void {
    if (d.status === 'benched') return;
    const l = d.live;
    const mean = liveMean(l);
    const t = liveT(l);
    let bench = '';
    if (l.n >= 8 && t <= -1.3) bench = `live average ${mean.toFixed(2)}R over ${l.n} trades is significantly negative`;
    else if (l.consecLoss >= 7) bench = `${l.consecLoss} losses in a row`;
    else if (l.maxDdR >= 10) bench = `drawdown of ${l.maxDdR.toFixed(1)}R`;
    if (bench) {
      d.status = 'benched';
      d.note = `Benched: ${bench}`;
      if (!this.state.blacklist.includes(d.id)) this.state.blacklist.push(d.id);
      this.deps.log(`AUTOPILOT benched ${d.desc}: ${bench}`, 'warn');
      return;
    }
    const basis = this.basisOf(d);
    const since = basis ? basis.live : d.stage;
    const got = liveMean(since);
    if (d.status === 'probation' && since.n >= 15 && got > 0) {
      d.status = 'active';
      d.note = `Promoted: +${got.toFixed(2)}R average over ${since.n} live trades`;
      d.stage = emptyLive();
      if (d.basis) d.basis.live = emptyLive();
      this.deps.log(`AUTOPILOT promoted ${d.desc} to full risk (${d.note})`, 'ok');
      return;
    }
    // Decay: still alive, but live results are clearly below what history promises.
    const promise = this.promiseOf(d, basis);
    if (d.status === 'active' && promise !== null && since.n >= 20) {
      const sd = Math.sqrt(Math.max((since.sumR2 - since.n * got * got) / (since.n - 1), 1e-12));
      const tGap = (got - promise) / (sd / Math.sqrt(since.n));
      if (tGap <= -2) {
        d.status = 'probation';
        d.note = `Demoted: live ${got.toFixed(2)}R is well below its historical ${promise.toFixed(2)}R. Back to small risk`;
        d.stage = emptyLive();
        if (d.basis) d.basis.live = emptyLive();
        this.deps.log(`AUTOPILOT demoted ${d.desc}: ${d.note}`, 'warn');
      }
    }
  }

  /** Looks for conditions where losses cluster and proposes lessons. */
  learn(): Promise<void> {
    // A request during a running pass (e.g. while history is being checked) schedules one
    // more pass, so trades that closed in the meantime are never ignored.
    if (this.learning) {
      this.rerun = true;
      return this.learning;
    }
    this.learning = (async () => {
      try {
        do {
          this.rerun = false;
          await this.learnInner();
        } while (this.rerun);
      } finally {
        this.learning = null;
      }
    })();
    return this.learning;
  }

  /**
   * Until when a lesson in force blocks trades only as a precaution, or null when it is not in
   * force or is sure. It is sure when its last check was on the prices and settings in use, and
   * history confirmed it. One about the spread goes by paper trades alone: history has no spreads.
   */
  precautionUntil(l: Lesson): number | null {
    if (l.status !== 'active' || l.key.f === 'spread' || !this.deps.scores) return null;
    const on = this.deps.scores();
    if (on !== undefined && l.check?.on === on && l.check.result === 'confirmed') return null;
    return Math.min(l.unsure ?? Infinity, this.deps.now()) + LESSON_WAIT;
  }

  /** The lesson that says not to open a trade, if there is one: rather one that is sure. */
  private lessonAgainst(ctx: TradeContext): Lesson | undefined {
    this.expireLessons();
    const against = this.state.lessons.filter((l) => l.status === 'active' && lessonMatches(l.key, ctx));
    return against.find((l) => this.precautionUntil(l) === null) ?? against[0];
  }

  /** Ends the lessons that are too old, and the ones that have not been sure for too long. */
  private expireLessons(): void {
    const now = this.deps.now();
    for (const l of this.state.lessons) {
      if (l.status !== 'active') continue;
      const until = this.precautionUntil(l);
      if (until === null) delete l.unsure;
      else l.unsure = until - LESSON_WAIT;
      if (now - l.createdAt > LESSON_TTL) {
        l.status = 'expired';
        this.deps.log(`AUTOPILOT lesson expired, will be re-learned if still true: ${l.label}`, 'info');
      } else if (until !== null && now >= until) {
        const why = 'For a day it could not be checked on the prices and costs of now';
        this.drop(l, 'expired', why, why);
      }
    }
  }

  private drop(l: Lesson, status: 'rejected' | 'expired', why: string, note: string): void {
    l.status = status;
    l.detail = `${l.detail}. ${note}`;
    this.deps.log(`AUTOPILOT drops a lesson: ${l.label}. ${why}`, 'info');
  }

  /**
   * Checks the lessons in force again when no check confirms them for `on`, the prices and
   * settings in use (see AutopilotDeps.scores): an earlier check is no evidence for now. It also
   * picks up a lesson whose first check was cut off by a restart.
   *
   * Until there is an answer, a lesson still blocks trades as a precaution: that only leaves
   * trades out, and otherwise it would come and go with every new price. Each time it does, the
   * log says so, and it lasts a day at most, also over restarts. The answer decides, just as it
   * does for a new lesson: only what history confirms stays. A check does not make a lesson
   * last longer: that still goes by the paper trades it was learned from.
   */
  async recheckLessons(on = this.deps.scores?.()): Promise<void> {
    this.expireLessons();
    if (!on || this.rechecking || this.deps.now() < this.recheckAfter) return;
    const sure = (l: Lesson) => l.key.f === 'spread' || (l.check?.on === on && l.check.result === 'confirmed');
    const due = this.state.lessons.filter((l) => !this.checking.has(l.id) && (l.status === 'pending' || (l.status === 'active' && !sure(l))));
    this.rechecking = true;
    try {
      for (const l of due) {
        if (l.status === 'pending') await this.firstCheck(l);
        else if (l.status === 'active') await this.recheck(l);
      }
    } finally {
      this.rechecking = false;
    }
  }

  private async recheck(l: Lesson): Promise<void> {
    const res = await this.ask(l);
    if (l.status !== 'active') return; // it expired meanwhile
    if (!res.on) {
      this.recheckAfter = this.deps.now() + RECHECK_AFTER;
      return;
    }
    // The prices or settings changed during the check: it says nothing about those of now, and is asked again.
    if (this.deps.scores && this.deps.scores() !== res.on) return;
    this.note(l, res);
    if (res.ok) delete l.unsure;
    else this.drop(l, 'rejected', res.detail, `Checked again: ${res.detail}`);
  }

  /** Asks for a check against history. An answer without `on` means that it was not checked. */
  private async ask(l: Lesson): Promise<LessonCheck & { on?: string }> {
    const genomes = this.liveDeployments().map((d) => d.genome);
    this.checking.add(l.id);
    try {
      return await this.deps.validate(l, genomes.length ? genomes : this.state.retired.slice(0, 3).map((d) => d.genome));
    } catch (e) {
      return { ok: false, detail: `Could not check history: ${e instanceof Error ? e.message : String(e)}` };
    } finally {
      this.checking.delete(l.id);
    }
  }

  private note(l: Lesson, res: LessonCheck & { on?: string }): void {
    if (res.on) l.check = { on: res.on, at: this.deps.now(), result: res.ok ? 'confirmed' : res.refuted ? 'refuted' : 'unclear', detail: res.detail };
  }

  /** The check that decides whether a new lesson comes into force. */
  private async firstCheck(l: Lesson): Promise<void> {
    if (l.key.f === 'spread') {
      // History has no spread data: require stronger live evidence instead.
      const ok = l.t <= -2;
      this.settle(l, ok, ok ? 'Strong live evidence (history has no spread data)' : 'Not enough live evidence yet');
      return;
    }
    const res = await this.ask(l);
    this.note(l, res);
    this.settle(l, res.ok, res.detail);
  }

  private async learnInner(): Promise<void> {
    const st = this.state;
    const now = this.deps.now();
    this.expireLessons();
    const entries = st.journal.slice(-300);
    if (entries.length < 25) return;
    const keys: LessonKey[] = [
      ...SESSION_NAMES.map((_, v) => ({ f: 'session', v }) as LessonKey),
      { f: 'vol', v: 0 },
      { f: 'vol', v: 1 },
      { f: 'vol', v: 2 },
      { f: 'trend', v: false },
      { f: 'spread', v: true },
    ];
    for (const key of keys) {
      const id = lessonId(key);
      if (st.lessons.some((l) => l.id === id && (l.status === 'active' || l.status === 'pending'))) continue;
      if (st.lessons.filter((l) => l.status === 'active' || l.status === 'pending').length >= MAX_ACTIVE_LESSONS) break;
      const S = entries.filter((e) => lessonMatches(key, e.ctx)).map((e) => e.r);
      const R = entries.filter((e) => !lessonMatches(key, e.ctx)).map((e) => e.r);
      if (S.length < 8 || R.length < 8) continue;
      const m = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
      const v = (a: number[], mu: number) => a.reduce((x, y) => x + (y - mu) ** 2, 0) / (a.length - 1);
      const mS = m(S);
      const mR = m(R);
      const se = Math.sqrt(v(S, mS) / S.length + v(R, mR) / R.length) || 1e-9;
      const t = (mS - mR) / se;
      if (!(mS < -0.15 && t <= -1.5)) continue;
      const lesson: Lesson = {
        id,
        key,
        label: lessonLabel(key),
        n: S.length,
        meanR: mS,
        restMeanR: mR,
        t,
        status: 'pending',
        createdAt: now,
        detail: `Live: ${S.length} trades averaged ${mS.toFixed(2)}R vs ${mR.toFixed(2)}R otherwise`,
      };
      st.lessons = st.lessons.filter((l) => l.id !== id);
      st.lessons.unshift(lesson);
      st.lessons.length = Math.min(st.lessons.length, 20);
      this.deps.log(`AUTOPILOT suspects a pattern: ${lesson.label} (${lesson.detail}). Checking history...`, 'info');
      await this.firstCheck(lesson);
    }
  }

  private settle(l: Lesson, ok: boolean, detail: string): void {
    l.status = ok ? 'active' : 'rejected';
    l.detail = `${l.detail}. ${detail}`;
    l.createdAt = this.deps.now();
    this.deps.log(`AUTOPILOT ${ok ? 'learned' : 'rejected'}: ${l.label}. ${detail}`, ok ? 'ok' : 'info');
  }
}

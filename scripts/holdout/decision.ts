/**
 * The one decision function, for real and synthetic periods alike. Everything that decides is a
 * whole number of micro-R (BigInt); doubles appear only in displayed t-values.
 */
import { MIN_TRADES, thresholdP } from './protocol';

export const Q = 1000n;
export type Variant = 'vast' | 'variabel';
export const VARIANTS: readonly Variant[] = ['vast', 'variabel'];

/** One counted trade: a non-null financed r, converted exactly once. */
export interface TradeU {
  rule: number;
  pair: string;
  week: number;
  u: bigint;
}

/** The single conversion of a financed r to micro-R. */
export function microR(r: number): bigint {
  if (!Number.isFinite(r)) throw new RangeError('r must be finite');
  return BigInt(Math.round(r * 1e6));
}

export interface WeeklyStats {
  S: bigint;
  D0: bigint;
  V: bigint;
}

/** S, D_0 and the Newey-West V (lag 4, Bartlett weights times 5) of weekly sums. */
export function weeklyStats(x: readonly bigint[]): WeeklyStats {
  const W = BigInt(x.length);
  const S = x.reduce((a, b) => a + b, 0n);
  const d = x.map((v) => W * v - S);
  const D = [0n, 0n, 0n, 0n, 0n];
  for (let k = 0; k <= 4; k++) for (let t = k; t < d.length; t++) D[k] += d[t] * d[t - k];
  let V = 5n * D[0];
  for (let k = 1; k <= 4; k++) V += 2n * BigInt(5 - k) * D[k];
  return { S, D0: D[0], V };
}

export function ordinaryPasses(s: WeeklyStats, W: number, p: bigint): boolean {
  const w = BigInt(W);
  return s.S > 0n && s.D0 > 0n && s.S * s.S * w * (w - 1n) * Q * Q >= p * p * s.D0;
}

export function neweyWestPasses(s: WeeklyStats, W: number, p: bigint): boolean {
  const w = BigInt(W);
  return s.S > 0n && s.V > 0n && 5n * s.S * s.S * w * (w - 1n) * Q * Q >= p * p * s.V;
}

/** Displayed t-values only (Number conversions); never used for a decision. */
export function displayT(s: WeeklyStats, W: number): { t: number; tNW: number } {
  if (s.D0 === 0n) return { t: 0, tNW: 0 };
  const S = Number(s.S);
  return {
    t: S * Math.sqrt((W * (W - 1)) / Number(s.D0)),
    tNW: s.V > 0n ? S * Math.sqrt((5 * W * (W - 1)) / Number(s.V)) : 0,
  };
}

/**
 * Displayed only: the weekly mean in R with its ordinary and Newey-West standard errors in R, so
 * that t = mean / se and tNW = mean / seNW whenever D_0 > 0.
 */
export function displaySE(s: WeeklyStats, W: number): { mean: number; se: number; seNW: number } {
  return {
    mean: Number(s.S) / W / 1e6,
    se: Math.sqrt(Number(s.D0) / (W ** 3 * (W - 1))) / 1e6,
    seNW: s.V > 0n ? Math.sqrt(Number(s.V) / (5 * W ** 3 * (W - 1))) / 1e6 : 0,
  };
}

export function weeklySums(trades: readonly TradeU[], W: number, filter?: (t: TradeU) => boolean): bigint[] {
  const x: bigint[] = Array.from({ length: W }, () => 0n);
  for (const t of trades) {
    if (filter && !filter(t)) continue;
    if (!Number.isInteger(t.week) || t.week < 0 || t.week >= W) throw new RangeError(`trade outside the ${W} weeks`);
    x[t.week] += t.u;
  }
  return x;
}

/** What one variant contributes. Controls only enter through their count and sum. */
export interface VariantInput {
  eight: readonly TradeU[];
  /** The eight again, with doubled spread (only its total decides). */
  eightDouble: readonly TradeU[];
  controls: { n: number; sum: bigint };
  /** The controls with doubled spread: reported, no requirement uses them. */
  controlsDouble?: { n: number; sum: bigint };
  /** False when any required price is missing or incomplete. */
  complete: boolean;
}

export interface DecisionInput {
  W: number;
  groupT: string;
  holmT: readonly string[];
  rules: number;
  variants: Record<Variant, VariantInput>;
}

export interface VariantChecks {
  stats: WeeklyStats;
  t: number;
  tNW: number;
  mean: number;
  se: number;
  seNW: number;
  /** Whether the period can be judged at all: both trade floors and complete prices. */
  assess: { eightFloor: boolean; controlsFloor: boolean; complete: boolean };
  n8: number;
  nC: number;
  S8: bigint;
  SC: bigint;
  checks: Record<string, boolean>;
}

export interface HolmStep {
  step: number;
  rule: number;
  threshold: string;
  passed: boolean;
}

export type Outcome = 'gehaald' | 'niet gehaald' | 'niet te beoordelen';

export interface Decision {
  outcome: Outcome;
  groupT: string;
  variants: Record<Variant, VariantChecks>;
  holm: HolmStep[];
  /** Rules (indices) that passed Holm. */
  holmPassed: number[];
}

const largest = (m: Map<string | number, bigint>): bigint => {
  let best: bigint | null = null;
  for (const v of m.values()) if (best === null || v > best) best = v;
  return best ?? 0n;
};

function variantChecks(v: VariantInput, W: number, p: bigint): VariantChecks {
  const x = weeklySums(v.eight, W);
  const stats = weeklyStats(x);
  const S = stats.S;
  const half = Math.ceil(W / 2);
  const first = x.slice(0, half).reduce((a, b) => a + b, 0n);
  const second = x.slice(half).reduce((a, b) => a + b, 0n);
  let maxTrade: bigint | null = null;
  const byPair = new Map<string | number, bigint>();
  const byRule = new Map<string | number, bigint>();
  for (const t of v.eight) {
    if (maxTrade === null || t.u > maxTrade) maxTrade = t.u;
    byPair.set(t.pair, (byPair.get(t.pair) ?? 0n) + t.u);
    byRule.set(t.rule, (byRule.get(t.rule) ?? 0n) + t.u);
  }
  const doubled = v.eightDouble.reduce((a, t) => a + t.u, 0n);
  const n8 = v.eight.length;
  const { n: nC, sum: SC } = v.controls;
  const checks = {
    ordinary: ordinaryPasses(stats, W, p),
    neweyWest: neweyWestPasses(stats, W, p),
    positive: S > 0n,
    doubleSpread: doubled > 0n,
    firstHalf: first > 0n,
    secondHalf: second > 0n,
    withoutLargestTrade: S - (maxTrade ?? 0n) > 0n,
    withoutLargestPair: S - largest(byPair) > 0n,
    withoutLargestRule: S - largest(byRule) > 0n,
    beatsControls: nC > 0 && n8 > 0 && S * BigInt(nC) > SC * BigInt(n8),
  };
  const assess = { eightFloor: n8 >= MIN_TRADES, controlsFloor: nC >= MIN_TRADES, complete: v.complete };
  return { stats, ...displayT(stats, W), ...displaySE(stats, W), assess, n8, nC, S8: S, SC, checks };
}

/** Both trade floors and complete prices, in both variants. */
export const assessable = (d: Pick<Decision, 'variants'>): boolean => Object.values(d.variants).every((v) => Object.values(v.assess).every(Boolean));

/**
 * The one group predicate, for the real decision and for every calibration step: assessable, and
 * every condition passes at threshold p (only the t tests depend on p).
 */
export function groupPassesAt(d: Pick<Decision, 'variants'>, W: number, p: bigint): boolean {
  return (
    assessable(d) &&
    Object.values(d.variants).every((v) => {
      const { ordinary: _o, neweyWest: _n, ...rest } = v.checks;
      return Object.values(rest).every(Boolean) && ordinaryPasses(v.stats, W, p) && neweyWestPasses(v.stats, W, p);
    })
  );
}

/** Holm over the rules after a group pass. Ranking and every step in exact integers. */
export function holm(perRule: readonly Record<Variant, WeeklyStats>[], W: number, holmT: readonly string[]): HolmStep[] {
  const w = BigInt(W);
  const M = (s: WeeklyStats) => (5n * s.D0 > s.V ? 5n * s.D0 : s.V);
  const usable = (r: Record<Variant, WeeklyStats>) => VARIANTS.every((v) => r[v].S > 0n && r[v].D0 > 0n);
  // key fraction 5*S²*W*(W-1)/M; the weaker variant counts.
  const key = (r: Record<Variant, WeeklyStats>): [bigint, bigint] => {
    let best: [bigint, bigint] | null = null;
    for (const v of VARIANTS) {
      const f: [bigint, bigint] = [5n * r[v].S * r[v].S * w * (w - 1n), M(r[v])];
      if (best === null || f[0] * best[1] < best[0] * f[1]) best = f;
    }
    return best!;
  };
  const order = perRule
    .map((r, i) => ({ i, ok: usable(r), k: usable(r) ? key(r) : ([0n, 1n] as [bigint, bigint]) }))
    .sort((a, b) => {
      if (a.ok !== b.ok) return a.ok ? -1 : 1;
      if (!a.ok) return 0;
      const l = a.k[0] * b.k[1];
      const r = b.k[0] * a.k[1];
      return l > r ? -1 : l < r ? 1 : 0;
    });
  const steps: HolmStep[] = [];
  for (let j = 0; j < order.length; j++) {
    const { i, ok } = order[j];
    const threshold = holmT[j];
    const p = thresholdP(threshold);
    const passed = ok && VARIANTS.every((v) => 5n * perRule[i][v].S * perRule[i][v].S * w * (w - 1n) * Q * Q >= p * p * M(perRule[i][v]));
    steps.push({ step: j + 1, rule: i, threshold, passed });
    if (!passed) break;
  }
  return steps;
}

/** The complete decision of one period. */
export function decide(input: DecisionInput): Decision {
  const { W, groupT, holmT, rules } = input;
  if (!Number.isInteger(W) || W < 2) throw new RangeError('W must be a whole number of at least 2 weeks');
  if (holmT.length !== rules) throw new Error('one Holm threshold per rule');
  const p = thresholdP(groupT);
  const variants = {
    vast: variantChecks(input.variants.vast, W, p),
    variabel: variantChecks(input.variants.variabel, W, p),
  };
  if (!assessable({ variants })) return { outcome: 'niet te beoordelen', groupT, variants, holm: [], holmPassed: [] };
  if (!groupPassesAt({ variants }, W, p)) return { outcome: 'niet gehaald', groupT, variants, holm: [], holmPassed: [] };
  const perRule = Array.from({ length: rules }, (_, i) => ({
    vast: weeklyStats(weeklySums(input.variants.vast.eight, W, (t) => t.rule === i)),
    variabel: weeklyStats(weeklySums(input.variants.variabel.eight, W, (t) => t.rule === i)),
  }));
  const steps = holm(perRule, W, holmT);
  return { outcome: 'gehaald', groupT, variants, holm: steps, holmPassed: steps.filter((s) => s.passed).map((s) => s.rule) };
}

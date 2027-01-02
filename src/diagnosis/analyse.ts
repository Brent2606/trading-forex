import { luckBar } from '../core/evidence';
import { SESSION_NAMES, sessionBucket } from '../core/genome';
import { tradingDayKey } from '../core/time';
import { isRecord } from '../core/record';
import { REASONS, type ReasonCode, type ResultRecord } from '../memory/types';

/**
 * Failure analysis of one strategy test (PAPER research only). It reads synthetic or recorded trade results, never
 * prices, and places no order. Every decision (verdict, reasons, border) is made on whole micro-R units with exact
 * integer and BigInt arithmetic; the doubles it returns are for display only.
 */

/** How the statistics cluster trades: by UTC day, or by FX trading week (from Sunday 17:00 New York). */
export type Cluster = 'day' | 'week';

export type Segment = 'selection' | 'test';

export interface Trade {
  time: number;
  symbol: string;
  segment: Segment;
  rBefore: number;
  rAfter: number;
  regime: string | null;
}

export interface Input {
  tries: number;
  targetR: number;
  checksFailed: boolean;
  trades: Trade[];
}

export type InputErrorCode = 'not-object' | 'unknown-field' | 'missing-field' | 'bad-type' | 'bad-value';
export interface InputError {
  code: InputErrorCode;
  field?: string;
  index?: number;
}
export type ParseResult = { ok: true; input: Input } | { ok: false; error: InputError };

const TOP_KEYS: ReadonlySet<string> = new Set(['tries', 'targetR', 'checksFailed', 'trades']);
const TRADE_KEYS: ReadonlySet<string> = new Set(['time', 'symbol', 'segment', 'rBefore', 'rAfter', 'regime']);
const MAX_TRIES = 1_000_000_000;
const MAX_TRADES = 1_000_000;
const MAX_TIME = 4_102_444_799_999;
const SYMBOL = /^[A-Z0-9]{3,12}$/;
const REGIME = /^[a-z]{1,20}(-[a-z]{1,20})?$/;
const DAY = 86_400_000;
const UNIT = 1e6;
const MIN_TRADES = 30;
/** Ruling out the target needs at least this many clusters and the three concentration limits below. */
const MIN_GROUPS = 25;
/** n² ≥ 15 × Σ clusterCount²: enough effective clusters by count. */
const COUNT_SPREAD = 15;
/** M × G ≤ 5 × n: no cluster holds more than five times the average count. */
const MAX_SHARE = 5;
/** Q² ≥ 5 × Σx⁴: the spread is not carried by a few clusters. */
const SPREAD_SHARE = 5;

class Stop {
  constructor(readonly error: InputError) {}
}

function fail(code: InputErrorCode, field?: string, index?: number): never {
  const error: InputError = { code };
  if (field !== undefined) error.field = field;
  if (index !== undefined) error.index = index;
  throw new Stop(error);
}

const hasUnknown = (o: Record<string, unknown>, keys: ReadonlySet<string>) => Reflect.ownKeys(o).some((k) => typeof k !== 'string' || !keys.has(k));

function own(o: Record<string, unknown>, key: string, field: string, index?: number): unknown {
  if (!Object.hasOwn(o, key)) fail('missing-field', field, index);
  return o[key];
}

/** A JSON number within [min, max] (an integer when `int`); -0 becomes 0. */
function num(v: unknown, field: string, min: number, max: number, int: boolean, index?: number): number {
  if (typeof v !== 'number') fail('bad-type', field, index);
  if (!Number.isFinite(v) || (int && !Number.isInteger(v)) || v < min || v > max) fail('bad-value', field, index);
  return v === 0 ? 0 : v;
}

function str(v: unknown, field: string, index?: number): string {
  if (typeof v !== 'string') fail('bad-type', field, index);
  return v;
}

function trade(v: unknown, index: number): Trade {
  if (!isRecord(v)) fail('bad-type', 'trades', index);
  if (hasUnknown(v, TRADE_KEYS)) fail('unknown-field', 'trades', index);
  const time = num(own(v, 'time', 'trades.time', index), 'trades.time', 0, MAX_TIME, true, index);
  const symbol = str(own(v, 'symbol', 'trades.symbol', index), 'trades.symbol', index);
  if (!SYMBOL.test(symbol)) fail('bad-value', 'trades.symbol', index);
  const segment = str(own(v, 'segment', 'trades.segment', index), 'trades.segment', index);
  if (segment !== 'selection' && segment !== 'test') fail('bad-value', 'trades.segment', index);
  const rBefore = num(own(v, 'rBefore', 'trades.rBefore', index), 'trades.rBefore', -1000, 1000, false, index);
  const rAfter = num(own(v, 'rAfter', 'trades.rAfter', index), 'trades.rAfter', -1000, 1000, false, index);
  const rawRegime = own(v, 'regime', 'trades.regime', index);
  const regime = rawRegime === null ? null : str(rawRegime, 'trades.regime', index);
  if (regime !== null && !REGIME.test(regime)) fail('bad-value', 'trades.regime', index);
  return { time, symbol, segment, rBefore, rAfter, regime };
}

/** Checks any value JSON.parse can return; the first problem found, in schema order, is the answer. */
export function parseInput(value: unknown): ParseResult {
  try {
    if (!isRecord(value)) fail('not-object');
    if (hasUnknown(value, TOP_KEYS)) fail('unknown-field');
    const tries = num(own(value, 'tries', 'tries'), 'tries', 1, MAX_TRIES, true);
    const targetR = num(own(value, 'targetR', 'targetR'), 'targetR', 0.001, 1000, false);
    const checksFailed = own(value, 'checksFailed', 'checksFailed');
    if (typeof checksFailed !== 'boolean') fail('bad-type', 'checksFailed');
    const list = own(value, 'trades', 'trades');
    if (!Array.isArray(list)) fail('bad-type', 'trades');
    if (list.length > MAX_TRADES) fail('bad-value', 'trades');
    const trades: Trade[] = [];
    for (let i = 0; i < list.length; i++) trades.push(trade(list[i], i));
    return { ok: true, input: { tries, targetR, checksFailed, trades } };
  } catch (e) {
    if (e instanceof Stop) return { ok: false, error: e.error };
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Exact statistics
// ---------------------------------------------------------------------------

/**
 * Exact sums of one series in micro-R: count n, sum S, populated clusters G (UTC days or trading weeks), the
 * clustered spread Q = Σx² with x = n × clusterSum − clusterCount × S, C = Σ clusterCount², the largest cluster
 * count M and F = Σx⁴.
 */
interface Exact {
  n: number;
  S: number;
  G: number;
  Q: bigint;
  C: bigint;
  M: number;
  F: bigint;
}

export interface Stat {
  meanR: number | null;
  se: number | null;
  t: number | null;
}

const units = (r: number) => Math.round(r * UNIT);

function exact(items: readonly { time: number; u: number }[], cluster: Cluster): Exact {
  let S = 0;
  const days = new Map<number, { s: number; c: number }>();
  for (const { time, u } of items) {
    S += u;
    // Trading day 4 is a Monday, so a week runs from Sunday 17:00 New York, daylight saving included.
    const d = cluster === 'day' ? Math.floor(time / DAY) : Math.floor((tradingDayKey(time) - 4) / 7);
    const g = days.get(d);
    if (g) {
      g.s += u;
      g.c += 1;
    } else days.set(d, { s: u, c: 1 });
  }
  const n = items.length;
  const bn = BigInt(n);
  const bS = BigInt(S);
  let Q = 0n;
  let C = 0n;
  let M = 0;
  let F = 0n;
  for (const g of days.values()) {
    const x = bn * BigInt(g.s) - BigInt(g.c) * bS;
    const x2 = x * x;
    Q += x2;
    F += x2 * x2;
    C += BigInt(g.c) * BigInt(g.c);
    if (g.c > M) M = g.c;
  }
  return { n, S, G: days.size, Q, C, M, F };
}

const computable = (e: Exact) => e.n > 0 && e.G >= 2 && e.Q > 0n;

function stat(e: Exact): Stat {
  const meanR = e.n === 0 ? null : e.S / e.n / UNIT;
  if (!computable(e) || meanR === null) return { meanR, se: null, t: null };
  const se = Math.sqrt(Number(BigInt(e.G) * e.Q) / (e.G - 1)) / e.n / e.n / UNIT;
  return { meanR, se, t: meanR / se };
}

/** The sign of t - q/r for a computable series and a positive threshold q/r, decided exactly. */
function cmpT(e: Exact, q: bigint, r: bigint): -1 | 0 | 1 {
  if (e.S <= 0) return -1;
  const S = BigInt(e.S);
  const n = BigInt(e.n);
  const left = S * S * n * n * (BigInt(e.G) - 1n) * r * r;
  const right = q * q * BigInt(e.G) * e.Q;
  return left > right ? 1 : left < right ? -1 : 0;
}

/**
 * The exact order of the after-cost t of two trade lists (time and rAfter only; the segment is ignored): -1 when a's t
 * is lower, 0 when equal, 1 when higher. A list without a computable t ranks below any computable one and ties
 * another such list. Decided by the sign of S, then by S² n² (G − 1) / (G Q) through BigInt cross products.
 */
export function compareT(a: readonly Trade[], b: readonly Trade[], cluster: Cluster = 'day'): -1 | 0 | 1 {
  const ea = exact(a.map((x) => ({ time: x.time, u: units(x.rAfter) })), cluster);
  const eb = exact(b.map((x) => ({ time: x.time, u: units(x.rAfter) })), cluster);
  const okA = computable(ea);
  const okB = computable(eb);
  if (!okA || !okB) return okA === okB ? 0 : okA ? 1 : -1;
  const sa = Math.sign(ea.S);
  const sb = Math.sign(eb.S);
  if (sa !== sb) return sa > sb ? 1 : -1;
  if (sa === 0) return 0;
  const square = (e: Exact) => BigInt(e.S) * BigInt(e.S) * BigInt(e.n) * BigInt(e.n) * (BigInt(e.G) - 1n);
  const left = square(ea) * BigInt(eb.G) * eb.Q;
  const right = square(eb) * BigInt(ea.G) * ea.Q;
  const magnitude = left > right ? 1 : left < right ? -1 : 0;
  // 0 - magnitude, never -magnitude: equal negatives give 0, not -0.
  return (sa > 0 ? magnitude : 0 - magnitude) as -1 | 0 | 1;
}

/** Whether a test part of a given length can be long enough for its target, projected from the trades seen before it. */
export interface Outlook {
  canShow: 'yes' | 'no' | 'unknown';
  /**
   * For yes: none. For no: the limits the test part falls short of. For unknown: why nothing can be said ('trades':
   * fewer than 30 seen; 'spread': no computable spread). Always in the order trades, spread.
   */
  short: ('trades' | 'spread')[];
  seenCount: number;
  /** The trades expected in the test part at the pace seen, rounded down; null for unknown. */
  expectedTrades: number | null;
  /** The fewest whole days of test part for which the answer is yes; null for unknown. */
  neededDays: number | null;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/**
 * A whole number of at least 0 as a double, never rounded to the favourable side: down gives the largest double of at
 * most x, up the smallest of at least x. Below 2^53 that is x itself.
 */
function toDouble(x: bigint, dir: 'down' | 'up'): number {
  const d = Number(x);
  if (!Number.isFinite(d)) return dir === 'down' ? Number.MAX_VALUE : d;
  const off = BigInt(d) - x;
  if ((dir === 'down' && off <= 0n) || (dir === 'up' && off >= 0n)) return d;
  // Number(x) is the nearest double, so the one wanted is its neighbour; d > 0 here, so a step of the bits is one ulp.
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, d);
  view.setBigUint64(0, view.getBigUint64(0) + (dir === 'up' ? 1n : -1n));
  return view.getFloat64(0);
}

/**
 * Whether a test part of `testMs` milliseconds, at the pace and spread of the `seen` trades over `seenMs`, would hold at
 * least 30 trades and 2.8 standard errors of its mean after costs of at most `targetR`. Results and target are whole
 * micro-R, as in analyse; the decision is made on whole numbers only. Predicts no verdict: the mean plays no part.
 */
export function outlook(seen: readonly Pick<Trade, 'time' | 'rAfter'>[], seenMs: number, testMs: number, targetR: number, cluster: Cluster = 'day'): Outlook {
  // Every whole double is exact as a BigInt, also beyond 2^53, so whole durations of any size are taken as they are.
  if (!Number.isInteger(seenMs) || seenMs <= 0 || !Number.isInteger(testMs) || testMs < 0 || !Number.isFinite(targetR)) {
    throw new RangeError('outlook: whole positive seenMs, whole testMs of at least 0 and a finite target are needed');
  }
  const e = exact(seen.map((x) => ({ time: x.time, u: units(x.rAfter) })), cluster);
  const unknown: ('trades' | 'spread')[] = [];
  if (e.n < MIN_TRADES) unknown.push('trades');
  if (!computable(e)) unknown.push('spread');
  if (unknown.length > 0) return { canShow: 'unknown', short: unknown, seenCount: e.n, expectedTrades: null, neededDays: null };
  const n = BigInt(e.n);
  const G = BigInt(e.G);
  const Q = e.Q;
  const T = BigInt(units(targetR));
  const B = BigInt(seenMs);
  const A = BigInt(testMs);
  const forTrades = ceilDiv(BigInt(MIN_TRADES) * B, n);
  const short: ('trades' | 'spread')[] = [];
  if (A < forTrades) short.push('trades');
  // A target of at most zero can never be met by a spread that is computable (Q > 0).
  const forSpread = T > 0n ? ceilDiv(784n * G * Q * B, 100n * T * T * (G - 1n) * n * n * n * n) : null;
  if (forSpread === null || A < forSpread) short.push('spread');
  const needed = forSpread === null ? null : forSpread > forTrades ? forSpread : forTrades;
  return {
    canShow: short.length === 0 ? 'yes' : 'no',
    short,
    seenCount: e.n,
    expectedTrades: toDouble((n * A) / B, 'down'),
    neededDays: needed === null ? null : toDouble(ceilDiv(needed, BigInt(DAY)), 'up'),
  };
}

/** A positive finite double as exactly q / r with whole q and r (r a power of two when the value has a fraction). */
export function dyadic(x: number): { q: bigint; r: bigint } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  const bits = view.getBigUint64(0);
  const e = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  const M = e === 0 ? frac : frac | (1n << 52n);
  const shift = (e === 0 ? 1 : e) - 1075;
  return shift >= 0 ? { q: M << BigInt(shift), r: 1n } : { q: M, r: 1n << BigInt(-shift) };
}

// ---------------------------------------------------------------------------
// Breakdowns
// ---------------------------------------------------------------------------

export interface Row {
  /** The UTC year (a number), symbol, regime or session. */
  name: string | number;
  count: number;
  meanBeforeR: number;
  meanAfterR: number;
  meanCostR: number;
  sumAfterR: number;
  /** This row's part of the summed negative rows (0..1), null unless its after-cost sum is negative. */
  lossShare: number | null;
}

export interface Breakdowns {
  year: Row[];
  symbol: Row[];
  regime: Row[];
  session: Row[];
}

interface Acc {
  name: string | number;
  count: number;
  before: number;
  after: number;
}

type Unit = { time: number; symbol: string; regime: string | null; b: number; a: number };

function group(items: readonly Unit[], key: (x: Unit) => string | number): Acc[] {
  const map = new Map<string | number, Acc>();
  for (const x of items) {
    const k = key(x);
    const acc = map.get(k) ?? { name: k, count: 0, before: 0, after: 0 };
    acc.count += 1;
    acc.before += x.b;
    acc.after += x.a;
    map.set(k, acc);
  }
  return [...map.values()];
}

function rows(accs: Acc[]): Row[] {
  let negative = 0;
  for (const a of accs) if (a.after < 0) negative += a.after;
  return accs.map((a) => ({
    name: a.name,
    count: a.count,
    meanBeforeR: a.before / a.count / UNIT,
    meanAfterR: a.after / a.count / UNIT,
    meanCostR: (a.before - a.after) / a.count / UNIT,
    sumAfterR: a.after / UNIT,
    lossShare: a.after < 0 ? a.after / negative : null,
  }));
}

const byLoss = (x: Acc, y: Acc) => (x.after !== y.after ? (x.after < y.after ? -1 : 1) : x.name < y.name ? -1 : x.name > y.name ? 1 : 0);

function breakdowns(items: readonly Unit[]): Breakdowns {
  const year = group(items, (x) => new Date(x.time).getUTCFullYear()).sort((x, y) => (x.name as number) - (y.name as number));
  const symbol = group(items, (x) => x.symbol).sort(byLoss);
  const regime = group(items, (x) => x.regime ?? 'unknown').sort(byLoss);
  const sessions = group(items, (x) => SESSION_NAMES[sessionBucket(x.time)]);
  const session = SESSION_NAMES.flatMap((s) => sessions.filter((a) => a.name === s));
  return { year: rows(year), symbol: rows(symbol), regime: rows(regime), session: rows(session) };
}

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------

export interface Analysis {
  verdict: 'passed' | 'failed';
  primary: ReasonCode | null;
  /** Every reason, in REASONS order: none for a pass, one, or two for a two-reason border case. */
  reasons: ReasonCode[];
  border: boolean;
  /** The after-cost test rules out the target: its mean lies more than 1.96 SE below it, on enough even clusters. */
  targetExcluded: boolean;
  targetR: number;
  checksFailed: boolean;
  tries: number;
  testCount: number;
  selectionCount: number;
  testBefore: Stat;
  testAfter: Stat;
  selectionAfter: Stat;
  selectionT: number | null;
  luckBar: number;
  minDetectableR: number | null;
  secondHalfMeanR: number | null;
  breakdowns: Breakdowns;
}

const ORDER: readonly ReasonCode[] = REASONS.map((r) => r.code);

/** Analyses one test; the statistics cluster by UTC day unless `cluster` is 'week'. */
export function analyse(input: Input, cluster: Cluster = 'day'): Analysis {
  const T = units(input.targetR);
  const test: Unit[] = [];
  const selection: { time: number; u: number }[] = [];
  for (const t of input.trades) {
    const b = units(t.rBefore);
    const a = units(t.rAfter);
    if (t.segment === 'test') test.push({ time: t.time, symbol: t.symbol, regime: t.regime, b, a });
    else selection.push({ time: t.time, u: a });
  }
  const before = exact(test.map((x) => ({ time: x.time, u: x.b })), cluster);
  const after = exact(test.map((x) => ({ time: x.time, u: x.a })), cluster);
  const sel = exact(selection, cluster);

  // Chronological halves; Array.prototype.sort is stable, so equal times keep their input order.
  const sorted = [...test].sort((x, y) => x.time - y.time);
  const late = sorted.slice(Math.ceil(sorted.length / 2));
  let lateSum = 0;
  for (const x of late) lateSum += x.a;

  const n = BigInt(after.n);
  const bT = BigInt(T);
  const afterOk = computable(after);
  const beforeOk = computable(before);
  const selOk = computable(sel);
  const meanAtTarget = BigInt(after.S) >= n * bT;
  const mdrAbove = afterOk && 784n * BigInt(after.G) * after.Q > 100n * bT * bT * (BigInt(after.G) - 1n) * n * n * n * n;
  const bar = luckBar(input.tries);
  const { q: barQ, r: barR } = dyadic(bar);
  const selLuck = input.tries > 1 && selOk && cmpT(sel, barQ, barR) <= 0;
  const afterVs = (q: bigint, r: bigint) => (afterOk ? cmpT(after, q, r) : null);
  const beforeVs = (q: bigint, r: bigint) => (beforeOk ? cmpT(before, q, r) : null);
  const a2 = afterVs(2n, 1n);
  const a6 = afterVs(6n, 1n);
  const a17 = afterVs(17n, 10n);
  const b2 = beforeVs(2n, 1n);
  const b17 = beforeVs(17n, 10n);
  const b23 = beforeVs(23n, 10n);

  const passed =
    !input.checksFailed && a2 !== null && a6 !== null && a2 >= 0 && a6 <= 0 && meanAtTarget && after.n >= MIN_TRADES && lateSum > 0;

  // The target is ruled out when T − mean > 1.96 SE with 1.96 = 49/25, squared: 625 D² n² (G − 1) > 2401 G Q for
  // D = n T − S > 0, and only on enough clusters that are not concentrated by count or by spread. A pass has D ≤ 0.
  const D = n * bT - BigInt(after.S);
  const bG = BigInt(after.G);
  const targetExcluded =
    after.n >= MIN_TRADES &&
    after.G >= MIN_GROUPS &&
    n * n >= BigInt(COUNT_SPREAD) * after.C &&
    BigInt(after.M) * bG <= BigInt(MAX_SHARE) * n &&
    after.Q * after.Q >= BigInt(SPREAD_SHARE) * after.F &&
    afterOk &&
    D > 0n &&
    625n * D * D * n * n * (bG - 1n) > 2401n * bG * after.Q;

  let primary: ReasonCode | null = null;
  let second: ReasonCode | null = null;
  if (!passed) {
    if (input.checksFailed || (a6 !== null && a6 > 0)) primary = 'measurement-error';
    else if (!targetExcluded && (after.n < MIN_TRADES || !afterOk || mdrAbove)) primary = 'too-little-evidence';
    else if (b2 !== null && b2 >= 0 && a2 !== null && a2 < 0) primary = 'signal-below-costs';
    else if (selLuck) primary = 'selection-luck';
    else if (b2 === null || b2 < 0) primary = 'no-signal-before-costs';
    else if (lateSum <= 0) primary = 'not-persistent';
    else primary = 'real-but-thin';

    if (primary === 'no-signal-before-costs' && b17 !== null && b17 >= 0 && b2 !== null && b2 < 0 && a2 !== null && a2 < 0) second = 'signal-below-costs';
    else if (primary === 'signal-below-costs' && b2 !== null && b2 >= 0 && b23 !== null && b23 <= 0) second = 'no-signal-before-costs';
    else if (primary === 'signal-below-costs' && a17 !== null && a17 >= 0 && a2 !== null && a2 < 0) second = 'real-but-thin';
  }
  const reasons = ORDER.filter((c) => c === primary || c === second);
  const testAfter = stat(after);
  const selectionAfter = stat(sel);
  return {
    verdict: passed ? 'passed' : 'failed',
    primary,
    reasons,
    // Luck or no signal closes a direction only when the test ruled out the target; otherwise it is a border case.
    border: second !== null || (!targetExcluded && (primary === 'selection-luck' || primary === 'no-signal-before-costs')),
    targetExcluded,
    targetR: T / UNIT,
    checksFailed: input.checksFailed,
    tries: input.tries,
    testCount: after.n,
    selectionCount: sel.n,
    testBefore: stat(before),
    testAfter,
    selectionAfter,
    selectionT: selectionAfter.t,
    luckBar: bar,
    minDetectableR: testAfter.se === null ? null : 2.8 * testAfter.se,
    secondHalfMeanR: late.length === 0 ? null : lateSum / late.length / UNIT,
    breakdowns: breakdowns(test),
  };
}

/** The research-memory result for an analysis; the caller still validates it with the W-12 validator. */
export function toResultRecord(analysis: Analysis, ids: { id: string; test: string; at: string }): ResultRecord {
  return {
    kind: 'result',
    id: ids.id,
    at: ids.at,
    test: ids.test,
    outcome: analysis.verdict,
    reasons: [...analysis.reasons],
    border: analysis.border,
    metrics: {
      trades: analysis.testCount,
      beforeCosts: { meanR: analysis.testBefore.meanR, t: analysis.testBefore.t },
      afterCosts: { meanR: analysis.testAfter.meanR, t: analysis.testAfter.t },
      minDetectableR: analysis.minDetectableR,
    },
    note: null,
  };
}

/**
 * W-16B: one round of the learning cycle on a written research plan (PAPER research only, invented prices in tests).
 * The plan's variants are chosen on the bars before its split alone, only the chosen one runs on the whole period,
 * and its test part is diagnosed after costs. Pure and in memory: nothing here reads a file, an argument, the
 * environment, the network or the clock, and nothing is appended. A refusal is a code and nothing else.
 */
import { rolloverSessionSpreadMult, runBacktest, type BacktestConfig, type BacktestResult, type BtExitReason, type BtTrade } from '../../src/core/backtest';
import type { Candle } from '../../src/core/candles';
import type { TradeFinancing } from '../../src/core/financing';
import { normalize, similarSignal, type Genome } from '../../src/core/genome';
import { LOT_UNITS } from '../../src/core/instruments';
import { convFn, type QuoteConv } from '../../src/core/lab';
import { analyse, compareT, outlook, toResultRecord, type Analysis, type Outlook, type Trade } from '../../src/diagnosis/analyse';
import { fixed } from '../../src/diagnosis/report';
import { compareText, directionKey, directionStates, LAST_CYCLE_DAY } from '../../src/generate/rules';
import { genomeFingerprint } from '../../src/memory/fingerprint';
import { checkNext } from '../../src/memory/store';
import type { Memory, ResultRecord, StrategyRecord, TestRecord } from '../../src/memory/types';
import { runPair, type PairMeta } from '../holdout/backtest';
import { microR } from '../holdout/decision';
import { sha256, TEST_COSTS } from '../holdout/protocol';
import { checkPeriod, parsePrices, periodOf, type CycleInput, type InputCode, type PeriodCode } from './input';

export type PlanCode =
  | 'test-unknown'
  | 'test-withdrawn'
  | 'test-retrospective'
  | 'test-unseen'
  | 'test-has-result'
  | 'test-without-judge'
  | 'timescale'
  | 'strategies'
  | 'period-after-limit'
  | 'already-seen';
export type RunCode = 'account-out-of-range' | 'trade-without-r';
export type CycleCode = PlanCode | 'input-hash' | InputCode | 'input-kind' | PeriodCode | RunCode;
export type Refused = { ok: false; code: CycleCode };

/** The most variants one cycle runs. */
export const MAX_VARIANTS = 8;
/** Eligible variants have at least this many selection trades. */
export const MIN_SELECTION_TRADES = 30;
/** The start balance of every run: large enough that a long losing rule keeps its full trade size. */
export const START_BALANCE = 1e100;
export const MIN_EQUITY = 1e20;
export const MAX_EQUITY = 1e200;
export const MAX_ABS_R = 1000;
export const MAX_ABS_BEFORE_MICRO = 1_000_000_000n;
export const FALLBACK_TEXT = 'No variant had both at least 30 selection trades and a computable weekly t.';
export const EXITS: readonly BtExitReason[] = ['sl', 'tp', 'signal', 'end'];

const MICRO = 1e6;

export interface CostParts {
  after: bigint;
  spread: bigint;
  commission: bigint;
  swap: bigint;
  /** after + spread + commission + swap, exactly. */
  before: bigint;
}

export interface CycleTrade extends CostParts {
  symbol: string;
  side: 'buy' | 'sell';
  reason: BtExitReason;
  segment: 'selection' | 'test';
  /** Opening time of the signal bar candles[entryIdx - 1]. */
  signalT: number;
  entryT: number;
  exitT: number;
}

export interface VariantSelection {
  id: string;
  count: number;
  meanAfterR: number | null;
  t: number | null;
  eligible: boolean;
  trades: CycleTrade[];
}

export interface CycleSummary {
  exits: Record<BtExitReason, { count: number; sumAfter: bigint }>;
  meanCosts: { spread: number | null; commission: number | null; swap: number | null };
  losersWonBefore: number;
  across: number;
}

export interface CycleResult {
  ok: true;
  testId: string;
  invented: boolean;
  market: string;
  from: string;
  to: string;
  testFrom: string;
  start: number;
  split: number;
  end: number;
  pairs: string[];
  tries: number;
  inputSha256: string;
  chosen: string;
  fallback: boolean;
  /** Every variant in code-unit order of its ID, with its selection trades only. */
  selection: VariantSelection[];
  /** The chosen variant's trades with a signal bar at or after the split. */
  testTrades: CycleTrade[];
  analysis: Analysis;
  summary: CycleSummary;
  note: string;
}

/** Every value finite and within [1e20, 1e200]. */
export function equityInRange(values: ArrayLike<number>): boolean {
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v) || v < MIN_EQUITY || v > MAX_EQUITY) return false;
  }
  return true;
}

class OutOfRange {}

/** runBacktest, refused before any financing when its equity leaves the range. */
function guarded(cfg: BacktestConfig): BacktestResult {
  const res = runBacktest(cfg);
  if (!equityInRange(res.equity)) throw new OutOfRange();
  return res;
}

/**
 * The costs of one trade in whole micro-R, or null when its financed r is missing, not finite or beyond ±1000 R, or
 * its value before costs beyond ±1,000,000,000 micro-R. Positive swap is a cost, negative a credit. Stop slippage is
 * part of the result after costs and is never added back.
 */
export function tradeCosts(trade: BtTrade, fin: TradeFinancing, candles: readonly Candle[], pair: { spreadPips: number; pip: number; conv: QuoteConv }): CostParts | null {
  if (fin.r === null || !Number.isFinite(fin.r) || Math.abs(fin.r) > MAX_ABS_R) return null;
  const q = convFn(pair.conv)(trade.exit);
  const risk = trade.risk;
  const t = trade.side === 'buy' ? candles[trade.entryIdx].t : candles[trade.exitIdx].t;
  let parts: Omit<CostParts, 'before'>;
  try {
    parts = {
      after: microR(fin.r),
      spread: microR((pair.spreadPips * rolloverSessionSpreadMult(t) * pair.pip * trade.units * q) / risk),
      commission: microR((2 * ((TEST_COSTS.commissionPerLot / LOT_UNITS) * trade.units)) / risk),
      swap: microR(fin.financing / risk),
    };
  } catch {
    return null;
  }
  const before = parts.after + parts.spread + parts.commission + parts.swap;
  if (before > MAX_ABS_BEFORE_MICRO || before < -MAX_ABS_BEFORE_MICRO) return null;
  return { ...parts, before };
}

export const toDiagnosis = (t: CycleTrade): Trade => ({ time: t.signalT, symbol: t.symbol, segment: t.segment, rBefore: Number(t.before) / MICRO, rAfter: Number(t.after) / MICRO, regime: null });

const strategyOf = (memory: Memory, id: string): StrategyRecord | undefined => {
  const r = memory.byId.get(id);
  return r !== undefined && r.kind === 'strategy' ? r : undefined;
};

/** The first problem of the plan, from the memory alone, or null. */
export function planProblem(memory: Memory, testId: string): PlanCode | null {
  const test = memory.byId.get(testId);
  if (test === undefined || test.kind !== 'test') return 'test-unknown';
  if (memory.withdrawn.has(testId)) return 'test-withdrawn';
  if (test.retrospective) return 'test-retrospective';
  if (test.data.unseen) return 'test-unseen';
  if (memory.resultByTest.has(testId)) return 'test-has-result';
  if (test.judge === undefined) return 'test-without-judge';
  if (test.direction.timescale !== 'hour') return 'timescale';
  const ids = test.strategies;
  if (ids.length < 1 || ids.length > MAX_VARIANTS || ids.length > test.tries) return 'strategies';
  const genomes: Genome[] = [];
  for (const id of ids) {
    const s = strategyOf(memory, id);
    if (s === undefined || memory.withdrawn.has(id) || s.genome === null) return 'strategies';
    // The validated ID is the fingerprint of the genome as written: equal to that of its normalized form only when
    // the rule needs no change. An invalid rule is refused, never silently normalized.
    if (genomeFingerprint(normalize(s.genome)) !== s.id || s.genome.strategy !== test.direction.info) return 'strategies';
    genomes.push(s.genome);
  }
  if (test.data.to > LAST_CYCLE_DAY) return 'period-after-limit';
  for (const r of memory.records) {
    if (r === test) break;
    if (r.kind !== 'test' || r.data.synthetic) continue;
    if (!(r.data.from <= test.data.to && test.data.from <= r.data.to)) continue;
    for (const earlier of r.strategies) {
      if (ids.includes(earlier)) return 'already-seen';
      const g = strategyOf(memory, earlier)?.genome ?? null;
      if (g !== null && genomes.some((own) => similarSignal(g, own))) return 'already-seen';
    }
  }
  return null;
}

type PairRunResult = { ok: true; trades: CycleTrade[]; across: number } | { ok: false; code: RunCode };

/** One variant on every pair in input order: the bars before the split for selection, all bars for the full run. */
function runVariant(genome: Genome, pairs: readonly { symbol: string; pip: number; spreadPips: number; rates: { longPipsPerNight: number; shortPipsPerNight: number }; candles: Candle[] }[], conv: readonly QuoteConv[], start: number, split: number, part: 'selection' | 'test'): PairRunResult {
  const trades: CycleTrade[] = [];
  let across = 0;
  for (let k = 0; k < pairs.length; k++) {
    const p = pairs[k];
    const candles = part === 'selection' ? p.candles.filter((c) => c.t < split) : p.candles;
    const meta: PairMeta = { symbol: p.symbol, pip: p.pip, spreadPips: p.spreadPips, conv: conv[k] };
    let pr: ReturnType<typeof runPair>;
    try {
      pr = runPair(genome, candles, meta, { ...TEST_COSTS, startBalance: START_BALANCE }, { start }, 'variabel', p.rates, guarded);
    } catch (e) {
      if (e instanceof OutOfRange) return { ok: false, code: 'account-out-of-range' };
      throw e;
    }
    for (let i = 0; i < pr.trades.length; i++) {
      const tr = pr.trades[i];
      const signalT = candles[tr.entryIdx - 1].t;
      const exitT = candles[tr.exitIdx].t;
      if (part === 'selection') {
        if (tr.reason === 'end') continue;
      } else if (signalT < split) {
        if (exitT >= split) across++;
        continue;
      }
      const costs = tradeCosts(tr, pr.fin[i], candles, meta);
      if (costs === null) return { ok: false, code: 'trade-without-r' };
      trades.push({ symbol: p.symbol, side: tr.side, reason: tr.reason, segment: part, signalT, entryT: candles[tr.entryIdx].t, exitT, ...costs });
    }
  }
  return { ok: true, trades, across };
}

/** At least 30 selection trades and a computable weekly t after costs. */
export const isEligible = (trades: readonly Trade[]): boolean => trades.length >= MIN_SELECTION_TRADES && compareT(trades, [], 'week') === 1;

/**
 * The index of the eligible variant with the highest weekly t after costs, decided exactly; on a tie the smallest ID
 * in code-unit order. Without an eligible variant the smallest ID of all, as a fallback.
 */
export function chooseVariant(variants: readonly { id: string; trades: readonly Trade[] }[]): { index: number; fallback: boolean } {
  let best = -1;
  for (let i = 0; i < variants.length; i++) {
    if (!isEligible(variants[i].trades)) continue;
    const c = best < 0 ? 1 : compareT(variants[i].trades, variants[best].trades, 'week');
    if (c === 1 || (c === 0 && compareText(variants[i].id, variants[best].id) < 0)) best = i;
  }
  if (best >= 0) return { index: best, fallback: false };
  let first = 0;
  for (let i = 1; i < variants.length; i++) if (compareText(variants[i].id, variants[first].id) < 0) first = i;
  return { index: first, fallback: true };
}

const r4 = (micro: bigint) => fixed(Number(micro) / MICRO, 4);
const mean = (sum: bigint, n: number) => (n === 0 ? null : Number(sum) / n / MICRO);
const meanText = (x: number | null) => (x === null ? '–' : fixed(x, 4));

/** Exit counts and sums, mean costs and losers of the chosen test trades. */
export function summarize(test: readonly CycleTrade[], across: number): CycleSummary {
  const exits = { sl: { count: 0, sumAfter: 0n }, tp: { count: 0, sumAfter: 0n }, signal: { count: 0, sumAfter: 0n }, end: { count: 0, sumAfter: 0n } };
  let spread = 0n;
  let commission = 0n;
  let swap = 0n;
  let losersWonBefore = 0;
  for (const t of test) {
    exits[t.reason].count++;
    exits[t.reason].sumAfter += t.after;
    spread += t.spread;
    commission += t.commission;
    swap += t.swap;
    if (t.after < 0n && t.before > 0n) losersWonBefore++;
  }
  const n = test.length;
  return { exits, meanCosts: { spread: mean(spread, n), commission: mean(commission, n), swap: mean(swap, n) }, losersWonBefore, across };
}

export function noteOf(chosen: string, inputSha256: string, s: CycleSummary): string {
  const exits = EXITS.map((e) => `${e} ${s.exits[e].count} ${r4(s.exits[e].sumAfter)} R`).join(', ');
  const m = s.meanCosts;
  return (
    `Chosen ${chosen}. Input ${inputSha256.slice(0, 12)}. Exits: ${exits}. ` +
    `Mean costs: spread ${meanText(m.spread)} R, commission ${meanText(m.commission)} R, swap ${meanText(m.swap)} R. ` +
    `Losers that won before costs: ${s.losersWonBefore}. Across the split: ${s.across}.`
  );
}

/**
 * Runs the plan of test `testId` on the price input `bytes`: the checks of the plan, the hash, the input and its
 * period first, then every variant on the bars before the split, the choice, the chosen variant on the whole period
 * and the diagnosis of its test part. The first failing check is the answer. The memory and the bytes stay as they were.
 */
export function runCycle(memory: Memory, testId: string, bytes: Uint8Array): CycleResult | Refused {
  const c = choose(memory, testId, bytes);
  if (!c.ok) return c;
  const { test, judge, input, conv, start, split, end, selection, chosen, fallback } = c;

  const full = runVariant(strategyOf(memory, chosen.id)!.genome!, input.pairs, conv, start, split, 'test');
  if (!full.ok) return full;
  const tries = directionStates(memory).find((s) => directionKey(s.direction) === directionKey(test.direction))!.tries;
  const analysis = analyse({ tries, targetR: judge.targetMilliR / 1000, checksFailed: false, trades: [...chosen.trades, ...full.trades].map(toDiagnosis) }, 'week');
  const summary = summarize(full.trades, full.across);
  return {
    ok: true,
    testId,
    invented: input.invented,
    market: test.direction.market,
    from: test.data.from,
    to: test.data.to,
    testFrom: judge.testFrom,
    start,
    split,
    end,
    pairs: input.pairs.map((p) => p.symbol),
    tries,
    inputSha256: judge.inputSha256,
    chosen: chosen.id,
    fallback,
    selection,
    testTrades: full.trades,
    analysis,
    summary,
    note: noteOf(chosen.id, judge.inputSha256, summary),
  };
}

export interface CyclePreview {
  ok: true;
  testId: string;
  invented: boolean;
  from: string;
  to: string;
  testFrom: string;
  /** The length of the test part in days (it may hold a fraction only in theory: periods are whole UTC days). */
  testDays: number;
  /** The target after costs, in R. */
  targetR: number;
  chosen: string;
  fallback: boolean;
  outlook: Outlook;
}

/**
 * Whether the test part of the plan of test `testId` is long enough for its target, projected from the selection
 * trades of the variant the cycle would choose. The same checks as runCycle, in the same order, and the same
 * selection; no variant ever runs on a bar at or after the split, so the prices of the test part cannot change the
 * answer once the input as a whole is accepted.
 */
export function previewCycle(memory: Memory, testId: string, bytes: Uint8Array): CyclePreview | Refused {
  const c = choose(memory, testId, bytes);
  if (!c.ok) return c;
  const targetR = c.judge.targetMilliR / 1000;
  const testMs = c.end - c.split;
  return {
    ok: true,
    testId,
    invented: c.input.invented,
    from: c.test.data.from,
    to: c.test.data.to,
    testFrom: c.judge.testFrom,
    testDays: testMs / 86_400_000,
    targetR,
    chosen: c.chosen.id,
    fallback: c.fallback,
    outlook: outlook(c.chosen.trades.map(toDiagnosis), c.split - c.start, testMs, targetR, 'week'),
  };
}

interface Choice {
  ok: true;
  test: TestRecord;
  judge: NonNullable<TestRecord['judge']>;
  input: CycleInput;
  conv: QuoteConv[];
  start: number;
  split: number;
  end: number;
  selection: VariantSelection[];
  chosen: VariantSelection;
  fallback: boolean;
}

/** The checks of the plan, the hash, the input and its period, then every variant on the bars before the split and the choice. */
function choose(memory: Memory, testId: string, bytes: Uint8Array): Choice | Refused {
  const problem = planProblem(memory, testId);
  if (problem !== null) return { ok: false, code: problem };
  const test = memory.byId.get(testId) as TestRecord;
  const judge = test.judge!;
  if (sha256(bytes) !== judge.inputSha256) return { ok: false, code: 'input-hash' };
  const parsed = parsePrices(bytes);
  if (!parsed.ok) return parsed;
  const input = parsed.input;
  if (input.invented !== test.data.synthetic) return { ok: false, code: 'input-kind' };
  const { start, split, end } = periodOf(test.data.from, judge.testFrom, test.data.to);
  const period = checkPeriod(input, { start, split, end });
  if (!period.ok) return period;

  const ids = [...test.strategies].sort(compareText);
  const selection: VariantSelection[] = [];
  for (const id of ids) {
    const genome = strategyOf(memory, id)!.genome!;
    const run = runVariant(genome, input.pairs, period.conv, start, split, 'selection');
    if (!run.ok) return run;
    const diag = run.trades.map(toDiagnosis);
    const stats = analyse({ tries: 1, targetR: judge.targetMilliR / 1000, checksFailed: false, trades: diag }, 'week').selectionAfter;
    selection.push({ id, count: run.trades.length, meanAfterR: stats.meanR, t: stats.t, eligible: isEligible(diag), trades: run.trades });
  }
  const choice = chooseVariant(selection.map((v) => ({ id: v.id, trades: v.trades.map(toDiagnosis) })));
  const fallback = choice.fallback;
  const chosen = selection[choice.index];
  return { ok: true, test, judge, input, conv: period.conv, start, split, end, selection, chosen, fallback };
}

/** The result record of a cycle, checked as the next line of `memory`, or only result-invalid. */
export function resultRecord(memory: Memory, result: CycleResult, id: string, at: string): { ok: true; record: ResultRecord } | { ok: false; code: 'result-invalid' } {
  const value: ResultRecord = { ...toResultRecord(result.analysis, { id, test: result.testId, at }), note: result.note };
  const checked = checkNext(memory, value);
  if (!checked.ok || checked.record.kind !== 'result') return { ok: false, code: 'result-invalid' };
  return { ok: true, record: checked.record };
}

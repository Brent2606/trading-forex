/**
 * The one-time test of a recorded round. Import-safe: the command itself is test-cli.ts, started
 * through node scripts/holdout/run.mjs test (docs/holdout-fase1.md).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle } from '../../src/core/candles';
import { settingsIdentity } from '../../src/core/dataId';
import { strategyById } from '../../src/core/genome';
import { DEFAULT_LAB, scoreSettings } from '../../src/core/lab';
import { SCORE_RULES } from '../../src/core/scoreSettings';
import { HOUR, isFxOpen } from '../../src/core/time';
import { coverageProblem, cutSeries, runPopulation, type PopulationRuns } from './backtest';
import { decide, VARIANTS, type Decision } from './decision';
import type { GitState } from './git';
import { calendar, canonical, decisionRules, exactKeys, expectedHour, isPlain, marketHours, MAX_PAIRS, MAX_PRICE_FILE_BYTES, parseJson, PLACES, Refusal, seal, TEST_COSTS, WEEKS } from './protocol';
import { FORMAT, markerFile, readChain, resultFile, writeExclusive, type Mode, type RoundRecord } from './registry';
import { parseBars } from './selection';
import { buildTables, jsonSafe, type Tables } from './tables';

export interface TestDeps {
  now(): number;
  git(): GitState;
  registerDir: string;
  mode: Mode;
  round: number;
  /** SHA-256 of the record file as published (real use) or as kept by the rehearsal. */
  anchor: string;
  /** Read only after every pre-check; validated completely before the one look is consumed. */
  testData(): string;
  /** Tests only: how the marker and the result are written (default writeExclusive). */
  write?: (path: string, text: string) => void;
  /** Tests only: the computation after the marker (default computeResult). */
  compute?: (r: RoundRecord, prices: Record<string, Candle[]>) => TestResult;
}

export type TestOutcome = Decision['outcome'] | 'ongeldig';

export interface TestResult {
  mode: Mode;
  round: number;
  outcome: TestOutcome;
  problems: string[];
  tables?: Tables;
}

/** Everything that must hold before the one look; throws without consuming anything. */
export function verifyBeforeTest(deps: TestDeps): RoundRecord {
  const chain = readChain(deps.registerDir, deps.mode);
  const entry = chain[deps.round - 1];
  if (!entry || entry.record.round !== deps.round) throw new Refusal(`register: no record of round ${deps.round}`);
  if (deps.round !== chain.length) throw new Refusal('register: only the newest round can be tested');
  if (entry.fileSha256 !== deps.anchor) throw new Refusal('register: the record differs from the published one');
  const r = entry.record;
  if (entry.consumed || existsSync(join(deps.registerDir, markerFile(deps.round)))) throw new Refusal('this round was tested already');
  const git = deps.git();
  if (!git.clean) throw new Refusal('git: the code checkout has uncommitted changes');
  if (git.commit !== r.gitCommit) throw new Refusal('git: HEAD is not the recorded commit');
  if (!(deps.now() >= r.dates.end)) throw new Refusal('too early: the window has not ended');
  // The record's schema, dates, financing, pairs and rule identities are checked by readChain;
  // here everything that executes must equal what this code would freeze.
  const settings = scoreSettings(DEFAULT_LAB);
  if (r.scoreRules !== SCORE_RULES) throw new Refusal('frozen: SCORE_RULES changed');
  if (r.settingsId !== settingsIdentity(settings) || canonical({ ...settings }) !== canonical(r.settings)) throw new Refusal('frozen: the score settings changed');
  if (canonical({ ...TEST_COSTS }) !== canonical(r.costs)) throw new Refusal('frozen: the costs changed');
  if (canonical(r.decision) !== canonical(decisionRules())) throw new Refusal('frozen: the decision rules or thresholds changed');
  const hours = marketHours(calendar(r.dates.weekShift), r.pairs.map((p) => p.symbol));
  if (canonical(r.marketHours) !== canonical(hours)) throw new Refusal('frozen: the expected market hours changed');
  for (const x of [...r.eight, ...r.controls.rules]) if (!strategyById(x.genome.strategy)) throw new Refusal(`frozen: rule ${x.id} no longer means the same`);
  return r;
}

/** Latest valid Date in ms: a later bar time has no ISO form. */
const LAST_DATE = 8_640_000_000_000_000;

/**
 * Test prices: {pairs: {SYMBOL: bars}}, validated completely before the one look is consumed.
 * First the structure of every pair (possible H1 bars in order), then per pair in record order its
 * coverage under choice A: no bar while the market is closed (warm-up and bars after the end
 * included) and a bar in every expected hour of the window. Only the first problem is named, with
 * the pair and one whole hour; never a price, a count or another time. Computes nothing.
 */
export function validateTestPrices(text: string, r: RoundRecord): Record<string, Candle[]> {
  const o = exactKeys(parseJson(text, 'test prices', MAX_PRICE_FILE_BYTES), ['pairs'], 'test prices');
  const pairs = o.pairs;
  if (!isPlain(pairs)) throw new Refusal('test prices: pairs must be an object');
  if (Object.keys(pairs).length > MAX_PAIRS) throw new Refusal(`test prices: more than ${MAX_PAIRS} pairs`);
  const known = new Set(r.pairs.map((p) => p.symbol));
  if (Object.keys(pairs).some((s) => !known.has(s))) throw new Refusal('test prices: a pair that is not in the record');
  const out: Record<string, Candle[]> = {};
  for (const p of r.pairs) {
    const bars = Object.hasOwn(pairs, p.symbol) ? pairs[p.symbol] : undefined;
    // Absent and empty lists are refused by the coverage pass.
    if (bars === undefined || (Array.isArray(bars) && bars.length === 0)) {
      out[p.symbol] = [];
      continue;
    }
    if (!Array.isArray(bars)) throw new Refusal(`test prices: ${p.symbol}: bars must be a list`);
    const malformed = new Refusal(`test prices: ${p.symbol}: malformed bars`);
    let c: Candle[];
    try {
      c = parseBars(bars, `test prices: ${p.symbol}`);
    } catch {
      throw malformed;
    }
    if (c.some((b) => b.t > LAST_DATE)) throw malformed;
    out[p.symbol] = c;
  }
  r.pairs.forEach((p, i) => {
    const closures = r.marketHours[i].closures;
    const bars = out[p.symbol];
    const closed = bars.find((b) => !isFxOpen(b.t));
    if (closed) throw new Refusal(`test prices: ${p.symbol}: a bar while the market is closed at ${new Date(closed.t).toISOString()}`);
    const have = new Set(bars.map((b) => b.t));
    for (let h = r.dates.start; h < r.dates.end; h += HOUR) {
      if (expectedHour(h, closures) && !have.has(h)) throw new Refusal(`test prices: ${p.symbol}: no bar at ${new Date(h).toISOString()}`);
    }
  });
  return out;
}

/** Runs both populations and decides. Exported for the rehearsal and tests. */
export function assess(r: RoundRecord, data: Record<string, Candle[]>): { decision: Decision; tables: Tables; problems: string[] } {
  const cal = calendar(r.dates.weekShift);
  const problems: string[] = [];
  const series: Record<string, Candle[]> = {};
  for (const [i, p] of r.pairs.entries()) {
    const c = data[p.symbol];
    if (!c) {
      problems.push(`${p.symbol}: no prices`);
      series[p.symbol] = [];
      continue;
    }
    series[p.symbol] = cutSeries(c, cal.end);
    const why = coverageProblem(series[p.symbol], cal, r.marketHours[i].closures);
    if (why) problems.push(`${p.symbol}: ${why}`);
  }
  const fin = r.financing.pairs;
  const priced = r.pairs.filter((p) => series[p.symbol].length);
  const eight = runPopulation(r.eight, priced, series, r.costs, cal, fin, 0);
  const controls = runPopulation(r.controls.rules, priced, series, r.costs, cal, fin, PLACES);
  const decision = decideRuns(r, eight, controls, problems.length === 0);
  return { decision, tables: buildTables(eight, controls, r.costs, WEEKS, decision), problems };
}

export function decideRuns(r: Pick<RoundRecord, 'decision'>, eight: PopulationRuns, controls: PopulationRuns, complete: boolean): Decision {
  const variants = {} as Parameters<typeof decide>[0]['variants'];
  for (const v of VARIANTS) {
    const ct = controls[v].flatMap((x) => x.trades);
    variants[v] = {
      eight: eight[v].flatMap((x) => x.trades),
      eightDouble: eight[v === 'vast' ? 'vast-dubbel' : 'variabel-dubbel'].flatMap((x) => x.trades),
      controls: { n: ct.length, sum: ct.reduce((a, t) => a + t.u, 0n) },
      complete,
    };
  }
  return decide({ W: r.decision.weeks, groupT: r.decision.groupT, holmT: r.decision.holmT, rules: PLACES, variants });
}

/** The computation after the marker; a failure gives 'ongeldig' with only a whitelisted text. */
export function computeResult(r: RoundRecord, prices: Record<string, Candle[]>, run = assess): TestResult {
  try {
    const out = run(r, prices);
    return { mode: r.mode, round: r.round, outcome: out.decision.outcome, problems: out.problems, tables: out.tables };
  } catch (e) {
    // Our own messages name only checks and frozen symbols; anything else is not repeated.
    const msg = e instanceof Error && /^(test prices|spread multiplier|bars are not|unknown strategy|a trade with)/.test(e.message) ? e.message : 'the test could not be computed';
    return { mode: r.mode, round: r.round, outcome: 'ongeldig', problems: [msg] };
  }
}

/**
 * Verifies, reads and validates the test prices, consumes the one look durably, then computes and
 * writes the result. A refused price file consumes nothing. If the computation or writing the
 * result fails the marker stays: the round is used and is never computed again.
 */
export function runTest(deps: TestDeps): TestResult {
  const write = deps.write ?? writeExclusive;
  const r = verifyBeforeTest(deps);
  const prices = validateTestPrices(deps.testData(), r);
  write(join(deps.registerDir, markerFile(deps.round)), seal({ kind: 'verbruikt', format: FORMAT, round: deps.round, mode: deps.mode, record: deps.anchor, at: deps.now() }));
  const result = (deps.compute ?? ((x, p) => computeResult(x, p)))(r, prices);
  write(join(deps.registerDir, resultFile(deps.round)), seal({ kind: 'uitslag', format: FORMAT, record: deps.anchor, ...(jsonSafe(result) as Record<string, unknown>) }));
  return result;
}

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
import { coverageProblem, cutSeries, runPopulation, type PopulationRuns } from './backtest';
import { decide, VARIANTS, type Decision } from './decision';
import type { GitState } from './git';
import { calendar, canonical, decisionRules, exactKeys, isPlain, parseJson, PLACES, seal, TEST_COSTS, WEEKS } from './protocol';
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
  /** Read only after the one look is consumed. */
  testData(): string;
  /** Tests only: how the marker and the result are written (default writeExclusive). */
  write?: (path: string, text: string) => void;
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
  if (!entry || entry.record.round !== deps.round) throw new Error(`register: no record of round ${deps.round}`);
  if (deps.round !== chain.length) throw new Error('register: only the newest round can be tested');
  if (entry.fileSha256 !== deps.anchor) throw new Error('register: the record differs from the published one');
  const r = entry.record;
  if (entry.consumed || existsSync(join(deps.registerDir, markerFile(deps.round)))) throw new Error('this round was tested already');
  const git = deps.git();
  if (!git.clean) throw new Error('git: the code checkout has uncommitted changes');
  if (git.commit !== r.gitCommit) throw new Error('git: HEAD is not the recorded commit');
  if (!(deps.now() >= r.dates.end)) throw new Error('too early: the window has not ended');
  // The record's schema, dates, financing, pairs and rule identities are checked by readChain;
  // here everything that executes must equal what this code would freeze.
  const settings = scoreSettings(DEFAULT_LAB);
  if (r.scoreRules !== SCORE_RULES) throw new Error('frozen: SCORE_RULES changed');
  if (r.settingsId !== settingsIdentity(settings) || canonical({ ...settings }) !== canonical(r.settings)) throw new Error('frozen: the score settings changed');
  if (canonical({ ...TEST_COSTS }) !== canonical(r.costs)) throw new Error('frozen: the costs changed');
  if (canonical(r.decision) !== canonical(decisionRules())) throw new Error('frozen: the decision rules or thresholds changed');
  for (const x of [...r.eight, ...r.controls.rules]) if (!strategyById(x.genome.strategy)) throw new Error(`frozen: rule ${x.id} no longer means the same`);
  return r;
}

/**
 * Test prices: {pairs: {SYMBOL: bars}}. A missing pair and an empty list of bars both mean missing
 * prices (the round is then not assessable); malformed bars make the input invalid.
 */
function parseTestData(text: string, r: RoundRecord): Record<string, Candle[]> {
  const o = exactKeys(parseJson(text, 'test prices'), ['pairs'], 'test prices');
  if (!isPlain(o.pairs)) throw new Error('test prices: pairs must be an object');
  const known = new Set(r.pairs.map((p) => p.symbol));
  if (Object.keys(o.pairs).some((s) => !known.has(s))) throw new Error('test prices: a pair that is not in the record');
  const out: Record<string, Candle[]> = {};
  for (const p of r.pairs) {
    const bars = o.pairs[p.symbol];
    if (bars === undefined || (Array.isArray(bars) && bars.length === 0)) continue;
    out[p.symbol] = parseBars(bars, `test prices: ${p.symbol}`);
  }
  return out;
}

/** Runs both populations and decides. Exported for the rehearsal and tests. */
export function assess(r: RoundRecord, data: Record<string, Candle[]>): { decision: Decision; tables: Tables; problems: string[] } {
  const cal = calendar(r.dates.weekShift);
  const problems: string[] = [];
  const series: Record<string, Candle[]> = {};
  for (const p of r.pairs) {
    const c = data[p.symbol];
    if (!c) {
      problems.push(`${p.symbol}: no prices`);
      series[p.symbol] = [];
      continue;
    }
    series[p.symbol] = cutSeries(c, cal.end);
    const why = coverageProblem(series[p.symbol], cal);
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

/**
 * Verifies, consumes the one look durably, then computes and writes the result. If writing the
 * result fails the marker stays: the round is used and is never computed again.
 */
export function runTest(deps: TestDeps): TestResult {
  const write = deps.write ?? writeExclusive;
  const r = verifyBeforeTest(deps);
  write(join(deps.registerDir, markerFile(deps.round)), seal({ kind: 'verbruikt', format: FORMAT, round: deps.round, mode: deps.mode, record: deps.anchor, at: deps.now() }));
  let result: TestResult;
  try {
    const out = assess(r, parseTestData(deps.testData(), r));
    result = { mode: deps.mode, round: deps.round, outcome: out.decision.outcome, problems: out.problems, tables: out.tables };
  } catch (e) {
    // Our own messages name only checks and frozen symbols; anything else is not repeated.
    const msg = e instanceof Error && /^(test prices|spread multiplier|bars are not|unknown strategy|a trade with)/.test(e.message) ? e.message : 'the test could not be computed';
    result = { mode: deps.mode, round: deps.round, outcome: 'ongeldig', problems: [msg] };
  }
  write(join(deps.registerDir, resultFile(deps.round)), seal({ kind: 'uitslag', format: FORMAT, record: deps.anchor, ...(jsonSafe(result) as Record<string, unknown>) }));
  return result;
}

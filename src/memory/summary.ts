import { luckBar } from '../core/evidence';
import { OUTCOMES, REASONS, type Memory, type Outcome, type ReasonCode, type RecordKind, type ResultRecord, type TestRecord, type Timescale } from './types';

/**
 * What a memory says as a whole. A strategy or test counts when it is not withdrawn; a result counts when neither it
 * nor its test is withdrawn. A correction withdraws only its direct target.
 */

export type OutcomeCounts = Record<Outcome, number>;

export interface DirectionSummary {
  info: string;
  timescale: Timescale;
  market: string;
  /** Counted tests. */
  tests: number;
  withdrawnTests: number;
  /** Tries of every test of the direction, withdrawn ones included. */
  tries: number;
  outcomes: OutcomeCounts;
  /** Result records a correction withdrew. */
  withdrawnResults: number;
  /** Counted tests without a counted result. */
  open: number;
  luckBar: number;
  /** The highest after-costs t of a counted result, or null when none has one. */
  bestT: number | null;
}

export interface StrategySummary {
  id: string;
  name: string;
  family: string;
  /** Counted tests that name this strategy. */
  tests: number;
  /** The outcome of the last counted result, by file position, of those tests. */
  lastOutcome: Outcome | null;
}

export interface Summary {
  records: Record<RecordKind, number>;
  withdrawn: number;
  tests: number;
  retrospective: number;
  open: number;
  outcomes: OutcomeCounts;
  reasons: { code: ReasonCode; label: string; count: number }[];
  /** Counted failed results that are border cases. */
  border: number;
  directions: DirectionSummary[];
  strategies: StrategySummary[];
  /** Tests with a counted pass on unseen real data with a plan made before the run, in file order. */
  evidence: string[];
}

const zero = (): OutcomeCounts => ({ passed: 0, failed: 0, aborted: 0 });

export function summarize(memory: Memory): Summary {
  const active = (id: string) => !memory.withdrawn.has(id);
  const position = new Map(memory.records.map((r, i) => [r.id, i]));
  /** The counted result of a counted test. */
  const resultOf = (test: TestRecord): ResultRecord | undefined => {
    if (!active(test.id)) return undefined;
    const id = memory.resultByTest.get(test.id);
    const r = id === undefined ? undefined : memory.byId.get(id);
    return r?.kind === 'result' && active(r.id) ? r : undefined;
  };

  const records: Record<RecordKind, number> = { strategy: 0, test: 0, result: 0, correction: 0 };
  const outcomes = zero();
  const reasonCounts = new Map<ReasonCode, number>(REASONS.map((r) => [r.code, 0]));
  let tests = 0;
  let retrospective = 0;
  let open = 0;
  let border = 0;
  const directions = new Map<string, DirectionSummary>();
  const evidence: string[] = [];

  for (const r of memory.records) {
    records[r.kind]++;
    if (r.kind === 'result' && active(r.id) && active(r.test)) {
      outcomes[r.outcome]++;
      for (const code of r.reasons) reasonCounts.set(code, (reasonCounts.get(code) ?? 0) + 1);
      if (r.outcome === 'failed' && r.border) border++;
    }
    if (r.kind !== 'test') continue;
    const { info, timescale, market } = r.direction;
    const key = JSON.stringify([info, timescale, market]);
    let d = directions.get(key);
    if (d === undefined) {
      d = { info, timescale, market, tests: 0, withdrawnTests: 0, tries: 0, outcomes: zero(), withdrawnResults: 0, open: 0, luckBar: 0, bestT: null };
      directions.set(key, d);
    }
    d.tries += r.tries;
    if (!active(r.id)) {
      d.withdrawnTests++;
      continue;
    }
    tests++;
    d.tests++;
    if (r.retrospective) retrospective++;
    const result = resultOf(r);
    if (result === undefined) {
      open++;
      d.open++;
      continue;
    }
    d.outcomes[result.outcome]++;
    const t = result.metrics.afterCosts.t;
    if (t !== null && (d.bestT === null || t > d.bestT)) d.bestT = t;
    if (result.outcome === 'passed' && !r.retrospective && !r.data.synthetic && r.data.unseen) evidence.push(r.id);
  }
  // Result records a correction withdrew, by the direction of their test (withdrawn or not).
  for (const r of memory.records) {
    if (r.kind !== 'result' || active(r.id)) continue;
    const test = memory.byId.get(r.test);
    if (test?.kind !== 'test') continue;
    const { info, timescale, market } = test.direction;
    const d = directions.get(JSON.stringify([info, timescale, market]));
    if (d !== undefined) d.withdrawnResults++;
  }
  for (const d of directions.values()) d.luckBar = luckBar(d.tries);

  // Per strategy ID: the counted tests naming it and the latest counted result among them (one pass over the tests).
  const uses = new Map<string, { tests: number; last: ResultRecord | undefined }>();
  for (const t of memory.records) {
    if (t.kind !== 'test' || !active(t.id)) continue;
    const r = resultOf(t);
    for (const id of t.strategies) {
      const u = uses.get(id) ?? { tests: 0, last: undefined };
      u.tests++;
      if (r !== undefined && (u.last === undefined || position.get(r.id)! > position.get(u.last.id)!)) u.last = r;
      uses.set(id, u);
    }
  }
  const strategies: StrategySummary[] = [];
  for (const s of memory.records) {
    if (s.kind !== 'strategy' || !active(s.id)) continue;
    const u = uses.get(s.id);
    strategies.push({ id: s.id, name: s.name, family: s.family, tests: u?.tests ?? 0, lastOutcome: u?.last?.outcome ?? null });
  }

  const sorted = [...directions.values()].sort((a, b) => b.tries - a.tries || cmp(a.info, b.info) || cmp(a.timescale, b.timescale) || cmp(a.market, b.market));
  return {
    records,
    withdrawn: memory.withdrawn.size,
    tests,
    retrospective,
    open,
    outcomes,
    reasons: REASONS.map((r) => ({ code: r.code, label: r.label, count: reasonCounts.get(r.code) ?? 0 })),
    border,
    directions: sorted,
    strategies,
    evidence,
  };
}

const cmp = (a: string, b: string) => (a < b ? -1 : b < a ? 1 : 0);

/**
 * Free text in a table cell, shown as literal text: backslashes doubled first, then pipes escaped as `\|`, then every
 * other ASCII punctuation mark but the hyphen backslash-escaped too, so no Markdown or HTML (link, autolink, image,
 * tag, entity, emphasis, code) can form. A hyphen inside a cell never starts markup.
 */
const cell = (s: string) =>
  s
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/[!-,./:-@[\]^_`{}~]/g, '\\$&');
/** Two decimals for every finite number: toFixed turns exponential from 1e21 on, where every double is an integer. */
const fixed = (n: number | null) => (n === null ? '–' : Math.abs(n) < 1e21 ? n.toFixed(2) : `${BigInt(n)}.00`);

function table(head: readonly string[], rows: readonly (readonly (string | number)[])[]): string[] {
  return [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)];
}

/** The summary as Markdown. */
export function renderReport(s: Summary): string {
  const lines = [
    '# Research memory',
    '',
    `- Records: ${s.records.strategy} strategies, ${s.records.test} tests, ${s.records.result} results, ${s.records.correction} corrections`,
    `- Withdrawn: ${s.withdrawn}`,
    `- Counted tests: ${s.tests} (${s.retrospective} retrospective, ${s.open} open)`,
    `- Counted results: ${OUTCOMES.map((o) => `${s.outcomes[o]} ${o}`).join(', ')}`,
    '',
    '## Failure reasons',
    '',
    ...table(['Reason', 'Count'], [...s.reasons.map((r) => [r.label, r.count]), ['Failed border cases', s.border]]),
    '',
    '## Directions',
    '',
    ...table(
      ['Information', 'Timescale', 'Market', 'Tests', 'Withdrawn tests', 'Tries', 'Passed', 'Failed', 'Aborted', 'Withdrawn results', 'Open', 'Luck bar', 'Highest t'],
      s.directions.map((d) => [
        cell(d.info),
        d.timescale, // a fixed TIMESCALES value, such as 4-hour
        cell(d.market),
        d.tests,
        d.withdrawnTests,
        d.tries,
        d.outcomes.passed,
        d.outcomes.failed,
        d.outcomes.aborted,
        d.withdrawnResults,
        d.open,
        fixed(d.luckBar),
        fixed(d.bestT),
      ]),
    ),
    '',
    '## Strategies',
    '',
    ...table(
      ['ID', 'Name', 'Family', 'Tests', 'Last outcome'],
      s.strategies.map((x) => [x.id, cell(x.name), cell(x.family), x.tests, x.lastOutcome ?? '–']),
    ),
    '',
    '## Evidence',
    '',
    ...(s.evidence.length ? s.evidence.map((id) => `- ${id}`) : ['None: no test passed on unseen real data with a plan made before the run.']),
  ];
  return lines.join('\n') + '\n';
}

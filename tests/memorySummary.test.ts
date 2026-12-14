import { describe, expect, it } from 'vitest';
import { luckBar } from '../src/core/evidence';
import { parseMemory } from '../src/memory/store';
import { renderReport, summarize } from '../src/memory/summary';
import { REASONS, type Memory } from '../src/memory/types';

type Obj = Record<string, unknown>;
type Dir = [info: string, timescale: string, market: string];

const D1: Dir = ['price', 'hour', 'EURUSD'];
const D2: Dir = ['news', 'day', 'GBPUSD'];
const D3: Dir = ['price', 'day', 'EURUSD'];
const D4: Dir = ['price', 'day', 'AUDUSD'];
const D5: Dir = ['momentum|flow', 'minute', 'AUDUSD'];
const D6: Dir = ['volume', 'week', 'USDJPY'];

const strategy = (id: string, name: string, family: string): Obj => ({ kind: 'strategy', id, at: '2026-01-01', name, family, genome: null });
function test(id: string, at: string, [info, timescale, market]: Dir, tries: number, strategies: string[], o: { retro?: boolean; synthetic?: boolean; unseen?: boolean } = {}): Obj {
  return {
    kind: 'test',
    id,
    at,
    question: `Question of ${id}?`,
    retrospective: o.retro ?? false,
    plan: o.retro ? null : 'Plan made before the run.',
    direction: { info, timescale, market },
    data: { synthetic: o.synthetic ?? false, source: 'local fixture', from: '2025-01-01', to: '2025-06-30', unseen: o.unseen ?? true },
    tries,
    strategies,
    code: null,
  };
}
function result(id: string, at: string, testId: string, outcome: string, reasons: string[], border: boolean, t: number | null): Obj {
  return { kind: 'result', id, at, test: testId, outcome, reasons, border, metrics: { trades: 50, beforeCosts: { meanR: 0.1, t: 1 }, afterCosts: { meanR: 0.05, t }, minDetectableR: 0.2 }, note: null };
}
const correction = (id: string, corrects: string): Obj => ({ kind: 'correction', id, at: '2026-01-22', corrects, note: 'Withdrawn after review.' });

/** The hand-built history; the comments give each record's line. */
const HISTORY: Obj[] = [
  strategy('beta-rule', 'Beta', 'mean reversion'), // 1: before alpha-rule in the file
  strategy('gamma-rule', 'Gamma', 'trend'), // 2, withdrawn on line 17
  strategy('alpha-rule', 'Alpha | pipe \\ slash', 'x\\|y'), // 3
  strategy('delta-rule', 'Delta', 'trend'), // 4, never tested
  test('test-1', '2026-01-10', D1, 10, ['alpha-rule', 'beta-rule']), // 5: evidence
  test('test-2', '2026-01-10', D1, 5, ['alpha-rule'], { retro: true }), // 6: retrospective
  test('test-3', '2026-01-11', D2, 20, ['beta-rule'], { synthetic: true }), // 7: synthetic
  test('test-4', '2026-01-11', D2, 30, ['alpha-rule']), // 8: withdrawn on line 18, tries still count
  test('test-5', '2026-01-12', D3, 30, ['beta-rule'], { unseen: false }), // 9
  test('test-6', '2026-01-12', D4, 30, []), // 10: open
  test('test-7', '2026-01-12', D5, 30, ['gamma-rule']), // 11
  test('test-8', '2026-01-13', D1, 15, ['alpha-rule']), // 12: evidence
  result('result-3', '2026-01-20', 'test-3', 'failed', ['no-signal-before-costs'], false, null), // 13
  result('result-4', '2026-01-20', 'test-4', 'passed', [], false, 9.9), // 14: its test is withdrawn
  result('result-5', '2026-01-20', 'test-5', 'aborted', [], false, -1.5), // 15
  result('result-6', '2026-01-20', 'test-8', 'failed', ['too-little-evidence'], false, 0.3), // 16: withdrawn on line 19
  correction('fix-gamma', 'gamma-rule'), // 17
  correction('fix-test-4', 'test-4'), // 18
  correction('fix-result-6', 'result-6'), // 19
  result('result-7', '2026-01-25', 'test-8', 'passed', [], false, 1.9), // 20: replaces result-6
  result('result-1', '2026-01-15', 'test-1', 'passed', [], false, 2.5), // 21: last in the file, but dated before result-3 and result-5
  result('result-2', '2026-01-21', 'test-2', 'failed', ['selection-luck', 'signal-below-costs'], true, -0.8), // 22: two-reason border case, dated before result-7
  result('result-8', '2026-01-26', 'test-7', 'failed', ['real-but-thin'], true, null), // 23: one reason, border
  // Active passes that each miss exactly one evidence rule.
  test('test-9', '2026-01-27', D6, 1, [], { retro: true }), // 24: retrospective
  test('test-10', '2026-01-27', D6, 1, [], { synthetic: true }), // 25: synthetic
  test('test-11', '2026-01-27', D6, 1, [], { unseen: false }), // 26: seen data
  result('result-9', '2026-01-28', 'test-9', 'passed', [], false, 1), // 27
  result('result-10', '2026-01-28', 'test-10', 'passed', [], false, 2), // 28
  result('result-11', '2026-01-28', 'test-11', 'passed', [], false, -3), // 29
];

function memoryOf(records: Obj[]): Memory {
  const p = parseMemory(records.map((r) => JSON.stringify(r) + '\n').join(''));
  if (!p.ok) throw new Error(`fixture rejected: ${JSON.stringify(p.errors)}`);
  return p.memory;
}

const outcomes = (passed: number, failed: number, aborted: number) => ({ passed, failed, aborted });

describe('summarize', () => {
  const s = summarize(memoryOf(HISTORY));

  it('counts records, withdrawals, tests and results by hand', () => {
    expect(s.records).toEqual({ strategy: 4, test: 11, result: 11, correction: 3 });
    expect(s.withdrawn).toBe(3);
    // All tests but test-4; test-2 and test-9 are retrospective; only test-6 has no counted result.
    expect(s.tests).toBe(10);
    expect(s.retrospective).toBe(2);
    expect(s.open).toBe(1);
    // result-4 (withdrawn test) and result-6 (withdrawn) do not count.
    expect(s.outcomes).toEqual(outcomes(5, 3, 1));
    expect(s.reasons).toEqual([
      { code: 'measurement-error', label: 'Measurement or calculation error', count: 0 },
      { code: 'selection-luck', label: 'Chosen by luck', count: 1 },
      { code: 'too-little-evidence', label: 'Too little evidence', count: 0 },
      { code: 'no-signal-before-costs', label: 'No signal before costs', count: 1 },
      { code: 'signal-below-costs', label: 'Signal smaller than the costs', count: 1 },
      { code: 'not-persistent', label: 'Not persistent', count: 0 },
      { code: 'real-but-thin', label: 'Real, but too thin', count: 1 },
    ]);
    expect(s.border).toBe(2);
  });

  it('sums every attempt of a direction into its tries and luck bar, and orders directions', () => {
    expect(s.directions.map((d) => [d.info, d.timescale, d.market])).toEqual([D2, D5, D4, D3, D1, D6]);
    const [d2, d5, d4, d3, d1, d6] = s.directions;
    expect(d6).toEqual({ info: 'volume', timescale: 'week', market: 'USDJPY', tests: 3, withdrawnTests: 0, tries: 3, outcomes: outcomes(3, 0, 0), withdrawnResults: 0, open: 0, luckBar: luckBar(3), bestT: 2 });
    // test-3 (20) and the withdrawn test-4 (30).
    expect(d2).toEqual({ info: 'news', timescale: 'day', market: 'GBPUSD', tests: 1, withdrawnTests: 1, tries: 50, outcomes: outcomes(0, 1, 0), withdrawnResults: 0, open: 0, luckBar: luckBar(50), bestT: null });
    expect(d5).toEqual({ info: 'momentum|flow', timescale: 'minute', market: 'AUDUSD', tests: 1, withdrawnTests: 0, tries: 30, outcomes: outcomes(0, 1, 0), withdrawnResults: 0, open: 0, luckBar: luckBar(30), bestT: null });
    expect(d4).toEqual({ info: 'price', timescale: 'day', market: 'AUDUSD', tests: 1, withdrawnTests: 0, tries: 30, outcomes: outcomes(0, 0, 0), withdrawnResults: 0, open: 1, luckBar: luckBar(30), bestT: null });
    // A negative t is kept as the highest.
    expect(d3).toEqual({ info: 'price', timescale: 'day', market: 'EURUSD', tests: 1, withdrawnTests: 0, tries: 30, outcomes: outcomes(0, 0, 1), withdrawnResults: 0, open: 0, luckBar: luckBar(30), bestT: -1.5 });
    // 10 + 5 + 15 tries; result-6 is the one withdrawn result; the highest of 1.9, 2.5 and -0.8.
    expect(d1).toEqual({ info: 'price', timescale: 'hour', market: 'EURUSD', tests: 3, withdrawnTests: 0, tries: 30, outcomes: outcomes(2, 1, 0), withdrawnResults: 1, open: 0, luckBar: luckBar(30), bestT: 2.5 });
    // sqrt(2 ln 50) and sqrt(2 ln 30), worked out by hand.
    expect(d2.luckBar).toBeCloseTo(2.79715, 5);
    expect(d1.luckBar).toBeCloseTo(2.60814, 5);
  });

  it('lists counted strategies in file order with their tests and last outcome by result position', () => {
    expect(s.strategies).toEqual([
      // test-1, test-3 and test-5; result-1 (passed) comes after result-3 (failed) and result-5 (aborted), though dated earlier.
      { id: 'beta-rule', name: 'Beta', family: 'mean reversion', tests: 3, lastOutcome: 'passed' },
      // test-1, test-2 and test-8 (test-4 is withdrawn); result-2 (failed) is last in the file, result-7 (passed) has the latest date.
      { id: 'alpha-rule', name: 'Alpha | pipe \\ slash', family: 'x\\|y', tests: 3, lastOutcome: 'failed' },
      { id: 'delta-rule', name: 'Delta', family: 'trend', tests: 0, lastOutcome: null },
    ]);
  });

  it('lists evidence in test order, not result order, and only for real, unseen, planned passes', () => {
    // test-9, test-10 and test-11 pass but each miss one rule.
    expect(s.evidence).toEqual(['test-1', 'test-8']);
  });

  it('keeps a direction whose tests are all withdrawn', () => {
    const m = memoryOf([strategy('alpha-rule', 'A', 'f'), test('test-1', '2026-01-10', D3, 7, ['alpha-rule']), correction('fix-1', 'test-1')]);
    const x = summarize(m);
    expect(x.directions).toEqual([{ info: 'price', timescale: 'day', market: 'EURUSD', tests: 0, withdrawnTests: 1, tries: 7, outcomes: outcomes(0, 0, 0), withdrawnResults: 0, open: 0, luckBar: luckBar(7), bestT: null }]);
    expect(x.tests).toBe(0);
    expect(x.open).toBe(0);
  });

  it('counts an explicitly withdrawn result of a withdrawn test, but not a standing one', () => {
    const base = [strategy('alpha-rule', 'A', 'f'), test('test-1', '2026-01-10', D3, 7, ['alpha-rule']), result('result-1', '2026-01-20', 'test-1', 'passed', [], false, 3)];
    const both = summarize(memoryOf([...base, correction('fix-1', 'result-1'), correction('fix-2', 'test-1')])).directions[0];
    expect([both.withdrawnResults, both.outcomes, both.bestT]).toEqual([1, outcomes(0, 0, 0), null]);
    const testOnly = summarize(memoryOf([...base, correction('fix-2', 'test-1')])).directions[0];
    expect([testOnly.withdrawnResults, testOnly.outcomes, testOnly.bestT]).toEqual([0, outcomes(0, 0, 0), null]);
  });

  it('keeps directions apart that would collide with a joined key', () => {
    // Both join with pipes to 'a|day|day|c'.
    const m = memoryOf([test('test-1', '2026-01-10', ['a|day', 'day', 'c'], 2, []), test('test-2', '2026-01-10', ['a', 'day', 'day|c'], 3, [])]);
    expect(summarize(m).directions.map((d) => [d.info, d.timescale, d.market, d.tests, d.tries])).toEqual([
      ['a', 'day', 'day|c', 1, 3],
      ['a|day', 'day', 'c', 1, 2],
    ]);
  });
});

describe('renderReport', () => {
  const report = renderReport(summarize(memoryOf(HISTORY)));
  const lines = report.split('\n');

  it('has the headings in order', () => {
    const headings = lines.filter((l) => l.startsWith('#'));
    expect(headings).toEqual(['# Research memory', '## Failure reasons', '## Directions', '## Strategies', '## Evidence']);
    expect(lines[0]).toBe('# Research memory');
    expect(report).toContain('- Records: 4 strategies, 11 tests, 11 results, 3 corrections\n');
    expect(report).toContain('- Withdrawn: 3\n');
    expect(report).toContain('- Counted tests: 10 (2 retrospective, 1 open)\n');
    expect(report).toContain('- Counted results: 5 passed, 3 failed, 1 aborted\n');
  });

  it('lists the reasons by label in REASONS order, then the border row', () => {
    const at = lines.indexOf('## Failure reasons');
    expect(lines.slice(at + 2, at + 12)).toEqual([
      '| Reason | Count |',
      '| --- | --- |',
      '| Measurement or calculation error | 0 |',
      '| Chosen by luck | 1 |',
      '| Too little evidence | 0 |',
      '| No signal before costs | 1 |',
      '| Signal smaller than the costs | 1 |',
      '| Not persistent | 0 |',
      '| Real, but too thin | 1 |',
      // result-2 (two reasons) and result-8 (one reason).
      '| Failed border cases | 2 |',
    ]);
    expect(REASONS.map((r) => lines.findIndex((l) => l.startsWith(`| ${r.label} |`)))).toEqual([at + 4, at + 5, at + 6, at + 7, at + 8, at + 9, at + 10]);
  });

  it('shows every direction figure with two decimals and – for null', () => {
    const at = lines.indexOf('## Directions');
    expect(lines.slice(at + 2, at + 11)).toEqual([
      '| Information | Timescale | Market | Tests | Withdrawn tests | Tries | Passed | Failed | Aborted | Withdrawn results | Open | Luck bar | Highest t |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| news | day | GBPUSD | 1 | 1 | 50 | 0 | 1 | 0 | 0 | 0 | 2.80 | – |',
      '| momentum\\|flow | minute | AUDUSD | 1 | 0 | 30 | 0 | 1 | 0 | 0 | 0 | 2.61 | – |',
      '| price | day | AUDUSD | 1 | 0 | 30 | 0 | 0 | 0 | 0 | 1 | 2.61 | – |',
      '| price | day | EURUSD | 1 | 0 | 30 | 0 | 0 | 1 | 0 | 0 | 2.61 | -1.50 |',
      '| price | hour | EURUSD | 3 | 0 | 30 | 2 | 1 | 0 | 1 | 0 | 2.61 | 2.50 |',
      '| volume | week | USDJPY | 3 | 0 | 3 | 3 | 0 | 0 | 0 | 0 | 1.48 | 2.00 |',
      '',
    ]);
  });

  it('shows two decimals without exponent or grouping for the whole finite t range', () => {
    const rowsOf = (ts: number[]) => {
      const records: Obj[] = [];
      ts.forEach((t, i) => records.push(test(`test-${i}`, '2026-01-10', [`info${i}`, 'day', 'EURUSD'], 10 - i, []), result(`result-${i}`, '2026-01-20', `test-${i}`, 'aborted', [], false, t)));
      const r = renderReport(summarize(memoryOf(records))).split('\n');
      return r.slice(r.indexOf('## Directions') + 4, r.indexOf('## Strategies') - 1).map((l) => l.split(' | ')[12]);
    };
    expect(rowsOf([1e21, -(2 ** 80), Number.MAX_VALUE, -Number.MAX_VALUE, 999999999999999.9, -5e-324, 3.14159, -2.005])).toEqual([
      '1000000000000000000000.00 |',
      '-1208925819614629174706176.00 |',
      // 1.7976931348623157e308 has 309 integer digits.
      expect.stringMatching(/^17976931348623157\d{292}\.00 \|$/),
      expect.stringMatching(/^-17976931348623157\d{292}\.00 \|$/),
      '999999999999999.88 |',
      '-0.00 |',
      '3.14 |',
      '-2.00 |',
    ]);
  });

  it('escapes backslashes first and then pipes in strategy text', () => {
    const at = lines.indexOf('## Strategies');
    expect(lines.slice(at + 2, at + 7)).toEqual([
      '| ID | Name | Family | Tests | Last outcome |',
      '| --- | --- | --- | --- | --- |',
      '| beta-rule | Beta | mean reversion | 3 | passed |',
      '| alpha-rule | Alpha \\| pipe \\\\ slash | x\\\\\\|y | 3 | failed |',
      '| delta-rule | Delta | trend | 0 | – |',
    ]);
  });

  it('keeps HTML, links and images in record text inert in the directions and strategies tables', () => {
    const name = '<img src="http://example.test/a.png"> ![x](http://example.test/b.png)';
    const family = '[link](http://example.test) <b>&amp;</b> *em* `code`';
    // Direction texts are at most 60 code units.
    const info = '![i](http://example.test/c.png) <b>x</b>';
    const market = '[m](http://example.test) &lt;';
    const report = renderReport(
      summarize(memoryOf([strategy('html-rule', name, family), test('test-html', '2026-01-10', [info, '4-hour', market], 1, ['html-rule'])])),
    ).split('\n');
    const nameCell = '\\<img src\\=\\"http\\:\\/\\/example\\.test\\/a\\.png\\"\\> \\!\\[x\\]\\(http\\:\\/\\/example\\.test\\/b\\.png\\)';
    const familyCell = '\\[link\\]\\(http\\:\\/\\/example\\.test\\) \\<b\\>\\&amp\\;\\<\\/b\\> \\*em\\* \\`code\\`';
    const infoCell = '\\!\\[i\\]\\(http\\:\\/\\/example\\.test\\/c\\.png\\) \\<b\\>x\\<\\/b\\>';
    const marketCell = '\\[m\\]\\(http\\:\\/\\/example\\.test\\) \\&lt\\;';
    expect(report).toContain(`| html-rule | ${nameCell} | ${familyCell} | 1 | – |`);
    expect(report).toContain(`| ${infoCell} | 4-hour | ${marketCell} | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 1 | ${luckBar(1).toFixed(2)} | – |`);
    // Every markup character in those rows is preceded by a backslash: no tag, link, image or entity remains.
    for (const row of report.filter((l) => l.includes('html-rule') || l.includes('4-hour'))) {
      expect(row).not.toMatch(/(^|[^\\])[<>[\]()!&*`]/);
    }
  });

  it('lists the evidence IDs', () => {
    const at = lines.indexOf('## Evidence');
    expect(lines.slice(at + 2)).toEqual(['- test-1', '- test-8', '']);
  });

  it('keeps the table headers of an empty memory and prints the empty evidence sentence', () => {
    const empty = renderReport(summarize(memoryOf([])));
    expect(empty).toContain('| Failed border cases | 0 |');
    expect(empty).toContain(
      '## Directions\n\n| Information | Timescale | Market | Tests | Withdrawn tests | Tries | Passed | Failed | Aborted | Withdrawn results | Open | Luck bar | Highest t |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n\n## Strategies',
    );
    expect(empty).toContain('## Strategies\n\n| ID | Name | Family | Tests | Last outcome |\n| --- | --- | --- | --- | --- |\n\n## Evidence');
    expect(empty.endsWith('## Evidence\n\nNone: no test passed on unseen real data with a plan made before the run.\n')).toBe(true);
  });
});

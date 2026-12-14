import { describe, expect, it } from 'vitest';
import { genomeR } from '../src/core/lab';
import { FIXED } from '../src/zeropoint/config';
import { generatePath } from '../src/zeropoint/generate';
import { classificationAtr, measurePair, sampleSignalBars } from '../src/zeropoint/mirror';
import { drawGenomes, ruleSettings } from '../src/zeropoint/rules';
import { runZeroPoint } from '../src/zeropoint/run';
import type { PerTradeInterval } from '../src/zeropoint/stats';
import { verdictU0, verdictU1 } from '../src/zeropoint/verdicts';

/** Every number in the tree, with its path. */
function numbers(v: unknown, path = '$', out: [string, number][] = []): [string, number][] {
  if (typeof v === 'number') out.push([path, v]);
  else if (Array.isArray(v)) v.forEach((x, i) => numbers(x, `${path}[${i}]`, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) numbers(x, `${path}.${k}`, out);
  return out;
}

/** Every null in the tree, with its path. */
function nulls(v: unknown, path = '$', out: string[] = []): string[] {
  if (v === null) out.push(path);
  else if (Array.isArray(v)) v.forEach((x, i) => nulls(x, `${path}[${i}]`, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) nulls(x, `${path}.${k}`, out);
  return out;
}

/**
 * Data rows of each table in the report as Markdown renders them, in order: a table starts at a
 * line beginning with a pipe and runs up to the next blank line. Header and separator lines dropped.
 */
function tables(report: string): string[][] {
  const out: string[][] = [];
  let cur: string[] | null = null;
  for (const l of report.split('\n')) {
    if (l === '') cur = null;
    else if (cur) cur.push(l);
    else if (l.startsWith('|')) out.push((cur = [l]));
  }
  return out.map((t) => t.slice(2));
}

/** Every table row begins with a pipe and a blank line closes every table. */
function expectClosedTables(report: string, t: string[][]): void {
  const lines = report.split('\n');
  for (const rows of t) {
    for (const row of rows) expect(row.startsWith('|')).toBe(true);
    expect(lines[lines.indexOf(rows[rows.length - 1]) + 1]).toBe('');
  }
}

const fmt = (v: number | null) => (v === null ? '–' : v.toFixed(4));
const REASONS = ['sl', 'tp', 'signal', 'end'] as const;

describe('zero-point runner', () => {
  const cfg = { ...FIXED, paths: 2, hours: 400, stepsPerHour: [12], stopSlipAtr: [0, 0.2], mirrorK: [1], mirrorPerPath: 3, rules: 5 };
  const result = runZeroPoint(cfg);

  it('measures every group on the tiny run', () => {
    expect(result.config).toBe(cfg);
    expect(result.config).toEqual(cfg);
    expect(Object.keys(result).sort()).toEqual(['checks', 'config', 'mirror', 'report', 'rules', 'verdicts']);
    expect(result.mirror.map((r) => [r.stepsPerHour, r.stopSlipAtr, r.k])).toEqual([
      [12, 0, 1],
      [12, 0.2, 1],
    ]);
    const expectedNulls: string[] = [];
    result.mirror.forEach((row, i) => {
      expect(row.pairs).toBe(6);
      const { A, B, C } = row.classes;
      expect(A.count + B.count + C.count).toBe(6);
      for (const [name, cl] of Object.entries(row.classes)) {
        if (cl.count === 0) {
          expect(cl.meanPairSum).toBeNull();
          expectedNulls.push(`$.mirror[${i}].classes.${name}.meanPairSum`);
        } else expect(Number.isFinite(cl.meanPairSum)).toBe(true);
      }
      const t = row.perTrade;
      expect(t.paths).toBe(2);
      expect(t.trades).toBe(12);
      for (const v of [t.mean, t.se, t.lower, t.upper, t.halfWidth]) expect(Number.isFinite(v)).toBe(true);
      expect(t.lower!).toBeLessThanOrEqual(t.mean!);
      expect(t.upper!).toBeGreaterThanOrEqual(t.mean!);
      expect(['ok', 'not precise enough']).toContain(t.status);
    });
    expect(result.rules.map((r) => [r.stepsPerHour, r.stopSlipAtr])).toEqual([
      [12, 0],
      [12, 0.2],
    ]);
    result.rules.forEach((row, i) => {
      const intervals: [string, PerTradeInterval][] = [
        ['D', row.D],
        ['Rref', row.Rref],
        ['R', row.R],
        ...REASONS.map((x): [string, PerTradeInterval] => [`byReason.${x}.stats`, row.byReason[x].stats]),
      ];
      expect(row.D.trades).toBeGreaterThan(0);
      expect(row.Rref.trades).toBe(row.D.trades);
      expect(row.R.trades).toBe(row.D.trades);
      expect(REASONS.reduce((n, x) => n + row.byReason[x].trades, 0)).toBe(row.D.trades);
      for (const x of REASONS) expect(row.byReason[x].stats.trades).toBe(row.byReason[x].trades);
      for (const [name, t] of intervals) {
        if (t.status === 'not computable') {
          for (const f of ['mean', 'se', 'lower', 'upper', 'halfWidth'] as const) {
            expect(t[f]).toBeNull();
            expectedNulls.push(`$.rules[${i}].${name}.${f}`);
          }
        } else for (const v of [t.mean, t.se, t.lower, t.upper, t.halfWidth]) expect(Number.isFinite(v)).toBe(true);
      }
      // None of the five rules exits at a target on this fixture.
      expect(row.byReason.tp.trades).toBe(0);
      expect(row.byReason.tp.stats.status).toBe('not computable');
    });
    expect(result.checks).toEqual({ mirrorZeroViolations: 0, referenceBarMismatches: 0 });
    expect(result.verdicts).toEqual({ U0: verdictU0(result.rules, result.checks), U1: verdictU1(result.rules) });
    expect(result.verdicts.U1).toBe('not computable');

    // No NaN or Infinity before serialization, and no other nulls after a JSON round trip.
    for (const [path, v] of numbers(result)) if (!Number.isFinite(v)) expect.fail(`${path} is ${v}`);
    const round = JSON.parse(JSON.stringify(result));
    expect(round).toEqual(result);
    expect(nulls(round).sort()).toEqual(expectedNulls.sort());
    expect(nulls(result).sort()).toEqual(expectedNulls.sort());
  });

  it('renders the report from the same result', () => {
    const r = result.report;
    expect(r.split('\n').slice(0, 3)).toEqual([`U0: ${result.verdicts.U0}`, `U1: ${result.verdicts.U1}`, '# Zero-point instrument']);
    expect(r).toContain('| A n | A pair sum | B n | B pair sum | C n | C pair sum |');
    expect(r).toContain('paths: 2, hours: 400, pairs per path: 3');
    expect(r).toContain(`mirror zero violations (X = 0, class A, nonzero pair sum): 0`);
    const t = tables(r);
    expect(t.length).toBe(2);
    const [rows, ruleRows] = t;
    expect(rows.length).toBe(2);
    result.mirror.forEach((row, i) => {
      expect(rows[i].startsWith(`| ${row.stepsPerHour} | ${row.stopSlipAtr} | ${row.k} | 6 | ${row.perTrade.mean!.toFixed(4)} |`)).toBe(true);
      expect(rows[i]).toContain(row.perTrade.status);
    });
    expectClosedTables(r, t);
    const lines = r.split('\n');
    expect(lines[lines.indexOf(rows[1]) + 1]).toBe('');
    expect(lines[lines.indexOf(rows[1]) + 3]).toBe('');
    expect(lines[lines.indexOf(rows[1]) + 2]).toMatch(/^A: the exit bar touches at most one level, or both legs end at the end of the data\. B: .* C: .* divided by 2 × pairs\.$/);
    expect(ruleRows.length).toBe(2);
    result.rules.forEach((row, i) => {
      expect(ruleRows[i].startsWith(`| ${row.stepsPerHour} | ${row.stopSlipAtr} | ${row.D.trades} | ${fmt(row.D.mean)} |`)).toBe(true);
      const cells = ruleRows[i].slice(2, -2).split(' | ');
      expect(cells.length).toBe(35);
      expect(cells.slice(3, 15)).toEqual(
        [row.D, row.Rref, row.R].flatMap((s) => [fmt(s.mean), s.lower === null ? '–' : `${fmt(s.lower)} … ${fmt(s.upper)}`, fmt(s.halfWidth), s.status]),
      );
      REASONS.forEach((x, j) => {
        const s = row.byReason[x].stats;
        expect(cells.slice(15 + 5 * j, 20 + 5 * j)).toEqual([
          String(row.byReason[x].trades),
          fmt(s.mean),
          s.lower === null ? '–' : `${fmt(s.lower)} … ${fmt(s.upper)}`,
          fmt(s.halfWidth),
          s.status,
        ]);
      });
    });
    expect(r).toContain(`reference bar mismatches: ${result.checks.referenceBarMismatches}`);
    expect(r).toContain('D = dir × (engine exit − reference exit) / stop distance');
    expect(r).toContain('if no step there reaches a level, the trade counts as a reference bar mismatch and the reference exit is the engine exit');
    expect(r).toContain('For signal and end exits the reference exit is the engine exit, so D = 0.');
    expect(r).not.toMatch(/NaN|Infinity|undefined/);
  });

  it('is repeatable', () => {
    expect(runZeroPoint(cfg)).toEqual(result);
  });

  it('measures repeated configuration values only once', () => {
    const dup = { ...cfg, stepsPerHour: [12, 12], stopSlipAtr: [0, 0.2, 0, 0.2], mirrorK: [1, 1] };
    const r = runZeroPoint(dup);
    expect(r.config).toBe(dup);
    expect(r.mirror).toEqual(result.mirror);
    for (const row of r.mirror) {
      expect(row.pairs).toBe(6);
      expect(row.perTrade.paths).toBe(2);
      expect(row.perTrade.trades).toBe(12);
    }
    expect(r.checks).toEqual(result.checks);
    expect(r.rules).toEqual(result.rules);
    expect(r.verdicts).toEqual(result.verdicts);
    const t = tables(r.report);
    expect(t.length).toBe(2);
    expect(t[0].length).toBe(2);
    expect(t[1].length).toBe(2);
    expectClosedTables(r.report, t);
  });

  it('matches mirror pairs measured directly', () => {
    for (const row of result.mirror) {
      let pairs = 0;
      let sum = 0;
      const cls = { A: { n: 0, sum: 0 }, B: { n: 0, sum: 0 }, C: { n: 0, sum: 0 } };
      for (let p = 0; p < cfg.paths; p++) {
        const { dataset } = generatePath(cfg, row.stepsPerHour, p);
        const a = classificationAtr(dataset);
        for (const m of sampleSignalBars(cfg, p)) {
          const pair = measurePair(dataset, a, m, row.k, row.stopSlipAtr);
          pairs++;
          sum += pair.pairSum;
          cls[pair.cls].n++;
          cls[pair.cls].sum += pair.pairSum;
        }
      }
      expect(row.pairs).toBe(pairs);
      expect(row.perTrade.mean!).toBeCloseTo(sum / (2 * pairs), 12);
      for (const k of ['A', 'B', 'C'] as const) {
        expect(row.classes[k].count).toBe(cls[k].n);
        if (cls[k].n === 0) expect(row.classes[k].meanPairSum).toBeNull();
        else expect(row.classes[k].meanPairSum!).toBeCloseTo(cls[k].sum / cls[k].n, 12);
      }
    }
  });

  it('matches the lab R of the same rules on the same paths', () => {
    const genomes = drawGenomes(cfg);
    expect(genomes.length).toBe(5);
    for (const row of result.rules) {
      const s = ruleSettings(row.stopSlipAtr);
      const rs: number[] = [];
      for (let p = 0; p < cfg.paths; p++) {
        const { dataset } = generatePath(cfg, row.stepsPerHour, p);
        for (const g of genomes) {
          const seg = genomeR(g, [dataset], s);
          rs.push(...seg.train, ...seg.val, ...seg.hold);
        }
      }
      expect(rs.length).toBeGreaterThan(0);
      const mean = rs.reduce((x, y) => x + y, 0) / rs.length;
      expect(row.R.trades).toBe(rs.length);
      expect(row.D.trades).toBe(rs.length);
      expect(row.Rref.trades).toBe(rs.length);
      expect(row.R.mean!).toBeCloseTo(mean, 12);
      expect(row.Rref.mean!).toBeCloseTo(mean - row.D.mean!, 12);
    }
  });
});

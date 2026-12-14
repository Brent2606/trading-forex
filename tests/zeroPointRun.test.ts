import { describe, expect, it } from 'vitest';
import { FIXED } from '../src/zeropoint/config';
import { runZeroPoint } from '../src/zeropoint/run';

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

describe('zero-point runner', () => {
  const cfg = { ...FIXED, paths: 2, hours: 400, stepsPerHour: [12], stopSlipAtr: [0, 0.2], mirrorK: [1], mirrorPerPath: 3 };
  const result = runZeroPoint(cfg);

  it('measures every group on the tiny run', () => {
    expect(result.config).toBe(cfg);
    expect(result.config).toEqual(cfg);
    expect(Object.keys(result).sort()).toEqual(['checks', 'config', 'mirror', 'report']);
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
    expect(result.checks).toEqual({ mirrorZeroViolations: 0 });

    // No NaN or Infinity before serialization, and no other nulls after a JSON round trip.
    for (const [path, v] of numbers(result)) if (!Number.isFinite(v)) expect.fail(`${path} is ${v}`);
    const round = JSON.parse(JSON.stringify(result));
    expect(round).toEqual(result);
    expect(nulls(round).sort()).toEqual(expectedNulls.sort());
    expect(nulls(result).sort()).toEqual(expectedNulls.sort());
  });

  it('renders the report from the same result', () => {
    const r = result.report;
    expect(r.startsWith('# Zero-point instrument')).toBe(true);
    expect(r).toContain('paths: 2, hours: 400, pairs per path: 3');
    expect(r).toContain(`mirror zero violations (X = 0, class A, nonzero pair sum): 0`);
    const rows = r.split('\n').filter((l) => /^\| \d/.test(l));
    expect(rows.length).toBe(2);
    result.mirror.forEach((row, i) => {
      expect(rows[i].startsWith(`| ${row.stepsPerHour} | ${row.stopSlipAtr} | ${row.k} | 6 | ${row.perTrade.mean!.toFixed(4)} |`)).toBe(true);
      expect(rows[i]).toContain(row.perTrade.status);
    });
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
    expect(r.report.split('\n').filter((l) => /^\| \d/.test(l)).length).toBe(2);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { FIXED } from '../src/zeropoint/config';
import { runZeroPoint } from '../src/zeropoint/run';

// The real reference module, with only referenceTrade wrapped: every stop or target exit becomes a
// reference bar mismatch; signal and end exits are returned unchanged.
vi.mock('../src/zeropoint/reference', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/zeropoint/reference')>();
  return {
    ...real,
    referenceTrade: (...args: Parameters<typeof real.referenceTrade>) => {
      const ref = real.referenceTrade(...args);
      return args[0].reason === 'sl' || args[0].reason === 'tp' ? { ...ref, mismatch: true } : ref;
    },
  };
});

describe('zero-point runner with reference bar mismatches', () => {
  // Regression 5: the mismatch increments in measureRulesOnPath and runZeroPoint. Dropping either
  // makes the reported count differ from the number of stop and target exits, and U0 pass.
  it('counts every forced stop and target mismatch over all rules rows and fails U0', () => {
    const cfg = { ...FIXED, paths: 2, hours: 400, stepsPerHour: [12], stopSlipAtr: [0, 0.2], mirrorK: [1], mirrorPerPath: 3, rules: 5 };
    const r = runZeroPoint(cfg);
    expect(r.rules.map((row) => [row.stepsPerHour, row.stopSlipAtr])).toEqual([
      [12, 0],
      [12, 0.2],
    ]);
    let total = 0;
    for (const row of r.rules) total += row.byReason.sl.trades + row.byReason.tp.trades;
    expect(total).toBeGreaterThan(0);
    expect(r.checks.referenceBarMismatches).toBe(total);
    expect(r.verdicts.U0).toBe('fail');
  });
});

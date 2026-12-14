import { describe, expect, it, vi } from 'vitest';
import { FIXED } from '../src/zeropoint/config';
import { runZeroPoint } from '../src/zeropoint/run';

// The real mirror module, with only measurePair wrapped: every X = 0 pair becomes a class-A pair
// that does not cancel.
vi.mock('../src/zeropoint/mirror', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/zeropoint/mirror')>();
  return {
    ...real,
    measurePair: (...args: Parameters<typeof real.measurePair>) => {
      const pair = real.measurePair(...args);
      return args[4] === 0 ? { ...pair, cls: 'A' as const, pairSum: 0.5 } : pair;
    },
  };
});

describe('zero-point runner with mirror violations', () => {
  it('counts every violating pair and fails U0', () => {
    const cfg = { ...FIXED, paths: 2, hours: 400, stepsPerHour: [12], stopSlipAtr: [0, 0.2], mirrorK: [1], mirrorPerPath: 3, rules: 5 };
    const r = runZeroPoint(cfg);
    expect(r.checks.mirrorZeroViolations).toBe(6);
    expect(r.checks.referenceBarMismatches).toBe(0);
    expect(r.verdicts.U0).toBe('fail');
    expect(r.report.split('\n')[0]).toBe('U0: fail');
  });
});

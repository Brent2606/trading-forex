import { describe, expect, it } from 'vitest';
import type { BtExitReason } from '../src/core/backtest';
import { featuresFor } from '../src/core/lab';
import { FIXED } from '../src/zeropoint/config';
import { generatePath } from '../src/zeropoint/generate';
import { classificationAtr } from '../src/zeropoint/mirror';
import { referenceTrade } from '../src/zeropoint/reference';
import { drawGenomes, ruleSettings, runRuleTrades } from '../src/zeropoint/rules';
import { runZeroPoint } from '../src/zeropoint/run';

const cfg = { ...FIXED, paths: 2, hours: 400, stepsPerHour: [12], stopSlipAtr: [0, 0.2], mirrorK: [1], mirrorPerPath: 3, rules: 10 };
const REASONS: readonly BtExitReason[] = ['sl', 'tp', 'signal', 'end'];

describe('zero-point runner, extra regressions', () => {
  const single12 = runZeroPoint(cfg);

  // Regressions 6 and 7: the rule-group resolution filter and the resolution handed to the step
  // walk. A combined 12 + 60 run must reproduce each single-resolution run row for row.
  it('reproduces each single-resolution run inside a combined 12 and 60 steps run', () => {
    const combined = runZeroPoint({ ...cfg, stepsPerHour: [12, 60] });
    expect(combined.checks.referenceBarMismatches).toBe(0);
    for (const n of [12, 60]) {
      const one = n === 12 ? single12 : runZeroPoint({ ...cfg, stepsPerHour: [n] });
      expect(one.rules.length).toBe(2);
      expect(one.mirror.length).toBe(2);
      expect(one.rules.every((r) => r.stepsPerHour === n)).toBe(true);
      expect(one.mirror.every((r) => r.stepsPerHour === n)).toBe(true);
      expect(combined.rules.filter((r) => r.stepsPerHour === n)).toEqual(one.rules);
      expect(combined.mirror.filter((r) => r.stepsPerHour === n)).toEqual(one.mirror);
    }
  });

  // Regressions 6–8: every rules row against an independent trade-level recomputation. Catches a
  // D/Rref swap, a zero tpAtr passed to referenceTrade and trades booked under the wrong reason.
  it('matches an independent trade-level recomputation of every rules row', () => {
    expect(single12.rules.map((r) => [r.stepsPerHour, r.stopSlipAtr])).toEqual([
      [12, 0],
      [12, 0.2],
    ]);
    const genomes = drawGenomes(cfg);
    for (const row of single12.rules) {
      const s = ruleSettings(row.stopSlipAtr);
      let n = 0;
      let sumD = 0;
      let sumRref = 0;
      let sumR = 0;
      const byReason: Record<BtExitReason, { n: number; sum: number }> = {
        sl: { n: 0, sum: 0 },
        tp: { n: 0, sum: 0 },
        signal: { n: 0, sum: 0 },
        end: { n: 0, sum: 0 },
      };
      for (let p = 0; p < cfg.paths; p++) {
        const { steps, dataset } = generatePath(cfg, row.stepsPerHour, p);
        const a = classificationAtr(dataset);
        const f = featuresFor(dataset.candles);
        for (const g of genomes) {
          for (const { trade, R } of runRuleTrades(dataset, g, f, s)) {
            const ref = referenceTrade(trade, R, g.slAtr, g.tpAtr, a, steps, row.stepsPerHour);
            n++;
            sumD += ref.D;
            sumRref += ref.Rref;
            sumR += R;
            byReason[trade.reason].n++;
            byReason[trade.reason].sum += ref.D;
          }
        }
      }
      expect(n).toBeGreaterThan(0);
      expect(row.D.trades).toBe(n);
      expect(row.Rref.trades).toBe(n);
      expect(row.R.trades).toBe(n);
      expect(row.D.mean).not.toBeNull();
      expect(row.Rref.mean).not.toBeNull();
      expect(row.R.mean).not.toBeNull();
      expect(row.D.mean!).toBeCloseTo(sumD / n, 12);
      expect(row.Rref.mean!).toBeCloseTo(sumRref / n, 12);
      expect(row.R.mean!).toBeCloseTo(sumR / n, 12);
      expect(row.byReason.tp.trades).toBeGreaterThan(0);
      for (const reason of REASONS) {
        const exp = byReason[reason];
        const got = row.byReason[reason];
        expect(got.trades).toBe(exp.n);
        expect(got.stats.trades).toBe(exp.n);
        expect(exp.n).toBeGreaterThan(0);
        expect(got.stats.mean).not.toBeNull();
        expect(got.stats.mean!).toBeCloseTo(exp.sum / exp.n, 12);
      }
    }
  });
});

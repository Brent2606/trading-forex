import { describe, expect, it } from 'vitest';
import { randomGenome } from '../src/core/genome';
import { featuresFor, genomeR } from '../src/core/lab';
import { Rng } from '../src/core/rng';
import { FIXED } from '../src/zeropoint/config';
import { generatePath } from '../src/zeropoint/generate';
import { drawGenomes, ruleSettings, runRuleTrades } from '../src/zeropoint/rules';

describe('zero-point random lab rules', () => {
  it('fixes 300 rules drawn from seed 2026', () => {
    expect(FIXED.rules).toBe(300);
    expect(FIXED.ruleSeed).toBe(2026);
  });

  it('takes the first draws of one seeded Rng, in order', () => {
    const rng = new Rng(2026);
    const expected = Array.from({ length: 5 }, () => randomGenome(rng));
    expect(drawGenomes({ ...FIXED, rules: 5 })).toEqual(expected);
    expect(drawGenomes({ ...FIXED, rules: 0 })).toEqual([]);
  });

  it('gives the same R per trade as the lab on a generated path', () => {
    const cfg = { ...FIXED, hours: 400, rules: 5 };
    const { dataset: ds } = generatePath(cfg, 12, 0);
    const f = featuresFor(ds.candles);
    let nonEmpty = 0;
    for (const X of [0, 0.2]) {
      const s = ruleSettings(X);
      expect(s.stopSlipAtr).toBe(X);
      expect(s.commissionPerLot).toBe(0);
      for (const g of drawGenomes(cfg)) {
        const actual = runRuleTrades(ds, g, f, s).map((t) => t.R);
        const seg = genomeR(g, [ds], s);
        const lab = [...seg.train, ...seg.val, ...seg.hold];
        expect(actual.length).toBe(lab.length);
        for (let i = 0; i < lab.length; i++) expect(actual[i] === lab[i]).toBe(true);
        if (actual.length > 0) nonEmpty++;
      }
    }
    expect(nonEmpty).toBeGreaterThan(0);
  });
});

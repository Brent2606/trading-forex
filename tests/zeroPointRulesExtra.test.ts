import { describe, expect, it } from 'vitest';
import type { Genome } from '../src/core/genome';
import { featuresFor, genomeR } from '../src/core/lab';
import { FIXED } from '../src/zeropoint/config';
import { generatePath } from '../src/zeropoint/generate';
import { ruleSettings, runRuleTrades } from '../src/zeropoint/rules';

describe('zero-point random lab rules, exit coverage', () => {
  // Regression 10: tpAtr and exitOnOpposite passed to the backtest. This genome makes both target
  // and opposite-signal exits, so dropping either changes the exits and the R sequence vs genomeR.
  it.each([0, 0.2])('matches genomeR with signal and target exits at X = %s', (X) => {
    const g: Genome = { strategy: 'macd-cross', params: { fast: 4, slow: 26, signal: 15 }, slAtr: 3.7, tpAtr: 2.3, trend: 0, exitOnOpposite: true, sessions: 27, vol: 0 };
    const { dataset: ds } = generatePath({ ...FIXED, hours: 400 }, 12, 0);
    const f = featuresFor(ds.candles);
    const s = ruleSettings(X);
    const trades = runRuleTrades(ds, g, f, s);
    expect(trades.filter((t) => t.trade.reason === 'signal').length).toBeGreaterThan(0);
    expect(trades.filter((t) => t.trade.reason === 'tp').length).toBeGreaterThan(0);
    const actual = trades.map((t) => t.R);
    const seg = genomeR(g, [ds], s);
    const lab = [...seg.train, ...seg.val, ...seg.hold];
    expect(actual.length).toBe(lab.length);
    for (let i = 0; i < lab.length; i++) expect(actual[i] === lab[i]).toBe(true);
  });
});

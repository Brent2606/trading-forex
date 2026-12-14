import { describe, expect, it } from 'vitest';
import { addRuleTrade, newRulePathSums, poolRuleGroup, type RuleRow } from '../src/zeropoint/rules';
import type { PerTradeInterval } from '../src/zeropoint/stats';
import { verdictU0, verdictU1 } from '../src/zeropoint/verdicts';

/** A computable interval; the status follows the half-width as in perTradeInterval. */
function iv(mean: number, se: number, bounds?: { lower: number; upper: number; halfWidth: number }): PerTradeInterval {
  const halfWidth = bounds?.halfWidth ?? 1.96 * se;
  const lower = bounds?.lower ?? mean - halfWidth;
  const upper = bounds?.upper ?? mean + halfWidth;
  return { paths: 2, trades: 10, mean, se, lower, upper, halfWidth, status: halfWidth > 0.005 ? 'not precise enough' : 'ok' };
}

const NC: PerTradeInterval = { paths: 1, trades: 3, mean: null, se: null, lower: null, upper: null, halfWidth: null, status: 'not computable' };
const GOOD = iv(-0.01, 0.001);

function row(stepsPerHour: number, X: number, o: { D?: PerTradeInterval; Rref?: PerTradeInterval; sl?: PerTradeInterval; tp?: PerTradeInterval } = {}): RuleRow {
  const reason = (stats: PerTradeInterval) => ({ trades: stats.trades, stats });
  return {
    stepsPerHour,
    stopSlipAtr: X,
    D: o.D ?? GOOD,
    Rref: o.Rref ?? iv(0, 0.1),
    R: iv(0, 0.1),
    byReason: { sl: reason(o.sl ?? GOOD), tp: reason(o.tp ?? GOOD), signal: reason(NC), end: reason(NC) },
  };
}

const OK = { mirrorZeroViolations: 0, referenceBarMismatches: 0 };

describe('U0', () => {
  it('passes at exactly three standard errors and fails just beyond', () => {
    expect(verdictU0([row(12, 0, { Rref: iv(-0.75, 0.25) })], OK)).toBe('pass');
    expect(verdictU0([row(12, 0, { Rref: iv(-0.7500001, 0.25) })], OK)).toBe('fail');
  });

  it('fails on each condition by itself', () => {
    const rows = [row(12, 0, { Rref: iv(0.1, 0.25) }), row(60, 0, { Rref: iv(-0.1, 0.25) })];
    expect(verdictU0(rows, OK)).toBe('pass');
    expect(verdictU0(rows, { mirrorZeroViolations: 1, referenceBarMismatches: 0 })).toBe('fail');
    expect(verdictU0(rows, { mirrorZeroViolations: 0, referenceBarMismatches: 1 })).toBe('fail');
    expect(verdictU0([rows[0], row(60, 0, { Rref: iv(0.8, 0.25) })], OK)).toBe('fail');
  });

  it('uses a computable Rref interval whatever its width, and only X = 0 rows', () => {
    const wide = iv(0.5, 0.5);
    expect(wide.status).toBe('not precise enough');
    expect(verdictU0([row(12, 0, { Rref: wide }), row(12, 0.2, { Rref: NC })], OK)).toBe('pass');
  });

  it('is not computable without X = 0 rows or with an unavailable Rref, before any failure', () => {
    expect(verdictU0([], OK)).toBe('not computable');
    expect(verdictU0([row(12, 0.2)], OK)).toBe('not computable');
    const bad = { mirrorZeroViolations: 3, referenceBarMismatches: 2 };
    expect(verdictU0([row(12, 0, { Rref: iv(5, 0.1) }), row(60, 0, { Rref: NC })], bad)).toBe('not computable');
  });

  it('is not computable with no paths or one contributing path', () => {
    expect(verdictU0([poolRuleGroup(12, 0, [])], OK)).toBe('not computable');
    const one = newRulePathSums();
    addRuleTrade(one, 'sl', 0.1, -1.1, -1);
    addRuleTrade(one, 'tp', -0.1, 1.1, 1);
    expect(verdictU0([poolRuleGroup(12, 0, [one, newRulePathSums()])], OK)).toBe('not computable');
  });
});

describe('U1', () => {
  it('passes when D, stop and target exits are all precisely below zero', () => {
    expect(verdictU1([row(12, 0.2), row(60, 0.2)])).toBe('pass');
  });

  it('fails on an upper end of exactly zero', () => {
    const zero = iv(-0.002, 0.001, { lower: -0.004, upper: 0, halfWidth: 0.002 });
    expect(verdictU1([row(12, 0.2, { tp: zero })])).toBe('fail');
    expect(verdictU1([row(12, 0.2, { D: zero })])).toBe('fail');
  });

  it('fails when only the stop interval reaches zero', () => {
    expect(verdictU1([row(12, 0.2, { sl: iv(0.001, 0.001) }), row(60, 0.2)])).toBe('fail');
  });

  it('accepts a half-width of exactly 0.005 and reports a wider one before the upper end', () => {
    expect(verdictU1([row(12, 0.2, { sl: iv(-0.01, 0, { lower: -0.015, upper: -0.005, halfWidth: 0.005 }) })])).toBe('pass');
    const wideAndPositive = iv(0.1, 0.004);
    expect(wideAndPositive.halfWidth!).toBeGreaterThan(0.005);
    expect(verdictU1([row(12, 0.2, { sl: wideAndPositive })])).toBe('not precise enough');
    expect(verdictU1([row(12, 0.2, { D: iv(-0.1, 0.004) })])).toBe('not precise enough');
  });

  it('is not computable without X = 0.2 rows or with any unavailable interval, before imprecision or failure', () => {
    expect(verdictU1([])).toBe('not computable');
    expect(verdictU1([row(12, 0)])).toBe('not computable');
    expect(verdictU1([row(12, 0.2, { sl: iv(0.1, 0.004), tp: NC })])).toBe('not computable');
    expect(verdictU1([row(12, 0.2, { sl: iv(0.1, 0.001) }), row(60, 0.2, { D: NC })])).toBe('not computable');
    // An X = 0 row does not take part.
    expect(verdictU1([row(12, 0.2), row(12, 0, { D: NC, sl: NC, tp: NC })])).toBe('pass');
  });

  it('is not computable with no paths or one contributing path', () => {
    expect(verdictU1([poolRuleGroup(12, 0.2, [])])).toBe('not computable');
    const one = newRulePathSums();
    addRuleTrade(one, 'sl', -0.1, -0.9, -1);
    addRuleTrade(one, 'tp', -0.1, 1.1, 1);
    expect(verdictU1([poolRuleGroup(12, 0.2, [one])])).toBe('not computable');
  });
});

describe('rule pooling', () => {
  // Three paths with 3, 1 and 2 trades: pooled by trade, not by averaging path means.
  const p1 = newRulePathSums();
  addRuleTrade(p1, 'sl', 0.1, -0.9, -0.8);
  addRuleTrade(p1, 'sl', 0.3, -1.0, -0.7);
  addRuleTrade(p1, 'signal', 0, 0.5, 0.5);
  const p2 = newRulePathSums();
  addRuleTrade(p2, 'sl', 0.5, -1.5, -1);
  const p3 = newRulePathSums();
  addRuleTrade(p3, 'tp', -0.1, 1.1, 1);
  addRuleTrade(p3, 'signal', 0, 0.2, 0.2);
  const r = poolRuleGroup(60, 0.2, [p1, p2, p3]);

  it('keeps the group keys', () => {
    expect([r.stepsPerHour, r.stopSlipAtr]).toEqual([60, 0.2]);
  });

  it('pools D, Rref and R by trade with path-clustered errors', () => {
    // D: path sums 0.4, 0.5, −0.1 over 3, 1, 2 trades; mean 0.8 / 6 (path means would give 0.1944).
    const mean = 0.8 / 6;
    const se = Math.sqrt(1.5 * ((0.4 - 3 * mean) ** 2 + (0.5 - mean) ** 2 + (-0.1 - 2 * mean) ** 2)) / 6;
    expect(r.D.paths).toBe(3);
    expect(r.D.trades).toBe(6);
    expect(r.D.mean!).toBeCloseTo(mean, 12);
    expect(r.D.se!).toBeCloseTo(se, 12);
    expect(r.D.halfWidth!).toBeCloseTo(1.96 * se, 12);
    expect(r.R.trades).toBe(6);
    expect(r.R.mean!).toBeCloseTo((-1.0 - 1 + 1.2) / 6, 12);
    expect(r.Rref.trades).toBe(6);
    expect(r.Rref.mean!).toBeCloseTo((-1.4 - 1.5 + 1.3) / 6, 12);
  });

  it('splits D by exit reason, with an empty bucket', () => {
    // sl: 0.4 over 2 trades and 0.5 over 1 trade; mean 0.3 (path means would give 0.35).
    const sl = r.byReason.sl;
    expect(sl.trades).toBe(3);
    expect(sl.stats.paths).toBe(2);
    expect(sl.stats.mean!).toBeCloseTo(0.3, 12);
    expect(sl.stats.se!).toBeCloseTo(Math.sqrt(2 * ((0.4 - 0.6) ** 2 + (0.5 - 0.3) ** 2)) / 3, 12);

    expect(r.byReason.tp.trades).toBe(1);
    expect(r.byReason.tp.stats.status).toBe('not computable');

    expect(r.byReason.signal.trades).toBe(2);
    expect(r.byReason.signal.stats.mean).toBe(0);
    expect(r.byReason.signal.stats.se).toBe(0);

    expect(r.byReason.end).toEqual({
      trades: 0,
      stats: { paths: 0, trades: 0, mean: null, se: null, lower: null, upper: null, halfWidth: null, status: 'not computable' },
    });
  });
});

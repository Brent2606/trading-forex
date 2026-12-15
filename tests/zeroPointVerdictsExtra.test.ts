import { describe, expect, it } from 'vitest';
import type { RuleRow } from '../src/zeropoint/rules';
import type { PerTradeInterval } from '../src/zeropoint/stats';
import { verdictU1 } from '../src/zeropoint/verdicts';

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

const ZERO = iv(-0.002, 0.001, { lower: -0.004, upper: 0, halfWidth: 0.002 });
const WIDE = iv(-0.1, 0.004);

describe('U1, second X = 0.2 row', () => {
  // Regression 9: every interval of every X = 0.2 row is checked. Precondition: both rows good pass.
  it('passes with two good rows', () => {
    expect(WIDE.halfWidth!).toBeGreaterThan(0.005);
    expect(WIDE.upper!).toBeLessThan(0);
    expect(verdictU1([row(12, 0.2), row(60, 0.2)])).toBe('pass');
  });

  // Regression 9: a strict "upper < 0" check on D, sl and tp of the second row; '<=' or skipping
  // the field or the row would pass.
  it.each(['D', 'sl', 'tp'] as const)('fails when only the second row %s interval reaches exactly zero', (field) => {
    expect(verdictU1([row(12, 0.2), row(60, 0.2, { [field]: ZERO })])).toBe('fail');
  });

  // Regression 9: the half-width check on D, sl and tp of the second row; skipping the field or
  // the row would pass a wide but negative interval.
  it.each(['D', 'sl', 'tp'] as const)('is not precise enough when only the second row %s interval is too wide', (field) => {
    expect(verdictU1([row(12, 0.2), row(60, 0.2, { [field]: WIDE })])).toBe('not precise enough');
  });
});

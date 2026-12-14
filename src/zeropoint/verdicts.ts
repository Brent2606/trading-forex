import type { RuleRow } from './rules';
import { MAX_HALF_WIDTH, type PerTradeInterval } from './stats';

export type Verdict = 'pass' | 'fail' | 'not precise enough' | 'not computable';

export interface ZeroPointChecks {
  mirrorZeroViolations: number;
  referenceBarMismatches: number;
}

/**
 * U0, without slippage: no mirror violation, no reference bar mismatch, and every Rref mean
 * within three standard errors of zero (inclusive). A computable interval counts whatever its width.
 */
export function verdictU0(rules: readonly RuleRow[], checks: ZeroPointChecks): Verdict {
  const rows = rules.filter((r) => r.stopSlipAtr === 0);
  if (rows.length === 0 || rows.some((r) => r.Rref.status === 'not computable')) return 'not computable';
  if (checks.mirrorZeroViolations !== 0 || checks.referenceBarMismatches !== 0) return 'fail';
  return rows.every((r) => Math.abs(r.Rref.mean!) <= 3 * r.Rref.se!) ? 'pass' : 'fail';
}

/** U1, at X = 0.2: D overall, for stop exits and for target exits all below zero, precisely enough. */
export function verdictU1(rules: readonly RuleRow[]): Verdict {
  const rows = rules.filter((r) => r.stopSlipAtr === 0.2);
  const intervals: PerTradeInterval[] = rows.flatMap((r) => [r.D, r.byReason.sl.stats, r.byReason.tp.stats]);
  if (rows.length === 0 || intervals.some((t) => t.status === 'not computable')) return 'not computable';
  if (intervals.some((t) => t.halfWidth! > MAX_HALF_WIDTH)) return 'not precise enough';
  return intervals.every((t) => t.upper! < 0) ? 'pass' : 'fail';
}

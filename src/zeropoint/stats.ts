/** Sum of the per-trade values of one path, and its number of trades. */
export interface PathSummary {
  sum: number;
  count: number;
}

export type IntervalStatus = 'ok' | 'not precise enough' | 'not computable';

export interface PerTradeInterval {
  /** Paths with at least one trade. */
  paths: number;
  trades: number;
  mean: number | null;
  se: number | null;
  lower: number | null;
  upper: number | null;
  halfWidth: number | null;
  status: IntervalStatus;
}

/** A 95% interval is precise enough when its half-width is at most this. */
export const MAX_HALF_WIDTH = 0.005;

function notComputable(paths: number, trades: number): PerTradeInterval {
  return { paths, trades, mean: null, se: null, lower: null, upper: null, halfWidth: null, status: 'not computable' };
}

/**
 * Trade-weighted mean per trade with a path-clustered standard error: paths are the independent
 * units, trades within a path are not assumed independent. Only paths with trades count. A
 * non-finite input or result makes the interval not computable rather than reporting it.
 */
export function perTradeInterval(paths: readonly PathSummary[]): PerTradeInterval {
  const used = paths.filter((s) => s.count > 0);
  const P = used.length;
  let N = 0;
  let S = 0;
  for (const s of used) {
    N += s.count;
    S += s.sum;
  }
  const trades = Number.isFinite(N) ? N : 0;
  if (P < 2) return notComputable(P, trades);
  if (used.some((s) => !Number.isFinite(s.sum) || !Number.isFinite(s.count))) return notComputable(P, trades);
  const mean = S / N;
  let ss = 0;
  for (const s of used) ss += (s.sum - mean * s.count) ** 2;
  const se = Math.sqrt((P / (P - 1)) * ss) / N;
  const halfWidth = 1.96 * se;
  const lower = mean - halfWidth;
  const upper = mean + halfWidth;
  if (![N, mean, se, halfWidth, lower, upper].every(Number.isFinite)) return notComputable(P, trades);
  return { paths: P, trades: N, mean, se, lower, upper, halfWidth, status: halfWidth > MAX_HALF_WIDTH ? 'not precise enough' : 'ok' };
}

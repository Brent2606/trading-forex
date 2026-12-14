import type { BtTrade } from '../core/backtest';

/**
 * STEP REFERENCE
 *
 * The engine sees only hourly candles: inside a bar that touches both levels it assumes the stop
 * came first, and it fills a stop at the stop price (minus slippage) unless the bar opens beyond
 * it. The synthetic path also has the steps the candles were folded from, so the true order and
 * the true fill are known: the first step that touches or crosses a level, at that step's price.
 * D is how much better the engine's exit is than that, in units of the stop distance.
 */

export interface ReferenceTrade {
  /** Exit price on the step path; the engine's exit for `signal`, `end` and a missed level. */
  exitRef: number;
  /** Hour of the reference exit; the engine's exit hour when not walked, null when no level was reached. */
  hour: number | null;
  /** A walked trade whose first touch is not in the engine's exit hour, or that never touched a level. */
  mismatch: boolean;
  /** dir × (engine exit − reference exit) / stop distance. */
  D: number;
  /** R − D: the trade's R with the reference exit. */
  Rref: number;
}

/**
 * Reference exit of one engine trade. `a` is ATR(14) of the candles (classificationAtr), `steps`
 * the step prices the candles were folded from at `stepsPerHour` steps per hour. Pure; never throws.
 */
export function referenceTrade(
  trade: BtTrade,
  R: number,
  slAtr: number,
  tpAtr: number,
  a: Float64Array,
  steps: Float64Array,
  stepsPerHour: number,
): ReferenceTrade {
  const i = trade.entryIdx - 1;
  const dir = trade.side === 'buy' ? 1 : -1;
  const d = slAtr * a[i];
  const stop = trade.entry - dir * d;
  const target = tpAtr > 0 ? trade.entry + dir * (tpAtr * a[i]) : null;
  let exitRef = trade.exit;
  let hour: number | null = trade.exitIdx;
  let mismatch = false;
  if (trade.reason === 'sl' || trade.reason === 'tp') {
    const end = Math.min((trade.exitIdx + 1) * stepsPerHour, steps.length);
    let found = -1;
    for (let j = trade.entryIdx * stepsPerHour; j < end; j++) {
      const x = steps[j];
      const hit = dir > 0 ? x <= stop || (target !== null && x >= target) : x >= stop || (target !== null && x <= target);
      if (hit) {
        found = j;
        break;
      }
    }
    if (found < 0) {
      hour = null;
      mismatch = true;
    } else {
      exitRef = steps[found];
      hour = Math.floor(found / stepsPerHour);
      mismatch = hour !== trade.exitIdx;
    }
  }
  const D = (dir * (trade.exit - exitRef)) / d;
  return { exitRef, hour, mismatch, D, Rref: R - D };
}

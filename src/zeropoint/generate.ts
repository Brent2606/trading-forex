import type { Candle } from '../core/candles';
import type { Dataset } from '../core/lab';
import { Rng } from '../core/rng';
import type { ZeroPointConfig } from './config';

/** Open time of the first synthetic hour (Monday 6 January 2020, 00:00 UTC). */
export const ZERO_POINT_T0 = Date.UTC(2020, 0, 6);
const HOUR_MS = 3_600_000;

/**
 * Calm (false) or busy (true) for every hour of path p. Hour 0 is calm; every later hour takes
 * exactly one uniform draw, so the sequence is the same at every resolution.
 */
export function hourlyRegimes(cfg: ZeroPointConfig, p: number): boolean[] {
  const rng = new Rng(cfg.seeds.regime + p);
  const busy: boolean[] = new Array(cfg.hours);
  let cur = false;
  for (let i = 0; i < cfg.hours; i++) {
    if (i > 0) {
      const u = rng.next();
      if (u < (cur ? cfg.pBusyToCalm : cfg.pCalmToBusy)) cur = !cur;
    }
    busy[i] = cur;
  }
  return busy;
}

/**
 * Synthetic path p at n steps per hour: the step prices and the hourly candles folded from them.
 * Simulated prices only.
 */
export function generatePath(cfg: ZeroPointConfig, stepsPerHour: number, p: number): { steps: Float64Array; dataset: Dataset } {
  const n = stepsPerHour;
  if (!Number.isInteger(n) || n < 1) throw new Error(`stepsPerHour must be a positive integer, got ${n}`);
  if (!Number.isInteger(cfg.hours) || cfg.hours < 1) throw new Error(`hours must be a positive integer, got ${cfg.hours}`);
  const busy = hourlyRegimes(cfg, p);
  const stepRng = new Rng(cfg.seeds.step + p);
  const sdCalm = cfg.sigmaCalm / Math.sqrt(n);
  const sdBusy = cfg.sigmaBusy / Math.sqrt(n);
  const total = cfg.hours * n;
  const x = new Float64Array(total);
  x[0] = cfg.startPrice;
  for (let j = 1; j < total; j++) {
    const sd = busy[Math.floor(j / n)] ? sdBusy : sdCalm;
    x[j] = x[j - 1] + sd * stepRng.normal();
  }
  const candles: Candle[] = new Array(cfg.hours);
  for (let i = 0; i < cfg.hours; i++) {
    const start = i * n;
    let h = x[start];
    let l = x[start];
    for (let j = start + 1; j < start + n; j++) {
      const v = x[j];
      if (v > h) h = v;
      if (v < l) l = v;
    }
    candles[i] = { t: ZERO_POINT_T0 + i * HOUR_MS, o: x[start], h, l, c: x[start + n - 1], v: 1 };
  }
  return { steps: x, dataset: { symbol: 'EURUSD', pip: 0.0001, spreadPips: 0, conv: { kind: 'one' }, candles } };
}

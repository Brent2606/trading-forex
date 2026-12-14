import type { Regime } from '../core/analytics';
import { atr } from '../core/indicators';
import type { BtTrade } from '../core/backtest';
import type { Candle } from '../core/candles';

/** The nine known regime labels, in the declaration order of `Regime`. */
export const REGIME_LABELS = ['up-low', 'up-normal', 'up-high', 'down-low', 'down-normal', 'down-high', 'range-low', 'range-normal', 'range-high'] as const;

export type RegimeLabel = (typeof REGIME_LABELS)[number];

export interface ForwardMove {
  /** Mean signed move in origin ATRs; null without observations. */
  mean: number | null;
  /** Standard error clustered by origin UTC day; null below two days or when it is negligible against `size`. */
  se: number | null;
  /** `mean / se`; null whenever `se` is null. */
  t: number | null;
  /** Number of UTC days with at least one observation. */
  days: number;
}

export interface ForwardRow {
  label: RegimeLabel;
  h: number;
  /** Eligible origins with this label. */
  n: number;
  /** Share of all eligible origins at this horizon that carry this label; null when there are none. */
  baseRate: number | null;
  /** Share of this label's origins whose label h bars later is the same; null when n is 0. */
  persistence: number | null;
  move: ForwardMove;
  /** Mean absolute move in origin ATRs; null when n is 0. */
  size: number | null;
  /** `size` divided by the mean absolute move of all eligible origins at this horizon; null when either is missing or that mean is 0. */
  sizeRatio: number | null;
}

export interface ForwardResult {
  horizons: number[];
  rows: ForwardRow[];
}

const ATR_MIN = 1e-9;
const ATR_MAX = 1e9;
const PRICE_MIN = 1e-6;
const PRICE_MAX = 1e9;
const DAY_MS = 86_400_000;

const inRange = (x: unknown, lo: number, hi: number): x is number => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;

const LABEL_INDEX = new Map<unknown, number>(REGIME_LABELS.map((l, i) => [l, i]));

interface Acc {
  n: number;
  matches: number;
  sum: number;
  abs: number;
  days: Map<number, { s: number; n: number }>;
}

/**
 * What a regime label says about the next bars. For every horizon h, each origin bar i with a known label, a bar
 * i + h inside the series, a usable ATR(14) at i, usable closes at i and i + h and a finite time contributes one
 * move `(close[i+h] - close[i]) / atr[i]`. Ineligible values exclude the origin; they never throw. Rows come in
 * horizon order and then in `REGIME_LABELS` order, nine per horizon.
 */
export function regimeForward(candles: readonly Candle[], labels: readonly Regime[], horizons: readonly number[] = [1, 4, 24]): ForwardResult {
  if (labels.length !== candles.length) throw new RangeError('labels and candles must have the same length');
  if (horizons.length === 0) throw new RangeError('at least one horizon is needed');
  const seen = new Set<number>();
  for (const h of horizons) {
    if (typeof h !== 'number' || !Number.isInteger(h) || h < 1) throw new RangeError('horizons must be positive integers');
    if (seen.has(h)) throw new RangeError('horizons must not repeat');
    seen.add(h);
  }
  const a = atr(candles, 14);
  const rows: ForwardRow[] = [];
  for (const h of horizons) {
    const accs: Acc[] = REGIME_LABELS.map(() => ({ n: 0, matches: 0, sum: 0, abs: 0, days: new Map() }));
    let total = 0;
    let totalAbs = 0;
    for (let i = 0; i + h < candles.length; i++) {
      const k = LABEL_INDEX.get(labels[i]);
      if (k === undefined) continue;
      const atrI = a[i];
      const from = candles[i];
      const to = candles[i + h];
      if (!inRange(atrI, ATR_MIN, ATR_MAX)) continue;
      if (!from || !to || !inRange(from.c, PRICE_MIN, PRICE_MAX) || !inRange(to.c, PRICE_MIN, PRICE_MAX)) continue;
      if (typeof from.t !== 'number' || !Number.isFinite(from.t)) continue;
      const m = (to.c - from.c) / atrI;
      const acc = accs[k];
      acc.n++;
      if (labels[i + h] === labels[i]) acc.matches++;
      acc.sum += m;
      acc.abs += Math.abs(m);
      const day = Math.floor(from.t / DAY_MS);
      const cell = acc.days.get(day);
      if (cell) {
        cell.s += m;
        cell.n++;
      } else acc.days.set(day, { s: m, n: 1 });
      total++;
      totalAbs += Math.abs(m);
    }
    const meanAbs = total > 0 ? totalAbs / total : null;
    REGIME_LABELS.forEach((label, k) => {
      const acc = accs[k];
      const n = acc.n;
      const mean = n > 0 ? acc.sum / n : null;
      const size = n > 0 ? acc.abs / n : null;
      const G = acc.days.size;
      let se: number | null = null;
      let t: number | null = null;
      if (mean !== null && size !== null && G >= 2) {
        let ss = 0;
        for (const { s, n: ng } of acc.days.values()) ss += (s - ng * mean) ** 2;
        const value = Math.sqrt((G / (G - 1)) * ss) / n;
        if (!(value <= 1e-12 * size)) {
          se = value;
          t = mean / value;
        }
      }
      rows.push({
        label,
        h,
        n,
        baseRate: total > 0 ? n / total : null,
        persistence: n > 0 ? acc.matches / n : null,
        move: { mean, se, t, days: G },
        size,
        sizeRatio: size !== null && meanAbs !== null && meanAbs !== 0 ? size / meanAbs : null,
      });
    });
  }
  return { horizons: [...horizons], rows };
}

/**
 * The regime label of the signal bar for each trade, in input order: the bar before the entry bar, because the
 * backtest fills at the open of the bar after the signal and the entry bar's own label is not known at the fill.
 * `unknown` when that index is not an integer inside the labels.
 */
export function labelAtEntry(trades: readonly BtTrade[], labels: readonly Regime[]): Regime[] {
  return trades.map((trade) => {
    const e: unknown = trade?.entryIdx;
    if (typeof e !== 'number') return 'unknown';
    const i = e - 1;
    if (!Number.isInteger(i) || i < 0 || i >= labels.length) return 'unknown';
    return labels[i] ?? 'unknown';
  });
}

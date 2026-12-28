import { bucketStart, TF_MS, type Candle, type Timeframe } from './candles';
import { DAY, HOUR, isFxOpen } from './time';

/** What a price series has to meet before anything is decided on it. A rule that is left out is not checked. */
export interface SeriesRules {
  /** Longest time between two bars. Weekends with holidays stay well under five days. */
  maxHole?: number;
  /** Share of the bars in market hours that may be missing between the first and the last one. */
  maxMissing?: number;
  /** The newest bar starts no longer than `maxAge` before `now` and no more than `maxAhead` after it. */
  now?: number;
  maxAge?: number;
  maxAhead?: number;
}

export const MAX_HOLE = 5 * DAY;
export const MAX_MISSING = 0.1;
/** A price that changes by half from one bar to the next, or within one, is a mistake and not a move. */
const MAX_MOVE = 1.5;

const when = (t: number) => (Number.isFinite(t) && Math.abs(t) < 8.64e15 ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : String(t));

/**
 * What is wrong with a price series, in a few words, or '' when nothing is. A series with a
 * problem is not used: every signal and score made on it would look as good as a real one.
 */
export function seriesProblem(candles: readonly Candle[], tf: Timeframe, rules: SeriesRules = {}): string {
  if (!candles.length) return 'no bars';
  let prev: Candle | null = null;
  for (const c of candles) {
    if (!Number.isInteger(c.t) || c.t <= 0) return `a bar without a valid time (${when(c.t)})`;
    if (![c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x) && x > 0) || c.h < Math.max(c.o, c.c) || c.l > Math.min(c.o, c.c) || c.h > c.l * MAX_MOVE) {
      return `impossible prices in the bar of ${when(c.t)}`;
    }
    // Bars of four hours and a day start at another hour with every broker.
    if (TF_MS[tf] <= HOUR && bucketStart(c.t, tf) !== c.t) return `the bar of ${when(c.t)} does not start on the ${tf} grid`;
    if (prev) {
      if (c.t === prev.t) return `the bar of ${when(c.t)} is there twice`;
      if (c.t < prev.t) return `the bar of ${when(c.t)} comes after a later one`;
      if (rules.maxHole !== undefined && c.t - prev.t > rules.maxHole) return `no bars between ${when(prev.t)} and ${when(c.t)}`;
      if (c.o > prev.c * MAX_MOVE || prev.c > c.o * MAX_MOVE) return `the price jumps from ${prev.c} to ${c.o} at ${when(c.t)}`;
    }
    prev = c;
  }
  const first = candles[0].t;
  const last = candles[candles.length - 1].t;
  if (rules.now !== undefined) {
    if (rules.maxAhead !== undefined && last > rules.now + rules.maxAhead) return `the newest bar is in the future (${when(last)})`;
    if (rules.maxAge !== undefined && last < rules.now - rules.maxAge) return `the newest bar is old (${when(last)})`;
  }
  if (rules.maxMissing !== undefined) {
    // Hour by hour, as the market opens and closes on the hour. Shorter bars all count within their hour.
    const open = new Set<number>();
    for (let t = bucketStart(first, 'H1'); t <= last; t += HOUR) if (isFxOpen(t)) open.add(TF_MS[tf] < HOUR ? t : bucketStart(t, tf));
    const want = open.size * Math.max(1, HOUR / TF_MS[tf]);
    // Hourly bars outside market hours never stand in for missing ones within them.
    let supplied = candles.length;
    if (tf === 'H1') {
      supplied = 0;
      for (const c of candles) if (open.has(c.t)) supplied++;
    }
    const missing = 1 - supplied / want;
    if (want > 0 && missing > rules.maxMissing) return `${Math.round(missing * 100)}% of the bars in market hours are missing`;
  }
  return '';
}

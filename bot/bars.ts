import { aggregate, applyTick, TIMEFRAMES, type Candle, type Timeframe } from '../src/core/candles';

/** The bars of one pair, per timeframe. */
export type PairSeries = Record<Timeframe, Candle[]>;

/**
 * Most bars that are kept per series. Prices keep coming in for months, so without a limit the
 * bot's memory and the data for the terminal would grow without end. It is far more than any
 * signal or chart looks back, and more than the bot starts with.
 */
export const MAX_BARS: Readonly<Record<Timeframe, number>> = { M1: 5_000, M5: 5_000, M15: 5_000, H1: 12_000, H4: 6_000, D1: 3_000 };

/** All timeframes, made from hourly and minute bars. */
export function buildSeries(hours: Candle[], minutes: Candle[]): PairSeries {
  return {
    M1: minutes,
    M5: aggregate(minutes, 'M5'),
    M15: aggregate(minutes, 'M15'),
    H1: hours,
    H4: aggregate(hours, 'H4'),
    D1: aggregate(hours, 'D1'),
  };
}

/** Adds a price to every timeframe and drops the oldest bars beyond the limit. */
export function addPrice(s: PairSeries, t: number, price: number, vol: number): void {
  for (const tf of TIMEFRAMES) {
    if (applyTick(s[tf], t, price, tf, vol) && s[tf].length > MAX_BARS[tf]) s[tf].splice(0, s[tf].length - MAX_BARS[tf]);
  }
}

/** The start of the bar in which the prices stopped: the newest one that began no later than `stopped`. */
export function lastBarBefore(own: readonly Candle[], stopped: number): number {
  let i = own.length - 1;
  while (i > 0 && own[i].t > stopped) i--;
  return own[i].t;
}

/**
 * Puts bars fetched from the broker over the ones that were made from prices: those miss
 * whatever came by without a connection. The newest fetched bar may still have been in the
 * making. It gets the highest and lowest price of both, and the close of the newest one: the
 * own bar when prices came in after the bars were fetched (`newer`).
 */
export function mergeBars(own: readonly Candle[], fetched: readonly Candle[], newer = false): Candle[] {
  const byTime = new Map(own.map((c) => [c.t, c]));
  fetched.forEach((f, i) => {
    const mine = i === fetched.length - 1 ? byTime.get(f.t) : undefined;
    byTime.set(f.t, mine ? { t: f.t, o: f.o, h: Math.max(f.h, mine.h), l: Math.min(f.l, mine.l), c: newer ? mine.c : f.c, v: Math.max(f.v, mine.v) } : f);
  });
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

/**
 * The series of a pair, repaired after a time without prices. `hours` start no later than the
 * hour in which the prices stopped. Minute bars from before the fetched ones are dropped, so
 * there is never a hole between them.
 */
export function repairSeries(s: PairSeries, hours: readonly Candle[], minutes: readonly Candle[], newer = false): PairSeries {
  const m1 = minutes.length ? mergeBars(s.M1.filter((c) => c.t >= minutes[0].t), minutes, newer) : s.M1;
  return buildSeries(mergeBars(s.H1, hours, newer).slice(-MAX_BARS.H1), m1.slice(-MAX_BARS.M1));
}

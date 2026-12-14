/**
 * Overnight financing (swap/rollover) per completed backtest trade, computed after the run.
 *
 * Rates are quoted in pips of the quote currency per unit per night: a EURUSD long of
 * 100,000 units at 0.5 pips per night costs `0.5 * 0.0001 * 100_000 = 5` USD per night.
 * Positive rates are costs, negative rates are credits. A night is the 17:00 New York
 * rollover (the `tradingDayKey` cutoff, with the existing US DST rule). Wednesday's cutoff
 * counts three nights to cover the weekend, Saturday's and Sunday's count none, and there is
 * no holiday calendar. The amount is converted to USD with `quoteToUsd` at the exit fill.
 *
 * A trade is charged for every cutoff after its entry bar open up to and including its exit
 * bar open, for every exit reason. That is exact for bars of at most one hour that start on
 * whole hours, with two exceptions: an `end` fill at the last bar's close exactly at a cutoff
 * does not charge that cutoff, and a cutoff inside a longer exit bar is not charged either.
 *
 * The backtest itself ignores financing: its balance, equity, stats, returnPct, drawdown and
 * later position sizes all exclude it. A caller building an hourly equity line can accrue the
 * cost of an open trade with `rolloverNights(entryT, t)`.
 */
import type { BacktestConfig, BtTrade } from './backtest';
import { tradingDayKey } from './time';

export interface FinancingRates {
  readonly longPipsPerNight: number;
  readonly shortPipsPerNight: number;
}

export interface TradeFinancing {
  /** Weighted number of rollovers held (Wednesday counts 3). */
  nights: number;
  /** USD; positive is a cost, negative a credit. */
  financing: number;
  /** The trade's net less financing. */
  net: number;
  /** Adjusted net divided by positive risk when finite, otherwise null. */
  r: number | null;
}

/** Nights per cutoff by the New York weekday on which it falls, Sunday to Saturday. */
const WEIGHT = [0, 1, 1, 3, 1, 1, 0];

/** Weighted count of 17:00 New York cutoffs C with entryT < C <= exitT (UTC ms). */
export function rolloverNights(entryT: number, exitT: number): number {
  if (!Number.isFinite(entryT) || !Number.isFinite(exitT) || exitT < entryT) {
    throw new RangeError('rolloverNights needs finite times with exit not before entry');
  }
  const a = tradingDayKey(entryT);
  const b = tradingDayKey(exitT);
  const weeks = Math.floor((b - a) / 7);
  let nights = 7 * weeks;
  // Key k starts on New York calendar day k - 1 (day 0 = Thursday 1970-01-01).
  for (let k = a + 1 + 7 * weeks; k <= b; k++) nights += WEIGHT[(((k - 1 + 4) % 7) + 7) % 7];
  return nights;
}

/** Financing for each completed trade, using the candles, pip and converter of its backtest. */
export function financeTrades(
  trades: readonly BtTrade[],
  cfg: Pick<BacktestConfig, 'candles' | 'pip' | 'quoteToUsd'>,
  rates: FinancingRates,
): TradeFinancing[] {
  if (!Number.isFinite(rates.longPipsPerNight) || !Number.isFinite(rates.shortPipsPerNight)) {
    throw new RangeError('financing rates must be finite numbers');
  }
  if (!Number.isFinite(cfg.pip) || !(cfg.pip > 0)) {
    throw new RangeError('financing needs a finite pip size above 0');
  }
  const c = cfg.candles;
  return trades.map((trade, k): TradeFinancing => {
    const { entryIdx, exitIdx } = trade;
    if (
      !Number.isInteger(entryIdx) ||
      !Number.isInteger(exitIdx) ||
      entryIdx < 0 ||
      entryIdx > exitIdx ||
      exitIdx >= c.length
    ) {
      throw new RangeError(`trade ${k} has bar indices outside the candles`);
    }
    const nights = rolloverNights(c[entryIdx].t, c[exitIdx].t);
    let financing = 0;
    if (nights !== 0) {
      const rate = trade.side === 'buy' ? rates.longPipsPerNight : rates.shortPipsPerNight;
      const q = cfg.quoteToUsd(trade.exit);
      if (!Number.isFinite(q) || !(q > 0)) {
        throw new RangeError(`trade ${k} has a USD conversion factor that is not a finite number above 0`);
      }
      financing = nights * rate * cfg.pip * trade.units * q + 0;
      if (!Number.isFinite(financing)) {
        throw new RangeError(`trade ${k} has a financing amount that is not finite`);
      }
    }
    const net = trade.net - financing;
    let r: number | null = null;
    if (trade.risk > 0) {
      const quotient = net / trade.risk;
      if (Number.isFinite(quotient)) r = quotient;
    }
    return { nights, financing, net, r };
  });
}

import type { Candle, Timeframe } from './candles';
import type { CsvImport } from './csv';
import { ACCOUNT_CCY, findInstrument, getInstrument, type Instrument } from './instruments';
import type { Dataset, QuoteConv } from './lab';
import { convert, type MidLookup } from './rates';

export function quoteConv(inst: Instrument, mid: MidLookup): QuoteConv {
  if (inst.quote === ACCOUNT_CCY) return { kind: 'one' };
  if (inst.base === ACCOUNT_CCY) return { kind: 'inverse' };
  return { kind: 'const', k: convert(1, inst.quote, ACCOUNT_CCY, mid) };
}

/**
 * Prices for converting a result to dollars, taken from the data itself: the close of the newest
 * bar of each series. Only a pair the data does not hold is looked up in `fallback` (today's
 * price).
 *
 * A fixed conversion rate is part of what a score is made of. Taken from the bars, it depends
 * on the data alone: the same bars always give the same rate and so the same scores. Taken from
 * today's price it would differ on every look at the same bars.
 */
export function ratesFromData(series: Iterable<readonly [string | null, readonly Candle[]]>, fallback: MidLookup): MidLookup {
  const close = new Map<string, number>();
  for (const [symbol, candles] of series) {
    const last = candles[candles.length - 1];
    if (symbol && last && last.c > 0) close.set(symbol, last.c);
  }
  return (symbol) => close.get(symbol) ?? fallback(symbol);
}

/**
 * Closed bars of every pair in the universe (the forming bar is excluded). Conversion rates
 * come from those bars; `mid` is only asked for a pair outside the universe.
 */
export function marketDatasets(
  series: (symbol: string, tf: Timeframe) => readonly Candle[],
  tf: Timeframe,
  universe: readonly string[],
  mid: MidLookup,
): Dataset[] {
  const closed = universe.map((symbol) => [symbol, series(symbol, tf).slice(0, -1)] as const);
  const rate = ratesFromData(closed, mid);
  return closed.map(([symbol, candles]) => {
    const inst = getInstrument(symbol);
    return { symbol, candles, pip: inst.pip, spreadPips: inst.spread, conv: quoteConv(inst, rate) };
  });
}

/** A dataset from an imported CSV file. Unknown pairs are treated as USD-quoted. */
export function csvDataset(csv: CsvImport, mid: MidLookup): Dataset {
  const inst = csv.symbol ? findInstrument(csv.symbol) : undefined;
  return {
    symbol: csv.symbol ?? 'CSV',
    candles: csv.candles,
    pip: csv.pip,
    spreadPips: inst ? inst.spread : 1,
    conv: inst ? quoteConv(inst, mid) : { kind: 'one' },
  };
}

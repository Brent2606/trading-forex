/**
 * W-16B: the price input of one learning-cycle run (PAPER research only, invented prices in tests). A pure parser of
 * the raw bytes and the checks of the period, the market hours and the USD conversion. Nothing here reads a file, an
 * argument, the environment, the network or the clock; every refusal is a fixed code without any part of the input.
 */
import type { Candle } from '../../src/core/candles';
import type { FinancingRates } from '../../src/core/financing';
import { INSTRUMENTS, type Ccy } from '../../src/core/instruments';
import type { QuoteConv } from '../../src/core/lab';
import { DAY, HOUR, isFxOpen } from '../../src/core/time';
import { exactKeys, expectedHour, MAX_PRICE_FILE_BYTES, parseJson, scheduledClosures } from '../holdout/protocol';
import { parseBars } from '../holdout/selection';

export const MAX_SOURCE = 200;
export const MAX_INPUT_PAIRS = 16;
export const MAX_SPREAD_PIPS = 50;
export const MAX_NIGHTLY_PIPS = 20;
export const MAX_BARS = 120_000;
export const MIN_PRICE = 0.01;
export const MAX_PRICE = 1000;
/** Missing expected hours a part may have: 100 × missing ≤ 3 × expected. */
export const MISSING_PERCENT = 3;

export interface CyclePair {
  symbol: string;
  base: Ccy;
  quote: Ccy;
  pip: number;
  spreadPips: number;
  rates: FinancingRates;
  candles: Candle[];
}

export interface CycleInput {
  invented: boolean;
  source: string;
  pairs: CyclePair[];
}

export type InputCode = 'input-invalid';
export type PeriodCode = 'prices-outside-period' | 'market-closed' | 'prices-incomplete' | 'conversion-missing';

/** UTC milliseconds of the periods [start, split) and [split, end). */
export interface Period {
  start: number;
  split: number;
  end: number;
}

const TOP_KEYS = ['invented', 'source', 'pairs'] as const;
const PAIR_KEYS = ['symbol', 'spreadPips', 'longPipsPerNight', 'shortPipsPerNight', 'candles'] as const;
const LABEL = 'price input';

class Invalid {}

const finiteIn = (v: unknown, min: number, max: number): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new Invalid();
  return v;
};

/**
 * The price input from its raw bytes: strict UTF-8 (a byte order mark stays and is refused), strict JSON without a
 * repeated key, exactly the fixed keys, known unique pairs with their own spread floor, and possible H1 bars.
 */
export function parsePrices(bytes: Uint8Array, limit: number = MAX_PRICE_FILE_BYTES): { ok: true; input: CycleInput } | { ok: false; code: InputCode } {
  try {
    if (!(bytes.length <= limit)) throw new Invalid();
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const top = exactKeys(parseJson(text, LABEL, limit), TOP_KEYS, LABEL);
    if (typeof top.invented !== 'boolean') throw new Invalid();
    if (typeof top.source !== 'string' || top.source.length < 1 || top.source.length > MAX_SOURCE) throw new Invalid();
    const list = top.pairs;
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_INPUT_PAIRS) throw new Invalid();
    const pairs: CyclePair[] = [];
    for (const raw of list) {
      const p = exactKeys(raw, PAIR_KEYS, LABEL);
      const inst = INSTRUMENTS.find((i) => i.symbol === p.symbol);
      if (inst === undefined || pairs.some((q) => q.symbol === inst.symbol)) throw new Invalid();
      const spreadPips = finiteIn(p.spreadPips, inst.spread, MAX_SPREAD_PIPS);
      const longPipsPerNight = finiteIn(p.longPipsPerNight, -MAX_NIGHTLY_PIPS, MAX_NIGHTLY_PIPS);
      const shortPipsPerNight = finiteIn(p.shortPipsPerNight, -MAX_NIGHTLY_PIPS, MAX_NIGHTLY_PIPS);
      if (!Array.isArray(p.candles) || p.candles.length > MAX_BARS) throw new Invalid();
      const candles = parseBars(p.candles, LABEL);
      for (const c of candles) for (const x of [c.o, c.h, c.l, c.c]) finiteIn(x, MIN_PRICE, MAX_PRICE);
      pairs.push({ symbol: inst.symbol, base: inst.base, quote: inst.quote, pip: inst.pip, spreadPips, rates: { longPipsPerNight, shortPipsPerNight }, candles });
    }
    return { ok: true, input: { invented: top.invented, source: top.source, pairs } };
  } catch {
    // Decoder, parser, schema and series failures alike: their messages can quote the input.
    return { ok: false, code: 'input-invalid' };
  }
}

/** UTC midnight of a valid YYYY-MM-DD date. */
export const midnight = (date: string): number => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)));

/** [data.from, testFrom) and [testFrom, the day after data.to), in UTC milliseconds. */
export const periodOf = (from: string, testFrom: string, to: string): Period => ({ start: midnight(from), split: midnight(testFrom), end: midnight(to) + DAY });

/** Expected and missing hours of [a, b): only an expected hour without a bar is missing. */
export function coverage(have: ReadonlySet<number>, a: number, b: number, closures: ReturnType<typeof scheduledClosures>): { expected: number; missing: number } {
  let expected = 0;
  let missing = 0;
  for (let h = a; h < b; h += HOUR) {
    if (!expectedHour(h, closures)) continue;
    expected++;
    if (!have.has(h)) missing++;
  }
  return { expected, missing };
}

/**
 * The checks of the period, pair by pair in input order: every bar with its whole hour inside the period, every bar
 * in market hours, then at most 3% missing expected hours in each part. Then a USD conversion for every pair; a cross
 * uses one constant, the last close before the split of its quote's USD pair. The conversions are in input order.
 */
export function checkPeriod(input: CycleInput, period: Period): { ok: true; conv: QuoteConv[] } | { ok: false; code: PeriodCode } {
  const { start, split, end } = period;
  const closures = scheduledClosures(start, end);
  for (const p of input.pairs) {
    if (p.candles.some((c) => !(c.t >= start && c.t + HOUR <= end))) return { ok: false, code: 'prices-outside-period' };
    if (p.candles.some((c) => !isFxOpen(c.t))) return { ok: false, code: 'market-closed' };
    const have = new Set(p.candles.map((c) => c.t));
    for (const [a, b] of [
      [start, split],
      [split, end],
    ]) {
      const { expected, missing } = coverage(have, a, b, closures);
      if (100 * missing > MISSING_PERCENT * expected) return { ok: false, code: 'prices-incomplete' };
    }
  }
  const conv: QuoteConv[] = [];
  for (const p of input.pairs) {
    if (p.quote === 'USD') conv.push({ kind: 'one' });
    else if (p.base === 'USD') conv.push({ kind: 'inverse' });
    else {
      const k = crossFactor(input, p.quote, split);
      if (k === null) return { ok: false, code: 'conversion-missing' };
      conv.push({ kind: 'const', k });
    }
  }
  return { ok: true, conv };
}

/** USD per unit of `quote` at the last close strictly before the split: <quote>USD, or 1 / USD<quote>. */
function crossFactor(input: CycleInput, quote: Ccy, split: number): number | null {
  for (const p of input.pairs) {
    const direct = p.base === quote && p.quote === 'USD';
    const inverse = p.base === 'USD' && p.quote === quote;
    if (!direct && !inverse) continue;
    let last: Candle | undefined;
    for (const c of p.candles) if (c.t < split) last = c;
    if (last === undefined) return null;
    return direct ? last.c : 1 / last.c;
  }
  return null;
}

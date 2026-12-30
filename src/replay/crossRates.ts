import type { Candle } from '../core/candles';
import { INSTRUMENTS, type Ccy, type Instrument } from '../core/instruments';
import type { PriceSeries } from './replay';

/**
 * PAPER research check: a pair without the dollar follows from its two dollar pairs. An hour of such a pair disagrees
 * when its high lies more than BEYOND thousandths above, or its low more than BEYOND thousandths below, what the two
 * dollar pairs allow in that same hour. A pair is refused when MAX_HOURS or more hours disagree in one UTC calendar month.
 * Messages hold only fixed text, known pair names, months and counts.
 */

export interface CrossRates {
  /** One message per refused pair. */
  problems: string[];
  /** One warning per pair that could not be compared because a dollar pair has no prices. */
  notCompared: string[];
}

/** Thousandths beyond the dollar pairs' range that are still allowed. */
const BEYOND = 5n;
/** Disagreeing hours in one calendar month that refuse a pair. */
const MAX_HOURS = 24;
/** Decimal places of the exact integer form of a price. */
const PLACES = 25;

/** A currency's dollar pair; inverse when USD is its base, so the currency's dollar value is 1 / price. */
interface DollarLeg {
  inst: Instrument;
  inverse: boolean;
}

function dollarLeg(ccy: Ccy): DollarLeg | undefined {
  for (const inst of INSTRUMENTS) {
    if (inst.base === ccy && inst.quote === 'USD') return { inst, inverse: false };
    if (inst.base === 'USD' && inst.quote === ccy) return { inst, inverse: true };
  }
  return undefined;
}

/** The price as read, times 10^PLACES, as an exact integer. The accepted price range keeps String() out of exponent notation. */
function exact(price: number): bigint {
  const [whole, frac = ''] = String(price).split('.');
  return BigInt(whole + frac.padEnd(PLACES, '0'));
}

/** UTC year * 12 + month of a time. */
function monthOf(t: number): number {
  const d = new Date(t);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
}

function monthText(key: number): string {
  const y = Math.floor(key / 12);
  return `${y}-${String(key - y * 12 + 1).padStart(2, '0')}`;
}

export function checkCrossRates(series: PriceSeries): CrossRates {
  const problems: string[] = [];
  const notCompared: string[] = [];
  const byTime = new Map<string, Map<number, Candle>>();
  const timesOf = (symbol: string): Map<number, Candle> => {
    let m = byTime.get(symbol);
    if (!m) {
      m = new Map();
      for (const c of series[symbol]) m.set(c.t, c);
      byTime.set(symbol, m);
    }
    return m;
  };

  for (const cross of INSTRUMENTS) {
    if (cross.base === 'USD' || cross.quote === 'USD') continue;
    const bars = series[cross.symbol];
    if (!bars) continue;
    const base = dollarLeg(cross.base);
    const quote = dollarLeg(cross.quote);
    const missing: string[] = [];
    for (const leg of [base, quote]) {
      if (!leg) missing.push('a dollar pair');
      else if (!series[leg.inst.symbol]) missing.push(leg.inst.symbol);
    }
    if (!base || !quote || missing.length) {
      notCompared.push(`${cross.symbol} was not compared with other pairs, no prices for: ${missing.join(', ')}`);
      continue;
    }

    // cross = USD value of base / USD value of quote.
    const above: string[] = [];
    const below: string[] = [];
    (base.inverse ? below : above).push(base.inst.symbol);
    (quote.inverse ? above : below).push(quote.inst.symbol);
    const left = 1000n * 10n ** BigInt(PLACES * above.length);
    const right = 10n ** BigInt(PLACES * (1 + below.length));
    const legs = new Map<string, Map<number, Candle>>([
      [base.inst.symbol, timesOf(base.inst.symbol)],
      [quote.inst.symbol, timesOf(quote.inst.symbol)],
    ]);

    const perMonth = new Map<number, number>();
    for (const c of bars) {
      const at = new Map<string, Candle>();
      for (const [symbol, m] of legs) {
        const d = m.get(c.t);
        if (d) at.set(symbol, d);
      }
      if (at.size !== legs.size) continue;
      const product = (list: readonly string[], side: 'h' | 'l') => list.reduce((p, s) => p * exact(at.get(s)![side]), 1n);
      const high = exact(c.h) * product(below, 'l') * left > product(above, 'h') * right * (1000n + BEYOND);
      const low = exact(c.l) * product(below, 'h') * left < product(above, 'l') * right * (1000n - BEYOND);
      if (high || low) {
        const k = monthOf(c.t);
        perMonth.set(k, (perMonth.get(k) ?? 0) + 1);
      }
    }

    const months = [...perMonth]
      .filter(([, n]) => n >= MAX_HOURS)
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([k, n]) => [monthText(k), n] as const);
    if (months.length) {
      problems.push(
        `${cross.symbol} disagrees with ${base.inst.symbol} and ${quote.inst.symbol} for ${MAX_HOURS} hours or more in ${months.length} calendar month${months.length > 1 ? 's' : ''} (worst: ${months[0][0]}, ${months[0][1]} hours)`,
      );
    }
  }
  return { problems, notCompared };
}

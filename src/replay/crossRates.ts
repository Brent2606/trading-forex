import type { Candle } from '../core/candles';
import type { WrittenRange } from '../core/csv';
import { INSTRUMENTS, type Ccy, type Instrument } from '../core/instruments';
import type { PriceSeries } from './replay';

/**
 * PAPER research check: a pair without the dollar must agree with its two dollar pairs. Prices are compared exactly as
 * they are written, as whole numbers with a decimal scale, never as floating-point cross rates. Every message is built
 * from fixed text, pair names, months and counts only.
 */

export interface CrossRates {
  /** One entry per refused pair: the replay must not run. */
  problems: string[];
  /** One entry per pair that could not be compared: a warning only. */
  notCompared: string[];
}

/** Per pair, the high and low texts by bar time of the rows whose spelling a number may not hold exactly. */
export type WrittenPrices = Readonly<Record<string, ReadonlyMap<number, WrittenRange>>>;

/** True when a price text has more digits than a number holds, so it must be kept as written. */
export function mayDiffer(text: string): boolean {
  return text.replace(/\D/g, '').length > 15;
}

/** A positive price as coefficient × 10^-scale, with scale at least 0. */
interface Exact {
  c: bigint;
  s: number;
}

const DECIMAL = /^\s*\+?(\d*)\.?(\d*)(?:e([+-]?\d+))?\s*$/i;
const WHOLE = /^0(?:x[0-9a-f]+|o[0-7]+|b[01]+)$/i;

/** The exact value of a price text; null when it is no spelling this check knows. */
function exact(text: string): Exact | null {
  const m = DECIMAL.exec(text);
  if (m && m[1] + m[2] !== '') {
    // Trailing zeros only make the numbers larger: they are dropped from the digits and the scale.
    let digits = (m[1] + m[2]).replace(/^0+/, '');
    let s = m[2].length - Number(m[3] ?? 0);
    // One backward scan: a regular expression for the trailing zeros would retry every inner run of zeros.
    let end = digits.length;
    while (end > 0 && digits.charCodeAt(end - 1) === 48) end--;
    s -= digits.length - end;
    digits = digits.slice(0, end);
    if (digits === '') return { c: 0n, s: 0 };
    let c = BigInt(digits);
    if (s < 0) {
      c *= 10n ** BigInt(-s);
      s = 0;
    }
    return { c, s };
  }
  const t = text.trim();
  return WHOLE.test(t) ? { c: BigInt(t), s: 0 } : null;
}

/** The product of exact values; the empty product is one. */
function product(xs: readonly Exact[]): Exact {
  return xs.reduce((a, x) => ({ c: a.c * x.c, s: a.s + x.s }), { c: 1n, s: 0 });
}

/** Sign of (k × a) − (j × b) for whole factors k and j, exactly. */
function compare(k: bigint, a: Exact, j: bigint, b: Exact): number {
  let x = k * a.c;
  let y = j * b.c;
  if (a.s < b.s) x *= 10n ** BigInt(b.s - a.s);
  else if (b.s < a.s) y *= 10n ** BigInt(a.s - b.s);
  return x > y ? 1 : x < y ? -1 : 0;
}

/** The dollar pair of a currency, and whether the dollar is its base. */
function dollarPair(ccy: Ccy): { inst: Instrument; inverse: boolean } | undefined {
  for (const inst of INSTRUMENTS) {
    if (inst.base === ccy && inst.quote === 'USD') return { inst, inverse: false };
    if (inst.base === 'USD' && inst.quote === ccy) return { inst, inverse: true };
  }
  return undefined;
}

const MIN_HOURS = 24;

/**
 * Compares every hour that a pair without the dollar and its two dollar pairs all have, over the whole series. An hour
 * disagrees when the high is more than 0.5% above, or the low more than 0.5% below, what the dollar pairs allow. A pair
 * is refused when one UTC calendar month holds 24 or more such hours. `written` holds the texts of file prices; without
 * it the numbers are compared as they are spelled.
 */
export function checkCrossRates(series: PriceSeries, written: WrittenPrices = {}): CrossRates {
  const problems: string[] = [];
  const notCompared: string[] = [];
  const byTime = new Map<string, Map<number, Candle>>();
  const timesOf = (symbol: string) => {
    let m = byTime.get(symbol);
    if (!m) {
      m = new Map();
      for (const c of series[symbol] ?? []) m.set(c.t, c);
      byTime.set(symbol, m);
    }
    return m;
  };
  const price = (symbol: string, c: Candle, side: 'h' | 'l'): Exact | null => exact(written[symbol]?.get(c.t)?.[side] ?? String(c[side]));

  for (const cross of INSTRUMENTS) {
    if (cross.base === 'USD' || cross.quote === 'USD') continue;
    const bars = series[cross.symbol];
    if (!bars) continue;
    const baseLeg = dollarPair(cross.base);
    const quoteLeg = dollarPair(cross.quote);
    if (!baseLeg || !quoteLeg) continue;
    const missing = [baseLeg, quoteLeg].filter((g) => !series[g.inst.symbol]).map((g) => g.inst.symbol);
    if (missing.length) {
      notCompared.push(`${cross.symbol} was not compared with other pairs, no prices for: ${missing.join(', ')}`);
      continue;
    }
    // The cross is base/USD divided by quote/USD: a direct base leg and an inverse quote leg multiply it.
    const baseTimes = timesOf(baseLeg.inst.symbol);
    const quoteTimes = timesOf(quoteLeg.inst.symbol);
    const months = new Map<number, number>();
    let shared = 0;
    for (const c of bars) {
      const b = baseTimes.get(c.t);
      const q = quoteTimes.get(c.t);
      if (!b || !q) continue;
      shared++;
      const N: [string, Candle][] = [];
      const D: [string, Candle][] = [];
      (baseLeg.inverse ? D : N).push([baseLeg.inst.symbol, b]);
      (quoteLeg.inverse ? N : D).push([quoteLeg.inst.symbol, q]);
      const all = (list: [string, Candle][], side: 'h' | 'l') => {
        const xs = list.map(([s, bar]) => price(s, bar, side));
        return xs.every((x): x is Exact => x !== null) ? product(xs) : null;
      };
      const ch = price(cross.symbol, c, 'h');
      const cl = price(cross.symbol, c, 'l');
      const nh = all(N, 'h');
      const dl = all(D, 'l');
      const nl = all(N, 'l');
      const dh = all(D, 'h');
      const high = ch && nh && dl ? compare(1000n, product([ch, dl]), 1005n, nh) > 0 : false;
      const low = cl && nl && dh ? compare(1000n, product([cl, dh]), 995n, nl) < 0 : false;
      if (!high && !low) continue;
      const d = new Date(c.t);
      const key = d.getUTCFullYear() * 12 + d.getUTCMonth();
      months.set(key, (months.get(key) ?? 0) + 1);
    }
    if (!shared) {
      notCompared.push(`${cross.symbol} was not compared with other pairs, no hour is in all three of ${cross.symbol}, ${baseLeg.inst.symbol} and ${quoteLeg.inst.symbol}`);
      continue;
    }
    const bad = [...months].filter(([, n]) => n >= MIN_HOURS).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    if (!bad.length) continue;
    const [key, n] = bad[0];
    const year = Math.floor(key / 12);
    const month = String(key - year * 12 + 1).padStart(2, '0');
    problems.push(
      `${cross.symbol} disagrees with ${baseLeg.inst.symbol} and ${quoteLeg.inst.symbol} for 24 hours or more in ${bad.length} calendar ${bad.length === 1 ? 'month' : 'months'} (worst: ${year}-${month}, ${n} hours)`,
    );
  }
  return { problems, notCompared };
}

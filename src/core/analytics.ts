import type { BtExitReason, BtTrade } from './backtest';
import type { Candle } from './candles';
import { adx, atr } from './indicators';
import { CURRENCIES, type Ccy, type Instrument } from './instruments';

/**
 * Currency strength: for each currency, the average % change over the lookback of every
 * pair that contains it (sign-flipped when it is the quote currency).
 *
 * Only complete lookbacks count: a pair whose series has fewer than `lookback + 1` candles is
 * skipped and adds to neither the sum nor the count of its currencies. An eligible pair measures
 * from the close exactly `lookback` candles before the latest close to the latest close. Every
 * currency in CURRENCIES is present in the result; it is NaN when no eligible pair contains it.
 */
export function currencyStrength(
  instruments: readonly Instrument[],
  series: (symbol: string) => readonly Candle[],
  lookback: number,
): Record<Ccy, number> {
  const sum = Object.fromEntries(CURRENCIES.map((c) => [c, 0])) as Record<Ccy, number>;
  const cnt = Object.fromEntries(CURRENCIES.map((c) => [c, 0])) as Record<Ccy, number>;
  for (const inst of instruments) {
    const s = series(inst.symbol);
    if (s.length < lookback + 1) continue;
    const from = s[s.length - 1 - lookback].c;
    const to = s[s.length - 1].c;
    const pct = ((to - from) / from) * 100;
    sum[inst.base] += pct;
    cnt[inst.base]++;
    sum[inst.quote] -= pct;
    cnt[inst.quote]++;
  }
  const out = {} as Record<Ccy, number>;
  for (const c of CURRENCIES) out[c] = cnt[c] ? sum[c] / cnt[c] : NaN;
  return out;
}

/**
 * Close-to-close log returns of the series' last `lookback` bars, keyed by the exact interval
 * they cover: `${previous bar time}:${current bar time}`.
 */
function returnsByTime(s: readonly Candle[], lookback: number): Map<string, number> {
  const m = new Map<string, number>();
  const start = Math.max(1, s.length - lookback);
  for (let i = start; i < s.length; i++) m.set(`${s[i - 1].t}:${s[i].t}`, Math.log(s[i].c / s[i - 1].c));
  return m;
}

/** Pearson correlation of two equal-length samples (NaN if undefined). */
export function pearson(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 3) return NaN;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma;
    const db = b[i] - mb;
    cov += da * db;
    va += da * da;
    vb += db * db;
  }
  return va === 0 || vb === 0 ? NaN : cov / Math.sqrt(va * vb);
}

/**
 * Correlation matrix of bar returns. Each series is windowed independently; two returns are
 * paired only when both their previous and current bar times match exactly (same interval).
 */
export function correlationMatrix(
  symbols: readonly string[],
  series: (symbol: string) => readonly Candle[],
  lookback: number,
): number[][] {
  const rets = symbols.map((s) => returnsByTime(series(s), lookback));
  return symbols.map((_, i) =>
    symbols.map((__, j) => {
      if (i === j) return 1;
      const a: number[] = [];
      const b: number[] = [];
      for (const [interval, r] of rets[i]) {
        const o = rets[j].get(interval);
        if (o !== undefined) {
          a.push(r);
          b.push(o);
        }
      }
      return pearson(a, b);
    }),
  );
}

/** Per-trade duration and excursions in R (null excursions when the trade had no risk). */
export interface TradeProfileRow {
  barsHeld: number;
  /** Maximum adverse excursion in R (<= 0), or null when risk is zero. */
  maeR: number | null;
  /** Maximum favourable excursion in R (>= 0), or null when risk is zero. */
  mfeR: number | null;
}

export interface TradeGroupSummary {
  count: number;
  avgBarsHeld: number | null;
  avgMaeR: number | null;
  avgMfeR: number | null;
  /** Fraction of the group's trades per exit reason. */
  exitReasonShares: Record<BtExitReason, number>;
}

export interface TradeProfile {
  trades: TradeProfileRow[];
  winners: TradeGroupSummary;
  losers: TradeGroupSummary;
}

const EXIT_REASONS: readonly BtExitReason[] = ['sl', 'tp', 'signal', 'end'];

function excursions(
  t: BtTrade,
  candles: readonly Candle[],
  spread: number,
  quoteToUsd: (price: number) => number,
): { maeR: number | null; mfeR: number | null } {
  if (!(t.risk > 0)) return { maeR: null, mfeR: null };
  const buy = t.side === 'buy';
  // Liquidation side: bid for longs, ask (bid + spread) for shorts.
  const adj = buy ? 0 : spread;
  const scale = (t.units * quoteToUsd(t.entry)) / t.risk;
  let mae = 0;
  let mfe = 0;
  const see = (price: number) => {
    const r = (buy ? price - t.entry : t.entry - price) * scale;
    if (r < mae) mae = r;
    if (r > mfe) mfe = r;
  };
  for (let i = t.entryIdx; i < t.exitIdx; i++) {
    see(candles[i].h + adj);
    see(candles[i].l + adj);
  }
  const x = candles[t.exitIdx];
  if (t.reason === 'end') {
    see(x.h + adj);
    see(x.l + adj);
  } else {
    // Signals fill at the open; an intrabar sl/tp fill cannot be ordered against the bar's
    // extremes, so only the open and the actual fill are observed on the exit bar.
    see(x.o + adj);
  }
  see(t.exit);
  return { maeR: mae, mfeR: mfe };
}

function summarize(rows: readonly TradeProfileRow[], reasons: readonly BtExitReason[]): TradeGroupSummary {
  const count = rows.length;
  const avg = (xs: number[]) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : null);
  const exitReasonShares = Object.fromEntries(
    EXIT_REASONS.map((r) => [r, count ? reasons.filter((x) => x === r).length / count : 0]),
  ) as Record<BtExitReason, number>;
  return {
    count,
    avgBarsHeld: avg(rows.map((r) => r.barsHeld)),
    avgMaeR: avg(rows.flatMap((r) => (r.maeR === null ? [] : [r.maeR]))),
    avgMfeR: avg(rows.flatMap((r) => (r.mfeR === null ? [] : [r.mfeR]))),
    exitReasonShares,
  };
}

/**
 * Winners vs losers of a backtest: bars held and maximum adverse / favourable excursion in R.
 *
 * - `candles` is the original bid series the trades' `entryIdx` / `exitIdx` index into.
 * - `spread` is in price units (`spreadPips * pip`); shorts are liquidated at bid + spread.
 * - `quoteToUsd` converts quote currency to account currency, applied at `trade.entry` so the
 *   excursions match the currency of `trade.risk`. Defaults to identity (pairs quoted in the
 *   account currency).
 *
 * Bars from entry to the one before exit contribute their liquidation-side highs and lows. The
 * exit bar contributes its full range only for an `end` exit (closed at the close); for
 * `signal`, `sl` and `tp` only its liquidation-side open and the actual fill are used. Both
 * excursions start at zero and include the actual exit price. Winners have `net > 0`, losers
 * `net < 0`; break-even trades appear only in the per-trade rows. Inputs are not modified.
 */
export function tradeProfile(
  trades: readonly BtTrade[],
  candles: readonly Candle[],
  spread: number,
  quoteToUsd: (price: number) => number = () => 1,
): TradeProfile {
  const rows: TradeProfileRow[] = trades.map((t) => ({
    barsHeld: t.exitIdx - t.entryIdx,
    ...excursions(t, candles, spread, quoteToUsd),
  }));
  const pick = (keep: (t: BtTrade) => boolean) => {
    const idx = trades.flatMap((t, i) => (keep(t) ? [i] : []));
    return summarize(
      idx.map((i) => rows[i]),
      idx.map((i) => trades[i].reason),
    );
  };
  return { trades: rows, winners: pick((t) => t.net > 0), losers: pick((t) => t.net < 0) };
}

/** Market regime of one completed bar: trend direction combined with volatility level. */
export type Regime =
  | 'unknown'
  | 'up-low'
  | 'up-normal'
  | 'up-high'
  | 'down-low'
  | 'down-normal'
  | 'down-high'
  | 'range-low'
  | 'range-normal'
  | 'range-high';

export interface RegimeOptions {
  /**
   * Trend needs ADX(14) strictly above this number (default 25). `Infinity` labels every
   * classifiable bar `range`; `-Infinity` leaves the trend to the DI comparison alone. NaN throws.
   * Empty input always returns `[]` without checking options.
   */
  adxThreshold?: number;
  /** Number of trailing ATR(14) values for the median baseline, current bar included (default 500). */
  atrWindow?: number;
}

const REGIME_PERIOD = 14;
/** `adx` writes its first value at index 2n-1 only when the input is longer than 2n bars. */
const REGIME_FIRST_ADX = 2 * REGIME_PERIOD - 1;

function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * One regime label per candle, in input order. Each label describes the completed bar and uses
 * only data up to and including that bar, so a prefix of the input yields the same prefix of
 * labels.
 *
 * - Trend from ADX(14): `up`/`down` when ADX is strictly above `adxThreshold` and the matching
 *   DI is strictly larger than the other; otherwise (ADX at or below the threshold, or a DI tie)
 *   `range`.
 * - Volatility from ATR(14) against the median of the trailing `atrWindow` ATR values ending at
 *   the bar: below 0.75× the median `low`, above 1.25× `high`, otherwise (bounds included)
 *   `normal`.
 * - `unknown` until the ATR window is full of finite values and ADX and both DIs are finite.
 *   Indices 0 through 27 are always `unknown`, because `adx` only produces its first value
 *   (index 27) on inputs longer than 28 bars.
 *
 * With the defaults, the first classifiable bar of an ordinary finite series is index 512.
 */
export function regimes(candles: readonly Candle[], opts: RegimeOptions = {}): Regime[] {
  const threshold = opts.adxThreshold ?? 25;
  const window = opts.atrWindow ?? 500;
  const n = candles.length;
  if (n === 0) return [];
  if (Number.isNaN(threshold)) throw new RangeError('adxThreshold must be a number, not NaN');
  if (!Number.isInteger(window) || window < 1) throw new RangeError('atrWindow must be a positive integer');
  const out: Regime[] = new Array<Regime>(n).fill('unknown');
  const a = atr(candles, REGIME_PERIOD);
  const d = adx(candles, REGIME_PERIOD);
  for (let i = REGIME_FIRST_ADX + 1; i < n; i++) {
    const x = d.adx[i];
    const p = d.plusDI[i];
    const m = d.minusDI[i];
    if (!Number.isFinite(x) || !Number.isFinite(p) || !Number.isFinite(m)) continue;
    if (i + 1 < window) continue;
    const win: number[] = [];
    let ok = true;
    for (let j = i - window + 1; j <= i; j++) {
      if (!Number.isFinite(a[j])) {
        ok = false;
        break;
      }
      win.push(a[j]);
    }
    if (!ok) continue;
    const base = median(win);
    const cur = a[i];
    const vol = cur < 0.75 * base ? 'low' : cur > 1.25 * base ? 'high' : 'normal';
    const trend = x > threshold && p > m ? 'up' : x > threshold && m > p ? 'down' : 'range';
    out[i] = `${trend}-${vol}`;
  }
  return out;
}

export interface RegimeSummary {
  regime: Regime;
  trades: number;
  /** Share of trades with `net > 0`; break-even trades count in the denominator. */
  winRate: number;
  /** Mean of `net / risk` over trades with `risk > 0`; null when there are none. */
  avgR: number | null;
  net: number;
}

/**
 * Trades grouped by the regime label of their entry bar (`unknown` when the label is missing),
 * one row per populated regime in first-seen order. Inputs are not modified.
 */
export function byRegime(trades: readonly BtTrade[], labels: readonly Regime[]): RegimeSummary[] {
  const groups = new Map<Regime, { trades: number; wins: number; net: number; rSum: number; rCount: number }>();
  for (const t of trades) {
    const regime = labels[t.entryIdx] ?? 'unknown';
    let g = groups.get(regime);
    if (!g) {
      g = { trades: 0, wins: 0, net: 0, rSum: 0, rCount: 0 };
      groups.set(regime, g);
    }
    g.trades++;
    if (t.net > 0) g.wins++;
    g.net += t.net;
    if (t.risk > 0) {
      g.rSum += t.net / t.risk;
      g.rCount++;
    }
  }
  return [...groups].map(([regime, g]) => ({
    regime,
    trades: g.trades,
    winRate: g.wins / g.trades,
    avgR: g.rCount ? g.rSum / g.rCount : null,
    net: g.net,
  }));
}

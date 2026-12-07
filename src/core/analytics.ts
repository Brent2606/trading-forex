import type { BtExitReason, BtTrade } from './backtest';
import type { Candle } from './candles';
import { CURRENCIES, type Ccy, type Instrument } from './instruments';

/**
 * Currency strength: for each currency, the average % change over the lookback of every
 * pair that contains it (sign-flipped when it is the quote currency).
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
    if (s.length < 2) continue;
    const from = s[Math.max(0, s.length - 1 - lookback)].c;
    const to = s[s.length - 1].c;
    const pct = ((to - from) / from) * 100;
    sum[inst.base] += pct;
    cnt[inst.base]++;
    sum[inst.quote] -= pct;
    cnt[inst.quote]++;
  }
  const out = {} as Record<Ccy, number>;
  for (const c of CURRENCIES) out[c] = cnt[c] ? sum[c] / cnt[c] : 0;
  return out;
}

/** Log returns of closes keyed by bar time. */
function returnsByTime(s: readonly Candle[], lookback: number): Map<number, number> {
  const m = new Map<number, number>();
  const start = Math.max(1, s.length - lookback);
  for (let i = start; i < s.length; i++) m.set(s[i].t, Math.log(s[i].c / s[i - 1].c));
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

/** Correlation matrix of bar returns, aligned on bar time. */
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
      for (const [t, r] of rets[i]) {
        const o = rets[j].get(t);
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

import { describe, expect, it } from 'vitest';
import { runBacktest, type BtTrade, type Strategy } from '../src/core/backtest';
import type { Candle } from '../src/core/candles';
import { atr } from '../src/core/indicators';
import { convFn, type Dataset } from '../src/core/lab';
import { classificationAtr } from '../src/zeropoint/mirror';
import { referenceTrade } from '../src/zeropoint/reference';
import { ruleSettings } from '../src/zeropoint/rules';

const T0 = Date.UTC(2020, 0, 6);
const H = 3_600_000;
const N = 4;
const P = 1.1;
/** Signal bar; the entry is at the open of bar M + 1. */
const M = 19;

/** Folds the step prices into hourly candles, N steps per hour. */
function fold(steps: Float64Array): Candle[] {
  const out: Candle[] = [];
  for (let s = 0; s < steps.length; s += N) {
    const hour = Array.from(steps.subarray(s, s + N));
    out.push({ t: T0 + (s / N) * H, o: hour[0], h: Math.max(...hour), l: Math.min(...hour), c: hour[N - 1], v: 1 });
  }
  return out;
}

function single(side: 1 | -1): Strategy {
  return {
    id: 'reference-test',
    name: 'Reference test',
    blurb: '',
    params: [],
    signals: (c) => {
      const out = new Int8Array(c.length);
      out[M] = side;
      return out;
    },
  };
}

/** Warm-up hours, identical and narrow, so the signal bar's ATR is fixed before the later hours. */
const warm: number[] = [];
for (let h = 0; h <= M; h++) warm.push(P, P + 0.0005, P - 0.0005, P);
const D0 = atr(fold(Float64Array.from(warm)), 14)[M];

/**
 * Hours after the signal bar given as offsets from the entry in stop distances (slAtr × ATR),
 * followed by two quiet hours. Runs the real engine on the folded candles.
 */
function scenario(later: number[][], side: 1 | -1, tpAtr: number, slAtr = 1, X = 0) {
  const d = slAtr * D0;
  const prices = [...warm];
  for (const hour of [...later, [0, 0.1, -0.1, 0], [0, 0.1, -0.1, 0]]) for (const o of hour) prices.push(P + o * d);
  const steps = Float64Array.from(prices);
  const candles = fold(steps);
  const ds: Dataset = { symbol: 'EURUSD', pip: 0.0001, spreadPips: 0, conv: { kind: 'one' }, candles };
  const s = ruleSettings(X);
  const trades = runBacktest({
    candles,
    strategy: single(side),
    params: {},
    pip: ds.pip,
    spreadPips: ds.spreadPips,
    commissionPerLot: s.commissionPerLot,
    startBalance: s.startBalance,
    riskPct: s.riskPct,
    fixedLots: s.fixedLots,
    slAtr,
    tpAtr,
    exitOnOpposite: false,
    allowLong: s.allowLong,
    allowShort: s.allowShort,
    trendFilter: 0,
    leverage: s.leverage,
    quoteToUsd: convFn(ds.conv),
    stopSlipAtr: s.stopSlipAtr,
  }).trades;
  expect(trades.length).toBe(1);
  const trade = trades[0];
  const a = classificationAtr(ds);
  expect(a[M]).toBe(D0);
  const R = trade.net / trade.risk;
  return { steps, candles, trade, d, a, R, ref: referenceTrade(trade, R, slAtr, tpAtr, a, steps, N) };
}

/** Step index of hour h, step j. */
const at = (h: number, j: number) => h * N + j;

describe('step reference exit, extra regressions', () => {
  // Regressions 1 and 2: sell direction, stop level and divisor. The exact crossing step catches a
  // wrong stop level; strict D equality and D > 0 catch a lost sign or a divisor other than slAtr × ATR.
  it.each([1, 2.5])('gives a sell stop overshoot the exact direction-adjusted D at slAtr %s', (slAtr) => {
    const { steps, trade, ref, a } = scenario([[0, 0.6, 1.2, 0.5]], -1, 1, slAtr);
    expect(trade.side).toBe('sell');
    expect(trade.reason).toBe('sl');
    expect(trade.exitIdx).toBe(20);
    const exitRef = steps[at(20, 2)];
    // At slAtr 2.5 the 0.6 step is beyond one ATR but short of the true stop.
    if (slAtr > 1) expect(steps[at(20, 1)] - trade.entry).toBeGreaterThan(a[trade.entryIdx - 1]);
    expect(steps[at(20, 1)] - trade.entry).toBeLessThan(slAtr * a[trade.entryIdx - 1]);
    expect(ref.exitRef === exitRef).toBe(true);
    expect(ref.hour).toBe(20);
    expect(ref.mismatch).toBe(false);
    const d = slAtr * a[trade.entryIdx - 1];
    expect(ref.D).toBeGreaterThan(0);
    expect(ref.D === (-1 * (trade.exit - exitRef)) / d).toBe(true);
  });

  // Regression 1: sell direction on the target side. A lost sign would make D positive or pick the
  // wrong step.
  it('gives a sell target overshoot a negative D at the first crossing step', () => {
    const { steps, trade, ref, a } = scenario([[0, -0.4, -1.3, -0.9]], -1, 1);
    expect(trade.reason).toBe('tp');
    const exitRef = steps[at(20, 2)];
    expect(ref.exitRef === exitRef).toBe(true);
    expect(ref.hour).toBe(20);
    expect(ref.mismatch).toBe(false);
    expect(ref.D).toBeLessThan(0);
    expect(ref.D === (-1 * (trade.exit - exitRef)) / (1 * a[trade.entryIdx - 1])).toBe(true);
  });

  // Regression 4: mismatch comparison after a hit. A first touch in hour 20 for a trade reported at
  // hour 21 must be flagged, with the touch's own hour.
  it('flags a first touch earlier than the reported exit hour', () => {
    const { trade, a, steps, R } = scenario([[0, 0.3, -1.2, -0.5]], 1, 1);
    expect(trade.reason).toBe('sl');
    expect(trade.exitIdx).toBe(20);
    const fake: BtTrade = { ...trade, exitIdx: 21 };
    const ref = referenceTrade(fake, R, 1, 1, a, steps, N);
    expect(ref.mismatch).toBe(true);
    expect(ref.hour).toBe(20);
  });

  // Regression 3: inclusive exit-hour bound. A walk that looks past exitIdx would find the hour-21
  // stop instead of falling back to the engine exit with a null hour.
  it('falls back to a null hour when the first touch comes after the reported exit hour', () => {
    const { steps, trade, a, R, ref: real } = scenario([[0, 0.2, -0.2, 0], [0, -1.3, 0, 0]], 1, 1);
    expect(trade.reason).toBe('sl');
    expect(trade.exitIdx).toBe(21);
    expect(real.hour).toBe(21);
    expect(real.exitRef === steps[at(21, 1)]).toBe(true);
    expect(real.mismatch).toBe(false);
    const fake: BtTrade = { ...trade, exitIdx: 20 };
    const ref = referenceTrade(fake, R, 1, 1, a, steps, N);
    expect(ref.mismatch).toBe(true);
    expect(ref.hour).toBeNull();
    expect(ref.exitRef === fake.exit).toBe(true);
    expect(ref.D === 0).toBe(true);
  });
});

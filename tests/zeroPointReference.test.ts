import { describe, expect, it } from 'vitest';
import { runBacktest, type BtExitReason, type BtTrade, type Strategy } from '../src/core/backtest';
import type { Candle } from '../src/core/candles';
import { atr } from '../src/core/indicators';
import { convFn, featuresFor, type Dataset } from '../src/core/lab';
import { FIXED } from '../src/zeropoint/config';
import { generatePath } from '../src/zeropoint/generate';
import { classificationAtr } from '../src/zeropoint/mirror';
import { referenceTrade } from '../src/zeropoint/reference';
import { drawGenomes, ruleSettings, runRuleTrades } from '../src/zeropoint/rules';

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

describe('step reference exit', () => {
  it('takes the stop when the stop comes first', () => {
    const { steps, trade, ref, d, R } = scenario([[0, 0.3, -1.2, -0.5]], 1, 1);
    expect(trade.reason).toBe('sl');
    expect(ref.exitRef === steps[at(20, 2)]).toBe(true);
    expect(ref.hour).toBe(20);
    expect(ref.mismatch).toBe(false);
    expect(ref.D === (trade.exit - steps[at(20, 2)]) / d).toBe(true);
    expect(ref.D).toBeGreaterThan(0);
    expect(ref.Rref === R - ref.D).toBe(true);
  });

  it('takes the target when the target comes first', () => {
    const { steps, trade, ref } = scenario([[0, 0.4, 1.3, 0.9]], 1, 1);
    expect(trade.reason).toBe('tp');
    expect(ref.exitRef === steps[at(20, 2)]).toBe(true);
    expect(ref.mismatch).toBe(false);
  });

  it('follows the steps when one bar touches both levels, in either order, while the engine takes the stop', () => {
    const stopFirst = scenario([[0, -1.2, 1.3, 0]], 1, 1);
    expect(stopFirst.trade.reason).toBe('sl');
    expect(stopFirst.ref.exitRef === stopFirst.steps[at(20, 1)]).toBe(true);
    expect(stopFirst.ref.mismatch).toBe(false);

    const targetFirst = scenario([[0, 1.3, -1.2, 0]], 1, 1);
    expect(targetFirst.trade.reason).toBe('sl');
    expect(targetFirst.ref.exitRef === targetFirst.steps[at(20, 1)]).toBe(true);
    expect(targetFirst.ref.hour).toBe(20);
    expect(targetFirst.ref.mismatch).toBe(false);
    expect(targetFirst.ref.D).toBeLessThan(-2);
  });

  it('fills a sell at the first step at or above its stop', () => {
    const { steps, trade, ref } = scenario([[0, -0.4, 1.2, 0.5]], -1, 1);
    expect(trade.reason).toBe('sl');
    expect(ref.exitRef === steps[at(20, 2)]).toBe(true);
    expect(ref.mismatch).toBe(false);
  });

  it('fills a jump past the stop at the price of the step', () => {
    const { steps, trade, ref } = scenario([[0, -0.2, -3, -2.5]], 1, 1);
    expect(trade.reason).toBe('sl');
    expect(ref.exitRef === steps[at(20, 2)]).toBe(true);
    expect(ref.D).toBeGreaterThan(1.9);
  });

  it('fills a gap through the stop at the open, like the engine', () => {
    const { steps, candles, trade, ref } = scenario([[0, 0.1, -0.1, 0.05], [-2, -1.5, -1.8, -1.6]], 1, 1);
    expect(trade.reason).toBe('sl');
    expect(trade.exitIdx).toBe(21);
    expect(trade.exit === candles[21].o).toBe(true);
    expect(ref.exitRef === candles[21].o).toBe(true);
    expect(ref.exitRef === steps[at(21, 0)]).toBe(true);
    expect(ref.mismatch).toBe(false);
    expect(ref.D === 0).toBe(true);
  });

  it('fills a gap through the target at the open on a bar that never reaches the stop', () => {
    const { candles, trade, ref } = scenario([[0, 0.1, -0.1, 0.05], [2, 1.5, 1.8, 2.1]], 1, 1);
    expect(trade.reason).toBe('tp');
    expect(candles[21].l).toBeGreaterThan(trade.entry - D0);
    expect(trade.exit === candles[21].o).toBe(true);
    expect(ref.exitRef === candles[21].o).toBe(true);
    expect(ref.D === 0).toBe(true);
  });

  it('ignores the upside without a target', () => {
    const { steps, trade, ref } = scenario([[0, 3, 5, 2], [1, -1.5, 0, 0]], 1, 0);
    expect(trade.reason).toBe('sl');
    expect(trade.exitIdx).toBe(21);
    expect(ref.exitRef === steps[at(21, 1)]).toBe(true);
    expect(ref.hour).toBe(21);
    expect(ref.mismatch).toBe(false);
  });

  it('keeps the engine exit for a trade that ends with the data', () => {
    const { trade, ref, R } = scenario([[0, 0.2, -0.2, 0]], 1, 1);
    expect(trade.reason).toBe('end');
    expect(ref.exitRef === trade.exit).toBe(true);
    expect(ref.mismatch).toBe(false);
    expect(ref.D === 0).toBe(true);
    expect(ref.Rref === R).toBe(true);
  });

  it('flags a stop exit that no step reaches by its exit hour, without throwing', () => {
    const { trade, a, steps, R } = scenario([[0, 0.2, -0.2, 0]], 1, 1);
    const fake: BtTrade = { ...trade, reason: 'sl', exitIdx: 21 };
    const ref = referenceTrade(fake, R, 1, 1, a, steps, N);
    expect(ref.mismatch).toBe(true);
    expect(ref.hour).toBeNull();
    expect(ref.exitRef === fake.exit).toBe(true);
    expect(ref.D === 0).toBe(true);
  });

  it('matches the engine bar for every stop and target exit of ten random rules on path 0', () => {
    const cfg = { ...FIXED, hours: 400, rules: 10 };
    const { steps, dataset } = generatePath(cfg, 12, 0);
    const a = classificationAtr(dataset);
    const f = featuresFor(dataset.candles);
    const s = ruleSettings(0);
    const reasons = new Set<BtExitReason>();
    let mismatches = 0;
    for (const g of drawGenomes(cfg)) {
      for (const { trade, R } of runRuleTrades(dataset, g, f, s)) {
        const ref = referenceTrade(trade, R, g.slAtr, g.tpAtr, a, steps, 12);
        reasons.add(trade.reason);
        if (ref.mismatch) mismatches++;
        if (trade.reason === 'signal' || trade.reason === 'end') expect(ref.D === 0).toBe(true);
      }
    }
    expect([...reasons].sort()).toEqual(['end', 'signal', 'sl', 'tp']);
    expect(mismatches).toBe(0);
  });
});

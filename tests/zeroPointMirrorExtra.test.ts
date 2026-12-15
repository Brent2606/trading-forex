import { describe, expect, it } from 'vitest';
import type { Candle } from '../src/core/candles';
import type { Dataset } from '../src/core/lab';
import { FIXED } from '../src/zeropoint/config';
import { generatePath, hourlyRegimes } from '../src/zeropoint/generate';
import { classificationAtr, measurePair, sampleSignalBars } from '../src/zeropoint/mirror';

const T0 = Date.UTC(2020, 0, 6);
const H = 3_600_000;
const P = 1.1;
/** Signal bar: ATR(14) is warmed up through it on narrow, identical bars. */
const M = 20;

function flat(i: number, half = 0.0005): Candle {
  return { t: T0 + i * H, o: P, h: P + half, l: P - half, c: P, v: 1 };
}

function dsOf(candles: Candle[]): Dataset {
  return { symbol: 'EURUSD', pip: 0.0001, spreadPips: 0, conv: { kind: 'one' }, candles };
}

describe('zero-point mirror pair, k = 2 with a distinct entry open', () => {
  // Regression 11: measurePair's entry (next bar's open, not the signal close or another price)
  // and distance (k × ATR of the signal bar, not k = 1 or another bar's ATR).
  it('takes the entry from the next open and the distance from k times the signal-bar ATR', () => {
    const c = Array.from({ length: 30 }, (_, i) => flat(i));
    const o = P + 0.0003;
    c[M + 1] = { t: T0 + (M + 1) * H, o, h: o + 0.0002, l: o - 0.0002, c: o + 0.0001, v: 1 };
    const ds = dsOf(c);
    const a = classificationAtr(ds);
    const pair = measurePair(ds, a, M, 2, 0);
    expect(c[M + 1].o).not.toBe(c[M].c);
    expect(c[M + 1].o).not.toBe(c[M + 1].h);
    expect(c[M + 1].o).not.toBe(c[M + 1].l);
    expect(c[M + 1].o).not.toBe(c[M + 1].c);
    expect(a[M + 1]).not.toBe(a[M]);
    expect(pair.buy.reason).toBe('end');
    expect(pair.sell.reason).toBe('end');
    expect(pair.exitIdx).toBe(29);
    expect(pair.entry === c[M + 1].o).toBe(true);
    expect(pair.d === 2 * a[M]).toBe(true);
    expect(pair.upper === c[M + 1].o + 2 * a[M]).toBe(true);
    expect(pair.lower === c[M + 1].o - 2 * a[M]).toBe(true);
  });
});

describe('zero-point path offsets', () => {
  const cfg = { ...FIXED, hours: 400 };

  // Regression 12: the + p offsets of the regime and step seeds in hourlyRegimes and generatePath.
  it('generates path 3 as path 0 with the regime and step seeds increased by 3', () => {
    const shifted = { ...cfg, seeds: { ...cfg.seeds, regime: cfg.seeds.regime + 3, step: cfg.seeds.step + 3 } };
    expect(generatePath(cfg, 12, 3)).toEqual(generatePath(shifted, 12, 0));
    expect(hourlyRegimes(cfg, 3)).not.toEqual(hourlyRegimes(cfg, 0));
  });

  // Regression 12: the + p offset of the mirror seed in sampleSignalBars.
  it('samples path 3 signal bars as path 0 with the mirror seed increased by 3', () => {
    const mirrorShifted = { ...cfg, seeds: { ...cfg.seeds, mirror: cfg.seeds.mirror + 3 } };
    expect(sampleSignalBars(cfg, 3)).toEqual(sampleSignalBars(mirrorShifted, 0));
    expect(sampleSignalBars(cfg, 3)).not.toEqual(sampleSignalBars(cfg, 0));
  });
});

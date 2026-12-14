import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { FIXED, type ZeroPointConfig } from '../src/zeropoint/config';
import { generatePath } from '../src/zeropoint/generate';

const T0 = Date.UTC(2020, 0, 6);
const HOUR = 3_600_000;

/** The hourly regimes replayed independently from a fresh regime RNG (true = busy). */
function expectedRegimes(cfg: ZeroPointConfig, p: number): boolean[] {
  const rng = new Rng(cfg.seeds.regime + p);
  const out: boolean[] = [false];
  for (let i = 1; i < cfg.hours; i++) {
    const prev = out[i - 1];
    const u = rng.next();
    out.push(u < (prev ? cfg.pBusyToCalm : cfg.pCalmToBusy) ? !prev : prev);
  }
  return out;
}

/** Checks every step against the recurrence with a fresh step RNG, and every candle against its slice. */
function checkPath(cfg: ZeroPointConfig, n: number, p: number, regimes: readonly boolean[]) {
  const { steps, dataset } = generatePath(cfg, n, p);
  expect(steps).toBeInstanceOf(Float64Array);
  expect(steps.length).toBe(cfg.hours * n);
  expect(steps[0]).toBe(cfg.startPrice);
  const rng = new Rng(cfg.seeds.step + p);
  for (let j = 1; j < steps.length; j++) {
    const sigma = regimes[Math.floor(j / n)] ? cfg.sigmaBusy : cfg.sigmaCalm;
    const want = steps[j - 1] + (sigma / Math.sqrt(n)) * rng.normal();
    if (steps[j] !== want) expect.fail(`step ${j} at n=${n}: ${steps[j]} !== ${want}`);
  }
  expect(dataset.symbol).toBe('EURUSD');
  expect(dataset.pip).toBe(0.0001);
  expect(dataset.spreadPips).toBe(0);
  expect(dataset.conv).toEqual({ kind: 'one' });
  expect(Object.keys(dataset).sort()).toEqual(['candles', 'conv', 'pip', 'spreadPips', 'symbol']);
  expect(dataset.candles.length).toBe(cfg.hours);
  for (let i = 0; i < cfg.hours; i++) {
    const slice = Array.from(steps.subarray(i * n, i * n + n));
    const b = dataset.candles[i];
    expect(b).toEqual({ t: T0 + i * HOUR, o: slice[0], h: Math.max(...slice), l: Math.min(...slice), c: slice[n - 1], v: 1 });
    if (i > 0) {
      // The next hour's open is one ordinary step from the previous close, with the new hour's sigma.
      const prevClose = dataset.candles[i - 1].c;
      expect(prevClose).toBe(steps[i * n - 1]);
      expect(b.o).toBe(steps[i * n]);
    }
  }
  return { steps, dataset };
}

describe('zero-point generator', () => {
  it('is exactly repeatable and starts at the start price', () => {
    const cfg = { ...FIXED, hours: 30 };
    const a = generatePath(cfg, 12, 3);
    const b = generatePath(cfg, 12, 3);
    expect(Array.from(a.steps)).toEqual(Array.from(b.steps));
    expect(a.dataset).toEqual(b.dataset);
    expect(a.steps.length).toBe(30 * 12);
    expect(a.steps[0]).toBe(1.1);
    expect(a.dataset.candles[0].t).toBe(Date.UTC(2020, 0, 6, 0));
    expect(a.dataset.candles[29].t).toBe(Date.UTC(2020, 0, 7, 5));
    // Another path is another walk.
    expect(generatePath(cfg, 12, 4).steps[1]).not.toBe(a.steps[1]);
  });

  it('follows the seeded recurrence and folds every hour exactly', () => {
    const cfg = { ...FIXED, hours: 40 };
    checkPath(cfg, 12, 0, expectedRegimes(cfg, 0));
  });

  it('uses the same hourly regimes at every resolution, with both regimes present', () => {
    const cfg = { ...FIXED, hours: 200 };
    const p = 0;
    const regimes = expectedRegimes(cfg, p);
    expect(regimes[0]).toBe(false);
    expect(regimes).toContain(true);
    expect(regimes.slice(1)).toContain(false);
    const r12 = checkPath(cfg, 12, p, regimes);
    const r60 = checkPath(cfg, 60, p, regimes);
    // Same hours, same times, different walks.
    expect(r60.dataset.candles.map((c) => c.t)).toEqual(r12.dataset.candles.map((c) => c.t));
    expect(r60.steps.length).toBe(200 * 60);
    // A busy hour moves more on average than a calm one at both resolutions.
    for (const { steps } of [r12, r60]) {
      const n = steps.length / cfg.hours;
      let busy = 0;
      let calm = 0;
      let nb = 0;
      let nc = 0;
      for (let j = 1; j < steps.length; j++) {
        const sq = (steps[j] - steps[j - 1]) ** 2;
        if (regimes[Math.floor(j / n)]) {
          busy += sq;
          nb++;
        } else {
          calm += sq;
          nc++;
        }
      }
      expect(busy / nb).toBeGreaterThan(calm / nc);
    }
  });

  it('keeps the FIXED settings', () => {
    expect(FIXED.paths).toBe(200);
    expect(FIXED.hours).toBe(5000);
    expect(FIXED.stepsPerHour).toEqual([12, 60, 600]);
    expect(FIXED.stopSlipAtr).toEqual([0, 0.2]);
    expect(FIXED.mirrorK).toEqual([1, 2, 4]);
    expect(FIXED.mirrorPerPath).toBe(20);
    expect(FIXED.sigmaCalm).toBe(0.001);
    expect(FIXED.sigmaBusy).toBe(0.0025);
    expect(FIXED.pCalmToBusy).toBe(0.02);
    expect(FIXED.pBusyToCalm).toBe(0.02);
    expect(FIXED.startPrice).toBe(1.1);
    expect(FIXED.seeds).toEqual({ regime: 20261214, step: 30261214, mirror: 40261214 });
  });
});

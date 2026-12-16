/**
 * Seeded measurement of the false-pass rate and power of the complete decision on synthetic
 * periods, and the calibration of the group threshold. Import-safe; the command is power-cli.ts:
 *   node scripts/holdout/run.mjs power [seed] [null periods] [periods per edge]
 */
import { Rng } from '../../src/core/rng';
import { decide, groupPassesAt, type Decision, type TradeU, type VariantInput } from './decision';
import { BASE_GROUP_T, holmThresholds, PLACES, pString, thresholdP, WEEKS } from './protocol';

/** Model assumptions (docs/holdout-fase1.md). */
export const MODEL = Object.freeze({
  tradesPerMonth: 83,
  sdR: 1.13,
  inflation: 3,
  adjacentCorr: 0.16,
  controls: 200,
  pairs: ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'],
  /** Extra cost of the variable spread per trade in R: mean and spread of its noise. */
  variableCost: 0.02,
  variableNoise: 0.05,
  /** Cost of one extra spread per trade in R, uniform on [0.5, 1.5] times this. */
  spreadCostR: 0.06,
});

const lambda8 = (MODEL.tradesPerMonth * 12) / 52;
const rho = (MODEL.inflation - 1) / (lambda8 - 1);
const phi = (MODEL.adjacentCorr * MODEL.inflation) / (lambda8 * rho);

function poisson(rng: Rng, mean: number): number {
  if (mean > 200) return Math.max(0, Math.round(mean + Math.sqrt(mean) * rng.normal()));
  const L = Math.exp(-mean);
  let k = 0;
  let p = 1;
  for (;;) {
    p *= rng.next();
    if (p <= L) return k;
    k++;
  }
}

const u = (r: number) => BigInt(Math.round(r * 1e6));

/**
 * One synthetic period: every trade of the eight and of the 200 controls, in both variants with
 * both spreads. The controls enter the decision through their exact count and micro-R sum;
 * `onControl` sees each control trade's micro-R in the order vast, vast doubled, variabel, variabel doubled.
 */
export function syntheticPeriod(rng: Rng, edge: number, W = WEEKS, onControl?: (id: Omit<TradeU, 'u'>, us: readonly bigint[]) => void): Record<'vast' | 'variabel', VariantInput> {
  const s = MODEL.sdR;
  const idio = Math.sqrt(1 - rho) * s;
  const lambdaC = (MODEL.controls * lambda8) / PLACES;
  const out: Record<'vast' | 'variabel', VariantInput & { eight: TradeU[]; eightDouble: TradeU[] }> = {
    vast: { eight: [], eightDouble: [], controls: { n: 0, sum: 0n }, complete: true },
    variabel: { eight: [], eightDouble: [], controls: { n: 0, sum: 0n }, complete: true },
  };
  const acc = [0n, 0n, 0n, 0n];
  let nControls = 0;
  let f = rng.normal() * Math.sqrt(rho) * s;
  for (let week = 0; week < W; week++) {
    if (week > 0) f = phi * f + Math.sqrt(1 - phi * phi) * Math.sqrt(rho) * s * rng.normal();
    const n = poisson(rng, lambda8);
    for (let k = 0; k < n; k++) {
      const rule = Math.floor(rng.next() * PLACES);
      const pair = MODEL.pairs[Math.floor(rng.next() * MODEL.pairs.length)];
      const rv = edge + f + idio * rng.normal();
      const rw = rv - MODEL.variableCost + MODEL.variableNoise * rng.normal();
      const cost = MODEL.spreadCostR * (0.5 + rng.next());
      out.vast.eight.push({ rule, pair, week, u: u(rv) });
      out.vast.eightDouble.push({ rule, pair, week, u: u(rv - cost) });
      out.variabel.eight.push({ rule, pair, week, u: u(rw) });
      out.variabel.eightDouble.push({ rule, pair, week, u: u(rw - 1.2 * cost) });
    }
    // Controls: every trade of the 200 rules on its own (rule, pair, week), the same market shock and
    // the same cost model, no edge. Each outcome becomes whole micro-R (BigInt) once, and the four
    // sums are BigInt from the first trade on, like every other decision sum.
    const nc = poisson(rng, lambdaC);
    for (let k = 0; k < nc; k++) {
      const rule = PLACES + Math.floor(rng.next() * MODEL.controls);
      const pair = MODEL.pairs[Math.floor(rng.next() * MODEL.pairs.length)];
      const rv = f + idio * rng.normal();
      const rw = rv - MODEL.variableCost + MODEL.variableNoise * rng.normal();
      const cost = MODEL.spreadCostR * (0.5 + rng.next());
      const us = [u(rv), u(rv - cost), u(rw), u(rw - 1.2 * cost)];
      for (let j = 0; j < 4; j++) acc[j] += us[j];
      onControl?.({ rule, pair, week }, us);
    }
    nControls += nc;
  }
  out.vast.controls = { n: nControls, sum: acc[0] };
  out.vast.controlsDouble = { n: nControls, sum: acc[1] };
  out.variabel.controls = { n: nControls, sum: acc[2] };
  out.variabel.controlsDouble = { n: nControls, sum: acc[3] };
  return out;
}

export interface Calibration {
  periods: number;
  initialT: string;
  initialPasses: number;
  finalT: string;
  finalPasses: number;
  steps: number;
}

/** Raises only the group threshold in 0.010 steps until 80 * passes <= periods, on the same periods. */
export function calibrate(decisions: readonly Pick<Decision, 'variants'>[], W = WEEKS, base = BASE_GROUP_T): Calibration {
  const p0 = thresholdP(base);
  const passes = (p: bigint) => decisions.filter((d) => groupPassesAt(d, W, p)).length;
  const initialPasses = passes(p0);
  let steps = 0;
  let n = initialPasses;
  while (80n * BigInt(n) > BigInt(decisions.length)) {
    steps++;
    n = passes(p0 + 10n * BigInt(steps));
  }
  return { periods: decisions.length, initialT: base, initialPasses, finalT: pString(p0 + 10n * BigInt(steps)), finalPasses: n, steps };
}

export interface Measurement {
  seed: number;
  model: typeof MODEL;
  calibration: Calibration;
  nullOutcomes: Record<string, number>;
  edges: { edge: number; periods: number; passes: number; rate: number }[];
}

export function measure(seed: number, nullPeriods: number, edgePeriods: number, edges: readonly number[] = [0.1, 0.15, 0.2]): Measurement {
  const holmT = holmThresholds();
  const rng = new Rng(seed);
  const kept: Pick<Decision, 'variants'>[] = [];
  const nullOutcomes: Record<string, number> = {};
  for (let k = 0; k < nullPeriods; k++) {
    const d = decide({ W: WEEKS, groupT: BASE_GROUP_T, holmT, rules: PLACES, variants: syntheticPeriod(rng, 0) });
    nullOutcomes[d.outcome] = (nullOutcomes[d.outcome] ?? 0) + 1;
    kept.push({ variants: d.variants });
  }
  const calibration = calibrate(kept);
  const out = edges.map((edge) => {
    let passes = 0;
    for (let k = 0; k < edgePeriods; k++) {
      if (decide({ W: WEEKS, groupT: calibration.finalT, holmT, rules: PLACES, variants: syntheticPeriod(rng, edge) }).outcome === 'gehaald') passes++;
    }
    return { edge, periods: edgePeriods, passes, rate: passes / edgePeriods };
  });
  return { seed, model: MODEL, calibration, nullOutcomes, edges: out };
}

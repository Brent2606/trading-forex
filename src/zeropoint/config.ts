/**
 * ZERO-POINT INSTRUMENT (part 1): settings.
 *
 * Measures the backtester's baseline on synthetic prices only (PAPER/DEMO): a random walk with
 * calm and busy hours, and mirrored buy/sell pairs on it with symmetric stops and targets. On a
 * driftless path without costs the pairs should cancel; what is left is the engine's own bias.
 */
export interface ZeroPointConfig {
  /** Number of independent synthetic paths. */
  paths: number;
  /** Hourly candles per path. */
  hours: number;
  /** Price steps per hour; every resolution folds into the same hourly candles. */
  stepsPerHour: readonly number[];
  /** Stop slippage settings X in ATR(14) multiples, passed through the lab score settings. */
  stopSlipAtr: readonly number[];
  /** Stop and target distances k in ATR(14) multiples of the signal bar. */
  mirrorK: readonly number[];
  /** Signal bars sampled (with replacement) per path. */
  mirrorPerPath: number;
  /** Volatility of a calm hour, in price units per hour. */
  sigmaCalm: number;
  /** Volatility of a busy hour, in price units per hour. */
  sigmaBusy: number;
  /** Chance per hour of switching from calm to busy. */
  pCalmToBusy: number;
  /** Chance per hour of switching from busy to calm. */
  pBusyToCalm: number;
  startPrice: number;
  /** Random lab rules measured against the step paths: the first `rules` draws of one Rng. */
  rules: number;
  /** Seed of that one Rng. */
  ruleSeed: number;
  seeds: { regime: number; step: number; mirror: number };
}

export const FIXED: ZeroPointConfig = Object.freeze({
  paths: 200,
  hours: 5000,
  stepsPerHour: Object.freeze([12, 60, 600]),
  stopSlipAtr: Object.freeze([0, 0.2]),
  mirrorK: Object.freeze([1, 2, 4]),
  mirrorPerPath: 20,
  sigmaCalm: 0.001,
  sigmaBusy: 0.0025,
  pCalmToBusy: 0.02,
  pBusyToCalm: 0.02,
  startPrice: 1.1,
  rules: 300,
  ruleSeed: 2026,
  seeds: Object.freeze({ regime: 20261214, step: 30261214, mirror: 40261214 }),
});

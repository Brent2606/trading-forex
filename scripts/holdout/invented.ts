/**
 * R-12B1: invented, seeded fixtures for the holdout tests and the later rehearsal. Made-up pairs
 * and hourly prices only, never real or replayed prices. Import-safe; imports only src/core.
 */
import type { Candle } from '../../src/core/candles';
import type { Dataset } from '../../src/core/lab';
import { Rng } from '../../src/core/rng';
import { HOUR, isFxOpen } from '../../src/core/time';

/** Invented pairs: two quoted in USD, one with USD as base, one with a constant conversion. */
export const REHEARSAL_PAIRS: readonly Omit<Dataset, 'candles'>[] = [
  { symbol: 'NEOUSD', pip: 0.0001, spreadPips: 1, conv: { kind: 'one' } },
  { symbol: 'FOXUSD', pip: 0.0001, spreadPips: 1.2, conv: { kind: 'one' } },
  { symbol: 'USDZED', pip: 0.01, spreadPips: 1.5, conv: { kind: 'inverse' } },
  { symbol: 'KAPLUM', pip: 0.0001, spreadPips: 1.1, conv: { kind: 'const', k: 1.25 } },
];

/** Made-up hourly prices in long runs (as tests/scoreIdentity.test.ts), market hours only. */
export function inventedSeries(seed: number, k: number, from: number, to: number): Candle[] {
  const rng = new Rng(seed * 100 + k);
  const out: Candle[] = [];
  let p = REHEARSAL_PAIRS[k].pip === 0.01 ? 150 : 1.1;
  let drift = 0;
  let i = 0;
  for (let t = from; t < to; t += HOUR) {
    if (!isFxOpen(t)) continue;
    if (i++ % 160 === 0) drift = rng.next() < 0.5 ? -0.0005 : 0.0005;
    const o = p;
    p = o * Math.exp(drift + (rng.next() - 0.5) * 0.004);
    const wick = () => o * rng.next() * 0.0008;
    out.push({ t, o, h: Math.max(o, p) + wick(), l: Math.min(o, p) - wick(), c: p, v: 1 });
  }
  return out;
}

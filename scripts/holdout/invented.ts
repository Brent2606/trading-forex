/**
 * R-12B1: invented, seeded fixtures for the holdout tests and the later rehearsal. Made-up pairs
 * and hourly prices only, never real or replayed prices. Import-safe; imports only src/core and ./protocol.
 */
import { DEFAULT_AUTOPILOT, freshAutopilotState } from '../../src/core/autopilot';
import type { Candle } from '../../src/core/candles';
import { dataIdentity, scoreIdentity, settingsIdentity } from '../../src/core/dataId';
import { randomGenome, similarSignal } from '../../src/core/genome';
import { DEFAULT_LAB, leaderboardOrder, scoreGenome, scoreSettings, type Dataset, type Evaluation } from '../../src/core/lab';
import { Rng } from '../../src/core/rng';
import { HOUR, isFxOpen } from '../../src/core/time';
import { boardLimits } from './protocol';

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

/** The source the rehearsal's invented lab reports (the H1 history of an invented broker). */
export const REHEARSAL_SOURCE = 'history H1 · repetitie: verzonnen koersen';

/**
 * Builds the development snapshot the bot would have saved, from the lab's own scoring: a board
 * filled as Lab.addToHof fills it (no twins, at most perFamily per strategy, at most size rules),
 * in draw order, with the board size the bot derives from the saved maxDeployments.
 */
export function inventedSnapshot(seed: number, datasets: Dataset[], source: string, maxDeployments = DEFAULT_AUTOPILOT.maxDeployments): { snapshot: string; dev: string } {
  const settings = scoreSettings(DEFAULT_LAB);
  const usable = datasets.filter((d) => d.candles.length >= settings.minBars);
  const id = scoreIdentity(dataIdentity(source, usable), settings);
  const { size, perFamily } = boardLimits(maxDeployments);
  const rng = new Rng(seed + 7);
  let board: Evaluation[] = [];
  for (let k = 0; k < 20_000 && board.length < size; k++) {
    const e: Evaluation = { ...scoreGenome(randomGenome(rng), usable, settings, 1), at: 0, dataId: id.id };
    if (!(e.score > 0) || !(e.train.meanR > 0)) continue;
    const twins = board.filter((x) => x.id !== e.id && similarSignal(x.genome, e.genome));
    if (twins.some((t) => leaderboardOrder(t, e) <= 0)) continue;
    board = board.filter((x) => x.id !== e.id && !twins.includes(x));
    board.push(e);
    board.sort(leaderboardOrder);
    const inFamily = new Map<string, number>();
    board = board.filter((x) => {
      const n = (inFamily.get(x.genome.strategy) ?? 0) + 1;
      inFamily.set(x.genome.strategy, n);
      return n <= perFamily;
    });
    board.length = Math.min(board.length, size);
  }
  const stats = { generation: 1, tested: 5000, bestScore: board[0]?.score ?? 0, lastImprovement: 0, dataKind: 'real', dataLabel: 'repetitie', bars: id.bars, dataVersion: 1, dataId: id.id, settingsId: settingsIdentity(settings), lastBar: id.lastBar, provisional: false, retest: 0 };
  return {
    snapshot: JSON.stringify({ version: 1, lab: { hof: board, stats }, autopilot: freshAutopilotState({ maxDeployments, tf: 'H1' }) }),
    dev: JSON.stringify({ source, datasets }),
  };
}

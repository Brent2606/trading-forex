/**
 * Seeded dress rehearsal (repetitie) of a whole round on invented prices, in a fresh temporary
 * folder with its own clock. It never reads or writes a real register and uses no budget.
 * Import-safe; the command is rehearsal-cli.ts:
 *   node scripts/holdout/run.mjs rehearsal [seed]
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Dataset } from '../../src/core/lab';
import { HOUR } from '../../src/core/time';
import { inventedSeries, inventedSnapshot, REHEARSAL_PAIRS, REHEARSAL_SOURCE } from './invented';
import { calendar, expectedHour, Refusal, sha256 } from './protocol';
import { recordRound } from './record';
import { readChain, type Head, type RoundRecord } from './registry';
import { runTest, type TestResult } from './test';

export interface RehearsalOptions {
  seed?: number;
  weekShift?: number;
  devBars?: number;
  /** The maxDeployments the invented bot saved (default: the bot's own default). */
  maxDeployments?: number;
  /** Test seam: another draw limit for the controls. */
  maxDraws?: number;
  keepDir?: boolean;
}

export interface Rehearsal {
  dir: string;
  record: RoundRecord;
  anchor: string;
  result: TestResult;
  refusals: Record<string, string>;
  /** The saved leaderboard the round was chosen from, as read back from the snapshot text. */
  board: { entries: number; maxDeployments: number };
}

/** The text of an intended refusal; anything else is not a refusal and is thrown on. */
const refusal = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof Refusal) return e.message;
    throw e;
  }
  return '';
};

export function rehearse(opts: RehearsalOptions = {}): Rehearsal {
  const seed = opts.seed ?? 20270115;
  const cal = calendar(opts.weekShift ?? 0);
  const devBars = opts.devBars ?? 2400;
  const dir = mkdtempSync(join(tmpdir(), 'neonfx-repetitie-'));
  try {
    const register = join(dir, 'register');
    // One invented price history per pair; development ends before T, the test uses the rest.
    const from = cal.T - Math.ceil((devBars * 7) / 5 + 48) * HOUR;
    const full = REHEARSAL_PAIRS.map((_, k) => inventedSeries(seed, k, from, cal.end + 24 * HOUR));
    const datasets: Dataset[] = REHEARSAL_PAIRS.map((p, k) => ({ ...p, candles: full[k].filter((c) => c.t < cal.T) }));
    const { snapshot, dev } = inventedSnapshot(seed, datasets, REHEARSAL_SOURCE, opts.maxDeployments);
    const saved = JSON.parse(snapshot) as { lab: { hof: unknown[] }; autopilot: { config: { maxDeployments: number } } };
    const board = { entries: saved.lab.hof.length, maxDeployments: saved.autopilot.config.maxDeployments };
    const financing = JSON.stringify({
      source: 'broker',
      asOf: cal.asOf,
      note: 'repetitie: verzonnen tarieven',
      pairs: { NEOUSD: { longPipsPerNight: 0.6, shortPipsPerNight: -0.3 }, FOXUSD: { longPipsPerNight: -0.4, shortPipsPerNight: 0.7 }, USDZED: { longPipsPerNight: 1.2, shortPipsPerNight: -2.5 }, KAPLUM: { longPipsPerNight: 0.2, shortPipsPerNight: 0.2 } },
    });
    let clock = cal.T;
    const git = () => ({ commit: 'f'.repeat(40), clean: true });
    const refusals: Record<string, string> = {};
    const base = { now: () => clock, git, registerDir: register, mode: 'repetitie' as const, head: { round: 0 } as Head, snapshotText: snapshot, devText: dev, financingText: financing, weekShift: cal.weekShift, maxDraws: opts.maxDraws };
    refusals.lateRecord = refusal(() => recordRound({ ...base, now: () => cal.start }));
    const { record, text } = recordRound(base);
    const anchor = sha256(text);
    refusals.overwrite = refusal(() => recordRound({ ...base, head: { round: 1, sha256: anchor } }));
    // The complete test prices: the warm-up and every invented bar before the end of the window.
    const pairs = Object.fromEntries(REHEARSAL_PAIRS.map((p, k) => [p.symbol, full[k].filter((c) => c.t < cal.end)]));
    const test = { now: () => clock, git, registerDir: register, mode: 'repetitie' as const, round: 1, anchor, testData: () => JSON.stringify({ pairs }) };
    refusals.early = refusal(() => runTest(test));
    clock = cal.end;
    refusals.realRegister = refusal(() => readChain(register, 'echt'));
    refusals.realTest = refusal(() => runTest({ ...test, mode: 'echt' }));
    // Two rejected price files, each refused by the validation before the round counts as used:
    // a pair that is not in the record, then the first pair without its first expected hour.
    const unknown = { ...pairs, ZZZUSD: [] };
    refusals.invalidPrices = refusal(() => runTest({ ...test, testData: () => JSON.stringify({ pairs: unknown }) }));
    const first = REHEARSAL_PAIRS[0].symbol;
    let hour = record.dates.start;
    while (hour < record.dates.end && !expectedHour(hour, record.marketHours[0].closures)) hour += HOUR;
    // Never hand on a file that is still complete: it would consume the round.
    if (!(hour < record.dates.end) || !pairs[first].some((c) => c.t === hour)) throw new Refusal('rehearsal: no expected hour to leave out');
    const incomplete = { ...pairs, [first]: pairs[first].filter((c) => c.t !== hour) };
    refusals.incompletePrices = refusal(() => runTest({ ...test, testData: () => JSON.stringify({ pairs: incomplete }) }));
    const result = runTest(test);
    refusals.second = refusal(() => runTest(test));
    return { dir, record, anchor, result, refusals, board };
  } finally {
    if (!opts.keepDir) rmSync(dir, { recursive: true, force: true });
  }
}

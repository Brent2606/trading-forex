/**
 * The record command (a leaf: nothing imports this file). Start it only through the launcher:
 *   node scripts/holdout/run.mjs record <lab status.json> <development data.json> <financing.json> <register folder> <head> [week shift]
 * <head> is the published state of the register: `eerste` for the very first round, otherwise
 * `N:<SHA-256 of ronde-N.json as published>`.
 */
import { builtGit, type GitState } from './git';
import { MAX_FINANCING_BYTES, MAX_LAB_STATUS_BYTES, MAX_PRICE_FILE_BYTES, Refusal, sha256 } from './protocol';
import { recordRound } from './record';
import { cliMessage, readInput, recordFile, type Head } from './registry';

function head(s: string): Head {
  if (s === 'eerste') return { round: 0 };
  const m = /^([1-4]):([0-9a-f]{64})$/.exec(s);
  if (!m) throw new Refusal('head must be eerste or N:<published SHA-256 of ronde-N.json>');
  return { round: Number(m[1]), sha256: m[2] };
}

declare const __HOLDOUT_COMMAND__: string | undefined;

/** The command itself, with the clock and Git passed in: returns what it prints, throws on refusal. */
export function recordCommand(argv: string[], env: { now(): number; git(): GitState }): string {
  const [snapshot, dev, financing, registerDir, top, shift] = argv;
  if (!snapshot || !dev || !financing || !registerDir || !top || argv.length > 6) throw new Refusal('usage: record <lab status.json> <development data.json> <financing.json> <register folder> <eerste|N:sha256> [week shift]');
  if (shift !== undefined && !/^-?\d{1,4}$/.test(shift)) throw new Refusal('week shift must be a whole number');
  const published = head(top);
  const snapshotText = readInput(snapshot, 'lab status', MAX_LAB_STATUS_BYTES);
  const devText = readInput(dev, 'development data', MAX_PRICE_FILE_BYTES);
  const financingText = readInput(financing, 'financing', MAX_FINANCING_BYTES);
  const out = recordRound({
    now: env.now,
    git: env.git,
    registerDir,
    mode: 'echt',
    head: published,
    snapshotText,
    devText,
    financingText,
    weekShift: shift === undefined ? 0 : Number(shift),
  });
  // Only the controlled file name, never the register path.
  return `recorded ${recordFile(out.record.round)}\nSHA-256 of the file (publish before ${out.record.dates.startIso}): ${sha256(out.text)}`;
}

export function main(argv: string[]): void {
  try {
    console.log(recordCommand(argv, { now: () => Date.now(), git: builtGit }));
  } catch (e) {
    console.error(cliMessage(e, 'record'));
    process.exitCode = 1;
  }
}

// Import-safe: runs only inside the bundle that run.mjs builds for this command.
if (typeof __HOLDOUT_COMMAND__ !== 'undefined' && __HOLDOUT_COMMAND__ === 'record') main(process.argv.slice(2));

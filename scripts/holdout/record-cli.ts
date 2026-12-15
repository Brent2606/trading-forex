/**
 * The record command (a leaf: nothing imports this file). Start it only through the launcher:
 *   node scripts/holdout/run.mjs record <lab status.json> <development data.json> <financing.json> <register folder> <head> [week shift]
 * <head> is the published state of the register: `eerste` for the very first round, otherwise
 * `N:<SHA-256 of ronde-N.json as published>`.
 */
import { readFileSync } from 'node:fs';
import { builtGit } from './git';
import { sha256 } from './protocol';
import { recordRound } from './record';
import type { Head } from './registry';

function head(s: string): Head {
  if (s === 'eerste') return { round: 0 };
  const m = /^([1-4]):([0-9a-f]{64})$/.exec(s);
  if (!m) throw new Error('head must be eerste or N:<published SHA-256 of ronde-N.json>');
  return { round: Number(m[1]), sha256: m[2] };
}

declare const __HOLDOUT_COMMAND__: string | undefined;

function record(argv: string[]): void {
  const [snapshot, dev, financing, registerDir, top, shift] = argv;
  if (!snapshot || !dev || !financing || !registerDir || !top || argv.length > 6) throw new Error('usage: record <lab status.json> <development data.json> <financing.json> <register folder> <eerste|N:sha256> [week shift]');
  if (shift !== undefined && !/^-?\d{1,4}$/.test(shift)) throw new Error('week shift must be a whole number');
  const out = recordRound({
    now: () => Date.now(),
    git: builtGit,
    registerDir,
    mode: 'echt',
    head: head(top),
    snapshotText: readFileSync(snapshot, 'utf8'),
    devText: readFileSync(dev, 'utf8'),
    financingText: readFileSync(financing, 'utf8'),
    weekShift: shift === undefined ? 0 : Number(shift),
  });
  console.log(`recorded ${out.path}\nSHA-256 of the file (publish before ${out.record.dates.startIso}): ${sha256(out.text)}`);
}

export function main(argv: string[]): void {
  try {
    record(argv);
  } catch (e) {
    console.error(`refused: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

// Import-safe: runs only inside the bundle that run.mjs builds for this command.
if (typeof __HOLDOUT_COMMAND__ !== 'undefined' && __HOLDOUT_COMMAND__ === 'record') main(process.argv.slice(2));

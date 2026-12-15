/**
 * The test command (a leaf: nothing imports this file). Start it only through the launcher:
 *   node scripts/holdout/run.mjs test <register folder> <round> <published SHA-256 of ronde-N.json> <test prices.json>
 */
import { readFileSync } from 'node:fs';
import { builtGit } from './git';
import { runTest } from './test';

declare const __HOLDOUT_COMMAND__: string | undefined;

function test(argv: string[]): void {
  const [registerDir, round, anchor, prices] = argv;
  if (argv.length !== 4 || !registerDir || !/^[1-4]$/.test(round ?? '') || !/^[0-9a-f]{64}$/.test(anchor ?? '') || !prices) throw new Error('usage: test <register folder> <round> <published SHA-256> <test prices.json>');
  const res = runTest({ now: () => Date.now(), git: builtGit, registerDir, mode: 'echt', round: Number(round), anchor, testData: () => readFileSync(prices, 'utf8') });
  console.log(`round ${res.round}: ${res.outcome}${res.problems.length ? `\n${res.problems.join('\n')}` : ''}`);
}

export function main(argv: string[]): void {
  try {
    test(argv);
  } catch (e) {
    console.error(`refused: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

// Import-safe: runs only inside the bundle that run.mjs builds for this command.
if (typeof __HOLDOUT_COMMAND__ !== 'undefined' && __HOLDOUT_COMMAND__ === 'test') main(process.argv.slice(2));

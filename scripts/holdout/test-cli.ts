/**
 * The test command (a leaf: nothing imports this file). Start it only through the launcher:
 *   node scripts/holdout/run.mjs test <register folder> <round> <published SHA-256 of ronde-N.json> <test prices.json>
 */
import { builtGit, type GitState } from './git';
import { MAX_PRICE_FILE_BYTES, Refusal } from './protocol';
import { cliMessage, readInput } from './registry';
import { runTest } from './test';

declare const __HOLDOUT_COMMAND__: string | undefined;

/** The command itself, with the clock and Git passed in: returns what it prints, throws on refusal. */
export function testCommand(argv: string[], env: { now(): number; git(): GitState; maxPriceBytes?: number }): string {
  const [registerDir, round, anchor, prices] = argv;
  if (argv.length !== 4 || !registerDir || !/^[1-4]$/.test(round ?? '') || !/^[0-9a-f]{64}$/.test(anchor ?? '') || !prices) throw new Refusal('usage: test <register folder> <round> <published SHA-256> <test prices.json>');
  const res = runTest({ now: env.now, git: env.git, registerDir, mode: 'echt', round: Number(round), anchor, testData: () => readInput(prices, 'test prices', env.maxPriceBytes ?? MAX_PRICE_FILE_BYTES) });
  return `round ${res.round}: ${res.outcome}${res.problems.length ? `\n${res.problems.join('\n')}` : ''}`;
}

export function main(argv: string[]): void {
  try {
    console.log(testCommand(argv, { now: () => Date.now(), git: builtGit }));
  } catch (e) {
    console.error(cliMessage(e, 'test'));
    process.exitCode = 1;
  }
}

// Import-safe: runs only inside the bundle that run.mjs builds for this command.
if (typeof __HOLDOUT_COMMAND__ !== 'undefined' && __HOLDOUT_COMMAND__ === 'test') main(process.argv.slice(2));

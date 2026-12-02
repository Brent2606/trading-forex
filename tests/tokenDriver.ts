/**
 * A stand-in for a bot that starts, in the test of two bots that make the terminal token at the
 * same moment (tokenProcesses.test.ts): the real loadOrCreateToken, in a process of its own. It is
 * built before that test and is not part of the bot.
 *
 *   node token-driver.mjs <data folder> <start at, ms since 1970>
 */
import { loadOrCreateToken } from '../bot/api';

const [dir, at] = process.argv.slice(2);
// All of them start at the same moment.
while (Date.now() < Number(at)) {
  /* wait */
}
process.stdout.write(`${JSON.stringify(loadOrCreateToken(dir, undefined, () => 'yes'))}\n`);

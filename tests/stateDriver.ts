/**
 * A stand-in for the bot in the tests of who owns the data folder (ownership.test.ts): the real
 * StateFile, with the checks of the bot, in a process of its own. It is built before those tests
 * and is not part of the bot.
 *
 *   node state-driver.mjs <state file> <wait ms> <beat ms>
 *
 * It says what it loaded, then saves as fast as it can, each time after one more closed trade
 * of 1.00, as a paper account does, and says each save that went through with its balance. A
 * run that may not use the files keeps trying to save as well: it must not write anything.
 * SIGTERM gives the files back, as the bot does when it stops.
 */
import { stateProblem, stateSummary, type Saved } from '../bot/savedState';
import { StateFile } from '../bot/stateFile';
import { freshAutopilotState } from '../src/core/autopilot';
import { freshState, HISTORY_CAP, parseState, type AccountState } from '../src/core/account';

const [file, wait, beat] = process.argv.slice(2);
const say = (what: string, data: unknown) => process.stdout.write(`${what} ${JSON.stringify(data)}\n`);

const s = new StateFile<Saved>(file, stateProblem, 3_600_000, Date.now, stateSummary, { wait: Number(wait), beat: Number(beat) });
const loaded = s.load();
let account = parseState(loaded.data.account) ?? freshState();
say('LOADED', { from: loaded.from, problem: loaded.problem, balance: account.balance, held: s.held });
let told = false;

/** The same account after one more trade, as the engine keeps it. */
function traded(a: AccountState): AccountState {
  const t = { id: a.nextId + 1, positionId: a.nextId, symbol: 'EURUSD', side: 'buy' as const, units: 1000, entry: 1.1, exit: 1.101, openTime: 1, closeTime: 2, pips: 10, gross: 1, commission: 0, net: 1, reason: 'tp' as const, r: 1, mfe: 1, mae: 0 };
  return { ...a, balance: a.balance + 1, nextId: a.nextId + 2, history: [...a.history, t].slice(-HISTORY_CAP) };
}
const state = (a: AccountState): Saved => ({ version: 1, account: a, autopilot: freshAutopilotState(), market: { t: 0, rates: null }, lab: { hof: [], stats: {} } });

function round(): void {
  const next = traded(account);
  if (!s.held && s.changed()) s.save(state(next)); // as the bot does: a change goes to hold through a save
  if (s.held) {
    s.save(state(next)); // must write nothing over anything
    if (!told) say('HELD', s.error);
    told = true;
    setTimeout(round, 5);
    return;
  }
  if (s.save(state(next))) {
    account = next;
    say('SAVED', account.balance);
  }
  setTimeout(round, 0);
}

process.on('SIGTERM', () => {
  s.release();
  process.stdout.write(`GIVEN ${account.balance}\n`, () => process.exit(0));
});
setTimeout(round, 0);

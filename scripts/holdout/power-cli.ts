/**
 * The measurement command (a leaf: nothing imports this file). Import-safe: it runs only inside the
 * bundle that run.mjs builds for this command:
 *   node scripts/holdout/run.mjs power [seed] [null periods] [periods per edge]
 */
import { measure } from './power';
import { Refusal } from './protocol';
import { safeCode } from './registry';

declare const __HOLDOUT_COMMAND__: string | undefined;

/** At most a Node error code such as ENOENT, never the error's own message. */
const nodeCode = (e: unknown): string => {
  const code = safeCode(e);
  return code ? ` (${code})` : '';
};

export function main(argv: string[]): void {
  const [seed = '20270115', n = '10000', e = '2000'] = argv;
  if (![seed, n, e].every((x) => /^\d{1,9}$/.test(x))) {
    console.error('usage: power [seed] [null periods] [periods per edge]');
    process.exitCode = 1;
  } else {
    let out: string;
    try {
      const t0 = Date.now();
      const m = measure(Number(seed), Number(n), Number(e));
      out = JSON.stringify({ ...m, seconds: (Date.now() - t0) / 1000 }, null, 2);
    } catch (err) {
      console.error(err instanceof Refusal ? `refused: ${err.message}` : `refused: the measurement could not be run${nodeCode(err)}`);
      process.exitCode = 1;
      return;
    }
    console.log(out);
  }
}

if (typeof __HOLDOUT_COMMAND__ !== 'undefined' && __HOLDOUT_COMMAND__ === 'power') main(process.argv.slice(2));

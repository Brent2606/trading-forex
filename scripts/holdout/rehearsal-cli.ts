/**
 * The rehearsal command (a leaf: nothing imports this file). It never reaches the record or test
 * commands' argument handling. Import-safe: it runs only inside the bundle that run.mjs builds for
 * this command:
 *   node scripts/holdout/run.mjs rehearsal [seed]
 */
import { canonical, Refusal } from './protocol';
import { safeCode } from './registry';
import { rehearse } from './rehearsal';

declare const __HOLDOUT_COMMAND__: string | undefined;

/** At most a Node error code such as ENOENT, never the error's own message. */
const nodeCode = (e: unknown): string => {
  const code = safeCode(e);
  return code ? ` (${code})` : '';
};

export function main(argv: string[]): void {
  const arg = argv[0];
  if (argv.length > 1 || (arg !== undefined && !/^\d{1,9}$/.test(arg))) {
    console.error('usage: rehearsal [seed]');
    process.exitCode = 1;
    return;
  }
  let out: string;
  try {
    const r = rehearse({ seed: arg === undefined ? undefined : Number(arg) });
    const t = r.result.tables;
    out = canonical({
      mode: r.result.mode,
      outcome: r.result.outcome,
      problems: r.result.problems,
      anchor: r.anchor,
      eight: r.record.eight.map((e) => e.id),
      draws: r.record.controls.draws,
      refusals: r.refusals,
      eightPooled: t ? { vast: t.eight.vast, variabel: t.eight.variabel } : null,
      financing: t ? t.financing : null,
      decision: t?.decision ? JSON.parse(JSON.stringify(t.decision, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))) : null,
    });
  } catch (e) {
    // Never the temporary folder, a path or the raw exception.
    console.error(e instanceof Refusal ? `refused: ${e.message}` : `refused: the rehearsal could not be run${nodeCode(e)}`);
    process.exitCode = 1;
    return;
  }
  console.log(out);
}

if (typeof __HOLDOUT_COMMAND__ !== 'undefined' && __HOLDOUT_COMMAND__ === 'rehearsal') main(process.argv.slice(2));

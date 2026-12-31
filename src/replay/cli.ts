import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSystemErrorMap } from 'node:util';
import type { Candle } from '../core/candles';
import { parseCsv, symbolFromFilename, type WrittenRange } from '../core/csv';
import { findInstrument } from '../core/instruments';
import { sha256Hex } from '../core/sha256';
import { checkCrossRates, mayDiffer, type WrittenPrices } from './crossRates';
import { resolveSettings, type ReplayLabSettings, type ReplayOverrides } from './protocol';
import { replaySeriesProblem, runReplay, type PriceSeries, type ReplayResult } from './replay';
import { buildPayload, fileRef, NO_HASH, renderReport, type FileRef, type InputFile, type ReplayPayload, type SkippedFile } from './report';

/**
 * PAPER research command line. Every message is written here or in the replay from fixed text, numbers and pair names:
 * no given value, path, file name or raw system message is ever shown or saved.
 */

const HOUR = 3_600_000;
const USAGE = 'Usage: <price folder> <output folder> [--settings file.json] [--seed n] [--lab-bars n] [--refresh-bars n] [--steps-per-bar n] [--warmup-steps n] [--from yyyy-mm-dd] [--to yyyy-mm-dd]';
const OUTPUT_USED = 'The output folder must be new or an empty folder that is not a link; existing files are never overwritten';
const NOT_CSV = 'not a regular .csv file';
const NO_BARS = 'no OHLC price bars could be read from the file';
const NO_PAIR = 'no known pair in the file name';
const EMPTY = 'The file is empty';
const UNEXPECTED = 'an unexpected problem stopped the replay';

export interface CliIo {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  replay?: (series: PriceSeries, o: ReplayOverrides, hooks: { progress?(done: number, total: number): void }) => Promise<ReplayResult>;
}

/** A message written in this file. */
class Diagnostic extends Error {}

const NUMERIC: Record<string, keyof ReplayLabSettings> = { '--seed': 'seed', '--lab-bars': 'labBars', '--refresh-bars': 'refreshBars', '--steps-per-bar': 'stepsPerBar', '--warmup-steps': 'warmupSteps' };
const OPTIONS = new Set([...Object.keys(NUMERIC), '--from', '--to', '--settings']);

/** The system error names Node knows on this host, such as ENOENT, ENOSPC or ENOTSUP. */
const CODES = new Set([...getSystemErrorMap().values()].map(([name]) => name));

/** A known system error code, a fixed text for another code, or null when the error has no code. */
function systemCode(e: unknown): string | null {
  const code: unknown = e && typeof e === 'object' && 'code' in e ? e.code : undefined;
  if (code === undefined) return null;
  return typeof code === 'string' && CODES.has(code) ? code : 'unrecognized system error';
}

const fileProblem = (code: string) => `a file could not be read or written (${code})`;

const NO_PERIOD = 'No usable period: every pair needs its lab warm-up of closed hourly bars before the first clock time, within the bounds';
const PARTS = ['account', 'guard', 'autopilot'] as const;
/** The default settings: their names are the only setting names a settings message may repeat. */
const KNOWN = resolveSettings([]);
const KIND_TEXTS = ['a number above 0', 'a number of at least 0', 'a whole number of at least 1', 'true or false', "'strict' or 'explore'"];
const messageOf = (e: unknown) => (e instanceof Error && typeof e.message === 'string' ? e.message : '');

/** The names of `list` (comma separated) as this file holds them, or null when one is not a key of `x`. */
function knownNames(x: object, list: string): string | null {
  const names = list.split(', ').map((n) => Object.keys(x).find((k) => k === n));
  return names.every((n) => n !== undefined) ? names.join(', ') : null;
}

/** A settings check message rebuilt from known parts, setting names and texts; a fixed text for anything else. */
function settingsText(e: unknown): string {
  const msg = messageOf(e);
  const part = (p: string) => PARTS.find((x) => x === p);
  let m: RegExpExecArray | null;
  if ((m = /^Replay settings: (\w+) must be an object$/.exec(msg))) {
    const p = part(m[1]);
    if (p) return `Replay settings: ${p} must be an object`;
  }
  if ((m = /^Replay settings: (\w+) holds a setting the replay does not accept \(allowed: ([\w, ]+)\)$/.exec(msg))) {
    const p = part(m[1]);
    const allowed = p && knownNames(KNOWN[p], m[2]);
    if (p && allowed) return `Replay settings: ${p} holds a setting the replay does not accept (allowed: ${allowed})`;
  }
  if ((m = /^Replay settings: (\w+)\.(\w+) must be (.+)$/.exec(msg))) {
    const p = part(m[1]);
    const name = p && knownNames(KNOWN[p], m[2]);
    const text = KIND_TEXTS.find((t) => t === m![3]);
    if (p && name && text) return `Replay settings: ${p}.${name} must be ${text}`;
  }
  if ((m = /^Replay lab settings: only ([\w, ]+) are accepted$/.exec(msg))) {
    const names = knownNames(KNOWN.lab, m[1]);
    if (names) return `Replay lab settings: only ${names} are accepted`;
  }
  if ((m = /^Replay setting (\w+) must be a whole number of at least (0|1|300)$/.exec(msg))) {
    const name = knownNames(KNOWN.lab, m[1]);
    if (name) return `Replay setting ${name} must be a whole number of at least ${Number(m[2])}`;
  }
  if (msg === 'Replay bound from lies after to') return 'Replay bound from lies after to';
  return 'The settings are not valid';
}

/** The replay's own period and conversion messages, rebuilt from a known pair and its base currency; null for anything else. */
function replayText(e: unknown): string | null {
  const msg = messageOf(e);
  if (msg === NO_PERIOD) return NO_PERIOD;
  const m = /^([A-Z]{6}) cannot convert (?:its result to USD|([A-Z]{3}) to USD for its margin) from the available closed history$/.exec(msg);
  const inst = m ? findInstrument(m[1]) : undefined;
  if (!m || !inst) return null;
  if (m[2] === undefined) return `${inst.symbol} cannot convert its result to USD from the available closed history`;
  return m[2] === inst.base ? `${inst.symbol} cannot convert ${inst.base} to USD for its margin from the available closed history` : null;
}

/** Only messages written in this file or rebuilt above; a system error by its known code; a fixed text otherwise. */
function errorText(e: unknown): string {
  if (e instanceof Diagnostic) return e.message;
  const code = systemCode(e);
  if (code !== null) return fileProblem(code);
  return replayText(e) ?? UNEXPECTED;
}

export function parseDay(s: string, option = 'The date'): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const t = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
  if (!m || new Date(t).toISOString().slice(0, 10) !== s) throw new Diagnostic(`${OPTIONS.has(option) ? option : 'The date'} must be a date as yyyy-mm-dd`);
  return t;
}

export function parseArgs(argv: readonly string[]): { prices: string; out: string; overrides: ReplayOverrides } {
  const pos: string[] = [];
  const lab: Partial<ReplayLabSettings> = {};
  const o: ReplayOverrides = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      pos.push(a);
      continue;
    }
    if (!OPTIONS.has(a)) throw new Diagnostic(`Unknown option. ${USAGE}`);
    const v = argv[++i];
    if (v === undefined) throw new Diagnostic(`${a} needs a value`);
    if (a in NUMERIC) {
      if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))) throw new Diagnostic(`${a} must be a whole number`);
      lab[NUMERIC[a]] = Number(v);
    } else if (a === '--from') o.from = parseDay(v, a);
    else if (a === '--to') o.to = parseDay(v, a);
    else {
      let text: string;
      try {
        text = readFileSync(v, 'utf8');
      } catch (e) {
        throw new Diagnostic(`The settings file: ${fileProblem(systemCode(e) ?? 'no system code')}`);
      }
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new Diagnostic('The settings file is not valid JSON');
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Diagnostic('The settings file must hold a JSON object');
      for (const [k, x] of Object.entries(raw)) {
        if (k !== 'account' && k !== 'guard' && k !== 'autopilot') throw new Diagnostic('The settings file may only hold account, guard and autopilot');
        (o as Record<string, unknown>)[k] = x;
      }
    }
  }
  if (pos.length !== 2 || pos.some((p) => p === '')) throw new Diagnostic(USAGE);
  const overrides = { ...o, lab };
  try {
    resolveSettings([], overrides);
  } catch (e) {
    throw new Diagnostic(settingsText(e));
  }
  return { prices: pos[0], out: pos[1], overrides };
}

/**
 * The whole folder in name order, each entry numbered from 1. Every readable regular file is hashed before it is parsed
 * or refused; what is not a usable hourly pair file is skipped with a fixed reason or the replay's own.
 */
export function readPrices(dir: string): {
  series: Record<string, Candle[]>;
  written: WrittenPrices;
  data: { files: InputFile[]; skipped: SkippedFile[] };
  problems: string[];
} {
  const series: Record<string, Candle[]> = {};
  // Per pair, the high and low texts that a number may not hold exactly, for the cross-rate check only.
  const written: Record<string, Map<number, WrittenRange>> = {};
  const files: InputFile[] = [];
  const skipped: SkippedFile[] = [];
  const byPair = new Map<string, FileRef[]>();
  let entries: { name: string; raw: Buffer }[];
  try {
    // The original name bytes reach the file; names that decode alike keep the decoded order, then byte order.
    entries = readdirSync(dir, { encoding: 'buffer' })
      .map((raw) => ({ name: raw.toString('utf8'), raw }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : Buffer.compare(a.raw, b.raw)));
  } catch (e) {
    throw new Diagnostic(`The price folder: ${fileProblem(systemCode(e) ?? 'no system code')}`);
  }
  entries.forEach(({ name, raw }, i) => {
    // Not join(): a '..' after a link is left to the filesystem, as for the listing.
    const path = Buffer.concat([Buffer.from(`${dir}/`), raw]);
    const isCsv = name.toLowerCase().endsWith('.csv');
    const symbol = isCsv ? symbolFromFilename(name) : null;
    const pair = (symbol && findInstrument(symbol)?.symbol) || null;
    const ref: FileRef = { file: i + 1, pair, sha256Prefix: NO_HASH };
    const skip = (reason: string) => void skipped.push({ ...ref, reason });
    let bytes: Buffer;
    try {
      if (!statSync(path).isFile()) return skip(NOT_CSV);
      bytes = readFileSync(path);
    } catch (e) {
      return skip(fileProblem(systemCode(e) ?? 'no system code'));
    }
    const sha256 = sha256Hex(new Uint8Array(bytes));
    ref.sha256Prefix = sha256.slice(0, 12);
    if (!isCsv) return skip(NOT_CSV);
    let csv: ReturnType<typeof parseCsv>;
    const texts = new Map<number, WrittenRange>();
    try {
      csv = parseCsv(new TextDecoder().decode(bytes), '', texts);
    } catch (e) {
      return skip(e instanceof Error && e.message === EMPTY ? EMPTY : NO_BARS);
    }
    if (!pair) return skip(NO_PAIR);
    // Median bar duration over the whole file (parseCsv's barMs looks at 500 bars only).
    const gaps = csv.candles.slice(1).map((c, k) => c.t - csv.candles[k].t).sort((a, b) => a - b);
    const barMs = gaps[Math.floor(gaps.length / 2)] ?? 0;
    if (barMs !== HOUR) return skip(`bars are not hourly (median ${barMs / 60_000} minutes)`);
    const problem = replaySeriesProblem(pair, csv.candles);
    if (problem !== undefined) return skip(problem);
    byPair.set(pair, [...(byPair.get(pair) ?? []), { ...ref }]);
    if (series[pair]) return;
    const c = (series[pair] = csv.candles);
    written[pair] = new Map([...texts].filter(([, r]) => mayDiffer(r.h) || mayDiffer(r.l)));
    files.push({ ...ref, pair, bars: c.length, first: new Date(c[0].t).toISOString(), last: new Date(c[c.length - 1].t).toISOString(), sha256 });
  });
  const problems = [...byPair].filter(([, f]) => f.length > 1).map(([pair, f]) => `Two usable files for ${pair}: ${f.map(fileRef).join(' and ')}`);
  if (!files.length) problems.push('No usable hourly price files in the price folder');
  return { series, written, data: { files, skipped }, problems };
}

/** True when the output folder exists (and is a real, empty folder); throws when it cannot be used. */
function outputReady(dir: string): boolean {
  const found = lstatSync(dir, { throwIfNoEntry: false });
  if (!found) return false;
  if (!found.isDirectory() || readdirSync(dir).length > 0) throw new Diagnostic(OUTPUT_USED);
  return true;
}

/** Each file created new, in order; a failure stops at once and leaves what was written. */
function publish(dir: string, outputs: readonly (readonly [string, string])[]): void {
  const done: string[] = [];
  for (const [name, text] of outputs) {
    try {
      writeFileSync(`${dir}/${name}`, text, { flag: 'wx' });
    } catch (e) {
      const kept = done.length ? `; ${done.join(' and ')} was written and stays` : '';
      throw new Diagnostic(`${name} is missing from this run: it could not be created as a new file (${systemCode(e) ?? 'no system code'})${kept}`);
    }
    done.push(name);
  }
}

const SWAP_WEEK_LIMIT = '\n- Weeks are assigned by swap date (Monday 00:00 UTC), not by trade dates.\n';
const CLOSE_WEEK_LIMIT = '\n- Weeks are assigned by trade close: each trade counts in the calendar week in which it closed (weeks start Monday 00:00 UTC).\n';

/** The report with protocol version 2's week rule, overlap and dropouts by cause, and the series length on the verdict line. */
function reportText(payload: ReplayPayload): string {
  const base = renderReport(payload);
  const s = payload.summary;
  const c = s.counts;
  const need = payload.protocol.minCaseTrades;
  const limit = base.indexOf(SWAP_WEEK_LIMIT);
  const summary = base.lastIndexOf('\n## Summary\n');
  const verdict = base.lastIndexOf('\nVerdict: ');
  const verdictEnd = verdict < 0 ? -1 : base.indexOf('\n', verdict + 1);
  if (limit < 0 || summary < limit || verdict < summary || verdictEnd < 0) throw new Error('The report does not have its expected sections');
  const added = [
    'Results are counted in the calendar week in which each trade closed, so overlapping follow-up windows do not count twice.',
    '',
    `Overlap: ${s.overlap.overlapping} of ${c.ok} comparable swap moments overlap another one; at most ${s.overlap.maxActive} are active in one week.`,
    '',
    'Dropped for too little evidence:',
    '',
    `- the current variant has fewer than ${need} trades: ${c.thinCurrent}`,
    `- the shadow variant has fewer than ${need} trades: ${c.thinShadow}`,
    `- both variants have fewer than ${need} trades: ${c.thinBoth}`,
    `- the prices end before the window does: ${c.incomplete}`,
    '',
    `comparable: ${c.ok} of ${c.all} swap moments`,
    '',
    '',
  ].join('\n');
  return (
    base.slice(0, limit) +
    CLOSE_WEEK_LIMIT +
    base.slice(limit + SWAP_WEEK_LIMIT.length, summary + 1) +
    added +
    base.slice(summary + 1, verdictEnd) +
    ` Weeks in the series: ${s.weekly.weeks}.` +
    base.slice(verdictEnd)
  );
}

export async function main(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => void process.stdout.write(s));
  const stderr = io.stderr ?? ((s: string) => void process.stderr.write(s));
  try {
    const args = parseArgs(argv);
    // Only final slashes and '.' steps are dropped, so a link there is looked at itself; every other step
    // (a link followed by '..', say) is left to the filesystem.
    // One backward scan, linear in the length: drop a final '/' or a final '/.' until neither is left.
    let end = args.out.length;
    while (end > 0 && (args.out[end - 1] === '/' || (end > 1 && args.out[end - 2] === '/' && args.out[end - 1] === '.'))) {
      end -= args.out[end - 1] === '/' ? 1 : 2;
    }
    const out = args.out.slice(0, end) || (args.out.startsWith('/') ? '/' : '.');
    outputReady(out);
    const { series, written, data, problems } = readPrices(args.prices);
    for (const s of data.skipped) stderr(`Skipped ${fileRef(s)}: ${s.reason}\n`);
    if (problems.length) throw new Diagnostic(problems.join('; '));
    // Before anything is run or created: a pair that contradicts its two dollar pairs stops the command.
    const cross = checkCrossRates(series, written);
    for (const w of cross.notCompared) stderr(`${w}\n`);
    if (cross.problems.length) throw new Diagnostic(`The price files contradict each other, so nothing was run: ${cross.problems.join('; ')}`);
    stdout(`PAPER replay of strategy swaps: ${data.files.map((f) => `${f.pair} (${f.bars} bars)`).join(', ')}\n`);
    let shown = -1;
    const result = await (io.replay ?? runReplay)(series, args.overrides, {
      progress: (done, total) => {
        const pct = Math.floor((done / total) * 10);
        if (pct !== shown) stderr(`progress ${(shown = pct) * 10}% (${done}/${total} hours)\n`);
      },
    });
    const payload = buildPayload(result, data);
    const outputs = [
      ['result.json', JSON.stringify(payload, null, 2) + '\n'],
      ['report.md', reportText(payload)],
    ] as const;
    const notCreated = (e: unknown) => new Diagnostic(`The output folder could not be created (${systemCode(e) ?? 'no system code'}); result.json and report.md are missing from this run`);
    if (!outputReady(out)) {
      try {
        mkdirSync(dirname(out), { recursive: true });
      } catch (e) {
        throw notCreated(e);
      }
      try {
        mkdirSync(out);
      } catch (e) {
        // Something appeared at the output path after the check: the same rule applies to it.
        if (systemCode(e) !== 'EEXIST' || !outputReady(out)) throw notCreated(e);
      }
    }
    publish(out, outputs);
    stdout(`${payload.swaps} swaps, verdict ${payload.summary.verdict}. Wrote result.json and report.md to the output folder\n`);
    return 0;
  } catch (e) {
    stderr(`Error: ${errorText(e)}\n`);
    return 1;
  }
}

/**
 * Whether the module at `url` is the program Node started. A boolean `main` (import.meta.main, Node 22.18+) is the
 * answer by itself; otherwise the real path of the file `argv1` names (as given, or with `.js` when that does not
 * exist) must equal the real path of the module file, every link resolved. Never throws; any failure means no.
 */
export function isEntryPoint(main: unknown, url: string, argv1: unknown): boolean {
  if (typeof main === 'boolean') return main;
  if (typeof argv1 !== 'string' || argv1 === '') return false;
  try {
    const started = existsSync(argv1) ? argv1 : `${argv1}.js`;
    return realpathSync(started) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

if (isEntryPoint((import.meta as { main?: unknown }).main, import.meta.url, process.argv[1])) {
  void main(process.argv.slice(2)).then((code) => (process.exitCode = code));
}

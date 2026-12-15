/**
 * The register of rounds: ronde-N.json (sealed record), ronde-N.verbruikt (the one look, created
 * exclusively and durably before anything is computed) and ronde-N.uitslag.json (the result). Both
 * of the latter are sealed and name their round, mode and the exact SHA-256 of the record file.
 * The real register lives outside the code checkout (see docs/holdout-fase1.md); nothing here
 * creates one.
 */
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, statSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { MIN_TESTED_BEFORE_DEPLOY } from '../../src/core/autopilot';
import { genomeId, normalize, type Genome } from '../../src/core/genome';
import type { ScoreSettings } from '../../src/core/scoreSettings';
import type { Costs, PairMeta } from './backtest';
import type { FinancingTable, PairHours, SourceKind } from './protocol';
import { calendar, canonical, CONTROLS, exactKeys, isPlain, MAX_DRAWS, MAX_ROUNDS, pairMeta, parseFinancing, PLACES, Refusal, ROUND_BUDGET_BP, sha256, SOURCE_KINDS, TOTAL_BUDGET_BP, unseal, ZERO_LINK } from './protocol';

export const FORMAT = 'neonfx-holdout-1';
export type Mode = 'echt' | 'repetitie';

export interface RoundRecord {
  format: typeof FORMAT;
  mode: Mode;
  round: number;
  selection: 'selectie-1';
  explore: true;
  previousSha256: string;
  gitCommit: string;
  scoreRules: string;
  settingsId: string;
  settings: ScoreSettings;
  /** Only the kind of source: the bot's labels can hold an account number. */
  sourceKind: SourceKind;
  /**
   * The lab's score identity without its source text: checked privately against the full one, which
   * is bound only through `commitment` (protocol.ts dataCommitment).
   */
  data: { pairs: number; bars: number; lastBar: number; hash: string; commitment: string };
  tested: number;
  timeframe: 'H1';
  pairs: PairMeta[];
  /** Per pair, in the order of pairs: the expected market hours of choice A. */
  marketHours: PairHours[];
  costs: Costs;
  financing: FinancingTable;
  decision: {
    requirements: string[];
    weeks: number;
    alpha: string;
    microPerR: number;
    minTrades: number;
    neweyWestLag: number;
    baseGroupT: string;
    groupT: string;
    holmT: string[];
  };
  dates: { weekShift: number; T: number; start: number; end: number; TIso: string; startIso: string; endIso: string; weeks: number[] };
  budget: { roundBp: number; totalBp: number; usedBeforeBp: number };
  eight: { id: string; genome: Genome }[];
  controls: { seed: number; draws: number; rules: { id: string; genome: Genome }[] };
  /** Number of rules of unknown strategies set aside (never their ids). */
  excluded: number;
  sha256: string;
}

export const recordFile = (n: number) => `ronde-${n}.json`;
export const markerFile = (n: number) => `ronde-${n}.verbruikt`;
export const resultFile = (n: number) => `ronde-${n}.uitslag.json`;
const NAME = /^ronde-([1-9]\d*)\.(json|verbruikt|uitslag\.json)$/;

export interface ChainEntry {
  record: RoundRecord;
  /** SHA-256 of the exact file bytes (the link the next record carries). */
  fileSha256: string;
  consumed: boolean;
  result: boolean;
}

/** The published state of the register a new round extends: none yet, or round N with its file SHA-256. */
export type Head = { round: 0 } | { round: number; sha256: string };

/** A Node error code such as ENOENT, or undefined: never the error's message. */
export function safeCode(e: unknown): string | undefined {
  const code = typeof e === 'object' && e !== null ? (e as NodeJS.ErrnoException).code : undefined;
  return typeof code === 'string' && /^E[A-Z0-9_]+$/.test(code) ? code : undefined;
}
const withCode = (e: unknown): string => {
  const code = safeCode(e);
  return code ? ` (${code})` : '';
};

/** Exact bytes of a register file: strict UTF-8 (no BOM, nothing invalid) and their SHA-256. */
export function readExact(path: string): { text: string; sha: string } {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (e) {
    // Only the controlled ronde-N name, never the folder.
    throw new Refusal(`cannot read ${basename(path)}${withCode(e)}`);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Refusal('not valid UTF-8');
  }
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Refusal('not in canonical UTF-8');
  return { text, sha: sha256(bytes) };
}

/**
 * An input file of a command, read with a size limit checked on the file and again on the bytes
 * read. The message names only the role, never the path.
 */
export function readInput(path: string, role: string, maxBytes: number): string {
  let bytes: Buffer;
  try {
    const st = statSync(path);
    if (!st.isFile()) throw new Refusal(`cannot read the ${role} (not a regular file)`);
    if (st.size > maxBytes) throw new Refusal(`cannot read the ${role} (larger than the limit)`);
    bytes = readFileSync(path);
  } catch (e) {
    if (e instanceof Refusal) throw e;
    throw new Refusal(`cannot read the ${role}${withCode(e)}`);
  }
  if (bytes.length > maxBytes) throw new Refusal(`cannot read the ${role} (larger than the limit)`);
  return bytes.toString('utf8');
}

/** The one line a command prints when it refuses: a Refusal's text, otherwise a fixed text with at most a Node code. */
export function cliMessage(e: unknown, command: 'record' | 'test'): string {
  return e instanceof Refusal ? `refused: ${e.message}` : `refused: the ${command} command stopped${withCode(e)}`;
}

const need = (ok: boolean, why: string) => {
  if (!ok) throw new Refusal(why);
};
const hex = (v: unknown, n: number) => typeof v === 'string' && v.length === n && /^[0-9a-f]+$/.test(v);
const whole = (v: unknown, min = 0) => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const RECORD_KEYS = ['format', 'mode', 'round', 'selection', 'explore', 'previousSha256', 'gitCommit', 'scoreRules', 'settingsId', 'settings', 'sourceKind', 'data', 'tested', 'timeframe', 'pairs', 'marketHours', 'costs', 'financing', 'decision', 'dates', 'budget', 'eight', 'controls', 'excluded', 'sha256'];
const COST_KEYS = ['startBalance', 'riskPct', 'leverage', 'fixedLots', 'allowLong', 'allowShort', 'commissionPerLot', 'stopSlipAtr'];
const DECISION_KEYS = ['requirements', 'weeks', 'alpha', 'microPerR', 'minTrades', 'neweyWestLag', 'baseGroupT', 'groupT', 'holmT'];

function rules(v: unknown, n: number, what: string): void {
  need(Array.isArray(v) && v.length === n, `${what}: not ${n} rules`);
  (v as unknown[]).forEach((x, i) => {
    const o = exactKeys(x, ['id', 'genome'], what);
    need(isPlain(o.genome) && typeof o.id === 'string', `${what}: a rule without id or genome`);
    const g = o.genome as unknown as Genome;
    let same = false;
    try {
      same = genomeId(g) === o.id && canonical(normalize(g)) === canonical(g);
    } catch {
      same = false;
    }
    // The place, not the id: an id that does not match its genome is not verified and is not repeated.
    need(same, `${what}: rule ${i} no longer means the same (does not match its genome)`);
  });
}

/** Checks the complete schema of a record of round k (protocol only; code equality is checked before a test). */
export function checkRecord(v: Record<string, unknown>, k: number, mode: Mode): RoundRecord {
  exactKeys(v, RECORD_KEYS, `round ${k}`);
  need(v.format === FORMAT, `round ${k} has another format`);
  need(v.round === k, `file of round ${k} holds another round number`);
  need(v.mode === 'echt' || v.mode === 'repetitie', `round ${k} has no mode`);
  need(v.mode === mode, mode === 'echt' ? `round ${k} is a rehearsal (repetitie) record` : `round ${k} is not a rehearsal record`);
  need(v.selection === 'selectie-1' && v.explore === true && v.timeframe === 'H1', `round ${k} is not selectie-1 on H1 in explore mode`);
  need(hex(v.previousSha256, 64) && hex(v.gitCommit, 40), `round ${k} has no valid link or commit`);
  need(typeof v.scoreRules === 'string' && typeof v.settingsId === 'string' && isPlain(v.settings), `round ${k} has no score settings`);
  need((SOURCE_KINDS as readonly unknown[]).includes(v.sourceKind), `round ${k} has another source kind`);
  const data = exactKeys(v.data, ['pairs', 'bars', 'lastBar', 'hash', 'commitment'], `round ${k} data`);
  need(whole(data.pairs, 1) && whole(data.bars, 1) && whole(data.lastBar, 1) && hex(data.hash, 64) && hex(data.commitment, 64), `round ${k} has no valid data identity`);
  need(whole(v.tested, MIN_TESTED_BEFORE_DEPLOY), `round ${k} has a tested count below the autopilot's minimum`);
  need(Array.isArray(v.pairs) && v.pairs.length === data.pairs, `round ${k} has another number of pairs`);
  const pairs = (v.pairs as unknown[]).map((p) => pairMeta(p, `round ${k} pair`));
  const symbols = pairs.map((p) => p.symbol);
  need(new Set(symbols).size === symbols.length && canonical(pairs) === canonical(v.pairs), `round ${k} has repeated or unusual pairs`);
  // Form only, so a later version can still read this record; equality is checked before a test.
  const hours = `round ${k} has malformed market hours`;
  need(Array.isArray(v.marketHours) && v.marketHours.length === symbols.length, hours);
  (v.marketHours as unknown[]).forEach((x, i) => {
    const o = exactKeys(x, ['symbol', 'rule', 'closures', 'expected'], `round ${k} market hours`);
    const closures = o.closures;
    need(o.symbol === symbols[i] && typeof o.rule === 'string' && whole(o.expected, 1) && Array.isArray(closures), hours);
    need((closures as unknown[]).every((c) => Array.isArray(c) && c.length === 2 && whole(c[0], 1) && whole(c[1], 1) && c[0] < c[1]), hours);
  });
  const costs = exactKeys(v.costs, COST_KEYS, `round ${k} costs`);
  need(COST_KEYS.every((c) => (c.startsWith('allow') ? typeof costs[c] === 'boolean' : typeof costs[c] === 'number' && Number.isFinite(costs[c]))), `round ${k} has malformed costs`);
  const decision = exactKeys(v.decision, DECISION_KEYS, `round ${k} decision`);
  need(Array.isArray(decision.requirements) && Array.isArray(decision.holmT) && decision.holmT.length === PLACES, `round ${k} has a malformed decision`);
  const d = exactKeys(v.dates, ['weekShift', 'T', 'start', 'end', 'TIso', 'startIso', 'endIso', 'weeks'], `round ${k} dates`);
  need(whole(d.weekShift, -5200), `round ${k} has no whole week shift`);
  const cal = calendar(d.weekShift as number);
  const want = { weekShift: cal.weekShift, T: cal.T, start: cal.start, end: cal.end, TIso: new Date(cal.T).toISOString(), startIso: new Date(cal.start).toISOString(), endIso: new Date(cal.end).toISOString(), weeks: cal.weeks };
  need(canonical(d) === canonical(want), `round ${k} has dates other than its week shift gives`);
  need(canonical(parseFinancing(canonical(v.financing), cal.asOf, symbols)) === canonical(v.financing), `round ${k} has another financing table`);
  const b = exactKeys(v.budget, ['roundBp', 'totalBp', 'usedBeforeBp'], `round ${k} budget`);
  const wantB = mode === 'repetitie' ? { roundBp: 0, totalBp: TOTAL_BUDGET_BP, usedBeforeBp: 0 } : { roundBp: ROUND_BUDGET_BP, totalBp: TOTAL_BUDGET_BP, usedBeforeBp: (k - 1) * ROUND_BUDGET_BP };
  need(canonical(b) === canonical(wantB) && (b.usedBeforeBp as number) + (b.roundBp as number) <= TOTAL_BUDGET_BP, `round ${k} has a wrong budget`);
  rules(v.eight, PLACES, `round ${k} eight`);
  need(new Set((v.eight as { id: string }[]).map((e) => e.id)).size === PLACES, `round ${k} has a rule twice among the eight`);
  const c = exactKeys(v.controls, ['seed', 'draws', 'rules'], `round ${k} controls`);
  need(c.seed === cal.seed && whole(c.draws, CONTROLS) && (c.draws as number) <= MAX_DRAWS, `round ${k} has another control seed or draw count`);
  rules(c.rules, CONTROLS, `round ${k} controls`);
  need(whole(v.excluded), `round ${k} has a malformed exclusion count`);
  return v as unknown as RoundRecord;
}

/** Reads a sealed marker or result and checks that it belongs to exactly this record. */
function checkSealed(dir: string, file: string, kind: 'verbruikt' | 'uitslag', k: number, mode: Mode, record: string): void {
  let v: Record<string, unknown>;
  try {
    v = unseal(readExact(join(dir, file)).text);
  } catch (e) {
    const why = e instanceof Refusal ? e.message : (safeCode(e) ?? 'unreadable');
    throw new Refusal(`register: ${file} is damaged (${why}); the round counts as used and needs repair by hand`);
  }
  if (v.kind !== kind || v.format !== FORMAT || v.round !== k || v.mode !== mode || v.record !== record) throw new Refusal(`register: ${file} belongs to another round, mode or record`);
}

/** Validates the whole ordered chain of a register. Throws on anything out of order. */
export function readChain(dir: string, mode: Mode): ChainEntry[] {
  if (!existsSync(dir)) return [];
  const rounds = new Map<number, Set<string>>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    throw new Refusal(`register: cannot read the register folder${withCode(e)}`);
  }
  for (const f of names) {
    const m = NAME.exec(f);
    if (!m) {
      if (f.startsWith('ronde-')) throw new Refusal('register: an unknown ronde-* file');
      continue;
    }
    const n = Number(m[1]);
    if (!rounds.has(n)) rounds.set(n, new Set());
    rounds.get(n)!.add(m[2]);
  }
  const n = rounds.size;
  if (n > MAX_ROUNDS) throw new Refusal(`register: more than ${MAX_ROUNDS} rounds`);
  const chain: ChainEntry[] = [];
  let link = ZERO_LINK;
  let prevEnd = -Infinity;
  for (let k = 1; k <= n; k++) {
    const kinds = rounds.get(k);
    if (!kinds || !kinds.has('json')) throw new Refusal(`register: record of round ${k} is missing`);
    let r: RoundRecord;
    let fileSha: string;
    try {
      const f = readExact(join(dir, recordFile(k)));
      fileSha = f.sha;
      r = checkRecord(unseal(f.text), k, mode);
    } catch (e) {
      if (!(e instanceof Refusal)) throw new Refusal(`register: round ${k} is damaged${withCode(e)}`);
      const msg = e.message;
      throw new Refusal(`register: ${/^(file of )?round /.test(msg) ? msg : `round ${k}: ${msg}`}`);
    }
    if (r.previousSha256 !== link) throw new Refusal(`register: round ${k} does not link to round ${k - 1} (edited, swapped or missing)`);
    if (!(r.dates.start >= prevEnd) || !(r.dates.T >= prevEnd)) throw new Refusal(`register: round ${k} overlaps an earlier window`);
    const consumed = kinds.has('verbruikt');
    const result = kinds.has('uitslag.json');
    if (result && !consumed) throw new Refusal(`register: round ${k} has a result without its consumption marker`);
    if (k < n && !consumed) throw new Refusal(`register: round ${k} was never tested, yet round ${k + 1} exists`);
    link = fileSha;
    prevEnd = r.dates.end;
    chain.push({ record: r, fileSha256: fileSha, consumed, result });
  }
  // Markers and results once the records themselves chain: each must belong to exactly its record.
  for (const e of chain) {
    const k = e.record.round;
    if (e.consumed) checkSealed(dir, markerFile(k), 'verbruikt', k, mode, e.fileSha256);
    if (e.result) checkSealed(dir, resultFile(k), 'uitslag', k, mode, e.fileSha256);
  }
  return chain;
}

/** The register must be exactly the published history: as many rounds, and the newest file's SHA-256. */
export function checkHead(chain: readonly ChainEntry[], head: Head): void {
  if (!whole(head.round) || head.round > MAX_ROUNDS) throw new Refusal('register: the published head must be a round from 0 to 4');
  if (chain.length !== head.round) throw new Refusal(`register: holds ${chain.length} rounds, the published history ${head.round} (missing, truncated or extra rounds)`);
  if (head.round > 0 && chain[head.round - 1].fileSha256 !== (head as { sha256: string }).sha256) throw new Refusal(`register: round ${head.round} differs from the published one`);
}

/**
 * Creates a file that must not exist yet (no overwrite, also under a race), writes every byte,
 * and syncs the file and its folder before returning. A failure leaves at most a partial file,
 * which the register treats as damaged: the round stays used.
 */
export function writeExclusive(path: string, text: string, write: typeof writeSync = writeSync): void {
  const bytes = Buffer.from(text, 'utf8');
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (e) {
    throw new Refusal(`register: cannot create the file${withCode(e)}`);
  }
  try {
    let done = 0;
    while (done < bytes.length) {
      const n = write(fd, bytes, done, bytes.length - done);
      if (!(n > 0)) throw new Refusal('register: could not write the whole file');
      done += n;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  let d: number;
  try {
    d = openSync(dirname(path), 'r');
  } catch (e) {
    throw new Refusal(`register: cannot sync the register folder${withCode(e)}`);
  }
  try {
    fsyncSync(d);
  } finally {
    closeSync(d);
  }
}

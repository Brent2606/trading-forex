/**
 * R-12B: the fixed choices of the independent holdout test (docs/holdout-fase1.md). Calendar,
 * canonical encoding with SHA-256, the strict financing table and the Student-t thresholds.
 * Nothing here reads the clock, the disk or Git: callers pass those in.
 */
import { createHash, createHmac } from 'node:crypto';
import { DEFAULT_LAB, LAB_STOP_SLIP_ATR } from '../../src/core/lab';
import { STANDARD_SCORE } from '../../src/core/scoreSettings';
import { DAY, HOUR, isFxOpen, nyOffsetMs } from '../../src/core/time';

export const WEEK = 7 * DAY;
/** Trading weeks in the window. */
export const WEEKS = 50;
/** Weeks of rest between recording time T and the start of the window. */
export const REST_WEEKS = 2;
export const PLACES = 8;
export const CONTROLS = 200;
export const MAX_DRAWS = 100_000;
export const MIN_TRADES = 500;
export const MAX_ROUNDS = 4;
/** Share of the error budget per round and in total, in hundredths of a percent (exact). */
export const ROUND_BUDGET_BP = 125;
export const TOTAL_BUDGET_BP = 500;
/** One-sided significance per round as a decimal string, = 1.25%. */
export const ALPHA = '0.0125';
export const NW_LAG = 4;
/** Base group threshold before calibration (the exact quantile 2.31238 rounded up). */
export const BASE_GROUP_T = '2.313';
/** Calibration step of the group threshold. */
export const CALIBRATION_STEP = '0.010';
/** The group threshold frozen in every record: fixed by the owner; the measurement in R-12B4 confirms it. */
export const GROUP_T = '2.313';
export const ZERO_LINK = '0'.repeat(64);
export const MICRO_PER_R = 1_000_000;

/** Backtest settings that do not come from the lab's score settings. */
export const TEST_COSTS = Object.freeze({
  startBalance: STANDARD_SCORE.startBalance,
  riskPct: STANDARD_SCORE.riskPct,
  leverage: STANDARD_SCORE.leverage,
  fixedLots: STANDARD_SCORE.fixedLots,
  allowLong: true,
  allowShort: true,
  commissionPerLot: DEFAULT_LAB.commissionPerLot,
  stopSlipAtr: LAB_STOP_SLIP_ATR,
});

/** Every requirement of the decision, in words, frozen in each record. */
export const REQUIREMENTS: readonly string[] = Object.freeze([
  'per variant (vast, variabel): gewone weekelijkse t >= groepsdrempel',
  'per variant: Newey-West t (lag 4) >= groepsdrempel',
  'per variant: totaal van de acht > 0',
  'per variant: totaal van de acht bij dubbele spread > 0',
  'per variant: eerste ceil(W/2) weken > 0 en de rest > 0',
  'per variant: totaal > 0 zonder de grootste trade, zonder het grootste paar en zonder de grootste regel',
  'per variant: gemiddelde per trade van de acht strikt hoger dan van de controles (S8*nC > SC*n8)',
  'minstens 500 getelde trades voor de acht en voor de controles in beide varianten, en volledige koersen; anders niet te beoordelen',
  'Holm over de acht alleen na een geslaagde groep: beide t-toetsen in beide varianten per stap',
]);

/** Every executable decision constant, frozen in each record and compared again before a test. */
export function decisionRules() {
  return {
    requirements: [...REQUIREMENTS],
    weeks: WEEKS,
    alpha: ALPHA,
    microPerR: MICRO_PER_R,
    minTrades: MIN_TRADES,
    neweyWestLag: NW_LAG,
    baseGroupT: BASE_GROUP_T,
    groupT: GROUP_T,
    holmT: holmThresholds(),
  };
}

// ---------------------------------------------------------------- inputs

/**
 * An input that is refused on purpose. Its message holds only fixed words, the input's role, a
 * field name of this code, a counted position, a checked symbol, a count or limit, or the date
 * of T: never a price, a bar time, a source label, an unverified id or a piece of the input.
 */
export class Refusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Refusal';
  }
}

/** Largest copy of the bot's saved state, in UTF-8 bytes (owner decision 2026-12-15). */
export const MAX_LAB_STATUS_BYTES = 67_108_864;
/** Largest file of development or test prices, in UTF-8 bytes. */
export const MAX_PRICE_FILE_BYTES = 268_435_456;
/** Largest financing table, in UTF-8 bytes. */
export const MAX_FINANCING_BYTES = 1_048_576;
/** Most pairs in development data and in the financing table. */
export const MAX_PAIRS = 64;
/** Deepest nesting of arrays and objects: keeps the key scan bounded (real inputs are far shallower). */
export const MAX_JSON_DEPTH = 64;

/**
 * The leaderboard the bot keeps: three times its number of strategies, at least the lab's own
 * size (bot/main.ts), and at most a third of it, at least two, per strategy family (Lab.addToHof).
 */
export function boardLimits(maxDeployments: number): { size: number; perFamily: number } {
  const size = Math.max(DEFAULT_LAB.hofSize, 3 * maxDeployments);
  return { size, perFamily: Math.max(2, Math.ceil(size / 3)) };
}

/**
 * Strict JSON with a fixed message: the parser's own message can quote parts of the file. Refuses
 * a text above `maxBytes` UTF-8 bytes, a key that appears twice in one object (JSON.parse would
 * silently keep the last one, also when one is spelled with escapes) and nesting deeper than
 * MAX_JSON_DEPTH. JSON.parse decodes the values.
 */
export function parseJson(text: string, what: string, maxBytes: number): unknown {
  if (!(Buffer.byteLength(text, 'utf8') <= maxBytes)) throw new Refusal(`${what}: more than ${maxBytes} bytes`);
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new Refusal(`${what}: not valid JSON`);
  }
  scanKeys(text, what);
  return value;
}

/**
 * One pass over text that JSON.parse accepted, with an explicit stack: one set of decoded member
 * names per open object (null for an array). Linear, without recursion.
 */
function scanKeys(text: string, what: string): void {
  const stack: (Set<string> | null)[] = [];
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      // A string token: skip escaped characters, so \" and \\ never end or start one.
      let j = i + 1;
      let escaped = false;
      for (;;) {
        const d = text.charCodeAt(j);
        if (d === 0x5c) {
          escaped = true;
          j += 2;
        } else if (d === 0x22) break;
        else j++;
      }
      const top = stack[stack.length - 1];
      if (expectKey && top) {
        // Decoded, so another spelling of the same name collides.
        const key = escaped ? (JSON.parse(text.slice(i, j + 1)) as string) : text.slice(i + 1, j);
        if (top.has(key)) throw new Refusal(`${what}: a key appears twice in one object`);
        top.add(key);
        expectKey = false;
      }
      i = j;
    } else if (c === 0x7b || c === 0x5b) {
      stack.push(c === 0x7b ? new Set<string>() : null);
      if (stack.length > MAX_JSON_DEPTH) throw new Refusal(`${what}: nested more than ${MAX_JSON_DEPTH} levels deep`);
      expectKey = c === 0x7b;
    } else if (c === 0x7d || c === 0x5d) {
      stack.pop();
      expectKey = false;
    } else if (c === 0x2c) expectKey = Boolean(stack[stack.length - 1]);
  }
}

export const SOURCE_KINDS = ['history H1', 'live H1', 'files'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/**
 * The only source descriptions accepted, and the only part that is published: the bot's source is
 * `history H1 · <broker label>`, `live H1 · <market label>` or `files`, and those labels can hold
 * an account number. Anything else (another timeframe, simulated prices) is refused.
 */
export function sourceKind(source: string): SourceKind {
  if (source === 'files') return 'files';
  const m = /^(history H1|live H1) · ./.exec(source);
  if (!m) throw new Refusal('development data: the source must be the H1 history, the H1 live prices or files');
  return m[1] as SourceKind;
}

export interface PairMetaIn {
  symbol: string;
  pip: number;
  spreadPips: number;
  conv: { kind: 'one' } | { kind: 'inverse' } | { kind: 'const'; k: number };
}

/** Pair metadata with exactly the known fields; anything else is refused, never copied. */
export function pairMeta(d: unknown, what: string, extra: readonly string[] = []): PairMetaIn {
  const o = exactKeys(d, ['symbol', 'pip', 'spreadPips', 'conv', ...extra], what);
  const { symbol, pip, spreadPips, conv } = o;
  if (typeof symbol !== 'string' || !/^[A-Z0-9]{3,12}$/.test(symbol)) throw new Refusal(`${what}: symbol must be 3 to 12 capitals or digits`);
  if (typeof pip !== 'number' || !Number.isFinite(pip) || !(pip > 0)) throw new Refusal(`${what} ${symbol}: pip must be a finite number above 0`);
  if (typeof spreadPips !== 'number' || !Number.isFinite(spreadPips) || !(spreadPips >= 0)) throw new Refusal(`${what} ${symbol}: spreadPips must be a finite number of at least 0`);
  if (!isPlain(conv)) throw new Refusal(`${what} ${symbol}: conv must be an object`);
  if (conv.kind === 'const') {
    exactKeys(conv, ['kind', 'k'], `${what} ${symbol} conv`);
    if (typeof conv.k !== 'number' || !Number.isFinite(conv.k) || !(conv.k > 0)) throw new Refusal(`${what} ${symbol}: conv.k must be a finite number above 0`);
    return { symbol, pip, spreadPips, conv: { kind: 'const', k: conv.k } };
  }
  if (conv.kind !== 'one' && conv.kind !== 'inverse') throw new Refusal(`${what} ${symbol}: conv.kind must be one, inverse or const`);
  exactKeys(conv, ['kind'], `${what} ${symbol} conv`);
  return { symbol, pip, spreadPips, conv: { kind: conv.kind } };
}

/** Start of the last H1 bar in market hours that has closed by T. */
export function finalBarAt(T: number): number {
  let t = Math.floor(T / HOUR) * HOUR - HOUR;
  while (!isFxOpen(t)) t -= HOUR;
  return t;
}

// ---------------------------------------------------------------- calendar

/** UTC ms of a New York wall-clock time (no ambiguity at 17:00). */
export function nyLocal(y: number, m: number, d: number, h: number): number {
  const wall = Date.UTC(y, m, d, h);
  let t = wall + 5 * HOUR;
  for (let k = 0; k < 3; k++) t = wall - nyOffsetMs(t);
  return t;
}

/** New York wall-clock calendar parts of t. */
function nyParts(t: number): { y: number; m: number; d: number; h: number; dow: number } {
  const l = new Date(t + nyOffsetMs(t));
  return { y: l.getUTCFullYear(), m: l.getUTCMonth(), d: l.getUTCDate(), h: l.getUTCHours(), dow: l.getUTCDay() };
}

/** The same New York wall-clock time `weeks` local calendar weeks later. */
export function shiftLocalWeeks(t: number, weeks: number): number {
  const p = nyParts(t);
  const l = new Date(t + nyOffsetMs(t));
  return nyLocal(p.y, p.m, p.d + 7 * weeks, p.h) + (l.getUTCMinutes() * 60_000);
}

export interface Calendar {
  weekShift: number;
  /** Development cutoff and earliest recording moment: Friday 17:00 New York. */
  T: number;
  /** Window start, Sunday 17:00 New York (inclusive). */
  start: number;
  /** Window end, Friday 17:00 New York (exclusive). */
  end: number;
  /** WEEKS + 1 boundaries: Sunday 17:00 New York each, the last one replaced by `end`. */
  weeks: number[];
  /** T's UTC date as YYYYMMDD, the seed of the controls. */
  seed: number;
  /** T's UTC date as YYYY-MM-DD, the date the financing table must have. */
  asOf: string;
}

export const DEFAULT_T = nyLocal(2027, 0, 15, 17);

export function calendar(weekShift = 0): Calendar {
  if (!Number.isSafeInteger(weekShift) || Math.abs(weekShift) > 5200) throw new RangeError('week shift must be a whole number of weeks');
  const T = shiftLocalWeeks(DEFAULT_T, weekShift);
  const p = nyParts(T);
  if (p.dow !== 5 || p.h !== 17) throw new Error('T is not a Friday 17:00 in New York');
  const sunday = (k: number) => nyLocal(p.y, p.m, p.d + 2 + 7 * (REST_WEEKS + k), 17);
  const weeks = Array.from({ length: WEEKS + 1 }, (_, k) => sunday(k));
  const end = nyLocal(p.y, p.m, p.d + 7 * (REST_WEEKS + WEEKS), 17);
  weeks[WEEKS] = end;
  const iso = new Date(T).toISOString().slice(0, 10);
  return { weekShift, T, start: weeks[0], end, weeks, seed: Number(iso.replaceAll('-', '')), asOf: iso };
}

/** Index of the week holding t, or -1 outside [start, end). */
export function weekOf(cal: Pick<Calendar, 'weeks'>, t: number): number {
  const w = cal.weeks;
  if (!(t >= w[0] && t < w[w.length - 1])) return -1;
  let lo = 0;
  let hi = w.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (t >= w[mid]) lo = mid;
    else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------- expected market hours (choice A)

/** Rule of the expected market hours frozen in every record. */
export const MARKET_HOURS_RULE = 'FX-NY-1700-v1';
/** A scheduled closure [from, to) in UTC ms. */
export type Closure = [number, number];
export interface PairHours {
  symbol: string;
  rule: string;
  closures: Closure[];
  expected: number;
}

/**
 * The scheduled early closes: every year 24 December 12:00 to 25 December 17:00 and 31 December
 * 12:00 to 1 January 17:00, New York time, half-open. Those that intersect [start, end),
 * unclipped and in time order. Bars inside them are optional; outside market hours never allowed.
 */
export function scheduledClosures(start: number, end: number): Closure[] {
  const out: Closure[] = [];
  for (let y = new Date(start).getUTCFullYear() - 1; y <= new Date(end).getUTCFullYear(); y++) {
    const year: Closure[] = [
      [nyLocal(y, 11, 24, 12), nyLocal(y, 11, 25, 17)],
      [nyLocal(y, 11, 31, 12), nyLocal(y + 1, 0, 1, 17)],
    ];
    for (const c of year) if (c[0] < end && c[1] > start) out.push(c);
  }
  return out;
}

/** A whole UTC hour that needs a bar: the market is open and no scheduled closure holds it. */
export function expectedHour(h: number, closures: readonly Closure[]): boolean {
  return isFxOpen(h) && !closures.some(([from, to]) => from <= h && h < to);
}

/** The expected market hours of every pair, in argument order, each entry with its own copies. */
export function marketHours(cal: Pick<Calendar, 'start' | 'end'>, symbols: readonly string[]): PairHours[] {
  const closures = scheduledClosures(cal.start, cal.end);
  let expected = 0;
  for (let h = cal.start; h < cal.end; h += HOUR) if (expectedHour(h, closures)) expected++;
  return symbols.map((symbol) => ({ symbol, rule: MARKET_HOURS_RULE, closures: closures.map(([a, b]): Closure => [a, b]), expected }));
}

// ---------------------------------------------------------------- canonical encoding

/**
 * Canonical JSON: object keys sorted by UTF-16 code units, no whitespace, numbers as JavaScript's
 * shortest round-trip form (-0 as 0), only finite numbers, no undefined values. A file is these
 * UTF-8 bytes followed by one newline.
 */
export function canonical(v: unknown): string {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new TypeError('canonical JSON holds only finite numbers');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).sort();
    for (const k of keys) if (o[k] === undefined) throw new TypeError(`canonical JSON has no undefined (${k})`);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  throw new TypeError(`canonical JSON cannot hold ${typeof v}`);
}

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/**
 * Commitment to the full development dataId, which holds the source text (possibly an account
 * label) and so is never published itself: HMAC-SHA256 of the UTF-8 dataId, keyed with the hex
 * SHA-256 of the copied lab status read as UTF-8 text. Someone holding that private copy recomputes it; a
 * guessed label cannot be checked against it without the copy.
 */
export const dataCommitment = (snapshotText: string, dataId: string): string => createHmac('sha256', sha256(snapshotText)).update(dataId, 'utf8').digest('hex');

/** File bytes of a sealed object: `sha256` covers the canonical bytes of everything else. */
export function seal<T extends Record<string, unknown>>(body: T): string {
  if ('sha256' in body) throw new Refusal('the body already has a digest');
  const digest = sha256(canonical(body));
  return `${canonical({ ...body, sha256: digest })}\n`;
}

/** Parses sealed file text and checks both its encoding and its digest. */
export function unseal(text: string): Record<string, unknown> {
  const v = parseJson(text, 'sealed file', MAX_PRICE_FILE_BYTES);
  if (!isPlain(v)) throw new Refusal('not an object');
  if (`${canonical(v)}\n` !== text) throw new Refusal('not in canonical form (edited or re-serialized)');
  const { sha256: digest, ...body } = v;
  if (typeof digest !== 'string' || digest !== sha256(canonical(body))) throw new Refusal('its own SHA-256 does not match');
  return v;
}

export const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

// ---------------------------------------------------------------- financing table

export interface FinancingTable {
  source: 'broker' | 'central-bank';
  asOf: string;
  note: string;
  pairs: Record<string, { longPipsPerNight: number; shortPipsPerNight: number }>;
}

export function exactKeys(o: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  if (!isPlain(o)) throw new Refusal(`${what} must be an object`);
  const got = Object.keys(o).sort();
  const want = [...keys].sort();
  if (got.length !== want.length || got.some((k, i) => k !== want[i])) throw new Refusal(`${what} must have exactly the keys ${want.join(', ')}`);
  return o;
}

/** Strict check of the financing table. Returns it exactly as read. */
export function parseFinancing(text: string, asOf: string, symbols: readonly string[], maxBytes = MAX_FINANCING_BYTES): FinancingTable {
  const v = parseJson(text, 'financing', maxBytes);
  const o = exactKeys(v, ['source', 'asOf', 'note', 'pairs'], 'financing');
  if (o.source !== 'broker' && o.source !== 'central-bank') throw new Refusal("financing: source must be 'broker' or 'central-bank'");
  if (typeof o.asOf !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.asOf)) throw new Refusal('financing: asOf must be YYYY-MM-DD');
  if (o.asOf !== asOf) throw new Refusal(`financing: asOf must be ${asOf}, the UTC date of T`);
  if (typeof o.note !== 'string') throw new Refusal('financing: note must be text');
  if (isPlain(o.pairs) && Object.keys(o.pairs).length > MAX_PAIRS) throw new Refusal(`financing pairs: more than ${MAX_PAIRS} pairs`);
  const pairs = exactKeys(o.pairs, symbols, 'financing pairs');
  for (const s of symbols) {
    const r = exactKeys(pairs[s], ['longPipsPerNight', 'shortPipsPerNight'], `financing ${s}`);
    for (const k of ['longPipsPerNight', 'shortPipsPerNight']) {
      const x = r[k];
      if (typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > 100) throw new Refusal(`financing ${s}.${k} must be a finite number with absolute value at most 100`);
    }
  }
  return v as FinancingTable;
}

// ---------------------------------------------------------------- Student t

/** P(T <= t) for Student's t with df degrees of freedom, t >= 0 (finite recurrence, A&S 26.7.3). */
export function studentCdf(t: number, df: number): number {
  if (!(t >= 0) || !Number.isInteger(df) || df < 1) throw new RangeError('studentCdf needs t >= 0 and a whole df >= 1');
  const I = (theta: number): number => {
    const s = Math.sin(theta);
    const c = Math.cos(theta);
    let a = theta; // I0
    let b = s; // I1
    if (df - 1 === 0) return a;
    for (let n = 2; n <= df - 1; n++) {
      const next = (s * c ** (n - 1) + (n - 1) * a) / n;
      a = b;
      b = next;
    }
    return b;
  };
  const theta = Math.atan(t / Math.sqrt(df));
  return (1 + I(theta) / I(Math.PI / 2)) / 2;
}

/** One-sided upper quantile for significance `alpha`, rounded up to thousandths, as "d.ddd". */
export function tQuantile(alpha: number, df: number): string {
  let lo = 0;
  let hi = 20;
  while (hi - lo >= 1e-9) {
    const mid = (lo + hi) / 2;
    if (1 - studentCdf(mid, df) > alpha) lo = mid;
    else hi = mid;
  }
  const k = Math.ceil(hi * 1000);
  return `${Math.floor(k / 1000)}.${String(k % 1000).padStart(3, '0')}`;
}

/** Holm thresholds for steps 1..8 (alpha/8 down to alpha/1), df = W - 1. */
export function holmThresholds(W = WEEKS, alpha = 0.0125, m = PLACES): string[] {
  return Array.from({ length: m }, (_, i) => tQuantile(alpha / (m - i), W - 1));
}

/** "d.ddd" -> p with q = 1000. */
export function thresholdP(s: string): bigint {
  const m = /^(\d+)\.(\d{3})$/.exec(s);
  if (!m) throw new Error(`threshold ${s} is not a decimal with exactly three places`);
  return BigInt(m[1]) * 1000n + BigInt(m[2]);
}

export const pString = (p: bigint): string => `${p / 1000n}.${String(p % 1000n).padStart(3, '0')}`;

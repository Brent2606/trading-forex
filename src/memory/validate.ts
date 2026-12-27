import { ALL_SESSIONS, strategyById, type Genome } from '../core/genome';
import { isRecord } from '../core/record';
import { genomeFingerprint } from './fingerprint';
import {
  OUTCOMES,
  REASONS,
  TIMESCALES,
  type CorrectionRecord,
  type ErrorCode,
  type Judge,
  type MeanAndT,
  type MemoryError,
  type MemoryRecord,
  type Outcome,
  type ReasonCode,
  type RecordCheck,
  type ResultRecord,
  type StrategyRecord,
  type TestRecord,
  type Timescale,
} from './types';

/**
 * Validation of one record. The first problem found is the answer; problems are found in a fixed order: the kind,
 * unknown keys, then every schema key in schema order, depth first, then the checks across fields. Errors name schema
 * paths only, never an input key, array index or value. Valid input yields a fresh record with its keys in schema order.
 */

const ID = /^[a-z0-9][a-z0-9-]{2,63}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CODE = /^[0-9a-f]{40}$/;
const PARAM = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const MAX_PARAMS = 16;
const MAX_STRATEGIES = 1000;
const MAX_TRIES = 1_000_000_000;

const KEYS = {
  strategy: ['kind', 'id', 'at', 'name', 'family', 'genome'],
  test: ['kind', 'id', 'at', 'question', 'retrospective', 'plan', 'direction', 'data', 'tries', 'strategies', 'code', 'judge'],
  result: ['kind', 'id', 'at', 'test', 'outcome', 'reasons', 'border', 'metrics', 'note'],
  correction: ['kind', 'id', 'at', 'corrects', 'note'],
} as const;
const GENOME_KEYS = ['strategy', 'params', 'slAtr', 'tpAtr', 'trend', 'exitOnOpposite', 'sessions', 'vol'] as const;
const DIRECTION_KEYS = ['info', 'timescale', 'market'] as const;
const DATA_KEYS = ['synthetic', 'source', 'from', 'to', 'unseen'] as const;
const METRICS_KEYS = ['trades', 'beforeCosts', 'afterCosts', 'minDetectableR'] as const;
const MEAN_T_KEYS = ['meanR', 't'] as const;
const JUDGE_KEYS = ['targetMilliR', 'testFrom', 'inputSha256'] as const;
const SHA256 = /^[0-9a-f]{64}$/;
/** The shortest part of a judged test, selection or test, in whole UTC days. */
const MIN_PART_DAYS = 365;
const REASON_CODES: readonly string[] = REASONS.map((r) => r.code);

/** Thrown inside a walk to stop at the first problem. */
class Stop {
  constructor(readonly error: MemoryError) {}
}

/** Walks one value; every check throws a Stop for its first problem. */
class Walk {
  constructor(readonly line: number) {}

  fail(code: ErrorCode, field?: string): never {
    throw new Stop(field === undefined ? { line: this.line, code } : { line: this.line, code, field });
  }

  /** The own value at `key`, or missing-field. */
  get(o: Record<string, unknown>, key: string, path: string): unknown {
    if (!Object.prototype.hasOwnProperty.call(o, key)) this.fail('missing-field', path);
    return o[key];
  }

  /** unknown-field (at `path`, or without a field at the top) when `o` has any own key outside `keys`. */
  onlyKeys(o: Record<string, unknown>, keys: readonly string[], path?: string): void {
    if (Reflect.ownKeys(o).some((k) => typeof k !== 'string' || !keys.includes(k))) this.fail('unknown-field', path);
  }

  /** A nested object with exactly `keys`: present, an object, no unknown keys. */
  object(o: Record<string, unknown>, key: string, path: string, keys: readonly string[]): Record<string, unknown> {
    const v = this.get(o, key, path);
    if (!isRecord(v)) this.fail('bad-type', path);
    this.onlyKeys(v, keys, path);
    return v;
  }

  /** A finite number (-0 becomes 0), or null when allowed. */
  num(v: unknown, path: string, nullable: false): number;
  num(v: unknown, path: string, nullable: true): number | null;
  num(v: unknown, path: string, nullable: boolean): number | null {
    if (v === null && nullable) return null;
    if (typeof v !== 'number') this.fail('bad-type', path);
    if (!Number.isFinite(v)) this.fail('bad-value', path);
    return v === 0 ? 0 : v;
  }

  int(v: unknown, path: string, min: number, max: number): number {
    const n = this.num(v, path, false);
    if (!Number.isInteger(n) || n < min || n > max) this.fail('bad-value', path);
    return n;
  }

  bool(v: unknown, path: string): boolean {
    if (typeof v !== 'boolean') this.fail('bad-type', path);
    return v;
  }

  str(v: unknown, path: string): string {
    if (typeof v !== 'string') this.fail('bad-type', path);
    return v;
  }

  /** Text of 1..max UTF-16 code units, not blank, without control, format, surrogate or separator characters. */
  text(v: unknown, path: string, max: number): string {
    const s = this.str(v, path);
    if (s.length < 1 || s.length > max || s.trim() === '' || FORBIDDEN.test(s)) this.fail('bad-value', path);
    return s;
  }

  nullableText(v: unknown, path: string, max: number): string | null {
    return v === null ? null : this.text(v, path, max);
  }

  id(v: unknown, path: string): string {
    const s = this.str(v, path);
    if (!ID.test(s)) this.fail('bad-value', path);
    return s;
  }

  /** YYYY-MM-DD, a real calendar date in the years 2000 through 2099. */
  date(v: unknown, path: string): string {
    const s = this.str(v, path);
    const m = DATE.exec(s);
    if (!m) this.fail('bad-value', path);
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (y < 2000 || y > 2099 || mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) this.fail('bad-value', path);
    return s;
  }

  oneOf<T extends string>(v: unknown, path: string, allowed: readonly T[]): T {
    const s = this.str(v, path);
    if (!(allowed as readonly string[]).includes(s)) this.fail('bad-value', path);
    return s as T;
  }

  array(v: unknown, path: string): readonly unknown[] {
    if (!Array.isArray(v)) this.fail('bad-type', path);
    return v;
  }

  meanT(o: Record<string, unknown>, key: string, path: string): MeanAndT {
    const v = this.object(o, key, path, MEAN_T_KEYS);
    return { meanR: this.num(this.get(v, 'meanR', `${path}.meanR`), `${path}.meanR`, true), t: this.num(this.get(v, 't', `${path}.t`), `${path}.t`, true) };
  }

  /** A genome whose own keys were not checked yet; `prefix` is '' or 'genome.'. */
  genome(v: unknown, prefix: string): Genome {
    const self = prefix === '' ? undefined : prefix.slice(0, -1);
    if (!isRecord(v)) this.fail(self === undefined ? 'not-object' : 'bad-type', self);
    this.onlyKeys(v, GENOME_KEYS, self);
    const p = (k: string) => prefix + k;
    const strategy = this.str(this.get(v, 'strategy', p('strategy')), p('strategy'));
    if (strategyById(strategy) === undefined) this.fail('bad-value', p('strategy'));
    const rawParams = this.get(v, 'params', p('params'));
    if (!isRecord(rawParams)) this.fail('bad-type', p('params'));
    const keys = Reflect.ownKeys(rawParams);
    if (keys.length > MAX_PARAMS) this.fail('bad-value', p('params'));
    const params: Record<string, number> = {};
    for (const k of keys) {
      if (typeof k !== 'string' || !PARAM.test(k)) this.fail('bad-value', p('params'));
      // An own data property even for names such as `constructor`; PARAM already rules out `__proto__`.
      Object.defineProperty(params, k, { value: this.num(rawParams[k], p('params'), false), enumerable: true, writable: true, configurable: true });
    }
    const slAtr = this.num(this.get(v, 'slAtr', p('slAtr')), p('slAtr'), false);
    if (!(slAtr > 0)) this.fail('bad-value', p('slAtr'));
    const tpAtr = this.num(this.get(v, 'tpAtr', p('tpAtr')), p('tpAtr'), false);
    if (!(tpAtr >= 0)) this.fail('bad-value', p('tpAtr'));
    const trend = this.int(this.get(v, 'trend', p('trend')), p('trend'), 0, Infinity);
    const exitOnOpposite = this.bool(this.get(v, 'exitOnOpposite', p('exitOnOpposite')), p('exitOnOpposite'));
    const sessions = this.int(this.get(v, 'sessions', p('sessions')), p('sessions'), 1, ALL_SESSIONS);
    const vol = this.int(this.get(v, 'vol', p('vol')), p('vol'), 0, 2) as 0 | 1 | 2;
    return { strategy, params, slAtr, tpAtr, trend, exitOnOpposite, sessions, vol };
  }
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Whole days since 1970-01-01 of a valid YYYY-MM-DD date, by UTC calendar arithmetic. */
function dayNumber(date: string): number {
  return Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))) / 86_400_000;
}

function run<T>(fn: () => T): { ok: true; value: T } | { ok: false; errors: MemoryError[] } {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    if (e instanceof Stop) return { ok: false, errors: [e.error] };
    throw e;
  }
}

function strategyRecord(w: Walk, o: Record<string, unknown>, id: string, at: string): StrategyRecord {
  const name = w.text(w.get(o, 'name', 'name'), 'name', 200);
  const family = w.text(w.get(o, 'family', 'family'), 'family', 80);
  const raw = w.get(o, 'genome', 'genome');
  if (raw !== null && !isRecord(raw)) w.fail('bad-type', 'genome');
  const genome = raw === null ? null : w.genome(raw, 'genome.');
  if (genome === null && id.startsWith('genome-')) w.fail('bad-value', 'id');
  if (genome !== null && id !== genomeFingerprint(genome)) w.fail('bad-fingerprint', 'id');
  return { kind: 'strategy', id, at, name, family, genome };
}

function testRecord(w: Walk, o: Record<string, unknown>, id: string, at: string): TestRecord {
  const question = w.text(w.get(o, 'question', 'question'), 'question', 500);
  const retrospective = w.bool(w.get(o, 'retrospective', 'retrospective'), 'retrospective');
  const plan = w.nullableText(w.get(o, 'plan', 'plan'), 'plan', 4000);
  const d = w.object(o, 'direction', 'direction', DIRECTION_KEYS);
  const direction = {
    info: w.text(w.get(d, 'info', 'direction.info'), 'direction.info', 60),
    timescale: w.oneOf<Timescale>(w.get(d, 'timescale', 'direction.timescale'), 'direction.timescale', TIMESCALES),
    market: w.text(w.get(d, 'market', 'direction.market'), 'direction.market', 60),
  };
  const s = w.object(o, 'data', 'data', DATA_KEYS);
  const data = {
    synthetic: w.bool(w.get(s, 'synthetic', 'data.synthetic'), 'data.synthetic'),
    source: w.text(w.get(s, 'source', 'data.source'), 'data.source', 200),
    from: w.date(w.get(s, 'from', 'data.from'), 'data.from'),
    to: w.date(w.get(s, 'to', 'data.to'), 'data.to'),
    unseen: w.bool(w.get(s, 'unseen', 'data.unseen'), 'data.unseen'),
  };
  const tries = w.int(w.get(o, 'tries', 'tries'), 'tries', 1, MAX_TRIES);
  const list = w.array(w.get(o, 'strategies', 'strategies'), 'strategies');
  if (list.length > MAX_STRATEGIES) w.fail('bad-value', 'strategies');
  const strategies: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const sid = w.id(list[i], 'strategies');
    if (strategies.includes(sid)) w.fail('bad-value', 'strategies');
    strategies.push(sid);
  }
  const rawCode = w.get(o, 'code', 'code');
  const code = rawCode === null ? null : w.str(rawCode, 'code');
  if (code !== null && !CODE.test(code)) w.fail('bad-value', 'code');
  let judge: Judge | undefined;
  if (Object.prototype.hasOwnProperty.call(o, 'judge')) {
    const j = w.object(o, 'judge', 'judge', JUDGE_KEYS);
    const targetMilliR = w.int(w.get(j, 'targetMilliR', 'judge.targetMilliR'), 'judge.targetMilliR', 50, 500);
    const testFrom = w.date(w.get(j, 'testFrom', 'judge.testFrom'), 'judge.testFrom');
    const inputSha256 = w.str(w.get(j, 'inputSha256', 'judge.inputSha256'), 'judge.inputSha256');
    if (!SHA256.test(inputSha256)) w.fail('bad-value', 'judge.inputSha256');
    judge = { targetMilliR, testFrom, inputSha256 };
  }
  if (plan === null && !retrospective) w.fail('bad-value', 'plan');
  if (data.to < data.from) w.fail('bad-value', 'data.to');
  if (judge !== undefined) {
    if (retrospective) w.fail('bad-value', 'judge');
    const split = dayNumber(judge.testFrom);
    if (split - dayNumber(data.from) < MIN_PART_DAYS || dayNumber(data.to) - split + 1 < MIN_PART_DAYS) w.fail('bad-value', 'judge.testFrom');
  }
  const record: TestRecord = { kind: 'test', id, at, question, retrospective, plan, direction, data, tries, strategies, code };
  if (judge !== undefined) record.judge = judge;
  return record;
}

function resultRecord(w: Walk, o: Record<string, unknown>, id: string, at: string): ResultRecord {
  const test = w.id(w.get(o, 'test', 'test'), 'test');
  const outcome = w.oneOf<Outcome>(w.get(o, 'outcome', 'outcome'), 'outcome', OUTCOMES);
  const list = w.array(w.get(o, 'reasons', 'reasons'), 'reasons');
  const reasons: ReasonCode[] = [];
  for (let i = 0; i < list.length; i++) reasons.push(w.oneOf(list[i], 'reasons', REASON_CODES) as ReasonCode);
  const border = w.bool(w.get(o, 'border', 'border'), 'border');
  const m = w.object(o, 'metrics', 'metrics', METRICS_KEYS);
  const rawTrades = w.get(m, 'trades', 'metrics.trades');
  const metrics = {
    trades: rawTrades === null ? null : w.int(rawTrades, 'metrics.trades', 0, Infinity),
    beforeCosts: w.meanT(m, 'beforeCosts', 'metrics.beforeCosts'),
    afterCosts: w.meanT(m, 'afterCosts', 'metrics.afterCosts'),
    minDetectableR: w.num(w.get(m, 'minDetectableR', 'metrics.minDetectableR'), 'metrics.minDetectableR', true),
  };
  if (metrics.minDetectableR !== null && metrics.minDetectableR < 0) w.fail('bad-value', 'metrics.minDetectableR');
  const note = w.nullableText(w.get(o, 'note', 'note'), 'note', 1000);
  if (outcome === 'failed') {
    // One reason with either border value; two distinct reasons in REASONS order only as a border case.
    const ok = reasons.length === 1 || (reasons.length === 2 && border && REASON_CODES.indexOf(reasons[0]) < REASON_CODES.indexOf(reasons[1]));
    if (!ok) w.fail('bad-value', 'reasons');
  } else {
    if (border) w.fail('bad-value', 'border');
    if (reasons.length !== 0) w.fail('bad-value', 'reasons');
  }
  return { kind: 'result', id, at, test, outcome, reasons, border, metrics, note };
}

function correctionRecord(w: Walk, o: Record<string, unknown>, id: string, at: string): CorrectionRecord {
  const corrects = w.id(w.get(o, 'corrects', 'corrects'), 'corrects');
  const note = w.text(w.get(o, 'note', 'note'), 'note', 1000);
  return { kind: 'correction', id, at, corrects, note };
}

/** Validates one record of any kind; `line` is the line number the error carries. */
export function validateRecord(value: unknown, line: number): RecordCheck {
  const w: Walk = new Walk(line);
  const r = run((): MemoryRecord => {
    if (!isRecord(value)) w.fail('not-object');
    const kind = w.get(value, 'kind', 'kind');
    if (kind !== 'strategy' && kind !== 'test' && kind !== 'result' && kind !== 'correction') w.fail('unknown-kind', 'kind');
    w.onlyKeys(value, KEYS[kind]);
    const id = w.id(w.get(value, 'id', 'id'), 'id');
    const at = w.date(w.get(value, 'at', 'at'), 'at');
    if (kind === 'strategy') return strategyRecord(w, value, id, at);
    if (kind === 'test') return testRecord(w, value, id, at);
    if (kind === 'result') return resultRecord(w, value, id, at);
    return correctionRecord(w, value, id, at);
  });
  return r.ok ? { ok: true, record: r.value } : r;
}

/** Validates a genome on its own (prefix '') or inside a strategy record (prefix 'genome.'). */
export function validateGenome(value: unknown, line: number, prefix: string): { ok: true; genome: Genome } | { ok: false; errors: MemoryError[] } {
  const w: Walk = new Walk(line);
  const r = run(() => w.genome(value, prefix));
  return r.ok ? { ok: true, genome: r.value } : r;
}

import { createHash } from 'node:crypto';
import type { Candle } from '../src/core/candles';
import { normalize, type Genome } from '../src/core/genome';
import { Rng } from '../src/core/rng';
import { HOUR, isFxOpen } from '../src/core/time';
import { genomeFingerprint } from '../src/memory/fingerprint';
import { parseMemory, serializeRecord } from '../src/memory/store';
import type { Memory, MemoryRecord, StrategyRecord, TestRecord } from '../src/memory/types';

/**
 * Shared fixtures of the learning-cycle tests. Every price is invented here from fixed seeds and explicit UTC times:
 * nothing depends on the host clock, a remote service, real data or a persisted price file.
 */

export const utc = (date: string, hour = 0): number => Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), hour);

/** Every hour in [start, end) in which the FX market is open, scheduled closures included. */
export function marketHours(start: number, end: number): number[] {
  const out: number[] = [];
  for (let t = start; t < end; t += HOUR) if (isFxOpen(t)) out.push(t);
  return out;
}

export interface PathOptions {
  seed: number;
  start: number;
  /** Relative standard deviation per hour. */
  vol?: number;
  /** Relative drift per hour, by bar time. */
  drift?: (t: number) => number;
  /** A different seed from this time on: changes every later price and nothing before. */
  reseedAt?: { t: number; seed: number };
}

/** One bar per hour: o, then a path of 12 small steps, h and l from that path and c its end. */
export function candles(times: readonly number[], o: PathOptions): Candle[] {
  let rng = new Rng(o.seed);
  const vol = o.vol ?? 0.001;
  const steps = 12;
  let p = o.start;
  const out: Candle[] = [];
  let reseeded = false;
  for (const t of times) {
    if (o.reseedAt !== undefined && !reseeded && t >= o.reseedAt.t) {
      rng = new Rng(o.reseedAt.seed);
      reseeded = true;
    }
    const drift = o.drift?.(t) ?? 0;
    const open = round(p);
    let x = open;
    let h = open;
    let l = open;
    for (let k = 0; k < steps; k++) {
      x = x * (1 + drift / steps + (vol / Math.sqrt(steps)) * rng.normal());
      h = Math.max(h, x);
      l = Math.min(l, x);
    }
    const c = round(x);
    out.push({ t, o: open, h: Math.max(round(h), open, c), l: Math.min(round(l), open, c), c, v: 1 });
    p = c;
  }
  return out;
}

const round = (x: number) => Math.round(x * 1e6) / 1e6;

export interface PairIn {
  symbol: string;
  spreadPips: number;
  longPipsPerNight: number;
  shortPipsPerNight: number;
  candles: unknown;
}

export const pair = (symbol: string, bars: unknown, o: Partial<PairIn> = {}): PairIn => ({ symbol, spreadPips: 1.5, longPipsPerNight: -0.5, shortPipsPerNight: 0.2, candles: bars, ...o });

export const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
export const prices = (pairs: PairIn[], invented = true, source = 'invented fixture'): Uint8Array => encode({ invented, source, pairs });
export const hashOf = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export const donchian = (period: number, slAtr = 0.8, tpAtr = 1, exitOnOpposite = true): Genome =>
  normalize({ strategy: 'donchian', params: { period }, slAtr, tpAtr, trend: 0, exitOnOpposite, sessions: 31, vol: 0 });
export const session = (open: number, hours: number, slAtr = 2, tpAtr = 3): Genome =>
  normalize({ strategy: 'session-breakout', params: { open, hours }, slAtr, tpAtr, trend: 0, exitOnOpposite: false, sessions: 31, vol: 0 });

export const strategyRecord = (g: Genome | null, id = g === null ? 'hand-rule' : genomeFingerprint(g), at = '2020-01-01'): StrategyRecord => ({
  kind: 'strategy',
  id,
  at,
  name: 'An invented rule',
  family: g === null ? 'hand' : g.strategy,
  genome: g,
});

export interface TestOptions {
  id?: string;
  at?: string;
  info?: string;
  timescale?: TestRecord['direction']['timescale'];
  market?: string;
  from?: string;
  to?: string;
  testFrom?: string;
  sha?: string;
  targetMilliR?: number;
  synthetic?: boolean;
  unseen?: boolean;
  retrospective?: boolean;
  tries?: number;
  strategies: string[];
  judge?: boolean;
}

export function testRecord(o: TestOptions): TestRecord {
  const r: TestRecord = {
    kind: 'test',
    id: o.id ?? 't-cycle',
    at: o.at ?? '2020-01-02',
    question: 'Does the invented rule pass after costs?',
    retrospective: o.retrospective ?? false,
    plan: 'Fixed variants, chosen before the split.',
    direction: { info: o.info ?? 'donchian', timescale: o.timescale ?? 'hour', market: o.market ?? 'fx-invented' },
    data: { synthetic: o.synthetic ?? true, source: 'invented', from: o.from ?? '2010-01-01', to: o.to ?? '2011-12-31', unseen: o.unseen ?? false },
    tries: o.tries ?? o.strategies.length,
    strategies: o.strategies,
    code: null,
  };
  if (o.judge !== false) r.judge = { targetMilliR: o.targetMilliR ?? 100, testFrom: o.testFrom ?? '2011-01-01', inputSha256: o.sha ?? 'f'.repeat(64) };
  return r;
}

/** A memory parsed from serialized records, as a file would give it. */
export function memoryOf(records: readonly MemoryRecord[]): Memory {
  const parsed = parseMemory(records.map((r) => serializeRecord(r) + '\n').join(''));
  if (!parsed.ok) throw new Error(`fixture: ${JSON.stringify(parsed.errors)}`);
  return parsed.memory;
}

/** Strategy records for the genomes, then one judged test of them. */
export function planMemory(genomes: readonly Genome[], o: Omit<TestOptions, 'strategies'> & { before?: MemoryRecord[]; after?: MemoryRecord[] } = {}): Memory {
  const ids = genomes.map(genomeFingerprint);
  const strategies = genomes.map((g) => strategyRecord(g));
  return memoryOf([...strategies, ...(o.before ?? []), testRecord({ ...o, strategies: ids }), ...(o.after ?? [])]);
}

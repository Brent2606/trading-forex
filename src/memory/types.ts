import type { Genome } from '../core/genome';

/**
 * The research memory: an append-only register of strategies, started tests, their results and corrections.
 * One JSON record per line, in the order they were written. Nothing is ever removed: a correction withdraws
 * its target, which stays in the file and in the index by ID.
 */

/** Why a test failed, in the order a report lists them. */
export const REASONS = [
  { code: 'measurement-error', label: 'Measurement or calculation error' },
  { code: 'selection-luck', label: 'Chosen by luck' },
  { code: 'too-little-evidence', label: 'Too little evidence' },
  { code: 'no-signal-before-costs', label: 'No signal before costs' },
  { code: 'signal-below-costs', label: 'Signal smaller than the costs' },
  { code: 'not-persistent', label: 'Not persistent' },
  { code: 'real-but-thin', label: 'Real, but too thin' },
] as const;

export type ReasonCode = (typeof REASONS)[number]['code'];

/** The timescale of a research direction. */
export const TIMESCALES = ['minute', 'hour', '4-hour', 'day', 'week', 'month', 'mixed'] as const;
export type Timescale = (typeof TIMESCALES)[number];

export const OUTCOMES = ['passed', 'failed', 'aborted'] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface StrategyRecord {
  kind: 'strategy';
  id: string;
  at: string;
  name: string;
  family: string;
  genome: Genome | null;
}

export interface Direction {
  info: string;
  timescale: Timescale;
  market: string;
}

export interface TestData {
  synthetic: boolean;
  source: string;
  from: string;
  to: string;
  unseen: boolean;
}

export interface TestRecord {
  kind: 'test';
  id: string;
  at: string;
  question: string;
  retrospective: boolean;
  plan: string | null;
  direction: Direction;
  data: TestData;
  tries: number;
  strategies: string[];
  code: string | null;
  /** The commitment of a learning-cycle run, written before the run: target, split and hash of the price input. */
  judge?: Judge;
}

export interface Judge {
  /** The target mean after costs in thousandths of R, 50..500. */
  targetMilliR: number;
  /** The first day of the test part (YYYY-MM-DD); the selection part ends the day before. */
  testFrom: string;
  /** SHA-256 of the raw price input, 64 lowercase hexadecimal characters. */
  inputSha256: string;
}

export interface MeanAndT {
  meanR: number | null;
  t: number | null;
}

export interface Metrics {
  trades: number | null;
  beforeCosts: MeanAndT;
  afterCosts: MeanAndT;
  minDetectableR: number | null;
}

export interface ResultRecord {
  kind: 'result';
  id: string;
  at: string;
  test: string;
  outcome: Outcome;
  reasons: ReasonCode[];
  border: boolean;
  metrics: Metrics;
  note: string | null;
}

export interface CorrectionRecord {
  kind: 'correction';
  id: string;
  at: string;
  corrects: string;
  note: string;
}

export type MemoryRecord = StrategyRecord | TestRecord | ResultRecord | CorrectionRecord;
export type RecordKind = MemoryRecord['kind'];

/** A parsed memory. Treat it as immutable: withRecord returns a new one. */
export interface Memory {
  /** Every accepted record, in file order. */
  readonly records: readonly MemoryRecord[];
  /** Every accepted record by its ID, withdrawn ones included. */
  readonly byId: ReadonlyMap<string, MemoryRecord>;
  /** The IDs a correction withdrew. */
  readonly withdrawn: ReadonlySet<string>;
  /** Test ID to the ID of its result that is not withdrawn. */
  readonly resultByTest: ReadonlyMap<string, string>;
}

export type ErrorCode =
  | 'file-too-large'
  | 'line-too-long'
  | 'no-final-newline'
  | 'empty-line'
  | 'not-json'
  | 'not-object'
  | 'unknown-kind'
  | 'missing-field'
  | 'unknown-field'
  | 'bad-type'
  | 'bad-value'
  | 'duplicate-id'
  | 'unknown-reference'
  | 'withdrawn-reference'
  | 'result-exists'
  | 'bad-fingerprint'
  | 'too-many-errors';

/** One problem: the 1-based line (0 for the file as a whole), a code and, where it applies, a schema path. */
export type MemoryError = { line: number; code: ErrorCode; field?: string };

export type RecordCheck = { ok: true; record: MemoryRecord } | { ok: false; errors: MemoryError[] };

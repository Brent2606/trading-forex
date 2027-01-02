import { luckBar } from '../core/evidence';
import { REASONS, type Direction, type Memory, type ReasonCode, type ResultRecord, type TestRecord, type Timescale } from '../memory/types';

/**
 * The rules of targeted generation (step 5 of docs/zelflerend-lab-voorstel.md): what the research memory says about
 * each research direction, and which next test a lesson calls for. Everything is derived from memory.records alone;
 * nothing here reads prices, runs a backtest or uses the clock.
 */

/** The luck bar a direction may reach: luckBar(MAX_TRIES) is just below it. */
export const BAR_LIMIT = 3;
/** The most tries one direction may hold. */
export const MAX_TRIES = 90;
/** The most variants one plan may hold. */
export const PLAN_MAX_VARIANTS = 8;
/** How much wider a `wider` plan makes stop and target. */
export const WIDEN = 1.5;
/** The last day the learning cycle may use: later periods stay out of reach of every learning-cycle test. */
export const LAST_CYCLE_DAY = '2018-12-31';

/** The next longer timescale; month and mixed have none. */
export const NEXT_TIMESCALE: ReadonlyMap<Timescale, Timescale> = new Map<Timescale, Timescale>([
  ['minute', 'hour'],
  ['hour', '4-hour'],
  ['4-hour', 'day'],
  ['day', 'week'],
  ['week', 'month'],
]);

export const ACTIONS = ['wider', 'more-data', 'other-period', 'longer'] as const;
export type Action = (typeof ACTIONS)[number];

/** The lessons a next test can follow from. */
export type ActiveLesson = 'too-little-evidence' | 'signal-below-costs' | 'not-persistent' | 'real-but-thin';

/** The actions each active lesson calls for, in this order. */
export const ACTIONS_FOR: Readonly<Record<ActiveLesson, readonly Action[]>> = {
  'too-little-evidence': ['more-data'],
  'signal-below-costs': ['wider', 'longer'],
  'not-persistent': ['other-period'],
  'real-but-thin': ['wider'],
};

export const DROPS = ['no-longer-timescale', 'target-tested', 'no-genomes', 'no-variants', 'already-written', 'over-budget'] as const;
export type Drop = (typeof DROPS)[number];

/** What one result teaches. */
export type Lesson = ReasonCode | 'passed';

export type Status = 'evidence' | 'closed' | 'waiting' | 'no-lesson' | 'repair' | 'parked' | 'confirm' | 'active';
/** Why a direction is closed or parked. */
export type Why = 'no-signal' | 'luck' | 'budget';

export interface DirectionState {
  direction: Direction;
  /** Tests that were not withdrawn. */
  tests: number;
  /** The tries of every test, withdrawn ones included. */
  tries: number;
  bar: number;
  lesson: Lesson | null;
  /** The test of the result the lesson comes from. */
  source: string | null;
  sourceT: number | null;
  status: Status;
  why: Why | null;
}

export const isActiveLesson = (lesson: Lesson | null): lesson is ActiveLesson =>
  lesson !== null && Object.prototype.hasOwnProperty.call(ACTIONS_FOR, lesson);

/** The label of a reason code. */
export const reasonLabel = (code: ReasonCode): string => REASONS.find((r) => r.code === code)!.label;

/** The lesson of one result: none for an aborted test; a measurement error always wins. */
export function lessonOf(result: ResultRecord): Lesson | null {
  if (result.outcome === 'passed') return 'passed';
  if (result.outcome === 'aborted') return null;
  if (result.reasons.includes('measurement-error')) return 'measurement-error';
  if (result.reasons.length === 0) return null;
  return result.border ? result.reasons[result.reasons.length - 1] : result.reasons[0];
}

/** Every ID a correction withdrew. */
export function withdrawnIds(memory: Memory): Set<string> {
  const out = new Set<string>();
  for (const r of memory.records) if (r.kind === 'correction') out.add(r.corrects);
  return out;
}

/** A collision-safe key for a direction. */
export const directionKey = (d: Direction): string => JSON.stringify([d.info, d.timescale, d.market]);

/** Ordinary code-unit order, never locale-dependent. */
export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Group {
  direction: Direction;
  all: TestRecord[];
  counted: TestRecord[];
  tries: number;
  /** Counted results of counted tests, in file order. */
  results: ResultRecord[];
}

/** Which tests a generation learns from: research on real prices, or practice on invented prices only. */
export type Mode = 'real' | 'practice';

/**
 * Whether practice may learn from this memory: every test record, withdrawn ones included, is on invented prices and
 * not on unseen data. An empty memory qualifies.
 */
export function practiceOnly(memory: Memory): boolean {
  return memory.records.every((r) => r.kind !== 'test' || (r.data.synthetic === true && r.data.unseen === false));
}

/**
 * One state per direction any test (withdrawn ones included) has, most tries first. Lessons, evidence and closure come
 * only from tests whose prices are of the kind of `mode` (real for research, invented for practice); every test still
 * counts its tries.
 */
export function directionStates(memory: Memory, mode: Mode = 'real'): DirectionState[] {
  const withdrawn = withdrawnIds(memory);
  const groups = new Map<string, Group>();
  const testGroup = new Map<string, Group>();
  const tests = new Map<string, TestRecord>();
  for (const r of memory.records) {
    if (r.kind !== 'test') continue;
    const key = directionKey(r.direction);
    let g = groups.get(key);
    if (g === undefined) {
      g = { direction: { info: r.direction.info, timescale: r.direction.timescale, market: r.direction.market }, all: [], counted: [], tries: 0, results: [] };
      groups.set(key, g);
    }
    g.all.push(r);
    g.tries += r.tries;
    tests.set(r.id, r);
    testGroup.set(r.id, g);
    if (!withdrawn.has(r.id)) g.counted.push(r);
  }
  const resolved = new Set<string>();
  for (const r of memory.records) {
    if (r.kind !== 'result' || withdrawn.has(r.id) || withdrawn.has(r.test)) continue;
    const g = testGroup.get(r.test);
    if (g === undefined) continue;
    g.results.push(r);
    resolved.add(r.test);
  }

  const states: DirectionState[] = [];
  for (const g of groups.values()) {
    let evidence = false;
    let closedNoSignal = false;
    let closedLuck = false;
    let last: ResultRecord | undefined;
    for (const result of g.results) {
      const test = tests.get(result.test)!;
      const ofMode = test.data.synthetic === (mode === 'practice');
      const lesson = lessonOf(result);
      if (ofMode && !test.retrospective) {
        if (test.data.unseen && result.outcome === 'passed') evidence = true;
        if (result.outcome === 'failed' && !result.border) {
          if (lesson === 'no-signal-before-costs') closedNoSignal = true;
          if (lesson === 'selection-luck') closedLuck = true;
        }
      }
      if (ofMode && !test.data.unseen && result.outcome !== 'aborted') last = result;
    }
    const lesson = last === undefined ? null : lessonOf(last);
    const waiting = g.counted.some((t) => !resolved.has(t.id));
    let status: Status;
    let why: Why | null = null;
    if (evidence) status = 'evidence';
    else if (closedNoSignal) [status, why] = ['closed', 'no-signal'];
    else if (closedLuck) [status, why] = ['closed', 'luck'];
    else if (g.tries >= MAX_TRIES) [status, why] = ['closed', 'budget'];
    else if (waiting) status = 'waiting';
    else if (lesson === null) status = 'no-lesson';
    else if (lesson === 'measurement-error') status = 'repair';
    else if (lesson === 'no-signal-before-costs') [status, why] = ['parked', 'no-signal'];
    else if (lesson === 'selection-luck') [status, why] = ['parked', 'luck'];
    else if (lesson === 'passed') status = 'confirm';
    else status = 'active';
    states.push({
      direction: g.direction,
      tests: g.counted.length,
      tries: g.tries,
      bar: luckBar(g.tries),
      lesson,
      source: last === undefined ? null : last.test,
      sourceT: last === undefined ? null : last.metrics.afterCosts.t,
      status,
      why,
    });
  }
  return states.sort(
    (a, b) =>
      b.tries - a.tries ||
      compareText(a.direction.info, b.direction.info) ||
      compareText(a.direction.timescale, b.direction.timescale) ||
      compareText(a.direction.market, b.direction.market),
  );
}

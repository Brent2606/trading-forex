import { luckBar } from '../core/evidence';
import { describeGenome, normalize, type Genome } from '../core/genome';
import { sha256Hex } from '../core/sha256';
import { genomeFingerprint } from '../memory/fingerprint';
import { checkNext, withRecord } from '../memory/store';
import { REASONS, type Direction, type Memory, type MemoryError, type MemoryRecord, type StrategyRecord, type TestRecord } from '../memory/types';
import {
  ACTIONS,
  ACTIONS_FOR,
  LAST_CYCLE_DAY,
  MAX_TRIES,
  NEXT_TIMESCALE,
  PLAN_MAX_VARIANTS,
  WIDEN,
  compareText,
  directionKey,
  directionStates,
  isActiveLesson,
  reasonLabel,
  withdrawnIds,
  type Action,
  type ActiveLesson,
  type DirectionState,
  type Drop,
  type Mode,
} from './rules';

/**
 * Targeted generation: for every active direction, the next tests its lesson calls for, each with a fixed list of
 * variants written down before its run. Nothing here runs a test; the owner chooses and records a plan.
 */

export interface Variant {
  id: string;
  genome: Genome;
  /** Whether the memory has no record with this ID yet, so the plan adds its strategy record. */
  isNew: boolean;
}

export interface Plan {
  id: string;
  action: Action;
  lesson: ActiveLesson;
  /** The test the lesson comes from. */
  source: string;
  sourceT: number | null;
  sourceData: { from: string; to: string };
  /** The direction of the source test. */
  from: Direction;
  /** The direction the plan tests. */
  direction: Direction;
  variants: Variant[];
  region: string;
  triesBefore: number;
  triesAfter: number;
  barAfter: number;
  longerThanDays: number | null;
  hypothesis: string;
  question: string;
  planText: string;
}

export interface Outcome {
  action: Action;
  plan: string | null;
  drop: Drop | null;
}

export interface GeneratedDirection extends DirectionState {
  outcomes: Outcome[];
}

export interface Generation {
  directions: GeneratedDirection[];
  plans: Plan[];
}

export const HYPOTHESES: Readonly<Record<Action, string>> = {
  wider: `With stop and target ${WIDEN} times wider, the costs are a smaller share of R, so a signal smaller than the costs may clear them.`,
  longer: 'On longer bars the same rules make fewer and larger trades, so the costs are a smaller share of R.',
  'more-data': 'The earlier test had too little evidence; a longer period gives more trades to judge by.',
  'other-period': 'The result faded in the second half of the earlier test; another period shows whether it was real.',
};

const TAILS: Readonly<Record<Action, string>> = { wider: '', longer: '', 'more-data': ', over a longer period', 'other-period': ', in another period' };

/** Whole days since 1970-01-01 of a YYYY-MM-DD date, by UTC calendar arithmetic. */
export function days(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86_400_000;
}

const own = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

/** `KEY MIN..MAX` (or `KEY MIN`) for every parameter, then slAtr and tpAtr, over the variants that have it. */
export function regionOf(genomes: readonly Genome[]): string {
  const keys = new Set<string>();
  for (const g of genomes) for (const k of Object.keys(g.params)) keys.add(k);
  const parts: string[] = [];
  const range = (key: string, values: number[]) => {
    if (values.length === 0) return;
    const min = Math.min(...values);
    const max = Math.max(...values);
    parts.push(min === max ? `${key} ${min}` : `${key} ${min}..${max}`);
  };
  for (const k of [...keys].sort(compareText)) range(k, genomes.filter((g) => own(g.params, k)).map((g) => g.params[k]));
  range('slAtr', genomes.map((g) => g.slAtr));
  range('tpAtr', genomes.map((g) => g.tpAtr));
  return parts.join(', ');
}

export const planId = (source: string, action: Action, target: Direction): string =>
  'plan-' + sha256Hex(new TextEncoder().encode(`${source}|${action}|${target.info}|${target.timescale}|${target.market}`)).slice(0, 16);

type Attempt = { ok: true; plan: Plan } | { ok: false; drop: Drop };

const DATA_TEXT: Readonly<Record<Mode, string>> = { real: 'real prices', practice: 'invented prices, practice only' };

function attempt(memory: Memory, withdrawn: ReadonlySet<string>, byKey: ReadonlyMap<string, DirectionState>, d: DirectionState, lesson: ActiveLesson, action: Action, mode: Mode): Attempt {
  const D = d.direction;
  let T: Direction = D;
  if (action === 'longer') {
    const next = NEXT_TIMESCALE.get(D.timescale);
    if (next === undefined) return { ok: false, drop: 'no-longer-timescale' };
    T = { info: D.info, timescale: next, market: D.market };
    if (byKey.has(directionKey(T))) return { ok: false, drop: 'target-tested' };
  }
  const S = memory.byId.get(d.source!) as TestRecord;
  const sources: StrategyRecord[] = [];
  for (const id of S.strategies) {
    if (sources.length >= PLAN_MAX_VARIANTS) break;
    const r = memory.byId.get(id);
    if (r === undefined || r.kind !== 'strategy' || withdrawn.has(id) || r.genome === null || r.genome.strategy !== D.info) continue;
    sources.push(r);
  }
  if (sources.length === 0) return { ok: false, drop: 'no-genomes' };
  const variants: Variant[] = [];
  const seen = new Set<string>();
  for (const s of sources) {
    const g = s.genome!;
    let genome = g;
    if (action === 'wider') {
      if (genomeFingerprint(normalize(g)) !== s.id) continue;
      genome = normalize({ ...g, slAtr: g.slAtr * WIDEN, tpAtr: g.tpAtr * WIDEN });
      if (genome.slAtr === g.slAtr && genome.tpAtr === g.tpAtr) continue;
    }
    const id = genomeFingerprint(genome);
    if (seen.has(id)) continue;
    seen.add(id);
    const existing = memory.byId.get(id);
    if (existing !== undefined && (existing.kind !== 'strategy' || withdrawn.has(id))) continue;
    variants.push({ id, genome, isNew: existing === undefined });
  }
  if (variants.length === 0) return { ok: false, drop: 'no-variants' };
  const id = planId(S.id, action, T);
  if (memory.byId.has(id)) return { ok: false, drop: 'already-written' };
  const triesBefore = byKey.get(directionKey(T))?.tries ?? 0;
  const triesAfter = triesBefore + variants.length;
  if (triesAfter > MAX_TRIES) return { ok: false, drop: 'over-budget' };
  const barAfter = luckBar(triesAfter);
  const longerThanDays = action === 'more-data' ? days(S.data.to) - days(S.data.from) : null;
  const hypothesis = HYPOTHESES[action];
  const question =
    action === 'wider'
      ? `Do these ${T.info} rules, with stop and target ${WIDEN} times wider, pass after costs on ${T.timescale} data of ${T.market}?`
      : `Do these ${T.info} rules pass after costs on ${T.timescale} data of ${T.market}${TAILS[action]}?`;
  const region = regionOf(variants.map((v) => v.genome));
  const longer = longerThanDays === null ? '' : `, longer than ${longerThanDays} days`;
  const planText =
    `Plan ${id} (targeted generation v1). Action: ${action}. Lesson: ${reasonLabel(lesson)} in test ${S.id} (${D.info} / ${D.timescale} / ${D.market}). ` +
    `Hypothesis: ${hypothesis} Variants fixed before the run (${variants.length}): ${variants.map((v) => v.id).join(' ')}. Region: ${region}. ` +
    `Data: ${DATA_TEXT[mode]}, not unseen, not overlapping ${S.data.from} to ${S.data.to}${longer}. Judge with tries = ${triesAfter} (luck bar ${barAfter.toFixed(2)}).`;
  return {
    ok: true,
    plan: {
      id,
      action,
      lesson,
      source: S.id,
      sourceT: d.sourceT,
      sourceData: { from: S.data.from, to: S.data.to },
      from: { info: D.info, timescale: D.timescale, market: D.market },
      direction: T,
      variants,
      region,
      triesBefore,
      triesAfter,
      barAfter,
      longerThanDays,
      hypothesis,
      question,
      planText,
    },
  };
}

const lessonIndex = (lesson: ActiveLesson) => REASONS.findIndex((r) => r.code === lesson);

/** Best first: see the ranking rules in the task (lesson, t after costs, action, tries, direction, ID). */
export function comparePlans(a: Plan, b: Plan): number {
  return (
    lessonIndex(b.lesson) - lessonIndex(a.lesson) ||
    (a.sourceT === b.sourceT ? 0 : a.sourceT === null ? 1 : b.sourceT === null ? -1 : b.sourceT > a.sourceT ? 1 : -1) ||
    ACTIONS.indexOf(a.action) - ACTIONS.indexOf(b.action) ||
    a.triesBefore - b.triesBefore ||
    compareText(a.direction.info, b.direction.info) ||
    compareText(a.direction.timescale, b.direction.timescale) ||
    compareText(a.direction.market, b.direction.market) ||
    compareText(a.id, b.id)
  );
}

/**
 * The directions with what each active one leads to, and every plan, best first. The memory stays as it was. In
 * practice mode the lessons come from tests on invented prices only; the rules, ranking and plan IDs stay the same.
 */
export function generate(memory: Memory, mode: Mode = 'real'): Generation {
  const states = directionStates(memory, mode);
  const withdrawn = withdrawnIds(memory);
  const byKey = new Map<string, DirectionState>();
  for (const s of states) byKey.set(directionKey(s.direction), s);
  const plans: Plan[] = [];
  const directions = states.map((s): GeneratedDirection => {
    const outcomes: Outcome[] = [];
    if (s.status === 'active' && isActiveLesson(s.lesson) && s.source !== null) {
      for (const action of ACTIONS_FOR[s.lesson]) {
        const a = attempt(memory, withdrawn, byKey, s, s.lesson, action, mode);
        if (a.ok) {
          plans.push(a.plan);
          outcomes.push({ action, plan: a.plan.id, drop: null });
        } else outcomes.push({ action, plan: null, drop: a.drop });
      }
    }
    return { ...s, outcomes };
  });
  return { directions, plans: plans.sort(comparePlans) };
}

export type PlanRecords =
  | { ok: true; records: MemoryRecord[] }
  | { ok: false; kind: 'record'; error: MemoryError }
  | { ok: false; kind: 'data'; rule: 'overlaps-source' | 'not-longer' | 'not-hour' | 'after-limit' };

/**
 * The records that write `plan` down before its run: a strategy record for every new variant, in order, then the
 * test record with the fixed list of variants, its tries counting from then on and its judge (target, split and
 * input hash) committed. Each is checked as the next line of the memory; the test is on invented prices exactly when
 * its source test is, and its data period may not overlap any earlier test of that same kind of prices, strategy and
 * market, and for more-data it must be longer than the source test's. Only an
 * hourly plan whose data ends on or before LAST_CYCLE_DAY can be written: the learning cycle runs nothing else.
 */
export function planRecords(memory: Memory, plan: Plan, data: { source: unknown; from: unknown; to: unknown; judge: unknown }, at: string): PlanRecords {
  // The kind of prices comes from the source test in the memory, never from the plan ID or the data file: a plan
  // from a test on invented prices is practice, one from a test on real prices is research.
  const source = memory.byId.get(plan.source);
  const synthetic = source !== undefined && source.kind === 'test' && source.data.synthetic === true;
  const values: unknown[] = [];
  for (const v of plan.variants) {
    if (!v.isNew) continue;
    values.push({ kind: 'strategy', id: v.id, at, name: describeGenome(v.genome).slice(0, 200), family: v.genome.strategy, genome: v.genome });
  }
  values.push({
    kind: 'test',
    id: plan.id,
    at,
    question: plan.question,
    retrospective: false,
    plan: plan.planText,
    direction: { info: plan.direction.info, timescale: plan.direction.timescale, market: plan.direction.market },
    data: { synthetic, source: data.source, from: data.from, to: data.to, unseen: false },
    tries: plan.variants.length,
    strategies: plan.variants.map((v) => v.id),
    code: null,
    judge: data.judge,
  });
  let local = memory;
  const records: MemoryRecord[] = [];
  for (const value of values) {
    const checked = checkNext(local, value);
    if (!checked.ok) return { ok: false, kind: 'record', error: checked.errors[0] };
    records.push(checked.record);
    local = withRecord(local, checked.record);
  }
  const test = records[records.length - 1] as TestRecord;
  for (const r of memory.records) {
    if (r.kind !== 'test' || r.data.synthetic !== synthetic || r.direction.info !== test.direction.info || r.direction.market !== test.direction.market) continue;
    if (test.data.from <= r.data.to && r.data.from <= test.data.to) return { ok: false, kind: 'data', rule: 'overlaps-source' };
  }
  if (plan.action === 'more-data' && plan.longerThanDays !== null && days(test.data.to) - days(test.data.from) <= plan.longerThanDays) {
    return { ok: false, kind: 'data', rule: 'not-longer' };
  }
  if (test.direction.timescale !== 'hour') return { ok: false, kind: 'data', rule: 'not-hour' };
  if (test.data.to > LAST_CYCLE_DAY) return { ok: false, kind: 'data', rule: 'after-limit' };
  return { ok: true, records };
}

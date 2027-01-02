import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { main as cycleMain } from '../scripts/cycle/cli';
import type { Genome } from '../src/core/genome';
import { Rng } from '../src/core/rng';
import { main as generateMain } from '../src/generate/cli';
import { days, generate, planId, planRecords, type Generation, type Plan } from '../src/generate/plans';
import { PRACTICE_FIRST_RULE, RULES, renderPlans, statusText } from '../src/generate/report';
import { directionStates, LAST_CYCLE_DAY, MAX_TRIES, practiceOnly, reasonLabel, type Mode } from '../src/generate/rules';
import { genomeFingerprint } from '../src/memory/fingerprint';
import { main as memoryMain } from '../src/memory/cli';
import { checkNext, parseMemory, serializeRecord, withRecord } from '../src/memory/store';
import { REASONS, type Memory, type MemoryRecord, type ReasonCode, type ResultRecord, type TestRecord } from '../src/memory/types';
import { candles, hashOf, marketHours, pair, prices, session, strategyRecord, testRecord, utc } from './cycleFixtures';

/**
 * W-21: the learning cycle as practice, on invented prices only, through the commands themselves. Every price here
 * is invented from fixed seeds over explicit UTC hours; nothing reads the host clock, the network or real data. A
 * test labelled as real in this file is invented comparison or refusal metadata only; the practice rounds never are.
 */

const DAY = 86_400_000;
const root = mkdtempSync(join(tmpdir(), 'cycle-practice-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let fileCount = 0;
const path = (name: string) => join(root, `${++fileCount}-${name}`);
const put = (name: string, data: string | Uint8Array) => {
  const p = path(name);
  writeFileSync(p, data);
  return p;
};

type Ran = { code: number; out: string; err: string };
function cycle(...args: string[]): Ran {
  const out: string[] = [];
  const err: string[] = [];
  const code = cycleMain(args, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) });
  return { code, out: out.join(''), err: err.join('') };
}
async function gen(...args: string[]): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await generateMain(args, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) });
  return { code, out: out.join(''), err: err.join('') };
}
async function mem(...args: string[]): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await memoryMain(args, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) });
  return { code, out: out.join(''), err: err.join('') };
}
async function add(file: string, record: unknown): Promise<void> {
  const r = await mem('add', file, put('record.json', typeof record === 'string' ? record : JSON.stringify(record)));
  expect(r.code, r.err).toBe(0);
}

/** EURUSD hours with noise; from 07:00 UTC a drift of ±0.0002 per hour, its sign fixed per day by `s`. */
function practicePrices(from: string, to: string, s: number, drift = 0.0002): Uint8Array {
  const hours = marketHours(utc(from), utc(to) + DAY);
  const sign = (t: number) => ((Math.imul(Math.floor(t / DAY) + 7919 + s, 2654435761) >>> 16) & 1 ? 1 : -1);
  const bars = candles(hours, { seed: 10 * s, start: 1.3, vol: 0.001, drift: (t) => (new Date(t).getUTCHours() >= 7 ? sign(t) * drift : 0) });
  return prices([pair('EURUSD', bars, { spreadPips: 3 })]);
}

/** The cells of the first row of the plans table of a report. */
function firstPlanRow(report: string): string[] {
  const lines = report.split('\n');
  const at = lines.indexOf('## Plans');
  const row = lines[at + 4];
  expect(row.startsWith('| 1 |'), report.slice(0, 600)).toBe(true);
  return row.slice(2, -2).split(' | ');
}

const parsed = (text: string): Memory => {
  const p = parseMemory(text);
  if (!p.ok) throw new Error(JSON.stringify(p.errors));
  return p.memory;
};

const MARKET = 'fx-eurusd';
const G = session(7, 6);
const GID = genomeFingerprint(G);

interface Round {
  testId: string;
  from: string;
  to: string;
  testFrom: string;
  s: number;
}

/** preview, show, record on the memory file, then add of the printed line; the file is unchanged before the add. */
async function runRound(file: string, r: Round, bytes: Uint8Array, resultId: string, date: string) {
  const priceFile = put('prices.json', bytes);
  const before = readFileSync(file);
  const preview = cycle('preview', file, r.testId, priceFile);
  expect(preview.code, preview.err).toBe(0);
  expect(preview.out).toContain('# Preview of a learning cycle');
  expect(preview.out).toContain(`- test: ${r.testId}`);
  const show = cycle('show', file, r.testId, priceFile);
  expect(show.code, show.err).toBe(0);
  const record = cycle('record', file, r.testId, priceFile, resultId, date);
  expect(record.code, record.err).toBe(0);
  expect(readFileSync(file).equals(before)).toBe(true);
  await add(file, record.out);
  expect(readFileSync(file, 'utf8')).toBe(before.toString('utf8') + record.out);
  const m = parsed(readFileSync(file, 'utf8'));
  return { preview: preview.out, show: show.out, result: m.byId.get(resultId) as ResultRecord, memory: m };
}

const R1: Round = { testId: 't-practice-1', from: '2005-01-01', to: '2006-12-31', testFrom: '2006-01-01', s: 31 };
const R2 = { from: '2007-01-01', to: '2011-12-31', testFrom: '2009-07-01', s: 32 };
const R3 = { from: '2012-01-01', to: '2016-12-31', testFrom: '2014-07-01', s: 33 };

describe('practice: three rounds through the commands', () => {
  it('learns more-data, wider and wider again from tests on invented prices', async () => {
    const file = path('memory.jsonl');
    const b1 = practicePrices(R1.from, R1.to, R1.s);
    await add(file, strategyRecord(G));
    await add(file, testRecord({ id: R1.testId, info: 'session-breakout', market: MARKET, from: R1.from, to: R1.to, testFrom: R1.testFrom, targetMilliR: 200, synthetic: true, unseen: false, sha: hashOf(b1), strategies: [GID] }));

    // Round 1: too little evidence, so more data.
    const one = await runRound(file, R1, b1, 'r-practice-1', '2020-01-10');
    expect([one.result.outcome, one.result.reasons[0]], one.show.slice(0, 500)).toEqual(['failed', 'too-little-evidence']);
    const p1 = await gen('practice', file);
    expect(p1.code, p1.err).toBe(0);
    const row1 = firstPlanRow(p1.out);
    expect([row1[3], row1[4], row1[5], row1[9]]).toEqual(['more-data', reasonLabel('too-little-evidence'), R1.testId, '2']);
    const plan1 = row1[1];

    const b2 = practicePrices(R2.from, R2.to, R2.s);
    const data = (r: { from: string; to: string; testFrom: string }, bytes: Uint8Array) =>
      put('data.json', JSON.stringify({ source: 'invented practice prices', from: r.from, to: r.to, judge: { targetMilliR: 200, testFrom: r.testFrom, inputSha256: hashOf(bytes) } }));

    // An equally long period is refused and leaves the file as it was.
    const kept = readFileSync(file);
    const equal = await gen('practice-write', file, plan1, data({ from: '2007-01-01', to: '2008-12-30', testFrom: '2008-01-01' }, b2), '2020-02-01');
    expect(equal).toEqual({ code: 1, out: '', err: 'the data period is not longer than that of the source test\n' });
    expect(readFileSync(file).equals(kept)).toBe(true);

    // A trial in a copy: a longer period whose test part of 397 days is still short.
    const copy = path('copy.jsonl');
    copyFileSync(file, copy);
    const trial = { from: '2007-01-01', to: '2009-01-31', testFrom: '2008-01-01' };
    const bt = practicePrices(trial.from, trial.to, R2.s);
    expect(await gen('practice-write', copy, plan1, data(trial, bt), '2020-02-01')).toEqual({ code: 0, out: `added ${plan1} (records: 1)\n`, err: '' });
    const tp = cycle('preview', copy, plan1, put('prices.json', bt));
    expect(tp.code, tp.err).toBe(0);
    expect(tp.out.split('\n')[0]).toMatch(/^No: the test part is too short for variant /);
    expect(tp.out).toContain('and it has 397 days\n');
    expect(readFileSync(file).equals(kept)).toBe(true);

    // Round 2: written for good, signal below the costs, so wider (3 and 4.5 ATR).
    expect(await gen('practice-write', file, plan1, data(R2, b2), '2020-02-01')).toEqual({ code: 0, out: `added ${plan1} (records: 1)\n`, err: '' });
    const written = parsed(readFileSync(file, 'utf8')).byId.get(plan1) as TestRecord;
    expect([written.data.synthetic, written.data.unseen, written.tries]).toEqual([true, false, 1]);
    expect(written.plan).toContain('Data: invented prices, practice only, not unseen, not overlapping 2005-01-01 to 2006-12-31, longer than 729 days.');
    const two = await runRound(file, { testId: plan1, ...R2 }, b2, 'r-practice-2', '2020-02-10');
    expect([two.result.outcome, two.result.reasons[0]], two.show.slice(0, 500)).toEqual(['failed', 'signal-below-costs']);
    const p2 = await gen('practice', file);
    const row2 = firstPlanRow(p2.out);
    expect([row2[3], row2[4], row2[5], row2[9]]).toEqual(['wider', reasonLabel('signal-below-costs'), plan1, '3']);
    expect(row2[8]).toBe('hours 6, open 7, slAtr 3, tpAtr 4.5');
    const plan2 = row2[1];

    // Round 3: real but too thin, so wider again.
    const b3 = practicePrices(R3.from, R3.to, R3.s);
    expect(await gen('practice-write', file, plan2, data(R3, b3), '2020-03-01')).toEqual({ code: 0, out: `added ${plan2} (records: 2)\n`, err: '' });
    const three = await runRound(file, { testId: plan2, ...R3 }, b3, 'r-practice-3', '2020-03-10');
    expect([three.result.outcome, three.result.reasons[0]], three.show.slice(0, 500)).toEqual(['failed', 'real-but-thin']);
    const p3 = await gen('practice', file);
    const row3 = firstPlanRow(p3.out);
    expect([row3[3], row3[4], row3[5], row3[9]]).toEqual(['wider', reasonLabel('real-but-thin'), plan2, '4']);

    // Research learns nothing from these results.
    const research = await gen('show', file);
    expect(research.code).toBe(0);
    expect(research.out).toContain('- plans: 0\n');
    expect(generate(three.memory).plans).toEqual([]);
  }, 120_000);

  it('closes a direction after a planned test on invented prices without a signal, not a border case', async () => {
    const file = path('memory.jsonl');
    const r: Round = { testId: 't-practice-none', from: '2005-01-01', to: '2010-12-31', testFrom: '2007-01-01', s: 3 };
    const bytes = practicePrices(r.from, r.to, r.s, 0);
    await add(file, strategyRecord(G));
    await add(file, testRecord({ id: r.testId, info: 'session-breakout', market: MARKET, from: r.from, to: r.to, testFrom: r.testFrom, targetMilliR: 200, synthetic: true, unseen: false, sha: hashOf(bytes), strategies: [GID] }));
    const done = await runRound(file, r, bytes, 'r-practice-none', '2020-01-10');
    expect([done.result.outcome, done.result.reasons, done.result.border]).toEqual(['failed', ['no-signal-before-costs'], false]);
    const state = directionStates(done.memory, 'practice').find((d) => d.direction.market === MARKET)!;
    expect([state.status, state.why]).toEqual(['closed', 'no-signal']);
    const p = await gen('practice', file);
    expect(p.code).toBe(0);
    expect(p.out).toContain('- plans: 0\n');
    expect(p.out).toContain('| closed: no signal before costs |');
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Paired memories: practice on invented prices against research on real prices
// ---------------------------------------------------------------------------

const PRACTICE_WORDS = 'invented prices, practice only';
const plainText = (mode: Mode) => (mode === 'practice' ? 'Handwritten plan on invented prices.' : 'Handwritten plan on real prices.');

/** A record of a history, the same for both twins except the kind of prices of a test and the words about it. */
type Step = { kind: 'test'; record: TestRecord } | { kind: 'other'; record: MemoryRecord };

function materialize(step: Step, mode: Mode): MemoryRecord {
  if (step.kind === 'other') return step.record;
  const r = step.record;
  return { ...r, plan: r.plan === null ? null : plainText(mode), data: { ...r.data, synthetic: mode === 'practice', unseen: false } };
}

/** Only the permitted differences removed: the kind of prices and the words about it. */
function normalRecord(r: MemoryRecord): MemoryRecord {
  if (r.kind !== 'test') return r;
  const plan = r.plan === null ? null : r.plan.replace(PRACTICE_WORDS, 'real prices').replace(plainText('practice'), plainText('real'));
  return { ...r, plan, data: { ...r.data, synthetic: false } };
}
const normalPlan = (p: Plan): Plan => ({ ...p, planText: p.planText.replace(PRACTICE_WORDS, 'real prices') });
const normalGeneration = (g: Generation): Generation => ({ directions: g.directions, plans: g.plans.map(normalPlan) });

function normalReport(text: string): string {
  return text
    .replace('# Next practice plans\n\n- prices: invented; nothing here says anything about a real market\n', '# Next test plans\n\n')
    .split('| passed on invented prices: that says nothing about a real market |')
    .join("| passed: an unseen-data test is the owner's decision |")
    .replace(`- ${PRACTICE_FIRST_RULE}\n`, `- ${RULES[0]}\n`);
}

const MARKETS = ['fx-a', 'fx-b'];
const TIMESCALES: TestRecord['direction']['timescale'][] = ['hour', 'hour', 'hour', '4-hour', 'day', 'week', 'month'];
const GENOMES: Genome[] = [session(7, 6), session(7, 5), session(8, 6), session(9, 4, 4, 8), session(7, 6, 3, 4.5), session(10, 3, 0.8, 1)];
const COMBOS: ReasonCode[][] = [['no-signal-before-costs', 'signal-below-costs'], ['signal-below-costs', 'real-but-thin'], ['selection-luck', 'no-signal-before-costs']];
const DAYS_2000 = Date.UTC(2000, 0, 1) / DAY;

const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[Math.floor(rng.next() * xs.length)];
const int = (rng: Rng, lo: number, hi: number) => lo + Math.floor(rng.next() * (hi - lo + 1));
const dateOf = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);

function resultFor(rng: Rng, id: string, test: string, at: string): ResultRecord {
  const u = rng.next();
  const outcome: ResultRecord['outcome'] = u < 0.1 ? 'passed' : u < 0.2 ? 'aborted' : 'failed';
  let reasons: ReasonCode[] = [];
  let border = false;
  if (outcome === 'failed') {
    if (rng.next() < 0.15) [reasons, border] = [[...pick(rng, COMBOS)], true];
    else [reasons, border] = [[pick(rng, REASONS).code], rng.next() < 0.25];
  }
  const t = rng.next() < 0.2 ? null : Math.round(rng.normal() * 300) / 100;
  return { kind: 'result', id, at, test, outcome, reasons, border, metrics: { trades: int(rng, 0, 400), beforeCosts: { meanR: null, t: null }, afterCosts: { meanR: null, t }, minDetectableR: null }, note: null };
}

interface Twins {
  practice: Memory;
  research: Memory;
}

/** Appends the step to both twins; both accept it or both refuse it, with the same errors. With `valid` both must accept it. */
function push(tw: Twins, step: Step, valid = false): Twins {
  const a = checkNext(tw.practice, materialize(step, 'practice'));
  const b = checkNext(tw.research, materialize(step, 'real'));
  if (valid) expect([a.ok, b.ok]).toEqual([true, true]);
  expect(a.ok).toBe(b.ok);
  if (!a.ok || !b.ok) {
    expect(a.ok ? [] : a.errors).toEqual(b.ok ? [] : b.errors);
    return tw;
  }
  return { practice: withRecord(tw.practice, a.record), research: withRecord(tw.research, b.record) };
}

/** What the generated histories reach; collected only by the test that runs them, so no other test adds to it. */
interface Coverage {
  status: Set<string>;
  actions: Set<string>;
  drops: Set<string>;
  writes: number;
  followUps: number;
  /** Distinct written plans whose result taught a lesson that a later generation acts on. */
  lessonsFromWritten: number;
  /** byWrites[k]: histories that wrote exactly k plans. */
  byWrites: number[];
}

/** Compares the twins, their generations and reports, and returns both generations. */
function compare(tw: Twins, cov?: Coverage): { practice: Generation; research: Generation } {
  expect(practiceOnly(tw.practice)).toBe(true);
  expect(practiceOnly(tw.research)).toBe(tw.research.records.every((r) => r.kind !== 'test'));
  expect(tw.practice.records.map(normalRecord)).toEqual(tw.research.records.map(normalRecord));
  const gp = generate(tw.practice, 'practice');
  const gr = generate(tw.research);
  expect(normalGeneration(gp)).toEqual(gr);
  expect(directionStates(tw.practice, 'practice')).toEqual(directionStates(tw.research));
  expect(normalReport(renderPlans(gp, 'practice'))).toBe(renderPlans(gr));
  // Research learns nothing from the practice twin, nor practice from the research twin.
  expect(generate(tw.practice).plans).toEqual([]);
  expect(generate(tw.research, 'practice').plans).toEqual([]);
  if (cov !== undefined) {
    for (const d of gp.directions) {
      cov.status.add(statusText(d, 'practice'));
      for (const o of d.outcomes) {
        cov.actions.add(o.action);
        if (o.drop !== null) cov.drops.add(o.drop);
      }
    }
  }
  for (const p of gp.plans) expect(p.planText).toContain(`Data: ${PRACTICE_WORDS}, not unseen, not overlapping `);
  return { practice: gp, research: gr };
}

function history(seed: number, cov: Coverage): void {
  const rng = new Rng(seed);
  let tw: Twins = { practice: parsed(''), research: parsed('') };
  const nTests = int(rng, 1, 6);
  for (let k = 0; k < nTests; k++) {
    const genomes = [...new Set(Array.from({ length: int(rng, 1, 3) }, () => pick(rng, GENOMES)))];
    const ids: string[] = [];
    for (const g of genomes) {
      const id = genomeFingerprint(g);
      if (!tw.practice.byId.has(id)) tw = push(tw, { kind: 'other', record: strategyRecord(g) });
      ids.push(id);
    }
    if (rng.next() < 0.1) {
      if (!tw.practice.byId.has('hand-rule')) tw = push(tw, { kind: 'other', record: strategyRecord(null) });
      ids.splice(0, ids.length, 'hand-rule');
    }
    const start = int(rng, DAYS_2000, DAYS_2000 + 1500);
    // Now and then a hand-entered ID that looks like a plan ID.
    const id = rng.next() < 0.15 ? 'plan-' + Math.floor(rng.next() * 2 ** 32).toString(16).padStart(8, '0') + '00000000' : `t-${seed}-${k}`;
    const retrospective = rng.next() < 0.1;
    const test: TestRecord = {
      ...testRecord({ id, info: 'session-breakout', timescale: pick(rng, TIMESCALES), market: pick(rng, MARKETS), from: dateOf(start), to: dateOf(start + int(rng, 400, 1200)), strategies: ids, tries: ids.length + (rng.next() < 0.3 ? int(rng, 20, 60) : 0), retrospective, judge: false }),
      plan: retrospective ? null : 'x',
    };
    tw = push(tw, { kind: 'test', record: test });
    if (rng.next() < 0.85) tw = push(tw, { kind: 'other', record: resultFor(rng, `r-${seed}-${k}`, id, '2020-06-01') });
    if (rng.next() < 0.08) tw = push(tw, { kind: 'other', record: { kind: 'correction', id: `c-${seed}-${k}`, at: '2020-07-01', corrects: id, note: 'Withdrawn.' } });
  }
  // Up to four successive writes of a generated plan, each followed by a result, a withdrawal or nothing.
  // A refused period takes an attempt but no write; at most eight attempts.
  const writtenIds = new Set<string>();
  const taught = new Set<string>();
  const learn = (g: { practice: Generation }) => {
    for (const p of g.practice.plans) if (writtenIds.has(p.source)) taught.add(p.source);
  };
  let writes = 0;
  for (let w = 0; w < 8 && writes < 4; w++) {
    const g = compare(tw, cov);
    learn(g);
    if (g.practice.plans.length === 0) break;
    const index = int(rng, 0, g.practice.plans.length - 1);
    const pp = g.practice.plans[index];
    const rp = g.research.plans[index];
    expect(pp.id).toBe(rp.id);
    // Mostly just after the last test of the strategy and market, sometimes on or before its last day.
    let last = DAYS_2000;
    for (const r of tw.practice.records) if (r.kind === 'test' && r.direction.market === pp.direction.market) last = Math.max(last, days(r.data.to));
    const from = last + int(rng, -20, 60);
    const data = { source: 'invented', from: dateOf(from), to: dateOf(from + int(rng, 760, 1200)), judge: { targetMilliR: 200, testFrom: dateOf(from + 380), inputSha256: 'a'.repeat(64) } };
    const a = planRecords(tw.practice, pp, data, '2020-08-01');
    const b = planRecords(tw.research, rp, data, '2020-08-01');
    expect(a).toEqual(b.ok ? { ok: true, records: expect.anything() } : b);
    if (!a.ok || !b.ok) continue;
    expect(a.records.map(normalRecord)).toEqual(b.records.map(normalRecord));
    const written = a.records[a.records.length - 1] as TestRecord;
    expect([written.id, written.data.synthetic, written.data.unseen]).toEqual([pp.id, true, false]);
    expect(writtenIds.has(pp.id)).toBe(false);
    writtenIds.add(pp.id);
    writes++;
    expect((b.records[b.records.length - 1] as TestRecord).data.synthetic).toBe(false);
    cov.writes++;
    for (let i = 0; i < a.records.length; i++) tw = { practice: withRecord(tw.practice, a.records[i]), research: withRecord(tw.research, b.records[i]) };
    const u = rng.next();
    if (u < 0.7) {
      // Dated after the test it judges: both twins must take it.
      tw = push(tw, { kind: 'other', record: resultFor(rng, `r-${seed}-w${w}`, pp.id, '2020-08-02') }, true);
      cov.followUps++;
    }
    else if (u < 0.85) tw = push(tw, { kind: 'other', record: { kind: 'correction', id: `c-${seed}-w${w}`, at: '2020-09-01', corrects: pp.id, note: 'Withdrawn.' } });
  }
  learn(compare(tw, cov));
  cov.lessonsFromWritten += taught.size;
  cov.byWrites[writes]++;
}

describe('practice: the same rules as research', () => {
  it('gives the same directions, plans, records, refusals and reports for 600 paired histories', () => {
    const cov: Coverage = { status: new Set(), actions: new Set(), drops: new Set(), writes: 0, followUps: 0, lessonsFromWritten: 0, byWrites: [0, 0, 0, 0, 0] };
    // 600 rather than 300 histories: only then do some reach four successful writes.
    for (let seed = 1; seed <= 600; seed++) history(seed, cov);
    expect(cov.writes).toBeGreaterThan(50);
    // The histories learn from the results of generated plans and go on writing after that.
    expect(cov.followUps).toBeGreaterThan(30);
    expect(cov.lessonsFromWritten).toBeGreaterThan(10);
    // Histories that wrote three and four plans in succession, counted by successful writes, not attempts.
    expect(cov.byWrites[3]).toBeGreaterThan(5);
    expect(cov.byWrites[4]).toBeGreaterThan(2);
    expect(cov.byWrites.reduce((s, n) => s + n, 0)).toBe(600);
    expect([...cov.actions].sort()).toEqual(['longer', 'more-data', 'other-period', 'wider']);
    // over-budget needs a direction just below its budget: the explicit cases below reach it.
    expect([...cov.drops].sort()).toEqual(['already-written', 'no-genomes', 'no-longer-timescale', 'no-variants', 'target-tested']);
    expect([...cov.status].sort()).toEqual(
      [
        'active',
        'closed: chosen by luck',
        'closed: no signal before costs',
        'closed: no tries left',
        'no lesson yet',
        'parked: chosen by luck',
        'parked: no signal before costs',
        'passed on invented prices: that says nothing about a real market',
        'repair the measurement',
        'waiting for a result',
      ].sort(),
    );
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Explicit paired cases
// ---------------------------------------------------------------------------

const G2 = session(7, 5);
const G3 = session(8, 6);
const tStep = (id: string, o: { tries?: number; timescale?: TestRecord['direction']['timescale']; market?: string; retrospective?: boolean; from?: string; to?: string; strategies?: string[] } = {}): Step => ({
  kind: 'test',
  record: {
    ...testRecord({ id, info: 'session-breakout', timescale: o.timescale ?? 'hour', market: o.market ?? 'fx-a', from: o.from ?? '2005-01-01', to: o.to ?? '2006-12-31', tries: o.tries, strategies: o.strategies ?? [GID], retrospective: o.retrospective, judge: false }),
    plan: o.retrospective ? null : 'x',
  },
});
const sStep = (g: Genome | null): Step => ({ kind: 'other', record: strategyRecord(g) });
const rStep = (id: string, test: string, outcome: ResultRecord['outcome'], reasons: ReasonCode[] = [], border = false, t: number | null = null): Step => ({
  kind: 'other',
  record: { kind: 'result', id, at: '2020-06-01', test, outcome, reasons, border, metrics: { trades: 40, beforeCosts: { meanR: null, t: null }, afterCosts: { meanR: null, t }, minDetectableR: null }, note: null },
});
const cStep = (id: string, corrects: string): Step => ({ kind: 'other', record: { kind: 'correction', id, at: '2020-06-01', corrects, note: 'Withdrawn.' } });

function twinsOf(steps: readonly Step[]): Twins {
  let tw: Twins = { practice: parsed(''), research: parsed('') };
  for (const s of steps) tw = push(tw, s);
  expect(tw.practice.records).toHaveLength(steps.length);
  return tw;
}

/** Writes the plan with `data` into both twins (same ID, practice on invented prices), or returns the refusal. */
function writeBoth(tw: Twins, id: string, data: { from: string; to: string }): Twins | string {
  const pp = generate(tw.practice, 'practice').plans.find((p) => p.id === id)!;
  const rp = generate(tw.research).plans.find((p) => p.id === id)!;
  const d = { source: 'invented', ...data, judge: { targetMilliR: 200, testFrom: dateOf(days(data.from) + 365), inputSha256: 'b'.repeat(64) } };
  const a = planRecords(tw.practice, pp, d, '2020-06-01');
  const b = planRecords(tw.research, rp, d, '2020-06-01');
  expect(a).toEqual(b.ok ? { ok: true, records: expect.anything() } : b);
  if (!a.ok || !b.ok) return a.ok ? 'ok' : a.kind === 'data' ? a.rule : a.error.code;
  expect(a.records.map(normalRecord)).toEqual(b.records.map(normalRecord));
  let out = tw;
  for (let i = 0; i < a.records.length; i++) out = { practice: withRecord(out.practice, a.records[i]), research: withRecord(out.research, b.records[i]) };
  return out;
}

const only = (tw: Twins) => {
  const g = compare(tw).practice;
  const d = g.directions.find((x) => x.direction.market === 'fx-a' && x.direction.timescale === 'hour')!;
  return { status: statusText(d, 'practice'), lesson: d.lesson, source: d.source, outcomes: d.outcomes.map((o) => (o.plan === null ? `${o.action}: ${o.drop}` : `${o.action}: plan`)), plans: g.plans };
};

describe('practice: the seven lessons and the other states', () => {
  const cases: [string, Step[], string, string[]][] = [
    ['measurement error', [rStep('r-1', 't-1', 'failed', ['measurement-error'])], 'repair the measurement', []],
    ['selection luck', [rStep('r-1', 't-1', 'failed', ['selection-luck'])], 'closed: chosen by luck', []],
    ['selection luck at the border', [rStep('r-1', 't-1', 'failed', ['selection-luck'], true)], 'parked: chosen by luck', []],
    ['too little evidence', [rStep('r-1', 't-1', 'failed', ['too-little-evidence'])], 'active', ['more-data: plan']],
    ['no signal', [rStep('r-1', 't-1', 'failed', ['no-signal-before-costs'])], 'closed: no signal before costs', []],
    ['no signal at the border', [rStep('r-1', 't-1', 'failed', ['no-signal-before-costs'], true)], 'parked: no signal before costs', []],
    ['signal below the costs', [rStep('r-1', 't-1', 'failed', ['signal-below-costs'])], 'active', ['wider: plan', 'longer: plan']],
    ['not persistent', [rStep('r-1', 't-1', 'failed', ['not-persistent'])], 'active', ['other-period: plan']],
    ['real but thin', [rStep('r-1', 't-1', 'failed', ['real-but-thin'])], 'active', ['wider: plan']],
    ['passed', [rStep('r-1', 't-1', 'passed')], 'passed on invented prices: that says nothing about a real market', []],
    ['waiting', [], 'waiting for a result', []],
    ['aborted', [rStep('r-1', 't-1', 'aborted')], 'no lesson yet', []],
  ];
  for (const [name, after, status, outcomes] of cases) {
    it(`${name}: ${status}`, () => {
      const s = only(twinsOf([sStep(G), tStep('t-1'), ...after]));
      expect([s.status, s.outcomes]).toEqual([status, outcomes]);
    });
  }

  it('a retrospective test without a signal parks the direction but never closes it', () => {
    const s = only(twinsOf([sStep(G), tStep('t-1', { retrospective: true }), rStep('r-1', 't-1', 'failed', ['no-signal-before-costs'])]));
    expect(s.status).toBe('parked: no signal before costs');
  });

  it('the last plan of a direction fits the budget of 90 tries exactly, one more is over it, and 90 tries close it', () => {
    const steps = (tries: number) => [sStep(G), sStep(G2), sStep(G3), tStep('t-1', { tries, strategies: [GID, genomeFingerprint(G2), genomeFingerprint(G3)] }), rStep('r-1', 't-1', 'failed', ['signal-below-costs'])];
    expect(only(twinsOf(steps(87))).outcomes).toEqual(['wider: plan', 'longer: plan']);
    expect(only(twinsOf(steps(87))).plans[0].triesAfter).toBe(MAX_TRIES);
    expect(only(twinsOf(steps(88))).outcomes).toEqual(['wider: over-budget', 'longer: plan']);
    expect(only(twinsOf(steps(90))).status).toBe('closed: no tries left');
  });

  it('widens only while stop or target can still grow, and drops a plan without variants', () => {
    const wide = session(9, 4, 4, 8);
    const s = only(twinsOf([sStep(wide), tStep('t-1', { strategies: [genomeFingerprint(wide)] }), rStep('r-1', 't-1', 'failed', ['real-but-thin'])]));
    expect(s.outcomes).toEqual(['wider: no-variants']);
    const half = session(9, 4, 4, 6);
    const h = only(twinsOf([sStep(half), tStep('t-1', { strategies: [genomeFingerprint(half)] }), rStep('r-1', 't-1', 'failed', ['real-but-thin'])]));
    expect(h.plans[0].region).toBe('hours 4, open 9, slAtr 4, tpAtr 8');
    expect(only(twinsOf([sStep(null), tStep('t-1', { strategies: ['hand-rule'] }), rStep('r-1', 't-1', 'failed', ['real-but-thin'])])).outcomes).toEqual(['wider: no-genomes']);
  });

  it('ranks the plans the same way: later lesson first', () => {
    const tw = twinsOf([sStep(G), tStep('t-1'), rStep('r-1', 't-1', 'failed', ['too-little-evidence'], false, 3), tStep('t-2', { market: 'fx-b' }), rStep('r-2', 't-2', 'failed', ['real-but-thin'], false, 1)]);
    expect(compare(tw).practice.plans.map((p) => [p.source, p.action])).toEqual([['t-2', 'wider'], ['t-1', 'more-data']]);
  });

  it('never offers a written plan again, after its withdrawal or an aborted run', () => {
    const base = twinsOf([sStep(G), tStep('t-1'), rStep('r-1', 't-1', 'failed', ['too-little-evidence'])]);
    const id = only(base).plans[0].id;
    expect(id).toBe(planId('t-1', 'more-data', { info: 'session-breakout', timescale: 'hour', market: 'fx-a' }));
    const written = writeBoth(base, id, { from: '2007-01-01', to: '2009-12-31' }) as Twins;
    expect(only(written).status).toBe('waiting for a result');
    expect(only(push(written, cStep('c-1', id))).outcomes).toEqual(['more-data: already-written']);
    expect(only(push(written, rStep('r-2', id, 'aborted'))).outcomes).toEqual(['more-data: already-written']);
    // A test entered by hand under the plan's ID counts as written as well.
    const hand = twinsOf([sStep(G), tStep('t-1'), rStep('r-1', 't-1', 'failed', ['too-little-evidence']), tStep(id, { market: 'fx-c', from: '2012-01-01', to: '2013-12-31' }), rStep('r-3', id, 'passed')]);
    expect(only(hand).outcomes).toEqual(['more-data: already-written']);
  });
});

describe('practice: periods', () => {
  const steps = [
    sStep(G),
    tStep('t-1'),
    rStep('r-1', 't-1', 'failed', ['too-little-evidence']),
    // An earlier test of the same strategy and market on another timescale, withdrawn and without a result.
    tStep('t-day', { timescale: 'day', from: '2009-01-01', to: '2010-06-30' }),
    cStep('c-day', 't-day'),
    // Another market never blocks.
    tStep('t-other', { market: 'fx-b', from: '2007-01-01', to: '2012-12-31' }),
  ];
  const tw = twinsOf(steps);
  const id = only(tw).plans[0].id;

  it('may not overlap an earlier test of the same kind of prices, strategy and market, boundary days included', () => {
    expect(writeBoth(tw, id, { from: '2006-12-31', to: '2008-12-31' })).toBe('overlaps-source');
    expect(writeBoth(tw, id, { from: '2007-01-01', to: '2009-01-01' })).toBe('overlaps-source');
    expect(writeBoth(tw, id, { from: '2010-06-30', to: '2012-12-31' })).toBe('overlaps-source');
    expect(writeBoth(tw, id, { from: '2007-01-01', to: '2008-12-31' })).not.toBeTypeOf('string');
    expect(writeBoth(tw, id, { from: '2010-07-01', to: '2012-12-31' })).not.toBeTypeOf('string');
  });

  it('must be strictly longer for more data, hourly, and end by the last cycle day', () => {
    expect(writeBoth(tw, id, { from: '2007-01-01', to: '2008-12-30' })).toBe('not-longer');
    expect(writeBoth(tw, id, { from: '2010-07-01', to: '2019-01-01' })).toBe('after-limit');
    expect(writeBoth(tw, id, { from: '2016-12-31', to: LAST_CYCLE_DAY })).not.toBeTypeOf('string');
    const longer = twinsOf([sStep(G), tStep('t-1'), rStep('r-1', 't-1', 'failed', ['signal-below-costs'])]);
    const plan = only(longer).plans.find((p) => p.action === 'longer')!;
    expect(writeBoth(longer, plan.id, { from: '2007-01-01', to: '2008-12-31' })).toBe('not-hour');
  });

  it('a test on the other kind of prices never blocks a period', () => {
    const m = parsed(
      [...steps.map((s) => materialize(s, 'practice')), materialize(tStep('t-real', { from: '2007-01-01', to: '2010-12-31' }), 'real'), materialize(rStep('r-real', 't-real', 'failed', ['real-but-thin']), 'real')]
        .map((r) => serializeRecord(r) + '\n')
        .join(''),
    );
    expect(practiceOnly(m)).toBe(false);
    const plan = generate(m, 'practice').plans.find((p) => p.id === id)!;
    const made = planRecords(m, plan, { source: 'invented', from: '2007-01-01', to: '2008-12-31', judge: { targetMilliR: 200, testFrom: '2008-01-01', inputSha256: 'c'.repeat(64) } }, '2020-08-01');
    expect(made.ok && (made.records[0] as TestRecord).data).toEqual({ synthetic: true, source: 'invented', from: '2007-01-01', to: '2008-12-31', unseen: false });
  });
});

describe('practice and research stay apart', () => {
  it('each learns only from its own kind of prices in a mixed memory', () => {
    const m = parsed(
      [
        strategyRecord(G),
        materialize(tStep('t-real', { market: 'fx-r' }), 'real'),
        materialize(rStep('r-real', 't-real', 'failed', ['real-but-thin']), 'real'),
        materialize(tStep('t-inv', { market: 'fx-i' }), 'practice'),
        materialize(rStep('r-inv', 't-inv', 'failed', ['too-little-evidence']), 'practice'),
      ]
        .map((r) => serializeRecord(r) + '\n')
        .join(''),
    );
    expect(practiceOnly(m)).toBe(false);
    const research = generate(m);
    const practice = generate(m, 'practice');
    expect(research.plans.map((p) => p.source)).toEqual(['t-real']);
    expect(practice.plans.map((p) => p.source)).toEqual(['t-inv']);
    expect(research.plans[0].planText).toContain('Data: real prices, not unseen,');
    expect(research.directions.find((d) => d.direction.market === 'fx-i')!.status).toBe('no-lesson');
    expect(practice.directions.find((d) => d.direction.market === 'fx-r')!.status).toBe('no-lesson');
    const made = planRecords(m, research.plans[0], { source: 'x', from: '2007-01-01', to: '2008-12-31', judge: { targetMilliR: 200, testFrom: '2008-01-01', inputSha256: 'c'.repeat(64) } }, '2020-08-01');
    expect(made.ok && (made.records[made.records.length - 1] as TestRecord).data.synthetic).toBe(false);
    expect(practiceOnly(parsed(''))).toBe(true);
  });

  it('keeps the research report and status texts', () => {
    const tw = twinsOf([sStep(G), tStep('t-1'), rStep('r-1', 't-1', 'passed')]);
    const text = renderPlans(generate(tw.research));
    expect(text.startsWith('# Next test plans\n\n- directions: 1\n')).toBe(true);
    expect(text).toContain("| passed: an unseen-data test is the owner's decision |");
    expect(text).toContain(`- ${RULES[0]}\n`);
    expect(statusText({ status: 'confirm', why: null })).toBe("passed: an unseen-data test is the owner's decision");
    const practice = renderPlans(generate(tw.practice, 'practice'), 'practice');
    expect(practice.startsWith('# Next practice plans\n\n- prices: invented; nothing here says anything about a real market\n- directions: 1\n')).toBe(true);
    expect(practice).toContain('\n- Lessons come only from tests on invented prices; a memory that holds a test on real prices or on unseen data is refused.\n');
  });
});

// ---------------------------------------------------------------------------
// The practice commands
// ---------------------------------------------------------------------------

const NOT_CANONICAL = 'practice needs a memory file as the add command writes it\n';
const NOT_PRACTICE = 'practice needs a memory file with tests on invented prices only, and none on unseen data\n';
const text = (records: readonly MemoryRecord[]) => records.map((r) => serializeRecord(r) + '\n').join('');
const PRACTICE_RECORDS = [sStep(G), tStep('t-1'), rStep('r-1', 't-1', 'failed', ['too-little-evidence'])].map((s) => materialize(s, 'practice'));
const DATA = JSON.stringify({ source: 'invented', from: '2007-01-01', to: '2008-12-31', judge: { targetMilliR: 200, testFrom: '2008-01-01', inputSha256: 'd'.repeat(64) } });

describe('practice commands', () => {
  it('prints the usage with the practice lines', async () => {
    const usage = await gen();
    expect(usage.code).toBe(2);
    expect(usage.out).toBe('');
    expect(usage.err).toBe(
      [
        'Usage:',
        '  show MEMORY_FILE',
        '      print the ranked next test plans of a valid research memory file as Markdown',
        '  write MEMORY_FILE PLAN_ID DATA_FILE DATE',
        '      append the records of plan PLAN_ID (its new strategies, then its test) to the memory file; DATA_FILE holds one',
        '      JSON object {"source", "from", "to", "judge"} with the data the test will use and its judge',
        '      {"targetMilliR", "testFrom", "inputSha256"}, DATE (YYYY-MM-DD) is the date of the records',
        '  practice MEMORY_FILE',
        '      print the ranked next practice plans of a memory file that holds tests on invented prices only, none on unseen',
        '      data, spelled exactly as the add command of src/memory/cli.ts writes it',
        '  practice-write MEMORY_FILE PLAN_ID DATA_FILE DATE',
        '      append the records of practice plan PLAN_ID to such a memory file, as write does; its test is on invented prices',
        'Only an hourly plan whose data ends on or before 2018-12-31 can be written.',
        'Writing a plan counts its tries at once: they count from the moment write appends the plan records, also if the',
        'test never runs. Running the test remains a separate decision.',
        'One writer at a time is assumed: never run two write commands, or any other writer, on the same memory file at once.',
        'Build and run it with:',
        '  npx vite build --ssr src/generate/cli.ts --outDir <folder outside the checkout>',
        '  node <folder>/cli.js <command> ...',
        '',
      ].join('\n'),
    );
    for (const args of [['practice'], ['practice', 'a', 'b'], ['practice-write', 'a', 'b', 'c'], ['practice-write', 'a', 'b', 'c', 'd', 'e']]) expect(await gen(...args)).toEqual({ code: 2, out: '', err: usage.err });
  });

  it('prints the practice report and writes a practice plan with the same ID as research would', async () => {
    const file = put('m.jsonl', text(PRACTICE_RECORDS));
    const shown = await gen('practice', file);
    const m = parsed(text(PRACTICE_RECORDS));
    expect(shown).toEqual({ code: 0, out: renderPlans(generate(m, 'practice'), 'practice'), err: '' });
    const id = generate(m, 'practice').plans[0].id;
    // write knows no practice plan; practice-write writes it on invented prices.
    expect(await gen('write', file, id, put('d.json', DATA), '2020-08-01')).toEqual({ code: 1, out: '', err: 'no such plan\n' });
    expect(await gen('practice-write', file, id, put('d.json', DATA), '2020-08-01')).toEqual({ code: 0, out: `added ${id} (records: 1)\n`, err: '' });
    const after = parsed(readFileSync(file, 'utf8'));
    const t = after.byId.get(id) as TestRecord;
    expect([t.data.synthetic, t.data.unseen, t.plan!.includes(`Data: ${PRACTICE_WORDS}, not unseen,`)]).toEqual([true, false, true]);

    const realRecords = [sStep(G), tStep('t-1'), rStep('r-1', 't-1', 'failed', ['too-little-evidence'])].map((s) => materialize(s, 'real'));
    const real = put('r.jsonl', text(realRecords));
    expect(await gen('write', real, id, put('d.json', DATA), '2020-08-01')).toEqual({ code: 0, out: `added ${id} (records: 1)\n`, err: '' });
    const r = parsed(readFileSync(real, 'utf8'));
    expect(r.records.map(normalRecord)).toEqual(after.records.map(normalRecord));
    expect((r.byId.get(id) as TestRecord).data.synthetic).toBe(false);
  });

  it('refuses a memory with a test on real prices or on unseen data, withdrawn ones included, and leaves it as it was', async () => {
    const real = { ...(PRACTICE_RECORDS[1] as TestRecord), id: 't-real', data: { ...(PRACTICE_RECORDS[1] as TestRecord).data, synthetic: false } };
    const unseen = { ...(PRACTICE_RECORDS[1] as TestRecord), id: 't-unseen', data: { ...(PRACTICE_RECORDS[1] as TestRecord).data, unseen: true } };
    const withdrawn = [real, { kind: 'correction', id: 'c-real', at: '2020-07-01', corrects: 't-real', note: 'Withdrawn.' } as MemoryRecord];
    for (const extra of [[real], [unseen], withdrawn]) {
      const content = text([...PRACTICE_RECORDS, ...extra]);
      const file = put('m.jsonl', content);
      const id = generate(parsed(content), 'practice').plans[0]?.id ?? 'plan-0000000000000000';
      expect(await gen('practice', file)).toEqual({ code: 1, out: '', err: NOT_PRACTICE });
      // Refused before the plan lookup and before the data file is read: neither exists here.
      expect(await gen('practice-write', file, 'no-such-plan', path('missing.json'), '2020-08-01')).toEqual({ code: 1, out: '', err: NOT_PRACTICE });
      expect(await gen('practice-write', file, id, put('d.json', DATA), '2020-08-01')).toEqual({ code: 1, out: '', err: NOT_PRACTICE });
      expect(readFileSync(file, 'utf8')).toBe(content);
      // Research still reads it as before.
      expect((await gen('show', file)).code).toBe(0);
    }
  });

  it('refuses first the line errors, then a spelling other than that of add, then the kind of tests', async () => {
    const realText = text([...PRACTICE_RECORDS, { ...(PRACTICE_RECORDS[1] as TestRecord), id: 't-real', data: { ...(PRACTICE_RECORDS[1] as TestRecord).data, synthetic: false } }]);
    const canonical = text(PRACTICE_RECORDS);
    const spaced = realText.replace('{"kind":"test"', '{ "kind":"test"');
    // Each with the exact refusal of practice; research show refuses only the malformed ones, with the same lines.
    const variants: [string, string, string][] = [
      ['malformed line', spaced + '{not json\n', 'line 5: not-json\n'],
      ['malformed only', canonical + 'x\n', 'line 4: not-json\n'],
      ['malformed, no final newline', canonical + realText.split('\n')[3], 'line 4: no-final-newline\n'],
      ['whitespace', spaced, NOT_CANONICAL],
      ['whitespace, invented only', canonical.replace('{"kind":"test"', '{ "kind":"test"'), NOT_CANONICAL],
      ['trailing space', canonical.replace('\n', ' \n'), NOT_CANONICAL],
      ['CRLF', canonical.split('\n').join('\r\n'), NOT_CANONICAL],
      ['CRLF with a real test', realText.split('\n').join('\r\n'), NOT_CANONICAL],
      ['duplicate key', canonical.replace('{"kind":"test","id":"t-1"', '{"kind":"test","id":"t-x","id":"t-1"'), NOT_CANONICAL],
      ['escaped key', canonical.replace('"kind":"test"', '"\\u006bind":"test"'), NOT_CANONICAL],
      ['real test', realText, NOT_PRACTICE],
    ];
    for (const [name, content, expected] of variants) {
      const file = put('m.jsonl', content);
      const show = await gen('show', file);
      const malformed = expected.startsWith('line ');
      expect([name, show.code, show.err]).toEqual([name, malformed ? 1 : 0, malformed ? expected : '']);
      for (const args of [['practice', file], ['practice-write', file, 'no-such-plan', path('missing.json'), '2020-08-01']]) {
        expect([name, await gen(...args)]).toEqual([name, { code: 1, out: '', err: expected }]);
      }
      expect(readFileSync(file, 'utf8')).toBe(content);
    }
    // The ones research accepts are refused for their spelling, before the kind of tests.
    expect((await gen('practice', put('m.jsonl', spaced))).err).toBe(NOT_CANONICAL);
    expect((await gen('show', put('m.jsonl', spaced))).code).toBe(0);
    expect((await gen('practice', put('m.jsonl', spaced + '{not json\n'))).err).toBe('line 5: not-json\n');
  });

  it('accepts an empty memory file', async () => {
    const shown = await gen('practice', put('m.jsonl', ''));
    expect(shown.code).toBe(0);
    expect(shown.out).toContain('- directions: 0\n- plans: 0\n');
  });
});

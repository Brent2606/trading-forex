import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { luckBar } from '../src/core/evidence';
import { describeGenome, normalize, type Genome } from '../src/core/genome';
import { comparePlans, generate, planRecords, type Plan } from '../src/generate/plans';
import { genomeFingerprint } from '../src/memory/fingerprint';
import { parseMemory, serializeRecord } from '../src/memory/store';
import type { CorrectionRecord, Direction, Memory, MemoryRecord, ReasonCode, ResultRecord, StrategyRecord, TestRecord, Timescale } from '../src/memory/types';

const g1: Genome = { strategy: 'ema-cross', params: { fast: 10, slow: 50 }, slAtr: 2, tpAtr: 3, trend: 0, exitOnOpposite: true, sessions: 31, vol: 0 };
const g1Wide: Genome = { strategy: 'ema-cross', params: { fast: 10, slow: 50 }, slAtr: 3, tpAtr: 4.5, trend: 0, exitOnOpposite: true, sessions: 31, vol: 0 };
const ID1 = genomeFingerprint(g1);
const ID1_WIDE = genomeFingerprint(g1Wide);
const HOUR: Direction = { info: 'ema-cross', timescale: 'hour', market: 'fx-12' };

/** A plan ID computed here, independently of the generator. */
const planIdOf = (source: string, action: string, d: Direction) =>
  'plan-' + createHash('sha256').update(`${source}|${action}|${d.info}|${d.timescale}|${d.market}`, 'utf8').digest('hex').slice(0, 16);

/** An ema-cross genome, normalized so that its fingerprint matches its normalized form. */
const ema = (fast: number, slow = 50, slAtr = 2, tpAtr = 3): Genome => normalize({ strategy: 'ema-cross', params: { fast, slow }, slAtr, tpAtr, trend: 0, exitOnOpposite: true, sessions: 31, vol: 0 });

const strategy = (g: Genome | null, id = g === null ? 'rule-null' : genomeFingerprint(g), at = '2020-01-01'): StrategyRecord => ({
  kind: 'strategy',
  id,
  at,
  name: 'A rule with a name',
  family: g === null ? 'hand' : g.strategy,
  genome: g,
});

interface TestOptions {
  dir?: Partial<Direction>;
  tries?: number;
  from?: string;
  to?: string;
  synthetic?: boolean;
  unseen?: boolean;
  strategies?: string[];
}

function test(id: string, o: TestOptions = {}): TestRecord {
  return {
    kind: 'test',
    id,
    at: '2020-01-01',
    question: 'Does it work?',
    retrospective: true,
    plan: null,
    direction: { ...HOUR, ...o.dir },
    data: { synthetic: o.synthetic ?? false, source: 'fixture', from: o.from ?? '2010-01-01', to: o.to ?? '2015-12-31', unseen: o.unseen ?? false },
    tries: o.tries ?? 1,
    strategies: o.strategies ?? [ID1],
    code: null,
  };
}

const fail = (id: string, testId: string, reason: ReasonCode, t: number | null = -1.5): ResultRecord => ({
  kind: 'result',
  id,
  at: '2020-01-02',
  test: testId,
  outcome: 'failed',
  reasons: [reason],
  border: false,
  metrics: { trades: 40, beforeCosts: { meanR: 0.05, t: 0.5 }, afterCosts: { meanR: -0.1, t }, minDetectableR: null },
  note: null,
});

const correction = (id: string, corrects: string): CorrectionRecord => ({ kind: 'correction', id, at: '2020-01-03', corrects, note: 'Withdrawn.' });

function memory(records: MemoryRecord[]): Memory {
  const parsed = parseMemory(records.map((r) => serializeRecord(r) + '\n').join(''));
  if (!parsed.ok) throw new Error(`fixture: ${JSON.stringify(parsed.errors)}`);
  return parsed.memory;
}

const WORKED: MemoryRecord[] = [strategy(g1), test('t-ema-hour'), fail('r-ema-hour', 't-ema-hour', 'signal-below-costs')];
const WIDER_ID = 'plan-d19a57b892f21e3f';
const LONGER_ID = 'plan-cc1a97a97fbaed12';

/** One source test with `genomes` (strategy records first), one lesson; returns the generation. */
function single(lesson: ReasonCode, strategies: MemoryRecord[], ids: string[], o: TestOptions = {}, after: MemoryRecord[] = []) {
  return generate(memory([...strategies, test('t-src', { ...o, strategies: ids }), fail('r-src', 't-src', lesson), ...after]));
}

const outcomesOf = (gen: ReturnType<typeof generate>) => gen.directions.flatMap((d) => d.outcomes.map((o) => [o.action, o.drop ?? 'plan']));

describe('generate plans: the worked example', () => {
  const gen = generate(memory(WORKED));

  it('has the expected identifiers, computed independently', () => {
    expect(planIdOf('t-ema-hour', 'wider', HOUR)).toBe(WIDER_ID);
    expect(planIdOf('t-ema-hour', 'longer', { ...HOUR, timescale: '4-hour' })).toBe(LONGER_ID);
    expect(gen.plans.map((p) => p.id)).toEqual([WIDER_ID, LONGER_ID]);
  });

  it('makes the direction active with both plans as its outcomes', () => {
    expect(gen.directions).toEqual([
      {
        direction: HOUR,
        tests: 1,
        tries: 1,
        bar: luckBar(1),
        lesson: 'signal-below-costs',
        source: 't-ema-hour',
        sourceT: -1.5,
        status: 'active',
        why: null,
        outcomes: [
          { action: 'wider', plan: WIDER_ID, drop: null },
          { action: 'longer', plan: LONGER_ID, drop: null },
        ],
      },
    ]);
  });

  it('builds the wider plan field by field', () => {
    const hypothesis = 'With stop and target 1.5 times wider, the costs are a smaller share of R, so a signal smaller than the costs may clear them.';
    const planText =
      `Plan ${WIDER_ID} (targeted generation v1). Action: wider. Lesson: Signal smaller than the costs in test t-ema-hour (ema-cross / hour / fx-12). ` +
      `Hypothesis: ${hypothesis} Variants fixed before the run (1): ${ID1_WIDE}. Region: fast 10, slow 50, slAtr 3, tpAtr 4.5. ` +
      'Data: real prices, not unseen, not overlapping 2010-01-01 to 2015-12-31. Judge with tries = 2 (luck bar 1.18).';
    const expected: Plan = {
      id: WIDER_ID,
      action: 'wider',
      lesson: 'signal-below-costs',
      source: 't-ema-hour',
      sourceT: -1.5,
      sourceData: { from: '2010-01-01', to: '2015-12-31' },
      from: HOUR,
      direction: HOUR,
      variants: [{ id: ID1_WIDE, genome: g1Wide, isNew: true }],
      region: 'fast 10, slow 50, slAtr 3, tpAtr 4.5',
      triesBefore: 1,
      triesAfter: 2,
      barAfter: luckBar(2),
      longerThanDays: null,
      hypothesis,
      question: 'Do these ema-cross rules, with stop and target 1.5 times wider, pass after costs on hour data of fx-12?',
      planText,
    };
    expect(gen.plans[0]).toEqual(expected);
    expect(gen.plans[0].barAfter.toFixed(2)).toBe('1.18');
    expect(ID1_WIDE).not.toBe(ID1);
  });

  it('builds the longer plan field by field', () => {
    const fourHour: Direction = { ...HOUR, timescale: '4-hour' };
    const hypothesis = 'On longer bars the same rules make fewer and larger trades, so the costs are a smaller share of R.';
    expect(gen.plans[1]).toEqual({
      id: LONGER_ID,
      action: 'longer',
      lesson: 'signal-below-costs',
      source: 't-ema-hour',
      sourceT: -1.5,
      sourceData: { from: '2010-01-01', to: '2015-12-31' },
      from: HOUR,
      direction: fourHour,
      variants: [{ id: ID1, genome: g1, isNew: false }],
      region: 'fast 10, slow 50, slAtr 2, tpAtr 3',
      triesBefore: 0,
      triesAfter: 1,
      barAfter: luckBar(1),
      longerThanDays: null,
      hypothesis,
      question: 'Do these ema-cross rules pass after costs on 4-hour data of fx-12?',
      planText:
        `Plan ${LONGER_ID} (targeted generation v1). Action: longer. Lesson: Signal smaller than the costs in test t-ema-hour (ema-cross / hour / fx-12). ` +
        `Hypothesis: ${hypothesis} Variants fixed before the run (1): ${ID1}. Region: fast 10, slow 50, slAtr 2, tpAtr 3. ` +
        'Data: real prices, not unseen, not overlapping 2010-01-01 to 2015-12-31. Judge with tries = 1 (luck bar 1.18).',
    });
  });

  it('is deterministic and leaves the memory as it was', () => {
    const m = memory(WORKED);
    const before = JSON.stringify(m.records);
    const ids = [...m.byId.keys()];
    const first = generate(m);
    const second = generate(m);
    expect(second).toEqual(first);
    expect(JSON.stringify(m.records)).toBe(before);
    expect([...m.byId.keys()]).toEqual(ids);
    expect(m.withdrawn.size).toBe(0);
  });
});

describe('generate plans: the other lessons', () => {
  it('more-data asks for a longer period and counts the days', () => {
    const gen = single('too-little-evidence', [strategy(g1)], [ID1], { from: '2012-01-01', to: '2012-12-31' });
    expect(gen.plans).toHaveLength(1);
    const p = gen.plans[0];
    expect([p.action, p.lesson, p.longerThanDays, p.direction]).toEqual(['more-data', 'too-little-evidence', 365, HOUR]);
    expect(p.variants).toEqual([{ id: ID1, genome: g1, isNew: false }]);
    expect(p.hypothesis).toBe('The earlier test had too little evidence; a longer period gives more trades to judge by.');
    expect(p.question).toBe('Do these ema-cross rules pass after costs on hour data of fx-12, over a longer period?');
    expect(p.planText).toContain('Lesson: Too little evidence in test t-src (ema-cross / hour / fx-12).');
    expect(p.planText).toContain('not overlapping 2012-01-01 to 2012-12-31, longer than 365 days. Judge with tries = 2 (luck bar 1.18).');
  });

  it('other-period asks for another period', () => {
    const gen = single('not-persistent', [strategy(g1)], [ID1]);
    const p = gen.plans[0];
    expect([p.action, p.longerThanDays, p.triesBefore, p.triesAfter]).toEqual(['other-period', null, 1, 2]);
    expect(p.hypothesis).toBe('The result faded in the second half of the earlier test; another period shows whether it was real.');
    expect(p.question).toBe('Do these ema-cross rules pass after costs on hour data of fx-12, in another period?');
    expect(p.planText).toContain('not overlapping 2010-01-01 to 2015-12-31. Judge');
  });

  it('real-but-thin only widens', () => {
    expect(outcomesOf(single('real-but-thin', [strategy(g1)], [ID1]))).toEqual([['wider', 'plan']]);
  });

  it('gives inactive directions no outcomes', () => {
    for (const lesson of ['measurement-error', 'no-signal-before-costs', 'selection-luck'] as const) {
      const gen = single(lesson, [strategy(g1)], [ID1]);
      expect(gen.plans).toEqual([]);
      expect(gen.directions[0].outcomes).toEqual([]);
    }
    const waiting = generate(memory([...WORKED, test('t-open')]));
    expect(waiting.directions[0].status).toBe('waiting');
    expect(waiting.directions[0].outcomes).toEqual([]);
    expect(waiting.plans).toEqual([]);
  });
});

describe('generate plans: source genomes', () => {
  it('takes the first eight eligible genomes in the order of the test', () => {
    const genomes = Array.from({ length: 10 }, (_, i) => ema(10 + i));
    const ids = genomes.map(genomeFingerprint).reverse();
    const gen = single('real-but-thin', genomes.map((g) => strategy(g)), ids);
    const p = gen.plans[0];
    expect(p.variants.map((v) => v.genome.params.fast)).toEqual([19, 18, 17, 16, 15, 14, 13, 12]);
    expect(p.variants.every((v) => v.isNew && v.genome.slAtr === 3 && v.genome.tpAtr === 4.5)).toBe(true);
    expect(p.region).toBe('fast 12..19, slow 50, slAtr 3, tpAtr 4.5');
    expect([p.triesBefore, p.triesAfter]).toEqual([1, 9]);
  });

  it('skips withdrawn, genome-less and other-family strategies before the cap', () => {
    const withdrawn = ema(5);
    const rsi = normalize({ strategy: 'rsi-revert', params: { period: 14, lower: 30, upper: 70 }, slAtr: 2, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: 31, vol: 0 });
    const good = Array.from({ length: 9 }, (_, i) => ema(20 + i));
    const ids = [genomeFingerprint(withdrawn), 'rule-null', genomeFingerprint(rsi), ...good.map(genomeFingerprint)];
    const gen = single('signal-below-costs', [strategy(withdrawn), strategy(null), strategy(rsi), ...good.map((g) => strategy(g))], ids, {}, [correction('c-withdrawn', genomeFingerprint(withdrawn))]);
    const wider = gen.plans.find((p) => p.action === 'wider')!;
    const longer = gen.plans.find((p) => p.action === 'longer')!;
    expect(wider.variants.map((v) => v.genome.params.fast)).toEqual([20, 21, 22, 23, 24, 25, 26, 27]);
    expect(longer.variants.map((v) => v.id)).toEqual(good.slice(0, 8).map(genomeFingerprint));
    expect(longer.variants.every((v) => !v.isNew)).toBe(true);
  });

  it('drops both actions with no-genomes when no source is eligible', () => {
    const rsi = normalize({ strategy: 'rsi-revert', params: { period: 14, lower: 30, upper: 70 }, slAtr: 2, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: 31, vol: 0 });
    expect(outcomesOf(single('signal-below-costs', [strategy(null), strategy(rsi)], ['rule-null', genomeFingerprint(rsi)]))).toEqual([
      ['wider', 'no-genomes'],
      ['longer', 'no-genomes'],
    ]);
    expect(outcomesOf(single('signal-below-costs', [], []))).toEqual([
      ['wider', 'no-genomes'],
      ['longer', 'no-genomes'],
    ]);
  });

  it('clamps a widened stop to 4 and target to 8, and keeps a zero target', () => {
    const a = ema(10, 50, 3, 6);
    const b = ema(11, 50, 2, 0);
    const gen = single('real-but-thin', [strategy(a), strategy(b)], [genomeFingerprint(a), genomeFingerprint(b)]);
    expect(gen.plans[0].variants.map((v) => [v.genome.slAtr, v.genome.tpAtr])).toEqual([
      [4, 8],
      [3, 0],
    ]);
    expect(gen.plans[0].region).toBe('fast 10..11, slow 50, slAtr 3..4, tpAtr 0..8');
  });

  it('leaves out a genome that normalize would change, and one already at 4 and 8', () => {
    const raw: Genome = { strategy: 'ema-cross', params: { fast: 2, slow: 4 }, slAtr: 2, tpAtr: 3, trend: 0, exitOnOpposite: true, sessions: 31, vol: 0 };
    const top = ema(10, 50, 4, 8);
    const kept = ema(12);
    const gen = single('real-but-thin', [strategy(raw), strategy(top), strategy(kept)], [genomeFingerprint(raw), genomeFingerprint(top), genomeFingerprint(kept)]);
    expect(gen.plans[0].variants.map((v) => v.genome.params.fast)).toEqual([12]);
    expect(outcomesOf(single('real-but-thin', [strategy(raw), strategy(top)], [genomeFingerprint(raw), genomeFingerprint(top)]))).toEqual([['wider', 'no-variants']]);
  });

  it('keeps the recorded genome as it is for the other actions', () => {
    const raw: Genome = { strategy: 'ema-cross', params: { fast: 2, slow: 4 }, slAtr: 2, tpAtr: 3, trend: 0, exitOnOpposite: true, sessions: 31, vol: 0 };
    const gen = single('signal-below-costs', [strategy(raw)], [genomeFingerprint(raw)]);
    expect(outcomesOf(gen)).toEqual([
      ['wider', 'no-variants'],
      ['longer', 'plan'],
    ]);
    expect(gen.plans[0].variants).toEqual([{ id: genomeFingerprint(raw), genome: raw, isNew: false }]);
  });

  it('keeps the first of genomes that widen to the same one', () => {
    const a = ema(10, 50, 3.5, 7);
    const b = ema(10, 50, 3, 6);
    expect(genomeFingerprint(a)).not.toBe(genomeFingerprint(b));
    const gen = single('real-but-thin', [strategy(a), strategy(b)], [genomeFingerprint(a), genomeFingerprint(b)]);
    expect(gen.plans[0].variants).toEqual([{ id: genomeFingerprint({ ...a, slAtr: 4, tpAtr: 8 }), genome: { ...a, slAtr: 4, tpAtr: 8 }, isNew: true }]);
  });

  it('reuses a counted strategy that already holds the widened genome', () => {
    const gen = single('real-but-thin', [strategy(g1), strategy(g1Wide)], [ID1]);
    expect(gen.plans[0].variants).toEqual([{ id: ID1_WIDE, genome: g1Wide, isNew: false }]);
  });

  it('leaves out an ID of a withdrawn strategy or of another kind of record', () => {
    expect(outcomesOf(single('real-but-thin', [strategy(g1), strategy(g1Wide), correction('c-wide', ID1_WIDE)], [ID1]))).toEqual([['wider', 'no-variants']]);
    expect(outcomesOf(single('real-but-thin', [strategy(g1), strategy(ema(30)), correction(ID1_WIDE, genomeFingerprint(ema(30)))], [ID1]))).toEqual([['wider', 'no-variants']]);
  });
});

describe('generate plans: drops', () => {
  it('has no longer timescale after month or mixed', () => {
    for (const timescale of ['month', 'mixed'] as Timescale[]) {
      expect(outcomesOf(single('signal-below-costs', [strategy(g1)], [ID1], { dir: { timescale } }))).toEqual([
        ['wider', 'plan'],
        ['longer', 'no-longer-timescale'],
      ]);
    }
  });

  it('does not go longer to a direction with any test, even a withdrawn one', () => {
    const gen = single('signal-below-costs', [strategy(g1)], [ID1], {}, [test('t-4h', { dir: { timescale: '4-hour' } }), correction('c-4h', 't-4h')]);
    expect(outcomesOf(gen)).toEqual([
      ['wider', 'plan'],
      ['longer', 'target-tested'],
    ]);
  });

  it('does not write a plan again, even when it was withdrawn', () => {
    const written: TestRecord = { ...test(WIDER_ID), retrospective: false, plan: 'written before' };
    const gen = generate(memory([...WORKED, written, correction('c-plan', WIDER_ID)]));
    expect(gen.directions[0].status).toBe('active');
    expect(gen.directions[0].tries).toBe(2);
    expect(outcomesOf(gen)).toEqual([
      ['wider', 'already-written'],
      ['longer', 'plan'],
    ]);
  });

  it('allows 82 tries plus 8 variants, refuses 83 plus 8', () => {
    const genomes = Array.from({ length: 8 }, (_, i) => ema(10 + i));
    const ids = genomes.map(genomeFingerprint);
    const at82 = single('real-but-thin', genomes.map((g) => strategy(g)), ids, { tries: 82 });
    expect([at82.plans[0].triesBefore, at82.plans[0].triesAfter, at82.plans[0].barAfter]).toEqual([82, 90, luckBar(90)]);
    expect(outcomesOf(single('real-but-thin', genomes.map((g) => strategy(g)), ids, { tries: 83 }))).toEqual([['wider', 'over-budget']]);
    // The longer target starts from its own tries, zero here.
    const longer = single('signal-below-costs', genomes.map((g) => strategy(g)), ids, { tries: 83 });
    expect(outcomesOf(longer)).toEqual([
      ['wider', 'over-budget'],
      ['longer', 'plan'],
    ]);
  });

  it('applies the drops in their order', () => {
    // no-longer-timescale before no-genomes
    expect(outcomesOf(single('signal-below-costs', [], [], { dir: { timescale: 'month' } }))).toEqual([
      ['wider', 'no-genomes'],
      ['longer', 'no-longer-timescale'],
    ]);
    // target-tested before no-genomes
    expect(outcomesOf(single('signal-below-costs', [], [], {}, [test('t-4h', { dir: { timescale: '4-hour' }, strategies: [] })]))).toEqual([
      ['wider', 'no-genomes'],
      ['longer', 'target-tested'],
    ]);
    // no-variants before already-written and over-budget (88 + 1 written tries leave the direction open)
    const written: TestRecord = { ...test(planIdOf('t-src', 'wider', HOUR), { strategies: [] }), retrospective: false, plan: 'written' };
    const top = ema(10, 50, 4, 8);
    expect(outcomesOf(single('real-but-thin', [strategy(top)], [genomeFingerprint(top)], { tries: 88 }, [written, correction('c-top', written.id)]))).toEqual([['wider', 'no-variants']]);
    // already-written before over-budget: 82 + 1 written + 8 variants would be 91
    const genomes = Array.from({ length: 8 }, (_, i) => ema(10 + i));
    const ids = genomes.map(genomeFingerprint);
    expect(outcomesOf(single('real-but-thin', genomes.map((g) => strategy(g)), ids, { tries: 82 }, [written, correction('c-written', written.id)]))).toEqual([['wider', 'already-written']]);
    expect(outcomesOf(single('real-but-thin', genomes.map((g) => strategy(g)), ids, { tries: 83 }))).toEqual([['wider', 'over-budget']]);
  });
});

describe('generate plans: ranking', () => {
  /** A direction on market `market` with its own source test. */
  const source = (n: number, lesson: ReasonCode, timescale: Timescale, market: string, tries: number, t: number | null): MemoryRecord[] => [
    test(`t-${n}`, { dir: { timescale, market }, tries }),
    fail(`r-${n}`, `t-${n}`, lesson, t),
  ];

  it('orders by lesson, t after costs, action, tries before and target', () => {
    const gen = generate(
      memory([
        strategy(g1),
        ...source(1, 'signal-below-costs', 'month', 'm-y', 2, null),
        ...source(2, 'signal-below-costs', 'hour', 'm-h', 1, null),
        ...source(3, 'signal-below-costs', 'month', 'm-x', 1, null),
        ...source(4, 'signal-below-costs', 'month', 'm-t', 1, -0.5),
        ...source(5, 'real-but-thin', 'hour', 'm-r', 1, null),
      ]),
    );
    expect(gen.plans.map((p) => `${p.action} ${p.direction.timescale} ${p.direction.market}`)).toEqual([
      'wider hour m-r', // key 1: the lesson further down REASONS comes first
      'wider month m-t', // key 2: a t value before none
      'wider hour m-h', // key 5: the target, hour before month
      'wider month m-x', // key 4: fewer tries before
      'wider month m-y', // key 3: wider before longer
      'longer 4-hour m-h',
    ]);
    for (let i = 1; i < gen.plans.length; i++) expect(comparePlans(gen.plans[i - 1], gen.plans[i])).toBeLessThan(0);
    expect(generate(memory([strategy(g1), ...source(1, 'signal-below-costs', 'month', 'm-y', 2, null)])).plans).toHaveLength(1);
  });

  it('puts the higher t first and breaks a full tie by ID', () => {
    const gen = generate(memory([strategy(g1), ...source(1, 'real-but-thin', 'day', 'm-a', 1, -2), ...source(2, 'real-but-thin', 'day', 'm-b', 1, 1)]));
    expect(gen.plans.map((p) => p.sourceT)).toEqual([1, -2]);
    const [a, b] = gen.plans;
    const twin = { ...b, sourceT: a.sourceT, direction: a.direction, triesBefore: a.triesBefore };
    expect(comparePlans(a, twin)).toBe(a.id < twin.id ? -1 : 1);
    expect(comparePlans(a, a)).toBe(0);
  });
});

describe('generate plans: records', () => {
  const m = memory(WORKED);
  const [wider, longer] = generate(m).plans;
  const JUDGE = { targetMilliR: 100, testFrom: '2017-07-01', inputSha256: 'a'.repeat(64) };
  const data = { source: 'fixture-source', from: '2016-01-01', to: '2018-12-31', judge: JUDGE };
  /** A judge whose split leaves at least 365 days on both sides of the given period. */
  const split = (testFrom: string) => ({ ...JUDGE, testFrom });

  it('writes a new strategy, then the test, both checked', () => {
    const before = JSON.stringify(m.records);
    const made = planRecords(m, wider, data, '2021-01-01');
    expect(made).toEqual({
      ok: true,
      records: [
        { kind: 'strategy', id: ID1_WIDE, at: '2021-01-01', name: describeGenome(g1Wide).slice(0, 200), family: 'ema-cross', genome: g1Wide },
        {
          kind: 'test',
          id: WIDER_ID,
          at: '2021-01-01',
          question: wider.question,
          retrospective: false,
          plan: wider.planText,
          direction: HOUR,
          data: { synthetic: false, source: 'fixture-source', from: '2016-01-01', to: '2018-12-31', unseen: false },
          tries: 1,
          strategies: [ID1_WIDE],
          code: null,
          judge: JUDGE,
        },
      ],
    });
    expect(JSON.stringify(m.records)).toBe(before);
    expect(m.byId.has(WIDER_ID)).toBe(false);
  });

  it('counts the tries at once: the written plan leaves its direction waiting', () => {
    const made = planRecords(m, wider, data, '2021-01-01');
    if (!made.ok) throw new Error('expected records');
    const after = generate(memory([...WORKED, ...made.records]));
    expect([after.directions[0].tries, after.directions[0].status, after.plans]).toEqual([2, 'waiting', []]);
  });

  it('reuses an existing strategy', () => {
    // An hourly other-period plan reuses the strategy; the 4-hour longer plan is refused since W-16B.
    const mm = memory([strategy(g1), test('t-ema-hour'), fail('r-ema-hour', 't-ema-hour', 'not-persistent')]);
    const other = generate(mm).plans[0];
    const OTHER_ID = planIdOf('t-ema-hour', 'other-period', HOUR);
    expect([other.action, other.id]).toEqual(['other-period', OTHER_ID]);
    const made = planRecords(mm, other, data, '2021-01-01');
    expect(made.ok && made.records.map((r) => [r.kind, r.id])).toEqual([['test', OTHER_ID]]);
    expect(made.ok && made.records[0].kind === 'test' && [made.records[0].strategies, made.records[0].direction.timescale, made.records[0].tries]).toEqual([[ID1], 'hour', 1]);
    expect(longer.id).toBe(LONGER_ID);
    expect(planRecords(m, longer, data, '2021-01-01')).toEqual({ ok: false, kind: 'data', rule: 'not-hour' });
  });

  it('requires a valid judge, an hourly plan and data up to the last cycle day, leaving the memory as it was', () => {
    const before = JSON.stringify(m.records);
    const { judge: _drop, ...noJudge } = data;
    expect(planRecords(m, wider, noJudge as typeof data, '2021-01-01')).toEqual({ ok: false, kind: 'record', error: { line: 5, code: 'bad-type', field: 'judge' } });
    expect(planRecords(m, wider, { ...data, judge: null }, '2021-01-01')).toEqual({ ok: false, kind: 'record', error: { line: 5, code: 'bad-type', field: 'judge' } });
    expect(planRecords(m, wider, { ...data, judge: { ...JUDGE, targetMilliR: 49 } }, '2021-01-01')).toEqual({ ok: false, kind: 'record', error: { line: 5, code: 'bad-value', field: 'judge.targetMilliR' } });
    expect(planRecords(m, wider, { ...data, judge: { ...JUDGE, extra: 1 } }, '2021-01-01')).toEqual({ ok: false, kind: 'record', error: { line: 5, code: 'unknown-field', field: 'judge' } });
    expect(planRecords(m, wider, { ...data, judge: split('2016-12-30') }, '2021-01-01')).toEqual({ ok: false, kind: 'record', error: { line: 5, code: 'bad-value', field: 'judge.testFrom' } });
    // The cutoff: data.to 2018-12-31 is written, 2019-01-01 refused; overlap comes first.
    expect(planRecords(m, wider, { ...data, to: '2019-01-01' }, '2021-01-01')).toEqual({ ok: false, kind: 'data', rule: 'after-limit' });
    expect(planRecords(m, wider, { ...data, from: '2015-12-31', to: '2019-01-01' }, '2021-01-01')).toEqual({ ok: false, kind: 'data', rule: 'overlaps-source' });
    // Not-hour comes before the cutoff, and a record error before both.
    expect(planRecords(m, longer, { ...data, to: '2019-01-01' }, '2021-01-01')).toEqual({ ok: false, kind: 'data', rule: 'not-hour' });
    expect(planRecords(m, longer, { ...data, to: '2019-01-01', judge: null }, '2021-01-01')).toEqual({ ok: false, kind: 'record', error: { line: 4, code: 'bad-type', field: 'judge' } });
    expect(JSON.stringify(m.records)).toBe(before);
  });

  it('refuses a date before a reused strategy and a source of the wrong type', () => {
    expect(planRecords(m, longer, data, '2019-12-31')).toEqual({ ok: false, kind: 'record', error: { line: 4, code: 'bad-value', field: 'at' } });
    expect(planRecords(m, wider, { ...data, source: 7 }, '2021-01-01')).toEqual({ ok: false, kind: 'record', error: { line: 5, code: 'bad-type', field: 'data.source' } });
    expect(planRecords(m, wider, { ...data, to: '2015-13-01' }, '2021-01-01')).toEqual({ ok: false, kind: 'record', error: { line: 5, code: 'bad-value', field: 'data.to' } });
    expect(planRecords(m, wider, data, 'today')).toEqual({ ok: false, kind: 'record', error: { line: 4, code: 'bad-value', field: 'at' } });
  });

  it('refuses inclusive overlap and accepts the adjacent day', () => {
    const overlaps = { ok: false, kind: 'data', rule: 'overlaps-source' };
    expect(planRecords(m, wider, { ...data, from: '2015-12-31' }, '2021-01-01')).toEqual(overlaps);
    expect(planRecords(m, wider, { ...data, from: '2005-01-01', to: '2010-01-01', judge: split('2007-01-01') }, '2021-01-01')).toEqual(overlaps);
    expect(planRecords(m, wider, { ...data, from: '2000-01-01', to: '2020-01-01', judge: split('2010-01-01') }, '2021-01-01')).toEqual(overlaps);
    expect(planRecords(m, wider, { ...data, from: '2016-01-01' }, '2021-01-01').ok).toBe(true);
    expect(planRecords(m, wider, { ...data, from: '2005-01-01', to: '2009-12-31', judge: split('2007-01-01') }, '2021-01-01').ok).toBe(true);
  });

  it('refuses overlap with a test on another timescale, a withdrawn and an unseen one, not with synthetic or other markets', () => {
    const base = [...WORKED];
    const other = (id: string, o: TestOptions) => test(id, { from: '2017-01-01', to: '2017-12-31', ...o });
    const overlaps = { ok: false, kind: 'data', rule: 'overlaps-source' };
    for (const extra of [[other('t-day', { dir: { timescale: 'day' } })], [other('t-gone', { dir: { timescale: 'week' } }), correction('c-gone', 't-gone')], [other('t-unseen', { unseen: true, dir: { timescale: 'minute' } })]]) {
      const mm = memory([...base, ...extra]);
      const plan = generate(mm).plans.find((p) => p.action === 'wider')!;
      expect(planRecords(mm, plan, data, '2021-01-01')).toEqual(overlaps);
    }
    for (const extra of [[other('t-synthetic', { synthetic: true, dir: { timescale: 'day' } })], [other('t-market', { dir: { market: 'fx-13' } })], [other('t-rsi', { dir: { info: 'rsi-revert' } })]]) {
      const mm = memory([...base, ...extra]);
      const plan = generate(mm).plans.find((p) => p.action === 'wider')!;
      expect(planRecords(mm, plan, data, '2021-01-01').ok).toBe(true);
    }
  });

  it('wants more-data strictly longer than the source period', () => {
    // Two years each since W-16B: both parts of a judged test hold at least 365 days.
    const mm = memory([strategy(g1), test('t-src', { from: '2010-01-01', to: '2011-12-31' }), fail('r-src', 't-src', 'too-little-evidence')]);
    const plan = generate(mm).plans[0];
    expect([plan.action, plan.longerThanDays]).toEqual(['more-data', 729]);
    expect(planRecords(mm, plan, { source: 'x', from: '2012-01-01', to: '2013-12-30', judge: split('2012-12-31') }, '2021-01-01')).toEqual({ ok: false, kind: 'data', rule: 'not-longer' });
    const ok = planRecords(mm, plan, { source: 'x', from: '2012-01-01', to: '2013-12-31', judge: split('2013-01-01') }, '2021-01-01');
    expect(ok.ok && ok.records.map((r) => r.kind)).toEqual(['test']);
  });

  /** Eight variants whose parameters use 32-character keys and extreme finite values. */
  function extreme(keysFor: (variant: number) => string[]) {
    const values = [-1.7976931348623157e308, 1.7976931348623157e308, 5e-324, -5e-324, 2.2250738585072014e-308, 123456789.12345678, -0.000001234, 1e21];
    const genomes: Genome[] = values.map((_, v) => {
      const params: Record<string, number> = {};
      keysFor(v).forEach((k, i) => (params[k] = values[(v + i) % values.length]));
      return { strategy: 'ema-cross', params, slAtr: 0.1 + v, tpAtr: 1e300, trend: 0, exitOnOpposite: false, sessions: 1, vol: 2 };
    });
    const sourceId = 's' + 'x'.repeat(63);
    const market = 'M'.repeat(60);
    const mm = memory([...genomes.map((g) => strategy(g)), test(sourceId, { dir: { market }, strategies: genomes.map(genomeFingerprint) }), fail('r-extreme', sourceId, 'not-persistent')]);
    return { mm, genomes, sourceId, market };
  }

  it('writes a plan of eight variants with sixteen long keys and extreme values', () => {
    const key = (i: number) => 'K' + String(i).padStart(2, '0') + 'a'.repeat(29);
    const { mm, genomes, sourceId, market } = extreme(() => Array.from({ length: 16 }, (_, i) => key(i)));
    expect(key(0)).toHaveLength(32);
    const plan = generate(mm).plans[0];
    expect([plan.action, plan.source, plan.direction.market, plan.variants.length]).toEqual(['other-period', sourceId, market, 8]);
    expect(plan.region).toContain(`${key(0)} -1.7976931348623157e+308..1.7976931348623157e+308`);
    expect(plan.region.endsWith('slAtr 0.1..7.1, tpAtr 1e+300')).toBe(true);
    const made = planRecords(mm, plan, { source: 'x', from: '2016-01-01', to: '2017-12-31', judge: split('2017-01-01') }, '2021-01-01');
    expect(made.ok && made.records.length).toBe(1);
    expect(made.ok && made.records[0].kind === 'test' && made.records[0].strategies).toEqual(genomes.map(genomeFingerprint));
  });

  it('never shortens a plan text: one too long is refused by the memory', () => {
    const { mm } = extreme((v) => Array.from({ length: 16 }, (_, i) => `V${v}k${String(i).padStart(2, '0')}` + 'b'.repeat(26)));
    const plan = generate(mm).plans[0];
    expect(plan.planText.length).toBeGreaterThan(4000);
    expect(plan.planText.endsWith(`Judge with tries = 9 (luck bar ${luckBar(9).toFixed(2)}).`)).toBe(true);
    expect(planRecords(mm, plan, { source: 'x', from: '2016-01-01', to: '2017-12-31', judge: split('2017-01-01') }, '2021-01-01')).toEqual({ ok: false, kind: 'record', error: { line: 11, code: 'bad-value', field: 'plan' } });
  });

  it('renders parameters such as constructor as own keys', () => {
    const g: Genome = { strategy: 'ema-cross', params: {}, slAtr: 2, tpAtr: 3, trend: 0, exitOnOpposite: true, sessions: 31, vol: 0 };
    Object.defineProperty(g.params, 'constructor', { value: 7, enumerable: true, writable: true, configurable: true });
    const gen = single('not-persistent', [strategy(g), strategy(g1)], [genomeFingerprint(g), ID1]);
    expect(gen.plans[0].region).toBe('constructor 7, fast 10, slow 50, slAtr 2, tpAtr 3');
  });
});

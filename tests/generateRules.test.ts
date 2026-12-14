import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { luckBar } from '../src/core/evidence';
import {
  ACTIONS,
  ACTIONS_FOR,
  BAR_LIMIT,
  DROPS,
  MAX_TRIES,
  NEXT_TIMESCALE,
  PLAN_MAX_VARIANTS,
  WIDEN,
  directionStates,
  lessonOf,
  type DirectionState,
} from '../src/generate/rules';
import { parseMemory, serializeRecord } from '../src/memory/store';
import type { CorrectionRecord, Direction, Memory, MemoryRecord, ReasonCode, ResultRecord, TestRecord } from '../src/memory/types';

/** Hand-built W-12 records, written and parsed as a real memory file would be. */
const DIR: Direction = { info: 'ema-cross', timescale: 'hour', market: 'fx-12' };

interface TestOptions {
  dir?: Partial<Direction>;
  tries?: number;
  synthetic?: boolean;
  unseen?: boolean;
  retrospective?: boolean;
  from?: string;
  to?: string;
}

function test(id: string, o: TestOptions = {}): TestRecord {
  const retrospective = o.retrospective ?? false;
  return {
    kind: 'test',
    id,
    at: '2020-01-01',
    question: 'Does it work?',
    retrospective,
    plan: retrospective ? null : 'A plan written before the run.',
    direction: { ...DIR, ...o.dir },
    data: { synthetic: o.synthetic ?? false, source: 'fixture', from: o.from ?? '2010-01-01', to: o.to ?? '2010-12-31', unseen: o.unseen ?? false },
    tries: o.tries ?? 1,
    strategies: [],
    code: null,
  };
}

function result(id: string, testId: string, outcome: ResultRecord['outcome'], reasons: ReasonCode[] = [], border = false, t: number | null = null): ResultRecord {
  return {
    kind: 'result',
    id,
    at: '2020-01-02',
    test: testId,
    outcome,
    reasons,
    border,
    metrics: { trades: 10, beforeCosts: { meanR: null, t: null }, afterCosts: { meanR: null, t }, minDetectableR: null },
    note: null,
  };
}

const fail = (id: string, testId: string, reason: ReasonCode, t: number | null = null) => result(id, testId, 'failed', [reason], false, t);
const correction = (id: string, corrects: string): CorrectionRecord => ({ kind: 'correction', id, at: '2020-01-03', corrects, note: 'Withdrawn.' });

function memory(records: MemoryRecord[]): Memory {
  const parsed = parseMemory(records.map((r) => serializeRecord(r) + '\n').join(''));
  if (!parsed.ok) throw new Error(`fixture: ${JSON.stringify(parsed.errors)}`);
  return parsed.memory;
}

/** The one direction state of a memory with a single direction. */
function only(records: MemoryRecord[]): DirectionState {
  const states = directionStates(memory(records));
  expect(states).toHaveLength(1);
  return states[0];
}

const statusOf = (records: MemoryRecord[]) => {
  const s = only(records);
  return [s.status, s.why];
};

describe('generate rules: constants', () => {
  it('has the limits, the timescale ladder, the actions and the drops', () => {
    expect([BAR_LIMIT, MAX_TRIES, PLAN_MAX_VARIANTS, WIDEN]).toEqual([3, 90, 8, 1.5]);
    expect([...NEXT_TIMESCALE.entries()]).toEqual([
      ['minute', 'hour'],
      ['hour', '4-hour'],
      ['4-hour', 'day'],
      ['day', 'week'],
      ['week', 'month'],
    ]);
    expect(NEXT_TIMESCALE.has('month')).toBe(false);
    expect(NEXT_TIMESCALE.has('mixed')).toBe(false);
    expect(ACTIONS).toEqual(['wider', 'more-data', 'other-period', 'longer']);
    expect(ACTIONS_FOR).toEqual({
      'too-little-evidence': ['more-data'],
      'signal-below-costs': ['wider', 'longer'],
      'not-persistent': ['other-period'],
      'real-but-thin': ['wider'],
    });
    expect(Object.keys(ACTIONS_FOR)).toHaveLength(4);
    expect(DROPS).toEqual(['no-longer-timescale', 'target-tested', 'no-genomes', 'no-variants', 'already-written', 'over-budget']);
  });

  it('keeps the luck bar of 90 tries below 3 and that of 91 above it', () => {
    expect(luckBar(MAX_TRIES)).toBeLessThan(BAR_LIMIT);
    expect(luckBar(MAX_TRIES + 1)).toBeGreaterThan(BAR_LIMIT);
    expect(luckBar(MAX_TRIES).toFixed(2)).toBe('3.00');
  });
});

describe('generate rules: lessonOf', () => {
  it('reads passed, aborted and single reasons', () => {
    expect(lessonOf(result('r-1', 't-1', 'passed'))).toBe('passed');
    expect(lessonOf(result('r-1', 't-1', 'aborted'))).toBeNull();
    for (const code of ['selection-luck', 'too-little-evidence', 'no-signal-before-costs', 'signal-below-costs', 'not-persistent', 'real-but-thin'] as const) {
      expect(lessonOf(fail('r-1', 't-1', code))).toBe(code);
      expect(lessonOf(result('r-1', 't-1', 'failed', [code], true))).toBe(code);
    }
  });

  it('takes the last reason of a border pair, in stored order', () => {
    expect(lessonOf(result('r-1', 't-1', 'failed', ['no-signal-before-costs', 'signal-below-costs'], true))).toBe('signal-below-costs');
    expect(lessonOf(result('r-1', 't-1', 'failed', ['signal-below-costs', 'real-but-thin'], true))).toBe('real-but-thin');
  });

  it('lets a measurement error win, alone or in a border pair', () => {
    expect(lessonOf(fail('r-1', 't-1', 'measurement-error'))).toBe('measurement-error');
    expect(lessonOf(result('r-1', 't-1', 'failed', ['measurement-error', 'real-but-thin'], true))).toBe('measurement-error');
    expect(lessonOf(result('r-1', 't-1', 'failed', ['measurement-error', 'selection-luck'], true))).toBe('measurement-error');
  });
});

describe('generate rules: direction states', () => {
  it('fills every field of a direction', () => {
    const state = only([test('t-1', { tries: 3 }), fail('r-1', 't-1', 'real-but-thin', 2.5), test('t-2', { tries: 4 }), result('r-2', 't-2', 'failed', ['signal-below-costs'], false, -1.25)]);
    expect(state).toEqual({
      direction: DIR,
      tests: 2,
      tries: 7,
      bar: luckBar(7),
      lesson: 'signal-below-costs',
      source: 't-2',
      sourceT: -1.25,
      status: 'active',
      why: null,
    });
  });

  it('keeps a group of withdrawn tests only, with its tries', () => {
    const state = only([test('t-1', { tries: 5 }), correction('c-1', 't-1')]);
    expect(state).toEqual({ direction: DIR, tests: 0, tries: 5, bar: luckBar(5), lesson: null, source: null, sourceT: null, status: 'no-lesson', why: null });
  });

  it('counts the tries of withdrawn tests and gives the bar of the total', () => {
    const state = only([test('t-1', { tries: 60 }), fail('r-1', 't-1', 'real-but-thin'), test('t-2', { tries: 31 }), correction('c-1', 't-2')]);
    expect([state.tests, state.tries, state.bar]).toEqual([1, 91, luckBar(91)]);
    expect(state.bar).toBeGreaterThan(BAR_LIMIT);
    expect([state.status, state.why]).toEqual(['closed', 'budget']);
  });

  it('groups by the exact direction, safe against separators in the names', () => {
    const states = directionStates(
      memory([
        test('t-1', { dir: { info: 'a b', market: 'c' } }),
        test('t-2', { dir: { info: 'a', market: 'b c' } }),
        test('t-3', { dir: { info: 'a', market: 'b c' } }),
        test('t-4', { dir: { info: 'a', market: 'b c', timescale: 'day' } }),
      ]),
    );
    expect(states.map((s) => [s.direction.info, s.direction.timescale, s.direction.market, s.tests])).toEqual([
      ['a', 'hour', 'b c', 2],
      ['a', 'day', 'b c', 1],
      ['a b', 'hour', 'c', 1],
    ]);
  });

  it('orders by tries, then info, timescale and market in code-unit order', () => {
    const states = directionStates(
      memory([
        test('t-1', { dir: { info: 'a' }, tries: 1 }),
        test('t-2', { dir: { info: 'B' }, tries: 1 }),
        test('t-3', { dir: { info: 'a', timescale: 'day' }, tries: 1 }),
        test('t-4', { dir: { info: 'a', timescale: '4-hour' }, tries: 1 }),
        test('t-5', { dir: { info: 'a', market: 'Z' }, tries: 1 }),
        test('t-6', { dir: { info: 'z' }, tries: 2 }),
      ]),
    );
    expect(states.map((s) => `${s.direction.info}/${s.direction.timescale}/${s.direction.market}`)).toEqual([
      'z/hour/fx-12',
      'B/hour/fx-12',
      'a/4-hour/fx-12',
      'a/day/fx-12',
      'a/hour/Z',
      'a/hour/fx-12',
    ]);
  });

  it('gives an empty memory no directions', () => {
    expect(directionStates(memory([]))).toEqual([]);
  });
});

describe('generate rules: the source result', () => {
  it('takes the last eligible result in file order, not by test order, date or t', () => {
    const late: ResultRecord = { ...fail('r-b', 't-b', 'real-but-thin', 9), at: '2021-01-01' };
    const early: ResultRecord = { ...fail('r-a', 't-a', 'signal-below-costs', 0.1), at: '2020-06-01' };
    const state = only([test('t-a'), test('t-b'), late, early]);
    expect([state.lesson, state.source, state.sourceT]).toEqual(['signal-below-costs', 't-a', 0.1]);
  });

  it('skips later unseen, synthetic, aborted and withdrawn results', () => {
    const state = only([
      test('t-1'),
      fail('r-1', 't-1', 'real-but-thin', 1),
      test('t-2', { unseen: true }),
      fail('r-2', 't-2', 'signal-below-costs', 2),
      test('t-3', { synthetic: true }),
      fail('r-3', 't-3', 'not-persistent', 3),
      test('t-4'),
      result('r-4', 't-4', 'aborted'),
      test('t-5'),
      fail('r-5', 't-5', 'too-little-evidence', 5),
      correction('c-5', 'r-5'),
      result('r-5b', 't-5', 'aborted'),
    ]);
    expect([state.status, state.lesson, state.source, state.sourceT]).toEqual(['active', 'real-but-thin', 't-1', 1]);
  });

  it('ignores the result of a withdrawn test', () => {
    const state = only([test('t-1'), fail('r-1', 't-1', 'real-but-thin'), test('t-2'), fail('r-2', 't-2', 'too-little-evidence'), correction('c-2', 't-2')]);
    expect([state.tests, state.tries, state.lesson, state.source, state.status]).toEqual([1, 2, 'real-but-thin', 't-1', 'active']);
  });

  it('lets a withdrawn result leave its test waiting', () => {
    const state = only([test('t-1'), fail('r-1', 't-1', 'real-but-thin'), correction('c-1', 'r-1')]);
    expect([state.status, state.lesson, state.source]).toEqual(['waiting', null, null]);
  });

  it('counts a retrospective dev result as a lesson', () => {
    expect(statusOf([test('t-1', { retrospective: true }), fail('r-1', 't-1', 'not-persistent')])).toEqual(['active', null]);
  });
});

describe('generate rules: every status', () => {
  it('evidence: a planned test on real unseen data that passed', () => {
    expect(statusOf([test('t-1', { unseen: true }), result('r-1', 't-1', 'passed')])).toEqual(['evidence', null]);
  });

  it('no evidence from a retrospective or synthetic unseen pass', () => {
    expect(statusOf([test('t-1', { unseen: true, retrospective: true }), result('r-1', 't-1', 'passed')])).toEqual(['no-lesson', null]);
    expect(statusOf([test('t-1', { unseen: true, synthetic: true }), result('r-1', 't-1', 'passed')])).toEqual(['no-lesson', null]);
  });

  it('closed for no signal, on unseen and on dev data', () => {
    expect(statusOf([test('t-1', { unseen: true }), fail('r-1', 't-1', 'no-signal-before-costs')])).toEqual(['closed', 'no-signal']);
    expect(statusOf([test('t-1'), fail('r-1', 't-1', 'no-signal-before-costs')])).toEqual(['closed', 'no-signal']);
  });

  it('closed for luck, on unseen and on dev data', () => {
    expect(statusOf([test('t-1', { unseen: true }), fail('r-1', 't-1', 'selection-luck')])).toEqual(['closed', 'luck']);
    expect(statusOf([test('t-1'), fail('r-1', 't-1', 'selection-luck')])).toEqual(['closed', 'luck']);
  });

  it('closes on the history, also when a later result is the lesson', () => {
    expect(statusOf([test('t-1'), fail('r-1', 't-1', 'no-signal-before-costs'), test('t-2'), fail('r-2', 't-2', 'real-but-thin')])).toEqual(['closed', 'no-signal']);
  });

  it('does not close on a border, retrospective, synthetic or withdrawn result', () => {
    expect(statusOf([test('t-1'), result('r-1', 't-1', 'failed', ['no-signal-before-costs'], true)])).toEqual(['parked', 'no-signal']);
    expect(statusOf([test('t-1', { retrospective: true }), fail('r-1', 't-1', 'selection-luck')])).toEqual(['parked', 'luck']);
    expect(statusOf([test('t-1', { synthetic: true }), fail('r-1', 't-1', 'no-signal-before-costs')])).toEqual(['no-lesson', null]);
    expect(statusOf([test('t-1', { synthetic: true, unseen: true }), fail('r-1', 't-1', 'selection-luck')])).toEqual(['no-lesson', null]);
    expect(statusOf([test('t-1'), fail('r-1', 't-1', 'no-signal-before-costs'), correction('c-1', 'r-1'), fail('r-1b', 't-1', 'real-but-thin')])).toEqual(['active', null]);
  });

  it('closed for budget at 90 tries, not at 89', () => {
    expect(statusOf([test('t-1', { tries: 90 }), fail('r-1', 't-1', 'real-but-thin')])).toEqual(['closed', 'budget']);
    expect(statusOf([test('t-1', { tries: 89 }), fail('r-1', 't-1', 'real-but-thin')])).toEqual(['active', null]);
    expect(statusOf([test('t-1', { tries: 89 }), fail('r-1', 't-1', 'real-but-thin'), test('t-2', { tries: 1 }), correction('c-2', 't-2')])).toEqual(['closed', 'budget']);
  });

  it('waiting while a counted test has no result, aborted ones being resolved', () => {
    expect(statusOf([test('t-1'), fail('r-1', 't-1', 'real-but-thin'), test('t-2')])).toEqual(['waiting', null]);
    expect(statusOf([test('t-1'), fail('r-1', 't-1', 'real-but-thin'), test('t-2'), result('r-2', 't-2', 'aborted')])).toEqual(['active', null]);
  });

  it('no lesson from synthetic, unseen, aborted or withdrawn-only tests', () => {
    expect(statusOf([test('t-1', { synthetic: true }), fail('r-1', 't-1', 'real-but-thin')])).toEqual(['no-lesson', null]);
    expect(statusOf([test('t-1', { unseen: true }), fail('r-1', 't-1', 'real-but-thin')])).toEqual(['no-lesson', null]);
    expect(statusOf([test('t-1'), result('r-1', 't-1', 'aborted')])).toEqual(['no-lesson', null]);
    expect(statusOf([test('t-1'), fail('r-1', 't-1', 'real-but-thin'), correction('c-1', 't-1')])).toEqual(['no-lesson', null]);
  });

  it('repair after a measurement error', () => {
    expect(statusOf([test('t-1'), fail('r-1', 't-1', 'measurement-error')])).toEqual(['repair', null]);
    expect(statusOf([test('t-1'), result('r-1', 't-1', 'failed', ['measurement-error', 'real-but-thin'], true)])).toEqual(['repair', null]);
  });

  it('parked when the lesson is no signal or luck without closing', () => {
    expect(statusOf([test('t-1'), result('r-1', 't-1', 'failed', ['measurement-error', 'no-signal-before-costs'], true), test('t-2'), result('r-2', 't-2', 'failed', ['selection-luck', 'no-signal-before-costs'], true)])).toEqual([
      'parked',
      'no-signal',
    ]);
    expect(statusOf([test('t-1'), result('r-1', 't-1', 'failed', ['measurement-error', 'selection-luck'], true), test('t-2'), result('r-2', 't-2', 'failed', ['measurement-error', 'selection-luck'], true), test('t-3', { retrospective: true }), fail('r-3', 't-3', 'selection-luck')])).toEqual(['parked', 'luck']);
  });

  it('confirm after a dev pass', () => {
    expect(statusOf([test('t-1'), result('r-1', 't-1', 'passed', [], false, 3.2)])).toEqual(['confirm', null]);
  });

  it('active for each of the four lessons that call for a next test', () => {
    for (const code of ['too-little-evidence', 'signal-below-costs', 'not-persistent', 'real-but-thin'] as const) {
      const s = only([test('t-1'), fail('r-1', 't-1', code)]);
      expect([s.status, s.why, s.lesson]).toEqual(['active', null, code]);
    }
  });
});

describe('generate rules: precedence', () => {
  it('evidence over closure', () => {
    expect(statusOf([test('t-1'), fail('r-1', 't-1', 'no-signal-before-costs'), test('t-2', { unseen: true }), result('r-2', 't-2', 'passed')])).toEqual(['evidence', null]);
  });

  it('no signal over luck over budget', () => {
    expect(statusOf([test('t-1', { tries: 90 }), fail('r-1', 't-1', 'selection-luck'), test('t-2'), fail('r-2', 't-2', 'no-signal-before-costs')])).toEqual(['closed', 'no-signal']);
    expect(statusOf([test('t-1', { tries: 90 }), fail('r-1', 't-1', 'selection-luck')])).toEqual(['closed', 'luck']);
  });

  it('budget over waiting, waiting over repair', () => {
    expect(statusOf([test('t-1', { tries: 90 })])).toEqual(['closed', 'budget']);
    expect(statusOf([test('t-1'), fail('r-1', 't-1', 'measurement-error'), test('t-2')])).toEqual(['waiting', null]);
  });
});

describe('generate rules: production imports', () => {
  const root = join(fileURLToPath(import.meta.url), '..', '..');
  const BASE = ['../memory/types', '../memory/store', '../memory/fingerprint', '../core/genome', '../core/evidence', '../core/sha256', '../core/record', './rules', './plans', './report'];
  const ALLOWED: Record<string, readonly string[]> = {
    'rules.ts': BASE,
    'plans.ts': BASE,
    'report.ts': BASE,
    'cli.ts': [...BASE, 'node:fs', 'node:url'],
  };

  /** Every module specifier a source imports or re-exports: type-only, multi-line and side-effect forms included. */
  function specifiers(source: string): string[] {
    const out: string[] = [];
    for (const m of source.matchAll(/(?:^|[\n;])\s*(?:import|export)\b(?!\s*\()[^;'"]*?\bfrom\s*(['"])([^'"]+)\1/g)) out.push(m[2]);
    for (const m of source.matchAll(/(?:^|[\n;])\s*import\s*(['"])([^'"]+)\1/g)) out.push(m[2]);
    return out;
  }

  it('finds every import form in a sample', () => {
    const sample = "import a from 'a';\nimport type { B } from \"b\";\nimport {\n  c,\n  type D,\n} from 'c';\nimport 'd';\nexport { e } from 'e';\nexport * from 'f';\n";
    expect(specifiers(sample).sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  for (const [file, allowed] of Object.entries(ALLOWED)) {
    it(`${file} imports only allowed modules, never dynamically`, () => {
      const source = readFileSync(join(root, 'src', 'generate', file), 'utf8');
      const found = specifiers(source);
      expect(found.length).toBeGreaterThan(0);
      for (const s of found) expect(allowed).toContain(s);
      expect(source).not.toMatch(/\bimport\s*\(/);
      expect(source).not.toMatch(/\brequire\s*\(|getBuiltinModule|createRequire/);
      expect(source).not.toMatch(/Math\.random|Date\.now|new Date\b|performance\.now|\bfetch\s*\(|node:http|node:net|node:child_process/);
      const genome = /import\s*\{([^}]*)\}\s*from\s*'\.\.\/core\/genome'/.exec(source);
      if (genome !== null) {
        for (const name of genome[1].split(',').map((n) => n.trim().replace(/^type\s+/, '')).filter((n) => n !== '')) expect(['normalize', 'describeGenome', 'Genome']).toContain(name);
      }
    });
  }
});

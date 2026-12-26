import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { analyse, toResultRecord, type Analysis, type Input, type Segment, type Trade } from '../src/diagnosis/analyse';
import { directionStates, lessonOf } from '../src/generate/rules';
import { parseMemory, serializeRecord } from '../src/memory/store';
import type { Direction, MemoryRecord, TestRecord } from '../src/memory/types';

/**
 * When a failed test may close a research direction. Invented PAPER trade results at fixed UTC times and seeded
 * randomness only: no price data, replay, backtest, network or broker.
 */

const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** Monday 2015-01-05 10:00 UTC. */
const MONDAY = Date.UTC(2015, 0, 5, 10);

const trade = (time: number, segment: Segment, rBefore: number, rAfter = rBefore): Trade => ({ time, symbol: 'EURUSD', segment, rBefore, rAfter, regime: null });
const closed = (a: Analysis) => a.verdict === 'failed' && !a.border && (a.primary === 'selection-luck' || a.primary === 'no-signal-before-costs');

interface Sim {
  selection: number;
  test: number;
  edge: number;
  costs: number;
}

/** 1,000 invented tests: four trades a week (Monday–Thursday), 35% of them copying the week's outcome. */
function simulate({ selection, test, edge, costs }: Sim) {
  const rng = new Rng(1);
  const p = (1 + edge + costs) / 2.5;
  let close = 0;
  let below = 0;
  for (let it = 0; it < 1000; it++) {
    const trades: Trade[] = [];
    let week = 0;
    for (const [segment, count] of [['selection', selection], ['test', test]] as const) {
      for (let i = 0; i < count; i += 4, week++) {
        const weekWin = rng.next() < p;
        for (let d = 0; d < 4 && i + d < count; d++) {
          const win = rng.next() < 0.35 ? weekWin : rng.next() < p;
          const r = win ? 1.5 : -1;
          trades.push(trade(MONDAY + week * WEEK + d * DAY, segment, r, r - costs));
        }
      }
    }
    const a = analyse({ tries: 4, targetR: 0.15, checksFailed: false, trades }, 'week');
    if (closed(a)) close++;
    if (a.primary === 'signal-below-costs') below++;
  }
  return { close, below };
}

describe('closing a direction: simulated weekly dependence', () => {
  it('rarely closes a real edge of 0.15 R with 500 selection and 400 test trades', () => {
    expect(simulate({ selection: 500, test: 400, edge: 0.15, costs: 0.07 }).close).toBeLessThanOrEqual(50);
  }, 60_000);

  it('closes no edge in at least 45% with 500 selection and 400 test trades', () => {
    expect(simulate({ selection: 500, test: 400, edge: 0, costs: 0.07 }).close).toBeGreaterThanOrEqual(450);
  }, 60_000);

  it('rarely closes a real edge of 0.15 R with 300 selection and 100 test trades', () => {
    expect(simulate({ selection: 300, test: 100, edge: 0.15, costs: 0.07 }).close).toBeLessThanOrEqual(50);
  }, 60_000);

  it('calls a 0.12 R signal under 0.15 R costs signal below costs, and rarely closes it', () => {
    const { close, below } = simulate({ selection: 1500, test: 1500, edge: -0.03, costs: 0.15 });
    expect(close).toBeLessThanOrEqual(200);
    expect(below).toBeGreaterThanOrEqual(700);
  }, 120_000);
});

/** Two selection trades of 2 R and 0 R on separate Mondays: selection t = 1. */
const LOW_SEL = [trade(MONDAY + 200 * WEEK, 'selection', 2), trade(MONDAY + 201 * WEEK, 'selection', 0)];
/** 15 trades of +0.5 R in one week and 15 of −0.5 R in the next. */
const TWO_WEEKS = Array.from({ length: 30 }, (_, i) => trade(MONDAY + (i < 15 ? 0 : WEEK) + (i % 15) * 60_000, 'test', i < 15 ? 0.5 : -0.5));
/** 30 weeks of one trade alternating ±0.5 R. */
const THIRTY_WEEKS = Array.from({ length: 30 }, (_, i) => trade(MONDAY + i * WEEK, 'test', i % 2 === 0 ? 0.5 : -0.5));
const input = (trades: Trade[], o: Partial<Omit<Input, 'trades'>> = {}): Input => ({ tries: 1, targetR: 100, checksFailed: false, ...o, trades });
const v = (a: Analysis) => ({ verdict: a.verdict, reasons: a.reasons, border: a.border, targetExcluded: a.targetExcluded });

describe('closing a direction: few weeks', () => {
  it('keeps 30 trades in two weeks a border case', () => {
    const plain = analyse(input(TWO_WEEKS), 'week');
    expect(plain.primary).toBe('no-signal-before-costs');
    expect(v(plain)).toEqual({ verdict: 'failed', reasons: ['no-signal-before-costs'], border: true, targetExcluded: false });
    const luck = analyse(input([...TWO_WEEKS, ...LOW_SEL], { tries: 2 }), 'week');
    expect(luck.primary).toBe('selection-luck');
    expect(v(luck)).toEqual({ verdict: 'failed', reasons: ['selection-luck'], border: true, targetExcluded: false });
  });

  /** Weeks of trades: each entry is [trades, wins], 1.5 R per win and −1 R per loss before costs of 0.07 R. */
  const weeks = (layout: [number, number][]) =>
    layout.flatMap(([count, wins], w) => Array.from({ length: count }, (_, k) => trade(MONDAY + w * WEEK + k * 60_000, 'test', k < wins ? 1.5 : -1, (k < wins ? 1.5 : -1) - 0.07)));
  const repeat = (n: number, week: [number, number]) => Array.from({ length: n }, () => week);

  it('never excludes the target when one or two weeks hold most trades', () => {
    const first = weeks([[76, 24], ...Array.from({ length: 24 }, (_, i): [number, number] => [1, i % 2 === 0 ? 1 : 0])]);
    const second = weeks([...repeat(2, [250, 75]), ...repeat(20, [4, 1]), ...repeat(230, [4, 2])]);
    expect([first.length, second.length]).toEqual([100, 1500]);
    for (const trades of [first, second]) {
      const a = analyse(input(trades, { targetR: 0.15 }), 'week');
      expect(a.targetExcluded).toBe(false);
      expect(a.reasons).toEqual(['too-little-evidence']);
    }
  });
});

describe('closing a direction: from analysis to memory', () => {
  const DIR: Direction = { info: 'w16a-probe', timescale: 'hour', market: 'fx-12' };
  /** One planned test on real, not unseen data (fixture metadata only; the trades are invented). */
  const testRecord = (tries: number): TestRecord => ({
    kind: 'test',
    id: 'test-1',
    at: '2020-01-01',
    question: 'Does it work?',
    retrospective: false,
    plan: 'A plan written before the run.',
    direction: DIR,
    data: { synthetic: false, source: 'fixture', from: '2010-01-01', to: '2010-12-31', unseen: false },
    tries,
    strategies: [],
    code: null,
  });
  const state = (a: Analysis, tries: number) => {
    const result = toResultRecord(a, { id: 'result-1', test: 'test-1', at: '2020-01-02' });
    const records: MemoryRecord[] = [testRecord(tries), result];
    const parsed = parseMemory(records.map((r) => serializeRecord(r) + '\n').join(''));
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
    const states = directionStates(parsed.memory);
    expect(states).toHaveLength(1);
    return { lesson: lessonOf(result), status: states[0].status, why: states[0].why, stateLesson: states[0].lesson };
  };

  for (const [reason, why, extra, tries] of [
    ['no-signal-before-costs', 'no-signal', [], 1],
    ['selection-luck', 'luck', LOW_SEL, 2],
  ] as const) {
    it(`parks a direction on ${reason} with a border and closes it once the target is excluded`, () => {
      const border = analyse(input([...TWO_WEEKS, ...extra], { tries }), 'week');
      expect(v(border)).toEqual({ verdict: 'failed', reasons: [reason], border: true, targetExcluded: false });
      expect(state(border, tries)).toEqual({ lesson: reason, status: 'parked', why, stateLesson: reason });
      const excluded = analyse(input([...THIRTY_WEEKS, ...extra], { tries }), 'week');
      expect(v(excluded)).toEqual({ verdict: 'failed', reasons: [reason], border: false, targetExcluded: true });
      expect(state(excluded, tries)).toEqual({ lesson: reason, status: 'closed', why, stateLesson: reason });
    });
  }

  it('does not close on a two-reason border, following lessonOf', () => {
    // Weeks 1–24 one trade alternating 3.9 / −2.1 R, six trades of 0.9 R in week 25: mean 0.9, SE 0.5, t 1.8.
    const trades = Array.from({ length: 30 }, (_, i) => trade(MONDAY + Math.min(i, 24) * WEEK + i * 60_000, 'test', i >= 24 ? 0.9 : i % 2 === 0 ? 3.9 : -2.1));
    const a = analyse(input(trades, { targetR: 1.880001 }), 'week');
    expect(v(a)).toEqual({ verdict: 'failed', reasons: ['no-signal-before-costs', 'signal-below-costs'], border: true, targetExcluded: true });
    expect(a.primary).toBe('no-signal-before-costs');
    expect(state(a, 1)).toEqual({ lesson: 'signal-below-costs', status: 'active', why: null, stateLesson: 'signal-below-costs' });
  });
});

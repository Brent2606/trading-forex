import { describe, expect, it } from 'vitest';
import type { Candle } from '../src/core/candles';
import { HOUR } from '../src/core/time';
import { analyse, compareT, type Trade } from '../src/diagnosis/analyse';
import { renderCycle } from '../scripts/cycle/report';
import { chooseVariant, isEligible, runCycle, toDiagnosis, type CycleResult } from '../scripts/cycle/run';
import { candles, donchian, hashOf, marketHours, pair, planMemory, prices, utc } from './cycleFixtures';

/** The rules of the learning cycle that no other test pins down: weeks, not days, and no forced close as a trade. */

const DAY = 24 * HOUR;
const HOURS = marketHours(utc('2010-01-01'), utc('2012-01-01'));
const SPLIT = utc('2011-01-01');

const run = (bytes: Uint8Array, genomes = [donchian(5), donchian(20), donchian(60)]): CycleResult => {
  const r = runCycle(planMemory(genomes, { sha: hashOf(bytes) }), 't-cycle', bytes);
  if (!r.ok) throw new Error(`refused: ${r.code}`);
  return r;
};

/** Forty trades on Monday to Friday of eight weeks from Monday 4 January 2010, each with the R of its week and day. */
const weeks = (r: (week: number, day: number) => number): Trade[] =>
  Array.from({ length: 40 }, (_, i) => ({ time: utc('2010-01-04', 12) + (Math.floor(i / 5) * 7 + (i % 5)) * DAY, symbol: 'EURUSD', segment: 'selection' as const, rBefore: 0, rAfter: r(Math.floor(i / 5), i % 5), regime: null }));

describe('cycle rules: the week is the unit', () => {
  // Whole weeks up or down together: many days, few independent weeks.
  const together = weeks((w) => (w % 4 === 3 ? -1 : 1));
  // The same up and down within every week, a little less on average: every week alike.
  const spread = weeks((w, d) => (d === 4 ? -1.5 : 0.9 + (w % 2) * 0.01));

  it('chooses the variant with the highest weekly t, where days would choose the other', () => {
    expect([compareT(together, spread, 'day'), compareT(together, spread, 'week')]).toEqual([1, -1]);
    expect(chooseVariant([{ id: 'a', trades: together }, { id: 'b', trades: spread }])).toEqual({ index: 1, fallback: false });
  });

  it('wants a weekly t to be eligible: thirty trades on five days of one week are not enough', () => {
    const oneWeek = Array.from({ length: 30 }, (_, i) => ({ ...together[i % 5], rAfter: 0.5 + (i % 5) * 0.1 }));
    expect(compareT(oneWeek, [], 'day')).toBe(1);
    expect(isEligible(oneWeek)).toBe(false);
    expect(chooseVariant([{ id: 'a', trades: oneWeek }, { id: 'b', trades: together }])).toEqual({ index: 1, fallback: false });
  });

  it('judges the test part per week', () => {
    const bytes = prices([pair('EURUSD', candles(HOURS, { seed: 11, start: 1.3 }))]);
    const r = run(bytes);
    const chosen = r.selection.find((v) => v.id === r.chosen)!;
    const input = { tries: r.tries, targetR: 0.1, checksFailed: false, trades: [...chosen.trades, ...r.testTrades].map(toDiagnosis) };
    expect(r.analysis).toEqual(analyse(input, 'week'));
    expect(r.analysis).not.toEqual(analyse(input, 'day'));
  });
});

describe('cycle rules: a trade still open at the split', () => {
  it('is no selection trade, also when it opened days before the split', () => {
    const spike = HOURS.filter((t) => t < SPLIT).at(-30)!;
    const bars = HOURS.map((t): Candle => (t === spike ? { t, o: 1, h: 1.01, l: 1, c: 1.01, v: 1 } : { t, o: 1, h: 1, l: 1, c: 1, v: 1 }));
    const r = run(prices([pair('EURUSD', bars, { spreadPips: 0.6 })]), [donchian(5)]);
    expect([r.selection[0].count, r.summary.across, r.testTrades.length]).toEqual([0, 1, 0]);
  });
});

describe('cycle rules: the report names the kind of prices', () => {
  const r = run(prices([pair('EURUSD', candles(HOURS, { seed: 11, start: 1.3 }))]));
  const line = (x: CycleResult) => renderCycle(x).split('\n').filter((l) => l.startsWith('- prices: '));

  it('says that invented prices tell nothing about a market, and says real prices when they are real', () => {
    expect(r.invented).toBe(true);
    expect(line(r)).toEqual(['- prices: invented; this result says nothing about a real market']);
    expect(line({ ...r, invented: false })).toEqual(['- prices: real']);
  });

  it('changes nothing else in the report', () => {
    const without = (x: CycleResult) => renderCycle(x).split('\n').filter((l) => !l.startsWith('- prices: '));
    expect(without({ ...r, invented: false })).toEqual(without(r));
  });
});

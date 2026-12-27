import { describe, expect, it } from 'vitest';
import type { Genome } from '../src/core/genome';
import { generate, planRecords } from '../src/generate/plans';
import { directionStates } from '../src/generate/rules';
import { genomeFingerprint } from '../src/memory/fingerprint';
import { checkNext, parseMemory, serializeRecord, withRecord } from '../src/memory/store';
import type { Memory } from '../src/memory/types';
import { resultRecord, runCycle, type CycleResult } from '../scripts/cycle/run';
import { renderCycle } from '../scripts/cycle/report';
import { candles, hashOf, marketHours, pair, prices, session, strategyRecord, testRecord, utc } from './cycleFixtures';

/**
 * Two complete rounds of the learning cycle on invented prices: plan, run, result, memory, next plan, run again.
 * synthetic:false and invented:false are fixture metadata only, so that the real-lesson rules apply; every price here
 * is invented from fixed seeds.
 */

const SYMBOLS = [
  ['EURUSD', 1.3],
  ['GBPUSD', 1.55],
  ['AUDUSD', 0.9],
  ['NZDUSD', 0.7],
] as const;

/** Hourly noise 0.1%; from 07:00 UTC a drift of `drift` per hour in a direction fixed per day and pair. */
function input(from: string, to: string, drift: number, spreadPips: number, seed: number): Uint8Array {
  const hours = marketHours(utc(from), utc(to) + 86_400_000);
  return prices(
    SYMBOLS.map(([symbol, start], k) => {
      const sign = (t: number) => ((Math.imul(Math.floor(t / 86_400_000) + 7919 * (k + 1) + seed, 2654435761) >>> 16) & 1 ? 1 : -1);
      const bars = candles(hours, { seed: seed * 10 + k, start, vol: 0.001, drift: (t) => (new Date(t).getUTCHours() >= 7 ? sign(t) * drift : 0) });
      return pair(symbol, bars, { spreadPips });
    }),
    false,
  );
}

/** Serialized with LF and parsed back, as the memory file would be at every round. */
function reread(m: Memory): Memory {
  const text = m.records.map((r) => serializeRecord(r) + '\n').join('');
  const parsed = parseMemory(text);
  if (!parsed.ok) throw new Error(`memory: ${JSON.stringify(parsed.errors)}`);
  expect(parsed.memory.records).toEqual(m.records);
  return parsed.memory;
}

function append(m: Memory, value: unknown): Memory {
  const checked = checkNext(m, value);
  if (!checked.ok) throw new Error(`record: ${JSON.stringify(checked.errors)}`);
  return withRecord(m, checked.record);
}

const ok = (r: ReturnType<typeof runCycle>): CycleResult => {
  if (!r.ok) throw new Error(`refused: ${r.code}`);
  return r;
};

/** Round one: the handwritten strategies and test, the run and its result. */
function roundOne(genomes: Genome[], bytes: Uint8Array) {
  const empty = parseMemory('');
  if (!empty.ok) throw new Error('empty memory');
  let m = empty.memory;
  for (const g of genomes) m = append(m, strategyRecord(g));
  m = append(m, testRecord({ id: 't-round-1', info: 'session-breakout', market: 'fx-4', synthetic: false, from: '2010-01-01', to: '2011-12-31', testFrom: '2011-01-01', targetMilliR: 500, sha: hashOf(bytes), strategies: genomes.map(genomeFingerprint) }));
  m = reread(m);
  const result = ok(runCycle(m, 't-round-1', bytes));
  const record = resultRecord(m, result, 'r-round-1', '2020-01-10');
  if (!record.ok) throw new Error('result-invalid');
  return { m: reread(withRecord(m, record.record)), result };
}

describe('learning cycle: two rounds', () => {
  const first = input('2010-01-01', '2011-12-31', 0.0002, 8, 1);
  const second = input('2012-01-01', '2013-12-31', 0.0002, 8, 2);

  for (const genomes of [[session(7, 6)], [session(7, 6), session(7, 5), session(8, 6)]]) {
    it(`finds a signal below the costs with ${genomes.length} variant(s), plans wider and runs that plan`, () => {
      const one = roundOne(genomes, first);
      expect(one.result.analysis.primary, renderCycle(one.result).slice(0, 400)).toBe('signal-below-costs');
      expect(one.result.tries).toBe(genomes.length);
      const gen = generate(one.m);
      const wider = gen.plans.find((p) => p.source === 't-round-1')!;
      expect([gen.plans[0].id, wider.action, wider.direction.timescale, wider.triesAfter]).toEqual([wider.id, 'wider', 'hour', 2 * genomes.length]);
      const made = planRecords(one.m, wider, { source: 'invented round two', from: '2012-01-01', to: '2013-12-31', judge: { targetMilliR: 500, testFrom: '2013-01-01', inputSha256: hashOf(second) } }, '2020-02-01');
      if (!made.ok) throw new Error(`plan: ${JSON.stringify(made)}`);
      let m = one.m;
      for (const r of made.records) m = append(m, r);
      m = reread(m);
      const two = ok(runCycle(m, wider.id, second));
      expect(two.tries).toBe(2 * genomes.length);
      expect(two.selection.map((v) => v.id)).toEqual(wider.variants.map((v) => v.id).sort());
      const record = resultRecord(m, two, 'r-round-2', '2020-02-10');
      if (!record.ok) throw new Error('result-invalid');
      m = reread(withRecord(m, record.record));
      const again = generate(m);
      const state = again.directions.find((d) => d.direction.market === 'fx-4' && d.direction.timescale === 'hour')!;
      expect([state.tests, state.tries, state.source]).toEqual([2, 2 * genomes.length, wider.id]);
      expect(again.plans.some((p) => p.source === 't-round-1')).toBe(false);
    });
  }

  it('closes a direction on enough invented prices without an edge', () => {
    const none = input('2010-01-01', '2011-12-31', 0, 3, 3);
    const one = roundOne([session(7, 6)], none);
    expect([one.result.analysis.primary, one.result.analysis.border, one.result.analysis.targetExcluded], renderCycle(one.result).slice(0, 400)).toEqual(['no-signal-before-costs', false, true]);
    const state = directionStates(one.m).find((d) => d.direction.market === 'fx-4')!;
    expect([state.status, state.why]).toEqual(['closed', 'no-signal']);
    expect(generate(one.m).plans).toEqual([]);
  });
});

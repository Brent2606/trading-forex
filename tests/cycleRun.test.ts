import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BtTrade } from '../src/core/backtest';
import * as backtest from '../src/core/backtest';
import type { Candle } from '../src/core/candles';
import { HOUR, isFxOpen } from '../src/core/time';
import { cell } from '../src/generate/report';
import { genomeFingerprint } from '../src/memory/fingerprint';
import { checkNext } from '../src/memory/store';
import type { CorrectionRecord, MemoryRecord, ResultRecord } from '../src/memory/types';
import { runPair } from '../scripts/holdout/backtest';
import { scheduledClosures, TEST_COSTS } from '../scripts/holdout/protocol';
import { checkPeriod, coverage, parsePrices, periodOf } from '../scripts/cycle/input';
import { chooseVariant, equityInRange, FALLBACK_TEXT, planProblem, resultRecord, runCycle, tradeCosts, type CycleResult } from '../scripts/cycle/run';
import { renderCycle } from '../scripts/cycle/report';
import { candles, donchian, hashOf, marketHours, memoryOf, pair, planMemory, prices, strategyRecord, testRecord, utc } from './cycleFixtures';

/** Every backtest goes through a spy that passes it on unchanged, so a test can count the full runs. */
vi.mock('../src/core/backtest', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/backtest')>();
  return { ...real, runBacktest: vi.fn(real.runBacktest) };
});

const ok = (r: ReturnType<typeof runCycle>): CycleResult => {
  if (!r.ok) throw new Error(`refused: ${r.code}`);
  return r;
};

// Invented prices: 2010-01-01 through 2011-12-31, split 2011-01-01.
const HOURS = marketHours(utc('2010-01-01'), utc('2012-01-01'));
const SPLIT = utc('2011-01-01');
const EUR = candles(HOURS, { seed: 11, start: 1.3 });
const G = [donchian(5), donchian(20), donchian(60)];

function setup(pairs = [pair('EURUSD', EUR)], genomes = G, o: Parameters<typeof planMemory>[1] = {}) {
  const bytes = prices(pairs);
  return { bytes, m: planMemory(genomes, { sha: hashOf(bytes), ...o }) };
}

describe('cycle run: plan refusals in order', () => {
  const ids = G.map(genomeFingerprint);
  const plan = (o: Partial<Parameters<typeof testRecord>[0]> = {}, before: MemoryRecord[] = [], after: MemoryRecord[] = []) =>
    memoryOf([...G.map((g) => strategyRecord(g)), ...before, testRecord({ strategies: ids, ...o }), ...after]);
  const withdraw = (id: string, corrects: string): CorrectionRecord => ({ kind: 'correction', id, at: '2020-01-03', corrects, note: 'Withdrawn.' });
  const result: ResultRecord = { kind: 'result', id: 'r-cycle', at: '2020-01-03', test: 't-cycle', outcome: 'aborted', reasons: [], border: false, metrics: { trades: null, beforeCosts: { meanR: null, t: null }, afterCosts: { meanR: null, t: null }, minDetectableR: null }, note: null };

  it('refuses unknown, withdrawn, retrospective, unseen, resulted and unjudged tests, first failure first', () => {
    expect(planProblem(plan(), 't-cycle')).toBeNull();
    expect(planProblem(plan(), 't-absent')).toBe('test-unknown');
    expect(planProblem(plan(), ids[0])).toBe('test-unknown');
    expect(planProblem(plan({}, [], [withdraw('c-1', 't-cycle')]), 't-cycle')).toBe('test-withdrawn');
    expect(planProblem(plan({ retrospective: true, judge: false, unseen: true }, [], [withdraw('c-1', 't-cycle')]), 't-cycle')).toBe('test-withdrawn');
    expect(planProblem(plan({ retrospective: true, judge: false, unseen: true }), 't-cycle')).toBe('test-retrospective');
    expect(planProblem(plan({ unseen: true, judge: false }), 't-cycle')).toBe('test-unseen');
    expect(planProblem(plan({ judge: false }, [], [result]), 't-cycle')).toBe('test-has-result');
    expect(planProblem(plan({}, [], [result, withdraw('c-1', 'r-cycle')]), 't-cycle')).toBeNull();
    expect(planProblem(plan({ judge: false, timescale: 'day' }), 't-cycle')).toBe('test-without-judge');
  });

  it('wants the hour, 1..8 standing normalized strategies of the direction within the tries, and data.to up to 2018-12-31', () => {
    expect(planProblem(plan({ timescale: '4-hour', strategies: [], tries: 1 }), 't-cycle')).toBe('timescale');
    expect(planProblem(plan({ strategies: [], tries: 1 }), 't-cycle')).toBe('strategies');
    expect(planProblem(plan({ tries: 2 }), 't-cycle')).toBe('strategies');
    expect(planProblem(plan({ tries: 3 }), 't-cycle')).toBeNull();
    const nine = Array.from({ length: 9 }, (_, i) => donchian(5 + i));
    const many = (n: number) => memoryOf([...nine.map((g) => strategyRecord(g)), testRecord({ strategies: nine.slice(0, n).map(genomeFingerprint) })]);
    expect([planProblem(many(1), 't-cycle'), planProblem(many(8), 't-cycle'), planProblem(many(9), 't-cycle')]).toEqual([null, null, 'strategies']);
    expect(planProblem(plan({}, [], [withdraw('c-s', ids[1])]), 't-cycle')).toBe('strategies');
    const raw = { strategy: 'donchian', params: { period: 5.5 }, slAtr: 0.8, tpAtr: 1, trend: 0, exitOnOpposite: true, sessions: 31, vol: 0 as const };
    expect(planProblem(memoryOf([strategyRecord(raw), testRecord({ strategies: [genomeFingerprint(raw)] })]), 't-cycle')).toBe('strategies');
    expect(planProblem(memoryOf([strategyRecord(null), testRecord({ strategies: ['hand-rule'] })]), 't-cycle')).toBe('strategies');
    expect(planProblem(plan({ info: 'ema-cross' }), 't-cycle')).toBe('strategies');
    expect(planProblem(plan({ to: '2018-12-31', testFrom: '2015-01-01' }), 't-cycle')).toBeNull();
    expect(planProblem(plan({ to: '2019-01-01', testFrom: '2015-01-01' }), 't-cycle')).toBe('period-after-limit');
    expect(planProblem(plan({ to: '2019-01-01', testFrom: '2015-01-01', tries: 2 }), 't-cycle')).toBe('strategies');
  });

  it('refuses a rule an earlier real test already saw on one shared day, by ID or by bet, across markets', () => {
    const other = donchian(6, 2, 3, false);
    const far = donchian(200);
    const earlier = (strategies: string[], o: Partial<Parameters<typeof testRecord>[0]> = {}) =>
      testRecord({ id: 't-early', at: '2020-01-01', synthetic: false, judge: false, retrospective: true, market: 'another market', from: '2005-01-01', to: '2010-01-01', strategies, ...o });
    const m = (e: MemoryRecord[], after: MemoryRecord[] = []) => memoryOf([...[...G, other, far].map((g) => strategyRecord(g)), ...e, testRecord({ strategies: ids }), ...after]);
    expect(planProblem(m([earlier([ids[0]])]), 't-cycle')).toBe('already-seen');
    expect(planProblem(m([earlier([ids[0]], { to: '2009-12-31' })]), 't-cycle')).toBeNull();
    expect(planProblem(m([earlier([genomeFingerprint(other)])]), 't-cycle')).toBe('already-seen');
    expect(planProblem(m([earlier([genomeFingerprint(other)], { to: '2009-12-31' })]), 't-cycle')).toBeNull();
    expect(planProblem(m([earlier([genomeFingerprint(far)])]), 't-cycle')).toBeNull();
    expect(planProblem(m([earlier([ids[2]], { from: '2011-12-31', to: '2012-06-30' })]), 't-cycle')).toBe('already-seen');
    // Withdrawn earlier tests and withdrawn earlier strategies still count; synthetic earlier ones and later ones never.
    expect(planProblem(m([earlier([genomeFingerprint(other)]), withdraw('c-e', 't-early'), withdraw('c-o', genomeFingerprint(other))]), 't-cycle')).toBe('already-seen');
    expect(planProblem(m([earlier([ids[0]], { synthetic: true })]), 't-cycle')).toBeNull();
    expect(planProblem(m([], [earlier([ids[0]], { at: '2020-01-05' })]), 't-cycle')).toBeNull();
    expect(planProblem(m([earlier([ids[0]], { retrospective: false, plan: 'x' } as never)]), 't-cycle')).toBe('already-seen');
  });

  it('uses the tries of directionStates for the direction, withdrawn tests included, never from the input', () => {
    const e = testRecord({ id: 't-old', at: '2020-01-01', synthetic: true, from: '2005-01-01', to: '2006-12-31', testFrom: '2006-01-01', tries: 5, strategies: [genomeFingerprint(G[0])] });
    const bytes = prices([pair('EURUSD', EUR)]);
    const mm = memoryOf([...G.map((g) => strategyRecord(g)), e, withdraw('c-old', 't-old'), testRecord({ strategies: [genomeFingerprint(G[0])], sha: hashOf(bytes), tries: 1 })]);
    expect(ok(runCycle(mm, 't-cycle', bytes)).tries).toBe(6);
  });
});

describe('cycle run: input refusals in order', () => {
  const one = [donchian(5)];
  it('checks the hash of the raw bytes before parsing, then the input, its kind and the period', () => {
    const { bytes, m } = setup([pair('EURUSD', EUR)], one);
    const changed = bytes.slice();
    changed[changed.length - 3] ^= 1;
    expect(runCycle(m, 't-cycle', changed)).toEqual({ ok: false, code: 'input-hash' });
    expect(runCycle(memoryOf([]), 't-cycle', changed)).toEqual({ ok: false, code: 'test-unknown' });
    const bad = new TextEncoder().encode('{"SECRET":1}');
    expect(runCycle(planMemory(one, { sha: hashOf(bad) }), 't-cycle', bad)).toEqual({ ok: false, code: 'input-invalid' });
    const real = prices([pair('EURUSD', EUR)], false);
    expect(runCycle(planMemory(one, { sha: hashOf(real) }), 't-cycle', real)).toEqual({ ok: false, code: 'input-kind' });
    expect(runCycle(planMemory(one, { sha: hashOf(real), synthetic: false }), 't-cycle', real).ok).toBe(true);
  });

  it('refuses bars outside the period, then closed hours, per pair in input order', () => {
    const before = { ...EUR[0], t: utc('2009-12-31', 23) };
    const closed = { ...EUR[0], t: utc('2010-01-02', 12) };
    const run = (pairs: ReturnType<typeof pair>[]) => {
      const bytes = prices(pairs);
      const r = runCycle(planMemory(one, { sha: hashOf(bytes) }), 't-cycle', bytes);
      return r.ok ? 'ok' : r.code;
    };
    expect(run([pair('EURUSD', [before, ...EUR])])).toBe('prices-outside-period');
    expect(run([pair('EURUSD', [...EUR, { ...EUR[0], t: utc('2012-01-01') }])])).toBe('prices-outside-period');
    const sorted = [...EUR, closed].sort((a, b) => a.t - b.t);
    expect(run([pair('EURUSD', sorted)])).toBe('market-closed');
    expect(run([pair('EURUSD', sorted), pair('GBPUSD', [before, ...EUR])])).toBe('market-closed');
    expect(run([pair('GBPUSD', EUR.slice(0, 100)), pair('EURUSD', sorted)])).toBe('prices-incomplete');
    expect(run([pair('EURGBP', EUR), pair('EURUSD', EUR)])).toBe('conversion-missing');
    expect(run([pair('EURGBP', EUR), pair('USDJPY', EUR.slice(0, 100))])).toBe('prices-incomplete');
  });

  it('accepts data.to 2018-12-31 with a last bar ending at 2019-01-01 00:00 UTC and refuses one an hour later', () => {
    const hours = marketHours(utc('2017-01-01'), utc('2019-01-01'));
    const late = candles(hours, { seed: 5, start: 1.1 });
    expect(late[late.length - 1].t).toBe(utc('2018-12-31', 23));
    const period = periodOf('2017-01-01', '2018-01-01', '2018-12-31');
    const input = (bars: Candle[]) => {
      const p = parsePrices(prices([pair('EURUSD', bars)]));
      if (!p.ok) throw new Error('fixture');
      return p.input;
    };
    expect(checkPeriod(input(late), period).ok).toBe(true);
    expect(checkPeriod(input([...late, { ...late[late.length - 1], t: utc('2019-01-01') }]), period)).toEqual({ ok: false, code: 'prices-outside-period' });
    const bytes = prices([pair('EURUSD', late)]);
    const m = (to: string) => planMemory([donchian(5)], { sha: hashOf(bytes), from: '2017-01-01', to, testFrom: '2018-01-01' });
    expect(runCycle(m('2018-12-31'), 't-cycle', bytes).ok).toBe(true);
    expect(runCycle(m('2019-01-01'), 't-cycle', bytes)).toEqual({ ok: false, code: 'period-after-limit' });
  });

  it('allows exactly 3% missing expected hours in each part, the other complete, and refuses one more', () => {
    const period = periodOf('2010-01-01', '2011-01-12', '2012-01-31');
    const closures = scheduledClosures(period.start, period.end);
    const all = marketHours(period.start, period.end);
    const expected = (t: number) => isFxOpen(t) && !closures.some(([a, b]) => a <= t && t < b);
    const first = all.filter((t) => t < period.split && expected(t));
    const second = all.filter((t) => t >= period.split && expected(t));
    expect([first.length, second.length]).toEqual([6400, 6600]);
    expect(coverage(new Set(all), period.start, period.split, closures)).toEqual({ expected: 6400, missing: 0 });
    const bars = candles(all, { seed: 9, start: 1.2 });
    const check = (drop: ReadonlySet<number>, keepClosures = true) => {
      const kept = bars.filter((c) => !drop.has(c.t) && (keepClosures || expected(c.t)));
      const p = parsePrices(prices([pair('EURUSD', kept)]));
      if (!p.ok) throw new Error('fixture');
      const r = checkPeriod(p.input, period);
      return r.ok ? 'ok' : r.code;
    };
    const every = (list: number[], n: number) => new Set(list.filter((_, i) => i % 30 === 7).slice(0, n));
    expect(every(first, 193).size).toBe(193);
    expect(check(every(first, 192))).toBe('ok');
    expect(check(every(first, 193))).toBe('prices-incomplete');
    expect(check(every(second, 198))).toBe('ok');
    expect(check(every(second, 199))).toBe('prices-incomplete');
    // The scheduled closures of Christmas and New Year are not missing; optional bars there do not compensate.
    expect(check(new Set(), false)).toBe('ok');
    expect(all.length - first.length - second.length).toBeGreaterThan(0);
    expect(check(every(second, 199), true)).toBe('prices-incomplete');
    const p = parsePrices(prices([pair('EURUSD', bars.filter((c) => !every(second, 198).has(c.t)))]));
    if (!p.ok) throw new Error('fixture');
    const { start, split, end } = period;
    const sha = hashOf(prices([pair('EURUSD', bars.filter((c) => !every(second, 198).has(c.t)))]));
    expect(checkPeriod(p.input, { start, split, end }).ok).toBe(true);
    expect(sha).toHaveLength(64);
  });

  it('converts a cross with the last close before the split of its quote USD pair, or its reciprocal', () => {
    const input = (pairs: ReturnType<typeof pair>[]) => {
      const p = parsePrices(prices(pairs));
      if (!p.ok) throw new Error('fixture');
      return p.input;
    };
    const period = periodOf('2010-01-01', '2011-01-01', '2011-12-31');
    const gbp = candles(HOURS, { seed: 2, start: 1.5 });
    const chf = candles(HOURS, { seed: 3, start: 1.05 });
    const lastBefore = (bars: Candle[]) => bars.filter((c) => c.t < SPLIT).pop()!.c;
    expect(checkPeriod(input([pair('EURGBP', EUR), pair('GBPUSD', gbp), pair('USDCHF', chf), pair('EURCHF', EUR), pair('EURUSD', EUR)]), period)).toEqual({
      ok: true,
      conv: [{ kind: 'const', k: lastBefore(gbp) }, { kind: 'one' }, { kind: 'inverse' }, { kind: 'const', k: 1 / lastBefore(chf) }, { kind: 'one' }],
    });
    expect(checkPeriod(input([pair('EURCHF', EUR), pair('EURUSD', EUR)]), period)).toEqual({ ok: false, code: 'conversion-missing' });
  });
});

/** The sawtooth: opens at 1 + 0.00005 × (i mod 20) and closes 0.00005 higher; from bar `from` on everything moves by `shift`. */
function sawtooth(times: readonly number[], shift = 0, from = Infinity): Candle[] {
  return times.map((t, i) => {
    const o = 1 + 0.00005 * (i % 20) + (i >= from ? shift : 0);
    return { t, o: round(o), h: round(o + 0.00005), l: round(o), c: round(o + 0.00005), v: 1 };
  });
}
const round = (x: number) => Math.round(x * 1e6) / 1e6;

describe('cycle run: the account and every trade', () => {
  it('checks the equity helper at both inclusive bounds and just outside', () => {
    expect(equityInRange([1e20, 1e200, 1e100])).toBe(true);
    expect(equityInRange(new Float64Array([1e20]))).toBe(true);
    for (const v of [1e20 * (1 - 1e-15), 1e200 * (1 + 1e-15), NaN, Infinity, -Infinity, -1e100, 0]) expect(equityInRange([1e100, v])).toBe(false);
    expect(equityInRange([])).toBe(true);
  });

  const bar = (t: number): Candle => ({ t, o: 1, h: 1, l: 1, c: 1, v: 1 });
  const trade = (o: Partial<BtTrade>): BtTrade => ({ side: 'buy', entryIdx: 1, exitIdx: 2, entry: 1, exit: 1, units: 1, pips: 0, net: 0, risk: 1, reason: 'sl', ...o });
  // Bar 1 opens at 21:00 UTC on a winter Wednesday, the 17:00 New York rollover (4×); bar 2 at 10:00 UTC on Thursday.
  const BARS = [bar(utc('2010-01-13', 20)), bar(utc('2010-01-13', 22)), bar(utc('2010-01-14', 10))];
  const PAIR = { spreadPips: 2, pip: 0.0001, conv: { kind: 'one' as const } };

  it('takes the spread of the entry bar for a buy and of the exit bar for a sell, and reconciles exactly', () => {
    const fin = { nights: 1, financing: 0.25, net: 0, r: -1.5 };
    const buy = tradeCosts(trade({ units: 1000, risk: 2 }), fin, BARS, PAIR)!;
    const sell = tradeCosts(trade({ side: 'sell', units: 1000, risk: 2 }), fin, BARS, PAIR)!;
    expect(backtest.rolloverSessionSpreadMult(BARS[1].t)).toBe(4);
    const spread = (t: number) => BigInt(Math.round(((2 * backtest.rolloverSessionSpreadMult(t) * 0.0001 * 1000 * 1) / 2) * 1e6));
    expect(buy.spread).toBe(spread(BARS[1].t));
    expect(sell.spread).toBe(spread(BARS[2].t));
    expect(buy.spread).not.toBe(sell.spread);
    for (const c of [buy, sell]) {
      expect(c.commission).toBe(BigInt(Math.round(((2 * (3.5 / 100_000) * 1000) / 2) * 1e6)));
      expect(c.swap).toBe(125_000n);
      expect(c.before - c.spread - c.commission - c.swap).toBe(c.after);
      expect(c.after).toBe(-1_500_000n);
    }
    // A credit swap lowers the value before costs.
    const credit = tradeCosts(trade({ units: 1000, risk: 2 }), { ...fin, financing: -0.25 }, BARS, PAIR)!;
    expect(credit.swap).toBe(-125_000n);
    expect(credit.before).toBe(buy.before - 250_000n);
  });

  it('gives 10,004 micro-R commission for 7.146071428571428e99 units at a risk of 5e97', () => {
    const c = tradeCosts(trade({ units: 7.146071428571428e99, risk: 5e97 }), { nights: 0, financing: 0, net: 0, r: 0.5 }, BARS, PAIR)!;
    expect(c.commission).toBe(10_004n);
    expect(TEST_COSTS.commissionPerLot).toBe(3.5);
  });

  it('refuses a trade without a finite r within 1000 R, or with more than 1000 R before costs', () => {
    const t = trade({ units: 1, risk: 1 });
    expect(tradeCosts(t, { nights: 0, financing: 0, net: 0, r: null }, BARS, PAIR)).toBeNull();
    expect(tradeCosts(t, { nights: 0, financing: 0, net: 0, r: NaN }, BARS, PAIR)).toBeNull();
    expect(tradeCosts(t, { nights: 0, financing: 0, net: 0, r: 1000.000001 }, BARS, PAIR)).toBeNull();
    expect(tradeCosts(t, { nights: 0, financing: 0, net: 0, r: -1000.000001 }, BARS, PAIR)).toBeNull();
    expect(tradeCosts(t, { nights: 0, financing: 0, net: 0, r: -1000 }, BARS, PAIR)).not.toBeNull();
    expect(tradeCosts(t, { nights: 0, financing: -0.5, net: 0, r: -1000 }, BARS, PAIR)).toBeNull();
    expect(tradeCosts(t, { nights: 0, financing: 0, net: 0, r: -999.7 }, BARS, PAIR)).not.toBeNull();
    // 999.7 R after and 1000.2 R before is refused; 999.9 R before is accepted.
    const big = tradeCosts(t, { nights: 0, financing: 0.5 - 0.00047, net: 0, r: 999.7 }, BARS, PAIR);
    expect(big).toBeNull();
    const fine = tradeCosts(t, { nights: 0, financing: 0.2 - 0.00047, net: 0, r: 999.7 }, BARS, PAIR)!;
    expect(fine.before).toBeLessThanOrEqual(1_000_000_000n);
    expect(Number(fine.before)).toBeCloseTo(999.9e6, -3);
  });

  it('keeps the trades of a rule that loses for six years', () => {
    const hours = marketHours(utc('2010-01-01'), utc('2016-01-01'));
    const bars = candles(hours, { seed: 21, start: 1.3, vol: 0.0015 });
    const bytes = prices([pair('EURUSD', bars, { spreadPips: 8 })]);
    const r = ok(runCycle(planMemory([donchian(5)], { sha: hashOf(bytes), from: '2010-01-01', to: '2015-12-31', testFrom: '2013-01-01' }), 't-cycle', bytes));
    const year = (t: number) => new Date(t).getUTCFullYear();
    const firstYear = r.selection[0].trades.filter((t) => year(t.signalT) === 2010).length;
    const lastYear = r.testTrades.filter((t) => year(t.signalT) === 2015).length;
    expect(r.testTrades.reduce((s, t) => s + t.after, 0n)).toBeLessThan(0n);
    expect(firstYear).toBeGreaterThan(300);
    expect(lastYear).toBeGreaterThan(firstYear / 2);
  });

  it('refuses an account that falls out of range on a sustained 30-pip spread loss', () => {
    const bytes = prices([pair('EURUSD', sawtooth(HOURS), { spreadPips: 30 })]);
    expect(runCycle(planMemory([donchian(5)], { sha: hashOf(bytes) }), 't-cycle', bytes)).toEqual({ ok: false, code: 'account-out-of-range' });
  });

  it('refuses a gap loss of 200..1000 R and below -1000 R on the account, and a gain over 1000 R as a trade without r', () => {
    const plain = prices([pair('EURUSD', sawtooth(HOURS), { spreadPips: 0.6 })]);
    const base = ok(runCycle(planMemory([donchian(5)], { sha: hashOf(plain) }), 't-cycle', plain));
    const held = base.selection[0].trades.find((t) => t.side === 'buy' && t.exitT > t.entryT + HOUR)!;
    expect(held).toBeDefined();
    const k = HOURS.indexOf(held.exitT);
    const run = (shift: number) => {
      const bytes = prices([pair('EURUSD', sawtooth(HOURS, shift, k), { spreadPips: 0.6 })]);
      const r = runCycle(planMemory([donchian(5)], { sha: hashOf(bytes) }), 't-cycle', bytes);
      return r.ok ? 'ok' : r.code;
    };
    expect(run(-0.04)).toBe('account-out-of-range');
    expect(run(0.2)).toBe('trade-without-r');
    expect(run(-0.2)).toBe('account-out-of-range');
  });
});

describe('cycle run: selection sees no later price', () => {
  const symbols = [
    ['EURUSD', 1.3, 31],
    ['GBPUSD', 1.5, 32],
    ['EURGBP', 0.87, 33],
  ] as const;
  const input = (later: number) =>
    prices(symbols.map(([s, start, seed]) => pair(s, candles(HOURS, { seed, start, reseedAt: { t: SPLIT, seed: seed * 100 + later } }), { spreadPips: s === 'EURGBP' ? 1.2 : 0.9 })));
  const A = input(1);
  const B = input(2);
  const runA = ok(runCycle(planMemory(G, { sha: hashOf(A) }), 't-cycle', A));
  const runB = ok(runCycle(planMemory(G, { sha: hashOf(B) }), 't-cycle', B));

  it('gives the same choice and exactly the same selection trades for every variant, EURGBP included', () => {
    expect(hashOf(A)).not.toBe(hashOf(B));
    const pa = parsePrices(A);
    const pb = parsePrices(B);
    if (!pa.ok || !pb.ok) throw new Error('fixture');
    for (let k = 0; k < 3; k++) {
      const after = (p: typeof pa) => p.input.pairs[k].candles.filter((c) => c.t >= SPLIT);
      expect(after(pa).every((c, i) => c.o !== after(pb)[i].o || c.c !== after(pb)[i].c)).toBe(true);
      expect(pa.input.pairs[k].candles.filter((c) => c.t < SPLIT)).toEqual(pb.input.pairs[k].candles.filter((c) => c.t < SPLIT));
    }
    expect(runA.chosen).toBe(runB.chosen);
    expect(runA.selection).toEqual(runB.selection);
    expect(runA.selection.every((v) => v.trades.some((t) => t.symbol === 'EURGBP'))).toBe(true);
    expect(runA.testTrades).not.toEqual(runB.testTrades);
  });

  it('selects on the same trades as the whole run gives with signal and exit before the split', () => {
    const p = parsePrices(A);
    if (!p.ok) throw new Error('fixture');
    const chosen = G.find((g) => genomeFingerprint(g) === runA.chosen)!;
    const eur = p.input.pairs[0];
    const pr = runPair(chosen, eur.candles, { symbol: 'EURUSD', pip: eur.pip, spreadPips: eur.spreadPips, conv: { kind: 'one' } }, { ...TEST_COSTS, startBalance: 1e100 }, { start: utc('2010-01-01') }, 'variabel', eur.rates);
    const whole = pr.trades.filter((t) => eur.candles[t.exitIdx].t < SPLIT).map((t, i) => [eur.candles[t.entryIdx - 1].t, eur.candles[t.exitIdx].t, t.reason, BigInt(Math.round(pr.fin[i].r! * 1e6))]);
    const sel = runA.selection.find((v) => v.id === runA.chosen)!.trades.filter((t) => t.symbol === 'EURUSD').map((t) => [t.signalT, t.exitT, t.reason, t.after]);
    expect(sel).toEqual(whole);
    expect(sel.length).toBeGreaterThan(100);
  });

  it('keeps every test trade at or after the split, in pair order then engine order, and accounts exactly', () => {
    expect(runA.testTrades.every((t) => t.signalT >= SPLIT && t.segment === 'test')).toBe(true);
    const order = runA.testTrades.map((t) => symbols.findIndex(([s]) => s === t.symbol));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    for (const t of [...runA.testTrades, ...runA.selection.flatMap((v) => v.trades)]) expect(t.before - t.spread - t.commission - t.swap).toBe(t.after);
    expect(runA.pairs).toEqual(['EURUSD', 'GBPUSD', 'EURGBP']);
    expect(runA.analysis.testCount).toBe(runA.testTrades.length);
    expect(runA.analysis.selectionCount).toBe(runA.selection.find((v) => v.id === runA.chosen)!.count);
  });

  it('runs only the chosen variant on the whole period, deterministically and whatever the plan order', () => {
    const spy = vi.mocked(backtest.runBacktest);
    spy.mockClear();
    const again = ok(runCycle(planMemory(G, { sha: hashOf(A) }), 't-cycle', A));
    const full = spy.mock.calls.filter(([cfg]) => cfg.candles[cfg.candles.length - 1].t >= SPLIT);
    expect([spy.mock.calls.length, full.length]).toEqual([3 * 3 + 3, 3]);
    expect(again).toEqual(runA);
    const reversed = ok(runCycle(planMemory([...G].reverse(), { sha: hashOf(A) }), 't-cycle', A));
    expect(reversed).toEqual(runA);
  });

  it('writes the note and the record, and refuses an invalid one with result-invalid only', () => {
    const s = runA.summary;
    const n = (x: bigint) => (Number(x) / 1e6).toFixed(4);
    expect(runA.note).toBe(
      `Chosen ${runA.chosen}. Input ${hashOf(A).slice(0, 12)}. Exits: sl ${s.exits.sl.count} ${n(s.exits.sl.sumAfter)} R, tp ${s.exits.tp.count} ${n(s.exits.tp.sumAfter)} R, ` +
        `signal ${s.exits.signal.count} ${n(s.exits.signal.sumAfter)} R, end ${s.exits.end.count} ${n(s.exits.end.sumAfter)} R. ` +
        `Mean costs: spread ${s.meanCosts.spread!.toFixed(4)} R, commission ${s.meanCosts.commission!.toFixed(4)} R, swap ${s.meanCosts.swap!.toFixed(4)} R. ` +
        `Losers that won before costs: ${runA.testTrades.filter((t) => t.after < 0n && t.before > 0n).length}. Across the split: ${s.across}.`,
    );
    expect(runA.note.length).toBeLessThanOrEqual(1000);
    expect(s.exits.sl.count + s.exits.tp.count + s.exits.signal.count + s.exits.end.count).toBe(runA.testTrades.length);
    const m = planMemory(G, { sha: hashOf(A) });
    const rec = resultRecord(m, runA, 'r-cycle', '2020-01-05');
    if (!rec.ok) throw new Error('expected a record');
    expect(checkNext(m, rec.record).ok).toBe(true);
    expect([rec.record.note, rec.record.test, rec.record.metrics.trades]).toEqual([runA.note, 't-cycle', runA.testTrades.length]);
    expect(resultRecord(m, runA, genomeFingerprint(G[0]), '2020-01-05')).toEqual({ ok: false, code: 'result-invalid' });
    expect(resultRecord(m, runA, 'r-cycle', '2020-13-01')).toEqual({ ok: false, code: 'result-invalid' });
  });

  it('reports counts and R only: the escaped market, the pairs in order, no unchosen test figure, no price and no source', () => {
    const market = 'fx *bold* | [x](y) <b>';
    const mm = planMemory(G, { sha: hashOf(A), market });
    const r = ok(runCycle(mm, 't-cycle', A));
    const text = renderCycle(r);
    expect(text.startsWith('The chosen variant did not pass after costs')).toBe(true);
    expect(text).toContain(`- market: ${cell(market)} (EURUSD, GBPUSD, EURGBP)`);
    expect(text).not.toContain(market);
    expect(text).toContain('Stop slippage is not added back');
    expect(text.endsWith(renderDiagnosis(r))).toBe(true);
    for (const v of r.selection) expect(text).toContain(`| ${v.id} | ${v.count} |`);
    for (const id of r.selection.map((v) => v.id).filter((id) => id !== r.chosen)) expect(text.split(id).length).toBe(2);
    expect(text).not.toContain('invented fixture');
    expect(text).not.toContain('"source"');
    expect(text).not.toContain('invented');
    const p = parsePrices(A);
    if (!p.ok) throw new Error('fixture');
    const values = new Set(p.input.pairs.flatMap((q) => q.candles.slice(0, 50).flatMap((c) => [c.o, c.h, c.l, c.c].map(String))));
    expect([...values].filter((v) => v.length > 5 && text.includes(v))).toEqual([]);
    const passed = renderCycle({ ...r, analysis: { ...r.analysis, verdict: 'passed', primary: null, reasons: [] } });
    expect(passed.split('\n')[0]).toContain('candidate, not proof; only the final test counts');
    const lines = text.split('\n');
    for (const e of ['sl', 'tp', 'signal', 'end'] as const) {
      const row = lines.find((l) => l.startsWith(`| ${e} |`))!;
      expect(row.includes('too few to say anything')).toBe(r.summary.exits[e].count < 30);
    }
  });
});

const renderDiagnosis = (r: CycleResult) => renderCycle(r).slice(renderCycle(r).indexOf('# Failure analysis'));

describe('cycle run: the split and the choice', () => {
  const flat = (spikes: number[]) =>
    HOURS.map((t): Candle => (spikes.includes(t) ? { t, o: 1, h: 1.001, l: 1, c: 1.001, v: 1 } : { t, o: 1, h: 1, l: 1, c: 1, v: 1 }));
  const runFlat = (spikes: number[]) => {
    const bytes = prices([pair('EURUSD', flat(spikes), { spreadPips: 0.6 })]);
    return ok(runCycle(planMemory([donchian(5)], { sha: hashOf(bytes) }), 't-cycle', bytes));
  };

  it('counts a trade with its signal one hour before the split in neither part, and one at the split in the test part', () => {
    // A weekday split: 2010-01-01 through 2012-01-31, split Wednesday 2011-01-12.
    const split = utc('2011-01-12');
    const hours = marketHours(utc('2010-01-01'), utc('2012-02-01'));
    expect(isFxOpen(split - HOUR) && isFxOpen(split)).toBe(true);
    const run = (spike: number) => {
      const bars = hours.map((t): Candle => (t === spike ? { t, o: 1, h: 1.001, l: 1, c: 1.001, v: 1 } : { t, o: 1, h: 1, l: 1, c: 1, v: 1 }));
      const bytes = prices([pair('EURUSD', bars, { spreadPips: 0.6 })]);
      return ok(runCycle(planMemory([donchian(5)], { sha: hashOf(bytes), to: '2012-01-31', testFrom: '2011-01-12' }), 't-cycle', bytes));
    };
    const before = run(split - HOUR);
    expect([before.testTrades.length, before.summary.across, before.selection[0].count]).toEqual([0, 1, 0]);
    expect(before.note).toContain('Across the split: 1.');
    const at = run(split);
    expect([at.testTrades.length, at.summary.across, at.testTrades[0].signalT, at.testTrades[0].entryT]).toEqual([1, 0, split, split + HOUR]);
    expect(at.fallback).toBe(true);
    expect(renderCycle(at)).toContain(FALLBACK_TEXT);
    expect(FALLBACK_TEXT).toBe('No variant had both at least 30 selection trades and a computable weekly t.');
    expect(at.note).toContain('Mean costs: spread ');
    const none = runFlat([]);
    expect(none.note).toContain('Exits: sl 0 0.0000 R, tp 0 0.0000 R, signal 0 0.0000 R, end 0 0.0000 R. Mean costs: spread – R, commission – R, swap – R.');
  });

  /** n trades a day apart from a Monday in 2010, alternating so that every week holds a different mean. */
  const trades = (n: number, scale = 1) =>
    Array.from({ length: n }, (_, i) => ({ time: utc('2010-01-04') + i * 86_400_000 * 2, symbol: 'EURUSD', segment: 'selection' as const, rBefore: 0, rAfter: scale * (i % 3 === 0 ? -0.5 : 1), regime: null }));

  it('lets an exactly equal t go to the smallest ID and never lets 29 trades win from 30', () => {
    expect(chooseVariant([{ id: 'b', trades: trades(40) }, { id: 'a', trades: trades(40, 2) }])).toEqual({ index: 1, fallback: false });
    expect(chooseVariant([{ id: 'a', trades: trades(40) }, { id: 'b', trades: trades(40, 2) }])).toEqual({ index: 0, fallback: false });
    const strong = trades(29).map((t, i) => ({ ...t, rAfter: 1 + (i % 2) * 0.01 }));
    expect(chooseVariant([{ id: 'a', trades: strong }, { id: 'b', trades: trades(30) }])).toEqual({ index: 1, fallback: false });
    expect(chooseVariant([{ id: 'a', trades: [...strong, strong[0]] }, { id: 'b', trades: trades(30) }])).toEqual({ index: 0, fallback: false });
    expect(chooseVariant([{ id: 'c', trades: strong }, { id: 'b', trades: [] }])).toEqual({ index: 1, fallback: true });
    // A computable weekly t is needed: thirty trades in one trading week have none.
    const oneWeek = Array.from({ length: 30 }, (_, i) => ({ ...trades(1)[0], time: utc('2010-01-05') + i * 60_000, rAfter: i % 2 }));
    expect(chooseVariant([{ id: 'a', trades: oneWeek }, { id: 'b', trades: trades(30) }])).toEqual({ index: 1, fallback: false });
  });
});

describe('cycle run: locked by construction', () => {
  const root = join(__dirname, '..');
  /** Every module specifier a source imports or re-exports: type-only, multi-line and side-effect forms included. */
  function specifiers(source: string): string[] {
    const out: string[] = [];
    for (const m of source.matchAll(/(?:^|[\n;])\s*(?:import|export)\b(?!\s*\()[^;'"]*?\bfrom\s*(['"])([^'"]+)\1/g)) out.push(m[2]);
    for (const m of source.matchAll(/(?:^|[\n;])\s*import\s*(['"])([^'"]+)\1/g)) out.push(m[2]);
    return out;
  }
  /** The names a source imports from one module. */
  const named = (source: string, spec: string) =>
    [...source.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*'([^']+)'/g)].filter((m) => m[2] === spec).flatMap((m) => m[1].split(',').map((n) => n.trim().replace(/^type\s+/, '')).filter((n) => n !== ''));
  const HOLDOUT: Record<string, readonly string[]> = {
    '../holdout/backtest': ['runPair', 'PairMeta'],
    '../holdout/protocol': ['TEST_COSTS', 'parseJson', 'exactKeys', 'sha256', 'scheduledClosures', 'expectedHour', 'Refusal', 'MAX_PRICE_FILE_BYTES', 'Closure'],
    '../holdout/selection': ['parseBars'],
    '../holdout/decision': ['microR'],
  };
  const allowed = (s: string) => /^\.\.\/\.\.\/src\/(core|memory|diagnosis)\/[a-zA-Z]+$/.test(s) || ['../../src/generate/rules', '../../src/generate/report', './input', './run', './report'].includes(s) || Object.hasOwn(HOLDOUT, s);

  it('finds every import form in a sample', () => {
    const sample = "import a from 'a';\nimport type { B } from \"b\";\nimport {\n  c,\n  type D,\n} from 'c';\nimport 'd';\nexport { e } from 'e';\nexport * from 'f';\n";
    expect(specifiers(sample).sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  for (const file of ['input.ts', 'run.ts', 'report.ts']) {
    it(`scripts/cycle/${file} imports only what it may and reads no file, argument, environment or network`, () => {
      const source = readFileSync(join(root, 'scripts', 'cycle', file), 'utf8');
      const found = specifiers(source);
      expect(found.length).toBeGreaterThan(0);
      for (const s of found) expect(allowed(s), s).toBe(true);
      for (const [spec, names] of Object.entries(HOLDOUT)) for (const n of named(source, spec)) expect(names).toContain(n);
      for (const n of named(source, '../../src/generate/report')) expect(n).toBe('cell');
      expect(source).not.toMatch(/node:|\bprocess\b|\bfetch\b|\brequire\b|\bimport\s*\(|getBuiltinModule|globalThis|Math\.random|Date\.now|new Date\b|performance\.now|-cli'/);
    });
  }

  it('has no production caller: only tests import the cycle, and bot, core and ui stay independent', () => {
    const files: string[] = [];
    const walk = (p: string) => {
      for (const f of readdirSync(p)) {
        const q = join(p, f);
        if (statSync(q).isDirectory()) walk(q);
        else if (/\.(ts|tsx|js|mjs|cjs)$/.test(f)) files.push(q);
      }
    };
    for (const d of ['src', 'bot', 'scripts']) walk(join(root, d));
    const outside = files.filter((f) => !relative(root, f).startsWith(join('scripts', 'cycle')));
    expect(outside.length).toBeGreaterThan(10);
    expect(outside.filter((f) => /cycle[\\/](input|run|report)|scripts[\\/]+cycle/.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f))).toEqual([]);
    const isolated = files.filter((f) => /^(bot|src[\\/](core|ui))[\\/]/.test(relative(root, f)));
    expect(isolated.filter((f) => specifiers(readFileSync(f, 'utf8')).some((s) => /(^|\/)(memory|diagnosis|generate|holdout|cycle)\//.test(s))).map((f) => relative(root, f))).toEqual([]);
    expect(readFileSync(join(root, 'package.json'), 'utf8')).not.toContain('cycle');
  });
});

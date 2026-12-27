import { afterEach, describe, expect, it, vi } from 'vitest';
import { luckBar } from '../src/core/evidence';
import { validateRecord } from '../src/memory/validate';
import { analyse, compareT, dyadic, parseInput, toResultRecord, type Analysis, type Input, type Segment, type Trade } from '../src/diagnosis/analyse';

/** Synthetic trades only, at fixed UTC times: nothing here depends on the host clock, timezone or market data. */

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Monday 2025-01-06 10:00 UTC. */
const BASE = Date.UTC(2025, 0, 6, 10);
const MARKER = 'QX7MARKER';

const TRADE = { time: BASE, symbol: 'EURUSD', segment: 'test', rBefore: 0.5, rAfter: 0.25, regime: null };
const valid = (o: Record<string, unknown> = {}) => ({ tries: 3, targetR: 0.2, checksFailed: false, trades: [TRADE], ...o });
const withTrade = (o: Record<string, unknown>, index = 0) => valid({ trades: [...Array(index).fill(TRADE), { ...TRADE, ...o }] });
const without = (o: Record<string, unknown>, key: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));
const err = (v: unknown) => {
  const r = parseInput(v);
  if (r.ok) throw new Error('expected an error');
  return r.error;
};
const ok = (v: unknown) => {
  const r = parseInput(v);
  if (!r.ok) throw new Error(`expected no error, got ${JSON.stringify(r.error)}`);
  return r.input;
};

describe('diagnosis input: top level', () => {
  it('needs an object', () => {
    for (const v of [null, [], [valid()], 'x', 1, true, false]) expect(err(v)).toEqual({ code: 'not-object' });
  });

  it('rejects an unknown key before any field problem, without naming it', () => {
    expect(err(valid({ [MARKER]: 1 }))).toEqual({ code: 'unknown-field' });
    expect(err({ [MARKER]: 1 })).toEqual({ code: 'unknown-field' });
    expect(err({ ...valid({ tries: 'x', trades: 5 }), extra: 1 })).toEqual({ code: 'unknown-field' });
    expect(err(JSON.parse(`{"__proto__":{},"tries":1,"targetR":1,"checksFailed":false,"trades":[]}`))).toEqual({ code: 'unknown-field' });
    expect(err(JSON.parse(`{"constructor":1,"tries":1,"targetR":1,"checksFailed":false,"trades":[]}`))).toEqual({ code: 'unknown-field' });
    expect(err(JSON.parse(`{"__proto__":null}`))).toEqual({ code: 'unknown-field' });
  });

  it('checks the keys in schema order, each fully before the next', () => {
    for (const key of ['tries', 'targetR', 'checksFailed', 'trades']) expect(err(without(valid(), key))).toEqual({ code: 'missing-field', field: key });
    expect(err({})).toEqual({ code: 'missing-field', field: 'tries' });
    expect(err(valid({ tries: 0, targetR: 'x' }))).toEqual({ code: 'bad-value', field: 'tries' });
    expect(err(without(valid({ tries: 1.5 }), 'targetR'))).toEqual({ code: 'bad-value', field: 'tries' });
    expect(err(valid({ targetR: 0, checksFailed: 1 }))).toEqual({ code: 'bad-value', field: 'targetR' });
    expect(err(without(valid({ targetR: '1' }), 'tries'))).toEqual({ code: 'missing-field', field: 'tries' });
    expect(err(valid({ checksFailed: 'no', trades: null }))).toEqual({ code: 'bad-type', field: 'checksFailed' });
    expect(err(without(valid({ checksFailed: null }), 'trades'))).toEqual({ code: 'bad-type', field: 'checksFailed' });
    expect(err(valid({ trades: {} }))).toEqual({ code: 'bad-type', field: 'trades' });
    expect(err(valid({ trades: null }))).toEqual({ code: 'bad-type', field: 'trades' });
  });

  it('checks tries, targetR and checksFailed bounds and types', () => {
    for (const tries of [1, 2, 1_000_000_000]) expect(ok(valid({ tries })).tries).toBe(tries);
    for (const tries of [0, -1, 1.5, 1_000_000_001, JSON.parse('1e400')]) expect(err(valid({ tries }))).toEqual({ code: 'bad-value', field: 'tries' });
    for (const tries of ['1', null, true, [1]]) expect(err(valid({ tries }))).toEqual({ code: 'bad-type', field: 'tries' });
    for (const targetR of [0.001, 1, 1000]) expect(ok(valid({ targetR })).targetR).toBe(targetR);
    for (const targetR of [0.000999, 0, -1, 1000.000001, JSON.parse('1e400'), JSON.parse('-1e400')]) expect(err(valid({ targetR }))).toEqual({ code: 'bad-value', field: 'targetR' });
    expect(err(valid({ targetR: '1' }))).toEqual({ code: 'bad-type', field: 'targetR' });
    for (const checksFailed of [true, false]) expect(ok(valid({ checksFailed })).checksFailed).toBe(checksFailed);
    for (const checksFailed of [0, 'false', null]) expect(err(valid({ checksFailed }))).toEqual({ code: 'bad-type', field: 'checksFailed' });
  });

  it('accepts an empty trade list and at most 1,000,000 trades', () => {
    expect(ok(valid({ trades: [] })).trades).toEqual([]);
    expect(ok(valid({ trades: new Array(1_000_000).fill(TRADE) })).trades.length).toBe(1_000_000);
    // The length is checked before any trade: these would all be bad trades.
    expect(err(valid({ trades: new Array(1_000_001).fill(null) }))).toEqual({ code: 'bad-value', field: 'trades' });
  });
});

describe('diagnosis input: trades', () => {
  it('rejects a trade that is no object with its zero-based index', () => {
    for (const bad of [null, [], [TRADE], 1, 'x', true]) {
      expect(err(valid({ trades: [bad] }))).toEqual({ code: 'bad-type', field: 'trades', index: 0 });
      expect(err(valid({ trades: [TRADE, TRADE, bad] }))).toEqual({ code: 'bad-type', field: 'trades', index: 2 });
    }
  });

  it('rejects unknown trade keys before field problems, own keys such as __proto__ and constructor too', () => {
    expect(err(withTrade({ [MARKER]: 1 }, 1))).toEqual({ code: 'unknown-field', field: 'trades', index: 1 });
    expect(err(withTrade({ extra: 1, time: -1, symbol: 5 }))).toEqual({ code: 'unknown-field', field: 'trades', index: 0 });
    const t = JSON.stringify(TRADE).slice(1);
    for (const key of ['__proto__', 'constructor']) {
      const text = `{"tries":1,"targetR":1,"checksFailed":false,"trades":[${JSON.stringify(TRADE)},{"${key}":{},${t}]}`;
      expect(err(JSON.parse(text))).toEqual({ code: 'unknown-field', field: 'trades', index: 1 });
    }
  });

  it('reports a missing trade field with its schema path', () => {
    for (const key of ['time', 'symbol', 'segment', 'rBefore', 'rAfter', 'regime']) {
      expect(err(valid({ trades: [TRADE, without(TRADE, key)] }))).toEqual({ code: 'missing-field', field: `trades.${key}`, index: 1 });
    }
  });

  it('checks each pair of adjacent trade fields in order when both are invalid', () => {
    expect(err(withTrade({ time: -1, symbol: 'x' }))).toEqual({ code: 'bad-value', field: 'trades.time', index: 0 });
    expect(err(withTrade({ symbol: 'x', segment: 'all' }))).toEqual({ code: 'bad-value', field: 'trades.symbol', index: 0 });
    expect(err(withTrade({ segment: 'all', rBefore: 'x' }))).toEqual({ code: 'bad-value', field: 'trades.segment', index: 0 });
    expect(err(withTrade({ rBefore: 1001, rAfter: 'x' }))).toEqual({ code: 'bad-value', field: 'trades.rBefore', index: 0 });
    expect(err(withTrade({ rAfter: 1001, regime: 5 }))).toEqual({ code: 'bad-value', field: 'trades.rAfter', index: 0 });
    // A missing earlier field wins over a bad later one as well.
    expect(err(valid({ trades: [{ ...without(TRADE, 'time'), symbol: 'x' }] }))).toEqual({ code: 'missing-field', field: 'trades.time', index: 0 });
  });

  it('reports the first bad trade', () => {
    expect(err(valid({ trades: [TRADE, { ...TRADE, symbol: 'x' }, { ...TRADE, time: -1 }, null] }))).toEqual({ code: 'bad-value', field: 'trades.symbol', index: 1 });
  });

  it('checks the trade field bounds and types', () => {
    const field = (o: Record<string, unknown>) => err(withTrade(o));
    for (const time of [0, 4_102_444_799_999]) expect(ok(withTrade({ time })).trades[0].time).toBe(time);
    for (const time of [-1, 1.5, 4_102_444_800_000, JSON.parse('1e400')]) expect(field({ time })).toEqual({ code: 'bad-value', field: 'trades.time', index: 0 });
    expect(field({ time: '0' })).toEqual({ code: 'bad-type', field: 'trades.time', index: 0 });
    for (const symbol of ['ABC', 'EURUSD', 'ABCDEFGHIJ12', 'US500']) expect(ok(withTrade({ symbol })).trades[0].symbol).toBe(symbol);
    for (const symbol of ['AB', 'ABCDEFGHIJ123', 'eurusd', 'EUR/USD', '', 'EURUSD\n', ' EURUSD', `EUR${String.fromCharCode(0x200b)}USD`, MARKER + 'x']) {
      expect(field({ symbol })).toEqual({ code: 'bad-value', field: 'trades.symbol', index: 0 });
    }
    for (const symbol of [1, null]) expect(field({ symbol })).toEqual({ code: 'bad-type', field: 'trades.symbol', index: 0 });
    for (const segment of ['selection', 'test'] as const) expect(ok(withTrade({ segment })).trades[0].segment).toBe(segment);
    for (const segment of ['Test', 'all', '']) expect(field({ segment })).toEqual({ code: 'bad-value', field: 'trades.segment', index: 0 });
    expect(field({ segment: null })).toEqual({ code: 'bad-type', field: 'trades.segment', index: 0 });
    for (const key of ['rBefore', 'rAfter']) {
      for (const v of [-1000, 1000, 0, -0.000001]) expect(ok(withTrade({ [key]: v })).trades[0][key as 'rBefore']).toBe(v);
      for (const v of [-1000.000001, 1000.000001, JSON.parse('1e400'), JSON.parse('-1e400')]) expect(field({ [key]: v })).toEqual({ code: 'bad-value', field: `trades.${key}`, index: 0 });
      for (const v of ['1', null]) expect(field({ [key]: v })).toEqual({ code: 'bad-type', field: `trades.${key}`, index: 0 });
    }
    for (const regime of [null, 'trend', 'a', 'trend-up', `${'a'.repeat(20)}-${'b'.repeat(20)}`, 'unknown']) expect(ok(withTrade({ regime })).trades[0].regime).toBe(regime);
    for (const regime of ['', 'Trend', 'a'.repeat(21), `a-${'b'.repeat(21)}`, 'a-b-c', 'trend-', '-up', 'trend_up', 'trend\u0000', 'trend\n']) {
      expect(field({ regime })).toEqual({ code: 'bad-value', field: 'trades.regime', index: 0 });
    }
    for (const regime of [5, false, {}]) expect(field({ regime })).toEqual({ code: 'bad-type', field: 'trades.regime', index: 0 });
  });

  it('never puts a raw key or value in an error', () => {
    for (const v of [valid({ [MARKER]: 1 }), withTrade({ symbol: MARKER.toLowerCase() }), withTrade({ [MARKER]: MARKER }), withTrade({ regime: MARKER })]) {
      const e = err(v);
      expect(JSON.stringify(e).toUpperCase()).not.toContain(MARKER);
      expect(Object.keys(e).every((k) => ['code', 'field', 'index'].includes(k))).toBe(true);
    }
  });

  it('returns a fresh normalized input', () => {
    const raw = valid({ trades: [{ ...TRADE, rAfter: -0 }] });
    const input = ok(raw);
    expect(input).toEqual({ tries: 3, targetR: 0.2, checksFailed: false, trades: [{ ...TRADE, rAfter: 0 }] });
    expect(Object.is(input.trades[0].rAfter, 0)).toBe(true);
    expect(input.trades[0]).not.toBe(raw.trades[0]);
  });
});

// ---------------------------------------------------------------------------
// Fixtures for the statistics and the verdict
// ---------------------------------------------------------------------------

type Day = { b: number; a: number; n?: number };

/** `n` (default 15) trades a minute apart on each consecutive UTC day from `start`, every trade of a day equal. */
function block(segment: Segment, days: Day[], start = 0): Trade[] {
  const out: Trade[] = [];
  days.forEach((d, i) => {
    for (let k = 0; k < (d.n ?? 15); k++) out.push({ time: BASE + (start + i) * DAY + k * 60_000, symbol: 'EURUSD', segment, rBefore: d.b, rAfter: d.a, regime: null });
  });
  return out;
}

/** Two test days of 15 trades: before costs (b1, b2) and after costs (a1, a2) R per trade. */
const two = (b1: number, b2: number, a1: number, a2: number) => block('test', [{ b: b1, a: a1 }, { b: b2, a: a2 }]);

/** The trades with trade `i` changed by exactly `micro` micro-R in one field. */
const nudge = (trades: Trade[], i: number, key: 'rBefore' | 'rAfter', micro: number) =>
  trades.map((t, j) => (j === i ? { ...t, [key]: (Math.round(t[key] * 1e6) + micro) / 1e6 } : t));
/** The last trade, on the second (lower) day: raising it raises t, lowering it lowers t. */
const LAST = 29;

const run = (trades: Trade[], o: Partial<Omit<Input, 'trades'>> = {}): Analysis => analyse({ tries: 1, targetR: 2, checksFailed: false, ...o, trades });
const close = (actual: number | null, expected: number) => {
  expect(actual).not.toBeNull();
  expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(1e-9 * Math.abs(expected) + 1e-12);
};

describe('diagnosis statistics', () => {
  it('clusters by UTC day with unequal day counts', () => {
    const trades: Trade[] = [
      { ...TRADE, segment: 'test', time: BASE, rBefore: 2, rAfter: 1 },
      { ...TRADE, segment: 'test', time: BASE + 13 * HOUR + 59 * 60_000, rBefore: 4, rAfter: 3 },
      { ...TRADE, segment: 'test', time: BASE + 14 * HOUR, rBefore: 6, rAfter: 5 },
    ] as Trade[];
    // 2025-01-06T23:59 and 2025-01-07T00:00 UTC: different days.
    const a = run(trades);
    close(a.testAfter.meanR, 3);
    close(a.testAfter.se, 4 / 3);
    close(a.testAfter.t, 9 / 4);
    close(a.testBefore.meanR, 4);
    close(a.testBefore.t, 3);
    close(a.minDetectableR, 2.8 * (4 / 3));
    expect(a.testCount).toBe(3);
    // The same trades as selection trades give the selection statistics.
    const s = run(trades.map((t) => ({ ...t, segment: 'selection' as const })));
    close(s.selectionAfter.meanR, 3);
    close(s.selectionAfter.se, 4 / 3);
    close(s.selectionT, 9 / 4);
    expect(s.selectionCount).toBe(3);
    expect(s.testAfter).toEqual({ meanR: null, se: null, t: null });
  });

  it('has no SE or t for one day or for exactly zero spread across days', () => {
    const one = run(block('test', [{ b: 1, a: 2, n: 3 }]).map((t, i) => ({ ...t, rAfter: i + 1 })));
    expect(one.testAfter.meanR).toBe(2);
    expect(one.testAfter.se).toBeNull();
    expect(one.testAfter.t).toBeNull();
    expect(one.minDetectableR).toBeNull();
    // 50,000 trades a second apart from 00:00 UTC on each of two days.
    const manyTrades = Array.from({ length: 100_000 }, (_, i): Trade => ({ ...(TRADE as Trade), segment: 'test', time: Date.UTC(2025, 0, 6 + Math.floor(i / 50_000)) + (i % 50_000) * 1000, rBefore: 0.1, rAfter: 0.1 }));
    const dayCounts = new Map<number, number>();
    for (const t of manyTrades) dayCounts.set(Math.floor(t.time / DAY), (dayCounts.get(Math.floor(t.time / DAY)) ?? 0) + 1);
    expect([...dayCounts.values()]).toEqual([50_000, 50_000]);
    const many = run(manyTrades);
    expect(many.testCount).toBe(100_000);
    close(many.testAfter.meanR, 0.1);
    expect(many.testAfter.se).toBeNull();
    expect(many.testAfter.t).toBeNull();
    // 0.1 + 1e-9 R rounds to the same micro-R as 0.1 R.
    const tiny = run(block('test', [{ b: 0.1, a: 0.1, n: 2 }, { b: 0.1 + 1e-9, a: 0.1 + 1e-9, n: 2 }]));
    expect(tiny.testAfter.se).toBeNull();
    expect(tiny.testBefore.t).toBeNull();
  });

  it('returns nulls for an empty test segment', () => {
    const a = run(block('selection', [{ b: 1, a: 1 }, { b: 2, a: 2 }]));
    expect(a.testCount).toBe(0);
    expect(a.testBefore).toEqual({ meanR: null, se: null, t: null });
    expect(a.testAfter).toEqual({ meanR: null, se: null, t: null });
    expect(a.minDetectableR).toBeNull();
    expect(a.secondHalfMeanR).toBeNull();
    expect(a.breakdowns).toEqual({ year: [], symbol: [], regime: [], session: [] });
    expect(a.verdict).toBe('failed');
    expect(a.primary).toBe('too-little-evidence');
    const none = run([]);
    expect(none.selectionT).toBeNull();
    expect(none.selectionCount).toBe(0);
  });

  it('splits the test trades into chronological halves with ties in input order', () => {
    const t = (time: number, rAfter: number): Trade => ({ ...TRADE, segment: 'test', time, rAfter }) as Trade;
    // Sorted: 1, 10, 20 | 40, 100. Unsorted, unstable ties or a floor split each give another second half.
    const five = [t(BASE + 2 * DAY, 100), t(BASE, 1), t(BASE + DAY, 10), t(BASE + DAY, 20), t(BASE + DAY, 40)];
    expect(run(five).secondHalfMeanR).toBe(70);
    const four = [t(BASE + DAY, 8), t(BASE + DAY, 4), t(BASE, 2), t(BASE + DAY, 16)];
    expect(run(four).secondHalfMeanR).toBe(10);
    expect(run([t(BASE, 3)]).secondHalfMeanR).toBeNull();
    // Selection trades never count.
    expect(run([...five, { ...t(BASE + 9 * DAY, 1000), segment: 'selection' }]).secondHalfMeanR).toBe(70);
  });

  it('decodes a double exactly', () => {
    expect(dyadic(1.75)).toEqual({ q: 7n << 50n, r: 1n << 52n });
    const { q, r } = dyadic(luckBar(2));
    expect(Number(q) / Number(r)).toBe(luckBar(2));
    expect(dyadic(2 ** 60)).toEqual({ q: 1n << 60n, r: 1n });
  });
});

describe('diagnosis breakdowns', () => {
  const at = (iso: string) => Date.parse(iso);
  const tr = (iso: string, symbol: string, regime: string | null, rBefore: number, rAfter: number, segment: Segment = 'test'): Trade => ({ time: at(iso), symbol, segment, rBefore, rAfter, regime });
  // A 2025 trade comes before every 2024 trade, so the year rows must be sorted.
  const trades = [
    tr('2025-06-02T13:00:00Z', 'EURUSD', 'unknown', 0.5, -0.5),
    tr('2024-03-01T03:00:00Z', 'EURUSD', 'trend-up', 1, 0.5),
    tr('2024-03-01T08:00:00Z', 'GBPUSD', null, -1, -1.5),
    tr('2025-06-02T18:00:00Z', 'USDJPY', 'range', 0, -0.5),
    tr('2025-06-03T22:00:00Z', 'AUDUSD', 'range', 2, 1.5),
    tr('2025-06-03T10:00:00Z', 'CADJPY', 'trend-up', 0, -0.5),
    tr('2023-01-02T10:00:00Z', 'ZZZ999', 'calm', 9, -9, 'selection'),
  ];
  const row = (name: string | number, count: number, before: number, after: number, cost: number, sum: number, share: number | null) => ({
    name,
    count,
    meanBeforeR: before,
    meanAfterR: after,
    meanCostR: cost,
    sumAfterR: sum,
    lossShare: share,
  });
  const expectRows = (actual: Analysis['breakdowns']['year'], expected: ReturnType<typeof row>[]) => {
    expect(actual.map((r) => r.name)).toEqual(expected.map((r) => r.name));
    actual.forEach((r, i) => {
      const e = expected[i];
      expect(r.count).toBe(e.count);
      for (const k of ['meanBeforeR', 'meanAfterR', 'meanCostR', 'sumAfterR'] as const) close(r[k], e[k]);
      if (e.lossShare === null) expect(r.lossShare).toBeNull();
      else close(r.lossShare, e.lossShare);
    });
  };

  it('groups only test trades by year, symbol, regime and session, in the required order', () => {
    const b = run(trades).breakdowns;
    expectRows(b.year, [row(2024, 2, 0, -0.5, 0.5, -1, 1), row(2025, 4, 0.625, 0, 0.625, 0, null)]);
    // CADJPY and USDJPY tie at -0.5 and sort by name.
    expectRows(b.symbol, [
      row('GBPUSD', 1, -1, -1.5, 0.5, -1.5, 0.6),
      row('CADJPY', 1, 0, -0.5, 0.5, -0.5, 0.2),
      row('USDJPY', 1, 0, -0.5, 0.5, -0.5, 0.2),
      row('EURUSD', 2, 0.75, 0, 0.75, 0, null),
      row('AUDUSD', 1, 2, 1.5, 0.5, 1.5, null),
    ]);
    // null and the explicit 'unknown' share one row.
    expectRows(b.regime, [row('unknown', 2, -0.25, -1, 0.75, -2, 1), row('trend-up', 2, 0.5, 0, 0.5, 0, null), row('range', 2, 1, 0.5, 0.5, 1, null)]);
    expectRows(b.session, [
      row('Asia', 1, 1, 0.5, 0.5, 0.5, null),
      row('London', 2, -0.5, -1, 0.5, -2, 2 / 3),
      row('London/NY overlap', 1, 0.5, -0.5, 1, -0.5, 1 / 6),
      row('New York', 1, 0, -0.5, 0.5, -0.5, 1 / 6),
      row('Late', 1, 2, 1.5, 0.5, 1.5, null),
    ]);
  });

  it('omits empty rows and keeps the session order', () => {
    const b = run([tr('2025-06-03T22:00:00Z', 'EURUSD', null, 1, 1), tr('2025-06-03T01:00:00Z', 'EURUSD', null, 1, 1)]).breakdowns;
    expect(b.session.map((r) => r.name)).toEqual(['Asia', 'Late']);
    expect(b.year.map((r) => r.name)).toEqual([2025]);
  });

  it('sorts equal sums by name with a lexical comparison', () => {
    const b = run([tr('2025-06-03T10:00:00Z', 'abc'.toUpperCase(), 'b', 0, -1), tr('2025-06-03T10:00:00Z', 'ABD', 'a', 0, -1), tr('2025-06-03T10:00:00Z', 'AB9', 'c', 0, -1)]).breakdowns;
    expect(b.symbol.map((r) => r.name)).toEqual(['AB9', 'ABC', 'ABD']);
    expect(b.regime.map((r) => r.name)).toEqual(['a', 'b', 'c']);
    expect(b.symbol.map((r) => r.lossShare)).toEqual([1 / 3, 1 / 3, 1 / 3]);
  });

  it('classifies a loss on exact micro-R sums', () => {
    // 0.1 + 0.2 - 0.3 is not 0 in doubles, but is exactly 0 micro-R: no loss.
    const even = run([tr('2025-06-03T10:00:00Z', 'AAA', null, 0, 0.1), tr('2025-06-03T10:01:00Z', 'AAA', null, 0, 0.2), tr('2025-06-03T10:02:00Z', 'AAA', null, 0, -0.3), tr('2025-06-03T10:03:00Z', 'BBB', null, 0, -0.000003)]).breakdowns;
    expect(even.symbol.map((r) => [r.name, r.sumAfterR, r.lossShare])).toEqual([
      ['BBB', -0.000003, 1],
      ['AAA', 0, null],
    ]);
    // One micro-R more loss makes it a losing row with a quarter of the loss.
    const loss = run([tr('2025-06-03T10:00:00Z', 'AAA', null, 0, 0.1), tr('2025-06-03T10:01:00Z', 'AAA', null, 0, 0.2), tr('2025-06-03T10:02:00Z', 'AAA', null, 0, -0.300001), tr('2025-06-03T10:03:00Z', 'BBB', null, 0, -0.000003)]).breakdowns;
    expect(loss.symbol.map((r) => r.name)).toEqual(['BBB', 'AAA']);
    close(loss.symbol[1].sumAfterR, -0.000001);
    close(loss.symbol[0].lossShare, 0.75);
    close(loss.symbol[1].lossShare, 0.25);
  });
});

// ---------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------

/** Before and after (3,1): t = 2, mean 2, SE 1, minimum detectable R 2.8. */
const PASS = two(3, 1, 3, 1);
/** After (7,5): t = 6, mean 6. */
const SIX = two(7, 5, 7, 5);
/** Fails only as real-but-thin: mean 6 below a target of 6.000001, minimum detectable R 2.8 below the target. */
const THIN = { trades: SIX, targetR: 6.000001 };
/** 30 days of one trade: 1 R on the first 15, 0 R on the last 15. t = √29, mean 0.5, second-half sum 0. */
const LATE_ZERO = Array.from({ length: 30 }, (_, i): Trade => ({ ...(TRADE as Trade), segment: 'test', time: BASE + i * DAY, rBefore: i < 15 ? 1 : 0, rAfter: i < 15 ? 1 : 0 }));
/** One selection trade on each of two days: t = (u1 + u2) / |u1 - u2|. */
const sel = (r1: number, r2: number) => block('selection', [{ b: 0, a: r1, n: 1 }, { b: 0, a: r2, n: 1 }], 100);
/** Selection t = 1, below the luck bar of any number of tries. */
const LOW_SEL = sel(2, 0);
/** After t ≈ 1.58 and before t ≈ 5.2, minimum detectable R ≈ 0.77, second-half sum 0. */
const BELOW_COSTS_LATE_ZERO = Array.from({ length: 30 }, (_, i): Trade => {
  const a = i < 7 ? 3 : i < 15 ? -1 : 0;
  return { ...(TRADE as Trade), segment: 'test', time: BASE + i * DAY, rBefore: a + 1, rAfter: a };
});

const v = (a: Analysis) => ({ verdict: a.verdict, primary: a.primary, reasons: a.reasons, border: a.border });
const PASSED = { verdict: 'passed', primary: null, reasons: [], border: false };
const failed = (primary: string, second?: string) => {
  const order = ['measurement-error', 'selection-luck', 'too-little-evidence', 'no-signal-before-costs', 'signal-below-costs', 'not-persistent', 'real-but-thin'];
  const reasons = second === undefined ? [primary] : [primary, second].sort((x, y) => order.indexOf(x) - order.indexOf(y));
  return { verdict: 'failed', primary, reasons, border: second !== undefined };
};
/** A single reason that is still a border case: luck or no signal while the target is not excluded. */
const borderline = (primary: string) => ({ ...failed(primary), border: true });

describe('diagnosis verdict: pass and its conditions', () => {
  it('passes at exactly t = 2, mean = target, 30 trades, with min detectable R above target', () => {
    const a = run(PASS);
    expect(v(a)).toEqual(PASSED);
    close(a.testAfter.t, 2);
    close(a.testAfter.meanR, 2);
    close(a.minDetectableR, 2.8);
    expect(a.minDetectableR as number).toBeGreaterThan(a.targetR);
  });

  it('flips when only one pass condition changes', () => {
    // checks
    expect(v(run(PASS, { checksFailed: true }))).toEqual(failed('measurement-error'));
    // t >= 2: one micro-R less on the low day gives t just below 2 with mean still above a 1.9 target.
    expect(v(run(PASS, { targetR: 1.9 }))).toEqual(PASSED);
    const below2 = run(nudge(PASS, LAST, 'rAfter', -1), { targetR: 1.9 });
    expect(below2.testAfter.t as number).toBeLessThanOrEqual(2);
    expect(v(below2)).toEqual(failed('too-little-evidence'));
    // t <= 6
    expect(v(run(SIX))).toEqual(PASSED);
    expect(v(run(nudge(SIX, LAST, 'rAfter', -1)))).toEqual(PASSED);
    expect(v(run(nudge(SIX, LAST, 'rAfter', 1)))).toEqual(failed('measurement-error'));
    // mean >= target, by the target and by one trade
    expect(v(run(SIX, { targetR: 6 }))).toEqual(PASSED);
    expect(v(run(SIX, { targetR: 6.000001 }))).toEqual(failed('real-but-thin'));
    expect(v(run(nudge(SIX, LAST, 'rAfter', -1), { targetR: 6 }))).toEqual(failed('real-but-thin'));
    // the second-half sum > 0
    expect(v(run(LATE_ZERO, { targetR: 0.5 }))).toEqual(failed('not-persistent'));
    expect(v(run(nudge(LATE_ZERO, LAST, 'rAfter', 1), { targetR: 0.5 }))).toEqual(PASSED);
    expect(v(run(nudge(LATE_ZERO, LAST, 'rAfter', -1), { targetR: 0.5 }))).toEqual(failed('not-persistent'));
  });

  it('needs 30 test trades', () => {
    const five = (n2: number) => block('test', [{ b: 5, a: 5 }, { b: 3, a: 3, n: n2 }]);
    const ok30 = run(five(15), { targetR: 3 });
    expect(v(ok30)).toEqual(PASSED);
    const ok29 = run(five(14), { targetR: 3 });
    expect(ok29.testCount).toBe(29);
    expect(ok29.testAfter.meanR as number).toBeGreaterThanOrEqual(3);
    expect(ok29.minDetectableR as number).toBeLessThanOrEqual(3);
    expect(v(ok29)).toEqual(failed('too-little-evidence'));
    expect(v(run(five(16), { targetR: 3 }))).toEqual(PASSED);
  });

  it('passes with selection luck, a min detectable R above target or a weak before-cost t', () => {
    expect(v(run([...PASS, ...LOW_SEL], { tries: 1000 }))).toEqual(PASSED);
    expect(run([...PASS, ...LOW_SEL], { tries: 1000 }).selectionT).toBe(1);
    expect(v(run(two(2.7, 0.7, 3, 1)))).toEqual(PASSED);
    expect(v(run(two(3, 3, 3, 1)))).toEqual(PASSED);
    expect(v(run(nudge(PASS, LAST, 'rBefore', -1)))).toEqual(PASSED);
  });

  it('treats the minimum detectable R exactly at its boundary', () => {
    const at = run(PASS, { targetR: 2.8 });
    expect(v(at)).toEqual(failed('real-but-thin'));
    expect(v(run(PASS, { targetR: 2.799999 }))).toEqual(failed('too-little-evidence'));
    expect(v(run(PASS, { targetR: 2.800001 }))).toEqual(failed('real-but-thin'));
  });
});

describe('diagnosis verdict: every reason and gate', () => {
  it('1: measurement error for failed checks or a t above 6, before selection luck', () => {
    expect(v(run(SIX, { checksFailed: true }))).toEqual(failed('measurement-error'));
    expect(v(run(nudge(SIX, LAST, 'rAfter', 1), { tries: 1000 }))).toEqual(failed('measurement-error'));
    expect(v(run([...SIX, ...LOW_SEL], { tries: 2, checksFailed: true, targetR: 6.000001 }))).toEqual(failed('measurement-error'));
    expect(v(run([...SIX, ...LOW_SEL], { tries: 2, checksFailed: false, targetR: 6.000001 }))).toEqual(borderline('selection-luck'));
    // A noncomputable t is no measurement error.
    expect(v(run(two(7, 7, 7, 7)))).toEqual(failed('too-little-evidence'));
  });

  it('2: selection luck needs more than one try and a computable selection t at most the bar', () => {
    // Selection luck wins over real but thin. Two test days cannot exclude the target, so selection luck alone is a border case here.
    const thin = (extra: Trade[], tries: number) => v(run([...THIN.trades, ...extra], { targetR: THIN.targetR, tries }));
    expect(thin(LOW_SEL, 2)).toEqual(borderline('selection-luck'));
    expect(thin(LOW_SEL, 1)).toEqual(failed('real-but-thin'));
    expect(thin([], 2)).toEqual(failed('real-but-thin'));
    expect(thin(LOW_SEL.map((t) => ({ ...t, time: BASE + 100 * DAY })), 2)).toEqual(failed('real-but-thin'));
    expect(thin(sel(1, 1), 2)).toEqual(failed('real-but-thin'));
    expect(thin(sel(-2, 0), 2)).toEqual(borderline('selection-luck'));
    // Selection t = -2: its magnitude is above the bar for two tries, but the sign makes it luck.
    close(run(sel(-3, -1)).selectionT, -2);
    expect(luckBar(2)).toBeLessThan(2);
    expect(thin(sel(-3, -1), 2)).toEqual(borderline('selection-luck'));
    // Too little evidence wins over selection luck while the target is not excluded.
    expect(v(run([...block('test', [{ b: 5, a: 5 }, { b: 3, a: 3, n: 14 }]), ...LOW_SEL], { targetR: 3, tries: 2 }))).toEqual(failed('too-little-evidence'));
  });

  it('2: compares to the exact binary64 luck bar for two tries', () => {
    const bar = luckBar(2);
    // Both ratios round to the bar itself, so a rounded comparison cannot tell them apart.
    expect(597463244 / 507438558).toBe(bar);
    expect(664135198 / 564064502).toBe(bar);
    const above = run([...THIN.trades, ...sel(552.450901, 45.012343)], { targetR: THIN.targetR, tries: 2 });
    expect(above.luckBar).toBe(bar);
    expect(v(above)).toEqual(failed('real-but-thin'));
    const below = run([...THIN.trades, ...sel(614.09985, 50.035348)], { targetR: THIN.targetR, tries: 2 });
    expect(v(below)).toEqual(borderline('selection-luck'));
  });

  it('3: too little evidence by count, noncomputable t or min detectable R, before a weak before-cost t', () => {
    const five = (n2: number) => block('test', [{ b: 5, a: 5 }, { b: 3, a: 3, n: n2 }]);
    expect(v(run(five(14), { targetR: 3 }))).toEqual(failed('too-little-evidence'));
    // Noncomputable after-cost t: zero spread, or one day.
    expect(v(run(two(5, 3, 4, 4), { targetR: 3 }))).toEqual(failed('too-little-evidence'));
    expect(v(run(two(5, 3, 5, 3), { targetR: 3 }))).toEqual(PASSED);
    expect(v(run(two(5, 3, 5, 3).map((t) => ({ ...t, time: BASE })), { targetR: 3 }))).toEqual(failed('too-little-evidence'));
    // Minimum detectable R above target, by one micro-R of target.
    expect(v(run(PASS, { targetR: 2.799999 }))).toEqual(failed('too-little-evidence'));
    // Too little evidence wins over a missing before-cost t.
    expect(v(run(block('test', [{ b: 4, a: 5 }, { b: 4, a: 3, n: 14 }]), { targetR: 6.000001 }))).toEqual(failed('too-little-evidence'));
  });

  it('4: no signal before costs for a noncomputable or low before-cost t, before signal below costs', () => {
    // A border case while the target is not excluded.
    expect(v(run(two(3, 3, 7, 5), { targetR: 6.000001 }))).toEqual(borderline('no-signal-before-costs'));
    expect(v(run(two(3, 1, 7, 5), { targetR: 6.000001 }))).toEqual(failed('real-but-thin'));
    expect(v(run(nudge(two(3, 1, 7, 5), LAST, 'rBefore', -1), { targetR: 6.000001 }))).toEqual(borderline('no-signal-before-costs'));
    // Before-cost t = -7: its magnitude is above 2, but the sign makes it no signal.
    const negative = run(two(-3, -4, 7, 5), { targetR: 6.000001 });
    close(negative.testBefore.t, -7);
    expect(v(negative)).toEqual(borderline('no-signal-before-costs'));
    // Both before- and after-cost t below 1.7: reason 4 without a second reason (two days: still a border case).
    const both = run(two(2, 0, 2, 0), { targetR: 3 });
    close(both.testAfter.t, 1);
    expect(v(both)).toEqual(borderline('no-signal-before-costs'));
  });

  it('5: signal below costs, before not persistent', () => {
    const a = run(two(7, 5, 2, 0), { targetR: 3 });
    close(a.testAfter.t, 1);
    expect(v(a)).toEqual(failed('signal-below-costs'));
    // After-cost t = -7 with before-cost t 6 and min detectable R 1.4: its magnitude is above 6, but it is below 2.
    const negative = run(two(7, 5, -3, -4), { targetR: 3 });
    close(negative.testAfter.t, -7);
    close(negative.minDetectableR, 1.4);
    expect(v(negative)).toEqual(failed('signal-below-costs'));
    const late = run(BELOW_COSTS_LATE_ZERO, { targetR: 1 });
    expect(late.testAfter.t as number).toBeLessThan(1.7);
    expect(late.testBefore.t as number).toBeGreaterThan(2.3);
    expect(late.minDetectableR as number).toBeLessThan(1);
    expect(v(late)).toEqual(failed('signal-below-costs'));
  });

  it('6: not persistent, before real but thin', () => {
    expect(v(run(LATE_ZERO, { targetR: 0.5 }))).toEqual(failed('not-persistent'));
    expect(v(run(LATE_ZERO, { targetR: 0.500001 }))).toEqual(failed('not-persistent'));
    expect(v(run(nudge(LATE_ZERO, LAST, 'rAfter', 1), { targetR: 0.500001 }))).toEqual(failed('real-but-thin'));
  });

  it('7: real but thin for a mean below target only', () => {
    expect(v(run(THIN.trades, { targetR: THIN.targetR }))).toEqual(failed('real-but-thin'));
  });
});

describe('diagnosis verdict: border cases', () => {
  it('reason 4 with a before-cost t in [1.7, 2) and an after-cost t below 2 adds reason 5', () => {
    const at17 = run(two(2.7, 0.7, 2.7, 0.7), { targetR: 3 });
    close(at17.testBefore.t, 1.7);
    expect(v(at17)).toEqual(failed('no-signal-before-costs', 'signal-below-costs'));
    // Below 1.7: no second reason, but two days do not exclude the target, so still a border case.
    expect(v(run(nudge(two(2.7, 0.7, 2.7, 0.7), LAST, 'rBefore', -1), { targetR: 3 }))).toEqual(borderline('no-signal-before-costs'));
    // Just below 2 before costs.
    expect(v(run(nudge(two(3, 1, 2.7, 0.7), LAST, 'rBefore', -1), { targetR: 3 }))).toEqual(failed('no-signal-before-costs', 'signal-below-costs'));
    // An after-cost t of 2 or more: no second reason.
    expect(v(run(two(2.7, 0.7, 3, 1), { targetR: 2.8 }))).toEqual(borderline('no-signal-before-costs'));
    // A missing before-cost t: no second reason.
    expect(v(run(two(3, 3, 2.7, 0.7), { targetR: 3 }))).toEqual(borderline('no-signal-before-costs'));
  });

  it('reason 5 with a before-cost t in [2, 2.3] adds reason 4, ahead of the after-cost border', () => {
    // Before t 2 and after t 1.7 match both lines: reason 4 is added, not 7.
    const r = run(two(3, 1, 2.7, 0.7), { targetR: 3 });
    close(r.testBefore.t, 2);
    expect(v(r)).toEqual(failed('signal-below-costs', 'no-signal-before-costs'));
    expect(r.reasons).toEqual(['no-signal-before-costs', 'signal-below-costs']);
    const lowAfter = nudge(two(3.3, 1.3, 2.7, 0.7), LAST, 'rAfter', -1);
    const at23 = run(lowAfter, { targetR: 3 });
    close(at23.testBefore.t, 2.3);
    expect(v(at23)).toEqual(failed('signal-below-costs', 'no-signal-before-costs'));
    expect(v(run(nudge(lowAfter, LAST, 'rBefore', 1), { targetR: 3 }))).toEqual(failed('signal-below-costs'));
    expect(v(run(nudge(two(3.3, 1.3, 2.7, 0.7), LAST, 'rBefore', 1), { targetR: 3 }))).toEqual(failed('signal-below-costs', 'real-but-thin'));
  });

  it('reason 5 with an after-cost t in [1.7, 2) adds reason 7', () => {
    const at17 = run(two(7, 5, 2.7, 0.7), { targetR: 3 });
    close(at17.testAfter.t, 1.7);
    expect(v(at17)).toEqual(failed('signal-below-costs', 'real-but-thin'));
    expect(v(run(nudge(two(7, 5, 2.7, 0.7), LAST, 'rAfter', -1), { targetR: 3 }))).toEqual(failed('signal-below-costs'));
    // Just below 2 (2 itself is no reason 5).
    expect(v(run(nudge(two(7, 5, 3, 1), LAST, 'rAfter', -1), { targetR: 3 }))).toEqual(failed('signal-below-costs', 'real-but-thin'));
    expect(v(run(two(7, 5, 3, 1), { targetR: 3 }))).toEqual(failed('real-but-thin'));
  });

  it('has no border on a pass or another primary reason', () => {
    expect(run(two(2.7, 0.7, 3, 1)).border).toBe(false);
    expect(run(two(3, 1, 2.7, 0.7), { targetR: 3, checksFailed: true }).border).toBe(false);
  });
});

describe('diagnosis verdict: the luck bar at an exact dyadic value', () => {
  afterEach(() => {
    vi.doUnmock('../src/core/evidence');
    vi.resetModules();
  });

  it('counts a selection t equal to the bar as luck and one micro-R more as none', async () => {
    vi.resetModules();
    vi.doMock('../src/core/evidence', () => ({ luckBar: () => 1.75 }));
    const mod = await import('../src/diagnosis/analyse');
    const at = (trades: Trade[]) => mod.analyse({ tries: 2, targetR: THIN.targetR, checksFailed: false, trades: [...THIN.trades, ...trades] });
    const equal = sel(2.75, 0.75);
    const a = at(equal);
    expect(a.luckBar).toBe(1.75);
    close(a.selectionT, 1.75);
    expect(v(a)).toEqual(borderline('selection-luck'));
    expect(v(at(nudge(equal, 1, 'rAfter', 1)))).toEqual(failed('real-but-thin'));
    expect(v(at(nudge(equal, 1, 'rAfter', -1)))).toEqual(borderline('selection-luck'));
  });
});

describe('diagnosis memory record', () => {
  const ids = { id: 'result-1', test: 'test-1', at: '2026-01-12' };
  const check = (a: Analysis) => {
    const r = validateRecord(toResultRecord(a, ids), 1);
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    return r.record;
  };

  it('builds a passed record without reasons', () => {
    const a = run(PASS);
    const rec = toResultRecord(a, ids);
    expect(rec).toEqual({
      kind: 'result',
      id: 'result-1',
      at: '2026-01-12',
      test: 'test-1',
      outcome: 'passed',
      reasons: [],
      border: false,
      metrics: { trades: 30, beforeCosts: { meanR: a.testBefore.meanR, t: a.testBefore.t }, afterCosts: { meanR: a.testAfter.meanR, t: a.testAfter.t }, minDetectableR: a.minDetectableR },
      note: null,
    });
    expect(check(a)).toEqual(rec);
  });

  it('builds failed and border records the W-12 validator accepts', () => {
    const one = check(run(THIN.trades, { targetR: THIN.targetR }));
    expect(one).toMatchObject({ outcome: 'failed', reasons: ['real-but-thin'], border: false });
    const border = run(two(3, 1, 2.7, 0.7), { targetR: 3 });
    expect(border.primary).toBe('signal-below-costs');
    expect(check(border)).toMatchObject({ outcome: 'failed', reasons: ['no-signal-before-costs', 'signal-below-costs'], border: true });
    const empty = check(run([]));
    expect(empty).toMatchObject({ reasons: ['too-little-evidence'], metrics: { trades: 0, beforeCosts: { meanR: null, t: null }, afterCosts: { meanR: null, t: null }, minDetectableR: null } });
  });

  it('builds a single-reason border record the W-12 validator accepts', () => {
    const a = run(pairs(B(1, 0.5), B(1, 0.5), LOW_SEL), { targetR: 1.5, tries: 2 });
    expect(check(a)).toMatchObject({ outcome: 'failed', reasons: ['selection-luck'], border: true });
  });
});

// ---------------------------------------------------------------------------
// Ruling out the target
// ---------------------------------------------------------------------------

/** 30 R values: m + 6s, m − 6s alternating on days 1–24, then six of m on day 25. Mean m, day SE s, MDR 2.8s. */
const B = (m: number, s: number) => [...Array.from({ length: 24 }, (_, i) => (i % 2 === 0 ? m + 6 * s : m - 6 * s)), ...Array(6).fill(m)];
/** The day of each B value: one trade on each of days 1–24, six on day 25. */
const B_DAYS = Array.from({ length: 30 }, (_, i) => Math.min(i, 24));
/** Test trades pairing before and after values, on the given days (default B_DAYS), a minute apart within a day. */
const pairs = (b: number[], a: number[], extra: Trade[] = [], days = B_DAYS): Trade[] => [
  ...b.map((rBefore, i): Trade => ({ time: BASE + days[i] * DAY + i * 60_000, symbol: 'EURUSD', segment: 'test', rBefore, rAfter: a[i], regime: null })),
  ...extra,
];
const same = (b: number[], extra: Trade[] = [], days?: number[]) => pairs(b, b, extra, days);
/** Day groups, every trade of a group equal: the given counts with R alternating ±r per group (positive first), then zeros. */
const groups = (signed: number[], r: number, zeros: number[]) => {
  const values: number[] = [];
  const days: number[] = [];
  [...signed, ...zeros].forEach((c, d) => {
    for (let k = 0; k < c; k++) {
      values.push(d < signed.length ? (d % 2 === 0 ? r : -r) : 0);
      days.push(d);
    }
  });
  return same(values, [], days);
};
const x = (a: Analysis) => ({ excluded: a.targetExcluded, ...v(a) });
const not = (expected: object) => ({ excluded: false, ...expected });
const yes = (expected: object) => ({ excluded: true, ...expected });
const LUCK = { tries: 2 };

describe('diagnosis verdict: target excluded', () => {
  it('excludes only beyond exactly 1.96 SE, before too little evidence and selection luck', () => {
    expect(x(run(same(B(0, 0.5)), { targetR: 0.98 }))).toEqual(not(failed('too-little-evidence')));
    expect(x(run(same(B(0, 0.5)), { targetR: 0.980001 }))).toEqual(yes(failed('no-signal-before-costs')));
    expect(x(run(same(B(0, 0.5), LOW_SEL), { targetR: 0.98, ...LUCK }))).toEqual(not(failed('too-little-evidence')));
    // Selection luck wins over no signal before costs.
    expect(x(run(same(B(0, 0.5), LOW_SEL), { targetR: 0.980001, ...LUCK }))).toEqual(yes(failed('selection-luck')));
    // 0.194 is exactly 1.96 SE above the mean −0.1 in micro-R, whatever the summed doubles say.
    expect(x(run(same(B(-0.1, 0.15)), { targetR: 0.194 }))).toEqual(not(failed('too-little-evidence')));
    expect(x(run(same(B(-0.1, 0.15)), { targetR: 0.194001 }))).toEqual(yes(failed('no-signal-before-costs')));
  });

  it('never excludes on a pass and keeps measurement error and signal below costs first', () => {
    expect(x(run(same(B(6, 1)), { targetR: 2 }))).toEqual(not(PASSED));
    expect(x(run(same(B(0, 0.5)), { targetR: 0.980001, checksFailed: true }))).toEqual(yes(failed('measurement-error')));
    expect(x(run(pairs(B(6, 1), B(0.2, 0.5), LOW_SEL), { targetR: 1.5, ...LUCK }))).toEqual(yes(failed('signal-below-costs')));
  });

  it('needs 30 trades in 25 groups', () => {
    expect(x(run(same(B(0, 0.5)), { targetR: 100 }))).toEqual(yes(failed('no-signal-before-costs')));
    expect(x(run(same(B(0, 0.5).slice(0, 29)), { targetR: 100 }))).toEqual(not(failed('too-little-evidence')));
    // The six day-25 trades one each on days 1–6: 30 trades in 24 groups.
    expect(x(run(same(B(0, 0.5), [], [...B_DAYS.slice(0, 24), 0, 1, 2, 3, 4, 5]), { targetR: 100 }))).toEqual(not(borderline('no-signal-before-costs')));
  });

  it('isolates each concentration limit', () => {
    const two20 = Array(20).fill(2);
    // n² ≥ 15 C: 90² < 15 × 580, 80² ≥ 15 × 400.
    expect(x(run(groups(two20, 3, Array(5).fill(10)), { targetR: 100 }))).toEqual(not(borderline('no-signal-before-costs')));
    expect(x(run(groups(two20, 3, Array(5).fill(8)), { targetR: 100 }))).toEqual(yes(failed('no-signal-before-costs')));
    // M G ≤ 5 n: 8 × 40 > 5 × 47, 5 × 40 ≤ 5 × 44.
    const one38 = Array(38).fill(1);
    expect(x(run(groups(one38, 3, [1, 8]), { targetR: 100 }))).toEqual(not(borderline('no-signal-before-costs')));
    expect(x(run(groups(one38, 3, [1, 5]), { targetR: 100 }))).toEqual(yes(failed('no-signal-before-costs')));
    // Q² ≥ 5 F: four equal nonzero groups give Q² = 4 F, six give 6 F.
    expect(x(run(groups(Array(4).fill(2), 6, Array(26).fill(2)), { targetR: 1 }))).toEqual(not(failed('too-little-evidence')));
    expect(x(run(groups(Array(6).fill(2), 6, Array(24).fill(2)), { targetR: 1 }))).toEqual(yes(failed('no-signal-before-costs')));
  });

  it('keeps luck and no signal a border case while the target is not excluded', () => {
    expect(x(run(pairs(B(0.9, 0.5), B(1, 0.5)), { targetR: 1.5 }))).toEqual(not(borderline('no-signal-before-costs')));
    expect(x(run(same(B(1, 0.5), LOW_SEL), { targetR: 1.5, ...LUCK }))).toEqual(not(borderline('selection-luck')));
    expect(x(run(same(B(0.9, 0.5)), { targetR: 1.88 }))).toEqual(not(failed('no-signal-before-costs', 'signal-below-costs')));
    expect(x(run(same(B(0.9, 0.5)), { targetR: 1.880001 }))).toEqual(yes(failed('no-signal-before-costs', 'signal-below-costs')));
  });

  it('never excludes with zero after-cost spread', () => {
    const flat = pairs(B(0, 0.5), Array(30).fill(0));
    for (const targetR of [0.5, 100, 1000]) expect(x(run(flat, { targetR }))).toEqual(not(failed('too-little-evidence')));
  });
});

describe('diagnosis statistics: trading-week clusters', () => {
  /** 15 trades of 3 R at the Friday instant and 15 of 1 R at the Sunday instant, as test and as selection trades. */
  const layout = (friday: number, sunday: number) =>
    (['test', 'selection'] as const).flatMap((segment) =>
      Array.from({ length: 30 }, (_, k): Trade => ({ time: k < 15 ? friday : sunday, symbol: 'EURUSD', segment, rBefore: k < 15 ? 3 : 1, rAfter: k < 15 ? 3 : 1, regime: null })),
    );
  const ses = (a: Analysis) => [a.testBefore.se, a.testAfter.se, a.selectionAfter.se];
  for (const [season, friday, boundary] of [
    ['winter', '2015-01-09T10:00:00Z', '2015-01-11T22:00:00.000Z'],
    ['summer', '2015-07-10T10:00:00Z', '2015-07-12T21:00:00.000Z'],
  ]) {
    it(`starts a week at Sunday 17:00 New York in ${season}`, () => {
      const b = Date.parse(boundary);
      for (const sunday of [b - 1, b]) {
        const input: Input = { tries: 2, targetR: 1, checksFailed: false, trades: layout(Date.parse(friday), sunday) };
        const week = analyse(input, 'week');
        if (sunday < b) expect(ses(week)).toEqual([null, null, null]);
        else for (const se of ses(week)) close(se, 1);
        // Friday and Sunday are two UTC days either way; day grouping is the default.
        const day = analyse(input, 'day');
        expect(analyse(input)).toEqual(day);
        for (const se of ses(day)) close(se, 1);
      }
    });
  }
});

describe('compareT: the exact order of t after costs', () => {
  const tOf = (trades: Trade[], cluster: 'day' | 'week' = 'day') => analyse({ tries: 1, targetR: 1, checksFailed: false, trades }, cluster).testAfter.t;
  const POS = two(0, 0, 3, 1);
  const NEG = two(0, 0, -3, -1);
  const ZERO = two(0, 0, 1, -1);
  const ONE_DAY = block('test', [{ b: 0, a: 2 }]);

  it('ties equal lists and any scaled copy exactly, and orders a change of one micro-R', () => {
    expect(compareT(POS, POS)).toBe(0);
    expect(compareT(POS, two(0, 0, 6, 2))).toBe(0);
    expect(compareT(NEG, two(0, 0, -0.3, -0.1))).toBe(0);
    expect(compareT(nudge(POS, LAST, 'rAfter', 1), POS)).toBe(1);
    expect(compareT(POS, nudge(POS, LAST, 'rAfter', 1))).toBe(-1);
    expect(compareT(nudge(POS, LAST, 'rAfter', -1), POS)).toBe(-1);
    expect(tOf(nudge(POS, LAST, 'rAfter', 1))!).toBeGreaterThan(tOf(POS)!);
  });

  it('orders negative sums by magnitude the other way, and zero between the signs', () => {
    const worse = two(0, 0, -3, -2);
    expect(tOf(worse)!).toBeLessThan(tOf(NEG)!);
    expect([compareT(worse, NEG), compareT(NEG, worse)]).toEqual([-1, 1]);
    // Raising the lower day of a negative series lowers its spread more than it raises its mean.
    const raised = nudge(NEG, LAST, 'rAfter', 1);
    expect(compareT(raised, NEG)).toBe(Math.sign(tOf(raised)! - tOf(NEG)!));
    expect(tOf(ZERO)).toBe(0);
    expect([compareT(ZERO, NEG), compareT(ZERO, POS), compareT(ZERO, two(0, 0, 2, -2)), compareT(NEG, POS)]).toEqual([1, -1, 0, -1]);
  });

  it('ranks a missing t below any computable t, also a negative one, and ties two missing ones', () => {
    expect(tOf(ONE_DAY)).toBeNull();
    expect([compareT(ONE_DAY, []), compareT([], []), compareT(ONE_DAY, POS), compareT(NEG, ONE_DAY), compareT(POS, [])]).toEqual([0, 0, -1, 1, 1]);
    // Every trade equal: Q = 0, no t.
    expect(compareT(two(0, 0, 1, 1), [])).toBe(0);
  });

  it('clusters by day by default and by trading week on request', () => {
    expect([compareT(POS, []), compareT(POS, [], 'day'), compareT(POS, [], 'week')]).toEqual([1, 1, 0]);
    const weeks = block('test', [{ b: 0, a: 3 }, { b: 0, a: 1 }].flatMap((d) => [d, d, d, d, d, d, d]));
    expect(compareT(weeks, [], 'week')).toBe(1);
    expect(compareT(weeks, nudge(weeks, weeks.length - 1, 'rAfter', 1), 'week')).toBe(-1);
  });

  it('ignores the segment and the value before costs', () => {
    const relabelled = POS.map((t) => ({ ...t, segment: 'selection' as const, rBefore: 99 }));
    expect([compareT(relabelled, POS), compareT(POS, relabelled)]).toEqual([0, 0]);
  });
});

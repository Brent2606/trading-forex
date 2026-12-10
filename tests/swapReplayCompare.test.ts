import { describe, expect, it } from 'vitest';
import { caseResult, exactSum, metrics, neweyWest, REJECT, summarize, weekOf, type CaseResult, type CaseRun, type CaseStatus } from '../src/replay/compare';
import type { RunTrade } from '../src/replay/paperRun';
import { PROTOCOL, REPLAY_DEFAULTS } from '../src/replay/protocol';

const H = 3_600_000;
const D = 24 * H;
const AT = Date.UTC(2026, 0, 5, 10); // Monday 5 January 2026, 10:00 UTC
const swap = { at: AT, out: { id: 'old', desc: 'Old rule' }, in: { id: 'new', desc: 'New rule' } };

let ids = 0;
function tr(open: number, close: number, r: number, net = r * 10, atEnd = false, positionId = ++ids): RunTrade {
  return { positionId, symbol: 'EURUSD', side: 'buy', openTime: AT + open, closeTime: AT + close, net, r, reason: atEnd ? 'manual' : 'sl', atEnd };
}
const run = (trades: RunTrade[], complete = true, lastSeen = AT + 28 * D): CaseRun => ({ trades, complete, lastSeen });
/** k trades closing one hour apart from the swap on, each with this R. */
const hourly = (k: number, r = 1) => Array.from({ length: k }, (_, i) => tr(0, (i + 1) * H, r));
const rs = (values: number[]) => values.map((r, i) => tr(0, (i + 1) * H, r));

describe('the protocol', () => {
  it('is frozen with the agreed numbers', () => {
    expect(Object.isFrozen(PROTOCOL)).toBe(true);
    expect(PROTOCOL).toEqual({ version: 1, followMs: 28 * D, shadowTrades: 5, shadowMaxMs: 14 * D, minCaseTrades: 5, minCases: 30, minWeeks: 26, tCrit: 2.06, nwLag: 4, powerZ: 0.84 });
    expect(REPLAY_DEFAULTS).toEqual({ seed: 1, labBars: 6000, refreshBars: 24, stepsPerBar: 20, warmupSteps: 3000 });
  });
});

describe('one swap: the shadow decision and both variants', () => {
  it('promotes at the fifth close and splits trades around the decision', () => {
    const inn = [
      ...hourly(4),
      tr(3 * H, 5 * H, 1),
      tr(4 * H, 7 * H, -1), // opened before the decision: watched only
      tr(5 * H, 8 * H, 2), // opened at the decision: counts
      tr(6 * H, 28 * D, 0.5, 5, true),
    ];
    const out = [tr(0, 2 * H, -1), tr(4 * H, 9 * H, 3), tr(5 * H, 6 * H, 1), tr(4.5 * H, 28 * D, -0.5, -5, true)];
    const c = caseResult(swap, run(out), run(inn));
    expect(c.decision).toMatchObject({ kind: 'promote', at: AT + 5 * H, count: 5, candidateR: 5, incumbentR: -1 });
    expect(c.current).toEqual({ trades: 8, net: 65, sumR: 6.5, wins: 7, maxDrawdown: 10 });
    // o1 -10, c7 +20, o2 +30, then at the deadline o4 -5 (opened first) and c8 +5.
    expect(c.shadow).toEqual({ trades: 5, net: 40, sumR: 4, wins: 3, maxDrawdown: 10 });
    expect(c.diff).toEqual({ net: -25, sumR: -2.5 });
    expect(c.status).toBe('ok');
    expect(c.evidence).toEqual([]);
  });

  it('decides at the timeout when the fifth close comes later', () => {
    const c = caseResult(swap, run([tr(0, 1 * D, -1), tr(0, 20 * D, -1)]), run([...hourly(4), tr(0, 15 * D, 1)]));
    expect(c.decision).toMatchObject({ kind: 'reject', at: AT + 14 * D, count: 4, candidateR: 4, incumbentR: -1, reason: REJECT.few });
    expect(c.shadow.trades).toBe(2);
    expect(c.current.trades).toBe(5);
  });

  it('rejects a result not above zero, and one not better than the strategy in place', () => {
    const out = [tr(0, H, 3), tr(0, 10 * H, 1)];
    expect(caseResult(swap, run(out), run(rs([1, -1, 1, -1, 0]))).decision).toMatchObject({ kind: 'reject', reason: REJECT.notPositive, candidateR: 0 });
    const c = caseResult(swap, run(out), run([...rs([1, 1, 0, 0, 1]), tr(6 * H, 7 * H, 4)]));
    expect(c.decision).toMatchObject({ kind: 'reject', reason: REJECT.notBetter, candidateR: 3, incumbentR: 3 });
    // A rejection keeps every trade of the strategy in place; current keeps every candidate trade.
    expect(c.shadow).toMatchObject({ trades: 2, sumR: 4 });
    expect(c.current).toMatchObject({ trades: 6, sumR: 7 });
    // Exact R sums: 0.1 + 0.2 - 0.3 is zero, and 0.1 + 0.2 equals 0.3.
    expect(caseResult(swap, run([]), run(rs([0.1, 0.2, -0.3, 0, 0]))).decision).toMatchObject({ reason: REJECT.notPositive, candidateR: 0 });
    const even = caseResult(swap, run([tr(0, H, 0.3)]), run(rs([0.1, 0.2, 0, 0, 0])));
    expect(even.decision).toMatchObject({ reason: REJECT.notBetter, candidateR: 0.3, incumbentR: 0.3 });
    expect(even.diff.sumR).toBe(0);
  });

  it('leaves deadline trades out of the decision', () => {
    const long = { ...PROTOCOL, shadowMaxMs: 30 * D };
    expect(caseResult(swap, run([]), run([...hourly(4), tr(0, 28 * D, 1, 10, true)]), long).decision).toMatchObject({ kind: 'reject', reason: REJECT.few, count: 4 });
    expect(caseResult(swap, run([tr(0, H, 1), tr(0, 28 * D, 5, 50, true)]), run(rs([1, 1, 0, 0, 0])), long).decision).toMatchObject({ kind: 'promote', incumbentR: 1 });
    // An incumbent deadline trade that closes before the decision is left out as well.
    const c = caseResult(swap, run([tr(0, H, 0.5), tr(0, 1 * D, 10, 100, true)]), run([...hourly(4, 0.6), tr(0, 2 * D, 0.6)]), { ...PROTOCOL, followMs: 1 * D });
    expect(c.decision).toMatchObject({ kind: 'promote', at: AT + 2 * D, incumbentR: 0.5 });
  });

  it('counts every normal close tied with the fifth, but no deadline close', () => {
    const inn = [...hourly(5), tr(H, 5 * H, 1), tr(2 * H, 5 * H, -0.5), tr(3 * H, 5 * H, 9, 90, true)];
    expect(caseResult(swap, run([]), run(inn)).decision).toMatchObject({ kind: 'promote', at: AT + 5 * H, count: 7, candidateR: 5.5 });
  });

  it('keeps sub-cent amounts and exact ties without rounding', () => {
    const inn = [tr(0, H, 0.1, 0.004), tr(0, 2 * H, -0.1, -0.003), tr(0, 3 * H, 0.1, 0.001)];
    const c = caseResult(swap, run([tr(0, H, 0.1, 0.002)]), run(inn));
    // A win of less than a cent stays a win, with its exact amount.
    expect(c.current).toMatchObject({ net: 0.002, wins: 2, maxDrawdown: 0.003 });
    expect(c.shadow).toMatchObject({ net: 0.002, wins: 1, maxDrawdown: 0 });
    expect(c.diff.net).toBe(0);
    const higher = caseResult(swap, run([tr(0, H, 0.1, 0.0025)]), run(inn));
    expect(higher.diff.net).toBe(0.0005);
    const s = summarize([c, higher].map((x) => ({ ...x, status: 'ok' as const })));
    expect(s.comparable).toMatchObject({ tied: 1, shadowHigher: 1, currentHigher: 0, meanNetDiff: 0.00025 });
    expect(s.comparable.current.net).toBe(0.004);
    expect(s.comparable.shadow.net).toBe(0.0045);
    expect(s.comparable.current.worstDrawdown).toBe(0.003);
    // 0.1 + 0.2 is not 0.3 in floating point: a tie of 0.1 and 0.2 against 0.3 must stay a tie.
    const cents = caseResult(swap, run([tr(0, 3 * H, 0.3, 0.3)]), run([tr(0, H, 0.1, 0.1), tr(0, 2 * H, 0.2, 0.2)]));
    expect([cents.current.net, cents.diff.net]).toEqual([0.3, 0]);
    expect(metrics([0.1, 0.2, -0.3, 1e-9].map((net, i) => ({ ...tr(0, (i + 1) * H, 0, net), from: 'in' as const })))).toMatchObject({ net: 1e-9, maxDrawdown: 0.3 });
    expect(() => metrics([{ ...tr(0, H, 0, NaN), from: 'in' }])).toThrow(/finite/);
    // A tiny difference beside a larger shared total is not a tie.
    const tiny = caseResult(swap, run([tr(0, H, 1, 100)]), run([tr(0, H, 1, 100), tr(0, 2 * H, 0, 1e-15)]));
    expect(tiny.diff.net).toBe(-1e-15);
    expect(summarize([tiny]).complete).toMatchObject({ currentHigher: 1, tied: 0 });
    expect(exactSum(Array.from({ length: 150_000 }, () => 0.01))).toBe(1500);
  });

  it('has no decision when the prices end before it is due, and is then incomplete', () => {
    const out = [tr(0, H, -1), tr(0, 2 * D, 2)];
    const c = caseResult(swap, run(out, false, AT + 3 * D), run(hourly(2), false, AT + 3 * D));
    expect(c.decision).toMatchObject({ kind: 'none', at: AT + 14 * D });
    expect(c.shadow).toMatchObject({ trades: 2, sumR: 1 });
    expect(c.current).toMatchObject({ trades: 2, sumR: 2 });
    expect(c.status).toBe('incomplete');
    expect(c.evidence).toEqual(['the prices end before the window does']);
    // Once the decision time is observed, it is made, even when the window is not complete.
    const later = caseResult(swap, run(out, false, AT + 20 * D), run(hourly(5), false, AT + 20 * D));
    expect(later.decision.kind).toBe('promote');
    expect(later.status).toBe('incomplete');
    // Quiet runs: the observed time decides, not the last trade.
    const quiet = (seen: number) => caseResult(swap, run(hourly(1), false, AT + seen), run(hourly(2), false, AT + seen)).decision;
    expect(quiet(14 * D - H)).toMatchObject({ kind: 'none' });
    expect(quiet(14 * D)).toMatchObject({ kind: 'reject', reason: REJECT.few });
  });

  it('calls four trades thin and five comparable, naming each shortfall', () => {
    const thin = caseResult(swap, run(hourly(5, -0.5)), run(hourly(4, -0.5)));
    expect(thin.status).toBe('thin');
    expect(thin.evidence).toEqual(['current has 4 trades, 5 are needed']);
    expect(caseResult(swap, run(hourly(3, -0.5)), run(hourly(4, -0.5))).evidence).toEqual(['current has 4 trades, 5 are needed', 'shadow has 3 trades, 5 are needed']);
    expect(caseResult(swap, run(hourly(5, -0.5)), run(hourly(5, -0.5))).status).toBe('ok');
    const none = caseResult(swap, run([]), run([]));
    expect(none.current).toEqual({ trades: 0, net: 0, sumR: 0, wins: 0, maxDrawdown: 0 });
    expect(none.diff).toEqual({ net: 0, sumR: 0 });
  });

  it('does not change what it is given', () => {
    const inn = [tr(5 * H, 6 * H, 1), tr(0, H, 1)];
    const copy = structuredClone(inn);
    caseResult(swap, run([]), run(inn));
    expect(inn).toEqual(copy);
  });
});

describe('metrics', () => {
  const t = (close: number, net: number, from: 'out' | 'in', positionId: number, open = 0) => ({ ...tr(open, close, net / 10, net, false, positionId), from });
  it('measures the drawdown from zero, with partial recovery', () => {
    expect(metrics([t(H, -10, 'out', 1)]).maxDrawdown).toBe(10);
    expect(metrics([t(H, 10, 'out', 1), t(2 * H, -30, 'out', 2), t(3 * H, 20, 'out', 3)])).toEqual({ trades: 3, net: 0, sumR: 0, wins: 2, maxDrawdown: 30 });
  });
  it('orders ties by open time, out before in, then position id', () => {
    // out -5 first, then +10, then -20: the path is -5, 5, -15 (drawdown 20, not 25).
    expect(metrics([t(H, 10, 'in', 1), t(H, -5, 'out', 9), t(2 * H, -20, 'out', 10)]).maxDrawdown).toBe(20);
    expect(metrics([t(H, 10, 'out', 2), t(H, -5, 'out', 1), t(2 * H, -20, 'out', 10)]).maxDrawdown).toBe(20);
    expect(metrics([t(H, 10, 'out', 1, 0), t(H, -5, 'out', 2, -H), t(2 * H, -20, 'out', 10)]).maxDrawdown).toBe(20);
  });
});

function fake(at: number, dR: number, status: CaseStatus = 'ok', dNet = dR * 10): CaseResult {
  const m = (net: number, sumR: number) => ({ trades: 5, net, sumR, wins: 2, maxDrawdown: 7 + Math.max(0, -net) });
  return {
    at,
    out: swap.out,
    in: swap.in,
    decision: { kind: dR > 0 ? 'promote' : 'reject', at, count: 5, candidateR: 1, incumbentR: 0, reason: '' },
    current: m(100, 10),
    shadow: m(100 + dNet, 10 + dR),
    diff: { net: dNet, sumR: dR },
    status,
    evidence: status === 'ok' ? [] : ['x'],
  };
}

/** An independent Newey-West calculation (Bartlett weights, lag 4). */
function nw(x: number[]) {
  const n = x.length;
  const m = x.reduce((a, b) => a + b, 0) / n;
  const d = x.map((v) => v - m);
  const gamma = (k: number) => d.slice(k).reduce((s, v, i) => s + v * d[i], 0) / n;
  const v = gamma(0) + [1, 2, 3, 4].reduce((s, k) => s + 2 * (1 - k / 5) * gamma(k), 0);
  const se = Math.sqrt(v / (n - 1));
  return { m, se, t: m / se, mde: (2.06 + 0.84) * se };
}

describe('the summary', () => {
  const W = 7 * D;
  const MON = Date.UTC(2026, 0, 5);
  it('splits weeks on Monday 00:00 UTC', () => {
    expect(weekOf(MON) - weekOf(MON - 1)).toBe(1);
    expect(weekOf(MON + W - 1)).toBe(weekOf(MON));
  });

  it('counts only ok cases as comparable, ok and thin as complete, and fills empty weeks', () => {
    const s = summarize([fake(MON + H, 1), fake(MON + 3 * W + H, 2), fake(MON + W, -4, 'thin'), fake(MON + 2 * W, 9, 'incomplete')]);
    expect(s.counts).toEqual({ all: 4, ok: 2, thin: 1, incomplete: 1 });
    expect(s.comparable).toMatchObject({ cases: 2, shadowHigher: 2, currentHigher: 0, tied: 0, promotions: 2, meanRDiff: 1.5, meanNetDiff: 15 });
    expect(s.comparable.shadow).toEqual({ trades: 10, net: 230, sumR: 23, worstDrawdown: 7 });
    expect(s.complete).toMatchObject({ cases: 3, shadowHigher: 2, currentHigher: 1, meanRDiff: -1 / 3 });
    expect(s.complete.shadow.worstDrawdown).toBe(7);
    expect(s.weekly.values).toEqual([1, 0, 0, 2]);
    expect(s.verdict).toBe('insufficient');
    expect(s.reasons).toEqual(['30 comparable swap moments are needed, 2 were found', '26 weeks are needed, 4 were found']);
  });

  const diffs = (n: number) => Array.from({ length: n }, (_, i) => Math.sin(i * 1.7) + 0.6);
  const spread = (weeks: number, extra: number, sign = 1) => diffs(weeks + extra).map((v, i) => fake(MON + (i % weeks) * W + (i >= weeks ? D : 0), sign * v));

  it('computes the weekly t, standard error and MDE, and needs 30 cases over 26 weeks', () => {
    const cases = spread(26, 4);
    const s = summarize(cases);
    const weekly = Array.from({ length: 26 }, (_, w) => cases.filter((c) => weekOf(c.at) - weekOf(MON) === w).reduce((a, c) => a + c.diff.sumR, 0));
    const ref = nw(weekly);
    expect(s.weekly.weeks).toBe(26);
    expect(s.weekly.mean).toBeCloseTo(ref.m, 12);
    expect(s.weekly.se!).toBeCloseTo(ref.se, 12);
    expect(s.weekly.t).toBeCloseTo(ref.t, 12);
    expect(s.weekly.mde!).toBeCloseTo(ref.mde, 12);
    expect(s.reasons).toEqual([]);
    expect(neweyWest(weekly, 4).se!).toBeCloseTo(ref.se, 12);
    expect(summarize(spread(26, 3)).reasons).toEqual(['30 comparable swap moments are needed, 29 were found']);
    expect(summarize(spread(25, 5)).reasons).toEqual(['26 weeks are needed, 25 were found']);
  });

  it('gives a verdict at both signed critical boundaries, and no difference in between', () => {
    const up = summarize(spread(26, 4));
    const t = up.weekly.t;
    expect(t).toBeGreaterThan(0);
    expect(summarize(spread(26, 4), { ...PROTOCOL, tCrit: t }).verdict).toBe('shadow_better');
    expect(summarize(spread(26, 4, -1), { ...PROTOCOL, tCrit: t }).verdict).toBe('current_better');
    expect(summarize(spread(26, 4), { ...PROTOCOL, tCrit: t * 1.0001 }).verdict).toBe('no_difference');
    expect(summarize(spread(26, 4, -1), { ...PROTOCOL, tCrit: t * 1.0001 }).verdict).toBe('no_difference');
    expect(up.verdict).toBe(t >= 2.06 ? 'shadow_better' : 'no_difference');
  });

  it('has no standard error when 30 cases give 26 identical weeks, and one once a single week differs', () => {
    for (const sign of [1, -1]) {
      // 22 weeks with one case of 0.03, four weeks with 0.01 and 0.02: every week sums to 0.03 exactly.
      const cases = Array.from({ length: 26 }, (_, w) =>
        w < 22 ? [fake(MON + w * W + H, sign * 0.03)] : [fake(MON + w * W + H, sign * 0.01), fake(MON + w * W + D, sign * 0.02)],
      ).flat();
      expect(cases).toHaveLength(30);
      const s = summarize(cases);
      expect(s.counts).toEqual({ all: 30, ok: 30, thin: 0, incomplete: 0 });
      expect(s.comparable.cases).toBe(30);
      expect(s.weekly.values).toEqual(Array.from({ length: 26 }, () => sign * 0.03));
      expect(s.weekly).toMatchObject({ weeks: 26, mean: sign * 0.03, se: null, t: 0, mde: null });
      expect(s.reasons).toEqual([]);
      expect(s.verdict).toBe('no_difference');
      // The first week has a single case: changing only it gives the series a spread.
      const changed = summarize(cases.map((c, i) => (i === 0 ? fake(c.at, sign * 0.05) : c)));
      const ref = nw(changed.weekly.values);
      expect(changed.weekly.values.filter((v) => v !== sign * 0.03)).toEqual([sign * 0.05]);
      expect(changed.weekly.se!).toBeGreaterThan(0);
      expect(changed.weekly.se!).toBeCloseTo(ref.se, 12);
      expect(changed.weekly.t).toBeCloseTo(ref.t, 12);
      expect(Math.sign(changed.weekly.t)).toBe(sign);
    }
  });

  it('refuses weekly totals that are not finite, also when every week is the same', () => {
    for (const sign of [1, -1]) {
      // Two finite differences of Number.MAX_VALUE per week overflow every weekly total to the same infinity.
      const cases = Array.from({ length: 26 }, (_, w) => [fake(MON + w * W + H, sign * Number.MAX_VALUE, 'ok', 0), fake(MON + w * W + D, sign * Number.MAX_VALUE, 'ok', 0)]).flat();
      expect(cases).toHaveLength(52);
      expect(() => summarize(cases)).toThrow(/finite/);
      expect(() => neweyWest(Array.from({ length: 26 }, () => sign * Infinity), 4)).toThrow(/finite/);
    }
  });

  it('handles empty input', () => {
    const s = summarize([]);
    expect(s.counts).toEqual({ all: 0, ok: 0, thin: 0, incomplete: 0 });
    expect(s.comparable).toMatchObject({ cases: 0, meanNetDiff: 0, meanRDiff: 0, current: { trades: 0, net: 0, sumR: 0, worstDrawdown: 0 } });
    expect(s.weekly).toEqual({ firstWeek: null, weeks: 0, values: [], mean: 0, se: null, t: 0, mde: null });
    expect(s.verdict).toBe('insufficient');
    expect(s.reasons).toEqual(['30 comparable swap moments are needed, 0 were found', '26 weeks are needed, 0 were found']);
  });
});

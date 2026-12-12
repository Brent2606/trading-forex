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
    expect(PROTOCOL).toEqual({ version: 2, evidenceWeek: 'trade close', followMs: 28 * D, shadowTrades: 5, shadowMaxMs: 14 * D, minCaseTrades: 5, minCases: 30, minWeeks: 26, tCrit: 2.06, nwLag: 4, powerZ: 0.84 });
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
    // Forced to ok in place: the result keeps its identity, and with it the trades it counts.
    for (const x of [c, higher]) x.status = 'ok';
    const s = summarize([c, higher]);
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

/**
 * A real result of caseResult with synthetic trades, all opened at the swap and closed within hours of it (or `shift`
 * later). Current: five trades, R 10, net 100, two wins, drawdown 7. Shadow: five incumbent trades, R 10 + dR and net
 * 100 + dNet, so diff.sumR is exactly dR and every counted close of the case falls in its swap week (unless shifted).
 * Without a shift the candidate's fifth close decides before any incumbent close, so the swap is promoted; the shadow
 * variant keeps every incumbent trade either way. 'thin' drops one current trade; 'incomplete' ends the prices early.
 */
function fake(at: number, dR: number, status: CaseStatus = 'ok', dNet = dR * 10, shift = 0): CaseResult {
  const t = (close: number, r: number, net: number) => tr(at - AT, at - AT + shift + close, r, net);
  const cur: [number, number][] = [[-0.7, -7], [0, 0], [0, 0], [5, 50], [5.7, 57]];
  const inn = (status === 'thin' ? cur.filter((_, i) => i !== 1) : cur).map(([r, net], i) => t((i + 1) * H, r, net));
  const outR = [-0.7, 0, 5, 5.7, dR];
  const outNet = [-7, 0, 0, 50, 57 + dNet];
  const out = outR.map((r, i) => t((6 + i) * H, r, outNet[i]));
  const complete = status !== 'incomplete';
  const lastSeen = at + (complete ? 28 : 20) * D;
  return caseResult({ ...swap, at }, run(out, complete, lastSeen), run(inn, complete, lastSeen));
}

/** Rows computed on their own: plain loops and float sums, weeks counted from Monday 5 January 1970 UTC. */
function rowsOf(list: readonly { at: number; shadow: readonly RunTrade[]; current: readonly RunTrade[] }[], followMs = 28 * D) {
  const MONDAY = Date.UTC(1970, 0, 5);
  const wk = (t: number) => Math.floor((t - MONDAY) / (7 * D));
  const rows = new Map<number, { active: number; sumR: number }>();
  for (const c of list) {
    const end = Math.max(c.at + followMs, ...[...c.shadow, ...c.current].map((t) => t.closeTime));
    for (let w = wk(c.at); w <= wk(end); w++) rows.set(w, { active: (rows.get(w)?.active ?? 0) + 1, sumR: rows.get(w)?.sumR ?? 0 });
    for (const t of c.shadow) rows.get(wk(t.closeTime))!.sumR += t.r;
    for (const t of c.current) rows.get(wk(t.closeTime))!.sumR -= t.r;
  }
  return [...rows].map(([week, v]) => ({ week, start: MONDAY + week * 7 * D, ...v })).sort((a, b) => a.week - b.week);
}

/** The trades each variant counts, selected here on their own from the decision: shadow first and current. */
function selected(c: CaseResult, out: readonly RunTrade[], inn: readonly RunTrade[]) {
  const at = c.decision.at;
  const shadow = c.decision.kind === 'promote' ? [...out.filter((t) => t.openTime < at), ...inn.filter((t) => t.openTime >= at)] : [...out];
  return { at: c.at, shadow, current: [...inn] };
}

/** Same weeks, starts and activity, and the same R per week within 1e-9. */
function expectRows(got: readonly { week: number; start: number; active: number; sumR: number }[], want: readonly { week: number; start: number; active: number; sumR: number }[]) {
  expect(got.map(({ week, start, active }) => ({ week, start, active }))).toEqual(want.map(({ week, start, active }) => ({ week, start, active })));
  got.forEach((r, i) => expect(Math.abs(r.sumR - want[i].sumR)).toBeLessThan(1e-9));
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

  // Name kept from protocol version 1; "empty weeks" are now active weeks without a close (sumR 0).
  it('counts only ok cases as comparable, ok and thin as complete, and fills empty weeks', () => {
    const s = summarize([fake(MON + H, 1), fake(MON + 3 * W + H, 2), fake(MON + W, -4, 'thin'), fake(MON + 2 * W, 9, 'incomplete')]);
    expect(s.counts).toEqual({ all: 4, ok: 2, thin: 1, incomplete: 1, thinCurrent: 1, thinShadow: 0, thinBoth: 0 });
    expect(s.comparable).toMatchObject({ cases: 2, shadowHigher: 2, currentHigher: 0, tied: 0, promotions: 2, meanRDiff: 1.5, meanNetDiff: 15 });
    expect(s.comparable.shadow).toEqual({ trades: 10, net: 230, sumR: 23, worstDrawdown: 7 });
    expect(s.complete).toMatchObject({ cases: 3, shadowHigher: 2, currentHigher: 1, meanRDiff: -1 / 3 });
    expect(s.complete.shadow.worstDrawdown).toBe(7);
    // Each 28-day window is active in five weeks; every trade closes in its swap week; thin and incomplete add nothing.
    const w0 = weekOf(MON);
    expect(s.weeks).toEqual(
      [[0, 1, 1], [1, 1, 0], [2, 1, 0], [3, 2, 2], [4, 2, 0], [5, 1, 0], [6, 1, 0], [7, 1, 0]].map(([k, active, sumR]) => ({ week: w0 + k, start: MON + k * W, active, sumR })),
    );
    expect(s.weekly.weeks).toBe(8);
    expect(s.verdict).toBe('insufficient');
    expect(s.reasons).toEqual(['30 comparable swap moments are needed, 2 were found', '26 weeks are needed, 8 were found']);
  });

  const diffs = (n: number) => Array.from({ length: n }, (_, i) => Math.sin(i * 1.7) + 0.6);
  /** `n` cases with swaps in the first `weeks` - 4 weeks, whose five-week windows make exactly `weeks` active weeks. */
  const spread = (weeks: number, n: number, sign = 1) => diffs(n).map((v, i) => fake(MON + (i % (weeks - 4)) * W + (i >= weeks - 4 ? D : 0), sign * v));

  it('computes the weekly t, standard error and MDE, and needs 30 cases over 26 weeks', () => {
    const cases = spread(26, 30);
    const s = summarize(cases);
    // Every case closes its trades in its swap week; the last four active weeks have no close.
    const weekly = Array.from({ length: 26 }, (_, w) => cases.filter((c) => weekOf(c.at) - weekOf(MON) === w).reduce((a, c) => a + c.diff.sumR, 0));
    expect(weekly.slice(22)).toEqual([0, 0, 0, 0]);
    expect(s.weeks.map((r) => r.week - weekOf(MON))).toEqual(Array.from({ length: 26 }, (_, w) => w));
    s.weeks.forEach((r, i) => expect(r.sumR).toBeCloseTo(weekly[i], 12));
    const ref = nw(weekly);
    expect(s.weekly.weeks).toBe(26);
    expect(s.weekly.mean).toBeCloseTo(ref.m, 12);
    expect(s.weekly.se!).toBeCloseTo(ref.se, 12);
    expect(s.weekly.t).toBeCloseTo(ref.t, 12);
    expect(s.weekly.mde!).toBeCloseTo(ref.mde, 12);
    expect(s.reasons).toEqual([]);
    expect(neweyWest(weekly, 4).se!).toBeCloseTo(ref.se, 12);
    expect(summarize(spread(26, 29)).reasons).toEqual(['30 comparable swap moments are needed, 29 were found']);
    expect(summarize(spread(25, 30)).reasons).toEqual(['26 weeks are needed, 25 were found']);
  });

  it('gives a verdict at both signed critical boundaries, and no difference in between', () => {
    const up = summarize(spread(26, 30));
    const t = up.weekly.t;
    expect(t).toBeGreaterThan(0);
    expect(summarize(spread(26, 30), { ...PROTOCOL, tCrit: t }).verdict).toBe('shadow_better');
    expect(summarize(spread(26, 30, -1), { ...PROTOCOL, tCrit: t }).verdict).toBe('current_better');
    expect(summarize(spread(26, 30), { ...PROTOCOL, tCrit: t * 1.0001 }).verdict).toBe('no_difference');
    expect(summarize(spread(26, 30, -1), { ...PROTOCOL, tCrit: t * 1.0001 }).verdict).toBe('no_difference');
    expect(up.verdict).toBe(t >= 2.06 ? 'shadow_better' : 'no_difference');
  });

  it('has no standard error when 30 cases give 26 identical weeks, and one once a single week differs', () => {
    for (const sign of [1, -1]) {
      // 22 weeks with one case of 0.03 closing in its swap week; in weeks 18 to 21 two more swaps of 0.01 and 0.02
      // close four weeks later, in weeks 22 to 25: all 26 active weeks sum to 0.03 exactly.
      const cases = [
        ...Array.from({ length: 22 }, (_, w) => fake(MON + w * W + H, sign * 0.03)),
        ...Array.from({ length: 4 }, (_, k) => [fake(MON + (18 + k) * W + D, sign * 0.01, 'ok', sign * 0.1, 4 * W), fake(MON + (18 + k) * W + 2 * D, sign * 0.02, 'ok', sign * 0.2, 4 * W)]).flat(),
      ];
      expect(cases).toHaveLength(30);
      const s = summarize(cases);
      expect(s.counts).toEqual({ all: 30, ok: 30, thin: 0, incomplete: 0, thinCurrent: 0, thinShadow: 0, thinBoth: 0 });
      expect(s.comparable.cases).toBe(30);
      expect(s.weeks.map((r) => r.week - weekOf(MON))).toEqual(Array.from({ length: 26 }, (_, w) => w));
      expect(s.weeks.map((r) => r.sumR)).toEqual(Array.from({ length: 26 }, () => sign * 0.03));
      expect(s.weekly).toMatchObject({ weeks: 26, mean: sign * 0.03, se: null, t: 0, mde: null });
      expect(s.reasons).toEqual([]);
      expect(s.verdict).toBe('no_difference');
      // The first week has a single case: changing only it gives the series a spread.
      const changed = summarize(cases.map((c, i) => (i === 0 ? fake(c.at, sign * 0.05) : c)));
      const values = changed.weeks.map((r) => r.sumR);
      const ref = nw(values);
      expect(values.filter((v) => v !== sign * 0.03)).toEqual([sign * 0.05]);
      expect(changed.weekly.se!).toBeGreaterThan(0);
      expect(changed.weekly.se!).toBeCloseTo(ref.se, 12);
      expect(changed.weekly.t).toBeCloseTo(ref.t, 12);
      expect(Math.sign(changed.weekly.t)).toBe(sign);
    }
  });

  it('refuses weekly totals that are not finite, also when every week is the same', () => {
    for (const sign of [1, -1]) {
      // Two finite differences of Number.MAX_VALUE per active week overflow every weekly total to the same infinity:
      // two swaps in each of weeks 0 to 21, and two more in weeks 18 to 21 whose trades close in weeks 22 to 25.
      const M = sign * Number.MAX_VALUE;
      const cases = [
        ...Array.from({ length: 22 }, (_, w) => [fake(MON + w * W + H, M, 'ok', 0), fake(MON + w * W + D, M, 'ok', 0)]).flat(),
        ...Array.from({ length: 4 }, (_, k) => [2 * D, 3 * D].map((o) => fake(MON + (18 + k) * W + o, M, 'ok', 0, 4 * W))).flat(),
      ];
      expect(cases).toHaveLength(52);
      expect(cases.every((c) => c.status === 'ok' && Number.isFinite(c.diff.sumR))).toBe(true);
      expect(() => summarize(cases)).toThrow(/finite/);
      expect(() => neweyWest(Array.from({ length: 26 }, () => sign * Infinity), 4)).toThrow(/finite/);
    }
  });

  it('refuses a counted close before its swap, which would add a week ahead of the window', () => {
    // 30 cases over 25 active weeks; one has an incumbent trade closing on the Sunday before its Monday swap.
    const cases = spread(25, 30);
    expect(summarize(cases).reasons).toEqual(['26 weeks are needed, 25 were found']);
    const early = tr(-12 * H, -11 * H, 3); // closed Sunday 4 January 2026 23:00, before the swap of Monday 5 January 10:00
    const out = [early, ...[1, 2, 3, 4].map((k) => tr(0, k * H, 1))];
    const pre = caseResult(swap, run(out), run(hourly(5)));
    expect(pre.status).toBe('ok');
    expect(weekOf(early.closeTime)).toBe(weekOf(AT) - 1);
    expect(() => summarize([...cases.slice(1), pre])).toThrow(/before its swap/);
  });

  it('refuses a follow-up time or window end that is not a usable date, at once', () => {
    const one = [fake(MON + H, 1)];
    for (const followMs of [NaN, Infinity, -Infinity, -1]) expect(() => summarize(one, { ...PROTOCOL, followMs })).toThrow(/follow-up time/);
    expect(() => summarize(one, { ...PROTOCOL, followMs: Number.MAX_VALUE })).toThrow(/date range/);
    expect(() => summarize(one, { ...PROTOCOL, followMs: 8.64e15 })).toThrow(/date range/);
    expect(() => summarize([fake(Number.MAX_SAFE_INTEGER, 1)])).toThrow(/date range/);
    // Also with no comparable case, an invalid follow-up time is refused.
    expect(() => summarize([], { ...PROTOCOL, followMs: NaN })).toThrow(/follow-up time/);
    expect(summarize(one, { ...PROTOCOL, followMs: 0 }).weeks).toEqual([{ week: weekOf(MON), start: MON, active: 1, sumR: 1 }]);
  });

  it('handles empty input', () => {
    const s = summarize([]);
    expect(s.counts).toEqual({ all: 0, ok: 0, thin: 0, incomplete: 0, thinCurrent: 0, thinShadow: 0, thinBoth: 0 });
    expect(s.comparable).toMatchObject({ cases: 0, meanNetDiff: 0, meanRDiff: 0, current: { trades: 0, net: 0, sumR: 0, worstDrawdown: 0 } });
    expect(s.weekly).toEqual({ weeks: 0, mean: 0, se: null, t: 0, mde: null });
    expect(s.weeks).toEqual([]);
    expect(s.overlap).toEqual({ overlapping: 0, maxActive: 0, meanActive: 0 });
    expect(s.verdict).toBe('insufficient');
    expect(s.reasons).toEqual(['30 comparable swap moments are needed, 0 were found', '26 weeks are needed, 0 were found']);
  });
});

describe('weekly evidence by trade close (protocol version 2)', () => {
  const W = 7 * D;
  const MON = Date.UTC(2026, 0, 5); // week 2922: 20454 days after Monday 5 January 1970
  const row = (week: number, active: number, sumR: number) => ({ week, start: MON + (week - 2922) * W, active, sumR });

  it('books shadow R positively and current R negatively in the week each trade closed, split at Monday 00:00 UTC', () => {
    const M19 = Date.UTC(2026, 0, 19);
    const c = (close: number, r: number) => tr(0, close - AT, r);
    // Closes one millisecond before and exactly at Monday 19 January 00:00 UTC.
    const out = [c(M19 - 1, 2), c(M19, 3), c(M19 + 7 * D + 5 * H, 1), c(M19 + 7 * D + 6 * H, 1), c(M19 + 14 * D + H, -0.5)];
    const inn = [c(M19 - 1, 0.5), c(M19 + H, -1), c(M19 + 7 * D, -1), c(M19 + 7 * D + H, 0.25), c(M19 + 14 * D + 2 * H, 0.25)];
    const r = caseResult(swap, run(out), run(inn));
    // Two candidate closes by the timeout: rejected, so shadow keeps every incumbent trade.
    expect(r).toMatchObject({ status: 'ok', decision: { kind: 'reject', count: 2, reason: REJECT.few }, diff: { sumR: 7.5 } });
    const s = summarize([r]);
    expect(s.weeks).toEqual([
      { week: 2922, start: Date.UTC(2026, 0, 5), active: 1, sumR: 0 }, // the swap week: no close
      { week: 2923, start: Date.UTC(2026, 0, 12), active: 1, sumR: 1.5 }, // 2 - 0.5, closed at 23:59:59.999 on Sunday
      { week: 2924, start: Date.UTC(2026, 0, 19), active: 1, sumR: 4 }, // 3 - (-1), from Monday 00:00 on
      { week: 2925, start: Date.UTC(2026, 0, 26), active: 1, sumR: 2.75 }, // 1 + 1 - (-1) - 0.25
      { week: 2926, start: Date.UTC(2026, 1, 2), active: 1, sumR: -0.75 }, // -0.5 - 0.25; the window ends 2 February 10:00
    ]);
    expect(s.weeks.map((w) => w.start)).toEqual(s.weeks.map((w) => row(w.week, 1, 0).start));
    expect([weekOf(M19 - 1), weekOf(M19)]).toEqual([2923, 2924]);
    expect(exactSum(s.weeks.map((w) => w.sumR))).toBe(r.diff.sumR);
    expect(s.overlap).toEqual({ overlapping: 0, maxActive: 1, meanActive: 1 });
  });

  it('cancels a trade both variants share after a promotion in its close week, and lets that close extend the window', () => {
    // The candidate's fifth close at 5:00 decides; its trade opened at 5:00 is counted by both variants.
    const shared = tr(5 * H, 36 * D, 2); // Tuesday 10 February, after the nominal end on Monday 2 February
    const inn = [...hourly(5, 1), shared];
    const out = [0.5, 0.5, 0.5, 0.5, 0.5].map((r, i) => tr(0, (6 + i) * H, r));
    const r = caseResult(swap, run(out), run(inn));
    expect(r.decision).toMatchObject({ kind: 'promote', at: AT + 5 * H });
    expect([r.shadow.trades, r.current.trades, r.diff.sumR]).toEqual([6, 6, -2.5]);
    const s = summarize([r]);
    expect(s.weeks).toEqual([row(2922, 1, -2.5), row(2923, 1, 0), row(2924, 1, 0), row(2925, 1, 0), row(2926, 1, 0), row(2927, 1, 0)]);
    expect(Object.is(s.weeks[5].sumR, 0)).toBe(true);
    expectRows(s.weeks, rowsOf([selected(r, out, inn)]));
  });

  it('extends the window through the week of a counted deadline close after the nominal end', () => {
    // Swap on Sunday 11 January 23:30: the nominal end is Sunday 8 February 23:30, the deadline close Monday 9 February 00:00.
    const SUN = Date.UTC(2026, 0, 11, 23, 30);
    const t = (open: number, close: number, r: number, atEnd = false) => tr(SUN - AT + open, SUN - AT + close, r, r * 10, atEnd);
    const normal = [1, 2, 3, 4, 5].map((k) => t(0, k * H, -0.2));
    const deadline = t(H, 28 * D + 30 * 60_000, 1.5, true);
    const inn = [1, 2, 3, 4, 5].map((k) => t(0, k * H, -0.3));
    const at = { ...swap, at: SUN };
    const r = caseResult(at, run([...normal, deadline]), run(inn));
    // The candidate's R is not above zero: rejected, and the shadow variant counts the deadline close.
    expect(r).toMatchObject({ status: 'ok', decision: { kind: 'reject', reason: REJECT.notPositive }, shadow: { trades: 6 }, diff: { sumR: 2 } });
    expect(weekOf(deadline.closeTime)).toBe(2927);
    const s = summarize([r]);
    expect(s.weeks).toEqual([row(2922, 1, 0), row(2923, 1, 0.5), row(2924, 1, 0), row(2925, 1, 0), row(2926, 1, 0), row(2927, 1, 1.5)]);
    // Without that close the window ends in week 2926.
    const without = caseResult(at, run(normal), run(inn));
    expect(summarize([without]).weeks.map((w) => w.week)).toEqual([2922, 2923, 2924, 2925, 2926]);
  });

  it('counts overlapping windows once each, not touching ones, keeps zero weeks and leaves inactive gaps out', () => {
    const a = fake(MON + H, 1); // alone
    const b = fake(MON + 10 * W + H, 2);
    const c = fake(b.at + 10 * D, -1); // overlaps b
    const d = fake(MON + 20 * W + H, 0.5);
    const e = fake(d.at + 28 * D, 0.25); // starts exactly where d ends: they only touch, in the same calendar week
    const s = summarize([a, b, c, d, e]);
    const k = (w: number) => 2922 + w;
    const want = [
      ...[0, 1, 2, 3, 4].map((w) => row(k(w), 1, w === 0 ? 1 : 0)),
      row(k(10), 1, 2),
      row(k(11), 2, -1),
      ...[12, 13, 14].map((w) => row(k(w), 2, 0)),
      row(k(15), 1, 0),
      row(k(20), 1, 0.5),
      ...[21, 22, 23].map((w) => row(k(w), 1, 0)),
      row(k(24), 2, 0.25),
      ...[25, 26, 27, 28].map((w) => row(k(w), 1, 0)),
    ];
    expect(s.weeks).toEqual(want);
    expect(s.overlap).toEqual({ overlapping: 2, maxActive: 2, meanActive: 25 / 20 });
    // The gaps are left out and the rows around them are adjacent observations of the Newey-West series.
    const ref = nw(want.map((w) => w.sumR));
    expect(s.weekly.weeks).toBe(20);
    expect(s.weekly.mean).toBeCloseTo(ref.m, 12);
    expect(s.weekly.se!).toBeCloseTo(ref.se, 12);
    expect(s.weekly.t).toBeCloseTo(ref.t, 12);
    expect(s.weekly.mde!).toBeCloseTo(ref.mde, 12);
    // Thin and incomplete cases, even inside or beside these windows, change neither the rows nor the overlap.
    const more = summarize([a, fake(MON + 2 * W, 7, 'thin'), b, c, fake(b.at + D, 9, 'incomplete'), fake(MON + 6 * W, 3, 'thin'), d, e]);
    expect(more.weeks).toEqual(want);
    expect(more.overlap).toEqual(s.overlap);
    // No comparable case: no rows and all-zero overlap.
    expect(summarize([fake(MON, 1, 'thin'), fake(MON + D, 1, 'incomplete')])).toMatchObject({ weeks: [], overlap: { overlapping: 0, maxActive: 0, meanActive: 0 } });
  });

  it('puts 30 comparable swaps active in the same five weeks into five rows, too few for a verdict', () => {
    const cases = Array.from({ length: 30 }, (_, i) => fake(MON + H + i * 60_000, (i % 3) - 0.75));
    const s = summarize(cases);
    expect(s.counts).toMatchObject({ ok: 30 });
    expect(s.weeks).toEqual([row(2922, 30, 7.5), row(2923, 30, 0), row(2924, 30, 0), row(2925, 30, 0), row(2926, 30, 0)]);
    expect(s.overlap).toEqual({ overlapping: 30, maxActive: 30, meanActive: 30 });
    expect(s.verdict).toBe('insufficient');
    expect(s.reasons).toEqual(['26 weeks are needed, 5 were found']);
  });

  it('counts thin cases by cause, and a truncated case under incomplete alone', () => {
    // [incumbent trades, candidate trades, prices complete]; all open at the swap, so the shadow variant keeps the incumbent's.
    const fixtures: [number, number, boolean][] = [
      [5, 4, true], // current short
      [3, 5, true], // promoted; shadow short
      [2, 9, true], // promoted; shadow short
      [3, 4, true], // both short
      [0, 0, true], // both short
      [5, 5, true], // ok
      [6, 7, true], // ok
      [4, 4, false], // truncated with too few trades: incomplete only
      [1, 6, false], // incomplete only
    ];
    const results = fixtures.map(([o, n, complete]) => caseResult(swap, run(hourly(o), complete, AT + 20 * D), run(hourly(n), complete, AT + 20 * D)));
    results.forEach((r, i) => expect([r.shadow.trades, r.current.trades]).toEqual([fixtures[i][0], fixtures[i][1]]));
    const thin = fixtures.filter(([o, n, complete]) => complete && (o < 5 || n < 5));
    const want = {
      all: fixtures.length,
      ok: fixtures.filter(([o, n, complete]) => complete && o >= 5 && n >= 5).length,
      thin: thin.length,
      incomplete: fixtures.filter(([, , complete]) => !complete).length,
      thinCurrent: thin.filter(([o, n]) => n < 5 && o >= 5).length,
      thinShadow: thin.filter(([o, n]) => o < 5 && n >= 5).length,
      thinBoth: thin.filter(([o, n]) => o < 5 && n < 5).length,
    };
    expect(want).toEqual({ all: 9, ok: 2, thin: 5, incomplete: 2, thinCurrent: 1, thinShadow: 2, thinBoth: 2 });
    const s = summarize(results);
    expect(s.counts).toEqual(want);
    expect(s.counts.thinCurrent + s.counts.thinShadow + s.counts.thinBoth).toBe(s.counts.thin);
    expect(results.map((r) => r.status)).toEqual(['thin', 'thin', 'thin', 'thin', 'thin', 'ok', 'ok', 'incomplete', 'incomplete']);
  });

  it('agrees with an independently signed trade total on 48 generated cases of every status', () => {
    let seed = 20_260_105;
    const rnd = () => (seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32;
    const base = Date.UTC(2025, 0, 6);
    const made = Array.from({ length: 48 }, (_, i) => {
      const at = base + Math.round(i * 2.5 * 24) * H + Math.floor(rnd() * 24) * H;
      const trades = (n: number, bias: number, maxOpen: number) =>
        Array.from({ length: n }, () => {
          const open = Math.floor(rnd() * maxOpen) * H;
          return tr(at - AT + open, at - AT + open + (1 + Math.floor(rnd() * 200)) * H, Math.round((rnd() * 4 - 2 + bias) * 100) / 100);
        });
      const out = trades(3 + Math.floor(rnd() * 6), 0, 20 * 24);
      const inn = trades(3 + Math.floor(rnd() * 6), i % 2 ? 1.5 : -0.5, 5 * 24);
      // Opened after the latest possible decision: after a promotion both variants count it.
      if (i % 2) inn.push(tr(at - AT + 14 * D + H, at - AT + 14 * D + (2 + Math.floor(rnd() * 200)) * H, Math.round((rnd() * 4 - 2) * 100) / 100));
      // Some windows close a trade at the deadline, just after the nominal end.
      if (rnd() < 0.4) out.push(tr(at - AT + 2 * D, at - AT + 28 * D + 30 * 60_000, Math.round((rnd() * 2 - 1) * 100) / 100, 1, true));
      if (rnd() < 0.4) inn.push(tr(at - AT + 6 * D, at - AT + 28 * D + 30 * 60_000, Math.round((rnd() * 2 - 1) * 100) / 100, 1, true));
      const complete = i % 7 !== 3;
      const result = caseResult({ ...swap, at }, run(out, complete, at + (complete ? 28 : 20) * D), run(inn, complete, at + (complete ? 28 : 20) * D));
      return { result, out, inn };
    });
    const results = made.map((m) => m.result);
    const statuses = new Set(results.map((r) => r.status));
    expect([...statuses].sort()).toEqual(['incomplete', 'ok', 'thin']);
    const ok = made.filter((m) => m.result.status === 'ok');
    expect(ok.length).toBeGreaterThanOrEqual(10);
    expect(ok.filter((m) => m.result.decision.kind === 'promote').length).toBeGreaterThan(0);
    // At least one promoted comparable case counts a candidate trade in both variants.
    expect(ok.some((m) => m.result.decision.kind === 'promote' && m.inn.some((t) => t.openTime >= m.result.decision.at))).toBe(true);
    const picked = ok.map((m) => selected(m.result, m.out, m.inn));
    picked.forEach((p, i) => expect([p.shadow.length, p.current.length]).toEqual([ok[i].result.shadow.trades, ok[i].result.current.trades]));
    let total = 0;
    for (const p of picked) {
      for (const t of p.shadow) total += t.r;
      for (const t of p.current) total -= t.r;
    }
    const s = summarize(results);
    const want = rowsOf(picked);
    expect(new Set(want.map((w) => w.week)).size).toBeGreaterThan(15);
    expectRows(s.weeks, want);
    expect(Math.abs(s.weeks.reduce((a, w) => a + w.sumR, 0) - total)).toBeLessThan(1e-9);
    expect(Math.abs(exactSum(ok.map((m) => m.result.diff.sumR)) - total)).toBeLessThan(1e-9);
    // Overlap, recomputed on its own from the counted closes.
    const ends = picked.map((p) => Math.max(p.at + 28 * D, ...[...p.shadow, ...p.current].map((t) => t.closeTime)));
    const overlapping = picked.filter((p, i) => picked.some((q, j) => j !== i && p.at < ends[j] && q.at < ends[i])).length;
    expect(s.overlap).toEqual({ overlapping, maxActive: Math.max(...want.map((w) => w.active)), meanActive: want.reduce((a, w) => a + w.active, 0) / want.length });
    expect(s.counts.thinCurrent + s.counts.thinShadow + s.counts.thinBoth).toBe(s.counts.thin);
  });
});

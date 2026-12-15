import { describe, expect, it } from 'vitest';
import { decide, displayT, holm, ordinaryPasses, weeklyStats, type TradeU, type WeeklyStats } from '../scripts/holdout/decision';
import { holmThresholds, studentCdf, thresholdP, tQuantile } from '../scripts/holdout/protocol';

const W = 50;
const HOLM = holmThresholds();

describe('Student t CDF (finite sums)', () => {
  it('odd df: 1 (Cauchy) and 3', () => {
    for (const t of [0, 0.3, 1, 2.5, 7]) {
      expect(studentCdf(t, 1)).toBeCloseTo(0.5 + Math.atan(t) / Math.PI, 14);
      const th = Math.atan(t / Math.sqrt(3));
      expect(studentCdf(t, 3)).toBeCloseTo(0.5 + (th + Math.sin(th) * Math.cos(th)) / Math.PI, 14);
    }
  });
  it('even df: 2 and 4', () => {
    for (const t of [0, 0.3, 1, 2.5, 7]) {
      expect(studentCdf(t, 2)).toBeCloseTo((1 + t / Math.sqrt(2 + t * t)) / 2, 14);
      const th = Math.atan(t / 2);
      expect(studentCdf(t, 4)).toBeCloseTo((1 + Math.sin(th) * (1 + Math.cos(th) ** 2 / 2)) / 2, 14);
    }
  });
  it('known quantiles', () => {
    expect(tQuantile(0.025, 10)).toBe('2.229'); // 2.2281 rounded up
    expect(tQuantile(0.05, 1)).toBe('6.314'); // 6.3138
  });
});

describe('Holm thresholds at W = 50', () => {
  it('are the eight exact strings', () => {
    expect(HOLM).toEqual(['3.109', '3.062', '3.006', '2.940', '2.858', '2.750', '2.594', '2.313']);
    expect(tQuantile(0.0125, 49)).toBe('2.313');
  });
});

/** Weekly sums that meet threshold p exactly in both t tests: x = p + 35000 * (+1 at a, -1 at a + 5). */
function exact(p: bigint, a = 3): bigint[] {
  return Array.from({ length: W }, (_, t) => p + (t === a ? 35_000n : t === a + 5 ? -35_000n : 0n));
}
const both = (x: bigint[], y = x): { vast: WeeklyStats; variabel: WeeklyStats } => ({ vast: weeklyStats(x), variabel: weeklyStats(y) });
const minusOne = (x: bigint[]) => x.map((v, t) => (t === 40 ? v - 1n : v));

describe('Holm steps', () => {
  const rules = HOLM.map((s) => exact(thresholdP(s)));

  it('passes every step at equality, in order of strength', () => {
    const steps = holm(rules.map((x) => both(x)), W, HOLM);
    expect(steps.map((s) => s.rule)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(steps.every((s) => s.passed)).toBe(true);
  });

  for (let j = 0; j < 8; j++) {
    it(`stops at step ${j + 1} one micro-R below its threshold`, () => {
      const xs = rules.map((x, i) => (i === j ? minusOne(x) : x));
      const steps = holm(xs.map((x) => both(x)), W, HOLM);
      expect(steps.length).toBe(j + 1);
      expect(steps.slice(0, j).every((s) => s.passed)).toBe(true);
      expect(steps[j]).toMatchObject({ rule: j, passed: false, threshold: HOLM[j] });
    });
  }

  it('the weaker variant decides the order and each step needs both variants', () => {
    // Rule 0 is the strongest in 'vast' but weak in 'variabel'.
    const strong = exact(thresholdP('9.000'));
    const per = rules.map((x) => both(x));
    per[0] = both(strong, rules[7]);
    per[7] = both(rules[0]);
    const steps = holm(per, W, HOLM);
    expect(steps[0].rule).toBe(7);
    expect(steps.map((s) => s.rule)).toEqual([7, 1, 2, 3, 4, 5, 6, 0]);
    expect(steps.every((s) => s.passed)).toBe(true);
    per[0] = both(strong, minusOne(rules[7]));
    expect(holm(per, W, HOLM).at(-1)).toMatchObject({ rule: 0, passed: false });
  });

  it('keeps ties in their order and ranks constant or negative rules last, never passing', () => {
    const tie = both(rules[0]);
    const flat = both(Array.from({ length: W }, () => 5n));
    const neg = both(exact(thresholdP('3.109')).map((v) => -v));
    const zero = both(Array.from({ length: W }, () => 0n));
    const steps = holm([flat, tie, neg, tie, zero, tie, tie, tie], W, HOLM);
    expect(steps.map((s) => s.rule)).toEqual([1, 3, 5, 6, 7, 0]);
    expect(steps.map((s) => s.passed)).toEqual([true, true, true, true, true, false]);
    const onlyBad = holm([flat, neg, zero, flat, neg, zero, flat, neg], W, HOLM);
    expect(onlyBad).toEqual([{ step: 1, rule: 0, threshold: '3.109', passed: false }]);
  });

  it('runs only after a group pass', () => {
    const p = thresholdP('2.313');
    const trades = (x: bigint[]): TradeU[] => x.flatMap((s, week) => Array.from({ length: 10 }, (_, k): TradeU => ({ rule: k % 8, pair: 'P' + (k % 4), week, u: k === 0 ? s - (s / 10n) * 9n : s / 10n })));
    const v = (x: bigint[]) => ({ eight: trades(x), eightDouble: trades(x), controls: { n: 500, sum: 0n }, complete: true });
    const ok = decide({ W, groupT: '2.313', holmT: HOLM, rules: 8, variants: { vast: v(exact(p)), variabel: v(exact(p)) } });
    expect(ok.outcome).toBe('gehaald');
    expect(ok.holm.length).toBeGreaterThan(0);
    const fail = decide({ W, groupT: '2.313', holmT: HOLM, rules: 8, variants: { vast: v(minusOne(exact(p))), variabel: v(exact(p)) } });
    expect(fail.outcome).toBe('niet gehaald');
    expect(fail.holm).toEqual([]);
    expect(fail.holmPassed).toEqual([]);
  });

  it('ranks by the weaker of the ordinary and Newey-West test, not by the ordinary t alone', () => {
    // A: long blocks (strong positive autocorrelation): high ordinary t, low Newey-West t.
    const blocks = Array.from({ length: W }, (_, t) => 60_000n + 100_000n * (Math.floor(t / 10) % 2 === 0 ? 1n : -1n));
    // B: alternating weeks (negative autocorrelation): the ordinary test is its weaker one.
    const alternating = Array.from({ length: W }, (_, t) => 50_000n + (t % 2 === 0 ? 100_000n : -100_000n));
    const a = displayT(weeklyStats(blocks), W);
    const b = displayT(weeklyStats(alternating), W);
    expect(a.t).toBeGreaterThan(b.t);
    expect(a.tNW).toBeLessThan(Math.min(b.t, b.tNW));
    expect(b.t).toBeGreaterThan(3.109);
    expect(a.tNW).toBeLessThan(3.062);
    const flat = both(Array.from({ length: W }, () => 5n));
    const steps = holm([both(blocks), both(alternating), flat, flat, flat, flat, flat, flat], W, HOLM);
    expect(steps.map((s) => [s.rule, s.passed])).toEqual([
      [1, true],
      [0, false],
    ]);
  });

  it('orders by exact fractions where the displayed doubles are identical', () => {
    const S = 10n ** 15n;
    const D = (S * S * 50n * 49n * 1_000_000n) / (2313n * 2313n);
    const weaker: WeeklyStats = { S, D0: D + 1n, V: 5n * (D + 1n) };
    const stronger: WeeklyStats = { S, D0: D, V: 5n * D };
    expect(displayT(weaker, W)).toEqual(displayT(stronger, W));
    const flat = both(Array.from({ length: W }, () => 5n));
    const steps = holm([{ vast: weaker, variabel: weaker }, { vast: stronger, variabel: stronger }, flat, flat, flat, flat, flat, flat], W, HOLM);
    expect(steps[0].rule).toBe(1);
  });

  it('decides where the displayed double cannot', () => {
    // t² = S² W (W-1) / D0 a hair below 2.313²: the double shows 2.313, the integers say no.
    const p = 2313n;
    const S = 10n ** 15n;
    const D0 = (S * S * 50n * 49n * 1_000_000n) / (p * p) + 1n;
    const s: WeeklyStats = { S, D0, V: 5n * D0 };
    expect(ordinaryPasses(s, W, p)).toBe(false);
    expect(displayT(s, W).t).toBeCloseTo(2.313, 12);
    const s2: WeeklyStats = { S, D0: D0 - 1n, V: 5n * (D0 - 1n) };
    expect(ordinaryPasses(s2, W, p)).toBe(true);
    expect(displayT(s2, W).t).toBe(displayT(s, W).t);
  });
});

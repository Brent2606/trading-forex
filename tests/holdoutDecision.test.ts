import { describe, expect, it } from 'vitest';
import { decide, displayT, microR, neweyWestPasses, ordinaryPasses, weeklyStats, type TradeU, type VariantInput } from '../scripts/holdout/decision';
import { holmThresholds, pString, thresholdP } from '../scripts/holdout/protocol';

const W = 50;
const HOLM = holmThresholds();
const PAIRS = ['AAA', 'BBB', 'CCC', 'DDD'];

/** Weekly sums x as trades: 10 per week over 8 rules and 4 pairs, the remainder on the first. */
function tradesFor(x: readonly bigint[], per = 10): TradeU[] {
  const out: TradeU[] = [];
  x.forEach((sum, week) => {
    const share = sum / BigInt(per);
    for (let k = 0; k < per; k++) out.push({ rule: (week + k) % 8, pair: PAIRS[(week + k) % 4], week, u: k === 0 ? sum - share * BigInt(per - 1) : share });
  });
  return out;
}

const variant = (x: readonly bigint[], over: Partial<VariantInput> = {}): VariantInput => {
  const eight = tradesFor(x);
  return { eight, eightDouble: eight, controls: { n: 500, sum: 0n }, complete: true, ...over };
};

/** x_t = b + delta * s_t, with s placed from week `at`. */
function series(b: bigint, delta: bigint, s: readonly number[], at: number): bigint[] {
  return Array.from({ length: W }, (_, t) => b + delta * BigInt(t >= at && t < at + s.length ? s[t - at] : 0));
}
const spaced = (gap: number) => {
  const s = Array.from({ length: gap + 1 }, () => 0);
  s[0] = 1;
  s[gap] = -1;
  return s;
};

const run = (x: readonly bigint[], p: bigint, vast?: Partial<VariantInput>, variabel?: Partial<VariantInput>) =>
  decide({ W, groupT: pString(p), holmT: HOLM, rules: 8, variants: { vast: variant(x, vast), variabel: variant(x, variabel) } });

describe('micro-R', () => {
  it('converts once and recovers whole units', () => {
    for (const u of [0, 1, -1, 999_999, 1_000_001, -2_345_678, 123_456_789]) expect(Math.round((u / 1e6) * 1e6)).toBe(u);
    expect(microR(0.0000005)).toBe(1n);
    expect(microR(-1.2345674)).toBe(-1234567n);
    expect(() => microR(NaN)).toThrow();
  });
});

describe('displayed t (doubles, display only)', () => {
  it('matches the hand-worked example', () => {
    const x = Array.from({ length: W }, (_, t) => (t === 0 ? 1_000_000n : t === 1 ? 2_000_000n : 0n));
    const d = displayT(weeklyStats(x), W);
    expect(Math.abs(d.t / 1.3527289154417448 - 1)).toBeLessThan(1e-9);
    expect(Math.abs(d.tNW / 1.063430871752753 - 1)).toBeLessThan(1e-9);
  });
  it('is zero for constant weeks', () => {
    expect(displayT(weeklyStats(Array.from({ length: W }, () => 7n)), W)).toEqual({ t: 0, tNW: 0 });
  });
});

describe('exact t tests at their boundary', () => {
  for (const ps of ['2.313', '2.750', '3.109']) {
    const p = thresholdP(ps);
    it(`both tests exactly at ${ps} when the shocks are 5+ weeks apart`, () => {
      const x = series(p, 35_000n, spaced(5), 3);
      const s = weeklyStats(x);
      expect(s.V).toBe(5n * s.D0);
      expect(ordinaryPasses(s, W, p) && neweyWestPasses(s, W, p)).toBe(true);
      const less = [...x];
      less[40] -= 1n;
      const s2 = weeklyStats(less);
      expect(ordinaryPasses(s2, W, p)).toBe(false);
      expect(neweyWestPasses(s2, W, p)).toBe(false);
    });
    for (const gap of [1, 2, 3, 4]) {
      it(`only the ordinary test binds at ${ps} when the shocks are ${gap} apart`, () => {
        const x = series(p, 35_000n, spaced(gap), 3);
        const s = weeklyStats(x);
        expect(ordinaryPasses(s, W, p)).toBe(true);
        expect(5n * s.S * s.S * 50n * 49n * 1_000_000n > p * p * s.V).toBe(true);
        const less = [...x];
        less[40] -= 1n;
        expect(ordinaryPasses(weeklyStats(less), W, p)).toBe(false);
        expect(neweyWestPasses(weeklyStats(less), W, p)).toBe(true);
      });
    }
    it(`only Newey-West binds at ${ps} with s = (-2,-2,0,1,2,0,1)`, () => {
      const x = series(3n * p, 35_000n, [-2, -2, 0, 1, 2, 0, 1], 10);
      const s = weeklyStats(x);
      expect(neweyWestPasses(s, W, p)).toBe(true);
      expect(5n * s.S * s.S * 50n * 49n * 1_000_000n).toBe(p * p * s.V);
      expect(ordinaryPasses(s, W, p)).toBe(true);
      const less = [...x];
      less[40] -= 1n;
      expect(neweyWestPasses(weeklyStats(less), W, p)).toBe(false);
      expect(ordinaryPasses(weeklyStats(less), W, p)).toBe(true);
    });
  }
});

describe('the group decision', () => {
  const p = thresholdP('2.313');
  const pass = series(p, 35_000n, spaced(5), 3);
  const less = [...pass];
  less[40] -= 1n;

  it('passes at equality and fails one micro-R below, in each variant separately', () => {
    expect(run(pass, p).outcome).toBe('gehaald');
    expect(run(pass, p, { eight: tradesFor(less) }).outcome).toBe('niet gehaald');
    expect(run(pass, p, {}, { eight: tradesFor(less) }).outcome).toBe('niet gehaald');
  });

  it('needs 500 counted trades of both populations in both variants; that takes precedence', () => {
    const few = tradesFor(pass).slice(0, 499);
    expect(run(pass, p, { eight: few }).outcome).toBe('niet te beoordelen');
    expect(run(pass, p, {}, { eight: few }).outcome).toBe('niet te beoordelen');
    expect(run(pass, p, { controls: { n: 499, sum: 0n } }).outcome).toBe('niet te beoordelen');
    expect(run(pass, p, {}, { controls: { n: 499, sum: 0n } }).outcome).toBe('niet te beoordelen');
    expect(run(pass, p, { controls: { n: 500, sum: 0n } }).outcome).toBe('gehaald');
    expect(tradesFor(pass).length).toBe(500);
    // A clear failure is still unassessable with too few trades or missing prices.
    expect(run(less, p, { controls: { n: 499, sum: 0n } }).outcome).toBe('niet te beoordelen');
    expect(run(less, p, { complete: false }).outcome).toBe('niet te beoordelen');
    expect(run(pass, p, {}, { complete: false }).outcome).toBe('niet te beoordelen');
  });

  it('fails constant weeks and a period without trades', () => {
    const flat = Array.from({ length: W }, () => 50_000n);
    const d = run(flat, p);
    expect(d.outcome).toBe('niet gehaald');
    expect(d.variants.vast.checks.ordinary || d.variants.vast.checks.neweyWest).toBe(false);
    const none = decide({ W, groupT: '2.313', holmT: HOLM, rules: 8, variants: { vast: { eight: [], eightDouble: [], controls: { n: 0, sum: 0n }, complete: true }, variabel: { eight: [], eightDouble: [], controls: { n: 0, sum: 0n }, complete: true } } });
    expect(none.outcome).toBe('niet te beoordelen');
    expect(none.variants.vast.checks.positive).toBe(false);
  });

  /** Each condition at its boundary (a sum of zero fails, one micro-R passes), in each variant. */
  for (const v of ['vast', 'variabel'] as const) {
    const at = (over: Partial<VariantInput>) => {
      const d = run(pass, p, v === 'vast' ? over : {}, v === 'variabel' ? over : {});
      return { d, c: d.variants[v].checks };
    };
    it(`${v}: doubled spread sum must be above zero`, () => {
      const zero = at({ eightDouble: [{ rule: 0, pair: 'AAA', week: 0, u: 0n }] });
      expect(zero.c.doubleSpread).toBe(false);
      expect(zero.d.outcome).toBe('niet gehaald');
      const one = at({ eightDouble: [{ rule: 0, pair: 'AAA', week: 0, u: 1n }] });
      expect(one.c.doubleSpread).toBe(true);
      expect(one.d.outcome).toBe('gehaald');
    });
    it(`${v}: the pooled mean must be strictly above the controls'`, () => {
      const S = pass.reduce((a, b) => a + b, 0n);
      // S8 * nC > SC * n8 with n8 = 500, nC = 500: SC = S8 ties and fails, SC = S8 - 1 passes.
      expect(at({ controls: { n: 500, sum: S } }).c.beatsControls).toBe(false);
      expect(at({ controls: { n: 500, sum: S } }).d.outcome).toBe('niet gehaald');
      expect(at({ controls: { n: 500, sum: S - 1n } }).c.beatsControls).toBe(true);
      expect(at({ controls: { n: 500, sum: S - 1n } }).d.outcome).toBe('gehaald');
    });
    it(`${v}: the total must be above zero (zero fails, one micro-R passes the check)`, () => {
      // With S = 0 or 1 the t tests fail as well, so the check itself is what is compared here.
      const tot = (S: bigint) => {
        const x = Array.from({ length: W }, (_, t) => (t === 0 ? S + 10_000n : t === 1 ? -10_000n : 0n));
        return at({ eight: tradesFor(x) });
      };
      expect(tot(0n).c.positive).toBe(false);
      expect(tot(1n).c.positive).toBe(true);
      expect(tot(-1n).c.positive).toBe(false);
      expect(tot(0n).d.outcome).toBe('niet gehaald');
    });
    it(`${v}: the pooled mean compares by cross products with unequal counts`, () => {
      const S = pass.reduce((a, b) => a + b, 0n);
      // n8 = 500, nC = 1000: SC = 2 * S8 ties and fails, one micro-R less passes.
      expect(at({ controls: { n: 1000, sum: 2n * S } }).c.beatsControls).toBe(false);
      expect(at({ controls: { n: 1000, sum: 2n * S } }).d.outcome).toBe('niet gehaald');
      expect(at({ controls: { n: 1000, sum: 2n * S - 1n } }).c.beatsControls).toBe(true);
      expect(at({ controls: { n: 1000, sum: 2n * S - 1n } }).d.outcome).toBe('gehaald');
      // A plain comparison of sums would pass this; the means are equal (S8/500 = SC/1000 with SC = 2 S8).
      expect(2n * S > S).toBe(true);
    });
    it(`${v}: the ordinary and the Newey-West test each bind on their own through decide`, () => {
      const ord = series(p, 35_000n, spaced(2), 3);
      const ordLess = [...ord];
      ordLess[40] -= 1n;
      expect(at({ eight: tradesFor(ord) }).d.outcome).toBe('gehaald');
      const o = at({ eight: tradesFor(ordLess) });
      expect([o.c.ordinary, o.c.neweyWest, o.d.outcome]).toEqual([false, true, 'niet gehaald']);
      const nw = series(3n * p, 35_000n, [-2, -2, 0, 1, 2, 0, 1], 10);
      const nwLess = [...nw];
      nwLess[40] -= 1n;
      // The other variant keeps the plain passing series; this one carries the binding case.
      expect(at({ eight: tradesFor(nw) }).d.outcome).toBe('gehaald');
      const n = at({ eight: tradesFor(nwLess) });
      expect([n.c.ordinary, n.c.neweyWest, n.d.outcome]).toEqual([true, false, 'niet gehaald']);
      expect(Object.entries(n.c).filter(([, ok]) => !ok).map(([k]) => k)).toEqual(['neweyWest']);
      expect(Object.entries(o.c).filter(([, ok]) => !ok).map(([k]) => k)).toEqual(['ordinary']);
    });
    it(`${v}: halves, largest trade, pair and rule each decide alone through decide()`, () => {
      // BASE: weekly sums 90 000 (even weeks) and 110 000 (odd weeks), 500 trades, S = 5 000 000.
      const BASE = Array.from({ length: W }, (_, t) => (t % 2 === 0 ? 90_000n : 110_000n));
      const S = BASE.reduce((a, b) => a + b, 0n);
      expect([tradesFor(BASE).length, S]).toEqual([500, 5_000_000n]);
      // Only this variant gets the fixture; the other keeps plain BASE, and eightDouble stays BASE.
      const decideWith = (fixture: TradeU[]) => run(BASE, p, v === 'vast' ? { eight: fixture } : {}, v === 'variabel' ? { eight: fixture } : {});
      const failing = (d: ReturnType<typeof run>) =>
        [...Object.entries(d.variants.vast.checks), ...Object.entries(d.variants.variabel.checks)].filter(([, ok]) => !ok).map(([k]) => k);
      const base = run(BASE, p);
      expect([base.outcome, failing(base)]).toEqual(['gehaald', []]);
      // Weeks from..to (inclusive) zeroed except +100 000 + delta in week `plus` and -100 000 in week `minus`.
      const zeroed = (from: number, to: number, plus: number, minus: number, delta: bigint) =>
        BASE.map((x, t) => (t < from || t > to ? x : t === plus ? 100_000n + delta : t === minus ? -100_000n : 0n));
      const fixtures: readonly (readonly [string, (delta: bigint) => TradeU[]])[] = [
        ['firstHalf', (delta) => tradesFor(zeroed(0, 24, 3, 8, delta))],
        ['secondHalf', (delta) => tradesFor(zeroed(25, 49, 30, 35, delta))],
        ['withoutLargestTrade', (delta) => [...tradesFor(BASE), { rule: 0, pair: 'AAA', week: 0, u: S - delta }, { rule: 0, pair: 'AAA', week: 0, u: -(S - delta) }]],
        ['withoutLargestPair', (delta) => [...tradesFor(BASE).map((t) => ({ ...t, pair: 'AAA' })), { rule: 0, pair: 'BBB', week: 0, u: delta }, { rule: 0, pair: 'AAA', week: 0, u: -delta }]],
        ['withoutLargestRule', (delta) => [...tradesFor(BASE).map((t) => ({ ...t, rule: 0 })), { rule: 1, pair: 'AAA', week: 0, u: delta }, { rule: 0, pair: 'AAA', week: 0, u: -delta }]],
      ];
      for (const [target, make] of fixtures) {
        const zero = decideWith(make(0n));
        expect([target, zero.outcome, failing(zero)]).toEqual([target, 'niet gehaald', [target]]);
        const one = decideWith(make(1n));
        expect([target, one.outcome, failing(one)]).toEqual([target, 'gehaald', []]);
      }
    });
  }
});

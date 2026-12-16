import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTOPILOT } from '../src/core/autopilot';
import { DEFAULT_LAB } from '../src/core/lab';
import { Rng } from '../src/core/rng';
import { decide, groupPassesAt, weeklyStats, type Decision, type TradeU, type VariantChecks, type VariantInput } from '../scripts/holdout/decision';
import { calibrate, measure, MODEL, syntheticPeriod } from '../scripts/holdout/power';
import { BASE_GROUP_T, GROUP_T, holmThresholds, thresholdP } from '../scripts/holdout/protocol';
import { rehearse } from '../scripts/holdout/rehearsal';

describe('dress rehearsal (repetitie)', () => {
  it('runs recording to report on invented prices, marked and isolated, with every refusal', () => {
    // The default seed 20270115: exactly the rehearsal `run.mjs rehearsal` runs and the report quotes.
    const r = rehearse();
    expect(r.dir.startsWith(tmpdir())).toBe(true);
    expect(existsSync(r.dir)).toBe(false); // fresh temporary folder, removed afterwards
    expect(r.record.mode).toBe('repetitie');
    // The board the invented bot saved: its own default number of places, and no more rules than it keeps.
    expect(Number.isInteger(r.board.maxDeployments)).toBe(true);
    expect(r.board.maxDeployments).toBeGreaterThanOrEqual(1);
    expect(r.board.maxDeployments).toBeLessThanOrEqual(12);
    expect(r.board.maxDeployments).toBe(DEFAULT_AUTOPILOT.maxDeployments);
    expect(r.board.entries).toBeLessThanOrEqual(Math.max(DEFAULT_LAB.hofSize, 3 * r.board.maxDeployments));
    expect(r.record.budget).toEqual({ roundBp: 0, totalBp: 500, usedBeforeBp: 0 });
    expect(r.record.pairs).toHaveLength(4);
    expect(r.record.eight).toHaveLength(8);
    expect(r.record.controls.rules).toHaveLength(200);
    expect(r.record.financing.pairs.USDZED.shortPipsPerNight).toBeLessThan(0); // credits as well as costs
    // Costs, credits and Wednesday rollovers actually happened in every run of both populations.
    for (const run of ['vast', 'variabel', 'vast-dubbel', 'variabel-dubbel'] as const) {
      for (const pop of ['eight', 'controls'] as const) {
        const f = r.result.tables!.financing[run][pop];
        expect(f.costUsd, `${run} ${pop}`).toBeGreaterThan(0);
        expect(f.creditUsd, `${run} ${pop}`).toBeLessThan(0);
        expect(f.wednesdayTrades, `${run} ${pop}`).toBeGreaterThan(0);
      }
    }
    expect(r.record.sourceKind).toBe('history H1');
    expect(r.result.mode).toBe('repetitie');
    expect(['gehaald', 'niet gehaald', 'niet te beoordelen']).toContain(r.result.outcome);
    expect(r.result.problems).toEqual([]);
    const t = r.result.tables!;
    expect(t.rules).toHaveLength(208);
    expect(t.rules.filter((x) => x.group === 'acht')).toHaveLength(8);
    expect(t.eight.vast.trades).toBeGreaterThan(0);
    expect(t.eight.variabel.trades).toBeGreaterThan(0);
    expect(t.weekly.vast).toHaveLength(50);
    expect(t.controls.vast.meanR.median).toEqual(expect.any(Number));
    expect(t.decision!.variants.vast.n8).toBe(t.eight.vast.trades);
    expect(r.refusals).toEqual({
      lateRecord: 'too late: the window has started',
      overwrite: 'round 1 is still going on',
      early: 'too early: the window has not ended',
      realRegister: 'register: round 1 is a rehearsal (repetitie) record',
      realTest: 'register: round 1 is a rehearsal (repetitie) record',
      invalidPrices: 'test prices: a pair that is not in the record',
      incompletePrices: 'test prices: NEOUSD: no bar at 2027-01-31T22:00:00.000Z',
      second: 'this round was tested already',
    });
    // The figures docs/holdout-fase1.md §7 reports for this rehearsal.
    const f = t.financing;
    const usd = (x: number) => Math.round(x * 100) / 100;
    expect({
      outcome: r.result.outcome,
      draws: r.record.controls.draws,
      excluded: r.record.excluded,
      n8: [t.decision!.variants.vast.n8, t.decision!.variants.variabel.n8],
      nC: [t.decision!.variants.vast.nC, t.decision!.variants.variabel.nC],
      cost: [usd(f.vast.eight.costUsd), usd(f.variabel.eight.costUsd)],
      credit: [usd(f.vast.eight.creditUsd), usd(f.variabel.eight.creditUsd)],
      wednesday: [f.vast.eight.wednesdayTrades, f.variabel.eight.wednesdayTrades],
    }).toEqual({
      outcome: 'niet gehaald',
      draws: 875,
      excluded: 0,
      n8: [6513, 6504],
      nC: [196846, 196711],
      cost: [36590.9, 36001.57],
      credit: [-94867.03, -94568.27],
      wednesday: [659, 661],
    });
  }, 45_000);
});

describe('measurement and calibration', () => {
  it('runs a small seeded sample through the complete decision, reproducibly', () => {
    const a = measure(7, 120, 40);
    expect(measure(7, 120, 40)).toEqual(a);
    expect(a.calibration.periods).toBe(120);
    expect(Object.values(a.nullOutcomes).reduce((x, y) => x + y, 0)).toBe(120);
    expect(a.nullOutcomes['niet te beoordelen'] ?? 0).toBe(0);
    expect(a.edges.map((e) => e.edge)).toEqual([0.1, 0.15, 0.2]);
    // The same periods, decided again in full, agree with the sufficient statistics used for calibration.
    const rng = new Rng(99);
    for (let k = 0; k < 20; k++) {
      const v = syntheticPeriod(rng, 0.15);
      const d = decide({ W: 50, groupT: BASE_GROUP_T, holmT: holmThresholds(), rules: 8, variants: v });
      expect(groupPassesAt(d, 50, thresholdP(BASE_GROUP_T))).toBe(d.outcome === 'gehaald');
      expect(d.variants.vast.n8).toBe(v.vast.eight.length);
    }
    expect(MODEL.tradesPerMonth).toBe(83);
    expect(GROUP_T).toMatch(/^\d\.\d{3}$/);
    expect(thresholdP(GROUP_T) - thresholdP(BASE_GROUP_T)).toBe(((thresholdP(GROUP_T) - thresholdP(BASE_GROUP_T)) / 10n) * 10n);
  });

  /** A period that passes every condition up to threshold p exactly, or never. */
  const period = (p: string | null): Pick<Decision, 'variants'> => {
    const x = p === null ? Array.from({ length: 50 }, () => 1n) : Array.from({ length: 50 }, (_, t) => thresholdP(p) + (t === 3 ? 35_000n : t === 8 ? -35_000n : 0n));
    const checks = { ordinary: true, neweyWest: true, positive: true, doubleSpread: true, firstHalf: true, secondHalf: true, withoutLargestTrade: true, withoutLargestPair: true, withoutLargestRule: true, beatsControls: true };
    const v = { stats: weeklyStats(x), checks, assess: { eightFloor: true, controlsFloor: true, complete: true } } as unknown as VariantChecks;
    return { variants: { vast: v, variabel: v } };
  };
  const set = (n: number, passing: (string | null)[]) => [...passing.map(period), ...Array.from({ length: n - passing.length }, () => period(null))];

  it('accepts iff 80 * passes <= periods and raises only in 0.010 steps', () => {
    expect(calibrate(set(160, ['2.313', '2.313']))).toMatchObject({ initialPasses: 2, finalT: '2.313', steps: 0 });
    expect(calibrate(set(80, ['2.313']))).toMatchObject({ initialPasses: 1, finalT: '2.313', steps: 0 });
    expect(calibrate(set(159, ['2.313', '2.313']))).toMatchObject({ initialPasses: 2, finalT: '2.323', finalPasses: 0, steps: 1 });
    expect(calibrate(set(160, ['2.323', '2.323', '2.313']))).toMatchObject({ initialPasses: 3, finalT: '2.323', finalPasses: 2, steps: 1 });
    expect(calibrate(set(160, ['2.333', '2.333', '2.333']))).toMatchObject({ initialPasses: 3, finalT: '2.343', finalPasses: 0, steps: 3 });
    // A failing non-t condition is never rescued.
    const bad = period('9.000');
    (bad.variants.vast.checks as Record<string, boolean>).secondHalf = false;
    expect(calibrate([bad, ...set(10, [])]).initialPasses).toBe(0);
  });

  it('calibrates with the same group predicate as the decision: floors and complete prices in each variant', () => {
    const p = thresholdP('2.313');
    const x = Array.from({ length: 50 }, (_, t) => p + (t === 3 ? 35_000n : t === 8 ? -35_000n : 0n));
    const trades = (n: number): TradeU[] => {
      const out: TradeU[] = [];
      x.forEach((s, week) => {
        for (let k = 0; k < 10; k++) out.push({ rule: k % 8, pair: 'P' + (k % 4), week, u: k === 0 ? s - (s / 10n) * 9n : s / 10n });
      });
      // n - 500 extra trades of zero (or one fewer than 500 by merging two of week 49).
      if (n < 500) out.splice(out.length - 2, 2, { ...out[out.length - 2], u: out[out.length - 2].u + out[out.length - 1].u });
      for (let k = 500; k < n; k++) out.push({ rule: 1, pair: 'P1', week: 20, u: 0n });
      return out;
    };
    const input = (over: Partial<Record<'vast' | 'variabel', Partial<VariantInput>>>) => {
      const v = (o: Partial<VariantInput> = {}): VariantInput => ({ eight: trades(500), eightDouble: trades(500), controls: { n: 500, sum: 0n }, complete: true, ...o });
      return { vast: v(over.vast), variabel: v(over.variabel) };
    };
    const cases: [Partial<Record<'vast' | 'variabel', Partial<VariantInput>>>, string][] = [[{}, 'gehaald']];
    for (const v of ['vast', 'variabel'] as const) {
      cases.push([{ [v]: { eight: trades(499) } }, 'niet te beoordelen']);
      cases.push([{ [v]: { controls: { n: 499, sum: 0n } } }, 'niet te beoordelen']);
      cases.push([{ [v]: { complete: false } }, 'niet te beoordelen']);
      cases.push([{ [v]: { eight: trades(501) } }, 'gehaald']);
    }
    for (const [over, outcome] of cases) {
      const d = decide({ W: 50, groupT: '2.313', holmT: holmThresholds(), rules: 8, variants: input(over) });
      expect(d.outcome, JSON.stringify(over, (_k, y) => (typeof y === 'bigint' ? String(y) : y)).slice(0, 80)).toBe(outcome);
      expect(groupPassesAt(d, 50, p)).toBe(outcome === 'gehaald');
      expect(calibrate([d]).initialPasses).toBe(outcome === 'gehaald' ? 1 : 0);
    }
  });

  it('generates every control trade on its own (rule, pair, week), all four runs, summed exactly from whole micro-R', () => {
    const seen: { rule: number; pair: string; week: number; us: bigint[] }[] = [];
    const v = syntheticPeriod(new Rng(3), 0, 4, (id, us) => seen.push({ ...id, us: [...us] }));
    expect(seen.length).toBe(v.vast.controls.n);
    expect(seen.length).toBeGreaterThan(1000);
    const sum = (j: number) => seen.reduce((a, s) => a + s.us[j], 0n);
    expect([v.vast.controls.sum, v.vast.controlsDouble!.sum, v.variabel.controls.sum, v.variabel.controlsDouble!.sum]).toEqual([0, 1, 2, 3].map(sum));
    // Every outcome is already a BigInt of whole micro-R when it is summed: no Number accumulation.
    expect(seen.every((s) => s.us.length === 4 && s.us.every((x) => typeof x === 'bigint'))).toBe(true);
    expect(seen.every((s) => s.rule >= 8 && s.rule < 208 && s.week >= 0 && s.week < 4 && MODEL.pairs.includes(s.pair))).toBe(true);
    expect(new Set(seen.map((s) => s.rule)).size).toBeGreaterThan(150);
    expect(new Set(seen.map((s) => s.week)).size).toBe(4);
    // A doubled spread always costs: never better than the same trade at the normal spread.
    expect(seen.every((s) => s.us[1] <= s.us[0] && s.us[3] <= s.us[2])).toBe(true);
    expect(v.variabel.controls.n).toBe(v.vast.controls.n);
  });
});

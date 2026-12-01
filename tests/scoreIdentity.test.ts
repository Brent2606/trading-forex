import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, TradingEngine } from '../src/core/account';
import { Autopilot, freshAutopilotState, type AutopilotConfig, type Lesson } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { DATA_LAYOUT, dataIdentity, SCORE_LAYOUT, scoreIdentity } from '../src/core/dataId';
import { ALL_SESSIONS, genomeId, normalize, randomGenome, type Genome } from '../src/core/genome';
import {
  dataOf,
  DEFAULT_LAB,
  evaluateGenome,
  gates,
  genomeR,
  Lab,
  LAB_STOP_SLIP_ATR,
  scoreGenome,
  scoreSettings,
  setLabStopSlip,
  usableBoard,
  validateLessonOnHistory,
  type Dataset,
  type Evaluation,
  type LabConfig,
  type SegmentStats,
} from '../src/core/lab';
import { createLabHost, type LabIn, type LabOut } from '../src/core/labHost';
import { Rng } from '../src/core/rng';
import { SCORE_RULES, sameSettings, settingNames, STANDARD_SCORE, type ScoreSettings } from '../src/core/scoreSettings';
import { LabClient } from '../src/ui/labClient';
import { FakeMarket } from './helpers';

/**
 * A score counts only for the prices and the settings it was made with. Every setting that can
 * change a score is part of the identity of a score, and a change of any of them, whichever way
 * it comes, makes all scores void: they rank, pick and replace nothing until they are made again.
 */

const H = 3_600_000;
const PAIRS = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD'];
const CFG: LabConfig = { ...DEFAULT_LAB, popSize: 12, hofSize: 8 };

/** Made-up hourly prices that move in long runs, so the lab finds rules; the last pair has few bars. */
function prices(seed: number, bars = 2400): Dataset[] {
  return [...PAIRS, 'NZDUSD'].map((symbol, k) => {
    const rng = new Rng(seed * 100 + k);
    const candles: Candle[] = [];
    let p = symbol.endsWith('JPY') ? 150 : 1.1;
    let drift = 0;
    for (let i = 0; i < (symbol === 'NZDUSD' ? 900 : bars); i++) {
      if (i % 160 === 0) drift = rng.next() < 0.5 ? -0.0005 : 0.0005;
      const o = p;
      p = o * Math.exp(drift + (rng.next() - 0.5) * 0.004);
      const wick = () => o * rng.next() * 0.0008;
      candles.push({ t: Date.UTC(2026, 0, 5) + i * H, o, h: Math.max(o, p) + wick(), l: Math.min(o, p) - wick(), c: p, v: 1 });
    }
    return { symbol, candles, pip: symbol.endsWith('JPY') ? 0.01 : 0.0001, spreadPips: 1, conv: symbol.startsWith('USD') ? { kind: 'inverse' } : { kind: 'one' } } as Dataset;
  });
}
const A = prices(77);
const B = prices(78);
const STAND_IN = prices(79);

/**
 * Another value for every setting. This type has no optional names: a new setting without a
 * value here, and so without the tests below, does not compile.
 */
const OTHER: { [K in keyof ScoreSettings]: ScoreSettings[K] } = {
  commissionPerLot: 7,
  stopSlipAtr: 0.4,
  startBalance: 300,
  riskPct: 0.001,
  fixedLots: 1,
  leverage: 0.001,
  allowLong: false,
  allowShort: false,
  minBars: 1000,
  trainEnd: 0.5,
  valEnd: 0.9,
  cautious: false,
  minTrades: 400,
  missingTradePenalty: 0.5,
  minTrainTrades: 100_000,
  minValTrades: 60,
  plainMinValTrades: 60,
  sqnTradesCap: 25,
  rankTradesCap: 50,
  assumedLossR: 3,
  minProfitFactor: 50,
  minHoldTrades: 100,
  minSqn: 8,
  minPairTrades: 40,
  minPairs: 10,
  minPairShare: 1.01,
};
const NAMES = Object.keys(OTHER) as (keyof ScoreSettings)[];
/** Settings that only count together with another one: its value in the comparison. */
const WITH: Partial<Record<keyof ScoreSettings, Partial<ScoreSettings>>> = {
  plainMinValTrades: { cautious: false },
  missingTradePenalty: { minTrades: 400 },
  minPairs: { minPairShare: 1.01 },
};
/** No rule of the lab trades without a stop, so the size for trades without one changes nothing today. */
const NO_EFFECT: (keyof ScoreSettings)[] = ['fixedLots'];

/** The change of a lab's configuration that gives a setting this value. */
function change(cfg: LabConfig, name: keyof ScoreSettings, value: number | boolean): Partial<LabConfig> {
  return name === 'commissionPerLot' || name === 'minTrades' || name === 'cautious'
    ? ({ [name]: value } as Partial<LabConfig>)
    : { score: { ...cfg.score, [name]: value } };
}

function searched(seed = 3, cfg: LabConfig = CFG, n = 110): Lab {
  const lab = new Lab(seed, cfg);
  lab.setData(A, 'real', 'A', 'A');
  for (let k = 0; k < n; k++) lab.step();
  return lab;
}

function autopilot(config: Partial<AutopilotConfig> = {}) {
  const m = new FakeMarket();
  const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD), m);
  engine.onTick();
  const logs: string[] = [];
  const ap = new Autopilot(freshAutopilotState({ enabled: true, universe: ['EURUSD'], tf: 'H1', maxDeployments: 1, ...config }), {
    engine,
    series: () => [],
    quote: m.quote,
    mid: m.mid,
    now: m.now,
    validate: async () => ({ ok: true, detail: 'ok' }),
    log: (x) => logs.push(x),
  });
  return { ap, m, engine, logs };
}
const trading = (ap: Autopilot) => ap.liveDeployments().map((d) => d.id);

/** One round of the bot loop (bot/main.ts). */
function round(lab: Lab, ap: Autopilot): void {
  lab.watch(ap.liveDeployments().map((d) => d.genome));
  ap.sync(usableBoard(lab.hof(), lab.stats), Infinity, usableBoard(lab.watched(), lab.stats));
}

/** All a score says, without the moment it was made and what it was made on. */
const said = ({ at: _at, dataVersion: _v, dataId: _id, ...e }: Evaluation) => e;
/** Every score the lab offers is exactly what its data and settings of now give, under their identity. */
function expectCurrent(lab: Lab, source: string): number {
  const id = scoreIdentity(dataIdentity(source, lab.data()), scoreSettings(lab.cfg)).id;
  const offered = [...usableBoard(lab.hof(), lab.stats), ...usableBoard(lab.watched(), lab.stats)];
  expect(lab.stats.dataId).toBe(id);
  for (const e of [...offered, ...lab.parents()]) {
    expect(e.dataId).toBe(id);
    expect(e.dataVersion).toBe(lab.stats.dataVersion);
  }
  for (const e of offered) expect(said(e)).toEqual(said(scoreGenome(e.genome, lab.data(), scoreSettings(lab.cfg))));
  return offered.length;
}

const standardSlip = LAB_STOP_SLIP_ATR;
afterEach(() => setLabStopSlip(standardSlip));

describe('the identity of a score', () => {
  const data = dataIdentity('A', A);
  const base = scoreSettings(DEFAULT_LAB);

  it('holds every setting the lab scores with', () => {
    expect(settingNames(base)).toEqual([...NAMES].sort());
    for (const name of NAMES) expect(OTHER[name], name).not.toBe(base[name]);
    expect(base).toEqual({ ...STANDARD_SCORE, commissionPerLot: 3.5, stopSlipAtr: 0.2, minTrades: 30, cautious: true });
  });

  it.each(NAMES)('changes with %s', (name) => {
    const other = scoreIdentity(data, { ...base, [name]: OTHER[name] });
    expect(other.hash).not.toBe(scoreIdentity(data, base).hash);
    expect(other.id).not.toBe(scoreIdentity(data, base).id);
    // The smallest possible change of a number is enough.
    const value = base[name];
    if (typeof value === 'number') {
      const bits = new Float64Array([value]);
      new Uint8Array(bits.buffer)[0] ^= 1;
      expect(scoreIdentity(data, { ...base, [name]: bits[0] }).hash).not.toBe(scoreIdentity(data, base).hash);
      expect(sameSettings({ ...base, [name]: bits[0] }, base)).toBe(false);
    }
  });

  it('is different for every one of these changes, and the same for the same values in any order', () => {
    const hashes = NAMES.map((name) => scoreIdentity(data, { ...base, [name]: OTHER[name] }).hash);
    expect(new Set([scoreIdentity(data, base).hash, ...hashes]).size).toBe(NAMES.length + 1);
    const turned = Object.fromEntries(Object.entries(base).reverse()) as unknown as ScoreSettings;
    expect(scoreIdentity(data, turned)).toEqual(scoreIdentity(data, base));
    // Two settings that trade values, a setting that is added and one that is gone: all another id.
    const { leverage: _gone, ...without } = base;
    const odd = [{ ...base, trainEnd: base.valEnd, valEnd: base.trainEnd }, { ...base, somethingNew: 1 }, without] as ScoreSettings[];
    expect(new Set([base, ...odd].map((s) => scoreIdentity(data, s).hash)).size).toBe(4);
  });

  it('changes with the prices, the costs per pair and the source, as before', () => {
    const wider = A.map((d, k) => (k ? d : { ...d, spreadPips: 1.1 }));
    const all = [data, dataIdentity('A', B), dataIdentity('A', wider), dataIdentity('B', A)].map((d) => scoreIdentity(d, base).id);
    expect(new Set(all).size).toBe(4);
    const id = scoreIdentity(data, base);
    expect(id).toMatchObject({ source: 'A', pairs: 5, bars: data.bars, lastBar: data.lastBar });
    expect(id.id).toBe(`A | 5 | ${data.bars} | ${new Date(data.lastBar).toISOString()} | ${id.hash}`);
    expect(id.hash).not.toBe(data.hash);
  });

  it('is SHA-256 over a fixed layout, so any other program can compute the same id', () => {
    const parts: Buffer[] = [];
    const number = (x: number) => {
      const b = Buffer.alloc(8);
      b.writeDoubleLE(x);
      parts.push(b);
    };
    const text = (s: string) => {
      number(Buffer.byteLength(s, 'utf8'));
      parts.push(Buffer.from(s, 'utf8'));
    };
    text('neonfx-score-1');
    text(SCORE_RULES);
    text(data.hash);
    const names = Object.keys(base).sort() as (keyof ScoreSettings)[];
    number(names.length);
    for (const name of names) {
      text(name);
      const v = base[name];
      number(typeof v === 'boolean' ? (v ? 1 : 0) : v);
    }
    expect(scoreIdentity(data, base).hash).toBe(createHash('sha256').update(Buffer.concat(parts)).digest('hex'));
    expect([SCORE_LAYOUT, DATA_LAYOUT]).toEqual(['neonfx-score-1', 'neonfx-data-1']);
  });

  it('names the calculation: this fails when the code gives other scores under the same name', () => {
    // Prices made with plain arithmetic, and rules of all families with every kind of filter.
    const series = (seed: number, start: number, step: number): Candle[] => {
      const rng = new Rng(seed);
      let p = start;
      return Array.from({ length: 1500 }, (_, i) => {
        const o = p;
        p = o + (rng.next() - 0.5) * step + (Math.floor(i / 120) % 2 ? step : -step) / 12;
        return { t: Date.UTC(2026, 0, 5) + i * H, o, h: Math.max(o, p) + rng.next() * step * 0.2, l: Math.min(o, p) - rng.next() * step * 0.2, c: p, v: 1 };
      });
    };
    const ds: Dataset[] = [
      { symbol: 'EURUSD', candles: series(1, 1.1, 0.004), pip: 0.0001, spreadPips: 0.6, conv: { kind: 'one' } },
      { symbol: 'USDJPY', candles: series(2, 150, 0.5), pip: 0.01, spreadPips: 0.8, conv: { kind: 'inverse' } },
      { symbol: 'EURGBP', candles: series(3, 0.86, 0.003), pip: 0.0001, spreadPips: 1, conv: { kind: 'const', k: 1.27 } },
    ];
    const rng = new Rng(2026);
    const rules = Array.from({ length: 60 }, () => randomGenome(rng));
    expect(new Set(rules.map((g) => g.strategy)).size).toBe(8);
    const out = rules.map((g) => {
      const e = scoreGenome(g, ds, scoreSettings(DEFAULT_LAB));
      const n = (x: number) => (Number.isFinite(x) ? x.toFixed(7) : String(x));
      return [e.id, e.train.n, e.val.n, e.hold.n, n(e.train.netR), n(e.val.netR), n(e.hold.netR), n(e.fitness), n(e.score), n(e.breadth), e.validated, e.robust].join(' ');
    });
    // Made with the code of before the settings were part of the identity (commit 45a983f).
    // If this is meant to change: give SCORE_RULES a new name, and put both new values here.
    expect([SCORE_RULES, createHash('sha256').update(out.join('\n')).digest('hex').slice(0, 16)]).toEqual(['neonfx-rules-1', 'ef8a6eddf1d9b849']);
  });
});

describe('every setting is really what the lab scores with', () => {
  const lab = searched(5);
  const rng = new Rng(8);
  const rules = [...lab.hof(), ...lab.parents()].map((e) => e.genome).concat(Array.from({ length: 25 }, () => randomGenome(rng)));

  it.each(NAMES)('%s', (name) => {
    const base: ScoreSettings = { ...scoreSettings(DEFAULT_LAB), ...WITH[name] };
    const results = (s: ScoreSettings) => rules.map((g) => said(scoreGenome(g, A, s)));
    const differs = JSON.stringify(results({ ...base, [name]: OTHER[name] })) !== JSON.stringify(results(base));
    expect(differs).toBe(!NO_EFFECT.includes(name));
  });

  // Some settings are used in more than one place. So everything that is worked out from the
  // results of the trades is worked out here a second time, and compared for every setting.
  it.each(['the standard settings', ...NAMES] as const)('in every place it is used: %s', (name) => {
    const s: ScoreSettings = { ...scoreSettings(DEFAULT_LAB), ...(name === 'the standard settings' ? {} : { ...WITH[name], [name]: OTHER[name] }) };
    const sum = (xs: readonly number[]) => xs.reduce((a, x) => a + x, 0);
    /** Mean over standard deviation, times the root of the number of trades up to `cap`. */
    const sqn = (rs: readonly number[], cap: number) => {
      if (rs.length < 2) return 0;
      const mean = sum(rs) / rs.length;
      const sd = Math.sqrt(sum(rs.map((r) => (r - mean) ** 2)) / (rs.length - 1));
      return sd > 0 ? (mean / sd) * Math.sqrt(Math.min(rs.length, cap)) : 0;
    };
    const rank = (rs: readonly number[]) => (!s.cautious ? sqn(rs, s.sqnTradesCap) : rs.length ? sqn([...rs, -s.assumedLossR], s.rankTradesCap) : 0);
    for (const g of rules) {
      const e = scoreGenome(g, A, s);
      const r = genomeR(g, A, s);
      for (const part of ['train', 'val', 'hold'] as const) {
        expect(e[part].n).toBe(r[part].length);
        expect(e[part].sqn).toBeCloseTo(sqn(r[part], s.sqnTradesCap), 8);
      }
      expect(e.fitness).toBeCloseTo(rank(r.train) - Math.max(0, s.minTrades - r.train.length) * s.missingTradePenalty, 8);
      const enough = r.train.length >= s.minTrainTrades && r.val.length >= (s.cautious ? s.minValTrades : s.plainMinValTrades);
      if (enough) expect(e.score).toBeCloseTo(Math.min(rank(r.train), rank(r.val)), 8);
      else expect(e.score).toBe(-Infinity);
      const pairs = r.perSet.filter((x) => x.oosN >= s.minPairTrades);
      expect(e.breadthN).toBe(pairs.length);
      if (pairs.length) expect(e.breadth).toBeCloseTo(pairs.filter((x) => x.oosSum > 0).length / pairs.length, 12);
      expect({ validated: e.validated, robust: e.robust }).toEqual(gates(e.train, e.val, e.hold, e.breadth, e.breadthN, s));
    }
  });

  it('at the exact bar of validated and robust, with other values than the standard ones', () => {
    const s = { ...STANDARD_SCORE, minValTrades: 60, minProfitFactor: 1.5, minHoldTrades: 35, minSqn: 3, minPairs: 5, minPairShare: 0.8 };
    const good: SegmentStats = { n: 200, meanR: 0.2, sdR: 1, sqn: 9, pf: 4, netR: 40, winRate: 0.5 };
    type Change = { train?: Partial<SegmentStats>; val?: Partial<SegmentStats>; hold?: Partial<SegmentStats>; breadth?: number; pairs?: number };
    const judge = (c: Change) => {
      const g = gates({ ...good, ...c.train }, { ...good, ...c.val }, { ...good, ...c.hold }, c.breadth ?? 1, c.pairs ?? 9, s);
      return g.robust ? 'robust' : g.validated ? 'validated' : 'neither';
    };
    const bars: [Change, Change, string][] = [
      [{ val: { n: 60 } }, { val: { n: 59 } }, 'neither'],
      [{ val: { pf: 1.5 } }, { val: { pf: 1.49 } }, 'neither'],
      [{ hold: { n: 35 } }, { hold: { n: 34 } }, 'validated'],
      [{ val: { sqn: 3 } }, { val: { sqn: 2.99 } }, 'validated'],
      [{ train: { sqn: 3 } }, { train: { sqn: 2.99 } }, 'validated'],
      [{ breadth: 0.8, pairs: 5 }, { breadth: 0.79, pairs: 5 }, 'validated'],
      [{ breadth: 0, pairs: 4 }, { breadth: 0, pairs: 5 }, 'validated'],
    ];
    for (const [at, below, what] of bars) expect([judge(at), judge(below)], JSON.stringify(below)).toEqual(['robust', what]);
  });

  it('at the exact number of trades that a score takes', () => {
    const base = scoreSettings(DEFAULT_LAB);
    const rule = rules.find((g) => Number.isFinite(scoreGenome(g, A, base).score))!;
    const { train, val } = scoreGenome(rule, A, base);
    const has = (over: Partial<ScoreSettings>) => Number.isFinite(scoreGenome(rule, A, { ...base, ...over }).score);
    expect([has({ minTrainTrades: train.n }), has({ minTrainTrades: train.n + 1 })]).toEqual([true, false]);
    expect([has({ minValTrades: val.n }), has({ minValTrades: val.n + 1 })]).toEqual([true, false]);
    expect([has({ cautious: false, plainMinValTrades: val.n }), has({ cautious: false, plainMinValTrades: val.n + 1 })]).toEqual([true, false]);
    // Each of the two counts only in its own mode.
    expect([has({ plainMinValTrades: val.n + 1 }), has({ cautious: false, minValTrades: val.n + 1 })]).toEqual([true, true]);
  });

  it('gives the same results as before through the functions that only take a configuration', () => {
    for (const g of rules.slice(0, 10)) expect(said(evaluateGenome(g, A, CFG))).toEqual(said(scoreGenome(g, A, scoreSettings(CFG))));
  });
});

describe('a change of one setting in a lab that is running', () => {
  it.each(NAMES)('%s: no old score ranks, picks, breeds or replaces anything', (name) => {
    const lab = searched();
    const { ap, m } = autopilot();
    round(lab, ap);
    const first = ap.state.deployments[0];
    round(lab, ap);
    expect(lab.watched().map((e) => e.id)).toEqual([first.id]);
    expect(expectCurrent(lab, 'A')).toBeGreaterThan(2);
    const before = { ...lab.stats };
    const oldBoard = lab.hof();
    const oldScored = lab.watched();

    expect(lab.configure(change(lab.cfg, name, OTHER[name]))).toBe(true);
    expect(lab.scoreSettings()[name]).toBe(OTHER[name]);
    expect(lab.stats.dataId).not.toBe(before.dataId);
    expect(lab.stats.dataVersion).toBe(before.dataVersion + 1);
    expect(lab.stats.bestScore).toBe(-Infinity);
    expect(lab.stats.retest).toBeGreaterThan(0);
    // Nothing of before is offered, not even from a list that was taken before the change.
    expect(lab.hof().length).toBe(oldBoard.length);
    expect(lab.hof().every((e) => e.dataVersion === -1)).toBe(true);
    expect(lab.parents()).toEqual([]);
    expect(lab.watched()).toEqual([]);
    expect(usableBoard(oldBoard, lab.stats)).toEqual([]);
    expect(usableBoard(oldScored, { ...lab.stats, retest: 0 })).toEqual([]);

    // While rules wait, a strategy is neither replaced nor added.
    const empty = autopilot({ maxDeployments: 3 });
    const tested = lab.stats.tested;
    while (lab.stats.retest > 0) {
      m.t += 11 * 60_000;
      round(lab, ap);
      empty.ap.sync(usableBoard(lab.hof(), lab.stats), Infinity, usableBoard(lab.watched(), lab.stats));
      expect(trading(ap)).toEqual([first.id]);
      expect(trading(empty.ap)).toEqual([]);
      lab.step();
    }
    expect(lab.stats.tested).toBe(tested); // a re-test is not a new attempt

    // From here on every score is one of the new settings, and so is what is deployed with it.
    expect(lab.watched().map((e) => e.id)).toEqual([first.id]);
    expectCurrent(lab, 'A');
    empty.ap.sync(usableBoard(lab.hof(), lab.stats), Infinity, []);
    for (const d of empty.ap.state.deployments) {
      expect(d.scoredOn).toBe(lab.stats.dataId);
      expect(d.expected.score).toBe(scoreGenome(d.genome, lab.data(), lab.scoreSettings()).score);
    }
    for (let k = 0; k < 15; k++) lab.step();
    expectCurrent(lab, 'A');

    // Back to the first value: the first identity again, but the scores are made again all the same.
    const value = scoreSettings(CFG)[name];
    expect(lab.configure(change(lab.cfg, name, value))).toBe(true);
    expect(lab.stats.dataId).toBe(before.dataId);
    expect(lab.stats.dataVersion).toBe(before.dataVersion + 2);
    expect(usableBoard(lab.hof(), lab.stats)).toEqual([]);
    expect(lab.configure(change(lab.cfg, name, value))).toBe(false);
    while (lab.stats.retest > 0) lab.step();
    expectCurrent(lab, 'A');
  }, 60_000);

  it('takes series in and leaves them out as the least number of bars says, in both directions', () => {
    const short = { ...prices(80)[0], symbol: 'USDCHF' };
    short.candles = short.candles.slice(0, 200);
    const lab = new Lab(2, CFG);
    const pairs = () => lab.data().map((d) => d.symbol);
    lab.setData([...A, short], 'real', 'A', 'A');
    expect(pairs()).toEqual([...PAIRS, 'NZDUSD']);
    for (const [minBars, expected] of [
      [1000, PAIRS],
      [150, [...PAIRS, 'NZDUSD', 'USDCHF']],
      [300, [...PAIRS, 'NZDUSD']],
    ] as const) {
      lab.configure({ score: { minBars } });
      expect(pairs()).toEqual(expected);
      expect(lab.stats.bars).toBe(lab.data().reduce((n, d) => n + d.candles.length, 0));
      expect(lab.stats.dataId).toContain(`A | ${expected.length} | ${lab.stats.bars} | `);
    }
  });

  it('leaves everything as it is when nothing that counts for a score changes', () => {
    const lab = searched();
    const before = { stats: { ...lab.stats }, hof: lab.hof(), parents: lab.parents() };
    expect(lab.configure({ commissionPerLot: CFG.commissionPerLot, cautious: undefined, score: {} })).toBe(false);
    setLabStopSlip(standardSlip);
    expect(lab.setData(A, 'real', 'A', 'A')).toBe(false);
    expect({ stats: lab.stats, hof: lab.hof(), parents: lab.parents() }).toEqual(before);
    // How many rules the search and the leaderboard hold is no part of a score.
    expect(lab.configure({ popSize: 10, hofSize: 6 })).toBe(false);
    expect({ stats: lab.stats, hof: lab.hof() }).toEqual({ stats: before.stats, hof: before.hof });
  });

  it('a value that is not a number voids the scores once, not on every look', () => {
    const lab = searched(4, CFG, 40);
    expect(lab.configure({ commissionPerLot: NaN })).toBe(true);
    // Seen as a change every time, it would have all prices hashed again on every step.
    expect(lab.checkSettings()).toBe(false);
    expect(sameSettings(lab.scoreSettings(), scoreSettings(lab.cfg))).toBe(true);
    const version = lab.stats.dataVersion;
    for (let k = 0; k < 5; k++) {
      lab.hof();
      lab.step();
    }
    expect(lab.stats.dataVersion).toBe(version);
    expect(usableBoard(lab.hof(), lab.stats)).toEqual([]);
  });

  it('does not touch another lab, or the standard configuration', () => {
    const [one, two] = [searched(1, DEFAULT_LAB, 10), searched(2, DEFAULT_LAB, 10)];
    one.configure({ commissionPerLot: 9 });
    expect(DEFAULT_LAB.commissionPerLot).toBe(3.5);
    expect(two.checkSettings()).toBe(false);
    expect(two.scoreSettings().commissionPerLot).toBe(3.5);
  });
});

describe('a setting that changes without the lab being told', () => {
  const ways: [string, (lab: Lab) => void][] = [
    ['setLabStopSlip', () => setLabStopSlip(0.5)],
    ['an edit of its configuration', (lab) => void (lab.cfg.commissionPerLot = 12)],
    ['an edit of a score setting', (lab) => void (lab.cfg.score = { riskPct: 0.25 })],
  ];
  const looks: [string, (lab: Lab) => unknown][] = [
    ['hof', (lab) => expect(usableBoard(lab.hof(), lab.stats)).toEqual([])],
    ['saved', (lab) => expect(lab.saved().every((e) => e.dataVersion === -1)).toBe(true)],
    ['watched', (lab) => expect(lab.watched()).toEqual([])],
    ['parents', (lab) => expect(lab.parents()).toEqual([])],
    ['step', (lab) => expect(lab.step()).toMatchObject({ dataVersion: lab.stats.dataVersion, dataId: lab.stats.dataId })],
    ['setData with the same prices', (lab) => expect(lab.setData(A, 'real', 'A', 'A')).toBe(true)],
    ['scoreSettings', (lab) => lab.scoreSettings()],
  ];
  for (const [way, edit] of ways)
    it.each(looks)(`is noticed after ${way} by %s`, (_name, look) => {
      const lab = searched(3, CFG, 60);
      lab.watch([lab.hof()[0].genome]);
      expect(lab.watched()).toHaveLength(1);
      const before = { ...lab.stats };
      edit(lab);
      look(lab);
      expect(lab.stats.dataVersion).toBe(before.dataVersion + 1);
      expect(lab.stats.dataId).not.toBe(before.dataId);
      while (lab.stats.retest > 0) lab.step();
      expectCurrent(lab, 'A');
    });
});

describe('usableBoard', () => {
  it('refuses a score with another identity, even under the same version number', () => {
    const lab = searched();
    const stats = { ...lab.stats };
    const [e] = usableBoard(lab.hof(), stats);
    expect(usableBoard([e], stats)).toEqual([e]);
    expect(usableBoard([{ ...e, dataId: 'A | 5 | another' }], stats)).toEqual([]);
    // Another lab, on the same prices with another commission, has the same version number.
    const other = searched(3, { ...CFG, commissionPerLot: 7 });
    expect(other.stats.dataVersion).toBe(stats.dataVersion);
    expect(usableBoard(other.hof(), other.stats).length).toBeGreaterThan(0);
    expect(usableBoard(other.hof(), stats)).toEqual([]);
  });
});

describe('the autopilot after a change of the commission, on the same prices', () => {
  it('never compares a candidate with the score of the deployment, which had another commission', () => {
    const lab = searched();
    const { ap, m, logs } = autopilot();
    round(lab, ap);
    const first = ap.state.deployments[0];
    const oldId = lab.stats.dataId;
    lab.configure({ commissionPerLot: 30 });
    while (lab.stats.retest > 0) lab.step();
    const best = usableBoard(lab.hof(), lab.stats).find((e) => e.id !== first.id)!;
    expect(dataIdentity('A', lab.data()).id).toBe(dataIdentity('A', A).id); // the prices are the same
    expect(first.scoredOn).toBe(oldId);
    expect(dataOf(best)).not.toBe(oldId);
    // A candidate that scores far higher, and no score of the strategy with the new commission.
    m.t += 11 * 60_000;
    ap.sync([{ ...best, score: first.expected.score * 10, validated: true, robust: true }], Infinity, []);
    expect(trading(ap)).toEqual([first.id]);
    expect(logs.filter((l) => l.includes('holds back a swap'))).toHaveLength(1);
    // Nor with a score the lab made for it before the change.
    ap.sync([{ ...best, score: first.expected.score * 10, validated: true, robust: true }], Infinity, [{ ...best, id: first.id, genome: first.genome, score: 0.01, dataId: oldId }]);
    expect(trading(ap)).toEqual([first.id]);
  });

  it('decides as a fresh comparison with the new commission says', () => {
    let swaps = 0;
    let kept = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const lab = searched(seed, { ...CFG, commissionPerLot: 0 });
      const { ap, m } = autopilot();
      round(lab, ap);
      const first = ap.state.deployments[0];
      if (!first) continue;
      const commissionPerLot = seed % 2 ? 40 : 120;
      lab.configure({ commissionPerLot });
      while (lab.stats.retest > 0) {
        m.t += 11 * 60_000;
        round(lab, ap);
        expect(trading(ap)).toEqual([first.id]);
        lab.step();
      }
      const set = scoreSettings(lab.cfg);
      expect(set.commissionPerLot).toBe(commissionPerLot);
      const own = scoreGenome(first.genome, A, set);
      const now = Number.isFinite(own.score) ? own.score : own.estimate!;
      const best = ap.eligible(usableBoard(lab.hof(), lab.stats))[0];
      const swap = !!best && Number.isFinite(now) && scoreGenome(best.genome, A, set).score >= now + 0.25 * Math.abs(now) + 0.1;
      round(lab, ap);
      expect(trading(ap)).toEqual([swap ? best.id : first.id]);
      if (swap) swaps++;
      else kept++;
    }
    expect(swaps).toBeGreaterThan(0);
    expect(kept).toBeGreaterThan(0);
  }, 60_000);

  it('keeps an open paper position and its strategy', () => {
    const lab = searched();
    const { ap, m, engine } = autopilot();
    round(lab, ap);
    const first = ap.state.deployments[0];
    expect(engine.submit({ symbol: 'EURUSD', side: 'buy', units: 1000, type: 'market', slPips: 30, tpPips: 60 }).ok).toBe(true);
    ap.state.owned[String(engine.state.positions[0].id)] = { dep: first.id, ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
    const before = JSON.stringify(engine.state.positions);
    for (const commissionPerLot of [40, 0, 7]) {
      lab.configure({ commissionPerLot });
      while (lab.stats.retest > 0) lab.step();
      m.t += 11 * 60_000;
      round(lab, ap);
      expect(trading(ap)).toEqual([first.id]);
    }
    expect(JSON.stringify(engine.state.positions)).toBe(before);
    expect(engine.state.history).toHaveLength(0);
  });
});

describe('restarts, stand-in prices and any order of changes', () => {
  it('a restart with another commission re-tests everything before anything counts', () => {
    const lab = searched();
    const again = new Lab(9, { ...CFG, commissionPerLot: 7 });
    again.restore(JSON.parse(JSON.stringify(lab.saved())), JSON.parse(JSON.stringify(lab.stats)));
    again.setData(A, 'real', 'A', 'A');
    expect(again.stats.dataId).not.toBe(lab.stats.dataId);
    expect(usableBoard(again.hof(), again.stats)).toEqual([]);
    while (again.stats.retest > 0) again.step();
    expect(expectCurrent(again, 'A')).toBeGreaterThan(0);
  });

  it('a change before there is any data needs no re-test of its own', () => {
    const lab = new Lab(1, CFG);
    expect(lab.configure({ commissionPerLot: 7 })).toBe(true);
    expect(lab.stats).toMatchObject({ dataVersion: 0, dataId: '', retest: 0 });
    lab.setData(A, 'real', 'A', 'A');
    expect(lab.stats.dataId).toBe(scoreIdentity(dataIdentity('A', A), scoreSettings({ ...CFG, commissionPerLot: 7 })).id);
  });

  it('a change on stand-in prices loses none of the saved rules and saves none that were found there', () => {
    const lab = searched();
    const own = lab.hof().map((e) => e.id);
    lab.setData(STAND_IN, 'real', 'files', 'files', true);
    for (let k = 0; k < 120; k++) lab.step();
    lab.configure({ commissionPerLot: 5 });
    expect(lab.saved().map((e) => e.id)).toEqual(own);
    for (let k = 0; k < 60; k++) lab.step();
    expect(lab.saved().map((e) => e.id)).toEqual(own);
    expect(usableBoard(lab.hof(), lab.stats)).toEqual([]);
    lab.setData(A, 'real', 'A', 'A');
    expect(lab.hof().map((e) => e.id).sort()).toEqual([...own].sort());
    while (lab.stats.retest > 0) lab.step();
    expect(expectCurrent(lab, 'A')).toBeGreaterThan(0);
  });

  it('holds through any order of prices, settings, stand-in prices, restarts and searching', () => {
    const sets: [Dataset[], string, boolean][] = [
      [A, 'A', false],
      [B, 'B', false],
      [STAND_IN, 'files', true],
    ];
    const rng = new Rng(11);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng.next() * xs.length)];
    let cfg: LabConfig = { ...CFG };
    let lab = searched(6, cfg);
    let source = 'A';
    const { ap, m } = autopilot({ maxDeployments: 2 });
    let offered = 0;
    let changes = 0;
    for (let op = 0; op < 90; op++) {
      const roll = rng.next();
      const version = lab.stats.dataVersion;
      if (roll < 0.15) {
        const [data, name, standIn] = pick(sets);
        source = name;
        lab.setData(data, 'real', name, name, standIn);
      } else if (roll < 0.4) {
        // Mild values, so the lab still finds rules with them.
        const name = pick(['commissionPerLot', 'stopSlipAtr', 'riskPct', 'minTrades', 'trainEnd', 'rankTradesCap', 'minProfitFactor', 'minBars'] as const);
        const value = scoreSettings(lab.cfg)[name] === OTHER[name] ? scoreSettings(CFG)[name] : name === 'riskPct' ? 0.3 : OTHER[name];
        if (rng.next() < 0.5) lab.configure(change(lab.cfg, name, value));
        else Object.assign(lab.cfg, change(lab.cfg, name, value));
        lab.hof();
        expect(lab.stats.dataVersion).toBe(version + 1);
        changes++;
      } else if (roll < 0.47) {
        cfg = { ...lab.cfg };
        const next = new Lab(op, cfg);
        next.restore(JSON.parse(JSON.stringify(lab.saved())), { ...lab.stats });
        const [data, name, standIn] = sets.find((s) => s[1] === source)!;
        next.setData(data, 'real', name, name, standIn);
        lab = next;
      }
      for (let k = Math.floor(rng.next() * 22); k > 0; k--) lab.step();
      m.t += 11 * 60_000;
      const before = trading(ap);
      const count = expectCurrent(lab, source);
      round(lab, ap);
      offered += count;
      if (!count) expect(trading(ap)).toEqual(before);
      for (const d of ap.liveDeployments()) if (!before.includes(d.id)) expect(d.scoredOn).toBe(lab.stats.dataId);
    }
    expect(changes).toBeGreaterThan(10);
    expect(offered).toBeGreaterThan(50);
  }, 120_000);
});

describe('the lab host', () => {
  type Progress = Extract<LabOut, { type: 'progress' }>;
  function host(commission = 3.5) {
    const out: LabOut[] = [];
    const send = createLabHost((m) => out.push(m), 20);
    const now = () => out.filter((m): m is Progress => m.type === 'progress').at(-1)!;
    const start = searched();
    send({ type: 'init', seed: 4, commission, hof: start.hof(), stats: {}, blacklist: [] });
    send({ type: 'data', datasets: A, kind: 'real', label: 'A', source: 'A', change: 1 });
    const ready = () => vi.waitFor(() => expect(usableBoard(now().hof, now().stats).length).toBeGreaterThan(0), { timeout: 20_000, interval: 20 });
    return { out, send, now, ready };
  }

  it('voids every score the moment the commission changes, and reports which change it has taken in', async () => {
    const { send, now, ready } = host();
    expect(now().change).toBe(1);
    send({ type: 'watch', genomes: [now().hof[0].genome] });
    send({ type: 'run', on: true, duty: 1 });
    await ready();
    expect(now().watched).toHaveLength(1);
    const before = now();
    send({ type: 'settings', commission: 7, change: 2 });
    expect(now()).not.toBe(before);
    expect(now().change).toBe(2);
    expect(now().stats.retest).toBeGreaterThan(0);
    expect(now().stats.dataId).not.toBe(before.stats.dataId);
    expect(now().watched).toEqual([]);
    expect(usableBoard(now().hof, now().stats)).toEqual([]);
    expect(usableBoard(before.hof, now().stats)).toEqual([]);
    await ready();
    send({ type: 'run', on: false });
    for (const e of usableBoard(now().hof, now().stats)) expect(e.score).toBe(evaluateGenome(e.genome, A, { ...DEFAULT_LAB, commissionPerLot: 7 }).score);
    // The same commission again, and messages without a number, change nothing.
    const { dataId, dataVersion } = now().stats;
    send({ type: 'settings', commission: 7 });
    expect(now().stats).toMatchObject({ dataId, dataVersion });
    expect(now().change).toBe(2);
  }, 60_000);

  it('gives stats and lists of one moment when a setting changed unseen', async () => {
    const { send, now, ready } = host();
    send({ type: 'run', on: true, duty: 1 });
    await ready();
    send({ type: 'run', on: false });
    const { dataVersion } = now().stats;
    setLabStopSlip(0.6);
    send({ type: 'ban', ids: [] }); // any message that is answered with a report
    expect(now().stats.dataVersion).toBe(dataVersion + 1);
    expect(now().stats.retest).toBeGreaterThan(0);
    expect(now().hof.every((e) => e.dataVersion === -1)).toBe(true);
  }, 60_000);

  it('checks a lesson with the commission of now', () => {
    const { out, send, now } = host(0);
    const rule = (strategy: string, params: Record<string, number>): Genome => normalize({ strategy, params, slAtr: 1.5, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });
    const genomes = [rule('ema-cross', { fast: 5, slow: 20 }), rule('donchian', { period: 10 }), rule('macd-cross', { fast: 8, slow: 30, signal: 9 }), rule('rsi-revert', { period: 5, lower: 30, upper: 70 })];
    const lesson: Lesson = { id: 'vol:1', key: { f: 'vol', v: 1 }, label: 'x', n: 10, meanR: -1, restMeanR: 0, t: -2, status: 'pending', createdAt: 0, detail: '' };
    const expected = (commissionPerLot: number) => validateLessonOnHistory(genomes, A, scoreSettings({ ...DEFAULT_LAB, commissionPerLot }), (ctx) => ctx.vol === 1);
    const check = (req: number) => {
      send({ type: 'validate', req, lesson, genomes });
      return out.find((m) => m.type === 'validated' && m.req === req);
    };
    expect([expected(0).ok, expected(60).ok]).toEqual([false, true]); // the commission turns the verdict around
    // Each answer says which prices and settings it is about.
    const before = now().stats.dataId;
    expect(check(1)).toEqual({ type: 'validated', req: 1, ...expected(0), on: before });
    send({ type: 'settings', commission: 60 });
    expect(now().stats.dataId).not.toBe(before);
    expect(check(2)).toEqual({ type: 'validated', req: 2, ...expected(60), on: now().stats.dataId });
  });
});

/** A worker that only works, and whose answers only arrive, when the test says so. */
class SlowWorker {
  static last: SlowWorker;
  onmessage: ((e: { data: LabOut }) => void) | null = null;
  readonly inbox: LabIn[] = [];
  readonly outbox: LabOut[] = [];
  private readonly host = createLabHost((m) => this.outbox.push(structuredClone(m)), 20);
  constructor() {
    SlowWorker.last = this;
  }
  postMessage(m: LabIn): void {
    this.inbox.push(structuredClone(m));
  }
  work(): void {
    for (const m of this.inbox.splice(0)) this.host(m);
  }
  deliver(count = Infinity): void {
    for (const m of this.outbox.splice(0, Math.min(count, this.outbox.length))) this.onmessage?.({ data: m });
  }
}
vi.mock('../src/ui/labWorker?worker&inline', () => ({
  default: function () {
    return new SlowWorker();
  },
}));

describe('the browser, where the lab runs in a worker that answers later', () => {
  async function started() {
    const client = new LabClient({ type: 'init', seed: 4, commission: 3.5, hof: searched().hof(), stats: {}, blacklist: [] });
    expect(client.inWorker).toBe(true);
    const worker = SlowWorker.last;
    const usable = () => usableBoard(client.hof, client.stats);
    const work = async () => {
      worker.work();
      client.run(true, 1);
      worker.work();
      await vi.waitFor(
        () => {
          const last = worker.outbox.filter((m) => m.type === 'progress').at(-1) as Extract<LabOut, { type: 'progress' }>;
          expect(usableBoard(last.hof, last.stats).length).toBeGreaterThan(0);
        },
        { timeout: 20_000, interval: 20 },
      );
      client.run(false, 1);
      worker.work();
    };
    client.setData(A, 'real', 'A');
    await work();
    worker.deliver();
    expect(usable().length).toBeGreaterThan(0);
    return { client, worker, usable, work };
  }

  it('uses no score from the moment the commission changes, whatever is still on its way', async () => {
    const { client, worker, usable, work } = await started();
    client.watch([client.hof[0].genome]);
    worker.work(); // this answer, with scores of the old commission, is still on its way
    const late = worker.outbox.length;
    expect(late).toBeGreaterThan(0);
    const oldId = client.stats!.dataId;

    client.setCommission(7);
    expect(usable()).toEqual([]);
    worker.deliver(late);
    expect(client.stats!.dataId).toBe(oldId); // it did arrive
    expect(usable()).toEqual([]);
    expect(usableBoard(client.watched, client.stats)).toEqual([]);
    const { ap } = autopilot({ maxDeployments: 3 });
    ap.sync(usable(), Infinity, usableBoard(client.watched, client.stats));
    expect(trading(ap)).toEqual([]);

    await work();
    worker.deliver();
    expect(client.stats!.dataId).not.toBe(oldId);
    expect(usable().length).toBeGreaterThan(0);
    for (const e of usable()) expect(e.score).toBe(evaluateGenome(e.genome, A, { ...DEFAULT_LAB, commissionPerLot: 7 }).score);
  }, 60_000);

  it('waits for the last of several changes, and the same holds for new prices', async () => {
    const { client, worker, usable, work } = await started();
    client.setCommission(7);
    worker.work();
    client.setCommission(3.5);
    client.setData(A, 'real', 'A');
    worker.deliver(); // the answer to the first change only
    expect(usable()).toEqual([]);
    await work();
    worker.deliver();
    expect(usable().length).toBeGreaterThan(0);
    client.setData(B, 'real', 'B');
    expect(usable()).toEqual([]);
    await work();
    worker.deliver();
    for (const e of usable()) expect(e.score).toBe(evaluateGenome(e.genome, B, DEFAULT_LAB).score);
  }, 60_000);

  it('sends nothing for the commission it already has', async () => {
    const { client, worker, usable } = await started();
    const before = usable().length;
    for (let k = 0; k < 3; k++) client.setCommission(3.5);
    expect(worker.inbox).toEqual([]);
    expect(usable()).toHaveLength(before);
    for (let k = 0; k < 3; k++) client.setCommission(9);
    expect(worker.inbox).toEqual([{ type: 'settings', commission: 9, change: 2 }]);
  }, 60_000);
});

describe('what this does not change', () => {
  it('the rule ids, and what a strategy was promised when it was deployed', () => {
    const lab = searched();
    const { ap } = autopilot();
    round(lab, ap);
    const first = ap.state.deployments[0];
    const promised = JSON.stringify({ id: first.id, expected: first.expected, scoredOn: first.scoredOn });
    expect(first.id).toBe(genomeId(first.genome));
    lab.configure({ commissionPerLot: 20 });
    while (lab.stats.retest > 0) lab.step();
    round(lab, ap);
    expect(JSON.stringify({ id: first.id, expected: first.expected, scoredOn: first.scoredOn })).toBe(promised);
  });
});

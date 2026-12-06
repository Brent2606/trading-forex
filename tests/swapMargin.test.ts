import { describe, expect, it } from 'vitest';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, TradingEngine } from '../src/core/account';
import { Autopilot, clearlyBetter, freshAutopilotState, scoreToBeat, SWAP_MARGIN, type AutopilotConfig } from '../src/core/autopilot';
import { ALL_SESSIONS, genomeId, normalize, type Genome } from '../src/core/genome';
import { segmentStats, type Evaluation } from '../src/core/lab';
import { Rng } from '../src/core/rng';
import { FakeMarket } from './helpers';

/**
 * How much better a candidate must score before it takes the place of a strategy on probation.
 * The margin is 0.10 plus a quarter of the size of the strategy's score, on top of that score:
 * for a positive, a zero and a negative score alike. A candidate that scores lower, or the
 * same, never gets in.
 */

const old: Genome = normalize({ strategy: 'donchian', params: { period: 20 }, slAtr: 1.5, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });
const candidate = normalize({ ...old, strategy: 'ema-cross', params: { fast: 10, slow: 50 } });
const third = normalize({ ...old, strategy: 'macd-cross', params: { fast: 8, slow: 30, signal: 9 } });
const DATA = 'history H1 · broker | 16 | 287984 | 2026-12-01T20:00:00.000Z | bbbb';

/** A score as the lab reports it, on the prices in use. */
function scoreOf(g: Genome, score: number): Evaluation {
  const s = segmentStats(Array.from({ length: 40 }, (_, i) => (i % 3 ? 1 : -1)));
  return { id: genomeId(g), genome: g, desc: 'x', train: s, val: s, hold: s, fitness: 2, score, breadth: 1, breadthN: 4, validated: true, robust: true, at: 0, dataVersion: 2, dataId: DATA };
}

function autopilot(config: Partial<AutopilotConfig> = {}) {
  const m = new FakeMarket();
  const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD), m);
  engine.onTick();
  const ap = new Autopilot(freshAutopilotState({ enabled: true, universe: ['EURUSD'], tf: 'H1', maxDeployments: 1, ...config }), {
    engine,
    series: () => [],
    quote: m.quote,
    mid: m.mid,
    now: m.now,
    validate: async () => ({ ok: true, detail: 'ok' }),
    log: () => {},
  });
  engine.on((e) => {
    if (e.type === 'close') ap.onClose(e.trade);
  });
  return { ap, m, engine };
}

/**
 * A strategy on probation that scores `current` on the prices in use, and a candidate that
 * scores `offered` on the same prices. Says whether the candidate took its place.
 */
function swaps(current: number, offered: number): boolean {
  const { ap } = autopilot();
  ap.sync([scoreOf(old, 1)]);
  ap.sync([scoreOf(candidate, offered)], Infinity, [scoreOf(old, current)]);
  const now = ap.liveDeployments().map((d) => d.id);
  expect(now).toHaveLength(1);
  return now[0] === genomeId(candidate);
}

describe('the score a candidate has to reach', () => {
  it('is the strategy\'s score plus 0.10 plus a quarter of the size of that score', () => {
    expect(SWAP_MARGIN).toEqual({ least: 0.1, share: 0.25 });
    // positive
    expect(scoreToBeat(2)).toBeCloseTo(2.6, 12);
    expect(scoreToBeat(0.4)).toBeCloseTo(0.6, 12);
    // zero
    expect(scoreToBeat(0)).toBe(0.1);
    // negative: the bar goes up from the score, not down
    expect(scoreToBeat(-1)).toBeCloseTo(-0.65, 12);
    expect(scoreToBeat(-0.4)).toBeCloseTo(-0.2, 12);
    expect(scoreToBeat(-4)).toBeCloseTo(-2.9, 12);
  });

  it('is exactly what it was for every score of zero or more', () => {
    const rng = new Rng(7);
    for (let k = 0; k < 20_000; k++) {
      const s = k < 10 ? k / 10 : rng.next() * 10 ** (rng.next() * 6 - 3);
      expect(scoreToBeat(s)).toBe(s * 1.25 + 0.1); // the rule before, bit for bit
    }
  });

  it('always lies above the score, by at least 0.10, and never falls when the score rises', () => {
    const rng = new Rng(8);
    const scores = [-1e6, -40, -4, -1, -0.4, -0.133, -0.1, -0.001, 0, 0.001, 0.1, 1, 4, 40, 1e6];
    for (let k = 0; k < 5000; k++) scores.push((rng.next() - 0.5) * 10 ** (rng.next() * 6 - 2));
    scores.sort((a, b) => a - b);
    for (let i = 0; i < scores.length; i++) {
      const s = scores[i];
      expect(scoreToBeat(s)).toBeGreaterThan(s);
      expect(scoreToBeat(s) - s).toBeGreaterThanOrEqual(0.1 - 1e-9);
      // A stronger strategy is never easier to replace than a weaker one.
      if (i > 0 && scores[i - 1] < s) expect(scoreToBeat(s)).toBeGreaterThan(scoreToBeat(scores[i - 1]));
    }
    // The margin is the same size for +s and −s.
    for (const s of [0.4, 1, 4, 40]) expect(scoreToBeat(-s) - -s).toBeCloseTo(scoreToBeat(s) - s, 9);
  });
});

describe('a candidate is clearly better or it is not', () => {
  it('never is with a lower or an equal score, whatever the scores are', () => {
    const rng = new Rng(9);
    const some = [-1e6, -40, -4, -1.15, -1.1, -1, -0.65, -0.4, -0.1, -0.001, 0, 0.001, 0.09, 0.1, 1, 2.6, 4, 40, 1e6];
    let pairs = 0;
    const check = (c: number, s: number) => {
      pairs++;
      if (c <= s) expect(clearlyBetter(c, s), `candidate ${c} against ${s}`).toBe(false);
      // And when it is clearly better, it beats the score by the whole margin.
      if (clearlyBetter(c, s)) expect(c - s).toBeGreaterThanOrEqual(0.1 + 0.25 * Math.abs(s) - 1e-9 * (1 + Math.abs(s)));
    };
    for (const c of some) for (const s of some) check(c, s);
    for (let k = 0; k < 50_000; k++) {
      const s = (rng.next() - 0.5) * 10 ** (rng.next() * 5 - 2);
      // Candidates far away and candidates right around the score and the bar.
      check((rng.next() - 0.5) * 10 ** (rng.next() * 5 - 2), s);
      check(s + (rng.next() - 0.5) * 0.5, s);
      check(scoreToBeat(s) + (rng.next() - 0.5) * 1e-6, s);
    }
    expect(pairs).toBeGreaterThan(150_000);
  });

  it('counts a candidate that reaches the bar exactly, as before', () => {
    for (const s of [-4, -1, -0.4, 0, 0.4, 2, 40]) {
      expect(clearlyBetter(scoreToBeat(s), s)).toBe(true);
      expect(clearlyBetter(scoreToBeat(s) - 1e-9, s)).toBe(false);
    }
  });

  it('handles scores that are not ordinary numbers', () => {
    // No score is not a bad score: there is nothing to compare, whatever the candidate scores.
    for (const candidate of [-5, 0.3, 1e9]) expect(clearlyBetter(candidate, -Infinity)).toBe(false);
    // A candidate without a score replaces nothing, not even a strategy without one.
    expect(clearlyBetter(-Infinity, -Infinity)).toBe(false);
    expect(clearlyBetter(-Infinity, -100)).toBe(false);
    expect(clearlyBetter(NaN, -100)).toBe(false);
    expect(clearlyBetter(Infinity, 1)).toBe(false);
    // What is not a number compares with nothing.
    expect(clearlyBetter(5, NaN)).toBe(false);
    expect(clearlyBetter(5, Infinity)).toBe(false);
  });
});

describe('the autopilot swapping a strategy on probation', () => {
  // Requirement: a positive score.
  it('with a positive score: the candidate needs that score plus 0.10 plus a quarter of it', () => {
    expect(swaps(2, 1.9)).toBe(false); // worse
    expect(swaps(2, 2)).toBe(false); // the same
    expect(swaps(2, 2.3)).toBe(false); // better, but not clearly
    expect(swaps(2, 2.59)).toBe(false);
    expect(swaps(2, 2.6)).toBe(true); // 2 + 0.5 + 0.1
    expect(swaps(2, 9)).toBe(true);
  });

  // Requirement: a score of zero.
  it('with a score of zero: the candidate needs 0.10', () => {
    expect(swaps(0, -0.01)).toBe(false); // worse
    expect(swaps(0, 0)).toBe(false); // the same
    expect(swaps(0, 0.09)).toBe(false); // better, but not clearly
    expect(swaps(0, 0.1)).toBe(true);
    expect(swaps(0, 3)).toBe(true);
  });

  // Requirement: a negative score. The first line is the case from the review.
  it('with a negative score: a worse candidate never gets in, and a better one needs the same margin', () => {
    expect(swaps(-1, -1.1)).toBe(false); // worse: got in before, at a bar of −1.15
    expect(swaps(-1, -1.15)).toBe(false); // worse
    expect(swaps(-1, -1)).toBe(false); // the same: got in before
    expect(swaps(-1, -0.9)).toBe(false); // better, but not clearly: got in before
    expect(swaps(-1, -0.66)).toBe(false);
    expect(swaps(-1, -0.65)).toBe(true); // −1 + 0.25 + 0.1
    expect(swaps(-1, 0.5)).toBe(true);
    // Further below zero the margin is larger, as it is further above zero.
    expect(swaps(-4, -4.9)).toBe(false); // worse: got in before, at a bar of −4.9
    expect(swaps(-4, -3)).toBe(false);
    expect(swaps(-4, -2.9)).toBe(true); // −4 + 1 + 0.1
    // Just below zero the margin is still at least 0.10.
    expect(swaps(-0.3, -0.27)).toBe(false); // got in before, 0.03 better
    expect(swaps(-0.3, -0.13)).toBe(false);
    expect(swaps(-0.3, -0.12)).toBe(true); // the bar is −0.3 + 0.075 + 0.1 = −0.125
    // The bar is worked out in binary numbers, so a candidate at −0.125 to the last digit can fall
    // a hair short of it. The same held for the rule before; it only matters on the exact edge.
    expect(Math.abs(scoreToBeat(-0.3) - -0.125)).toBeLessThan(1e-12);
  });

  it('with no score at all: there is nothing to compare, so no candidate gets in', () => {
    for (const candidate of [0.3, 5, 1000]) expect(swaps(-Infinity, candidate)).toBe(false); // got in before
    expect(swaps(-Infinity, -Infinity)).toBe(false);
    expect(swaps(-1, -Infinity)).toBe(false);
  });

  it('writes down both scores when it swaps, also below zero', () => {
    const { ap } = autopilot();
    ap.sync([scoreOf(old, 1)]);
    ap.sync([scoreOf(candidate, -0.5)], Infinity, [scoreOf(old, -1)]);
    expect(ap.liveDeployments().map((d) => d.id)).toEqual([genomeId(candidate)]);
    expect(ap.state.retired[0].note).toBe('Replaced by a stronger candidate (score -0.50 vs -1.00)');
    expect(ap.state.blacklist).toEqual([]);
  });

  it('still judges the weakest strategy on the same prices first', () => {
    const { ap } = autopilot({ maxDeployments: 2 });
    ap.sync([scoreOf(old, 1), scoreOf(third, 2)]);
    // On the prices in use both are below zero; the candidate is clearly better than the weakest only.
    ap.sync([scoreOf(candidate, -1.5)], Infinity, [scoreOf(old, -3), scoreOf(third, -1)]);
    expect(ap.liveDeployments().map((d) => d.id).sort()).toEqual([genomeId(third), genomeId(candidate)].sort());
    expect(ap.state.retired[0].id).toBe(genomeId(old));
  });
});

describe('open paper positions stay protected', () => {
  it('keeps a strategy with an open position, and the position, however far below zero it scores', () => {
    const { ap, engine, m } = autopilot();
    ap.sync([scoreOf(old, 1)]);
    const d = ap.state.deployments[0];
    expect(engine.submit({ symbol: 'EURUSD', side: 'buy', units: 1000, type: 'market', slPips: 30, tpPips: 60 }).ok).toBe(true);
    const position = engine.state.positions[0];
    ap.state.owned[String(position.id)] = { dep: d.id, ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
    const before = JSON.stringify(position);

    for (const current of [-1, -50, -Infinity]) {
      m.t += 11 * 60_000;
      ap.sync([scoreOf(candidate, 9)], Infinity, [scoreOf(old, current)]);
      expect(ap.liveDeployments().map((x) => x.id)).toEqual([genomeId(old)]);
    }
    expect(d.status).toBe('probation');
    expect(engine.state.positions).toHaveLength(1);
    expect(JSON.stringify(engine.state.positions[0])).toBe(before); // same size, stop and target
    expect(engine.state.history).toHaveLength(0);

    // Closed in the normal way: now the strategy can make room, and nothing else was closed.
    expect(engine.close(position.id).ok).toBe(true);
    m.t += 11 * 60_000;
    ap.sync([scoreOf(candidate, 9)], Infinity, [scoreOf(old, -1)]);
    expect(ap.liveDeployments().map((x) => x.id)).toEqual([genomeId(candidate)]);
    expect(engine.state.history).toHaveLength(1);
  });

  it('closes nothing when a candidate is turned down', () => {
    const { ap, engine } = autopilot({ maxDeployments: 2 });
    ap.sync([scoreOf(old, 1), scoreOf(third, 2)]);
    engine.submit({ symbol: 'EURUSD', side: 'sell', units: 2000, type: 'market', slPips: 25, tpPips: 50 });
    ap.state.owned[String(engine.state.positions[0].id)] = { dep: genomeId(third), ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
    // The candidate is worse than the only strategy without a position: turned down.
    ap.sync([scoreOf(candidate, -1.1)], Infinity, [scoreOf(old, -1), scoreOf(third, -9)]);
    expect(ap.liveDeployments().map((x) => x.id).sort()).toEqual([genomeId(old), genomeId(third)].sort());
    expect(engine.state.positions).toHaveLength(1);
    expect(engine.state.history).toHaveLength(0);
  });
});

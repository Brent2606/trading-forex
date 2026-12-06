import { describe, expect, it } from 'vitest';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, TradingEngine } from '../src/core/account';
import { Autopilot, freshAutopilotState, type AutopilotConfig } from '../src/core/autopilot';
import { ALL_SESSIONS, genomeId, normalize, similarSignal, type Genome } from '../src/core/genome';
import { segmentStats, type Evaluation } from '../src/core/lab';
import { Rng } from '../src/core/rng';
import { FakeMarket } from './helpers';

/**
 * A swap is one move: a strategy leaves only when the candidate that beat it takes its place.
 *
 * Before, the autopilot benched the weakest strategy first and only then tried to deploy the
 * candidate. When that failed (the candidate was the same bet as another strategy that trades,
 * or its family was full), the place stayed open and the next round filled it with a rule that
 * was never compared with the strategy that left. Ten minutes later the same candidate benched
 * that one too.
 */

const A = 'history H1 · broker | 16 | 287984 | 2026-11-30T20:00:00.000Z | aaaa';
const B = 'history H1 · broker | 16 | 287984 | 2026-12-01T20:00:00.000Z | bbbb';

const base: Genome = normalize({ strategy: 'donchian', params: { period: 20 }, slAtr: 1.5, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });
const rule = (strategy: string, params: Record<string, number>): Genome => normalize({ ...base, strategy, params });
const donchian = base;
const ema = rule('ema-cross', { fast: 10, slow: 50 });
const emaTwin = rule('ema-cross', { fast: 10, slow: 52 });
const emaSlow = rule('ema-cross', { fast: 30, slow: 150 });
const emaThird = rule('ema-cross', { fast: 5, slow: 100 });
const macd = rule('macd-cross', { fast: 8, slow: 30, signal: 9 });
const rsi = rule('rsi-revert', { period: 14, lower: 30, upper: 70 });

/** A score as the lab reports it, on prices A unless said otherwise. */
function scoreOf(g: Genome, score: number, over: Partial<Evaluation> = {}): Evaluation {
  const s = segmentStats(Array.from({ length: 40 }, (_, i) => (i % 3 ? 1 : -1)));
  return { id: genomeId(g), genome: g, desc: 'x', train: s, val: s, hold: s, fitness: 2, score, breadth: 1, breadthN: 4, validated: true, robust: true, at: 0, dataVersion: 1, dataId: A, ...over };
}

function setup(config: Partial<AutopilotConfig> = {}) {
  const m = new FakeMarket();
  const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD), m);
  engine.onTick();
  const logs: string[] = [];
  const ap = new Autopilot(freshAutopilotState({ enabled: true, universe: ['EURUSD'], tf: 'H1', maxDeployments: 2, ...config }), {
    engine,
    series: () => [],
    quote: m.quote,
    mid: m.mid,
    now: m.now,
    validate: async () => ({ ok: true, detail: 'ok' }),
    log: (x) => logs.push(x),
  });
  engine.on((e) => {
    if (e.type === 'close') ap.onClose(e.trade);
  });
  /** Opens a paper position that belongs to the given strategy. */
  const hold = (g: Genome): string => {
    const opened = engine.submit({ symbol: 'EURUSD', side: 'buy', units: 1000, type: 'market', slPips: 30, tpPips: 60 });
    expect(opened.ok).toBe(true);
    const position = engine.state.positions[engine.state.positions.length - 1];
    ap.state.owned[String(position.id)] = { dep: genomeId(g), ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
    return JSON.stringify(position);
  };
  /** Rounds of the bot, eleven minutes apart, with the same board and the same scores of the strategies that trade. */
  const rounds = (n: number, board: Evaluation[], scored: Evaluation[]) => {
    for (let k = 0; k < n; k++) {
      m.t += 11 * 60_000;
      ap.sync(board, Infinity, scored);
    }
  };
  return { ap, m, engine, logs, hold, rounds };
}

const ids = (...gs: Genome[]) => gs.map(genomeId);
const trading = (ap: Autopilot) => ap.liveDeployments().map((d) => d.id);
const swaps = (logs: string[]) => logs.filter((l) => l.includes('makes room')).length;
/** The margin of PR 4, written out here and not taken from the autopilot. Without a score there is nothing to clear. */
const clears = (candidate: number, score: number) => Number.isFinite(score) && candidate >= score + 0.25 * Math.abs(score) + 0.1;

describe('finding A: a candidate that cannot take the place replaces nothing', () => {
  it('keeps the strategy when the candidate is the same bet as another strategy that trades (the case as it was found)', () => {
    expect(similarSignal(ema, emaTwin)).toBe(true);
    const { ap, engine, logs, rounds } = setup({ maxDeployments: 2 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3)]);
    expect(trading(ap)).toEqual(ids(ema, donchian));
    // On the board: a rule that scores 9 but is the same bet as EMA 10/50, and one that scores 0.5.
    rounds(6, [scoreOf(emaTwin, 9), scoreOf(macd, 0.5)], [scoreOf(ema, 5), scoreOf(donchian, 3)]);
    // Before: Donchian (3) left in round 1, MACD (0.5) took the place in round 2 and left again in round 3.
    expect(trading(ap)).toEqual(ids(ema, donchian));
    expect(ap.state.retired).toEqual([]);
    expect(ap.state.lastSwap).toBe(0);
    expect(swaps(logs)).toBe(0);
    expect(ap.state.deployments.every((d) => d.status === 'probation')).toBe(true);
    expect(engine.state.positions).toHaveLength(0);
    expect(engine.state.history).toHaveLength(0);
  });

  it('keeps the strategy when the family of the candidate is full', () => {
    expect(similarSignal(ema, emaSlow) || similarSignal(ema, emaThird) || similarSignal(emaSlow, emaThird)).toBe(false);
    const { ap, logs, rounds } = setup({ maxDeployments: 3 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3)]);
    ap.sync([scoreOf(emaSlow, 4)]);
    expect(trading(ap)).toEqual(ids(ema, donchian, emaSlow));
    // Three places give a family two of them. A third EMA rule cannot join, however high it scores.
    rounds(6, [scoreOf(emaThird, 9), scoreOf(macd, 0.5)], [scoreOf(ema, 5), scoreOf(emaSlow, 4), scoreOf(donchian, 3)]);
    expect(trading(ap)).toEqual(ids(ema, donchian, emaSlow));
    expect(ap.state.retired).toEqual([]);
    expect(swaps(logs)).toBe(0);
  });

  it('never lets a weaker rule in through the back door: with only such candidates nothing changes, round after round', () => {
    const { ap, rounds } = setup({ maxDeployments: 3 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3)]);
    ap.sync([scoreOf(emaSlow, 4)]);
    const board = [scoreOf(emaThird, 9), scoreOf(emaTwin, 8), scoreOf(macd, 0.5), scoreOf(rsi, 0.2)];
    rounds(30, board, [scoreOf(ema, 5), scoreOf(emaSlow, 4), scoreOf(donchian, 3)]);
    expect(trading(ap)).toEqual(ids(ema, donchian, emaSlow));
    expect(ap.state.retired).toEqual([]);
  });
});

describe('the next candidate gets its turn', () => {
  it('passes over the candidate that cannot be placed and swaps in the next one that can and clears the margin', () => {
    const { ap, logs, rounds } = setup({ maxDeployments: 2 });
    ap.sync([scoreOf(ema, 8), scoreOf(donchian, 3)]);
    rounds(1, [scoreOf(emaTwin, 9), scoreOf(macd, 6)], [scoreOf(ema, 8), scoreOf(donchian, 3)]); // 3 + 0.75 + 0.1 = 3.85
    expect(trading(ap)).toEqual(ids(ema, macd));
    expect(ap.state.retired.map((d) => [d.id, d.note])).toEqual([[genomeId(donchian), 'Replaced by a stronger candidate (score 6.00 vs 3.00)']]);
    expect(ap.state.deployments.find((d) => d.id === genomeId(macd))).toMatchObject({ status: 'probation', scoredOn: A, expected: { score: 6 } });
    expect(swaps(logs)).toBe(1);
    // The rule that could not be placed stays out, also in later rounds: beside EMA 10/50 it is the same bet.
    rounds(5, [scoreOf(emaTwin, 9)], [scoreOf(ema, 8), scoreOf(macd, 6)]);
    expect(trading(ap)).toEqual(ids(ema, macd));
    expect(ap.state.retired).toHaveLength(1);
  });

  it('holds that next candidate to the same margin', () => {
    const { ap, rounds } = setup({ maxDeployments: 2 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3)]);
    rounds(3, [scoreOf(emaTwin, 9), scoreOf(macd, 3.84)], [scoreOf(ema, 5), scoreOf(donchian, 3)]);
    expect(trading(ap)).toEqual(ids(ema, donchian));
    rounds(1, [scoreOf(emaTwin, 9), scoreOf(macd, 3.85)], [scoreOf(ema, 5), scoreOf(donchian, 3)]);
    expect(trading(ap)).toEqual(ids(ema, macd));
  });

  it('does not reach past a candidate that can be placed but is not clearly better, as before', () => {
    const { ap, rounds } = setup({ maxDeployments: 2 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3)]);
    // The board lists rules that passed the holdout first: MACD (3.5) comes before RSI (9, not on the holdout).
    rounds(3, [scoreOf(macd, 3.5), scoreOf(rsi, 9, { robust: false })], [scoreOf(ema, 5), scoreOf(donchian, 3)]);
    expect(trading(ap)).toEqual(ids(ema, donchian));
    expect(ap.state.retired).toEqual([]);
  });

  it('still asks for a score on the same prices: a candidate that fits does not get in on a score from other prices', () => {
    const { ap, logs, rounds } = setup({ maxDeployments: 2 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3)]);
    rounds(3, [scoreOf(emaTwin, 9, { dataId: B, dataVersion: 2 }), scoreOf(macd, 50, { dataId: B, dataVersion: 2 })], []);
    expect(trading(ap)).toEqual(ids(ema, donchian));
    expect(logs.filter((l) => l.includes('holds back a swap'))).toHaveLength(1);
    // With the strategies scored on those prices, the comparison is made there.
    rounds(1, [scoreOf(macd, 50, { dataId: B, dataVersion: 2 })], [scoreOf(ema, 1, { dataId: B, dataVersion: 2 }), scoreOf(donchian, 40, { dataId: B, dataVersion: 2 })]);
    expect(trading(ap)).toEqual(ids(donchian, macd));
    expect(ap.state.retired[0].note).toBe('Replaced by a stronger candidate (score 50.00 vs 1.00)');
  });
});

describe('a candidate may take the place that it frees itself', () => {
  it('replaces the strategy it is the same bet as, when that one is the weakest and the margin is cleared', () => {
    const { ap, rounds } = setup({ maxDeployments: 2 });
    ap.sync([scoreOf(donchian, 5), scoreOf(ema, 3)]);
    rounds(2, [scoreOf(emaTwin, 3.84)], [scoreOf(donchian, 5), scoreOf(ema, 3)]);
    expect(trading(ap)).toEqual(ids(donchian, ema));
    rounds(1, [scoreOf(emaTwin, 9)], [scoreOf(donchian, 5), scoreOf(ema, 3)]);
    expect(trading(ap)).toEqual(ids(donchian, emaTwin));
    expect(ap.state.retired.map((d) => d.id)).toEqual(ids(ema));
  });

  it('joins a full family when the strategy that leaves is of that family', () => {
    const { ap, rounds } = setup({ maxDeployments: 3 });
    ap.sync([scoreOf(donchian, 6), scoreOf(ema, 3)]);
    ap.sync([scoreOf(emaSlow, 5)]);
    expect(trading(ap)).toEqual(ids(donchian, ema, emaSlow));
    rounds(1, [scoreOf(emaThird, 9)], [scoreOf(donchian, 6), scoreOf(emaSlow, 5), scoreOf(ema, 3)]);
    expect(trading(ap)).toEqual(ids(donchian, emaSlow, emaThird));
    expect(ap.state.retired.map((d) => d.id)).toEqual(ids(ema));
  });

  it('does not replace a stronger strategy just because that is the one it could replace', () => {
    // The twin of EMA 10/50 clears the margin against EMA 10/50 itself, but the weakest is Donchian.
    const { ap, rounds } = setup({ maxDeployments: 2 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3)]);
    rounds(4, [scoreOf(emaTwin, 9)], [scoreOf(ema, 5), scoreOf(donchian, 3)]);
    expect(trading(ap)).toEqual(ids(ema, donchian));
    expect(ap.state.retired).toEqual([]);
  });
});

describe('several places, full families and rules that are the same bet, all at once', () => {
  it('only ever lets a strategy leave for the compared candidate that takes its place in the same move', () => {
    const pool: Genome[] = [
      ...[5, 10, 12, 30, 34].flatMap((fast) => [50, 55, 100, 150, 160].map((slow) => rule('ema-cross', { fast, slow }))),
      ...[10, 14, 20, 60, 64, 110].map((period) => rule('donchian', { period })),
      ...[
        [8, 30, 9],
        [9, 32, 9],
        [16, 50, 12],
        [20, 55, 15],
      ].map(([fast, slow, signal]) => rule('macd-cross', { fast, slow, signal })),
      ...[
        [5, 20, 70],
        [6, 22, 72],
        [20, 35, 85],
        [25, 38, 88],
      ].map(([period, lower, upper]) => rule('rsi-revert', { period, lower, upper })),
      ...[
        [10, 2],
        [12, 2.2],
        [60, 5],
        [100, 7],
      ].map(([period, thr]) => rule('momentum', { period, thr })),
    ];
    expect(new Set(pool.map(genomeId)).size).toBe(pool.length);
    const rng = new Rng(2026);
    const pick = <T>(xs: readonly T[], n: number): T[] => [...xs].sort(() => rng.next() - 0.5).slice(0, n);
    let moves = 0;
    let passedOver = 0;
    let stayedPut = 0;
    let withPositions = 0;
    let belowZero = 0;
    let besideScoreless = 0;

    for (let trial = 0; trial < 80; trial++) {
      const places = 2 + Math.floor(rng.next() * 6);
      const perFamily = Math.max(2, Math.ceil(places / 3));
      const { ap, m, engine, hold } = setup({ maxDeployments: places });
      // What a rule scores as a candidate, and what it scores on the same prices once it trades.
      const asCandidate = new Map(pool.map((g) => [genomeId(g), Math.round(rng.next() * 1000) / 100 + 0.01]));
      const now = new Map(pool.map((g) => [genomeId(g), rng.next() < 0.1 ? -Infinity : Math.round((rng.next() * 12 - 2) * 100) / 100]));
      const board = (n: number) =>
        pick(pool, n)
          .map((g) => scoreOf(g, asCandidate.get(genomeId(g))!, { robust: rng.next() < 0.7 }))
          .sort((x, y) => Number(y.robust) - Number(x.robust) || y.score - x.score);
      ap.sync(board(pool.length));
      expect(trading(ap).length).toBe(places);
      // Some strategies have traded five times, are active, or hold an open paper position.
      for (const d of ap.state.deployments) {
        const r = rng.next();
        if (r < 0.15) d.live.n = 5;
        else if (r < 0.25) d.status = 'active';
        else if (r < 0.45) hold(d.genome);
      }
      if (engine.state.positions.length) withPositions++;
      const positions = JSON.stringify(engine.state.positions);

      for (let round = 0; round < 12; round++) {
        m.t += rng.next() < 0.8 ? 11 * 60_000 : 4 * 60_000;
        const before = ap.liveDeployments().map((d) => ({ id: d.id, status: d.status, n: d.live.n, holds: Object.values(ap.state.owned).some((o) => o.dep === d.id) }));
        const offered = board(3 + Math.floor(rng.next() * 12));
        const scored = ap.liveDeployments().map((d) => scoreOf(d.genome, now.get(d.id)!));
        const retired = ap.state.retired.length;
        const first = ap.eligible(offered)[0]?.id;
        ap.sync(offered, Infinity, scored);

        const after = trading(ap);
        const left = before.filter((b) => !after.includes(b.id));
        const came = after.filter((id) => !before.some((b) => b.id === id));
        // Every place stays taken.
        expect(after.length).toBe(places);
        expect(left.length).toBe(came.length);
        expect(left.length).toBeLessThanOrEqual(1);
        if (left.length) {
          moves++;
          const out = left[0];
          const candidate = offered.find((e) => e.id === came[0])!;
          // The rule that came in is the one that was compared with the strategy that left, and clears the margin.
          expect(candidate).toBeDefined();
          expect(clears(candidate.score, now.get(out.id)!)).toBe(true);
          expect(ap.state.retired.length).toBe(retired + 1);
          expect(ap.state.retired[0].id).toBe(out.id);
          expect(ap.state.retired[0].note).toContain(`score ${candidate.score.toFixed(2)}`);
          // Only a strategy on probation that has hardly traded and holds no position can leave.
          expect(out).toMatchObject({ status: 'probation', holds: false });
          expect(out.n).toBeLessThan(5);
          // It was the weakest of those that have a score. One without a score is never the weakest.
          const replaceable = before.filter((b) => b.status === 'probation' && b.n < 5 && !b.holds);
          expect(now.get(out.id)).toBe(Math.min(...replaceable.map((b) => now.get(b.id)!).filter(Number.isFinite)));
          if (replaceable.some((b) => now.get(b.id) === -Infinity)) besideScoreless++;
          if (now.get(out.id)! <= 0) belowZero++;
          if (candidate.id !== first) passedOver++;
        } else {
          stayedPut++;
          expect(ap.state.retired.length).toBe(retired);
        }
        // The strategies that trade stay different bets, and no family goes over its share.
        const live = ap.liveDeployments();
        for (const x of live) for (const y of live) if (x !== y) expect(similarSignal(x.genome, y.genome)).toBe(false);
        for (const d of live) expect(live.filter((x) => x.genome.strategy === d.genome.strategy).length).toBeLessThanOrEqual(perFamily);
        // No paper position is touched.
        expect(JSON.stringify(engine.state.positions)).toBe(positions);
        expect(engine.state.history).toHaveLength(0);
      }
    }
    // The runs saw real swaps, swaps by a candidate further down the board, rounds without one,
    // strategies below zero, and open positions.
    expect(moves).toBeGreaterThan(40);
    expect(passedOver).toBeGreaterThan(10);
    expect(stayedPut).toBeGreaterThan(100);
    expect(belowZero).toBeGreaterThan(5);
    expect(besideScoreless).toBeGreaterThan(5);
    expect(withPositions).toBeGreaterThan(20);
  });
});

describe('open paper positions', () => {
  it('are untouched when a candidate is turned away', () => {
    const { ap, engine, hold, rounds } = setup({ maxDeployments: 2 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3)]);
    const before = [hold(ema), hold(donchian)];
    rounds(4, [scoreOf(emaTwin, 9), scoreOf(macd, 50)], [scoreOf(ema, 5), scoreOf(donchian, 3)]);
    expect(trading(ap)).toEqual(ids(ema, donchian));
    expect(engine.state.positions.map((p) => JSON.stringify(p))).toEqual(before);
    expect(engine.state.history).toHaveLength(0);
  });

  it('are untouched when another strategy is swapped out, and their strategy stays however low it scores', () => {
    const { ap, engine, hold, rounds } = setup({ maxDeployments: 3 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3), scoreOf(rsi, 4)]);
    const before = hold(donchian);
    // Donchian is the weakest by far but holds a position: the weakest without one is compared instead.
    rounds(1, [scoreOf(macd, 9)], [scoreOf(ema, 5), scoreOf(donchian, -8), scoreOf(rsi, 4)]);
    expect(trading(ap)).toEqual(ids(ema, donchian, macd));
    expect(ap.state.retired.map((d) => d.id)).toEqual(ids(rsi));
    expect(engine.state.positions.map((p) => JSON.stringify(p))).toEqual([before]);
    expect(engine.state.history).toHaveLength(0);
    // Once the position is closed in the normal way, the strategy can make room like any other.
    expect(engine.close(engine.state.positions[0].id).ok).toBe(true);
    rounds(1, [scoreOf(emaSlow, 9)], [scoreOf(ema, 5), scoreOf(donchian, -8), scoreOf(macd, 9)]);
    expect(trading(ap)).toEqual(ids(ema, macd, emaSlow));
  });
});

describe('what stays as it was', () => {
  it('fills a place that came free because a strategy failed on its own results from the board', () => {
    const { ap, rounds } = setup({ maxDeployments: 2 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3)]);
    const failing = ap.state.deployments.find((d) => d.id === genomeId(donchian))!;
    failing.live.n = 7;
    failing.live.consecLoss = 7;
    ap.judge(failing);
    expect(failing.status).toBe('benched');
    // No swap put this place up for the taking: the strategy was dropped for seven losses in a row.
    rounds(1, [scoreOf(emaTwin, 9), scoreOf(macd, 0.5)], [scoreOf(ema, 5)]);
    expect(trading(ap)).toEqual(ids(ema, macd));
    expect(ap.state.blacklist).toEqual(ids(donchian));
  });

  it('fills free places with one rule of each family first, and only then with a second of a family', () => {
    const board = [scoreOf(ema, 9), scoreOf(emaSlow, 8), scoreOf(emaThird, 7), scoreOf(macd, 1)];
    const two = setup({ maxDeployments: 2 });
    two.ap.sync(board);
    expect(trading(two.ap)).toEqual(ids(ema, macd));
    // With a third place the second EMA rule gets in, but never a third: two is the share of a family.
    const four = setup({ maxDeployments: 4 });
    four.ap.sync(board);
    expect(trading(four.ap)).toEqual(ids(ema, macd, emaSlow));
  });

  it('lets no strategy go for a candidate while there are more strategies than places', () => {
    const { ap, rounds } = setup({ maxDeployments: 3 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3), scoreOf(rsi, 4)]);
    ap.config.maxDeployments = 2; // the limit was lowered: the candidate could not take the place
    rounds(4, [scoreOf(macd, 50)], [scoreOf(ema, 5), scoreOf(donchian, 3), scoreOf(rsi, 4)]);
    expect(trading(ap)).toEqual(ids(ema, donchian, rsi));
    expect(ap.state.retired).toEqual([]);
  });

  it('swaps at most once every ten minutes', () => {
    const { ap, m } = setup({ maxDeployments: 2 });
    ap.sync([scoreOf(ema, 5), scoreOf(donchian, 3)]);
    m.t += 11 * 60_000;
    ap.sync([scoreOf(macd, 9)], Infinity, [scoreOf(ema, 5), scoreOf(donchian, 3)]);
    expect(trading(ap)).toEqual(ids(ema, macd));
    m.t += 9 * 60_000;
    ap.sync([scoreOf(rsi, 50)], Infinity, [scoreOf(ema, 5), scoreOf(macd, 9)]);
    expect(trading(ap)).toEqual(ids(ema, macd));
    m.t += 2 * 60_000;
    ap.sync([scoreOf(rsi, 50)], Infinity, [scoreOf(ema, 5), scoreOf(macd, 9)]);
    expect(trading(ap)).toEqual(ids(macd, rsi));
  });
});

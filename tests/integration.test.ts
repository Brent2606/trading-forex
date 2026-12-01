import { afterEach, describe, expect, it } from 'vitest';
import { CTraderMarket, PT } from '../bot/ctrader';
import { chooseLabData } from '../bot/labData';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, TradingEngine } from '../src/core/account';
import { Autopilot, freshAutopilotState, type AutopilotConfig } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { ALL_SESSIONS, genomeId, normalize, similarSignal, type Genome } from '../src/core/genome';
import { INSTRUMENTS } from '../src/core/instruments';
import { dataOf, DEFAULT_LAB, evaluateGenome, Lab, segmentStats, usableBoard, type Dataset, type Evaluation, type LabStats } from '../src/core/lab';
import { Rng } from '../src/core/rng';
import { FakeCtrader } from './fakeCtrader';
import { FakeMarket } from './helpers';

/**
 * The three changes together, as the bot uses them:
 *
 *   - the lab voids every score when the prices change and makes them again (PR 2);
 *   - the autopilot compares a candidate with a trading strategy only on the same prices, on a
 *     score the lab keeps for that strategy (PR 3);
 *   - the candidate has to clear a margin that also holds at zero and below (PR 4).
 *
 * The first tests run the real lab, the real autopilot and the real paper account. What the
 * autopilot should decide is worked out here, apart from it, from a fresh backtest on the
 * prices in use.
 */

const H = 3_600_000;
const PAIRS = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD'];
const CFG = { ...DEFAULT_LAB, popSize: 12, hofSize: 8 };

/**
 * Made-up hourly prices. `trending` moves in long runs, so the lab finds rules that pass its
 * checks. `reverting` keeps pulling back to one level: the rules found on trending prices lose
 * there, which gives a trading strategy a score below zero.
 */
function prices(seed: number, kind: 'trending' | 'reverting' = 'trending', bars = 2400): Dataset[] {
  return PAIRS.map((symbol, k) => {
    const rng = new Rng(seed * 100 + k);
    const level = symbol.endsWith('JPY') ? 150 : 1.1;
    const candles: Candle[] = [];
    let p = level;
    let drift = 0;
    for (let i = 0; i < bars; i++) {
      if (kind === 'trending' && i % 160 === 0) drift = rng.next() < 0.5 ? -0.0005 : 0.0005;
      const o = p;
      p = kind === 'trending' ? o * Math.exp(drift + (rng.next() - 0.5) * 0.004) : o * Math.exp(-0.2 * Math.log(o / level) + (rng.next() - 0.5) * 0.006);
      const wick = () => o * rng.next() * 0.0008;
      candles.push({ t: Date.UTC(2026, 0, 5) + i * H, o, h: Math.max(o, p) + wick(), l: Math.min(o, p) - wick(), c: p, v: 1 });
    }
    return { symbol, candles, pip: symbol.endsWith('JPY') ? 0.01 : 0.0001, spreadPips: 1, conv: symbol.startsWith('USD') ? { kind: 'inverse' } : { kind: 'one' } } as Dataset;
  });
}

function setup(config: Partial<AutopilotConfig> = {}) {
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
  engine.on((e) => {
    if (e.type === 'close') ap.onClose(e.trade);
  });
  return { ap, m, engine, logs };
}

const trading = (ap: Autopilot) => ap.liveDeployments().map((d) => d.id);

/** One round of the bot loop (bot/main.ts): tell the lab which strategies trade, then let the autopilot choose. */
function round(lab: Lab, ap: Autopilot): { board: Evaluation[]; scored: Evaluation[] } {
  lab.watch(ap.liveDeployments().map((d) => d.genome));
  const stats = { ...lab.stats };
  const board = usableBoard(lab.hof(), stats);
  const scored = usableBoard(lab.watched(), stats);
  ap.sync(board, Infinity, scored);
  return { board, scored };
}

/** The margin of PR 4, written out here and not taken from the autopilot. */
const toBeat = (score: number) => score + 0.25 * Math.abs(score) + 0.1;
/** The rule of before PR 4: the share was taken of the score itself. */
const toBeatBefore = (score: number) => score * 1.25 + 0.1;

describe('the chain: other prices, every score made again, then a swap by the margin on the same prices', () => {
  it('decides as a fresh comparison on the prices in use says, whether the trading strategy now scores above zero, below zero or not at all', () => {
    const seen = { positive: { swapped: 0, kept: 0 }, negative: { swapped: 0, kept: 0 }, none: { swapped: 0, kept: 0 } };
    let runs = 0;
    let withPosition = 0;
    let oldScoreWouldDiffer = 0;
    const plan: [number, 'trending' | 'reverting'][] = [];
    for (let seed = 1; seed <= 8; seed++) plan.push([seed, 'trending']);
    for (let seed = 1; seed <= 8; seed++) plan.push([seed, 'reverting']);

    for (const [seed, kind] of plan) {
      const lab = new Lab(seed, CFG);
      lab.setData(prices(77), 'real', 'broker', 'broker');
      for (let k = 0; k < 150; k++) lab.step();
      const { ap, m, engine } = setup({ universe: PAIRS });
      const money = engine.state.balance;
      round(lab, ap);
      const first = ap.state.deployments[0];
      if (!first) continue;
      runs++;
      const A = lab.stats.dataId;
      expect(first.scoredOn).toBe(A);
      // The next round of the bot names the new strategy to the lab, which has its score on these prices.
      lab.watch(ap.liveDeployments().map((d) => d.genome));
      expect(lab.watched().map((e) => [e.id, e.score, dataOf(e)])).toEqual([[first.id, first.expected.score, A]]);

      // In half of the runs the strategy has an open paper position when the prices change.
      const holds = seed % 2 === 0;
      let before = '';
      if (holds) {
        expect(engine.submit({ symbol: 'EURUSD', side: 'buy', units: 1000, type: 'market', slPips: 30, tpPips: 60 }).ok).toBe(true);
        ap.state.owned[String(engine.state.positions[0].id)] = { dep: first.id, ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
        before = JSON.stringify(engine.state.positions[0]);
        withPosition++;
      }

      // PR 2. Other prices: a new identity, and every score is void, also that of the strategy that trades.
      const version = lab.stats.dataVersion;
      expect(lab.setData(prices(500 + seed, kind), 'real', 'broker', 'broker')).toBe(true);
      const B = lab.stats.dataId;
      expect(B).not.toBe(A);
      expect(lab.stats.dataVersion).toBe(version + 1);
      expect(lab.stats.retest).toBeGreaterThan(0);
      expect(lab.watched()).toEqual([]);
      m.t += 11 * 60_000;
      while (lab.stats.retest > 0) {
        const offered = round(lab, ap);
        expect(offered.board).toEqual([]);
        expect(offered.scored).toEqual([]);
        expect(trading(ap)).toEqual([first.id]);
        lab.step();
      }
      for (let k = 0; k < 120; k++) lab.step();

      // PR 3. What the lab hands the autopilot now was all made on the prices in use.
      const stats = { ...lab.stats };
      const board = usableBoard(lab.hof(), stats);
      const scored = usableBoard(lab.watched(), stats);
      expect(scored.map((e) => e.id)).toEqual([first.id]);
      for (const e of [...board, ...scored]) {
        expect(dataOf(e)).toBe(B);
        expect(e.score).toBe(evaluateGenome(e.genome, lab.data(), CFG).score);
      }

      // PR 4. The decision, worked out apart from the autopilot.
      // No score is not a bad score: then it goes by the same measure over the trades there are
      // (the estimate), and without that there is nothing to compare and so no swap.
      const own = evaluateGenome(first.genome, lab.data(), CFG);
      const scoreless = !Number.isFinite(own.score);
      const now = scoreless ? own.estimate! : own.score;
      const best = ap.eligible(board)[0];
      const swap = !!best && Number.isFinite(now) && best.score >= toBeat(now);
      const range = scoreless ? 'none' : now > 0 ? 'positive' : 'negative';
      expect(now).not.toBe(0);
      if (!!best && best.score >= toBeat(first.expected.score) !== swap) oldScoreWouldDiffer++;

      // Without the lab's score on these prices there is nothing to compare with: no swap, also not on
      // the score of the deployment, which was made on the earlier prices.
      ap.sync(board, Infinity, []);
      expect(trading(ap)).toEqual([first.id]);

      if (holds) {
        // An open position keeps its strategy, whatever the scores say, and stays as it is.
        for (let k = 0; k < 2; k++) {
          round(lab, ap);
          m.t += 11 * 60_000;
          expect(trading(ap)).toEqual([first.id]);
          expect(first.status).toBe('probation');
          expect(JSON.stringify(engine.state.positions[0])).toBe(before);
          expect(engine.state.history).toHaveLength(0);
        }
        expect(engine.close(engine.state.positions[0].id).ok).toBe(true);
      }

      round(lab, ap);
      if (swap) {
        seen[range].swapped++;
        expect(trading(ap)).toEqual([best!.id]);
        expect(ap.state.deployments[0].scoredOn).toBe(B);
        expect(ap.state.retired[0].id).toBe(first.id);
        expect(ap.state.retired[0].note).toContain(`vs ${now.toFixed(2)}${scoreless ? `, estimated from ${own.val.n} validation trades` : ''}`);
      } else {
        seen[range].kept++;
        expect(trading(ap)).toEqual([first.id]);
      }
      // What was written down at the deployment is history and stays.
      expect(first.scoredOn).toBe(A);
      // Choosing and swapping place or close nothing: only the position opened above was ever there.
      expect(engine.state.positions).toHaveLength(0);
      expect(engine.state.history).toHaveLength(holds ? 1 : 0);
      if (!holds) expect(engine.state.balance).toBe(money);
    }

    // The runs covered every range, both outcomes, open positions, and cases where the score of the
    // deployment (made on the earlier prices) would have decided otherwise.
    expect(runs).toBeGreaterThanOrEqual(12);
    expect(withPosition).toBeGreaterThanOrEqual(4);
    expect(seen.positive.swapped).toBeGreaterThan(0);
    expect(seen.positive.kept).toBeGreaterThan(0);
    expect(seen.negative.swapped).toBeGreaterThan(0);
    expect(seen.none.swapped).toBeGreaterThan(0);
    expect(oldScoreWouldDiffer).toBeGreaterThan(0);
  }, 180_000);

  it('applies the margin the same way to a score the lab hands over: above zero, at zero and below zero', () => {
    const lab = new Lab(3, CFG);
    lab.setData(prices(77), 'real', 'broker', 'broker');
    for (let k = 0; k < 150; k++) lab.step();
    const real = usableBoard(lab.hof(), { ...lab.stats });
    expect(real.length).toBeGreaterThanOrEqual(2);
    const stats: LabStats = { ...lab.stats };
    // Two of the lab's own results, with only the score set by hand.
    const strategy = (score: number): Evaluation => ({ ...real[0], score });
    const candidate = (score: number): Evaluation => ({ ...real[1], score });

    const cases: { score: number; turnedDown: number; let_in: number }[] = [
      { score: 2, turnedDown: 2.59, let_in: 2.6 },
      { score: 0, turnedDown: 0.09, let_in: 0.1 },
      // Below zero the rule of before set the bar at −0.025, so it let the first candidate in.
      { score: -0.1, turnedDown: 0.02, let_in: 0.03 },
      { score: -1, turnedDown: Number.NaN, let_in: 0.01 },
    ];
    for (const c of cases) {
      for (const offered of [c.turnedDown, c.let_in]) {
        if (Number.isNaN(offered)) continue;
        const { ap, m } = setup({ universe: PAIRS });
        ap.sync(usableBoard([strategy(5)], stats));
        expect(trading(ap)).toEqual([real[0].id]);
        m.t += 11 * 60_000;
        ap.sync(usableBoard([candidate(offered)], stats), Infinity, usableBoard([strategy(c.score)], stats));
        expect(offered >= toBeat(c.score)).toBe(offered === c.let_in);
        expect(trading(ap)).toEqual([offered === c.let_in ? real[1].id : real[0].id]);
      }
    }
    // The one case where the two rules part for a candidate the lab can offer (a score above zero).
    expect(0.02 >= toBeatBefore(-0.1)).toBe(true);
    expect(0.02 >= toBeat(-0.1)).toBe(false);
    // A score from other prices is never handed over at all.
    expect(usableBoard([strategy(9)], { ...stats, dataVersion: stats.dataVersion + 1 })).toEqual([]);
    expect(usableBoard([strategy(9)], { ...stats, retest: 1 })).toEqual([]);
    expect(usableBoard([strategy(9)], { ...stats, provisional: true })).toEqual([]);
  }, 60_000);
});

describe('the broker is only asked for prices', () => {
  let market: CTraderMarket | null = null;
  afterEach(() => {
    market?.stop();
    market = null;
  });

  it('sends sign-in, symbol, price and history requests and nothing else, also through a refresh of the history', async () => {
    const fake = new FakeCtrader();
    const m = await CTraderMarket.create({ clientId: 'id', clientSecret: 'secret', tokens: { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 0 }, url: 'ws://127.0.0.1:1', wsFactory: fake.factory, h1Bars: 400, m1Bars: 200, historyGapMs: 0 });
    market = m;
    await m.loadResearch(4000);
    const data = chooseLabData({ tf: 'H1', universe: INSTRUMENTS.map((i) => i.symbol), mid: m.mid, market: m, ctrader: m, files: () => ({ datasets: [], names: [] }) });
    expect(data.provisional).toBe(false);
    expect(data.datasets).toHaveLength(INSTRUMENTS.length);
    await m.loadResearch(4000); // the daily refresh

    const asksOnly = [PT.APP_AUTH_REQ, PT.ACCOUNT_LIST_REQ, PT.ACCOUNT_AUTH_REQ, PT.REFRESH_TOKEN_REQ, PT.SYMBOLS_LIST_REQ, PT.SYMBOL_BY_ID_REQ, PT.SUBSCRIBE_SPOTS_REQ, PT.TRENDBARS_REQ];
    const sent = [...new Set(fake.received.map((r) => r.payloadType))].filter((t) => t !== PT.HEARTBEAT);
    expect(sent).toEqual(expect.arrayContaining([PT.APP_AUTH_REQ, PT.ACCOUNT_AUTH_REQ, PT.SYMBOLS_LIST_REQ, PT.SUBSCRIBE_SPOTS_REQ, PT.TRENDBARS_REQ]));
    for (const t of sent) expect(asksOnly).toContain(t);
    // These are all the requests the code can name: there is no message for an order among them.
    const requests = Object.entries(PT).filter(([name]) => name.endsWith('_REQ'));
    expect(requests.map(([, t]) => t).sort()).toEqual([...asksOnly].sort());
    expect(Object.keys(PT).filter((name) => /ORDER|POSITION|DEAL|EXECUTION|TRADE(?!R)/.test(name))).toEqual([]);
    // The fake's account is a demo account, as the bot requires.
    expect(fake.accounts.every((a) => a.isLive === false)).toBe(true);
  }, 30_000);
});

/**
 * The gap this check of the three changes found, now closed (see tests/swapPlacement.test.ts).
 *
 * The autopilot benched the weakest strategy for the best candidate and only then tried to
 * deploy that candidate. When the candidate could not be deployed (it was the same bet as
 * another strategy that trades, or its family was full), the place stayed open and the next
 * round filled it with a rule that was never compared with the strategy that left.
 *
 * These two were written as `it.fails` while the gap was open, and are ordinary tests since.
 */
describe('a strategy does not make room for a candidate that cannot take its place', () => {
  const A = 'history H1 · broker | 16 | 287984 | 2026-11-30T20:00:00.000Z | aaaa';
  const base: Genome = normalize({ strategy: 'donchian', params: { period: 20 }, slAtr: 1.5, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });
  const ema = normalize({ ...base, strategy: 'ema-cross', params: { fast: 10, slow: 50 } });
  const macd = normalize({ ...base, strategy: 'macd-cross', params: { fast: 8, slow: 30, signal: 9 } });
  const scoreOf = (g: Genome, score: number): Evaluation => {
    const s = segmentStats(Array.from({ length: 40 }, (_, i) => (i % 3 ? 1 : -1)));
    return { id: genomeId(g), genome: g, desc: 'x', train: s, val: s, hold: s, fitness: 2, score, breadth: 1, breadthN: 4, validated: true, robust: true, at: 0, dataVersion: 1, dataId: A };
  };

  it('when the candidate is the same bet as another strategy that trades', () => {
    const twin = normalize({ ...ema, params: { fast: 10, slow: 52 } });
    expect(similarSignal(ema, twin)).toBe(true);
    const { ap, m } = setup({ maxDeployments: 2 });
    ap.sync([scoreOf(ema, 5), scoreOf(base, 3)]);
    const scored = [scoreOf(ema, 5), scoreOf(base, 3)];
    for (let k = 0; k < 2; k++) {
      m.t += 11 * 60_000;
      ap.sync([scoreOf(twin, 9), scoreOf(macd, 0.5)], Infinity, scored);
    }
    // The strategy that scores 3 still trades. Not a rule that scores 0.5, and no place is left open.
    expect(trading(ap)).not.toContain(genomeId(macd));
    expect(trading(ap)).toEqual([genomeId(ema), genomeId(base)]);
    expect(ap.state.retired).toEqual([]);
  });

  it('when the family of the candidate is full', () => {
    const slow = normalize({ ...ema, params: { fast: 30, slow: 150 } });
    const third = normalize({ ...ema, params: { fast: 5, slow: 100 } });
    const { ap, m } = setup({ maxDeployments: 3 });
    ap.sync([scoreOf(ema, 5), scoreOf(base, 3)]);
    ap.sync([scoreOf(slow, 4)]);
    expect(trading(ap)).toHaveLength(3);
    const scored = [scoreOf(ema, 5), scoreOf(slow, 4), scoreOf(base, 3)];
    for (let k = 0; k < 2; k++) {
      m.t += 11 * 60_000;
      ap.sync([scoreOf(third, 9), scoreOf(macd, 0.5)], Infinity, scored);
    }
    expect(trading(ap)).not.toContain(genomeId(macd));
    expect(trading(ap)).toEqual([genomeId(ema), genomeId(base), genomeId(slow)]);
    expect(ap.state.retired).toEqual([]);
  });
});

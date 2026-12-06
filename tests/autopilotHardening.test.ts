import { describe, expect, it } from 'vitest';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, TradingEngine, type ClosedTrade } from '../src/core/account';
import { Autopilot, clearlyBetter, emptyLive, freshAutopilotState, parseAutopilotState, type AutopilotConfig, type AutopilotDeps, type AutopilotState, type Deployment, type Lesson } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { settingsIdentity } from '../src/core/dataId';
import { ALL_SESSIONS, genomeId, normalize, type Genome } from '../src/core/genome';
import { cautiousSqn, DEFAULT_LAB, gateMisses, gates, Lab, scoreGenome, scoreSettings, segmentStats, usableBoard, validateLessonOnHistory, type Dataset, type Evaluation, type LessonCheck } from '../src/core/lab';
import { createLabHost, type LabOut } from '../src/core/labHost';
import { Rng } from '../src/core/rng';
import { FakeMarket } from './helpers';

/**
 * Four things the autopilot must not do: take a missing score for a bad one, take an old check
 * of a lesson for evidence of now, hold a strategy against a promise made with other costs, and
 * forget what a strategy did before.
 */

const H = 3_600_000;
const DAY = 24 * H;
const A = 'A | 4 | 100 | now | aaaa';
const B = 'A | 4 | 100 | now | bbbb';
const rule = (strategy: string, params: Record<string, number>, over: Partial<Genome> = {}): Genome =>
  normalize({ strategy, params, slAtr: 1.5, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0, ...over });
const donchian = rule('donchian', { period: 20 });
const ema = rule('ema-cross', { fast: 10, slow: 50 });
const macd = rule('macd-cross', { fast: 8, slow: 30, signal: 9 });
const rsi = rule('rsi-revert', { period: 14, lower: 30, upper: 70 });

function scoreOf(g: Genome, score: number, over: Partial<Evaluation> = {}): Evaluation {
  const s = segmentStats(Array.from({ length: 40 }, (_, i) => (i % 3 ? 1 : -1)));
  return { id: genomeId(g), genome: g, desc: 'x', train: s, val: s, hold: s, fitness: 2, score, breadth: 1, breadthN: 4, validated: true, robust: true, at: 0, dataVersion: 1, dataId: A, ...over };
}
/** A strategy with too few validation trades for a score. */
const without = (g: Genome, trades = 37, over: Partial<Evaluation> = {}) =>
  scoreOf(g, -Infinity, { val: { ...segmentStats([1, -1]), n: trades }, validated: false, robust: false, ...over });

function setup(config: Partial<AutopilotConfig> = {}, deps: Partial<AutopilotDeps> = {}, state?: AutopilotState) {
  const m = new FakeMarket();
  const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD), m);
  engine.onTick();
  const logs: string[] = [];
  const ap = new Autopilot(state ?? freshAutopilotState({ enabled: true, universe: ['EURUSD'], tf: 'H1', maxDeployments: 1, ...config }), {
    engine,
    series: () => [],
    quote: m.quote,
    mid: m.mid,
    now: m.now,
    validate: async () => ({ ok: true, detail: 'ok' }),
    log: (x) => logs.push(x),
    ...deps,
  });
  engine.on((e) => {
    if (e.type === 'close') ap.onClose(e.trade);
  });
  return { ap, m, engine, logs };
}
const trading = (ap: Autopilot) => ap.liveDeployments().map((d) => d.id);
const ids = (...gs: Genome[]) => gs.map(genomeId);
const saved = (ap: Autopilot) => parseAutopilotState(JSON.parse(JSON.stringify(ap.state)))!;

/** Made-up hourly prices that move in long runs. */
function prices(seed: number, bars = 2400): Dataset[] {
  return ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD'].map((symbol, k) => {
    const rng = new Rng(seed * 100 + k);
    const candles: Candle[] = [];
    let p = symbol.endsWith('JPY') ? 150 : 1.1;
    let drift = 0;
    for (let i = 0; i < bars; i++) {
      if (i % 160 === 0) drift = rng.next() < 0.5 ? -0.0005 : 0.0005;
      const o = p;
      p = o * Math.exp(drift + (rng.next() - 0.5) * 0.004);
      const wick = () => o * rng.next() * 0.0008;
      candles.push({ t: Date.UTC(2026, 0, 5) + i * H, o, h: Math.max(o, p) + wick(), l: Math.min(o, p) - wick(), c: p, v: 1 });
    }
    return { symbol, candles, pip: symbol.endsWith('JPY') ? 0.01 : 0.0001, spreadPips: 1, conv: symbol.startsWith('USD') ? { kind: 'inverse' } : { kind: 'one' } } as Dataset;
  });
}

// ------------------------------------------------------------------ swaps

describe('a rule with too few validation trades for a score', () => {
  it('can\'t be compared on the same measure over those few trades: fewer trades alone make that lower', () => {
    // The same results per trade for both, so neither is better than the other.
    const results = (n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? -0.6 : 1.4));
    const candidate = cautiousSqn(results(96));
    expect(new Set([12, 24, 36, 96].map((n) => segmentStats(results(n)).meanR.toFixed(6)))).toEqual(new Set(['0.400000']));
    // So with that comparison, the candidate would have taken the place of its equal each time.
    for (const trades of [12, 24, 36]) expect([trades, clearlyBetter(candidate, cautiousSqn(results(trades)))]).toEqual([trades, true]);
  });

  it('ranks and picks nothing: such a rule does not reach the leaderboard', () => {
    const lab = new Lab(3, { ...DEFAULT_LAB, popSize: 12, hofSize: 8, score: { minValTrades: 100_000 } });
    lab.setData(prices(77), 'real', 'A', 'A');
    const seen = Array.from({ length: 60 }, () => lab.step()!);
    expect(seen.some((e) => e.val.n >= 40 && e.val.meanR > 0)).toBe(true);
    expect(seen.every((e) => e.score === -Infinity)).toBe(true);
    expect(usableBoard(lab.hof(), lab.stats)).toEqual([]);
  });

  it('is never put to work in a free place, also when a list marks it as passed', () => {
    for (const score of [-Infinity, Infinity, NaN]) {
      const { ap } = setup({ maxDeployments: 3 });
      const odd = scoreOf(donchian, score, { validated: true, robust: true });
      expect([score, ap.eligible([odd])]).toEqual([score, []]);
      ap.sync([odd, scoreOf(ema, 1.2)], Infinity, []);
      expect([score, trading(ap)]).toEqual([score, ids(ema)]);
      expect(ap.whyNot(odd)).not.toBe('');
    }
  });
});

describe('a strategy that has no score now', () => {
  it('finding H1: 2.30 yesterday and 37 trades today is not replaced by a candidate of 0.74', () => {
    const { ap, m, logs } = setup();
    ap.sync([scoreOf(donchian, 2.3)]);
    for (let k = 0; k < 5; k++) {
      m.t += 11 * 60_000;
      ap.sync([scoreOf(ema, 0.74, { dataId: B })], Infinity, [without(donchian, 37, { dataId: B })]);
      expect(trading(ap)).toEqual(ids(donchian));
    }
    expect(ap.state.retired).toEqual([]);
    expect(ap.state.lastSwap).toBe(0);
    expect(logs.filter((l) => l.includes('makes room'))).toEqual([]);
    expect(ap.swapLook).toMatchObject({ swapped: false, reason: '1 strategies on probation have too few trades in history for a fair comparison' });
  });

  it('is never replaced, whatever a candidate scores and however many trades it has, and the reason is given', () => {
    for (const trades of [0, 3, 12, 24, 36, 39]) {
      for (const none of [-Infinity, NaN, null as unknown as number]) {
        const { ap, m, logs } = setup();
        ap.sync([scoreOf(donchian, 2.3)]);
        for (const candidate of [0.1, 3.17, 50, 1e6]) {
          m.t += 11 * 60_000;
          ap.sync([scoreOf(ema, candidate, { dataId: B })], Infinity, [without(donchian, trades, { score: none, dataId: B })]);
          expect([trades, candidate, trading(ap)]).toEqual([trades, candidate, ids(donchian)]);
        }
        // Also when the lab has not looked at it on these prices yet, or only on other ones.
        for (const scored of [[], [scoreOf(donchian, 0.1)]]) {
          m.t += 11 * 60_000;
          ap.sync([scoreOf(ema, 1e6, { dataId: B })], Infinity, scored);
          expect([trading(ap), ap.state.retired, ap.state.lastSwap]).toEqual([ids(donchian), [], 0]);
          expect(ap.swapLook?.reason).toBe('1 strategies on probation have no score on the prices in use yet');
        }
        expect(logs.filter((l) => l.includes('too few trades in history for a fair comparison'))).toHaveLength(1);
      }
    }
  });

  it('is never replaced on the score it was chosen with: not after a restart, and not on other prices', () => {
    const first = setup();
    first.ap.sync([scoreOf(donchian, 0.1)]);
    const again = setup({}, {}, saved(first.ap));
    const other = setup();
    other.ap.sync([scoreOf(donchian, 0.1)]);
    for (const [{ ap, m }, dataId] of [
      [again, A],
      [other, B],
    ] as const) {
      m.t += 11 * 60_000;
      ap.sync([scoreOf(ema, 50, { dataId })]);
      expect(trading(ap)).toEqual(ids(donchian));
    }
    // In the same run and on the same prices that is its score of now.
    first.m.t += 11 * 60_000;
    first.ap.sync([scoreOf(ema, 50)]);
    expect(trading(first.ap)).toEqual(ids(ema));
  });

  it('does not keep the others from being compared, and is not taken for the weakest', () => {
    const { ap, m } = setup({ maxDeployments: 3 });
    ap.sync([scoreOf(donchian, 3), scoreOf(ema, 2), scoreOf(macd, 1)]);
    m.t += 11 * 60_000;
    ap.sync([scoreOf(rsi, 9)], Infinity, [without(donchian, 2), scoreOf(ema, 4), scoreOf(macd, 5)]);
    expect(trading(ap)).toEqual(ids(donchian, macd, rsi)); // ema: the lowest that can be compared
  });

  it('is judged on its score again as soon as it has one', () => {
    const { ap, m } = setup();
    ap.sync([scoreOf(donchian, 9)]);
    m.t += 11 * 60_000;
    ap.sync([scoreOf(ema, 3)], Infinity, [without(donchian)]);
    expect(trading(ap)).toEqual(ids(donchian));
    m.t += 11 * 60_000;
    ap.sync([scoreOf(ema, 3)], Infinity, [scoreOf(donchian, 2)]);
    expect(trading(ap)).toEqual(ids(ema));
  });

  it('keeps an open paper position, with and without a score', () => {
    const { ap, m, engine } = setup();
    ap.sync([scoreOf(donchian, 2)]);
    expect(engine.submit({ symbol: 'EURUSD', side: 'buy', units: 1000, type: 'market', slPips: 30, tpPips: 60 }).ok).toBe(true);
    ap.state.owned[String(engine.state.positions[0].id)] = { dep: genomeId(donchian), ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
    const before = JSON.stringify(engine.state.positions);
    for (const now of [without(donchian), scoreOf(donchian, -9), scoreOf(donchian, 0)]) {
      m.t += 11 * 60_000;
      ap.sync([scoreOf(ema, 50)], Infinity, [now]);
      expect(trading(ap)).toEqual(ids(donchian));
    }
    expect(JSON.stringify(engine.state.positions)).toBe(before);
    expect(engine.state.history).toEqual([]);
    expect(ap.swapLook?.reason).toContain('has an open position');
  });

  it('a score that comes and goes from day to day replaces nothing on its own, with the real lab', () => {
    const CFG = { ...DEFAULT_LAB, popSize: 12, hofSize: 8 };
    const all = prices(77, 3000);
    const at = (back: number): Dataset[] => all.map((d) => ({ ...d, candles: d.candles.slice(600 - back * 24, 3000 - back * 24) }));
    let days = 0;
    let withoutScore = 0;
    let swaps = 0;
    for (let seed = 1; seed <= 5; seed++) {
      // Ask for exactly as many validation trades as the strategy has on the first day.
      const probe = new Lab(seed, CFG);
      probe.setData(at(24), 'real', 'A', 'A');
      for (let k = 0; k < 110; k++) probe.step();
      const pick = usableBoard(probe.hof(), probe.stats)[0];
      if (!pick) continue;
      const lab = new Lab(seed, { ...CFG, score: { minValTrades: pick.val.n, minTrainTrades: 20 } });
      lab.setData(at(24), 'real', 'A', 'A');
      for (let k = 0; k < 110; k++) lab.step();
      const { ap, m } = setup();
      ap.sync([pick], Infinity, []);
      for (let back = 23; back >= 0; back--) {
        lab.setData(at(back), 'real', 'A', 'A');
        lab.watch(ap.liveDeployments().map((d) => d.genome));
        while (lab.stats.retest > 0) lab.step();
        const [d] = ap.liveDeployments();
        const own = scoreGenome(d.genome, lab.data(), lab.scoreSettings());
        const board = usableBoard(lab.hof(), lab.stats);
        const best = ap.eligible(board)[0];
        m.t += 11 * 60_000;
        ap.sync(board, Infinity, usableBoard(lab.watched(), lab.stats));
        const swapped = trading(ap)[0] !== d.id;
        expect(swapped).toBe(!!best && Number.isFinite(own.score) && clearlyBetter(best.score, own.score));
        days++;
        if (!Number.isFinite(own.score)) withoutScore++;
        if (swapped) swaps++;
      }
    }
    expect(days).toBeGreaterThan(60);
    expect(withoutScore).toBeGreaterThan(5);
    expect(swaps).toBeGreaterThan(0);
  }, 120_000);
});

describe('what the dashboard can say about swaps and candidates', () => {
  it('gives the reason when nothing is swapped, for every reason there is', () => {
    const reason = (prepare: (s: ReturnType<typeof setup>) => void, board: Evaluation[], scored: Evaluation[], config: Partial<AutopilotConfig> = {}) => {
      const s = setup(config);
      s.ap.sync([scoreOf(donchian, 2), scoreOf(ema, 3)]);
      prepare(s);
      s.m.t += 11 * 60_000;
      s.ap.sync(board, Infinity, scored);
      expect(s.ap.state.retired).toEqual([]);
      expect(s.ap.swapLook).toMatchObject({ at: s.m.t, swapped: false });
      return s.ap.swapLook!.reason;
    };
    const none = () => {};
    expect(reason(none, [], [])).toBe('The leaderboard has no candidate now');
    expect(reason((s) => void (s.ap.state.deployments[0].live.n = 5), [scoreOf(macd, 9)], [scoreOf(donchian, 2)])).toContain('No strategy can make room');
    expect(reason(none, [scoreOf(macd, 9, { dataId: B })], [])).toBe('1 strategies on probation have no score on the prices in use yet');
    expect(reason((s) => void (s.ap.config.maxDeployments = 1), [scoreOf(macd, 9)], [], { maxDeployments: 2 })).toContain('more strategies than places');
    const twin = rule('ema-cross', { fast: 10, slow: 52 });
    expect(reason(none, [scoreOf(twin, 9)], [scoreOf(donchian, 2), scoreOf(ema, 3)], { maxDeployments: 2 })).toContain('No candidate fits');
    expect(reason(none, [scoreOf(macd, 2.59)], [scoreOf(donchian, 2)])).toMatch(/^The best candidate scores 2\.59; it takes 2\.60 to replace Donchian 20 .*\(2\.00\)$/);
  });

  it('keeps what the last swap was, also after a restart', () => {
    const { ap, m } = setup();
    ap.sync([scoreOf(donchian, 1)]);
    expect(ap.state.swapped).toBeUndefined();
    m.t += 11 * 60_000;
    ap.sync([scoreOf(ema, 5)], Infinity, [scoreOf(donchian, 1)]);
    expect(saved(ap).swapped).toEqual({ at: m.t, out: expect.stringContaining('Donchian 20'), in: expect.stringContaining('EMA 10/50'), note: 'Replaced by a stronger candidate (score 5.00 vs 1.00)' });
    expect(ap.swapLook).toMatchObject({ swapped: true });
    expect(ap.state.lastSwap).toBe(m.t);
  });

  it('says why a rule on the leaderboard does not trade', () => {
    const { ap, m } = setup({ maxDeployments: 2 });
    expect(ap.whyNot(scoreOf(ema, 3))).toBe('A place is free: it is among the next to be chosen');
    ap.sync([scoreOf(ema, 3), scoreOf(donchian, 2)]);
    m.t += 11 * 60_000;
    ap.sync([scoreOf(macd, 2.3)], Infinity, [scoreOf(ema, 3), scoreOf(donchian, 2)]);
    expect(ap.whyNot(scoreOf(ema, 3))).toBe('');
    expect(ap.whyNot(scoreOf(rule('ema-cross', { fast: 10, slow: 52 }), 9))).toMatch(/^The same bet as EMA 10\/50/);
    expect(ap.whyNot(scoreOf(macd, 2.3))).toMatch(/^All places are taken: it takes a score of 2\.60 to replace Donchian 20/);
    expect(ap.whyNot(scoreOf(macd, 2.6))).toMatch(/^Its score is high enough to replace Donchian 20 .*, but the rules above it come first$/);
    const poor = segmentStats([1, -1, -1]);
    expect(ap.whyNot(scoreOf(macd, 2.6, { val: poor, validated: false }))).toBe('Not validated: no profit on the validation data; 3 validation trades (needs 40); profit factor 0.50 (needs 1.10)');
    ap.config.mode = 'strict';
    expect(ap.whyNot(scoreOf(macd, 2.6, { hold: poor, robust: false }))).toContain('Strict mode also asks for the last check: no profit on the last part of the data');
    ap.state.blacklist.push(genomeId(macd));
    expect(ap.whyNot(scoreOf(macd, 9))).toBe('Benched before, on its own results');
  });

  it('says the real reason when all places are taken, also right after a swap', () => {
    const { ap, m } = setup();
    ap.sync([scoreOf(donchian, 1)]);
    expect(ap.whyNot(scoreOf(macd, 9))).toBe('All places are taken');
    m.t += 11 * 60_000;
    ap.sync([scoreOf(ema, 5)], Infinity, [scoreOf(donchian, 1)]);
    expect(ap.whyNot(scoreOf(macd, 9))).toBe('All places are taken. At most one strategy is replaced every ten minutes');
    m.t += 11 * 60_000;
    ap.sync([scoreOf(macd, 9)], Infinity, [without(ema, 2)]);
    expect(ap.whyNot(scoreOf(macd, 9))).toBe('All places are taken. 1 strategies on probation have too few trades in history for a fair comparison');
  });

  it('names exactly the checks that a rule did not pass', () => {
    const rng = new Rng(12);
    let validated = 0;
    let robust = 0;
    for (let k = 0; k < 4000; k++) {
      const seg = () => ({ n: Math.floor(rng.next() * 120), meanR: rng.next() - 0.15, sdR: 1, sqn: rng.next() * 5, pf: rng.next() < 0.05 ? NaN : 0.7 + rng.next() * 2, netR: 1, winRate: 0.5 });
      const e = { train: seg(), val: seg(), hold: seg(), breadth: rng.next() < 0.1 ? NaN : rng.next() * 1.4, breadthN: Math.floor(rng.next() * 7) };
      const g = gates(e.train, e.val, e.hold, e.breadth, e.breadthN);
      const missed = gateMisses(e);
      expect(missed.validated.length === 0).toBe(g.validated);
      expect(missed.validated.length + missed.robust.length === 0).toBe(g.robust);
      if (g.validated) validated++;
      if (g.robust) robust++;
    }
    expect(validated).toBeGreaterThan(300);
    expect(robust).toBeGreaterThan(50);
  });
});

// ------------------------------------------------------------------ lessons

describe('lessons and what history says about them now', () => {
  const lesson = (over: Partial<Lesson> = {}): Lesson => ({ id: 'vol:1', key: { f: 'vol', v: 1 }, label: 'normal volatility', n: 10, meanR: -1, restMeanR: 0, t: -2, status: 'active', createdAt: Date.UTC(2026, 10, 20), detail: 'Live: x', ...over });
  function withLesson(l: Lesson, answer: () => Promise<LessonCheck & { on?: string }> | (LessonCheck & { on?: string })) {
    const asked: string[] = [];
    const state = freshAutopilotState({ enabled: true });
    state.lessons.push(l);
    const s = setup({}, { validate: async (x) => (asked.push(x.id), answer()) }, state);
    return { ...s, asked, l: () => s.ap.state.lessons[0] };
  }

  it('are checked again when the prices or settings are others than at the last check, and only then', async () => {
    let on = A;
    const s = withLesson(lesson(), () => ({ ok: true, detail: 'agrees', on }));
    await s.ap.recheckLessons(A); // never checked on known data before
    expect(s.asked).toHaveLength(1);
    expect(s.l()).toMatchObject({ status: 'active', check: { on: A, result: 'confirmed', detail: 'agrees' } });
    await s.ap.recheckLessons(A);
    expect(s.asked).toHaveLength(1);
    on = B;
    await s.ap.recheckLessons(B);
    expect(s.asked).toHaveLength(2);
    expect(s.l().check!.on).toBe(B);
    // Known after a restart as well.
    const again = withLesson(saved(s.ap).lessons[0], () => ({ ok: true, detail: '', on }));
    await again.ap.recheckLessons(B);
    expect(again.asked).toEqual([]);
    await again.ap.recheckLessons(undefined); // scores are being made again: not now
    expect(again.asked).toEqual([]);
  });

  it('stay in force during the check, and go when history disagrees', async () => {
    let answer: (r: LessonCheck & { on?: string }) => void = () => {};
    const s = withLesson(lesson(), () => new Promise((r) => (answer = r)));
    const busy = s.ap.recheckLessons(A);
    expect(s.l().status).toBe('active');
    const second = s.ap.recheckLessons(A); // one check at a time
    answer({ ok: false, refuted: true, detail: 'History disagrees', on: A });
    await Promise.all([busy, second]);
    expect(s.asked).toHaveLength(1);
    expect(s.l()).toMatchObject({ status: 'rejected', check: { result: 'refuted' }, detail: 'Live: x. Checked again: History disagrees' });
    expect(s.logs.at(-1)).toContain('AUTOPILOT drops a lesson: normal volatility');
  });

  it('also go when history can no longer confirm them, just as a new one is not learned then', async () => {
    const s = withLesson(lesson(), () => ({ ok: false, detail: 'History has only 3 such trades', on: A }));
    await s.ap.recheckLessons(A);
    expect(s.l()).toMatchObject({ status: 'rejected', check: { on: A, result: 'unclear' }, detail: 'Live: x. Checked again: History has only 3 such trades' });
    expect(s.logs.at(-1)).toBe('AUTOPILOT drops a lesson: normal volatility. History has only 3 such trades');
    await s.ap.recheckLessons(A);
    expect(s.asked).toHaveLength(1);
    // One that an earlier version kept after such an answer is asked about again.
    const kept = withLesson(lesson({ check: { on: A, at: 1, result: 'unclear', detail: '' } }), () => ({ ok: true, detail: 'agrees', on: A }));
    await kept.ap.recheckLessons(A);
    expect([kept.asked.length, kept.l().check!.result, kept.l().status]).toEqual([1, 'confirmed', 'active']);
  });

  it.each([
    ['there is no real history yet', () => ({ ok: false, detail: 'No real price history' })],
    ['the check fails', () => Promise.reject(new Error('worker gone'))],
  ] as [string, () => Promise<LessonCheck> | LessonCheck][])('stay in force when %s, and are asked again an hour later', async (_name, answer) => {
    const s = withLesson(lesson(), answer);
    await s.ap.recheckLessons(A);
    await s.ap.recheckLessons(A);
    s.m.t += H - 1;
    await s.ap.recheckLessons(A);
    expect(s.asked).toHaveLength(1);
    expect(s.l()).toMatchObject({ status: 'active' });
    expect(s.l().check).toBeUndefined();
    s.m.t += 1;
    await s.ap.recheckLessons(A);
    expect(s.asked).toHaveLength(2);
  });

  it('do not last longer because of a check, and expire without one', async () => {
    const s = withLesson(lesson(), () => ({ ok: true, detail: '', on: A }));
    const created = s.l().createdAt;
    await s.ap.recheckLessons(A);
    expect(s.l().createdAt).toBe(created);
    s.m.t = created + 21 * DAY + 1;
    await s.ap.recheckLessons(undefined);
    expect(s.l().status).toBe('expired');
  });

  it('that expire during a check stay expired', async () => {
    let answer: (r: LessonCheck & { on?: string }) => void = () => {};
    const s = withLesson(lesson(), () => new Promise((r) => (answer = r)));
    const busy = s.ap.recheckLessons(A);
    s.m.t = s.l().createdAt + 22 * DAY;
    await s.ap.recheckLessons(A);
    answer({ ok: false, refuted: true, detail: 'too late', on: A });
    await busy;
    expect(s.l()).toMatchObject({ status: 'expired', detail: 'Live: x' });
    expect(s.logs.filter((l) => l.includes('drops a lesson'))).toEqual([]);
  });

  it('are checked one after another, however often it is asked', async () => {
    const answers: ((r: LessonCheck & { on?: string }) => void)[] = [];
    const s = withLesson(lesson(), () => new Promise((r) => void answers.push(r)));
    s.ap.state.lessons.push(lesson({ id: 'vol:2', key: { f: 'vol', v: 2 } }), lesson({ id: 'trend:false', key: { f: 'trend', v: false } }));
    const rounds = [s.ap.recheckLessons(A), s.ap.recheckLessons(A), s.ap.recheckLessons(A)];
    for (let n = 1; n <= 3; n++) {
      expect(answers).toHaveLength(n);
      void s.ap.recheckLessons(A);
      answers[n - 1]({ ok: true, detail: '', on: A });
      await new Promise((r) => setTimeout(r, 0));
    }
    await Promise.all(rounds);
    expect(s.asked).toEqual(['vol:1', 'vol:2', 'trend:false']);
    expect(s.ap.state.lessons.every((l) => l.check?.on === A)).toBe(true);
  });

  it('about the spread go by paper trades only: history has no spreads', async () => {
    const s = withLesson(lesson({ id: 'spread:true', key: { f: 'spread', v: true } }), () => ({ ok: false, refuted: true, detail: '', on: A }));
    await s.ap.recheckLessons(A);
    expect(s.asked).toEqual([]);
    expect(s.l().status).toBe('active');
  });

  it('whose first check was cut off by a restart are checked after all', async () => {
    for (const [ok, status] of [
      [true, 'active'],
      [false, 'rejected'],
    ] as const) {
      const s = withLesson(lesson({ status: 'pending' }), () => ({ ok, detail: 'd', on: A }));
      await s.ap.recheckLessons(A);
      expect(s.l()).toMatchObject({ status, check: { on: A } });
    }
    for (const [t, status] of [
      [-2, 'active'],
      [-1.6, 'rejected'],
    ] as const) {
      const s = withLesson(lesson({ status: 'pending', id: 'spread:true', key: { f: 'spread', v: true }, t }), () => ({ ok: true, detail: '' }));
      await s.ap.recheckLessons(A);
      expect([s.l().status, s.asked.length]).toEqual([status, 0]);
    }
  });

  it('are dropped or kept as the real lab says, when the commission turns the verdict around', async () => {
    const genomes = [rule('ema-cross', { fast: 5, slow: 20 }), donchian, macd, rule('rsi-revert', { period: 5, lower: 30, upper: 70 })];
    const data = prices(77);
    const verdict = (commissionPerLot: number) => validateLessonOnHistory(genomes, data, scoreSettings({ ...DEFAULT_LAB, commissionPerLot }), (c) => c.vol === 1);
    const costs = [0, 10, 20, 40, 60, 90, 120];
    const agree = costs.find((c) => verdict(c).ok)!;
    const disagree = costs.find((c) => verdict(c).refuted)!;
    expect([verdict(agree).refuted, verdict(disagree).ok]).toEqual([undefined, false]);

    const answers: Extract<LabOut, { type: 'validated' }>[] = [];
    let dataId = '';
    const host = createLabHost((x) => void (x.type === 'progress' ? (dataId = x.stats.dataId) : answers.push(x)), 20);
    host({ type: 'init', seed: 1, commission: agree, hof: [], stats: {}, blacklist: [] });
    host({ type: 'data', datasets: data, kind: 'real', label: 'A', source: 'A' });
    const state = freshAutopilotState({ enabled: true });
    state.lessons.push(lesson());
    let req = 0;
    const { ap } = setup({}, { validate: async (l) => (host({ type: 'validate', req: ++req, lesson: l, genomes }), answers.at(-1)!) }, state);
    await ap.recheckLessons(dataId);
    expect(ap.state.lessons[0]).toMatchObject({ status: 'active', check: { on: dataId, result: 'confirmed' } });
    host({ type: 'settings', commission: disagree });
    expect(dataId).not.toBe(ap.state.lessons[0].check!.on);
    await ap.recheckLessons(dataId);
    expect(ap.state.lessons[0]).toMatchObject({ status: 'rejected', check: { on: dataId, result: 'refuted' } });
  });
});

// ------------------------------------------------------------------ expectations

describe('what history promised, what it says now, and what the paper account shows', () => {
  const S1 = 'settings 1';
  const S2 = 'settings 2';
  /** One closed paper trade of a strategy. */
  function one(ap: Autopilot, d: Deployment, r: number, k: number): void {
    const id = 5000 + 1000 * k + ap.state.journal.length;
    ap.state.owned[String(id)] = { dep: d.id, ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
    ap.onClose({ positionId: id, symbol: 'EURUSD', side: 'buy', openTime: 0, closeTime: 1, r, net: r * 10, reason: 'sl' } as ClosedTrade);
  }
  /** Closed paper trades of a strategy, `r` each, with some spread so their mean means something. */
  function trades(ap: Autopilot, d: Deployment, n: number, r: number): void {
    for (let k = 0; k < n; k++) one(ap, d, r + (k % 2 ? 0.3 : -0.3), k);
  }
  function active(settings: () => string | undefined, promise = 0.4) {
    const s = setup({}, { settings });
    s.ap.sync([scoreOf(donchian, 5)]);
    const d = s.ap.state.deployments[0];
    d.expected.valMeanR = promise;
    d.status = 'active';
    return { ...s, d };
  }
  const withMean = (meanR: number, over: Partial<Evaluation> = {}) => scoreOf(donchian, 5, { val: { ...segmentStats([1, -1]), n: 60, meanR }, ...over });

  it('are three separate things: a new backtest and paper trades never change the promise', () => {
    const { ap, d } = active(() => S1);
    const promise = JSON.stringify([d.expected, d.scoredOn, d.settings]);
    ap.sync([], Infinity, [withMean(0.1)]);
    trades(ap, d, 10, 0.2);
    expect(JSON.stringify([d.expected, d.scoredOn, d.settings])).toBe(promise);
    expect(ap.current(d)!.val.meanR).toBe(0.1);
    expect(d.live.n).toBe(10);
    // What a backtest says now is gone as soon as the lab has no score of now, and is not saved.
    ap.sync([], Infinity, []);
    expect(ap.current(d)).toBeNull();
    expect(JSON.stringify(ap.state)).not.toContain('"meanR":0.1');
  });

  it('go on as before while the settings stay the same, whatever the backtest of now says', () => {
    for (const [r, status] of [
      [0.1, 'probation'],
      [0.4, 'active'],
    ] as const) {
      const { ap, d } = active(() => S1);
      ap.sync([], Infinity, [withMean(r === 0.1 ? 0 : 3)]);
      trades(ap, d, 20, r);
      expect([d.status, d.basis]).toEqual([status, undefined]);
    }
    // The same without any knowledge of settings, as in code that does not pass them.
    const s = setup();
    s.ap.sync([scoreOf(donchian, 5)]);
    const d = s.ap.state.deployments[0];
    d.expected.valMeanR = 0.4;
    d.status = 'active';
    trades(s.ap, d, 20, 0.1);
    expect([d.status, d.basis]).toEqual(['probation', undefined]);
    expect(d.note).toBe('Demoted: live 0.10R is well below its historical 0.40R. Back to small risk');
  });

  it('a strategy is not demoted on a promise of before the costs went up', () => {
    let settings = S1;
    const { ap, d } = active(() => settings);
    trades(ap, d, 15, 0.4);
    settings = S2;
    trades(ap, d, 25, 0.2); // what is left after the higher costs
    expect([d.status, d.basis]).toMatchObject(['active', { settings: S2, valMeanR: null }]);
    // Once the lab has scored it with the new settings, that is the promise. It is kept to it.
    ap.sync([], Infinity, [withMean(0.22)]);
    trades(ap, d, 25, 0.2);
    expect([d.status, d.basis!.valMeanR]).toEqual(['active', 0.22]);
    ap.sync([], Infinity, [withMean(0.01)]); // a later backtest does not move it
    trades(ap, d, 1, 0.2);
    expect(d.basis!.valMeanR).toBe(0.22);
  });

  it('it is still demoted when it falls short of the promise with the new settings', () => {
    let settings = S1;
    const { ap, d } = active(() => settings);
    settings = S2;
    ap.sync([], Infinity, [withMean(0.3)]);
    trades(ap, d, 19, 0.05);
    expect(d.status).toBe('active');
    trades(ap, d, 1, 0.05);
    expect(d.status).toBe('probation');
    expect(d.note).toContain('well below its historical 0.30R');
    expect([d.stage.n, d.basis!.live.n]).toEqual([0, 0]);
  });

  it('trades with other settings do not count against the new promise, also back at the first settings', () => {
    let settings = S1;
    const { ap, d } = active(() => settings);
    trades(ap, d, 19, 0.0);
    settings = S2;
    ap.sync([], Infinity, [withMean(0.3)]);
    trades(ap, d, 5, 0.3);
    expect([d.status, d.basis!.live.n]).toEqual(['active', 5]);
    settings = S1;
    trades(ap, d, 5, 0.4);
    expect(d.status).toBe('active');
    expect(d.basis).toMatchObject({ settings: S1, valMeanR: 0.4, live: { n: 5 } }); // the first promise again
    trades(ap, d, 15, 0.0);
    expect(d.status).toBe('probation');
  });

  it('keeps that comparison through a restart', () => {
    let settings = S1;
    const { ap, d } = active(() => settings);
    settings = S2;
    ap.sync([], Infinity, [withMean(0.3)]);
    trades(ap, d, 12, 0.05);
    const state = saved(ap);
    const again = setup({}, { settings: () => settings }, state);
    const d2 = again.ap.state.deployments[0];
    expect(d2.basis).toEqual(d.basis);
    trades(again.ap, d2, 8, 0.05);
    expect(d2.status).toBe('probation');
  });

  it('holds nothing against a strategy whose settings are not known, or while those of now are not', () => {
    const old = active(() => S1);
    delete old.d.settings; // chosen before this was recorded
    trades(old.ap, old.d, 30, 0.1);
    expect([old.d.status, old.d.basis]).toMatchObject(['active', { settings: S1, valMeanR: null }]);
    const unknown = active(() => undefined);
    trades(unknown.ap, unknown.d, 30, 0.1);
    expect([unknown.d.status, unknown.d.basis]).toEqual(['active', undefined]);
    // A backtest made with other settings than those of now is not taken for one of now.
    let settings = S1;
    const s = active(() => settings);
    s.ap.sync([], Infinity, [withMean(0.5)]);
    settings = S2;
    expect(s.ap.current(s.d)).toBeNull();
    trades(s.ap, s.d, 1, 0.1);
    expect(s.d.basis).toMatchObject({ settings: S2, valMeanR: null });
    // Nor one that rests on too few trades.
    s.ap.sync([], Infinity, [without(donchian, 39)]);
    trades(s.ap, s.d, 1, 0.1);
    expect(s.d.basis!.valMeanR).toBeNull();
  });

  it('protection against bad paper results never depends on any promise', () => {
    for (const settings of [() => S2, () => undefined, undefined]) {
      // Each series reaches one limit only, with its last trade.
      for (const [series, why] of [
        [[-1, -1, -1, 0.4, -1, -1, -1, -1], 'significantly negative'],
        [[3, 3, 3, -0.3, -0.3, -0.3, -0.3, -0.3, -0.3, -0.3], '7 losses in a row'],
        [[6, -3, 6, -3, -3, 0.1, -3, 0.1, -1.5], 'drawdown of 10.3R'],
      ] as const) {
        const s = setup({}, settings ? { settings } : {});
        s.ap.sync([scoreOf(donchian, 5)]);
        const d = s.ap.state.deployments[0];
        d.settings = S1;
        d.expected.valMeanR = -99;
        d.status = 'active';
        series.forEach((r, k) => {
          expect(d.status).toBe('active');
          one(s.ap, d, r, k);
        });
        expect([d.status, d.note]).toEqual(['benched', expect.stringContaining(why)]);
        expect(s.ap.state.blacklist).toEqual(ids(donchian));
      }
    }
  });

  it('a promotion goes by paper trades alone, whatever history promised or says now', () => {
    for (const promise of [-5, 0, 50]) {
      const s = setup({}, { settings: () => S2 });
      s.ap.sync([scoreOf(donchian, 5)]);
      const d = s.ap.state.deployments[0];
      Object.assign(d, { settings: S1, expected: { ...d.expected, valMeanR: promise } });
      s.ap.sync([], Infinity, [withMean(-promise)]);
      trades(s.ap, d, 14, 0.1);
      expect(d.status).toBe('probation');
      trades(s.ap, d, 1, 0.1);
      expect(d.status).toBe('active');
      expect([d.stage.n, d.basis!.live.n]).toEqual([0, 0]);
    }
  });

  it('the lab names its settings apart from its prices', () => {
    const lab = new Lab(1, DEFAULT_LAB);
    const first = lab.stats.settingsId;
    expect(first).toBe(settingsIdentity(scoreSettings(DEFAULT_LAB)));
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    lab.setData(prices(77), 'real', 'A', 'A');
    const { dataId } = lab.stats;
    lab.setData(prices(78), 'real', 'A', 'A');
    expect([lab.stats.settingsId, lab.stats.dataId === dataId]).toEqual([first, false]);
    lab.configure({ commissionPerLot: 7 });
    expect(lab.stats.settingsId).toBe(settingsIdentity(scoreSettings({ ...DEFAULT_LAB, commissionPerLot: 7 })));
    expect(lab.stats.settingsId).not.toBe(first);
  });

  it('a strategy that comes back keeps its earlier paper trades, also after a restart', () => {
    const s = setup();
    s.ap.sync([scoreOf(donchian, 1)]);
    const d = s.ap.state.deployments[0];
    trades(s.ap, d, 4, -0.31);
    const record = JSON.stringify(d.live);
    expect(d.live).toMatchObject({ n: 4, consecLoss: 4 });
    s.m.t += 11 * 60_000;
    s.ap.sync([scoreOf(ema, 9)], Infinity, [scoreOf(donchian, 1)]);
    expect(trading(s.ap)).toEqual(ids(ema));
    const again = setup({}, {}, saved(s.ap));
    again.m.t = s.m.t + 11 * 60_000;
    again.ap.state.retired = []; // only the newest ones are kept there
    again.ap.sync([scoreOf(donchian, 40)], Infinity, [scoreOf(ema, 9)]);
    const back = again.ap.state.deployments[0];
    expect([back.id, JSON.stringify(back.live), back.stage.n]).toEqual([genomeId(donchian), record, 0]);
    // Three more losses make seven in a row.
    trades(again.ap, back, 3, -0.31);
    expect([back.status, back.note]).toEqual(['benched', 'Benched: 7 losses in a row']);
    // On other bars it is another strategy; what it did on these counts again on these.
    const entry = (tf?: 'H1' | 'H4') => ({ ...again.ap.state.journal[0], ...(tf ? { tf } : {}) });
    for (const [on, n] of [['H1', 3], ['H4', 2]] as const) {
      const other = setup({ tf: on });
      // Trades of another strategy never count.
      other.ap.state.journal = [entry('H1'), entry('H1'), entry('H4'), entry(), { ...entry('H1'), dep: genomeId(rsi) }, { ...entry('H4'), dep: genomeId(rsi) }];
      other.ap.sync([scoreOf(donchian, 1)]);
      expect(other.ap.state.deployments[0].live.n).toBe(n);
    }
    // A rule without a past starts with nothing.
    const fresh = setup();
    fresh.ap.sync([scoreOf(rsi, 1)]);
    expect(fresh.ap.state.deployments[0].live).toEqual(emptyLive());
  });
});

// ------------------------------------------------------------------ late entries

describe('a signal whose moment has passed', () => {
  /** A break-out on the last closed bar, with the next bar just begun at `begin`. */
  function breakout(begin: number, up = true): Candle[] {
    const out: Candle[] = [];
    for (let i = 400; i >= 1; i--) {
      const wave = Math.sin(i / 3) * 0.001;
      const c = i === 1 ? (up ? 1.12 : 1.08) : 1.1 + wave;
      const o = i === 1 ? 1.1 : 1.1 + Math.sin((i + 1) / 3) * 0.001;
      out.push({ t: begin - i * H, o, h: Math.max(o, c) + 0.0003, l: Math.min(o, c) - 0.0003, c, v: 1 });
    }
    return [...out, { t: begin, o: 1.1, h: 1.1001, l: 1.0999, c: 1.1, v: 1 }];
  }
  function run(minutesLate: number, punctual: boolean, prepare: (s: ReturnType<typeof setup>) => void = () => {}, genome = donchian, up = true) {
    let series: Candle[] = [];
    const s = setup({}, { series: () => series, ...(punctual ? { punctual } : {}) });
    s.ap.sync([scoreOf(genome, 5)]);
    const begin = s.m.t;
    series = breakout(begin - H, up);
    s.ap.onTick(); // the first look only remembers the bar
    prepare(s);
    series = breakout(begin, up);
    s.m.t = begin + minutesLate * 60_000;
    s.ap.onTick();
    s.ap.onTick(); // the same bar again
    return s;
  }

  it('opens a trade once when the next bar has just begun', () => {
    for (const minutes of [0, 5, 15]) {
      const s = run(minutes, true);
      expect(s.engine.state.positions).toHaveLength(1);
      expect(s.ap.state.counters).toMatchObject({ signals: 1, orders: 1, skipped: 0 });
      // The trade knows on which bars it was made, also once it is closed.
      const { id } = s.engine.state.positions[0];
      expect(s.ap.state.owned[String(id)].tf).toBe('H1');
      s.ap.config.tf = 'H4';
      expect(s.engine.close(id, undefined, 'signal').ok).toBe(true);
      expect(s.ap.state.journal.map((j) => j.tf)).toEqual(['H1']);
    }
  });

  it('opens none later than that, says so, and does not open it on a later look either', () => {
    for (const minutes of [16, 59]) {
      const s = run(minutes, true);
      expect(s.engine.state.positions).toEqual([]);
      expect(s.ap.state.counters).toMatchObject({ signals: 1, orders: 0, skipped: 1 });
      expect(s.logs.filter((l) => l.includes(`the moment to enter was ${minutes} minutes ago`))).toHaveLength(1);
    }
  });

  it('still closes on an opposite signal, however late', () => {
    const exits = rule('donchian', { period: 20 }, { exitOnOpposite: true });
    const s = run(50, true, (x) => {
      expect(x.engine.submit({ symbol: 'EURUSD', side: 'buy', units: 1000, type: 'market', slPips: 300 }).ok).toBe(true);
      x.ap.state.owned[String(x.engine.state.positions[0].id)] = { dep: genomeId(exits), ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
    }, exits, false);
    expect(s.engine.state.positions).toEqual([]);
    expect(s.engine.state.history[0].reason).toBe('signal');
  });

  it('is traded as before where this is not asked for', () => {
    expect(run(50, false).engine.state.positions).toHaveLength(1);
  });

  it('does not open the same trade again after a restart within the bar', () => {
    const s = run(2, true);
    const state = saved(s.ap);
    const series = breakout(s.m.t - 2 * 60_000);
    const again = new Autopilot(state, { engine: s.engine, series: () => series, quote: s.m.quote, mid: s.m.mid, now: s.m.now, validate: async () => ({ ok: true, detail: '' }), log: () => {}, punctual: true });
    for (let k = 0; k < 5; k++) again.onTick();
    expect(s.engine.state.positions).toHaveLength(1);
    expect(again.state.counters.orders).toBe(1);
  });
});

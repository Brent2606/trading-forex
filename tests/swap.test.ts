import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, TradingEngine } from '../src/core/account';
import { Autopilot, freshAutopilotState, parseAutopilotState, type AutopilotConfig } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { ALL_SESSIONS, genomeId, normalize, similarSignal, type Genome } from '../src/core/genome';
import { setLang, tr } from '../src/core/i18n';
import { dataOf, DEFAULT_LAB, evaluateGenome, Lab, segmentStats, usableBoard, type Dataset, type Evaluation } from '../src/core/lab';
import { createLabHost, type LabOut } from '../src/core/labHost';
import { Rng } from '../src/core/rng';
import { FakeMarket } from './helpers';

/**
 * Swapping a strategy on probation for a stronger candidate. A score compares only with a score
 * made on the same data, so the autopilot judges both on the candidate's data and leaves a
 * strategy alone when it has no score there.
 */

const H = 3_600_000;
const PAIRS = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD'];
const CFG = { ...DEFAULT_LAB, popSize: 12, hofSize: 8 };

/** Made-up hourly prices that move in long runs, so the lab finds rules that pass its checks. */
function prices(seed: number, bars = 2400): Dataset[] {
  return PAIRS.map((symbol, k) => {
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
  engine.on((e) => {
    if (e.type === 'close') ap.onClose(e.trade);
  });
  return { ap, m, engine, logs };
}

const base: Genome = normalize({ strategy: 'donchian', params: { period: 20 }, slAtr: 1.5, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });
const old = base;
const candidate = normalize({ ...base, strategy: 'ema-cross', params: { fast: 10, slow: 50 } });
const third = normalize({ ...base, strategy: 'macd-cross', params: { fast: 8, slow: 30, signal: 9 } });
const A = 'history H1 · broker | 16 | 287984 | 2026-11-30T20:00:00.000Z | aaaa';
const B = 'history H1 · broker | 16 | 287984 | 2026-12-01T20:00:00.000Z | bbbb';

/** A score as the lab reports it, on the named data. */
function scoreOf(g: Genome, score: number, dataId: string | undefined, over: Partial<Evaluation> = {}): Evaluation {
  const s = segmentStats(Array.from({ length: 40 }, (_, i) => (i % 3 ? 1 : -1)));
  return { id: genomeId(g), genome: g, desc: 'x', train: s, val: s, hold: s, fitness: 2, score, breadth: 1, breadthN: 4, validated: true, robust: true, at: 0, dataVersion: dataId === B ? 2 : 1, dataId, ...over };
}
const trading = (ap: Autopilot) => ap.liveDeployments().map((d) => d.id);

describe('the data a deployed strategy was scored on', () => {
  it('is kept with the strategy when it is deployed', () => {
    const { ap } = autopilot();
    ap.sync([scoreOf(old, 1, A)]);
    expect(ap.state.deployments[0]).toMatchObject({ id: genomeId(old), scoredOn: A, expected: { score: 1 } });
    // A score that does not name its data is known by its data version only.
    const other = autopilot();
    other.ap.sync([scoreOf(old, 1, undefined, { dataVersion: 7 })]);
    expect(other.ap.state.deployments[0].scoredOn).toBe('data version 7');
    expect(dataOf(scoreOf(old, 1, A))).toBe(A);
  });

  it('survives saving and loading, and a strategy saved before this was recorded simply has none', () => {
    const { ap } = autopilot();
    ap.sync([scoreOf(old, 1, A)]);
    const loaded = parseAutopilotState(JSON.parse(JSON.stringify(ap.state)))!;
    expect(loaded.deployments[0].scoredOn).toBe(A);
    const before = JSON.parse(JSON.stringify(ap.state));
    delete before.deployments[0].scoredOn;
    const legacy = parseAutopilotState(before)!;
    expect(legacy.deployments).toHaveLength(1);
    expect(legacy.deployments[0].scoredOn).toBeUndefined();
    expect(legacy.deployments[0].expected.score).toBe(1);
  });
});

describe('a candidate on other prices than the strategy on probation', () => {
  it('is not compared with the old score: no swap without a score on the same prices', () => {
    // On the code before, 3 against the old 1 was a swap, although the old one scores 5 on the prices of now.
    const { ap, logs, m } = autopilot();
    ap.sync([scoreOf(old, 1, A)]);
    ap.sync([scoreOf(candidate, 3, B)]);
    expect(trading(ap)).toEqual([genomeId(old)]);
    expect(ap.state.deployments[0].status).toBe('probation');
    // Also not much later, and however strong the candidate looks.
    m.t += 60 * 60_000;
    ap.sync([scoreOf(candidate, 99, B)]);
    expect(trading(ap)).toEqual([genomeId(old)]);
    expect(ap.state.lastSwap).toBe(0);
    // The log says once why nothing happens.
    expect(logs.filter((x) => /holds back a swap/.test(x))).toEqual(['AUTOPILOT holds back a swap: 1 strategies on probation have no score on the prices in use yet']);
  });

  it('is compared with the score the strategy has on those same prices', () => {
    // The old one was deployed at 1 on prices A; on prices B it scores 5. A candidate of 3 on B is weaker.
    const keep = autopilot();
    keep.ap.sync([scoreOf(old, 1, A)]);
    keep.ap.sync([scoreOf(candidate, 3, B)], Infinity, [scoreOf(old, 5, B)]);
    expect(trading(keep.ap)).toEqual([genomeId(old)]);
    // The other way round: deployed at 9 on prices A, 0.5 on prices B. The candidate of 3 on B is stronger.
    const swap = autopilot();
    swap.ap.sync([scoreOf(old, 9, A)]);
    swap.ap.sync([scoreOf(candidate, 3, B)], Infinity, [scoreOf(old, 0.5, B)]);
    expect(trading(swap.ap)).toEqual([genomeId(candidate)]);
    expect(swap.ap.state.retired[0]).toMatchObject({ id: genomeId(old), status: 'benched', note: 'Replaced by a stronger candidate (score 3.00 vs 0.50)' });
    // The newcomer is on record with the prices it was scored on.
    expect(swap.ap.state.deployments[0]).toMatchObject({ scoredOn: B, expected: { score: 3 } });
    expect(swap.ap.state.blacklist).toEqual([]);
  });

  it('needs to be clearly stronger on those prices, as before', () => {
    const { ap } = autopilot();
    ap.sync([scoreOf(old, 9, A)]);
    ap.sync([scoreOf(candidate, 2.5, B)], Infinity, [scoreOf(old, 2, B)]); // 2 × 1.25 + 0.1 = 2.6
    expect(trading(ap)).toEqual([genomeId(old)]);
    ap.sync([scoreOf(candidate, 2.6, B)], Infinity, [scoreOf(old, 2, B)]);
    expect(trading(ap)).toEqual([genomeId(candidate)]);
  });

  it('ignores a score of the strategy on yet other prices', () => {
    const { ap } = autopilot();
    ap.sync([scoreOf(old, 9, A)]);
    const elsewhere = 'files | 16 | 275135 | 2026-11-27T22:00:00.000Z | cccc';
    ap.sync([scoreOf(candidate, 3, B)], Infinity, [scoreOf(old, 0.5, elsewhere), scoreOf(old, 0.5, A)]);
    expect(trading(ap)).toEqual([genomeId(old)]);
  });

  it('replaces the strategy that is weakest on those prices, not the one that was weakest when deployed', () => {
    const { ap } = autopilot({ maxDeployments: 2 });
    ap.sync([scoreOf(old, 1, A), scoreOf(third, 9, A)]);
    expect(trading(ap).sort()).toEqual([genomeId(old), genomeId(third)].sort());
    // On prices B it is the other way round: the one deployed at 9 scores 0.4, the one at 1 scores 6.
    ap.sync([scoreOf(candidate, 3, B)], Infinity, [scoreOf(old, 6, B), scoreOf(third, 0.4, B)]);
    expect(trading(ap).sort()).toEqual([genomeId(old), genomeId(candidate)].sort());
  });

  it('judges only the strategies it can compare when some have no score on those prices', () => {
    const { ap } = autopilot({ maxDeployments: 2 });
    ap.sync([scoreOf(old, 1, A), scoreOf(third, 9, A)]);
    // Only one of the two has a score on prices B, and it is stronger than the candidate.
    ap.sync([scoreOf(candidate, 3, B)], Infinity, [scoreOf(third, 8, B)]);
    expect(trading(ap).sort()).toEqual([genomeId(old), genomeId(third)].sort());
    // The one without a score is not swapped out on its old 1, however weak that looks.
    ap.sync([scoreOf(candidate, 3, B)], Infinity, [scoreOf(third, 8, B)]);
    expect(trading(ap)).toContain(genomeId(old));
  });

  it('never swaps out a strategy because it gets no score on those prices: that says nothing against it', () => {
    const { ap, m } = autopilot();
    ap.sync([scoreOf(old, 9, A)]);
    for (const offered of [0.3, 9, 500]) {
      m.t += 11 * 60_000;
      ap.sync([scoreOf(candidate, offered, B)], Infinity, [scoreOf(old, -Infinity, B, { validated: false, robust: false })]);
      expect(trading(ap)).toEqual([genomeId(old)]);
    }
    expect(ap.state.retired).toEqual([]);
  });
});

describe('a strategy deployed before its data was recorded', () => {
  function legacy() {
    const s = autopilot();
    s.ap.sync([scoreOf(old, 1, A)]);
    delete s.ap.state.deployments[0].scoredOn; // as it comes out of a state file of the version before
    return s;
  }

  it('is not swapped on its old score, whatever the candidate scores', () => {
    const { ap, m } = legacy();
    ap.sync([scoreOf(candidate, 50, B)]);
    m.t += 60 * 60_000;
    ap.sync([scoreOf(candidate, 50, A)]); // not even on the prices it may once have been scored on
    expect(trading(ap)).toEqual([genomeId(old)]);
  });

  it('is judged again as soon as the lab has scored it on the prices in use', () => {
    const { ap } = legacy();
    ap.sync([scoreOf(candidate, 3, B)], Infinity, [scoreOf(old, 4, B)]);
    expect(trading(ap)).toEqual([genomeId(old)]); // 4 on the same prices: the candidate is not stronger
    ap.sync([scoreOf(candidate, 6, B)], Infinity, [scoreOf(old, 4, B)]);
    expect(trading(ap)).toEqual([genomeId(candidate)]);
  });
});

describe('a strategy that was deployed by an earlier run of the bot', () => {
  /** The bot stops and starts again: the strategy comes back from the saved state. */
  function restarted() {
    const first = autopilot();
    first.ap.sync([scoreOf(old, 1, A)]);
    const again = autopilot();
    again.ap.state = parseAutopilotState(JSON.parse(JSON.stringify(first.ap.state)))!;
    again.ap.state.config.maxDeployments = 1;
    return again;
  }

  it('is not swapped on the score of that run, not even when the data has the same identity', () => {
    // The same prices, but the lab of the earlier run may have counted other costs.
    const { ap, m, logs } = restarted();
    expect(ap.state.deployments[0].scoredOn).toBe(A);
    ap.sync([scoreOf(candidate, 50, A)]);
    m.t += 60 * 60_000;
    ap.sync([scoreOf(candidate, 50, A)]);
    expect(trading(ap)).toEqual([genomeId(old)]);
    expect(logs.filter((x) => /holds back a swap/.test(x))).toHaveLength(1);
  });

  it('is compared on the score the running lab gives it', () => {
    const { ap } = restarted();
    ap.sync([scoreOf(candidate, 3, A)], Infinity, [scoreOf(old, 2.5, A)]);
    expect(trading(ap)).toEqual([genomeId(old)]); // 2.5 now, not the 1 of the earlier run: no swap
    ap.sync([scoreOf(candidate, 3.3, A)], Infinity, [scoreOf(old, 2.5, A)]);
    expect(trading(ap)).toEqual([genomeId(candidate)]);
  });
});

describe('what stays as it was', () => {
  it('swaps on the score it was deployed with while the prices are still the same', () => {
    const { ap } = autopilot();
    ap.sync([scoreOf(old, 1, A)]);
    ap.sync([scoreOf(candidate, 1.1, A)]);
    expect(trading(ap)).toEqual([genomeId(old)]); // not clearly better
    ap.sync([scoreOf(candidate, 3, A)]);
    expect(trading(ap)).toEqual([genomeId(candidate)]);
    expect(ap.state.retired[0].note).toBe('Replaced by a stronger candidate (score 3.00 vs 1.00)');
  });

  it('swaps at most once every ten minutes', () => {
    const { ap, m } = autopilot();
    ap.sync([scoreOf(old, 1, A)]);
    ap.sync([scoreOf(candidate, 3, B)], Infinity, [scoreOf(old, 0.5, B)]);
    expect(trading(ap)).toEqual([genomeId(candidate)]);
    ap.sync([scoreOf(third, 9, B)], Infinity, [scoreOf(candidate, 3, B)]);
    expect(trading(ap)).toEqual([genomeId(candidate)]); // within ten minutes
    m.t += 11 * 60_000;
    ap.sync([scoreOf(third, 9, B)], Infinity, [scoreOf(candidate, 3, B)]);
    expect(trading(ap)).toEqual([genomeId(third)]);
  });

  it('never swaps out a strategy that has traded five times or is active', () => {
    const { ap } = autopilot();
    ap.sync([scoreOf(old, 9, A)]);
    const d = ap.state.deployments[0];
    d.live.n = 5;
    ap.sync([scoreOf(candidate, 3, B)], Infinity, [scoreOf(old, 0.1, B)]);
    expect(trading(ap)).toEqual([genomeId(old)]);
    d.live.n = 0;
    d.status = 'active';
    ap.sync([scoreOf(candidate, 3, B)], Infinity, [scoreOf(old, 0.1, B)]);
    expect(trading(ap)).toEqual([genomeId(old)]);
  });

  it('fills a free slot as before, whatever prices the others were scored on', () => {
    const { ap } = autopilot({ maxDeployments: 2 });
    ap.sync([scoreOf(old, 1, A)]);
    ap.sync([scoreOf(candidate, 0.2, B)]);
    expect(trading(ap).sort()).toEqual([genomeId(old), genomeId(candidate)].sort());
    expect(ap.state.deployments.map((d) => d.scoredOn)).toEqual([A, B]);
  });
});

describe('open paper positions', () => {
  it('keeps a strategy with an open position, and its position, until that position is closed', () => {
    const { ap, engine, m } = autopilot();
    ap.sync([scoreOf(old, 9, A)]);
    const d = ap.state.deployments[0];
    const opened = engine.submit({ symbol: 'EURUSD', side: 'buy', units: 1000, type: 'market', slPips: 30, tpPips: 60 });
    expect(opened.ok).toBe(true);
    const position = engine.state.positions[0];
    ap.state.owned[String(position.id)] = { dep: d.id, ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
    const before = JSON.stringify(position);

    // A far stronger candidate on the same prices: still no swap while the position is open.
    for (let k = 0; k < 3; k++) {
      m.t += 11 * 60_000;
      ap.sync([scoreOf(candidate, 50, B)], Infinity, [scoreOf(old, 0.1, B)]);
    }
    expect(trading(ap)).toEqual([genomeId(old)]);
    expect(d.status).toBe('probation');
    expect(engine.state.positions).toHaveLength(1);
    expect(JSON.stringify(engine.state.positions[0])).toBe(before); // untouched: same stop, target and size
    expect(engine.state.history).toHaveLength(0);

    // Only after the position was closed in the normal way can the strategy make room.
    expect(engine.close(position.id).ok).toBe(true);
    m.t += 11 * 60_000;
    ap.sync([scoreOf(candidate, 50, B)], Infinity, [scoreOf(old, 0.1, B)]);
    expect(trading(ap)).toEqual([genomeId(candidate)]);
    expect(engine.state.positions).toHaveLength(0);
    expect(engine.state.history).toHaveLength(1);
  });

  it('closes nothing when a swap is held back', () => {
    const { ap, engine } = autopilot({ maxDeployments: 2 });
    ap.sync([scoreOf(old, 1, A), scoreOf(third, 2, A)]);
    engine.submit({ symbol: 'EURUSD', side: 'sell', units: 2000, type: 'market', slPips: 25, tpPips: 50 });
    ap.state.owned[String(engine.state.positions[0].id)] = { dep: genomeId(third), ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
    ap.sync([scoreOf(candidate, 9, B)]); // nothing to compare with on prices B
    expect(trading(ap).sort()).toEqual([genomeId(old), genomeId(third)].sort());
    expect(engine.state.positions).toHaveLength(1);
    expect(engine.state.history).toHaveLength(0);
  });
});

describe('the Dutch text of the new messages', () => {
  afterEach(() => setLang('en'));
  it('is there', () => {
    setLang('nl');
    expect(tr('Replaced by a stronger candidate (score 0.30; this one no longer gets a score on the same prices)')).toBe(
      'Vervangen door een sterkere kandidaat (score 0.30; deze krijgt op dezelfde koersen geen score meer)',
    );
    expect(tr('AUTOPILOT holds back a swap: 8 strategies on probation have no score on the prices in use yet')).toBe(
      'AUTOPILOT wacht met vervangen: 8 strategieën op proef hebben nog geen score op de koersen in gebruik',
    );
    expect(tr('Replaced by a stronger candidate (score 3.00 vs 0.50)')).toBe('Vervangen door een sterkere kandidaat (score 3.00 tegen 0.50)');
  });
});

describe('the lab scores the strategies that trade on the prices in use', () => {
  const steps = (lab: Lab, n: number) => Array.from({ length: n }, () => lab.step()!);
  const ids = (list: readonly Evaluation[]) => list.map((e) => e.id);
  function searched(seed = 3, data = prices(77)): Lab {
    const lab = new Lab(seed, CFG);
    lab.setData(data, 'real', 'broker', 'broker');
    steps(lab, 150);
    expect(lab.hof().length).toBeGreaterThan(1);
    return lab;
  }
  /** A rule the search does not hold: not on the leaderboard and not among the parents. */
  const outsider = normalize({ strategy: 'rsi-revert', params: { period: 14, lower: 30, upper: 70 }, slAtr: 2, tpAtr: 2.5, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });

  it('gives a watched rule a score on the prices in use, also when the search does not hold it', () => {
    const lab = searched();
    const onBoard = lab.hof()[0];
    expect([...ids(lab.hof()), ...ids(lab.parents())]).not.toContain(genomeId(outsider));
    const { tested, generation } = lab.stats;
    lab.watch([onBoard.genome, outsider]);
    // The rule on the leaderboard has its score already; the other one waits for one test.
    expect(lab.watched()).toEqual([onBoard]);
    expect(lab.stats.retest).toBe(1);
    expect(usableBoard(lab.hof(), lab.stats)).toEqual([]); // nothing is chosen while a watched rule waits
    const scored = lab.step()!;
    expect(scored.id).toBe(genomeId(outsider));
    expect(lab.stats.retest).toBe(0);
    expect(ids(lab.watched())).toEqual([onBoard.id, genomeId(outsider)]);
    const fresh = evaluateGenome(outsider, lab.data(), CFG);
    expect([scored.score, scored.fitness, scored.train, scored.val, scored.hold]).toEqual([fresh.score, fresh.fitness, fresh.train, fresh.val, fresh.hold]);
    for (const e of lab.watched()) expect(dataOf(e)).toBe(lab.stats.dataId);
    // It was only measured: not a new attempt, not on the leaderboard, not a parent.
    expect(lab.stats).toMatchObject({ tested, generation });
    expect([...ids(lab.hof()), ...ids(lab.parents())]).not.toContain(genomeId(outsider));
  });

  it('keeps even a strong watched rule off the leaderboard and out of the parents', () => {
    // A leaderboard with room to spare, and a rule another search found on the same prices.
    const cfg = { ...DEFAULT_LAB, popSize: 12, hofSize: 24 };
    const lab = new Lab(3, cfg);
    lab.setData(prices(77), 'real', 'broker', 'broker');
    steps(lab, 150);
    const other = new Lab(11, cfg);
    other.setData(prices(77), 'real', 'broker', 'broker');
    steps(other, 300);
    const board = lab.hof();
    const perFamily = Math.max(2, Math.ceil(cfg.hofSize / 3));
    const strong = other
      .hof()
      .find(
        (e) =>
          e.validated &&
          !board.some((b) => b.id === e.id || similarSignal(b.genome, e.genome)) &&
          !lab.parents().some((x) => x.id === e.id) &&
          board.filter((b) => b.genome.strategy === e.genome.strategy).length < perFamily,
      );
    expect(strong).toBeDefined();
    expect(board.length).toBeLessThan(cfg.hofSize);
    const before = { board: ids(lab.hof()), parents: ids(lab.parents()) };

    lab.watch([strong!.genome]);
    const scored = lab.step()!;
    // Scored as a candidate would be, and good enough for a place: had it been a candidate, it was on the board now.
    expect(scored.id).toBe(strong!.id);
    expect(scored.score).toBe(strong!.score);
    expect(scored.score).toBeGreaterThan(0);
    expect(scored.train.meanR).toBeGreaterThan(0);
    // But it is only measured.
    expect(ids(lab.hof())).toEqual(before.board);
    expect(ids(lab.parents())).toEqual(before.parents);
    expect(ids(lab.saved())).toEqual(before.board);
    expect(ids(lab.watched())).toEqual([strong!.id]);
  });

  it('leaves the search exactly as it is', () => {
    const plain = searched(5);
    const watching = searched(5);
    watching.watch([outsider, watching.hof()[0].genome]);
    const a = steps(plain, 120).map((e) => [e.id, e.score]);
    const b = steps(watching, 121)
      .filter((e) => e.id !== genomeId(outsider))
      .map((e) => [e.id, e.score]);
    expect(b).toEqual(a);
    expect(watching.hof().map((e) => [e.id, e.score])).toEqual(plain.hof().map((e) => [e.id, e.score]));
    expect(watching.stats).toMatchObject({ tested: plain.stats.tested, generation: plain.stats.generation });
  });

  it('voids those scores with every change of prices and makes them again before anything is chosen', () => {
    const lab = searched();
    lab.watch([outsider, lab.hof()[0].genome]);
    lab.step();
    expect(lab.watched()).toHaveLength(2);
    const before = new Map(lab.watched().map((e) => [e.id, e.score]));

    lab.setData(prices(78), 'real', 'broker', 'broker');
    expect(lab.watched()).toEqual([]);
    const waiting = lab.stats.retest;
    let last = '';
    while (lab.stats.retest > 0) {
      expect(usableBoard(lab.hof(), lab.stats)).toEqual([]);
      expect(usableBoard(lab.watched(), lab.stats)).toEqual([]);
      last = lab.step()!.id;
    }
    expect(waiting).toBeGreaterThan(2);
    expect(last).toBe(genomeId(outsider)); // the leaderboard and the parents first, the rule outside the search last
    const now = usableBoard(lab.watched(), lab.stats);
    expect(now).toHaveLength(2);
    for (const e of now) {
      expect(dataOf(e)).toBe(lab.stats.dataId);
      const fresh = evaluateGenome(e.genome, lab.data(), CFG);
      expect([e.score, e.fitness]).toEqual([fresh.score, fresh.fitness]);
    }
    expect(now.some((e) => before.get(e.id) !== e.score)).toBe(true); // the scores did move with the prices
  });

  it('offers no such score on stand-in prices, and stops scoring a rule that is no longer watched', () => {
    const lab = searched();
    lab.watch([outsider]);
    lab.setData(prices(79), 'real', 'files', 'files', true);
    while (lab.stats.retest > 0) lab.step();
    expect(lab.watched()).toHaveLength(1); // scored on the stand-in prices, so the search can go on
    expect(usableBoard(lab.watched(), lab.stats)).toEqual([]); // but it decides nothing
    lab.watch([]);
    expect(lab.watched()).toEqual([]);
    lab.setData(prices(78), 'real', 'broker', 'broker');
    while (lab.stats.retest > 0) expect(lab.step()!.id).not.toBe(genomeId(outsider));
  });

  it('reports them through the lab host, also after the lab was started again', async () => {
    const out: Extract<LabOut, { type: 'progress' }>[] = [];
    const send = createLabHost((m) => void (m.type === 'progress' && out.push(m)), 20);
    const now = () => out[out.length - 1];
    send({ type: 'watch', genomes: [outsider] });
    send({ type: 'init', seed: 4, commission: 3.5, hof: [], stats: {}, blacklist: [] });
    expect(now().watched).toEqual([]);
    expect(now().stats.retest).toBe(1); // the new lab still watches it
    const data = prices(77);
    send({ type: 'data', datasets: data, kind: 'real', label: 'broker', source: 'broker' });
    expect(now().stats.retest).toBe(1);
    expect(usableBoard(now().watched, now().stats)).toEqual([]);
    send({ type: 'watch', genomes: [outsider, candidate] });
    expect(now().stats.retest).toBe(2);
    // Once the lab runs, the scores come with its reports: exactly what a fresh test gives.
    send({ type: 'run', on: true, duty: 1 });
    try {
      await vi.waitFor(() => expect(now().stats.retest).toBe(0), { timeout: 15_000, interval: 20 });
    } finally {
      send({ type: 'run', on: false });
    }
    const reported = usableBoard(now().watched, now().stats);
    expect(reported.map((e) => e.id)).toEqual([genomeId(outsider), genomeId(candidate)]);
    for (const e of reported) {
      expect(dataOf(e)).toBe(now().stats.dataId);
      expect(e.score).toBe(evaluateGenome(e.genome, data, DEFAULT_LAB).score);
    }
  }, 20_000);
});

describe('the bot loop: lab and autopilot through a change of prices', () => {
  /**
   * The margin a candidate has to clear, written out here and not taken from the autopilot: the
   * strategy's score plus 0.10 plus a quarter of the size of that score. A strategy with too
   * few trades for a score goes by its estimate, and without one there is no comparison.
   */
  const clears = (candidate: number, score: number) => Number.isFinite(score) && candidate >= score + 0.25 * Math.abs(score) + 0.1;
  const worth = (e: Evaluation) => (Number.isFinite(e.score) ? e.score : e.estimate!);

  /** One round of the bot (bot/main.ts): tell the lab which strategies trade, then let the autopilot choose. */
  function round(lab: Lab, ap: Autopilot): void {
    lab.watch(ap.liveDeployments().map((d) => d.genome));
    ap.sync(usableBoard(lab.hof(), { ...lab.stats }), Infinity, usableBoard(lab.watched(), { ...lab.stats }));
  }

  it('never swaps during the re-test and afterwards decides as a comparison on the same prices would', () => {
    let swaps = 0;
    let kept = 0;
    let oldRuleDiffers = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const lab = new Lab(seed, CFG);
      lab.setData(prices(77), 'real', 'A', 'A');
      for (let k = 0; k < 150; k++) lab.step();
      const { ap, m } = autopilot({ universe: PAIRS });
      round(lab, ap);
      const first = ap.state.deployments[0];
      if (!first) continue;
      expect(first.scoredOn).toBe(lab.stats.dataId);

      // Other prices: every score is void, also that of the strategy that trades.
      lab.setData(prices(78 + (seed % 3)), 'real', 'B', 'B');
      m.t += 11 * 60_000;
      while (lab.stats.retest > 0) {
        round(lab, ap);
        expect(trading(ap)).toEqual([first.id]);
        lab.step();
      }
      // What a comparison on the same prices says, worked out apart from the autopilot.
      const board = ap.eligible(usableBoard(lab.hof(), lab.stats));
      const best = board.find((e) => !similarSignal(e.genome, first.genome) || first.live.n < 5);
      const onB = evaluateGenome(first.genome, lab.data(), CFG);
      const fair = !!best && clears(best.score, worth(onB));
      const oldRule = !!best && clears(best.score, first.expected.score);
      if (fair !== oldRule) oldRuleDiffers++;

      round(lab, ap);
      if (fair) {
        swaps++;
        expect(trading(ap)).toEqual([best!.id]);
        expect(ap.state.deployments[0].scoredOn).toBe(lab.stats.dataId);
        expect(ap.state.retired[0].id).toBe(first.id);
      } else {
        kept++;
        expect(trading(ap)).toEqual([first.id]);
      }
      // What was written down at the deployment is history and stays.
      expect(first.scoredOn).not.toBe(lab.stats.dataId);
    }
    // The run saw both outcomes, and cases where the rule of before would have decided otherwise.
    expect(swaps).toBeGreaterThan(0);
    expect(kept).toBeGreaterThan(0);
    expect(oldRuleDiffers).toBeGreaterThan(0);
  }, 120_000);

  it('holds every score it uses to the prices in use, through any order of price changes and stand-in prices', () => {
    const sets = [
      { data: prices(77), source: 'broker', standIn: false },
      { data: prices(78), source: 'broker', standIn: false },
      { data: prices(79), source: 'files', standIn: true },
    ];
    const rng = new Rng(42);
    const lab = new Lab(7, CFG);
    lab.setData(sets[0].data, 'real', 'broker', 'broker');
    for (let k = 0; k < 150; k++) lab.step();
    const { ap, m } = autopilot({ universe: PAIRS, maxDeployments: 2 });
    let rounds = 0;
    for (let op = 0; op < 60; op++) {
      if (rng.next() < 0.25) {
        const s = sets[Math.floor(rng.next() * sets.length)];
        lab.setData(s.data, 'real', s.source, s.source, s.standIn);
      }
      for (let k = Math.floor(rng.next() * 15); k >= 0; k--) lab.step();
      m.t += 11 * 60_000;
      const before = trading(ap);
      const usable = usableBoard(lab.hof(), { ...lab.stats });
      const scored = usableBoard(lab.watched(), { ...lab.stats });
      round(lab, ap);
      rounds++;
      // Whatever the autopilot was given was scored on the prices in use.
      for (const e of [...usable, ...scored]) {
        expect(dataOf(e)).toBe(lab.stats.dataId);
        const fresh = evaluateGenome(e.genome, lab.data(), CFG);
        expect(e.score).toBe(fresh.score);
      }
      // On stand-in prices, or while anything waits for a score, nothing changes hands.
      if (lab.stats.provisional || !usable.length) expect(trading(ap)).toEqual(before);
      // A strategy deployed in this round is on record with the prices in use.
      for (const d of ap.liveDeployments()) if (!before.includes(d.id)) expect(d.scoredOn).toBe(lab.stats.dataId);
    }
    expect(rounds).toBe(60);
    expect(ap.state.deployments.length + ap.state.retired.length).toBeGreaterThan(2);
  }, 120_000);
});

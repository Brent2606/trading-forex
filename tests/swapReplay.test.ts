import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, type ClosedTrade } from '../src/core/account';
import { freshAutopilotState, type SwapRecord } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { ALL_SESSIONS, genomeId, normalize, type Genome } from '../src/core/genome';
import { DEFAULT_LAB, scoreSettings, segmentStats, type Dataset, type Evaluation, type LabStats } from '../src/core/lab';
import { Rng } from '../src/core/rng';
import { caseResult, summarize } from '../src/replay/compare';
import { clockBar, gridQuote, PaperRun, type LabView } from '../src/replay/paperRun';
import { PROTOCOL, type ReplayOverrides } from '../src/replay/protocol';
import { EARLIEST, LATEST, replaySeriesProblem, runReplay, type PriceSeries, type ReplayLab, type ReplayObserver, type SyncCall } from '../src/replay/replay';

const H = 3_600_000;
const START = Date.UTC(2025, 0, 6); // Monday 6 January 2025

/** Seeded hourly bars in long runs; `skip` leaves hours out; still (no trade) before bar `flatUntil`. */
function gen(pairs: string[], bars: number, seed: number, skip: (symbol: string, i: number) => boolean = () => false, flatUntil = 0): Record<string, Candle[]> {
  const out: Record<string, Candle[]> = {};
  pairs.forEach((symbol, k) => {
    const rng = new Rng(seed * 100 + k);
    let p = symbol.endsWith('JPY') ? 150 : symbol.startsWith('GBP') ? 1.3 : 1.1;
    let drift = 0;
    const list: Candle[] = [];
    for (let i = 0; i < bars; i++) {
      if (i % 120 === 0) drift = rng.next() < 0.5 ? -0.0004 : 0.0004;
      const o = p;
      p = i < flatUntil ? o : o * Math.exp(drift + (rng.next() - 0.5) * 0.004);
      const wick = () => (i < flatUntil ? 0 : o * rng.next() * 0.0008);
      if (!skip(symbol, i)) list.push({ t: START + i * H, o, h: Math.max(o, p) + wick(), l: Math.min(o, p) - wick(), c: p, v: 1 });
    }
    out[symbol] = list;
  });
  return out;
}

/** Other highs, lows and closes from T0 on; earlier bars and every open stay. */
const alterFrom = (series: PriceSeries, T0: number) =>
  Object.fromEntries(Object.entries(series).map(([s, list]) => [s, list.map((c) => (c.t < T0 ? c : { ...c, h: c.o * 1.004, l: c.o * 0.996, c: c.o * (c.t % (2 * H) ? 1.003 : 0.997) }))]));

const quietStats = { settingsId: 's', dataId: 'd', dataVersion: 1, retest: 0, provisional: false } as LabStats;
const quietLab: LabView = { stats: quietStats, data: () => [], scoreSettings: () => scoreSettings(DEFAULT_LAB) };
const T1 = Date.UTC(2026, 1, 3, 10);
/** Closed bars with a true range of exactly 20 pips each, so ATR(14) is 0.0020 and the slip 0.0004. */
const flat = (n: number) => Array.from({ length: n }, (_, i) => ({ t: T1 - (n - i) * H, o: 1.1, h: 1.101, l: 1.099, c: 1.1, v: 1 }));

/** A run with a 10-pip stop, 20-pip target position opened at T1; close events kept as emitted. */
function eventRun(symbol: string, side: 'buy' | 'sell', bar: Candle, closed: readonly Candle[]) {
  const config = { ...freshAutopilotState().config, enabled: true, universe: [symbol] };
  const run = new PaperRun({ account: DEFAULT_SETTINGS, guard: DEFAULT_GUARD, autopilot: config }, quietLab);
  const closes: ClosedTrade[] = [];
  run.engine.on((e) => void (e.type === 'close' && closes.push(e.trade)));
  const b = clockBar(symbol, bar, closed);
  run.open(T1, [b]);
  expect(run.engine.submit({ symbol, side, units: 10_000, type: 'market', slPips: 10, tpPips: 20 }).ok).toBe(true);
  return { run, closes, b };
}

type Bar = { h: number; l: number; o?: number; c?: number };
/** Hand-computed fills: [what, side, bar at T1, close event or null, closed bars, pair]. */
const FILLS: [string, 'buy' | 'sell', Bar, Partial<ClosedTrade> | null, number?, string?][] = [
  // entry ask 1.10006, stop 1.09906, slip 0.2 × 0.0020: exit max(1.098, 1.09866)
  ['buy stop inside the bar, with ATR slip', 'buy', { h: 1.1005, l: 1.098 }, { entry: 1.10006, exit: 1.09866, reason: 'sl', gross: -14, commission: 0.7, net: -14.7, closeTime: T1 + 30 * 60_000 }],
  ['buy stop without ATR (5 bars): no slip', 'buy', { h: 1.1005, l: 1.098 }, { exit: 1.09906, reason: 'sl', commission: 0.7, net: -10.7 }, 5],
  // entry bid 1.1, stop 1.101: high 1.1015 + 0.6 pips crosses it, fill min(1.10156, 1.1014)
  ['sell stop at the ask, capped at stop plus slip', 'sell', { h: 1.1015, l: 1.0995 }, { exit: 1.1014, reason: 'sl', commission: 0.7, net: -14.7 }],
  // entry bid 1.1, stop 1.101: ask high 1.10114 + 0.00006 = 1.1012 < 1.1014, fill min(1.1012, 1.1014); gross -(1.1012 - 1.1) × 10,000
  ['sell stop at the ask high, between stop and stop plus slip', 'sell', { h: 1.10114, l: 1.0995 }, { entry: 1.1, exit: 1.1012, reason: 'sl', gross: -12, commission: 0.7, net: -12.7 }],
  ['stop first when both are touched', 'buy', { h: 1.103, l: 1.098 }, { reason: 'sl', exit: 1.09866, commission: 0.7, net: -14.7 }],
  ['buy target at the target', 'buy', { h: 1.1025, l: 1.0995 }, { reason: 'tp', exit: 1.10206, gross: 20, net: 19.3 }],
  ['sell target 1.098 reached by the ask low', 'sell', { h: 1.1003, l: 1.0978 }, { reason: 'tp', exit: 1.098, commission: 0.7, net: 19.3 }],
  ['sell target missed by the ask low', 'sell', { h: 1.1003, l: 1.09795 }, null],
  // 1.09906 + 0.00006 and 150.001 + 0.008 miss in floating point, but touch exactly.
  ['sell stop touched exactly by the ask', 'sell', { o: 1.09812, c: 1.09812, h: 1.09906, l: 1.0975 }, { entry: 1.09812, exit: 1.09912, reason: 'sl', gross: -10, net: -10.7 }],
  ['sell stop missed by an off-grid hair: the target fills', 'sell', { o: 1.09812, c: 1.09812, h: 1.09905999999999, l: 1.096 }, { exit: 1.09612, reason: 'tp' }],
  ['USDJPY sell target touched exactly by the ask', 'sell', { o: 150.209, c: 150.209, h: 150.21, l: 150.001 }, { entry: 150.209, exit: 150.009, reason: 'tp' }, 20, 'USDJPY'],
];

describe('intrabar fills through the engine', () => {
  it.each(FILLS)('%s', (_, side, bar, expected, closedBars = 20, symbol = 'EURUSD') => {
    const { run, closes, b } = eventRun(symbol, side, { t: T1, o: 1.1, c: 1.1, ...bar, v: 1 }, flat(closedBars));
    const quote = run.market.quote(symbol);
    run.fill(T1, new Map([[symbol, b]]));
    // The fill quote was shown for that close only.
    expect(run.market.quote(symbol)).toBe(quote);
    run.close(T1, [b]);
    expect(closes).toHaveLength(expected ? 1 : 0);
    expect(run.engine.state.positions).toHaveLength(expected ? 0 : 1);
    if (!expected) return;
    expect(closes[0]).toMatchObject(expected);
    expect(run.trades[0]).toMatchObject({ net: closes[0].net, reason: expected.reason, atEnd: false, openTime: T1 });
  });

  it('fills a gap through the stop at the open of the next bar', () => {
    const { run, closes, b } = eventRun('EURUSD', 'buy', { t: T1, o: 1.1, h: 1.1005, l: 1.0995, c: 1.1, v: 1 }, flat(20));
    run.fill(T1, new Map([['EURUSD', b]]));
    run.close(T1, [b]);
    expect(run.trades).toHaveLength(0);
    run.open(T1 + H, [clockBar('EURUSD', { t: T1 + H, o: 1.095, h: 1.096, l: 1.094, c: 1.095, v: 1 }, [...flat(20), b.bar])]);
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({ exit: 1.095, reason: 'sl', closeTime: T1 + H, gross: -50.6, commission: 0.7, net: -51.3 });
  });
});

// Wide stops and no target: positions last, so some are still open at a deadline.
const g = (strategy: string, params: Record<string, number>): Genome =>
  normalize({ strategy, params, slAtr: 3, tpAtr: 0, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });
const A = g('donchian', { period: 20 });
const B = g('ema-cross', { fast: 10, slow: 50 });
const C = g('macd-cross', { fast: 8, slow: 30, signal: 9 });

/** A lab with a scripted leaderboard, valid on the data in use. */
class ScriptLab implements ReplayLab {
  stats: LabStats = { generation: 1, tested: 1000, bestScore: 1, lastImprovement: 0, dataKind: 'real', dataLabel: '', bars: 0, dataVersion: 1, dataId: 'script-data', settingsId: 'script-settings', lastBar: 0, provisional: false, retest: 0 };
  private datasets: Dataset[] = [];
  private watching: Genome[] = [];
  private looks = 0;
  readonly bans: string[] = [];
  /** Everything the replay asked of this lab that steers it, in order. */
  readonly activity: string[] = [];
  constructor(private readonly board: (look: number) => [Genome, number][]) {}
  private ev(genome: Genome, score: number): Evaluation {
    const s = segmentStats(Array.from({ length: 40 }, (_, i) => (i % 3 ? 1 : -1)));
    return { id: genomeId(genome), genome, desc: genomeId(genome), train: s, val: s, hold: s, fitness: 2, score, breadth: 1, breadthN: 3, validated: true, robust: true, at: 0, dataVersion: 1, dataId: 'script-data' };
  }
  setData(ds: Dataset[]) {
    this.datasets = ds;
    this.stats = { ...this.stats, retest: 3 };
    this.activity.push(`data ${ds.map((d) => d.candles[d.candles.length - 1].t).join(',')}`);
    return false;
  }
  step() {
    this.activity.push(`step ${this.stats.retest}`);
    if (this.stats.retest > 0) this.stats = { ...this.stats, retest: this.stats.retest - 1 };
    return null;
  }
  watch(gs: readonly Genome[]) {
    this.watching = [...gs];
    this.activity.push(`watch ${gs.map(genomeId).join(',')}`);
  }
  hof = () => this.board(this.looks++).map(([x, s]) => this.ev(x, s));
  watched = () => this.watching.map((x) => this.ev(x, 1));
  ban(id: string) {
    this.bans.push(id);
    this.activity.push(`ban ${id}`);
  }
  data = () => this.datasets;
  scoreSettings = () => scoreSettings(DEFAULT_LAB);
}

const script = (look: number): [Genome, number][] => (look < 3 ? [[A, 1]] : look < 60 ? [[B, 5]] : [[C, 50]]);
const PAIRS3 = ['EURUSD', 'GBPUSD', 'USDJPY'];
const SCRIPTED: ReplayOverrides = { lab: { labBars: 300 }, autopilot: { maxDeployments: 1 } };

async function scripted(series: PriceSeries, follow = true) {
  const swapped: (SwapRecord | undefined)[] = [];
  const calls: { T: number; call: SyncCall; args: unknown[] }[] = [];
  const upgrades: string[] = [];
  const runs: { name: string; run: PaperRun; at: number; open: number; history: number; deps: number; status: string }[] = [];
  let main: PaperRun | null = null;
  const observer: ReplayObserver = {
    sync: (T, call) => void calls.push({ T, call, args: [] }),
    log: (run, msg) => {
      if (run === 'main' && msg.startsWith('AUTOPILOT upgrade:')) upgrades.push(msg);
    },
    run: (name, run, at) => {
      runs.push({ name, run, at, open: run.engine.state.positions.length, history: run.engine.state.history.length, deps: run.autopilot.state.deployments.length, status: run.autopilot.state.deployments[0]?.status ?? '' });
      if (name !== 'main') return;
      main = run;
      const sync = run.autopilot.sync.bind(run.autopilot);
      vi.spyOn(run.autopilot, 'sync').mockImplementation((...args) => {
        const before = run.autopilot.state.swapped;
        calls[calls.length - 1].args = args;
        sync(...args);
        if (run.autopilot.state.swapped !== before) swapped.push(run.autopilot.state.swapped);
      });
    },
  };
  const lab = new ScriptLab(script);
  const result = await runReplay(series, { ...SCRIPTED, follow }, { lab: () => lab, observer });
  return { result, swapped, calls, upgrades, runs: runs.filter((r) => r.name !== 'main'), main: main!, lab };
}

describe('swaps through the real autopilot, followed by two fresh accounts', async () => {
  // Still prices until after both swaps (clock 3 and 60): no position then; trends afterwards.
  const series = gen(PAIRS3, 300 + 760, 7, undefined, 380);
  const s = await scripted(series);
  const { swaps } = s.result.main;

  it('records every swap the autopilot makes, as it made it', () => {
    expect(swaps.length).toBeGreaterThanOrEqual(2);
    expect(s.swapped).toHaveLength(swaps.length);
    expect(s.upgrades).toHaveLength(swaps.length);
    swaps.forEach((w, i) => {
      expect(s.swapped[i]).toMatchObject({ at: w.at, out: w.out.desc, in: w.in.desc, note: w.note });
      const call = s.calls.find((c) => c.T === w.at)!;
      expect(call.args).toEqual([call.call.hof, call.call.tested, call.call.watched]);
      const left = call.call.before.find((b) => b.id === w.out.id)!;
      expect(left.trades).toBeLessThan(5);
      expect(left.open).toBe(0);
      expect(w.out.trades).toBe(left.trades);
      expect(w.inScore).toBe(call.call.hof.find((e) => e.id === w.in.id)!.score);
      expect(w.outScore).toBe(call.call.watched.find((e) => e.id === w.out.id)!.score);
    });
    expect(swaps.slice(0, 2).map((w) => [w.out.id, w.in.id])).toEqual([
      [genomeId(A), genomeId(B)],
      [genomeId(B), genomeId(C)],
    ]);
  });

  it('gives each swap two fresh accounts with one probation strategy, and no entry at the swap', () => {
    expect(s.runs).toHaveLength(2 * swaps.length);
    expect(s.result.followUps).toHaveLength(swaps.length);
    swaps.forEach((w, i) => {
      const pair = s.runs.slice(2 * i, 2 * i + 2);
      expect(pair.map((r) => [r.name, r.at, r.run.autopilot.state.deployments[0].id])).toEqual([
        ['out', w.at, w.out.id],
        ['in', w.at, w.in.id],
      ]);
      for (const r of pair) {
        expect(r).toMatchObject({ open: 0, history: 0, deps: 1, status: 'probation' });
        expect(r.run.engine).not.toBe(s.main.engine);
        expect(r.run.market).not.toBe(s.main.market);
        expect(r.run.autopilot.state.retired).toHaveLength(0);
      }
      expect(pair[0].run.engine).not.toBe(pair[1].run.engine);
      const f = s.result.followUps[i];
      for (const x of [f.out, f.in]) {
        expect(x.trades.every((t) => t.openTime > w.at)).toBe(true);
        expect(x).toMatchObject({ complete: true, deadline: w.at + PROTOCOL.followMs, lastSeen: w.at + PROTOCOL.followMs });
        for (const t of x.trades) {
          if (t.atEnd) expect([t.closeTime, t.reason]).toEqual([x.deadline, 'manual']);
          else expect(t.closeTime).toBeLessThan(x.deadline!);
        }
      }
    });
    const all = s.result.followUps.flatMap((f) => [...f.in.trades, ...f.out.trades]);
    expect(all.length).toBeGreaterThan(0);
    expect(all.some((t) => t.atEnd)).toBe(true);
    expect(s.lab.bans).toEqual(s.main.autopilot.state.blacklist);
  });

  it('leaves the main replay as it is without follow-ups', async () => {
    const off = await scripted(series, false);
    expect(off.result.followUps).toHaveLength(0);
    expect(off.runs).toHaveLength(0);
    expect(off.result.main).toEqual(s.result.main);
    expect(s.lab.activity).toContain('step 3');
    expect(s.lab.activity.filter((x) => x.startsWith('watch ')).length).toBeGreaterThanOrEqual(3);
    expect(off.lab.activity).toEqual(s.lab.activity);
  });

  it('closes a window without a deadline bar at the next clock, an absent pair at its last quote', async () => {
    const D = swaps[0].at + PROTOCOL.followMs;
    const gappy = gen(PAIRS3, 300 + 760, 7, (sym, i) => START + i * H === D || (START + i * H === D + H && sym !== 'EURUSD'), 380);
    const r = await scripted(gappy);
    const f = r.result.followUps[0];
    let absent = 0;
    [f.out, f.in].forEach((x, i) => {
      const { run } = r.runs[i];
      expect(x).toMatchObject({ complete: true, deadline: D + H, lastSeen: D + H });
      expect(run.engine.state.positions).toHaveLength(0);
      for (const t of x.trades) {
        expect(t.openTime).toBeLessThan(D);
        expect(t.closeTime).toBe(t.atEnd ? D + H : Math.min(t.closeTime, D - 1));
        if (!t.atEnd) continue;
        const exit = run.engine.state.history.find((h) => h.positionId === t.positionId)!.exit;
        const price = t.symbol === 'EURUSD' ? gappy.EURUSD.find((c) => c.t === D + H)!.o : gappy[t.symbol].filter((c) => c.t < D).at(-1)!.c;
        expect(exit).toBe(gridQuote(t.symbol, price, 0)[t.side === 'buy' ? 'bid' : 'ask']);
        absent += t.symbol === 'EURUSD' ? 0 : 1;
      }
    });
    expect(absent).toBeGreaterThan(0);
  });

  it('makes no trades up when the prices end inside a window', async () => {
    const short = await scripted(gen(PAIRS3, 300 + 200, 7, undefined, 380));
    expect(short.result.followUps.length).toBeGreaterThan(0);
    for (const x of short.result.followUps.flatMap((f) => [f.out, f.in])) {
      expect(x).toMatchObject({ complete: false, deadline: null, lastSeen: short.result.period.to + 59 * 60_000 });
      expect(x.trades.some((t) => t.atEnd)).toBe(false);
    }
    const c = caseResult(short.result.main.swaps[0], short.result.followUps[0].out, short.result.followUps[0].in);
    expect(c.status).toBe('incomplete');
  });
});

describe('the clock', () => {
  const lab = () => new ScriptLab(() => []);
  const replay = (series: PriceSeries, o: ReplayOverrides = {}) => runReplay(series, { lab: { labBars: 300 }, ...o }, { lab });

  it('starts when every pair has its lab bars, keeps to bounds and walks sparse pairs', async () => {
    const series = gen(['EURUSD', 'GBPUSD'], 420, 3, (s, i) => s === 'GBPUSD' && (i < 10 || i % 7 === 3));
    const opens: string[] = [];
    const quotes: number[] = [];
    let main: PaperRun | null = null;
    const r = await runReplay(series, { lab: { labBars: 300 } }, {
      lab,
      observer: {
        run: (name, run) => void (name === 'main' && (main = run)),
        open: (_, symbol) => {
          opens.push(symbol);
          if (symbol === 'EURUSD') quotes.push(main!.market.quote('GBPUSD')!.t);
        },
      },
    });
    // GBPUSD misses 10 hours at the start and one in seven after; EURUSD has every hour.
    const gbp = series.GBPUSD;
    const start = gbp[299].t + H;
    expect(r.period).toEqual({ from: start, to: START + 419 * H, clocks: 420 - (start - START) / H });
    expect(opens.filter((o) => o === 'EURUSD').length).toBe(r.period.clocks);
    expect(opens.filter((o) => o === 'GBPUSD').length).toBe(gbp.filter((c) => c.t >= start).length);
    // An hour without a GBPUSD bar keeps its last published quote (the close of the hour before);
    // the first clock time starts from the latest closed price.
    const has = new Set(gbp.map((c) => c.t));
    const clock = Array.from({ length: r.period.clocks }, (_, i) => start + i * H);
    expect(clock.filter((T) => !has.has(T)).length).toBeGreaterThan(5);
    clock.forEach((T, i) => expect(quotes[i]).toBe(has.has(T) || i === 0 ? T : T - H + 59 * 60_000));

    expect((await replay(series, { from: start + 5 * H, to: start + 20 * H })).period).toEqual({ from: start + 5 * H, to: start + 20 * H, clocks: 16 });
    await expect(replay(series, { to: start - H })).rejects.toThrow(/No usable period/);
    // Neither the warm-up setting nor a lab's re-test count is echoed in the message.
    const tooShort = runReplay(series, { lab: { labBars: 987 } }, { lab });
    await expect(tooShort).rejects.toThrow('No usable period: every pair needs its lab warm-up of closed hourly bars before the first clock time, within the bounds');
    await expect(tooShort).rejects.not.toThrow(/987/);
    class StuckLab extends ScriptLab {
      override step() {
        this.stats = { ...this.stats, retest: 987654 };
        return null;
      }
    }
    const stuck = runReplay(series, { lab: { labBars: 300 } }, { lab: () => new StuckLab(() => []) });
    await expect(stuck).rejects.toThrow('The lab still has rules to re-test after 10000 steps');
    await expect(stuck).rejects.not.toThrow(/987/);
  });

  it('refuses bars before 1970 and replays swaps in 1970', async () => {
    const base = gen(PAIRS3, 310, 7, undefined, 400);
    const from = (t0: number) => Object.fromEntries(Object.entries(base).map(([s, l]) => [s, l.map((c) => ({ ...c, t: c.t - START + t0 }))]));
    const go = (t0: number) => runReplay(from(t0), SCRIPTED, { lab: () => new ScriptLab(script) });
    expect(EARLIEST).toBe(0);
    await expect(go(-H)).rejects.toThrow(/before 1970-01-01 UTC cannot be replayed/);
    const r = await go(0);
    expect(r.period.from).toBe(300 * H);
    expect(r.main.swaps.map((w) => [w.at, w.out.id, w.in.id])).toEqual([[Date.UTC(1970, 0, 13, 15), genomeId(A), genomeId(B)]]);
  });

  it('refuses unconvertible pairs, partial hours and prices off the quote grid', async () => {
    await expect(replay(gen(['EURGBP'], 310, 1))).rejects.toThrow(/EURGBP cannot convert its result to USD/);
    await expect(replay(gen(['GBPJPY', 'USDJPY'], 310, 1))).rejects.toThrow(/GBPJPY cannot convert GBP to USD for its margin/);
    const odd = gen(['EURUSD'], 310, 1);
    odd.EURUSD[5] = { ...odd.EURUSD[5], t: odd.EURUSD[5].t + 60_000 };
    await expect(replay(odd)).rejects.toThrow(/whole UTC hour/);
    // Prices whose bid would be zero, or too large for exact pipettes (about 1.1e16 pipettes).
    for (const k of [1e-6, 1e11]) {
      const scaled = gen(['EURUSD'], 310, 1).EURUSD.map((c) => ({ ...c, o: c.o * k, h: c.h * k, l: c.l * k, c: c.c * k }));
      await expect(replay({ EURUSD: scaled })).rejects.toThrow(/quote grid cannot hold/);
    }
  });

  /** Valid hourly EURUSD bars from START, with bar 5 (at START + 5 h) changed. */
  const at5 = (change: (c: Candle) => Partial<Candle>): Record<string, Candle[]> => {
    const s = gen(['EURUSD'], 310, 1);
    s.EURUSD[5] = { ...s.EURUSD[5], ...change(s.EURUSD[5]) };
    return s;
  };
  const T5 = START + 5 * H;

  it('accepts the grid boundaries: a one-pipette bid below the spread, an ask at the largest safe integer', async () => {
    // 0.000005 × 1e5 rounds to a bid of 1 pipette, the ask is 1 + 6.
    expect(gridQuote('EURUSD', 0.000005, 0)).toMatchObject({ bid: 0.00001, ask: 0.00007 });
    // 90071992547.40985 × 1e5 rounds to 9007199254740985, the ask is 9007199254740991.
    expect(Math.round(90071992547.40985 * 1e5) + 6).toBe(Number.MAX_SAFE_INTEGER);
    const series = at5(() => ({ l: 0.000005, h: 90071992547.40985 }));
    expect(replaySeriesProblem('EURUSD', series.EURUSD)).toBeUndefined();
    expect(replaySeriesProblem('EURUSD', gen(['EURUSD'], 310, 1).EURUSD)).toBeUndefined();
    expect(replaySeriesProblem('EURUSD', [])).toBeUndefined();
    const r = await replay(series);
    expect(r.period).toEqual({ from: START + 300 * H, to: START + 309 * H, clocks: 10 });
  });

  // [what, series, pair, offending time, fixed cause]
  const REFUSED: [string, () => PriceSeries, string, number | null, string][] = [
    ['a bid that rounds to zero', () => at5(() => ({ l: 0.0000049 })), 'EURUSD', T5, 'has a price the quote grid cannot hold'],
    ['a safe bid with an unsafe ask', () => at5(() => ({ h: 90071992547.40987 })), 'EURUSD', T5, 'has a price the quote grid cannot hold'],
    ['an unsafe bid', () => at5(() => ({ h: 90071992547.40993 })), 'EURUSD', T5, 'has a price the quote grid cannot hold'],
    ['a high below the close', () => at5((c) => ({ h: Math.min(c.o, c.c) * 0.999 })), 'EURUSD', T5, 'has no valid positive OHLC prices'],
    ['a low above the open', () => at5((c) => ({ l: Math.max(c.o, c.c) * 1.001 })), 'EURUSD', T5, 'has no valid positive OHLC prices'],
    ['a close that is not a number', () => at5(() => ({ c: NaN })), 'EURUSD', T5, 'has no valid positive OHLC prices'],
    ['an infinite high', () => at5(() => ({ h: Infinity })), 'EURUSD', T5, 'has no valid positive OHLC prices'],
    ['a zero low', () => at5(() => ({ l: 0 })), 'EURUSD', T5, 'has no valid positive OHLC prices'],
    ['a negative low', () => at5(() => ({ l: -1 })), 'EURUSD', T5, 'has no valid positive OHLC prices'],
    ['a partial hour', () => at5(() => ({ t: T5 + 60_000 })), 'EURUSD', T5 + 60_000, 'is not a whole UTC hour'],
    // 9007199254800000 = 2501999793 * 3600000: a whole hour above Number.MAX_SAFE_INTEGER.
    ['an unsafe hour', () => at5(() => ({ t: 9007199254800000 })), 'EURUSD', 9007199254800000, 'is not a whole UTC hour'],
    ['a fractional time', () => at5(() => ({ t: T5 + 0.5 })), 'EURUSD', T5 + 0.5, 'is not a whole UTC hour'],
    ['an hour before 1970', () => ({ EURUSD: gen(['EURUSD'], 310, 1).EURUSD.map((c, i) => (i ? c : { ...c, t: -H })) }), 'EURUSD', -H, 'bars before 1970-01-01 UTC cannot be replayed'],
    // 8.64e15 = LATEST + 1 h: a safe whole hour whose 59-minute close is past the end of the Date range.
    ['an hour past the Date range', () => ({ EURUSD: gen(['EURUSD'], 310, 1).EURUSD.map((c, i) => (i < 309 ? c : { ...c, t: 8.64e15 })) }), 'EURUSD', 8.64e15, 'bars after the JavaScript Date range cannot be replayed'],
    ['a duplicate time', () => at5(() => ({ t: T5 - H })), 'EURUSD', T5 - H, 'bar times must strictly increase'],
    ['a decreasing time', () => at5(() => ({ t: T5 - 2 * H })), 'EURUSD', T5 - 2 * H, 'bar times must strictly increase'],
    ['an unknown pair', () => ({ EURUSD: gen(['EURUSD'], 310, 1).EURUSD, ABCDEF: gen(['EURUSD'], 310, 1).EURUSD }), 'ABCDEF', START, 'Unknown pair'],
    ['an unknown pair without bars', () => ({ ABCDEF: [] }), 'ABCDEF', null, 'Unknown pair'],
  ];

  it.each(REFUSED)('refuses %s with the same reason as the check', async (_, make, symbol, t, cause) => {
    const series = make();
    const reason = replaySeriesProblem(symbol, series[symbol]);
    expect(reason).toContain(cause);
    expect(reason).toContain(symbol);
    if (t === null) expect(reason).toBe(`Unknown pair ${symbol}`);
    else expect(reason!.split(/[ ()]/)).toContain(String(t));
    await expect(replay(series)).rejects.toHaveProperty('message', reason);
  });

  it('accepts a last bar at the last whole hour of the Date range', () => {
    expect(LATEST).toBe(8639999996400000);
    expect(new Date(LATEST + 59 * 60_000).toISOString()).toBe('+275760-09-12T23:59:00.000Z');
    const s = gen(['EURUSD'], 310, 1).EURUSD.map((c, i) => (i < 309 ? c : { ...c, t: LATEST }));
    expect(replaySeriesProblem('EURUSD', s)).toBeUndefined();
  });

  it('keeps a malformed pair name out of the reason', async () => {
    const bad = 'key=s3cret\nEURUSD';
    const bars = gen(['EURUSD'], 310, 1).EURUSD;
    expect(replaySeriesProblem(bad, [])).toBe('Unknown pair (malformed name)');
    const reason = replaySeriesProblem(bad, bars);
    expect(reason).toBe(`Unknown pair (malformed name) (bar at ${START})`);
    await expect(replay({ EURUSD: bars, [bad]: bars })).rejects.toHaveProperty('message', reason);
    await expect(replay({ [bad]: [] })).rejects.toHaveProperty('message', 'Unknown pair (malformed name)');
  });

  // Plain data a JSON or CSV reader can make, in place of a number: never echoed, never turned into text.
  const MARK = 'SECRET-abc123';
  const ODD_TIMES: [string, unknown][] = [
    ['a text with a marker', MARK],
    ['a text of digits', '3600000'],
    ['null', null],
    ['undefined', undefined],
    ['a boolean', true],
    ['an object', { secret: MARK }],
    ['an array', [MARK]],
  ];
  /** Bars as a reader may hand them over, typed as the API expects. */
  const asBars = (x: unknown) => x as Candle[];
  const leaks = (reason: string) => ['SECRET', 'abc123', '3600000', '[object'].filter((p) => reason.includes(p));
  // [what, series, pair, exact reason]
  const ODD: [string, () => PriceSeries, string, string][] = [
    ...ODD_TIMES.flatMap(([what, t]): [string, () => PriceSeries, string, string][] => [
      [`a known pair with a time that is ${what}`, () => at5(() => asBars([{ t }])[0]), 'EURUSD', 'EURUSD: bar time [no number, bar 6] is not a whole UTC hour'],
      [
        `an unknown pair with a first time that is ${what}`,
        () => ({ ABCDEF: gen(['EURUSD'], 310, 1).EURUSD.map((c, i) => (i ? c : asBars([{ ...c, t }])[0])) }),
        'ABCDEF',
        'Unknown pair ABCDEF (bar at [no number, bar 1])',
      ],
    ]),
    ['a known pair with an open that is a text', () => at5(() => asBars([{ o: MARK }])[0]), 'EURUSD', `EURUSD: bar at ${T5} has no valid positive OHLC prices`],
    ['a known pair whose bars are not a list', () => ({ EURUSD: asBars({ t: MARK }) }), 'EURUSD', 'EURUSD: the bars are not a list'],
    ['a known pair whose bars are a text', () => ({ EURUSD: asBars(MARK) }), 'EURUSD', 'EURUSD: the bars are not a list'],
    ['an unknown pair whose bars are not a list', () => ({ ABCDEF: asBars(null) }), 'ABCDEF', 'Unknown pair ABCDEF'],
    ['a known pair with a null bar', () => ({ EURUSD: gen(['EURUSD'], 310, 1).EURUSD.map((c, i) => (i === 5 ? asBars([null])[0] : c)) }), 'EURUSD', 'EURUSD: bar 6 is not an object'],
    ['a known pair with a bar that is a text', () => ({ EURUSD: gen(['EURUSD'], 310, 1).EURUSD.map((c, i) => (i === 5 ? asBars([MARK])[0] : c)) }), 'EURUSD', 'EURUSD: bar 6 is not an object'],
    ['an unknown pair with a null first bar', () => ({ ABCDEF: asBars([null]) }), 'ABCDEF', 'Unknown pair ABCDEF'],
  ];

  it.each(ODD)('refuses %s with a fixed reason that holds none of the value', async (_, make, symbol, expected) => {
    const series = make();
    let reason: string | undefined;
    expect(() => (reason = replaySeriesProblem(symbol, series[symbol]))).not.toThrow();
    expect(reason).toBe(expected);
    expect(leaks(reason!)).toEqual([]);
    await expect(replay(series)).rejects.toHaveProperty('message', reason);
    await expect(replay(series)).rejects.toBeInstanceOf(Error);
  });

  it('gives a fixed reason for a pair name that is not a text', () => {
    expect(replaySeriesProblem(asBars(null) as unknown as string, [])).toBe('Unknown pair (malformed name)');
    expect(replaySeriesProblem(asBars([MARK]) as unknown as string, asBars(null))).toBe('Unknown pair (malformed name)');
  });

  it('still names a time that is a number, word for word as before', () => {
    expect(replaySeriesProblem('EURUSD', at5(() => ({ t: T5 + 60_000 })).EURUSD)).toBe(`EURUSD: bar time ${T5 + 60_000} is not a whole UTC hour`);
    const first = gen(['EURUSD'], 310, 1).EURUSD;
    expect(replaySeriesProblem('ABCDEF', first)).toBe(`Unknown pair ABCDEF (bar at ${START})`);
  });
});

describe('the real lab on generated prices', async () => {
  // Chosen so that the real lab swaps at the 16th of 120 clock times.
  const LAB = { labBars: 900, refreshBars: 24, stepsPerBar: 60, warmupSteps: 150 };
  const series = gen(PAIRS3, 900 + 120, 1);
  const watch = () => {
    const seen = { opens: [] as { T: number; series: readonly Candle[] }[], refresh: [] as { T: number; ds: readonly Dataset[] }[], syncs: new Map<number, { tested: number; eligible: string[] }>() };
    const observer: ReplayObserver = {
      run: (name, run) => {
        if (name !== 'main') return;
        // The candidates the autopilot itself finds deployable at each sync.
        const ap = run.autopilot as unknown as { eligible(hof: readonly Evaluation[]): Evaluation[] };
        const eligible = ap.eligible.bind(ap);
        vi.spyOn(ap, 'eligible').mockImplementation((hof) => {
          const x = eligible(hof);
          seen.syncs.get(run.market.now())!.eligible = x.map((e) => e.id);
          return x;
        });
        const read = run.market.series;
        vi.spyOn(run.market, 'series').mockImplementation((s) => {
          const x = read(s);
          seen.opens.push({ T: run.market.now(), series: x });
          return x;
        });
      },
      refresh: (T, ds) => void seen.refresh.push({ T, ds }),
      sync: (T, c) => void seen.syncs.set(T, { tested: c.tested, eligible: [] }),
    };
    return { seen, observer };
  };
  const a = watch();
  const first = await runReplay(series, { lab: LAB }, { observer: a.observer });
  const summary = (r: typeof first) => summarize(r.followUps.map((f, i) => caseResult(r.main.swaps[i], f.out, f.in)));

  it('makes real swaps, followed by real trades', () => {
    expect(first.main.swaps.length).toBeGreaterThan(0);
    expect(first.followUps).toHaveLength(first.main.swaps.length);
    expect(first.followUps.flatMap((f) => [...f.out.trades, ...f.in.trades]).length).toBeGreaterThan(0);
  });

  it('shows only what had happened: an open-only forming bar, and lab data from before T', () => {
    // Every series read at an open ends in that hour's open-only bar.
    const atOpen = a.seen.opens.filter((o) => o.T % H === 0);
    expect(atOpen.length).toBeGreaterThanOrEqual(3 * first.period.clocks);
    expect(new Set(atOpen.map((o) => o.T)).size).toBe(first.period.clocks);
    for (const { T, series: x } of atOpen) {
      const last = x[x.length - 1];
      expect(last).toEqual({ t: T, o: last.o, h: last.o, l: last.o, c: last.o, v: 0 });
      expect(x.slice(0, -1).every((c) => c.t < T)).toBe(true);
    }
    for (const { T, series: x } of a.seen.opens) expect(x.every((c) => c.t <= T)).toBe(true);
    expect(a.seen.refresh.length).toBe(Math.ceil(first.period.clocks / 24));
    for (const { T, ds } of a.seen.refresh) {
      for (const d of ds) {
        expect(d.candles).toHaveLength(900);
        expect(d.candles.every((c) => c.t < T)).toBe(true);
        expect(d.candles[899].t).toBe(T - H);
      }
    }
    expect(first.main.tested).toBeGreaterThanOrEqual(150);
  });

  it('gives the same swaps, main and follow-up trades and summary twice', async () => {
    const again = await runReplay(series, { lab: LAB });
    expect(again).toEqual(first);
    expect(summary(again)).toEqual(summary(first));
  });

  it('keeps everything up to the sync at a refresh T0 when later highs, lows and closes change', async () => {
    const T0 = first.period.from + 24 * H;
    expect(a.seen.refresh.map((r) => r.T)).toContain(T0);
    const b = watch();
    const other = await runReplay(alterFrom(series, T0), { lab: LAB }, { observer: b.observer });
    const upTo = (r: typeof first) => r.main.swaps.filter((w) => w.at <= T0);
    expect(upTo(first).length).toBeGreaterThan(0);
    expect(upTo(other)).toEqual(upTo(first));
    const before = (r: typeof first) => r.main.trades.filter((t) => t.closeTime < T0);
    expect(before(first).length).toBeGreaterThan(0);
    expect(before(other)).toEqual(before(first));
    const at = a.seen.syncs.get(T0)!;
    expect(at.tested).toBeGreaterThan(0);
    expect(at.eligible.length).toBeGreaterThan(0);
    expect(b.seen.syncs.get(T0)).toEqual(at);
  });
});

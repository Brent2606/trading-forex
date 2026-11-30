import { afterEach, describe, expect, it, vi } from 'vitest';
import { CTraderMarket, PT } from '../bot/ctrader';
import { chooseLabData, type LabSources } from '../bot/labData';
import type { Lesson } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { dataIdentity } from '../src/core/dataId';
import { genomeId } from '../src/core/genome';
import { getInstrument, INSTRUMENTS } from '../src/core/instruments';
import { DEFAULT_LAB, evaluateGenome, Lab, usableBoard, type Dataset, type Evaluation, type LabStats } from '../src/core/lab';
import { createLabHost, type LabIn, type LabOut } from '../src/core/labHost';
import { Rng } from '../src/core/rng';
import { FakeCtrader } from './fakeCtrader';

/**
 * The lab and its prices: new prices always reach it (C1), and a score counts only for the
 * prices it was made on (D8), also after a restart that starts on stand-in prices (C4).
 */

const H = 3_600_000;
const PAIRS = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD'];
const BARS = 2400;
const CFG = { ...DEFAULT_LAB, popSize: 12, hofSize: 8 };

/**
 * Made-up hourly prices. With `trends` they move in long runs up or down, so the lab finds
 * rules that pass its checks; without, they are a random walk on which most rules fail.
 */
function prices(seed: number, trends: boolean): Record<string, Candle[]> {
  return Object.fromEntries(
    PAIRS.map((symbol, k) => {
      const rng = new Rng(seed * 100 + k);
      const out: Candle[] = [];
      let p = symbol.endsWith('JPY') ? 150 : 1.1;
      let drift = 0;
      for (let i = 0; i < BARS + 100; i++) {
        if (trends && i % 160 === 0) drift = rng.next() < 0.5 ? -0.0005 : 0.0005;
        const o = p;
        p = o * Math.exp(drift + (rng.next() - 0.5) * 0.004);
        const wick = () => o * rng.next() * 0.0008;
        out.push({ t: Date.UTC(2026, 0, 5) + i * H, o, h: Math.max(o, p) + wick(), l: Math.min(o, p) - wick(), c: p, v: 1 });
      }
      return [symbol, out];
    }),
  );
}
const brokerSim = prices(77, true);
const filesSim = prices(5, false);

/** `count` bars of a pair that end `back` bars before the newest one: a moving window, so the count never changes. */
function bars(all: Record<string, Candle[]>, symbol: string, back: number, count = BARS): Candle[] {
  const end = all[symbol].length - back;
  return all[symbol].slice(end - count, end).map((c) => ({ ...c }));
}

const dataset = (symbol: string, candles: Candle[]): Dataset => {
  const inst = getInstrument(symbol);
  return { symbol, candles, pip: inst.pip, spreadPips: inst.spread, conv: symbol.startsWith('USD') ? { kind: 'inverse' } : { kind: 'one' } };
};
const broker = (back = 24) => PAIRS.map((s) => dataset(s, bars(brokerSim, s, back)));
const files = () => PAIRS.map((s) => dataset(s, bars(filesSim, s, 0)));

const BROKER = 'history H1 · demo broker';
const useBroker = (lab: Lab, back = 24) => lab.setData(broker(back), 'real', 'broker', BROKER);
const useFiles = (lab: Lab) => lab.setData(files(), 'real', 'files', 'files', true);

const steps = (lab: Lab, n: number) => Array.from({ length: n }, () => lab.step()!);
const ids = (list: readonly Evaluation[]) => list.map((e) => e.id);
const retestAll = (lab: Lab) => steps(lab, lab.stats.retest);
const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** A lab that searched long enough on the broker's prices to have parents and a leaderboard. */
function searched(seed = 3, n = 150): Lab {
  const lab = new Lab(seed, CFG);
  useBroker(lab);
  steps(lab, n);
  expect(lab.hof().length).toBeGreaterThan(1);
  expect(lab.parents().length).toBeGreaterThan(lab.hof().length);
  return lab;
}

/** Every score that can pick, rank or breed a rule was made on the prices in use. */
function expectOnlyCurrent(lab: Lab): void {
  const { dataId, dataVersion } = lab.stats;
  for (const e of [...lab.parents(), ...usableBoard(lab.hof(), lab.stats)]) {
    expect(e.dataId).toBe(dataId);
    expect(e.dataVersion).toBe(dataVersion);
  }
}

describe('data identity (C1)', () => {
  it('changes when there are newer bars, even with the same number of bars', () => {
    const before = dataIdentity(BROKER, broker(24));
    const after = dataIdentity(BROKER, broker(0));
    expect(after.bars).toBe(before.bars);
    expect(after.pairs).toBe(before.pairs);
    expect(after.lastBar).toBeGreaterThan(before.lastBar);
    expect(after.hash).not.toBe(before.hash);
    expect(after.id).not.toBe(before.id);
  });

  it('is the same for the same prices, however often they are loaded', () => {
    expect(dataIdentity(BROKER, broker())).toEqual(dataIdentity(BROKER, broker()));
  });

  it('names the source, the pairs, the bars and the newest closed bar', () => {
    const d = dataIdentity(BROKER, broker());
    const last = Math.max(...broker().map((x) => x.candles[x.candles.length - 1].t));
    expect(d).toMatchObject({ source: BROKER, pairs: 4, bars: 4 * BARS, lastBar: last });
    expect(d.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(d.id).toBe(`${BROKER} | 4 | ${4 * BARS} | ${new Date(last).toISOString()} | ${d.hash}`);
    expect(dataIdentity('files', broker()).id).not.toBe(d.id);
  });

  it('sees one corrected price anywhere, with the same count and the same newest bar', () => {
    const base = dataIdentity(BROKER, broker());
    for (const field of ['t', 'o', 'h', 'l', 'c'] as const) {
      const ds = broker();
      ds[2].candles[700][field] += field === 't' ? 60_000 : 0.00001;
      const changed = dataIdentity(BROKER, ds);
      expect(changed).toMatchObject({ bars: base.bars, lastBar: base.lastBar });
      expect(changed.hash).not.toBe(base.hash);
    }
  });

  it('sees other costs or other pairs, but not the volume or the rate to dollars', () => {
    const base = dataIdentity(BROKER, broker());
    const spread = broker();
    spread[0].spreadPips += 0.1;
    expect(dataIdentity(BROKER, spread).hash).not.toBe(base.hash);
    const swapped = broker();
    [swapped[0].candles, swapped[1].candles] = [swapped[1].candles, swapped[0].candles];
    expect(dataIdentity(BROKER, swapped).hash).not.toBe(base.hash);
    const rate = broker();
    rate[0].conv = { kind: 'const', k: 1.2345 };
    for (const c of rate[0].candles) c.v += 7;
    expect(dataIdentity(BROKER, rate).id).toBe(base.id);
  });

  it('copes with no data at all', () => {
    expect(dataIdentity('x', [])).toMatchObject({ pairs: 0, bars: 0, lastBar: 0 });
  });
});

describe('choosing the data for the lab', () => {
  /** Broker history as the bot holds it: one more bar than the lab gets (the forming one). */
  const research = (back: number) => Object.fromEntries(PAIRS.map((s) => [s, bars(brokerSim, s, back, BARS + 1)]));
  const sources = (o: Partial<LabSources> = {}): LabSources => ({
    tf: 'H1',
    universe: PAIRS,
    mid: () => undefined,
    market: { label: 'cTrader demo · X', real: true, series: (s) => bars(brokerSim, s, 0, 400) },
    ctrader: { label: 'cTrader demo · X', researchReady: true, research: research(24) },
    files: () => ({ datasets: files(), names: ['a.csv (1500 bars)'] }),
    ...o,
  });

  it('takes the broker history first, leaves out the forming bar and reads no files for it', () => {
    const read = vi.fn(() => ({ datasets: files(), names: ['a.csv'] }));
    const d = chooseLabData(sources({ files: read }));
    expect(read).not.toHaveBeenCalled();
    expect(d).toMatchObject({ kind: 'real', provisional: false, labData: 'sim', source: 'history H1 · cTrader demo · X' });
    const all = research(24).EURUSD;
    expect(d.datasets[0].candles).toHaveLength(BARS);
    expect(d.datasets[0].candles[BARS - 1].t).toBe(all[all.length - 2].t);
  });

  it('marks everything else as temporary while the broker history is still loading', () => {
    const loading = { label: 'cTrader demo · X', researchReady: false, research: {} };
    const d = chooseLabData(sources({ ctrader: loading }));
    expect(d).toMatchObject({ kind: 'real', provisional: true, source: 'files', labData: 'csv' });
    expect(d.label).toMatch(/^temporary until the cTrader history is loaded: real data: a\.csv/);
    const live = chooseLabData(sources({ ctrader: loading, files: () => ({ datasets: [], names: [] }) }));
    expect(live).toMatchObject({ kind: 'real', provisional: true, source: 'live H1 · cTrader demo · X' });
  });

  it('works as before without cTrader: files, then the live series, then the simulator', () => {
    const none = { files: () => ({ datasets: [], names: [] }), ctrader: null };
    expect(chooseLabData(sources({ ctrader: null }))).toMatchObject({ kind: 'real', provisional: false, label: 'real data: a.csv (1500 bars)' });
    expect(chooseLabData(sources(none))).toMatchObject({ kind: 'real', provisional: false, label: 'cTrader demo · X H1, 4 pairs (real prices)' });
    const simulated = sources({ ...none, market: { label: 'SIM', real: false, series: (s) => bars(brokerSim, s, 0, 400) } });
    expect(chooseLabData(simulated)).toMatchObject({ kind: 'sim', provisional: false, label: 'simulated H1, 4 pairs' });
  });

  // Requirement 1: new candles while the number of candles stays the same.
  it('gets new prices into the lab while the label and the number of bars stay the same', () => {
    const out: Extract<LabOut, { type: 'progress' }>[] = [];
    const host = createLabHost((m) => void (m.type === 'progress' && out.push(m)));
    host({ type: 'init', seed: 1, commission: 3.5, hof: [], stats: {}, blacklist: [] });
    const offer = (back: number) => {
      const d = chooseLabData(sources({ ctrader: { label: 'cTrader demo · X', researchReady: true, research: research(back) } }));
      host({ type: 'data', datasets: d.datasets, kind: d.kind, label: d.label, source: d.source, provisional: d.provisional });
      return { label: d.label, stats: out[out.length - 1].stats, newest: Math.max(...d.datasets.map((x) => x.candles[x.candles.length - 1].t)) };
    };
    const monday = offer(24);
    const again = offer(24);
    const tuesday = offer(0);
    // What the old check compared cannot tell these apart.
    expect(tuesday.label).toBe(monday.label);
    expect(tuesday.stats.bars).toBe(monday.stats.bars);
    // The same prices change nothing, the new ones arrive.
    expect(again.stats).toEqual(monday.stats);
    expect(tuesday.stats.dataVersion).toBe(monday.stats.dataVersion + 1);
    expect(tuesday.stats.lastBar).toBe(tuesday.newest);
    expect(tuesday.newest).toBeGreaterThanOrEqual(monday.newest + 24 * H);
    expect(tuesday.stats.dataId).not.toBe(monday.stats.dataId);
  });
});

describe('scores after a change of prices (D8)', () => {
  it('keeps all scores when the same prices are offered again', () => {
    const lab = searched();
    const before = { hof: copy(lab.hof()), parents: ids(lab.parents()), stats: { ...lab.stats } };
    expect(useBroker(lab)).toBe(false);
    expect(copy(lab.hof())).toEqual(before.hof);
    expect(ids(lab.parents())).toEqual(before.parents);
    expect(lab.stats).toEqual(before.stats);
  });

  // Requirement 4: old scores are void.
  it('voids every old score at once', () => {
    const lab = searched();
    expect(usableBoard(lab.hof(), lab.stats).length).toBeGreaterThan(0);
    const rules = ids(lab.hof());
    expect(useBroker(lab, 0)).toBe(true);
    expect(lab.parents()).toEqual([]);
    expect(usableBoard(lab.hof(), lab.stats)).toEqual([]);
    expect(lab.stats.bestScore).toBe(-Infinity);
    // No rule is lost: they all wait for a new score.
    expect(ids(lab.hof())).toEqual(rules);
    for (const e of lab.hof()) expect(e.dataVersion).toBe(-1);
  });

  // Requirement 3: cTrader to newer cTrader prices. Requirement 5: every parent is scored again.
  it('scores every parent again on the new prices before anything else', () => {
    const lab = searched();
    const parents = new Set(ids(lab.parents()));
    const { tested, generation } = lab.stats;
    useBroker(lab, 0);
    const waiting = lab.stats.retest;
    expect(waiting).toBeGreaterThanOrEqual(parents.size);
    const done: Evaluation[] = [];
    while (lab.stats.retest > 0) {
      expect(usableBoard(lab.hof(), lab.stats)).toEqual([]); // nothing is chosen halfway
      done.push(lab.step()!);
      expectOnlyCurrent(lab);
    }
    expect(done).toHaveLength(waiting);
    expect(new Set(ids(done)).size).toBe(waiting); // each rule once
    for (const id of parents) expect(ids(done)).toContain(id);
    // Re-tests are not new attempts, and the search goes on from the re-tested parents.
    expect(lab.stats).toMatchObject({ tested, generation });
    expect(lab.parents().length).toBeGreaterThanOrEqual(CFG.popSize / 2);
    const next = lab.step()!;
    expect(ids(done)).not.toContain(next.id);
    expect(lab.stats).toMatchObject({ tested: tested + 1, generation: generation + 1 });
  });

  it('gives exactly the scores of a fresh test on the new prices', () => {
    const lab = searched();
    useBroker(lab, 0);
    const fresh = broker(0);
    let different = 0;
    const old = new Map(lab.hof().map((e) => [e.id, e.score]));
    for (const e of retestAll(lab)) {
      const own = evaluateGenome(e.genome, fresh, CFG);
      expect([e.fitness, e.score, e.train, e.val, e.hold]).toEqual([own.fitness, own.score, own.train, own.val, own.hold]);
      if (old.has(e.id) && old.get(e.id) !== e.score) different++;
    }
    expect(different).toBeGreaterThan(0); // the old scores really were out of date
  });

  it('never uses an old score again, however long it searches on', () => {
    const lab = searched();
    useBroker(lab, 0);
    for (let k = 0; k < 200; k++) {
      lab.step();
      expectOnlyCurrent(lab);
    }
    expect(usableBoard(lab.hof(), lab.stats).length).toBe(lab.hof().length);
  });

  it('loses no rule when the prices change again during the re-test', () => {
    const lab = searched();
    const all = new Set([...ids(lab.hof()), ...ids(lab.parents())]);
    useBroker(lab, 0);
    steps(lab, 3); // only a few are scored again
    useBroker(lab, 12);
    const done = ids(retestAll(lab));
    for (const id of all) expect(done).toContain(id);
    expect(new Set(done).size).toBe(done.length);
    expectOnlyCurrent(lab);
  });

  it('does not bring back a banned rule', () => {
    const lab = searched();
    const banned = lab.hof()[0].id;
    useBroker(lab, 0);
    lab.ban(banned);
    expect(ids(lab.hof())).not.toContain(banned);
    retestAll(lab);
    expect(ids(lab.hof())).not.toContain(banned);
    expect(lab.stats.retest).toBe(0);
  });
});

describe('a restart on stand-in prices (C4)', () => {
  /** A bot that starts again with what was saved: it gets the files first. */
  function restarted(saved: { hof: Evaluation[]; stats: Partial<LabStats> }, seed = 8): Lab {
    const lab = new Lab(seed, CFG);
    lab.restore(copy(saved.hof), copy(saved.stats));
    useFiles(lab);
    return lab;
  }

  // Requirement 2: from Yahoo to cTrader. Requirement 6: a restart of the bot.
  it('uses the stand-in prices only for searching, then scores everything again on the broker prices', () => {
    const first = searched();
    const saved = { hof: first.saved(), stats: first.stats };
    const lab = restarted(saved);
    expect(lab.stats.provisional).toBe(true);
    const onFiles = new Set(ids(steps(lab, 120)));
    expect(lab.stats.tested).toBeGreaterThan(first.stats.tested); // the search did go on
    expect(lab.parents().length).toBeGreaterThan(0);
    expectOnlyCurrent(lab);
    // Nothing from the stand-in prices picks a strategy or is stored.
    expect(usableBoard(lab.hof(), lab.stats)).toEqual([]);
    expect(ids(lab.saved())).toEqual(ids(saved.hof));

    const filesId = lab.stats.dataId;
    const parents = ids(lab.parents());
    useBroker(lab);
    expect(lab.stats).toMatchObject({ provisional: false });
    expect(lab.parents()).toEqual([]);
    const done = retestAll(lab);
    for (const id of [...ids(saved.hof), ...parents]) expect(ids(done)).toContain(id);
    expect(done.some((e) => onFiles.has(e.id))).toBe(true); // finds from the files get a fair test too
    for (const e of [...lab.parents(), ...lab.hof()]) expect(e.dataId).not.toBe(filesId);
    expectOnlyCurrent(lab);
    expect(usableBoard(lab.hof(), lab.stats).length).toBeGreaterThan(0);
  });

  it('never picks a strategy from stand-in prices, even when rules do well on them', () => {
    const lab = new Lab(3, CFG);
    // Stand-in prices with a pattern: the lab finds rules that pass all its checks on them.
    lab.setData(broker(), 'real', 'files', 'files', true);
    steps(lab, 150);
    const found = lab.hof().filter((e) => e.dataVersion === lab.stats.dataVersion && e.validated);
    expect(found.length).toBeGreaterThan(0);
    expect(lab.stats).toMatchObject({ provisional: true, retest: 0 });
    expect(usableBoard(lab.hof(), lab.stats)).toEqual([]);
    expect(lab.saved()).toEqual([]);
    // The same prices from the broker itself: only now do they count, after a new test.
    useBroker(lab);
    expect(usableBoard(lab.hof(), lab.stats)).toEqual([]);
    retestAll(lab);
    expect(ids(usableBoard(lab.hof(), lab.stats)).sort()).toEqual(ids(found).sort());
  });

  it('keeps saved rules that do badly on the stand-in prices', () => {
    const first = searched();
    const saved = { hof: first.saved(), stats: first.stats };
    const lab = restarted(saved);
    retestAll(lab);
    // Some saved rules fail on the other prices: in the old lab they were gone for good.
    const lost = ids(saved.hof).filter((id) => !ids(lab.hof()).includes(id));
    expect(lost.length).toBeGreaterThan(0);
    steps(lab, 60);
    useBroker(lab);
    const done = ids(retestAll(lab));
    for (const id of lost) expect(done).toContain(id);
  });

  it('survives restarts in the middle of the stand-in period and of the re-test', () => {
    const first = searched();
    let saved = { hof: first.saved(), stats: first.stats as Partial<LabStats> };
    const rules = ids(saved.hof);
    for (const seed of [11, 12, 13]) {
      const lab = restarted(saved, seed);
      steps(lab, 60);
      saved = { hof: copy(lab.saved()), stats: copy(lab.stats) };
      expect(ids(saved.hof)).toEqual(rules); // the list neither shrinks nor grows
    }
    const lab = restarted(saved, 14);
    useBroker(lab);
    steps(lab, 2);
    expect(lab.stats.retest).toBeGreaterThan(0);
    const halfway = new Lab(15, CFG);
    halfway.restore(copy(lab.saved()), copy(lab.stats));
    useBroker(halfway);
    expect(halfway.parents()).toEqual([]);
    expect(ids(retestAll(halfway)).sort()).toEqual([...rules].sort());
    expectOnlyCurrent(halfway);
    // Back on the prices they were found on, they all have their place again.
    expect(ids(usableBoard(halfway.hof(), halfway.stats)).sort()).toEqual([...rules].sort());
  });

  it('tests saved rules again even when the prices are the same as before the restart', () => {
    const first = searched();
    const lab = new Lab(9, CFG);
    const inflated = copy(first.saved()).map((e) => ({ ...e, fitness: 99, score: 99 }));
    lab.restore(inflated, copy(first.stats));
    useBroker(lab);
    expect(lab.stats.dataId).toBe(first.stats.dataId);
    expect(lab.parents()).toEqual([]);
    expect(usableBoard(lab.hof(), lab.stats)).toEqual([]);
    retestAll(lab);
    for (const e of lab.parents()) expect(e.fitness).toBeLessThan(99);
    expect(lab.stats.bestScore).toBeLessThan(99);
  });

  // Requirement 7: bot data saved by the version before this change.
  it('restores data saved by the previous version without losing a rule or a counter', () => {
    const first = searched();
    const old = copy(first.hof()).map(({ dataId: _dataId, ...e }) => ({ ...e, score: 99, fitness: 99, dataVersion: 1 })) as Evaluation[];
    const oldStats = { generation: 202_861, tested: 4_868_908, bestScore: 99, lastImprovement: 1_796_000_000_000, dataKind: 'real', dataLabel: 'old', bars: 287_984, dataVersion: 1 } as Partial<LabStats>;
    const broken = [null, {}, { id: 'x', genome: { strategy: 'no-such-strategy' } }] as unknown as Evaluation[];
    const lab = new Lab(10, CFG);
    lab.restore([...old, ...broken], oldStats);
    expect(lab.stats).toMatchObject({ generation: 202_861, tested: 4_868_908, lastImprovement: 1_796_000_000_000, bestScore: -Infinity });
    expect(lab.hof().map((e) => e.genome)).toEqual(old.map((e) => e.genome));
    // Stored again before any price came in: still everything, and still void.
    const again = new Lab(10, CFG);
    again.restore(copy(lab.saved()), copy(lab.stats));
    expect(again.hof().map((e) => e.genome)).toEqual(old.map((e) => e.genome));
    expect(again.stats.tested).toBe(4_868_908);
    // Version 1 again after the restart, but the old scores of "version 1" don't count.
    useBroker(again);
    expect(again.stats.dataVersion).toBe(1);
    expect(usableBoard(again.hof(), { ...again.stats, retest: 0 })).toEqual([]);
    const done = retestAll(again);
    expect(ids(done)).toEqual(old.map((e) => genomeId(e.genome)));
    for (const e of again.hof()) expect(e.score).toBeLessThan(99);
    expect(again.stats.tested).toBe(4_868_908);
  });
});

describe('the lab host (restart from start to finish)', () => {
  type Progress = Extract<LabOut, { type: 'progress' }>;
  type Answer = Extract<LabOut, { type: 'validated' }>;
  const lesson = { id: 'l', key: { f: 'side', v: 'buy' }, label: 'x', n: 10, meanR: -1, restMeanR: 0, t: -2, status: 'pending', createdAt: 0, detail: '' } as unknown as Lesson;

  it('passes the new state on, and lets lesson checks wait for the real prices', async () => {
    const first = searched();
    const progress: Progress[] = [];
    const answers: Answer[] = [];
    const send: (m: LabIn) => void = createLabHost((m) => void (m.type === 'progress' ? progress.push(m) : answers.push(m)), 20);
    const now = () => progress[progress.length - 1];
    send({ type: 'init', seed: 4, commission: 3.5, hof: copy(first.saved()), stats: copy(first.stats), blacklist: [], hofSize: 8 });
    expect(now().stats.retest).toBe(first.hof().length);
    send({ type: 'data', datasets: files(), kind: 'real', label: 'files', source: 'files', provisional: true });
    send({ type: 'validate', req: 1, lesson, genomes: first.hof().map((e) => e.genome) });
    expect(now().stats.provisional).toBe(true);
    expect(answers).toEqual([]);
    expect(usableBoard(now().hof, now().stats)).toEqual([]);
    expect(ids(now().saved)).toEqual(ids(first.saved()));

    send({ type: 'data', datasets: broker(), kind: 'real', label: 'broker', source: BROKER, provisional: false });
    expect(answers.map((a) => a.req)).toEqual([1]);
    expect(now().stats).toMatchObject({ provisional: false, retest: first.hof().length });
    send({ type: 'run', on: true, duty: 1 });
    try {
      await vi.waitFor(() => expect(now().stats).toMatchObject({ retest: 0 }), { timeout: 15_000, interval: 50 });
    } finally {
      send({ type: 'run', on: false });
    }
    const board = usableBoard(now().hof, now().stats);
    expect(board.length).toBeGreaterThan(0);
    for (const e of board) expect(e.dataId).toBe(now().stats.dataId);
    send({ type: 'validate', req: 2, lesson, genomes: [] });
    expect(answers.map((a) => a.req)).toEqual([1, 2]);
    for (const a of answers) expect(a.detail).not.toMatch(/temporary/);
  }, 20_000);

  it('does not keep a lesson check waiting for good when the real prices stay away', async () => {
    const answers: Answer[] = [];
    const send = createLabHost((m) => void (m.type === 'validated' && answers.push(m)), 20, 30);
    send({ type: 'init', seed: 4, commission: 3.5, hof: [], stats: {}, blacklist: [] });
    send({ type: 'data', datasets: files(), kind: 'real', label: 'files', source: 'files', provisional: true });
    send({ type: 'validate', req: 7, lesson, genomes: [] });
    expect(answers).toEqual([]);
    await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 5000, interval: 10 });
    expect(answers[0]).toMatchObject({ req: 7, ok: false });
    expect(answers[0].detail).toMatch(/\(checked on temporary prices\)$/);
    // Answered once: the real prices coming in later does not answer it again.
    send({ type: 'data', datasets: broker(), kind: 'real', label: 'broker', source: BROKER, provisional: false });
    expect(answers).toHaveLength(1);
  });
});

describe('the daily refresh of the broker history, from cTrader to the lab (C1)', () => {
  const DAY = 24 * H;
  let market: CTraderMarket | null = null;
  afterEach(() => {
    market?.stop();
    market = null;
    vi.useRealTimers();
  });

  it('reaches the lab the next day, with the same label and the same number of bars', async () => {
    // Only the clock is faked: the fake broker answers with the bars up to "now".
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 24, 10, 30));
    const fake = new FakeCtrader();
    const m = await CTraderMarket.create({ clientId: 'id', clientSecret: 'secret', tokens: { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 0 }, url: 'ws://127.0.0.1:1', wsFactory: fake.factory, h1Bars: 400, m1Bars: 200, historyGapMs: 0 });
    market = m;
    const seen: LabStats[] = [];
    const host = createLabHost((x) => void (x.type === 'progress' && seen.push(x.stats)));
    host({ type: 'init', seed: 1, commission: 3.5, hof: [], stats: {}, blacklist: [] });
    /** What the bot does every 30 minutes and after each load of the history. */
    const refresh = () => {
      const d = chooseLabData({ tf: 'H1', universe: INSTRUMENTS.map((i) => i.symbol), mid: m.mid, market: m, ctrader: m, files: () => ({ datasets: [], names: [] }) });
      host({ type: 'data', datasets: d.datasets, kind: d.kind, label: d.label, source: d.source, provisional: d.provisional });
      return { ...d, stats: seen[seen.length - 1] };
    };

    const loading = refresh();
    expect(loading).toMatchObject({ provisional: true, stats: { provisional: true, dataVersion: 1 } });

    expect(await m.loadResearch(4000)).toBe(4000);
    const monday = refresh();
    expect(monday).toMatchObject({ provisional: false, stats: { provisional: false, dataVersion: 2, bars: 16 * 3999 } });
    expect(monday.stats.lastBar).toBe(Date.UTC(2026, 10, 24, 9)); // the bar of 10:00 is still forming

    // Half an hour later nothing new was loaded: the lab keeps its data and its scores.
    vi.setSystemTime(Date.now() + 30 * 60_000);
    expect(refresh().stats).toEqual(monday.stats);

    // A day later the history is loaded again: 4000 bars again, a day further on.
    vi.setSystemTime(Date.now() + DAY);
    expect(await m.loadResearch(4000)).toBe(4000);
    const tuesday = refresh();
    expect(tuesday.label).toBe(monday.label); // all the old check looked at
    expect(tuesday.stats.bars).toBe(monday.stats.bars);
    expect(tuesday.stats.dataVersion).toBe(3);
    expect(tuesday.stats.lastBar).toBe(monday.stats.lastBar + DAY);
    expect(tuesday.stats.dataId).not.toBe(monday.stats.dataId);
    expect(tuesday.datasets[0].candles[3998].t).toBe(tuesday.stats.lastBar);

    // A load that fails halfway (the ninth pair comes back empty) leaves every pair, and so the lab, as it was.
    vi.setSystemTime(Date.now() + DAY);
    const answer = fake.answer.bind(fake);
    fake.answer = (ws, raw) => {
      const q = JSON.parse(raw) as { clientMsgId: string; payloadType: number; payload: { symbolId: number } };
      if (q.payloadType !== PT.TRENDBARS_REQ || q.payload.symbolId < 108) return answer(ws, raw);
      queueMicrotask(() => ws.onmessage?.({ data: JSON.stringify({ clientMsgId: q.clientMsgId, payloadType: PT.TRENDBARS_RES, payload: { trendbar: [] } }) }));
    };
    await expect(m.loadResearch(4000)).rejects.toMatchObject({ code: 'SHORT_HISTORY' });
    expect(refresh().stats).toEqual(tuesday.stats);
  }, 30_000);
});


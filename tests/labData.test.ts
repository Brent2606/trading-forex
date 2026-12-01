import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CTraderMarket, PT } from '../bot/ctrader';
import { chooseLabData, type LabSources } from '../bot/labData';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, TradingEngine } from '../src/core/account';
import { Autopilot, freshAutopilotState, type Lesson } from '../src/core/autopilot';
import { applyTick, type Candle } from '../src/core/candles';
import type { CsvImport } from '../src/core/csv';
import { DATA_LAYOUT, dataIdentity, scoreIdentity } from '../src/core/dataId';
import { csvDataset, marketDatasets, ratesFromData } from '../src/core/datasets';
import { ALL_SESSIONS, genomeId, normalize, type Genome } from '../src/core/genome';
import { getInstrument, INSTRUMENTS } from '../src/core/instruments';
import { DEFAULT_LAB, evaluateGenome, Lab, usableBoard, type Dataset, type Evaluation, type LabStats } from '../src/core/lab';
import { createLabHost, NO_REAL_HISTORY, type LabIn, type LabOut } from '../src/core/labHost';
import { Rng } from '../src/core/rng';
import { FakeCtrader } from './fakeCtrader';
import { FakeMarket } from './helpers';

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
const otherSim = prices(9, true);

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
/** Stand-in prices with a pattern of their own: the lab finds rules on these too. */
const standIn = (back = 0) => PAIRS.map((s) => dataset(s, bars(otherSim, s, back)));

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
    expect(d.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(d.id).toBe(`${BROKER} | 4 | ${4 * BARS} | ${new Date(last).toISOString()} | ${d.hash}`);
    expect(dataIdentity('files', broker()).id).not.toBe(d.id);
  });

  it('sees one corrected number anywhere, with the same count and the same newest bar', () => {
    const base = dataIdentity(BROKER, broker());
    const seen = new Set([base.hash]);
    for (const field of ['t', 'o', 'h', 'l', 'c', 'v'] as const) {
      const ds = broker();
      ds[2].candles[700][field] += field === 't' ? 60_000 : field === 'v' ? 1 : 0.00001;
      const changed = dataIdentity(BROKER, ds);
      expect(changed).toMatchObject({ bars: base.bars, lastBar: base.lastBar });
      seen.add(changed.hash);
    }
    // The smallest possible change of one price: its last bit.
    const ds = broker();
    const bits = new Float64Array([ds[0].candles[0].o]);
    new Uint8Array(bits.buffer)[0] ^= 1;
    ds[0].candles[0].o = bits[0];
    seen.add(dataIdentity(BROKER, ds).hash);
    expect(seen.size).toBe(8);
  });

  it('sees everything else a score is made of: costs, the rate to dollars, which pair has which bars', () => {
    const base = dataIdentity(BROKER, broker());
    const other = (change: (ds: Dataset[]) => void) => {
      const ds = broker();
      change(ds);
      return dataIdentity(BROKER, ds).hash;
    };
    const hashes = [
      other((ds) => void (ds[0].spreadPips += 0.1)),
      other((ds) => void (ds[0].pip *= 10)),
      other((ds) => void (ds[0].conv = { kind: 'const', k: 1.2345 })),
      other((ds) => void (ds[0].conv = { kind: 'const', k: 1.2346 })),
      other((ds) => void (ds[0].conv = { kind: 'inverse' })),
      other((ds) => void ([ds[0].candles, ds[1].candles] = [ds[1].candles, ds[0].candles])),
      other((ds) => void ds.reverse()),
      other((ds) => void (ds[0].symbol = 'EURUSX')),
      other((ds) => void ds.pop()),
      other((ds) => void ds[3].candles.pop()),
      // The last bar of one pair moved to the front of the next: the same numbers in the same order.
      other((ds) => void ds[1].candles.unshift(ds[0].candles.pop()!)),
    ];
    expect(new Set([base.hash, ...hashes]).size).toBe(hashes.length + 1);
  });

  it('is SHA-256 over a fixed layout, so any other program can compute the same id', () => {
    // The layout, written out a second time with Node's own tools.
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
    const ds = broker();
    ds[1].conv = { kind: 'const', k: 0.0066 };
    text(DATA_LAYOUT);
    number(ds.length);
    for (const d of ds) {
      text(d.symbol);
      number(d.pip);
      number(d.spreadPips);
      number(d.conv.kind === 'one' ? 0 : d.conv.kind === 'inverse' ? 1 : 2);
      number(d.conv.kind === 'const' ? d.conv.k : 0);
      number(d.candles.length);
      for (const c of d.candles) for (const x of [c.t, c.o, c.h, c.l, c.c, c.v]) number(x);
    }
    expect(dataIdentity(BROKER, ds).hash).toBe(createHash('sha256').update(Buffer.concat(parts)).digest('hex'));
    expect(DATA_LAYOUT).toBe('neonfx-data-1');
  });

  it('copes with no data at all', () => {
    expect(dataIdentity('x', [])).toMatchObject({ pairs: 0, bars: 0, lastBar: 0 });
    expect(dataIdentity('x', []).hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the rate that converts a result to dollars', () => {
  // Yen crosses: their results are converted with one fixed rate, taken from USDJPY.
  const CROSS = ['EURJPY', 'GBPJPY', 'USDJPY'];
  const start: Record<string, number> = { EURJPY: 163, GBPJPY: 192, USDJPY: 151 };
  const series = (seed: number): Record<string, Candle[]> =>
    Object.fromEntries(
      CROSS.map((symbol, k) => {
        const rng = new Rng(seed * 100 + k);
        let p = start[symbol];
        const out: Candle[] = [];
        for (let i = 0; i < 1300; i++) {
          const o = p;
          p = o * Math.exp((i % 200 < 100 ? 0.0005 : -0.0005) + (rng.next() - 0.5) * 0.004);
          out.push({ t: Date.UTC(2026, 0, 5) + i * H, o, h: Math.max(o, p) * 1.0002, l: Math.min(o, p) * 0.9998, c: p, v: 1 });
        }
        return [symbol, out];
      }),
    );
  const data = series(4);
  const closed = (symbol: string) => data[symbol].slice(0, -1);
  const fixed = (ds: Dataset[], symbol: string) => (ds.find((d) => d.symbol === symbol)!.conv as { kind: 'const'; k: number }).k;
  const rule = normalize({ strategy: 'donchian', params: { period: 20 }, slAtr: 1, tpAtr: 2, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });

  it('is part of a score: one percent more or less changes the result of the same rule', () => {
    const at = (k: number): Dataset[] => ['EURJPY', 'GBPJPY'].map((s) => ({ symbol: s, candles: closed(s), pip: 0.01, spreadPips: 1.5, conv: { kind: 'const', k } }));
    const a = evaluateGenome(rule, at(1 / 151), DEFAULT_LAB);
    const b = evaluateGenome(rule, at(1.01 / 151), DEFAULT_LAB);
    expect(a.train.n).toBeGreaterThan(20);
    expect(b.train.n).toBe(a.train.n);
    expect(b.train.meanR).not.toBe(a.train.meanR);
    expect(dataIdentity('x', at(1.01 / 151)).id).not.toBe(dataIdentity('x', at(1 / 151)).id);
  });

  it('comes from the bars themselves, so the same bars give the same rate whatever today\'s price is', () => {
    const today = (usdjpy: number) => marketDatasets((s) => data[s], 'H1', CROSS, (s) => (s === 'USDJPY' ? usdjpy : undefined));
    const a = today(140);
    const b = today(160);
    const close = closed('USDJPY')[closed('USDJPY').length - 1].c;
    expect(fixed(a, 'EURJPY')).toBe(1 / close);
    expect(fixed(a, 'GBPJPY')).toBe(1 / close);
    expect(a.find((d) => d.symbol === 'USDJPY')!.conv).toEqual({ kind: 'inverse' });
    expect(b.map((d) => d.conv)).toEqual(a.map((d) => d.conv));
    expect(dataIdentity('x', b).id).toBe(dataIdentity('x', a).id);
    // So the lab keeps its scores when the same bars are offered at another price of the day.
    const lab = new Lab(1, CFG);
    expect(lab.setData(a, 'real', 'x', 'x')).toBe(true);
    expect(lab.setData(b, 'real', 'x', 'x')).toBe(false);
  });

  it('follows today\'s price only for a pair the data does not hold, and then counts as other data', () => {
    const without = (usdjpy: number) => marketDatasets((s) => data[s], 'H1', ['EURJPY', 'GBPJPY'], (s) => (s === 'USDJPY' ? usdjpy : undefined));
    const a = without(150);
    const b = without(151.5);
    expect(fixed(a, 'EURJPY')).toBe(1 / 150);
    expect(fixed(b, 'EURJPY')).toBe(1 / 151.5);
    expect(dataIdentity('x', b).id).not.toBe(dataIdentity('x', a).id);
    // The lab does not keep scores that were made with the other rate.
    const lab = new Lab(2, CFG);
    lab.setData(a, 'real', 'x', 'x');
    steps(lab, 30);
    expect(lab.parents().length).toBeGreaterThan(0);
    expect(lab.setData(b, 'real', 'x', 'x')).toBe(true);
    expect(lab.parents()).toEqual([]);
    expect(lab.data().map((d) => d.conv)).toEqual(b.map((d) => d.conv));
    retestAll(lab);
    for (const e of lab.parents()) {
      const fresh = evaluateGenome(e.genome, b, CFG);
      expect([e.fitness, e.score]).toEqual([fresh.fitness, fresh.score]);
    }
  });

  it('comes from the price files too when they hold the pair for it', () => {
    const csv = (symbol: string | null, candles: Candle[]): CsvImport => ({ candles, skipped: 0, symbol, pip: 0.01, digits: 3, barMs: H });
    const files = [csv('EURJPY', closed('EURJPY')), csv('USDJPY', closed('USDJPY')), csv(null, closed('GBPJPY'))];
    const today = (s: string) => (s === 'GBPUSD' ? 1.27 : s === 'USDJPY' ? 140 : undefined);
    const rate = ratesFromData(
      files.map((f) => [f.symbol, f.candles] as const),
      today,
    );
    const close = closed('USDJPY')[closed('USDJPY').length - 1].c;
    expect(rate('USDJPY')).toBe(close); // from the file, not today's 140
    expect(rate('GBPUSD')).toBe(1.27); // not in the files: today's price
    expect(rate('JPYUSD')).toBeUndefined();
    expect(csvDataset(files[0], rate).conv).toEqual({ kind: 'const', k: 1 / close });
    expect(csvDataset(files[2], rate).conv).toEqual({ kind: 'one' }); // unknown pair: as before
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

  it('picks the same source as before this change, in every combination of what is available', () => {
    /** The order of the code before (bot/main.ts at cc7d6ed), written out again. */
    const before = (ctrader: string, hasFiles: boolean, real: boolean) => (ctrader === 'ready' ? 'history' : hasFiles ? 'files' : real ? 'live' : 'simulated');
    for (const ctrader of ['ready', 'loading', 'none'])
      for (const hasFiles of [true, false])
        for (const real of [true, false]) {
          const d = chooseLabData(
            sources({
              ctrader: ctrader === 'none' ? null : { label: 'cTrader demo · X', researchReady: ctrader === 'ready', research: ctrader === 'ready' ? research(24) : {} },
              files: () => (hasFiles ? { datasets: files(), names: ['a.csv'] } : { datasets: [], names: [] }),
              market: { label: real ? 'cTrader demo · X' : 'SIM', real, series: (s) => bars(brokerSim, s, 0, 400) },
            }),
          );
          const was = before(ctrader, hasFiles, real);
          const where = `cTrader ${ctrader}, files ${hasFiles}, real feed ${real}`;
          expect(d.source.split(' ')[0], where).toBe(was);
          expect(d.kind, where).toBe(was === 'simulated' ? 'sim' : 'real');
          expect(d.labData, where).toBe(was === 'files' ? 'csv' : 'sim');
          // New: whatever is used while the cTrader history loads only stands in.
          expect(d.provisional, where).toBe(ctrader === 'loading');
          expect(d.datasets.length, where).toBe(4);
        }
  });

  it('gives the lab bars that later prices cannot change', () => {
    // A live series as a price feed keeps it: the last bar is still forming.
    const live = Object.fromEntries(PAIRS.map((s) => [s, bars(brokerSim, s, 0, 600)]));
    const take = () => marketDatasets((s) => live[s], 'H1', PAIRS, () => undefined);
    const lab = new Lab(1, CFG);
    lab.setData(take(), 'real', 'live', 'live');
    const { dataId } = lab.stats;
    for (const s of PAIRS) {
      const last = live[s][live[s].length - 1];
      applyTick(live[s], last.t + 60_000, last.c * 1.01, 'H1'); // moves the forming bar
      applyTick(live[s], last.t - 5 * H, last.c * 2, 'H1'); // a late price for an old bar: ignored by the feed
      applyTick(live[s], last.t + H + 1, last.c * 0.99, 'H1'); // starts the next bar
      live[s].shift(); // the feed drops its oldest bar
    }
    // What the lab holds is still exactly what it identified.
    expect(scoreIdentity(dataIdentity('live', lab.data()), lab.scoreSettings()).id).toBe(dataId);
    // And the bar that closed meanwhile arrives with the next look.
    expect(lab.setData(take(), 'real', 'live', 'live')).toBe(true);
    expect(lab.stats.lastBar).toBe(live.EURUSD[live.EURUSD.length - 2].t);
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

  it('never lists a find on stand-in prices among the rules to save, not even just after the real prices arrive', () => {
    const first = searched();
    const real = ids(first.saved());
    const lab = new Lab(8, CFG);
    lab.restore(copy(first.saved()), copy(first.stats));
    lab.setData(standIn(), 'real', 'files', 'files', true);
    steps(lab, 200);
    const found = lab.hof().filter((e) => e.dataVersion === lab.stats.dataVersion && !real.includes(e.id));
    expect(found.length).toBeGreaterThan(0); // the lab did find other rules on the stand-in prices
    expect(ids(lab.saved())).toEqual(real);
    // Other stand-in prices in between: still nothing of it is listed.
    lab.setData(standIn(12), 'real', 'files', 'files', true);
    steps(lab, 10);
    expect(ids(lab.saved())).toEqual(real);

    // The real prices are in and the re-test has not run yet: the moment a save or a stop can fall in.
    useBroker(lab);
    expect(ids(lab.saved())).toEqual(real);
    expect(ids(lab.hof())).toEqual(real);
    // A restart at this very moment brings back the saved rules and nothing else.
    const again = new Lab(9, CFG);
    again.restore(copy(lab.saved()), copy(lab.stats));
    expect(ids(again.hof())).toEqual(real);

    // The finds are not thrown away: they are scored on the real prices like the population.
    const done = retestAll(lab);
    for (const e of found) expect(ids(done)).toContain(e.id);
    expect(lab.stats.retest).toBe(0);
    // What is saved from here on was scored on the real prices in use.
    expect(lab.saved().length).toBeGreaterThan(0);
    for (const e of lab.saved()) expect(e.dataId).toBe(lab.stats.dataId);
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

  it('never judges a lesson on stand-in prices: without real prices it stays unconfirmed', async () => {
    const first = searched();
    const genomes = first.hof().map((e) => e.genome);
    const answers: Answer[] = [];
    const send = createLabHost((m) => void (m.type === 'validated' && answers.push(m)), 20, 30);
    send({ type: 'init', seed: 4, commission: 3.5, hof: [], stats: {}, blacklist: [] });
    // Stand-in prices on which a check would give a real verdict (they hold plenty of trades).
    send({ type: 'data', datasets: broker(), kind: 'real', label: 'files', source: 'files', provisional: true });
    send({ type: 'validate', req: 7, lesson, genomes });
    send({ type: 'validate', req: 8, lesson, genomes });
    expect(answers).toEqual([]);
    await vi.waitFor(() => expect(answers).toHaveLength(2), { timeout: 5000, interval: 10 });
    // Not kept waiting for good, and not a verdict either way from the stand-in prices.
    expect(answers).toEqual([
      { type: 'validated', req: 7, ok: false, detail: NO_REAL_HISTORY },
      { type: 'validated', req: 8, ok: false, detail: NO_REAL_HISTORY },
    ]);
    // Answered once: the real prices coming in later do not answer them again.
    send({ type: 'data', datasets: broker(), kind: 'real', label: 'broker', source: BROKER, provisional: false });
    await new Promise((r) => setTimeout(r, 60));
    expect(answers).toHaveLength(2);
    // On the real prices the same check gets a verdict from history at once.
    send({ type: 'validate', req: 9, lesson, genomes });
    expect(answers).toHaveLength(3);
    expect(answers[2].req).toBe(9);
    expect(answers[2].detail).not.toBe(NO_REAL_HISTORY);
    expect(answers[2].detail).toMatch(/^History /);
  });
});

describe('a lesson check that waits for the real prices', () => {
  type Answer = Extract<LabOut, { type: 'validated' }>;
  const lesson = { id: 'l', key: { f: 'side', v: 'buy' }, label: 'x', n: 10, meanR: -1, restMeanR: 0, t: -2, status: 'pending', createdAt: 0, detail: '' } as unknown as Lesson;

  it('is answered once, on the real prices, when they arrive in time', async () => {
    const genomes = searched().hof().map((e) => e.genome);
    const answers: Answer[] = [];
    const send = createLabHost((m) => void (m.type === 'validated' && answers.push(m)), 20, 40);
    send({ type: 'init', seed: 4, commission: 3.5, hof: [], stats: {}, blacklist: [] });
    send({ type: 'data', datasets: files(), kind: 'real', label: 'files', source: 'files', provisional: true });
    send({ type: 'validate', req: 1, lesson, genomes });
    expect(answers).toEqual([]);
    send({ type: 'data', datasets: broker(), kind: 'real', label: 'broker', source: BROKER, provisional: false });
    expect(answers).toHaveLength(1);
    expect(answers[0].req).toBe(1);
    expect(answers[0].detail).toMatch(/^History /);
    // The wait runs out afterwards: no second answer.
    await new Promise((r) => setTimeout(r, 120));
    expect(answers).toHaveLength(1);
  });
});

describe('the autopilot and the lab together', () => {
  function autopilot(): Autopilot {
    const m = new FakeMarket();
    const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD), m);
    return new Autopilot(freshAutopilotState({ enabled: true, universe: PAIRS, tf: 'H1' }), {
      engine,
      series: () => [],
      quote: m.quote,
      mid: m.mid,
      now: m.now,
      validate: async () => ({ ok: true, detail: 'ok' }),
      log: () => {},
    });
  }
  /** What the bot does every five seconds (bot/main.ts): only the usable board reaches the autopilot. */
  const sync = (ap: Autopilot, lab: Lab) => ap.sync(usableBoard(lab.hof(), { ...lab.stats }));

  it('picks nothing while rules wait for their re-test, and afterwards only on scores of the prices in use', () => {
    const lab = searched();
    const ap = autopilot();
    const old = new Map(lab.hof().map((e) => [e.id, e.score]));
    useBroker(lab, 0); // new prices: every score is void
    // Without the guard the waiting rules would be picked: they still carry their old "passed" marks.
    const careless = autopilot();
    careless.sync(lab.hof());
    expect(careless.state.deployments.length).toBeGreaterThan(0);
    while (lab.stats.retest > 0) {
      sync(ap, lab);
      expect(ap.state.deployments).toEqual([]);
      lab.step();
    }
    sync(ap, lab);
    const board = new Map(usableBoard(lab.hof(), lab.stats).map((e) => [e.id, e]));
    expect(ap.state.deployments.length).toBeGreaterThan(0);
    for (const d of ap.state.deployments) {
      const e = board.get(d.id)!;
      expect(e.dataId).toBe(lab.stats.dataId);
      expect(d.expected).toEqual({ valMeanR: e.val.meanR, holdMeanR: e.hold.meanR, score: e.score, robust: e.robust });
    }
    // The scores did change with the prices, so the old ones would have been wrong.
    expect([...board.values()].some((e) => old.has(e.id) && old.get(e.id) !== e.score)).toBe(true);
  });

  it('picks nothing on stand-in prices, however good the rules look there', () => {
    const lab = new Lab(3, CFG);
    lab.setData(broker(), 'real', 'files', 'files', true);
    const ap = autopilot();
    for (let k = 0; k < 150; k++) {
      lab.step();
      sync(ap, lab);
    }
    expect(lab.hof().some((e) => e.validated && e.dataVersion === lab.stats.dataVersion)).toBe(true);
    expect(ap.state.deployments).toEqual([]);
    useBroker(lab);
    while (lab.stats.retest > 0) {
      sync(ap, lab);
      expect(ap.state.deployments).toEqual([]);
      lab.step();
    }
    sync(ap, lab);
    expect(ap.state.deployments.length).toBeGreaterThan(0);
    for (const d of ap.state.deployments) expect(usableBoard(lab.hof(), lab.stats).find((e) => e.id === d.id)?.dataId).toBe(lab.stats.dataId);
  });
});

describe('any order of new prices, stand-in prices, restarts and bans', () => {
  type Inner = { hofList: Evaluation[]; pop: Evaluation[]; stale: Evaluation[]; stalePop: Genome[]; queue: Genome[] };
  const inner = (lab: Lab) => lab as unknown as Inner;
  /** The prices a bot can get: two days of the broker's history, and two stand-ins while that loads. */
  const sets = [
    { data: () => broker(24), source: BROKER, standIn: false },
    { data: () => broker(0), source: BROKER, standIn: false },
    { data: () => files(), source: 'files', standIn: true },
    { data: () => standIn(), source: 'live H1 · demo broker', standIn: true },
  ];

  /** What must hold after every single step, whatever happened before. */
  function expectSound(lab: Lab, onlyStandIn: ReadonlySet<string>, keptAtEntry: readonly string[] | null): void {
    const { hofList, pop, stale, stalePop, queue } = inner(lab);
    const { dataId, dataVersion, provisional, retest } = lab.stats;
    // Every score that can rank, pick or breed was made on the prices in use.
    for (const e of [...hofList, ...pop, ...lab.parents()]) {
      expect(e.dataVersion).toBe(dataVersion);
      expect(e.dataId).toBe(dataId);
    }
    // What waits has no score that counts, is counted exactly, and nothing is bred meanwhile.
    for (const e of stale) expect(e.dataVersion).toBe(-1);
    expect(retest).toBe(new Set([...ids(stale), ...stalePop.map(genomeId)]).size);
    if (retest > 0) expect(queue).toEqual([]);
    expect(new Set(ids(lab.hof())).size).toBe(lab.hof().length);
    // The autopilot gets nothing while rules wait or on stand-in prices, otherwise the whole board.
    const usable = usableBoard(lab.hof(), lab.stats);
    if (provisional || retest > 0) expect(usable).toEqual([]);
    else expect(ids(usable)).toEqual(ids(hofList));
    // Nothing that was only ever scored on stand-in prices is among the rules to save.
    expect(ids(lab.saved()).filter((id) => onlyStandIn.has(id))).toEqual([]);
    // On stand-in prices the rules to save are those from before, minus banned ones.
    if (keptAtEntry) expect(ids(lab.saved())).toEqual(keptAtEntry.filter((id) => !lab.blacklist.has(id)));
  }

  it('never leaves an old score in use and never saves a find on stand-in prices', () => {
    const start = { hof: copy(searched().saved()), stats: {} };
    let evaluations = 0;
    let changes = 0;
    for (let scenario = 1; scenario <= 6; scenario++) {
      const rng = new Rng(1000 + scenario);
      const pick = (n: number) => Math.floor(rng.next() * n);
      let lab = new Lab(scenario, CFG);
      lab.restore(copy(start.hof), start.stats);
      const real = new Set(ids(start.hof));
      const onlyStandIn = new Set<string>();
      let kept: string[] | null = null;
      const offer = () => {
        const s = sets[pick(sets.length)];
        const before = lab.stats.provisional;
        const savedBefore = ids(lab.saved());
        const changed = lab.setData(s.data(), 'real', s.source, s.source, s.standIn);
        if (changed) {
          changes++;
          expect(inner(lab).queue).toEqual([]);
          expect(lab.parents()).toEqual([]);
        }
        if (s.standIn && !before) kept = savedBefore;
        if (!s.standIn) kept = null;
      };
      offer();
      for (let op = 0; op < 45; op++) {
        const roll = rng.next();
        if (roll < 0.55) {
          for (let k = 1 + pick(20); k > 0; k--) {
            const e = lab.step()!;
            evaluations++;
            if (lab.stats.provisional) {
              if (!real.has(e.id)) onlyStandIn.add(e.id);
            } else {
              real.add(e.id);
              onlyStandIn.delete(e.id);
            }
            expectSound(lab, onlyStandIn, kept);
          }
        } else if (roll < 0.8) offer();
        else if (roll < 0.9) {
          const list = lab.hof();
          if (list.length) lab.ban(list[pick(list.length)].id);
        } else {
          // A restart: only what was saved comes back, and the first prices follow at once.
          const next = new Lab(scenario * 100 + op, CFG);
          const saved = copy(lab.saved());
          for (const id of lab.blacklist) next.ban(id);
          next.restore(saved, copy(lab.stats));
          lab = next;
          kept = null;
          offer();
        }
        expectSound(lab, onlyStandIn, kept);
        // A score in use is exactly what a fresh test on the prices in use gives.
        const scored = [...inner(lab).hofList, ...inner(lab).pop];
        if (scored.length) {
          const e = scored[pick(scored.length)];
          const fresh = evaluateGenome(e.genome, lab.data(), CFG);
          expect([e.fitness, e.score]).toEqual([fresh.fitness, fresh.score]);
        }
      }
    }
    // The test did go through all of it.
    expect(evaluations).toBeGreaterThan(1000);
    expect(changes).toBeGreaterThan(30);
  }, 120_000);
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

  /** A connected market whose history was loaded once, and a way to step in at the ninth pair of the next load. */
  async function loadedOnce() {
    const fake = new FakeCtrader();
    const m = await CTraderMarket.create({ clientId: 'id', clientSecret: 'secret', tokens: { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 0 }, url: 'ws://127.0.0.1:1', wsFactory: fake.factory, h1Bars: 400, m1Bars: 200, historyGapMs: 0 });
    market = m;
    await m.loadResearch(4000);
    const before = { ...m.research };
    const same = () => INSTRUMENTS.map((i) => m.research[i.symbol] === before[i.symbol]);
    const atNinthPair = (act: (ws: Parameters<FakeCtrader['answer']>[0]) => boolean) => {
      const answer = fake.answer.bind(fake);
      let done = false;
      fake.answer = (ws, raw) => {
        const q = JSON.parse(raw) as { payloadType: number; payload: { symbolId: number } };
        if (!done && q.payloadType === PT.TRENDBARS_REQ && q.payload.symbolId === 108) {
          done = true;
          if (!act(ws)) return; // the request stays unanswered
        }
        answer(ws, raw);
      };
    };
    return { m, same, atNinthPair };
  }

  it('changes no pair until a load has all of them', async () => {
    const { m, same, atNinthPair } = await loadedOnce();
    let halfway: boolean[] = [];
    atNinthPair(() => {
      halfway = same(); // eight pairs are in by now
      return true;
    });
    expect(await m.loadResearch(4000)).toBe(4000);
    expect(halfway).toHaveLength(16);
    expect(halfway.every(Boolean)).toBe(true);
    expect(same().some(Boolean)).toBe(false); // and then all sixteen at once
  }, 30_000);

  it('changes no pair when the connection is lost during a load', async () => {
    const { m, same, atNinthPair } = await loadedOnce();
    atNinthPair((ws) => {
      ws.close();
      return false;
    });
    await expect(m.loadResearch(4000)).rejects.toMatchObject({ code: 'DISCONNECTED' });
    expect(same().every(Boolean)).toBe(true);
    expect(m.researchReady).toBe(true); // the history from before is still whole and in use
  }, 30_000);

  it('changes no pair when the bot stops during a load', async () => {
    const { m, same, atNinthPair } = await loadedOnce();
    atNinthPair(() => {
      m.stop();
      return false;
    });
    const outcome = await m.loadResearch(4000).then(
      (n) => n,
      () => 'failed',
    );
    expect([0, 'failed']).toContain(outcome);
    expect(same().every(Boolean)).toBe(true);
  }, 30_000);

  it('offers nothing of the broker history before the first load is complete', async () => {
    const fake = new FakeCtrader();
    const m = await CTraderMarket.create({ clientId: 'id', clientSecret: 'secret', tokens: { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 0 }, url: 'ws://127.0.0.1:1', wsFactory: fake.factory, h1Bars: 400, m1Bars: 200, historyGapMs: 0 });
    market = m;
    const answer = fake.answer.bind(fake);
    fake.answer = (ws, raw) => {
      const q = JSON.parse(raw) as { clientMsgId: string; payloadType: number; payload: { symbolId: number } };
      if (q.payloadType !== PT.TRENDBARS_REQ || q.payload.symbolId < 115) return answer(ws, raw);
      queueMicrotask(() => ws.onmessage?.({ data: JSON.stringify({ clientMsgId: q.clientMsgId, payloadType: PT.TRENDBARS_RES, payload: { trendbar: [] } }) }));
    };
    // The very last pair fails: fifteen pairs were fetched, none of them may be used.
    await expect(m.loadResearch(4000)).rejects.toMatchObject({ code: 'SHORT_HISTORY' });
    expect(m.researchReady).toBe(false);
    expect(Object.keys(m.research)).toEqual([]);
    const d = chooseLabData({ tf: 'H1', universe: INSTRUMENTS.map((i) => i.symbol), mid: m.mid, market: m, ctrader: m, files: () => ({ datasets: [], names: [] }) });
    expect(d).toMatchObject({ provisional: true, source: `live H1 · ${m.label}` });
  }, 30_000);
});


import { describe, expect, it } from 'vitest';
import { chooseLabData, fileDatasets, type LabSources } from '../bot/labData';
import { aggregate, type Candle, type Timeframe } from '../src/core/candles';
import { parseCsv, type CsvImport } from '../src/core/csv';
import { dataIdentity } from '../src/core/dataId';
import { MAX_HOLE, MAX_MISSING, seriesProblem, type SeriesRules } from '../src/core/dataQuality';
import { csvDataset, ratesFromData } from '../src/core/datasets';
import { DEFAULT_LAB, Lab, scoreId, usableBoard } from '../src/core/lab';
import { setLang, tr } from '../src/core/i18n';
import { createLabHost, type LabOut } from '../src/core/labHost';
import { isFxOpen } from '../src/core/time';

/** Prices that are incomplete or wrong never decide anything, and it is said what is wrong. */

const H = 3_600_000;
const DAY = 24 * H;
const START = Date.UTC(2025, 11, 1);
/** Hourly bars in market hours, without the hours of Christmas and New Year. */
function hours(n = 1500, start = START, level = 1.1): Candle[] {
  const out: Candle[] = [];
  const holiday = (t: number) => [Date.UTC(2025, 11, 25), Date.UTC(2026, 0, 1)].some((d) => t >= d - 5 * H && t < d + DAY);
  for (let t = start; out.length < n; t += H) {
    if (!isFxOpen(t) || holiday(t)) continue;
    const c = level * (1 + Math.sin(out.length / 9) * 0.01);
    const o = out.length ? out[out.length - 1].c : c;
    out.push({ t, o, h: Math.max(o, c) * 1.0005, l: Math.min(o, c) * 0.9995, c, v: 3 });
  }
  return out;
}
const good = hours();
const end = good[good.length - 1].t;
const ALL: SeriesRules = { maxHole: MAX_HOLE, maxMissing: MAX_MISSING, now: end + H, maxAge: MAX_HOLE, maxAhead: H };
const changed = (i: number, over: Partial<Candle>) => good.map((c, k) => (k === i ? { ...c, ...over } : c));

describe('the check of a price series', () => {
  it('finds nothing wrong with sound bars, also around Christmas and in every timeframe', () => {
    expect(seriesProblem(good, 'H1', ALL)).toBe('');
    for (const tf of ['H4', 'D1'] as const) expect(seriesProblem(aggregate(good, tf), tf, { ...ALL, maxAhead: DAY })).toBe('');
    const quarters = good.flatMap((c) => [0, 1, 2, 3].map((k) => ({ ...c, t: c.t + (k * H) / 4 })));
    expect(seriesProblem(quarters, 'M15', ALL)).toBe('');
  });

  const wrong: [string, Candle[], string][] = [
    ['no bars at all', [], 'no bars'],
    ['a time that is not a number', changed(5, { t: NaN }), 'without a valid time'],
    ['a time of zero', changed(0, { t: 0 }), 'without a valid time'],
    ['a price of zero', changed(5, { l: 0 }), 'impossible prices in the bar of 2025-12-01 05:00'],
    ['a price that is not a number', changed(5, { c: NaN }), 'impossible prices'],
    ['an endless price', changed(5, { h: Infinity }), 'impossible prices'],
    ['a negative price', changed(5, { o: -1 }), 'impossible prices'],
    ['a high below the close', changed(5, { h: good[5].c * 0.999 }), 'impossible prices'],
    ['a low above the open', changed(5, { l: good[5].o * 1.001 }), 'impossible prices'],
    ['a spike within a bar', changed(5, { h: good[5].h * 10 }), 'impossible prices'],
    ['prices a hundred times too high', good.map((c, i) => (i < 900 ? c : { ...c, o: c.o * 100, h: c.h * 100, l: c.l * 100, c: c.c * 100 })), 'the price jumps'],
    ['prices a hundred times too low', good.map((c, i) => (i < 900 ? c : { ...c, o: c.o / 100, h: c.h / 100, l: c.l / 100, c: c.c / 100 })), 'the price jumps'],
    ['a bar that is there twice', [...good.slice(0, 9), good[8], ...good.slice(9)], 'is there twice'],
    ['bars in the wrong order', [...good.slice(0, 8), good[9], good[8], ...good.slice(10)], 'comes after a later one'],
    ['a bar off the hour', changed(5, { t: good[5].t + 60_000 }), 'does not start on the H1 grid'],
    ['a hole of more than five days', good.filter((c) => c.t < START + 20 * DAY || c.t > START + 27 * DAY), 'no bars between'],
    ['one bar in eight missing', good.filter((_, i) => i % 8), '% of the bars in market hours are missing'],
    ['bars from the future', hours(1500, START + 10 * DAY), 'the newest bar is in the future'],
    ['only old bars', good.slice(0, 1000), 'the newest bar is old'],
  ];
  it.each(wrong)('finds %s', (_name, candles, why) => {
    const problem = seriesProblem(candles, 'H1', ALL);
    expect(problem).toContain(why);
    setLang('nl');
    expect(tr(problem)).not.toMatch(/\b(the|bar|bars|and|missing|old|price|prices)\b/);
    setLang('en');
  });

  it('judges the limits exactly, and only those that are asked for', () => {
    const last = good.length - 1;
    const gap = (ms: number) => [good[0], { ...good[1], t: good[0].t + ms }];
    expect([seriesProblem(gap(MAX_HOLE), 'H1', { maxHole: MAX_HOLE }), seriesProblem(gap(MAX_HOLE + H), 'H1', { maxHole: MAX_HOLE })]).toEqual(['', expect.stringContaining('no bars between')]);
    expect(seriesProblem(gap(400 * DAY), 'H1')).toBe('');
    const now = (n: number) => seriesProblem(good, 'H1', { now: n, maxAge: DAY, maxAhead: H });
    expect([now(good[last].t + DAY), now(good[last].t + DAY + 1)]).toEqual(['', expect.stringContaining('old')]);
    expect([now(good[last].t - H), now(good[last].t - H - 1)]).toEqual(['', expect.stringContaining('future')]);
    expect(seriesProblem(good, 'H1', { now: 0 })).toBe('');
    const missing = (max: number) => seriesProblem(good.filter((_, i) => i % 20), 'H1', { maxMissing: max });
    expect([missing(0.12), missing(0.04)]).toEqual(['', expect.stringContaining('missing')]);
    // Brokers start their bars of four hours and a day at another hour.
    expect(seriesProblem(aggregate(good, 'H4').map((c) => ({ ...c, t: c.t + H })), 'H4', { maxHole: MAX_HOLE })).toBe('');
  });
});

describe('the price files', () => {
  const none = () => undefined;
  const file = (name: string, candles: Candle[], barMs = H, symbol: string | null = name.slice(0, 6)): { name: string; csv: CsvImport } => ({
    name,
    csv: { candles, skipped: 0, symbol, pip: name.includes('JPY') ? 0.01 : 0.0001, digits: 5, barMs },
  });
  const eur = file('EURUSD.csv', good);
  const gbp = file('GBPUSD.csv', hours(1500, START, 1.3));
  const eurgbp = file('EURGBP.csv', hours(1500, START, 0.85));
  const read = (files: { name: string; csv: CsvImport }[], tf: Timeframe = 'H1') => fileDatasets(files, tf, none, end + H);

  it('are used just as before when nothing is wrong with them', () => {
    const files = [eurgbp, eur, gbp];
    const rate = ratesFromData(files.map(({ csv }) => [csv.symbol, csv.candles] as const), none);
    const before = files.map(({ csv }) => csvDataset(csv, rate));
    const r = read(files);
    expect(dataIdentity('files', r.datasets).id).toBe(dataIdentity('files', before).id);
    expect(r).toMatchObject({ names: ['EURGBP.csv (1500 bars)', 'EURUSD.csv (1500 bars)', 'GBPUSD.csv (1500 bars)'], skipped: [] });
  });

  it('are never used in a timeframe they are not in', () => {
    const quarters = file('GBPUSD.csv', gbp.csv.candles.flatMap((c) => [0, 1, 2, 3].map((k) => ({ ...c, o: k ? c.c : c.o, t: c.t + (k * H) / 4 }))), H / 4);
    const h1 = read([eur, quarters]);
    expect(h1.datasets.map((d) => d.candles.length)).toEqual([1500, 1500]);
    expect(h1.datasets[1].candles.map((c) => c.c)).toEqual(gbp.csv.candles.map((c) => c.c));
    // The lab on H4 bars gets bars of four hours, made from the same files.
    const h4 = read([eur, quarters], 'H4');
    expect(h4.datasets[0].candles).toEqual(aggregate(good, 'H4'));
    for (const barMs of [4 * H, DAY, 0.75 * H, 0, NaN]) {
      const r = read([eur, file('GBPUSD.csv', gbp.csv.candles, barMs)]);
      expect(r.names).toEqual(['EURUSD.csv (1500 bars)']);
      expect(r.skipped).toEqual([{ name: 'GBPUSD.csv', why: expect.stringContaining("can't be used for H1") }]);
    }
  });

  it('count once per pair, with the newest bars', () => {
    const old = file('EURUSD old.csv', good.slice(0, 1400));
    expect(read([old, eur])).toMatchObject({ names: ['EURUSD.csv (1500 bars)'], skipped: [{ name: 'EURUSD old.csv', why: 'EURUSD.csv has newer bars of EURUSD' }] });
    expect(read([eur, old])).toMatchObject({ names: ['EURUSD.csv (1500 bars)'], skipped: [{ name: 'EURUSD old.csv', why: 'EURUSD.csv already has bars of EURUSD' }] });
    // A file that can't be used never takes the place of one that can.
    const damaged = file('EURUSD new.csv', [...good, { ...good[good.length - 1], t: end + H, c: -1 }]);
    expect(read([eur, damaged])).toMatchObject({ names: ['EURUSD.csv (1500 bars)'], skipped: [{ name: 'EURUSD new.csv', why: expect.stringContaining('impossible') }] });
    // Files without a known pair are separate series, as before.
    expect(read([file('a.csv', good, H, null), file('b.csv', good, H, null)]).names).toHaveLength(2);
  });

  it('with bars that can not be right are left out, and the others stay', () => {
    const bad = good.filter((c) => c.t < START + 20 * DAY || c.t > START + 27 * DAY);
    expect(read([file('GBPUSD.csv', bad), eur])).toMatchObject({ names: ['EURUSD.csv (1500 bars)'], skipped: [{ name: 'GBPUSD.csv', why: expect.stringContaining('no bars between 2025-12-') }] });
    // Read from a real text: the year of one line is wrong.
    const text = ['Date,Open,High,Low,Close', ...good.slice(0, 400).map((c, i) => `${new Date(c.t + (i === 399 ? 366 * DAY : 0)).toISOString().slice(0, 16).replace('T', ' ')},${c.o},${c.h},${c.l},${c.c}`)].join('\n');
    const csv = parseCsv(text, 'GBPUSD.csv');
    expect(csv.candles).toHaveLength(400);
    expect(read([{ name: 'GBPUSD.csv', csv }]).skipped[0].why).toMatch(/no bars between|in the future/);
    // Without the rate that a pair needs it is left out, and nothing stops.
    expect(read([eurgbp])).toMatchObject({ datasets: [], skipped: [{ name: 'EURGBP.csv', why: expect.stringContaining('conversion') }] });
  });
});

describe('what the lab works on while the bot waits for its broker', () => {
  const eur = { name: 'EURUSD.csv', csv: { candles: good, skipped: 0, symbol: 'EURUSD', pip: 0.0001, digits: 5, barMs: H } };
  const waiting = (files: { name: string; csv: CsvImport }[], on = true): LabSources => ({
    tf: 'H1',
    universe: ['EURUSD', 'EURGBP', 'GBPJPY'],
    mid: () => undefined,
    market: { label: 'PAUSED', real: false, series: () => [] },
    ctrader: null,
    waiting: on,
    files: () => fileDatasets(files, 'H1', () => undefined, end + H),
  });

  it('is temporary, with and without price files', () => {
    expect(chooseLabData(waiting([]))).toMatchObject({ datasets: [], kind: 'real', provisional: true, label: 'temporary until the broker is connected: no prices' });
    expect(chooseLabData(waiting([eur]))).toMatchObject({ kind: 'real', provisional: true, source: 'files', labData: 'csv' });
    // Without a broker the files are what there is, as before.
    expect(chooseLabData(waiting([eur], false))).toMatchObject({ provisional: false, label: 'real data: EURUSD.csv (1500 bars)' });
  });

  it('decides nothing: no board, no score to compare and no lesson check', () => {
    const lab = new Lab(1, { ...DEFAULT_LAB, popSize: 8, hofSize: 4 });
    for (const files of [[], [eur]]) {
      const d = chooseLabData(waiting(files));
      lab.setData(d.datasets, d.kind, d.label, d.source, d.provisional);
      for (let k = 0; k < 30; k++) lab.step();
      expect([usableBoard(lab.hof(), lab.stats), usableBoard(lab.watched(), lab.stats), scoreId(lab.stats)]).toEqual([[], [], undefined]);
    }
    const out: LabOut[] = [];
    const host = createLabHost((x) => void out.push(x), 20);
    const d = chooseLabData(waiting([eur]));
    host({ type: 'init', seed: 1, commission: 3, hof: [], stats: {}, blacklist: [] });
    host({ type: 'data', datasets: d.datasets, kind: d.kind, label: d.label, source: d.source, provisional: d.provisional });
    host({ type: 'validate', req: 1, lesson: { id: 'vol:1', key: { f: 'vol', v: 1 } } as never, genomes: [] });
    expect(out.filter((x) => x.type === 'validated')).toEqual([]);
  });

  it('the rules found before stay, and are scored again once the broker is there', () => {
    const files = [eur, { name: 'GBPUSD.csv', csv: { ...eur.csv, symbol: 'GBPUSD', candles: hours(1500, START, 1.3) } }];
    const lab = new Lab(5, { ...DEFAULT_LAB, popSize: 10, hofSize: 6, score: { minValTrades: 5, minTrainTrades: 5 } });
    const known = chooseLabData(waiting(files, false));
    lab.setData(known.datasets, known.kind, known.label, known.source, known.provisional);
    for (let k = 0; k < 120; k++) lab.step();
    const before = lab.hof().map((e) => e.id).sort();
    expect(before.length).toBeGreaterThan(0);
    // A restart: the rules come from the saved state, and the broker does not answer.
    const again = new Lab(6, { ...DEFAULT_LAB, popSize: 10, hofSize: 6, score: { minValTrades: 5, minTrainTrades: 5 } });
    again.restore(JSON.parse(JSON.stringify(lab.saved())), JSON.parse(JSON.stringify(lab.stats)));
    const none = chooseLabData(waiting([]));
    again.setData(none.datasets, none.kind, none.label, none.source, none.provisional);
    for (let k = 0; k < 40; k++) again.step();
    expect(usableBoard(again.hof(), again.stats)).toEqual([]);
    expect(again.saved().map((e) => e.id).sort()).toEqual(before);
    again.setData(known.datasets, known.kind, known.label, known.source, false);
    while (again.stats.retest > 0) {
      expect(usableBoard(again.hof(), again.stats)).toEqual([]);
      again.step();
    }
    const board = usableBoard(again.hof(), again.stats);
    expect(board.length).toBeGreaterThan(0);
    expect(board.every((e) => e.dataId === again.stats.dataId)).toBe(true);
  });
});

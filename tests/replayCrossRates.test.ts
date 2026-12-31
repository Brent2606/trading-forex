import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Candle } from '../src/core/candles';
import { parseCsv, type WrittenRange } from '../src/core/csv';
import { getInstrument, INSTRUMENTS, roundPrice } from '../src/core/instruments';
import { Rng } from '../src/core/rng';
import { main, readPrices, type CliIo } from '../src/replay/cli';
import { checkCrossRates, mayDiffer } from '../src/replay/crossRates';

/** PAPER research only: invented prices, simulated replay, no broker. */

const T0 = Date.UTC(2024, 0, 1);
const H = 3_600_000;
const root = mkdtempSync(join(tmpdir(), 'replay-cross-rates-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let folders = 0;

const stamp = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const HEADER = 'time,open,high,low,close,volume';

/** CSV text of numeric candles, every field by ordinary String serialization. */
function csvOf(candles: readonly Candle[]): string {
  return [HEADER, ...candles.map((c) => [stamp(c.t), String(c.o), String(c.h), String(c.l), String(c.c), '1'].join(','))].join('\n') + '\n';
}

/** CSV text of literal price texts: [o, h, l, c] per hour from `start`, never passed through Number. */
function literalCsv(n: number, row: (i: number) => readonly [string, string, string, string], start = T0): string {
  const rows = [HEADER];
  for (let i = 0; i < n; i++) rows.push([stamp(start + i * H), ...row(i), '1'].join(','));
  return rows.join('\n') + '\n';
}

/** A new folder holding the given files. */
function folder(files: Record<string, string>): string {
  const dir = join(root, `prices-${++folders}`);
  mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const newOut = () => join(root, `out-${++folders}`, 'nested', 'run');

class Sentinel extends Error {}
const SECRET = 'private sentinel 7f3a /tmp/secret EURUSD_H1.csv 1.23456';

/** Runs the command with injected output and a replay spy that records its input and throws a private sentinel. */
async function run(args: string[], replay?: CliIo['replay']) {
  const out: string[] = [];
  const err: string[] = [];
  const seen: unknown[] = [];
  const spy = vi.fn(async (series: Parameters<NonNullable<CliIo['replay']>>[0]) => {
    seen.push(series);
    throw new Sentinel(SECRET);
  });
  const code = await main(args, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s), replay: replay ?? spy });
  return { code, out: out.join(''), err: err.join(''), reached: spy.mock.calls.length > 0, seen };
}

const UNEXPECTED = 'Error: an unexpected problem stopped the replay\n';
const REFUSED = 'Error: The price files contradict each other, so nothing was run: ';

const REF: Record<string, number> = { EURUSD: 1.1, GBPUSD: 1.3, AUDUSD: 0.7, NZDUSD: 0.6, USDJPY: 150, USDCAD: 1.35, USDCHF: 0.9 };
const dollarMid = (s: string, i: number) => REF[s] * (1 + 0.02 * Math.sin(i / 9 + s.charCodeAt(0) + s.charCodeAt(4)));

/** The USD value of one unit of a currency at hour i. */
function usd(ccy: string, i: number): number {
  if (ccy === 'USD') return 1;
  const direct = `${ccy}USD`;
  return direct in REF ? dollarMid(direct, i) : 1 / dollarMid(`USD${ccy}`, i);
}

/** Consistent invented hourly bars for the given pairs. */
function consistent(symbols: readonly string[], n: number, start = T0): Record<string, Candle[]> {
  const out: Record<string, Candle[]> = {};
  for (const s of symbols) {
    const inst = getInstrument(s);
    const d = inst.digits;
    const list: Candle[] = [];
    for (let i = 0; i < n; i++) {
      const mid = s in REF ? dollarMid(s, i) : usd(inst.base, i) / usd(inst.quote, i);
      const oc = roundPrice(mid, d);
      list.push({ t: start + i * H, o: oc, h: roundPrice(mid * 1.0005, d), l: roundPrice(mid * 0.9995, d), c: oc, v: 1 });
    }
    out[s] = list;
  }
  return out;
}

const ALL = INSTRUMENTS.map((i) => i.symbol);
const files = (series: Record<string, readonly Candle[]>) => Object.fromEntries(Object.entries(series).map(([s, c]) => [`${s}_H1.csv`, csvOf(c)]));
const flat = (t: number, p: number): Candle => ({ t, o: p, h: p, l: p, c: p, v: 1 });
const bar = (t: number, o: number, h: number, l: number): Candle => ({ t, o, h, l, c: o, v: 1 });
const refusedPairs = (problems: string[]) => problems.map((p) => p.slice(0, 6));

describe('cross rates against the dollar pairs (a–c)', () => {
  it('finds nothing in 2,000 consistent hours of all 16 pairs and changes no input', () => {
    const series = consistent(ALL, 2000);
    const before = structuredClone(series);
    const written = { CADJPY: new Map<number, WrittenRange>([[T0 + 5 * H, { h: String(series.CADJPY[5].h), l: String(series.CADJPY[5].l) }]]) };
    const writtenBefore = structuredClone(written);
    expect(checkCrossRates(series, written)).toEqual({ problems: [], notCompared: [] });
    expect(checkCrossRates(series)).toEqual({ problems: [], notCompared: [] });
    expect(series).toEqual(before);
    expect(written).toEqual(writtenBefore);
  });

  it('refuses a cross that stands still within each UTC day and jumps at midnight', () => {
    const series = consistent(['USDJPY', 'USDCAD', 'CADJPY'], 1200);
    series.CADJPY = series.CADJPY.map((c, i) => {
      const first = series.CADJPY[i - (i % 24)];
      return { ...first, t: c.t };
    });
    const { problems, notCompared } = checkCrossRates(series);
    expect(notCompared).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 2 calendar months \(worst: 2024-0[12], \d+ hours\)$/);
  });

  it('refuses exactly the pairs that follow from a dollar pair shifted by four hours, in instrument order', () => {
    const series = consistent(ALL, 2000);
    series.AUDUSD = series.AUDUSD.slice(4).map((c) => ({ ...c, t: c.t - 4 * H }));
    const { problems, notCompared } = checkCrossRates(series);
    expect(notCompared).toEqual([]);
    expect(refusedPairs(problems)).toEqual(['AUDJPY', 'EURAUD', 'AUDNZD']);
    expect(problems[0]).toMatch(/^AUDJPY disagrees with AUDUSD and USDJPY for 24 hours or more in 3 calendar months \(worst: 2024-0[123], \d+ hours\)$/);
    expect(problems[1]).toMatch(/^EURAUD disagrees with EURUSD and AUDUSD /);
    expect(problems[2]).toMatch(/^AUDNZD disagrees with AUDUSD and NZDUSD /);
  });
});

/** CADJPY = USDJPY / USDCAD with flat legs 120 and 1.2 (so 100), and the cross out of range in the marked hours. */
function cadjpy(n: number, out: (i: number) => 'h' | 'l' | 'both' | undefined, start = T0): Record<string, Candle[]> {
  const t = (i: number) => start + i * H;
  return {
    USDJPY: Array.from({ length: n }, (_, i) => flat(t(i), 120)),
    USDCAD: Array.from({ length: n }, (_, i) => flat(t(i), 1.2)),
    CADJPY: Array.from({ length: n }, (_, i) => {
      const o = out(i);
      return bar(t(i), 100, o === 'h' || o === 'both' ? 100.501 : 100.5, o === 'l' || o === 'both' ? 99.499 : 99.5);
    }),
  };
}

const JAN_END = Date.UTC(2024, 1, 1);

describe('counting disagreeing hours per UTC calendar month (d–e)', () => {
  it('allows 23 hours in a month and refuses 24', () => {
    expect(checkCrossRates(cadjpy(48, (i) => (i < 23 ? 'h' : undefined))).problems).toEqual([]);
    expect(checkCrossRates(cadjpy(48, (i) => (i < 24 ? 'h' : undefined))).problems).toEqual([
      'CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month (worst: 2024-01, 24 hours)',
    ]);
    expect(checkCrossRates(cadjpy(48, (i) => (i >= 24 ? 'l' : undefined))).problems).toEqual([
      'CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month (worst: 2024-01, 24 hours)',
    ]);
  });

  it('does not refuse 23 hours on each side of the January/February boundary, and splits the count by month', () => {
    const start = JAN_END - 30 * H;
    expect(checkCrossRates(cadjpy(60, (i) => (i >= 7 && i < 53 ? 'h' : undefined), start))).toEqual({ problems: [], notCompared: [] });
    // 24 in January (the last 24 hours), 23 in February.
    expect(checkCrossRates(cadjpy(60, (i) => (i >= 6 && i < 53 ? 'h' : undefined), start)).problems).toEqual([
      'CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month (worst: 2024-01, 24 hours)',
    ]);
    // 23 in January, 24 in February.
    expect(checkCrossRates(cadjpy(60, (i) => (i >= 7 && i < 54 ? 'l' : undefined), start)).problems).toEqual([
      'CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month (worst: 2024-02, 24 hours)',
    ]);
  });

  it('counts several qualifying months, names the worst and takes the earliest on ties', () => {
    const jan = 0;
    const feb = 31 * 24;
    const mar = feb + 29 * 24;
    const n = mar + 31 * 24;
    const marks = (a: number, b: number, c: number) => (i: number) =>
      (i >= jan && i < jan + a) || (i >= feb && i < feb + b) || (i >= mar && i < mar + c) ? ('h' as const) : undefined;
    expect(checkCrossRates(cadjpy(n, marks(30, 40, 10))).problems).toEqual([
      'CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 2 calendar months (worst: 2024-02, 40 hours)',
    ]);
    expect(checkCrossRates(cadjpy(n, marks(30, 30, 30))).problems).toEqual([
      'CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 3 calendar months (worst: 2024-01, 30 hours)',
    ]);
    expect(checkCrossRates(cadjpy(n, marks(25, 31, 31))).problems).toEqual([
      'CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 3 calendar months (worst: 2024-02, 31 hours)',
    ]);
  });

  it('counts an hour with both sides outside once', () => {
    expect(checkCrossRates(cadjpy(48, (i) => (i < 12 ? 'both' : undefined))).problems).toEqual([]);
    expect(checkCrossRates(cadjpy(48, (i) => (i < 24 ? 'both' : undefined))).problems).toEqual([
      'CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month (worst: 2024-01, 24 hours)',
    ]);
    expect(checkCrossRates(cadjpy(48, (i) => (i < 12 ? 'h' : i < 24 ? 'l' : undefined))).problems).toHaveLength(1);
  });

  it('formats a month of a year beyond 9999 in full', () => {
    const start = Date.UTC(12024, 10, 1);
    expect(checkCrossRates(cadjpy(30, () => 'h', start)).problems).toEqual([
      'CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month (worst: 12024-11, 30 hours)',
    ]);
  });
});

/** Flat dollar legs, chosen so that every cross is a short decimal: EURGBP 0.8, CADJPY 100 and so on. */
const LEGS: Record<string, number> = { EURUSD: 1.2, GBPUSD: 1.5, USDJPY: 120, USDCHF: 0.8, AUDUSD: 0.8, USDCAD: 1.2, NZDUSD: 0.5 };
/** Per cross, worked out by hand: [mid, highest allowed high, lowest allowed low, next grid step above, next grid step below]. */
const NINE: [string, string[], number, number, number, number, number][] = [
  ['EURGBP', ['EURUSD', 'GBPUSD'], 0.8, 0.804, 0.796, 0.80401, 0.79599],
  ['EURJPY', ['EURUSD', 'USDJPY'], 144, 144.72, 143.28, 144.721, 143.279],
  ['GBPJPY', ['GBPUSD', 'USDJPY'], 180, 180.9, 179.1, 180.901, 179.099],
  ['AUDJPY', ['AUDUSD', 'USDJPY'], 96, 96.48, 95.52, 96.481, 95.519],
  ['EURCHF', ['EURUSD', 'USDCHF'], 0.96, 0.9648, 0.9552, 0.96481, 0.95519],
  ['EURAUD', ['EURUSD', 'AUDUSD'], 1.5, 1.5075, 1.4925, 1.50751, 1.49249],
  ['GBPCHF', ['GBPUSD', 'USDCHF'], 1.2, 1.206, 1.194, 1.20601, 1.19399],
  ['CADJPY', ['USDCAD', 'USDJPY'], 100, 100.5, 99.5, 100.501, 99.499],
  ['AUDNZD', ['AUDUSD', 'NZDUSD'], 1.6, 1.608, 1.592, 1.60801, 1.59199],
];

describe('the 0.5% bounds for all nine crosses, whichever side the dollar is on (f–h)', () => {
  it('lists the nine crosses in instrument order', () => {
    expect(NINE.map((x) => x[0])).toEqual(INSTRUMENTS.filter((i) => i.base !== 'USD' && i.quote !== 'USD').map((i) => i.symbol));
  });

  for (const [cross, legs, mid, hi, lo, above, below] of NINE) {
    it(`${cross}: exactly 0.5% is allowed and one grid step more is not, above and below`, () => {
      const series = (h: number, l: number) => ({
        [legs[0]]: Array.from({ length: 30 }, (_, i) => flat(T0 + i * H, LEGS[legs[0]])),
        [legs[1]]: Array.from({ length: 30 }, (_, i) => flat(T0 + i * H, LEGS[legs[1]])),
        [cross]: Array.from({ length: 30 }, (_, i) => bar(T0 + i * H, mid, h, l)),
      });
      const refused = `${cross} disagrees with ${legs[0]} and ${legs[1]} for 24 hours or more in 1 calendar month (worst: 2024-01, 30 hours)`;
      expect(checkCrossRates(series(hi, lo))).toEqual({ problems: [], notCompared: [] });
      expect(checkCrossRates(series(above, lo)).problems).toEqual([refused]);
      expect(checkCrossRates(series(hi, below)).problems).toEqual([refused]);
    });
  }

  it('uses the dollar highs and lows, not only their closes', () => {
    // CADJPY high may reach 1.005 × 121 / 1.19 = 102.18907…, its low 0.995 × 119 / 1.21 = 97.85537…
    const series = (h: number, l: number) => ({
      USDJPY: Array.from({ length: 30 }, (_, i) => bar(T0 + i * H, 120, 121, 119)),
      USDCAD: Array.from({ length: 30 }, (_, i) => bar(T0 + i * H, 1.2, 1.21, 1.19)),
      CADJPY: Array.from({ length: 30 }, (_, i) => bar(T0 + i * H, 100, h, l)),
    });
    expect(checkCrossRates(series(102.189, 97.856)).problems).toEqual([]);
    expect(checkCrossRates(series(102.19, 97.856)).problems).toHaveLength(1);
    expect(checkCrossRates(series(102.189, 97.855)).problems).toHaveLength(1);
  });

  it('compares decimals beyond the quote grid as written', () => {
    expect(checkCrossRates(cadjpy(30, () => undefined)).problems).toEqual([]);
    const series = cadjpy(30, () => undefined);
    series.CADJPY = series.CADJPY.map((c) => ({ ...c, h: 100.5000001 }));
    expect(checkCrossRates(series).problems).toHaveLength(1);
    series.CADJPY = series.CADJPY.map((c) => ({ ...c, h: 100.5, l: 99.4999999 }));
    expect(checkCrossRates(series).problems).toHaveLength(1);
  });

  it('compares only the hours all three series have', () => {
    const base = cadjpy(48, () => 'h');
    // Shared hours 10..29: 20, below 24.
    const partial = { ...base, USDJPY: base.USDJPY.slice(0, 30), USDCAD: base.USDCAD.slice(10) };
    expect(checkCrossRates(partial)).toEqual({ problems: [], notCompared: [] });
    // Shared hours 10..33: 24.
    const more = { ...base, USDJPY: base.USDJPY.slice(0, 34), USDCAD: base.USDCAD.slice(10) };
    expect(checkCrossRates(more).problems).toEqual([
      'CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month (worst: 2024-01, 24 hours)',
    ]);
  });

  it('names a cross without one or both dollar pairs as not compared, and says nothing for dollar pairs alone', () => {
    const base = cadjpy(48, () => 'h');
    expect(checkCrossRates({ CADJPY: base.CADJPY, USDJPY: base.USDJPY })).toEqual({
      problems: [],
      notCompared: ['CADJPY was not compared with other pairs, no prices for: USDCAD'],
    });
    expect(checkCrossRates({ CADJPY: base.CADJPY })).toEqual({
      problems: [],
      notCompared: ['CADJPY was not compared with other pairs, no prices for: USDCAD, USDJPY'],
    });
    const eur = consistent(['EURGBP', 'GBPUSD', 'EURUSD'], 30);
    expect(checkCrossRates({ EURGBP: eur.EURGBP, GBPUSD: eur.GBPUSD }).notCompared).toEqual(['EURGBP was not compared with other pairs, no prices for: EURUSD']);
    expect(checkCrossRates({ USDJPY: base.USDJPY, USDCAD: base.USDCAD, EURUSD: eur.EURUSD })).toEqual({ problems: [], notCompared: [] });
    expect(checkCrossRates({})).toEqual({ problems: [], notCompared: [] });
  });
});

describe('the command refuses contradicting files before anything runs (i–k)', () => {
  it('stops with code 1 and one message naming every refused cross in instrument order, before replay and output', async () => {
    const good = consistent(['EURUSD', 'GBPUSD', 'USDJPY', 'USDCAD'], 310);
    const cad = cadjpy(310, () => 'h').CADJPY.map((c) => ({ ...c, o: c.o * 1.2, h: c.h * 1.2, l: c.l * 1.2, c: c.c * 1.2 }));
    const eurgbp = consistent(['EURGBP'], 310).EURGBP.map((c) => ({ ...c, h: roundPrice(c.h * 1.02, 5), o: roundPrice(c.o * 1.02, 5), c: roundPrice(c.c * 1.02, 5) }));
    const dir = folder({ ...files(good), 'CADJPY_H1.csv': csvOf(cad), 'EURGBP_H1.csv': csvOf(eurgbp) });
    const out = newOut();
    const parent = join(out, '..', '..');
    const r = await run([dir, out, '--lab-bars', '300']);
    expect(r.code).toBe(1);
    expect(r.reached).toBe(false);
    expect(r.out).toBe('');
    expect(r.err).toBe(
      `${REFUSED}EURGBP disagrees with EURUSD and GBPUSD for 24 hours or more in 1 calendar month (worst: 2024-01, 310 hours); ` +
        'CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month (worst: 2024-01, 310 hours)\n',
    );
    expect(existsSync(out)).toBe(false);
    expect(existsSync(parent)).toBe(false);
    for (const leak of [dir, root, 'csv', '_H1', '120', '1.1', String(eurgbp[0].h), SECRET]) expect(r.err).not.toContain(leak);
  });

  it('refuses into an existing empty output folder and leaves it empty', async () => {
    const dir = folder(files(cadjpy(30, () => 'l')));
    const out = join(root, `empty-${++folders}`);
    mkdirSync(out);
    const r = await run([dir, out, '--lab-bars', '300']);
    expect(r).toMatchObject({ code: 1, out: '', reached: false });
    expect(r.err).toBe(`${REFUSED}CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month (worst: 2024-01, 30 hours)\n`);
    expect(readdirSync(out)).toEqual([]);
  });

  it('warns after the skipped files and in instrument order, then still reaches the replay', async () => {
    const cad = cadjpy(310, () => 'h');
    const eur = consistent(['EURUSD', 'GBPUSD', 'EURGBP'], 30);
    const shifted = (cs: Candle[], by: number) => cs.map((c) => ({ ...c, t: c.t + by * H }));
    const dir = folder({
      'CADJPY_H1.csv': csvOf(cad.CADJPY),
      'USDJPY_H1.csv': csvOf(cad.USDJPY),
      'EURGBP_H1.csv': csvOf(eur.EURGBP),
      'EURUSD_H1.csv': csvOf(shifted(eur.EURUSD, 100)),
      'GBPUSD_H1.csv': csvOf(shifted(eur.GBPUSD, 200)),
      'notes.txt': 'invented',
    });
    const r = await run([dir, newOut(), '--lab-bars', '300']);
    expect(r.reached).toBe(true);
    expect(r.code).toBe(1);
    expect(r.err.split('\n')).toEqual([
      expect.stringMatching(/^Skipped file 6 \(sha256 [0-9a-f]{12}\): not a regular \.csv file$/),
      'EURGBP was not compared with other pairs, no hour is in all three of EURGBP, EURUSD and GBPUSD',
      'CADJPY was not compared with other pairs, no prices for: USDCAD',
      'Error: an unexpected problem stopped the replay',
      '',
    ]);
    expect(r.out).toMatch(/^PAPER replay of strategy swaps: CADJPY \(310 bars\), EURGBP \(30 bars\), EURUSD \(30 bars\), GBPUSD \(30 bars\), USDJPY \(310 bars\)\n$/);
    expect(r.err).not.toContain(SECRET);
  });

  it('lets a cross without USDCAD reach the real PAPER replay, whose own conversion error remains', async () => {
    const q = consistent(['USDJPY', 'CADJPY'], 310);
    const dir = folder(files(q));
    const out = newOut();
    const err: string[] = [];
    const code = await main([dir, out, '--lab-bars', '300', '--steps-per-bar', '1', '--warmup-steps', '20'], { stdout: () => undefined, stderr: (s) => void err.push(s) });
    expect(code).toBe(1);
    expect(err[0]).toBe('CADJPY was not compared with other pairs, no prices for: USDCAD\n');
    expect(err[err.length - 1]).toBe('Error: CADJPY cannot convert CAD to USD for its margin from the available closed history\n');
    expect(existsSync(out)).toBe(false);
  }, 60_000);
});

/** [EURUSD, EURGBP high, EURGBP low, allowed], every price literal text. */
const LITERALS: [string, string, string, boolean][] = [
  ['80000000000.00200', '80400000000.00201', '79600000000.00199', true],
  ['80000000000.00200', '80400000000.00202', '80000000000.00200', false],
  ['80000000000.00200', '80000000000.00200', '79600000000.00198', false],
  ['80000000000.01000', '80400000000.01005', '79600000000.00995', true],
  ['80000000000.01000', '80400000000.01006', '80000000000.01000', false],
  ['80000000000.00600', '80400000000.00603', '79600000000.00597', true],
  ['80000000000.00600', '80000000000.00600', '79600000000.00596', false],
  ['1', '1.005', '0.995', true],
  ['1', '1.00500000000000000', '0.99500000000000000', true],
  ['1', '1.00500000000000001', '1', false],
  ['1', '1', '0.99499999999999999', false],
  ['1.00000', '+1.005', '.995', true],
  ['1', '100500000000000000e-17', '9950000000000000000E-19', true],
  ['1', '100500000000000001e-17', '1', false],
  ['1', '1', '0.00000000000000000994999999999999999e17', false],
  ['1', '1', '0.00000000000000000995000000000000000e+17', true],
  ['0x1', '1.005', '0.995', true],
  ['0x00000000000000001', '1.005', '0.995', true],
  ['0x00000000000000001', '1.005', '0.99499999999999999', false],
];

/** EURUSD flat at a, GBPUSD flat at 1, EURGBP open and close at a with the given high and low: 310 literal rows each. */
const eurgbpFiles = (a: string, h: string, l: string, n = 310) => ({
  'EURGBP_H1.csv': literalCsv(n, () => [a, h, l, a]),
  'EURUSD_H1.csv': literalCsv(n, () => [a, a, a, a]),
  'GBPUSD_H1.csv': literalCsv(n, () => ['1', '1', '1', '1']),
});

describe('prices are compared exactly as the file spells them (l)', () => {
  LITERALS.forEach(([a, h, l, allowed], k) => {
    it(`case ${k + 1}: EURUSD ${a}, EURGBP high ${h}, low ${l} is ${allowed ? 'allowed' : 'refused'}`, async () => {
      const out = newOut();
      const r = await run([folder(eurgbpFiles(a, h, l)), out, '--lab-bars', '300']);
      expect(r.code).toBe(1);
      expect(r.reached).toBe(allowed);
      expect(r.err).toBe(
        allowed ? UNEXPECTED : `${REFUSED}EURGBP disagrees with EURUSD and GBPUSD for 24 hours or more in 1 calendar month (worst: 2024-01, 310 hours)\n`,
      );
      expect(r.out).toBe(allowed ? 'PAPER replay of strategy swaps: EURGBP (310 bars), EURUSD (310 bars), GBPUSD (310 bars)\n' : '');
      expect(existsSync(out)).toBe(false);
    });
  });
});

/** The refused pairs of a folder, by readPrices and checkCrossRates as a direct caller would do it. */
function decide(fileSet: Record<string, string>): string[] {
  const { series, written, problems } = readPrices(folder(fileSet));
  expect(problems).toEqual([]);
  const r = checkCrossRates(series, written);
  expect(r.notCompared).toEqual([]);
  return refusedPairs(r.problems);
}

describe('precision on dollar legs, duplicate rows and the kept texts (m–o)', () => {
  const one = (): [string, string, string, string] => ['1', '1', '1', '1'];

  it('uses the full text of a dollar high and low', () => {
    const eur = (usdH: string, usdL: string, h: string, l: string) => ({
      'EURGBP_H1.csv': literalCsv(30, () => ['1', h, l, '1']),
      'EURUSD_H1.csv': literalCsv(30, () => ['1', usdH, usdL, '1']),
      'GBPUSD_H1.csv': literalCsv(30, one),
    });
    expect(decide(eur('1.00000000000000001', '1', '1.00500000000000001', '1'))).toEqual([]);
    expect(decide(eur('1', '1', '1.00500000000000001', '1'))).toEqual(['EURGBP']);
    expect(decide(eur('1', '0.99999999999999999', '1', '0.99499999999999999005'))).toEqual([]);
    expect(decide(eur('1', '0.99999999999999999', '1', '0.99499999999999999004'))).toEqual(['EURGBP']);
  });

  it('uses the full text of an inverse dollar leg', () => {
    const cad = (usdcadLow: string) => ({
      'CADJPY_H1.csv': literalCsv(30, () => ['100', '100.500000000000001', '100', '100']),
      'USDCAD_H1.csv': literalCsv(30, () => ['1', '1', usdcadLow, '1']),
      'USDJPY_H1.csv': literalCsv(30, () => ['100', '100', '100', '100']),
    });
    expect(decide(cad('0.99999999999999999'))).toEqual([]);
    expect(decide(cad('1'))).toEqual(['CADJPY']);
  });

  it('keeps inner zeros of a long spelling and drops only the trailing ones', () => {
    const zeros = '0'.repeat(20000);
    const eurgbp = (h: string, l: string) => ({ ...legs, 'EURGBP_H1.csv': literalCsv(30, () => ['1', h, l, '1']) });
    expect(decide(eurgbp(`1.005${zeros}1`, '1'))).toEqual(['EURGBP']);
    expect(decide(eurgbp(`1.005${zeros}`, `0.995${zeros}`))).toEqual([]);
    expect(decide(eurgbp(`1.004${zeros}9`, `0.995${zeros}1`))).toEqual([]);
    expect(decide(eurgbp('1', `0.994${zeros}9`))).toEqual(['EURGBP']);
  });

  /** EURGBP with two rows per hour, the given highs in file order, and optionally an invalid third row. */
  const dup = (first: string, second: string, invalid?: string) => {
    const rows = [HEADER];
    for (let i = 0; i < 30; i++) {
      const t = stamp(T0 + i * H);
      rows.push(`${t},1,${first},1,1,1`, `${t},1,${second},1,1,1`);
      if (invalid) rows.push(`${t},1,${invalid},2,1,1`);
    }
    return rows.join('\n') + '\n';
  };
  const legs = { 'EURUSD_H1.csv': literalCsv(30, one), 'GBPUSD_H1.csv': literalCsv(30, one) };

  it('reads a quoted price with spaces inside the quotes as its value', () => {
    const q = (h: string) => literalCsv(30, () => ['1', h, '1', '1']);
    expect(decide({ ...legs, 'EURGBP_H1.csv': q('" 1.00500000000000000 "') })).toEqual([]);
    expect(decide({ ...legs, 'EURGBP_H1.csv': q('" 1.00500000000000001 "') })).toEqual(['EURGBP']);
  });

  it('takes the last valid row of an hour and never a skipped one', () => {
    expect(decide({ ...legs, 'EURGBP_H1.csv': dup('1.00500000000000001', '1.00500000000000000') })).toEqual([]);
    expect(decide({ ...legs, 'EURGBP_H1.csv': dup('1.00500000000000000', '1.00500000000000001') })).toEqual(['EURGBP']);
    expect(decide({ ...legs, 'EURGBP_H1.csv': dup('1.00500000000000001', '1.00500000000000000', '1.00500000000000001') })).toEqual([]);
    expect(decide({ ...legs, 'EURGBP_H1.csv': dup('1.00500000000000000', '1.00500000000000001', '1.00500000000000000') })).toEqual(['EURGBP']);
  });

  it('gives parseCsv the same result with and without the map, and keeps the right texts', () => {
    const text = dup('1.00500000000000000', '1.00500000000000001', '1.00500000000000000');
    const texts = new Map<number, WrittenRange>();
    const withMap = parseCsv(text, 'EURGBP_H1.csv', texts);
    expect(withMap).toEqual(parseCsv(text, 'EURGBP_H1.csv'));
    expect(withMap.skipped).toBe(60);
    expect([...texts.keys()]).toEqual(Array.from({ length: 30 }, (_, i) => T0 + i * H));
    for (const r of texts.values()) expect(r).toEqual({ h: '1.00500000000000001', l: '1' });
    const quoted = '"time","open","high","low","close"\n"2024-01-01 00:00", "1" ," 1.00500000000000001 ","0.99","1"\n2024-01-01 01:00,1,1.1,1,1\n';
    const m = new Map<number, WrittenRange>();
    expect(parseCsv(quoted, '', m)).toEqual(parseCsv(quoted));
    // The reader's own cells: trimmed, then unquoted, so spaces inside the quotes stay.
    expect([...m]).toEqual([
      [T0, { h: ' 1.00500000000000001 ', l: '0.99' }],
      [T0 + H, { h: '1.1', l: '1' }],
    ]);
    expect([mayDiffer('1.005'), mayDiffer('123456789012345'), mayDiffer('1234567890.123456'), mayDiffer('0x00000000000000001')]).toEqual([false, false, true, true]);
  });

  it('leaves the maps of ordinary files empty and keeps only long spellings', () => {
    const q = consistent(['USDJPY', 'USDCAD', 'CADJPY'], 40);
    const ordinary = readPrices(folder(files(q)));
    expect(Object.keys(ordinary.written).sort()).toEqual(['CADJPY', 'USDCAD', 'USDJPY']);
    for (const m of Object.values(ordinary.written)) expect(m.size).toBe(0);
    const long = readPrices(folder(eurgbpFiles('1', '1.00500000000000001', '1', 30)));
    expect(long.written.EURUSD.size).toBe(0);
    expect(long.written.GBPUSD.size).toBe(0);
    expect(long.written.EURGBP.size).toBe(30);
    expect(long.written.EURGBP.get(T0)).toEqual({ h: '1.00500000000000001', l: '1' });
    expect(JSON.stringify(long.data)).not.toContain('1.005');
  });

  it('passes 17-digit CSV candles to the replay unchanged', async () => {
    const set = eurgbpFiles('80000000000.00200', '80400000000.00201', '79600000000.00199');
    const r = await run([folder(set), newOut(), '--lab-bars', '300']);
    expect(r.reached).toBe(true);
    const series = r.seen[0] as Record<string, Candle[]>;
    expect(Object.keys(series)).toEqual(['EURGBP', 'EURUSD', 'GBPUSD']);
    for (const s of ['EURGBP', 'EURUSD', 'GBPUSD']) expect(series[s]).toEqual(parseCsv(set[`${s}_H1.csv` as keyof typeof set]).candles);
    expect(series.EURGBP[0]).toEqual({ t: T0, o: 80000000000.002, h: 80400000000.00201, l: 79600000000.00199, c: 80000000000.002, v: 1 });
  });
});

describe('time overlap and the replay bounds (p–q)', () => {
  const eur = consistent(['EURGBP', 'EURUSD', 'GBPUSD'], 60);
  const pick = (cs: Candle[], ...ranges: [number, number][]) => cs.filter((_, i) => ranges.some(([a, b]) => i >= a && i < b));

  it('warns for disjoint files and for pairwise overlap without an hour in all three', () => {
    const none = 'EURGBP was not compared with other pairs, no hour is in all three of EURGBP, EURUSD and GBPUSD';
    expect(checkCrossRates({ EURGBP: pick(eur.EURGBP, [0, 20]), EURUSD: pick(eur.EURUSD, [20, 40]), GBPUSD: pick(eur.GBPUSD, [40, 60]) })).toEqual({ problems: [], notCompared: [none] });
    expect(
      checkCrossRates({ EURGBP: pick(eur.EURGBP, [0, 20]), EURUSD: pick(eur.EURUSD, [10, 30]), GBPUSD: pick(eur.GBPUSD, [0, 10], [20, 30]) }),
    ).toEqual({ problems: [], notCompared: [none] });
  });

  it('gives no warning when one hour is shared', () => {
    expect(checkCrossRates({ EURGBP: pick(eur.EURGBP, [0, 20]), EURUSD: pick(eur.EURUSD, [19, 40]), GBPUSD: pick(eur.GBPUSD, [0, 60]) })).toEqual({
      problems: [],
      notCompared: [],
    });
  });

  for (const [which, day, month] of [
    ['first', 0, '2024-01'],
    ['last', 79, '2024-03'],
  ] as const) {
    it(`refuses a contradiction on the ${which} day, outside --from and --to`, async () => {
      const q = consistent(['USDJPY', 'USDCAD', 'CADJPY'], 80 * 24);
      q.CADJPY = q.CADJPY.map((c, i) =>
        Math.floor(i / 24) === day ? { ...c, o: roundPrice(c.o * 1.02, 3), h: roundPrice(c.h * 1.02, 3), l: roundPrice(c.l * 1.02, 3), c: roundPrice(c.c * 1.02, 3) } : c,
      );
      const r = await run([folder(files(q)), newOut(), '--lab-bars', '300', '--from', '2024-02-10', '--to', '2024-03-10']);
      expect(r).toMatchObject({ code: 1, out: '', reached: false });
      expect(r.err).toBe(`${REFUSED}CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month (worst: ${month}, 24 hours)\n`);
    });
  }
});

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Runs the real PAPER replay and returns exit code, stdout and the SHA-256 of stderr, result.json and report.md. */
async function pinned(fileSet: Record<string, string>, opts: string[]) {
  const out = newOut();
  const so: string[] = [];
  const se: string[] = [];
  const code = await main([folder(fileSet), out, ...opts], { stdout: (s) => void so.push(s), stderr: (s) => void se.push(s) });
  const read = (n: string) => (existsSync(join(out, n)) ? readFileSync(join(out, n), 'utf8') : '');
  return { code, stdout: so.join(''), hashes: [sha(se.join('')), sha(read('result.json')), sha(read('report.md'))] };
}

describe('agreeing files give the output of main byte for byte (r)', () => {
  it('without swaps', async () => {
    const r = await pinned(files(consistent(['USDJPY', 'USDCAD', 'CADJPY'], 310)), ['--lab-bars', '300', '--steps-per-bar', '1', '--warmup-steps', '20']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(
      'PAPER replay of strategy swaps: CADJPY (310 bars), USDCAD (310 bars), USDJPY (310 bars)\n0 swaps, verdict insufficient. Wrote result.json and report.md to the output folder\n',
    );
    expect(r.hashes).toEqual([
      'b083a6e99647f92ad7688df19ee5adf52c63b8a9ab5683efcf9ae5a7c9070207',
      'b04da6d33cbe681103d45349fadafbed1b62f5aa9adff27b0df7b57215e4fa19',
      'a67ebaf0f0de00d301c1f91740a8c1e5aefcaa50820fbe876a4a06aef6b64c75',
    ]);
  }, 120_000);

  it('with swaps, on prices with all the digits of a number', async () => {
    const series: Record<string, Candle[]> = {};
    (['EURUSD', 'GBPUSD', 'USDJPY'] as const).forEach((s, k) => {
      const rng = new Rng(400 + k);
      let p = { EURUSD: 1.1, GBPUSD: 1.3, USDJPY: 150 }[s];
      let drift = 0;
      const list: Candle[] = [];
      for (let i = 0; i < 1020; i++) {
        if (i % 120 === 0) drift = rng.next() < 0.5 ? -0.0004 : 0.0004;
        const o = p;
        p = o * (1 + drift + (rng.next() - 0.5) * 0.004);
        const wick = () => o * rng.next() * 0.0008;
        const h = Math.max(o, p) + wick();
        const l = Math.min(o, p) - wick();
        list.push({ t: T0 + i * H, o, h, l, c: p, v: 1 });
      }
      series[s] = list;
    });
    series.EURJPY = series.EURUSD.map((e, i) => {
      const j = series.USDJPY[i];
      const o = e.o * j.o;
      const c = e.c * j.c;
      return { t: e.t, o, h: Math.max(o, c), l: Math.min(o, c), c, v: 1 };
    });
    expect(series.EURJPY.some((c) => String(c.h).replace(/\D/g, '').length > 15)).toBe(true);
    const r = await pinned(files(series), ['--lab-bars', '900', '--refresh-bars', '24', '--steps-per-bar', '30', '--warmup-steps', '100']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(
      'PAPER replay of strategy swaps: EURJPY (1020 bars), EURUSD (1020 bars), GBPUSD (1020 bars), USDJPY (1020 bars)\n3 swaps, verdict insufficient. Wrote result.json and report.md to the output folder\n',
    );
    expect(r.hashes).toEqual([
      '84c3b87406bb5957705f9ebd149a26fc8e1d5dfeeae2f16be6f7e422dc1befe6',
      'b5f0423cf57c4c914d0c2f7a927091cfc02496d734019daab5c15d19ab800211',
      '37620c4cc0aeac3662c6a89a41e31824bc0940b44597dc79864618d62c1a168c',
    ]);
  }, 300_000);
});

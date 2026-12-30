import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Candle } from '../src/core/candles';
import { getInstrument, roundPrice } from '../src/core/instruments';
import { main, parseArgs, readPrices, type CliIo } from '../src/replay/cli';
import { checkCrossRates } from '../src/replay/crossRates';
import { runReplay } from '../src/replay/replay';
import { buildPayload, renderReport } from '../src/replay/report';

/** PAPER research only: every price here is invented. */

const T0 = Date.UTC(2024, 0, 1);
const H = 3_600_000;
const JAN = 31 * 24; // hours in January 2024; index JAN is 1 February 00:00 UTC
const root = mkdtempSync(join(tmpdir(), 'replay-cross-rates-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const REF: Record<string, number> = { EURUSD: 1.1, GBPUSD: 1.3, AUDUSD: 0.7, NZDUSD: 0.6, USDJPY: 150, USDCAD: 1.35, USDCHF: 0.9 };
const DOLLARS = Object.keys(REF);
const CROSSES = ['EURGBP', 'EURJPY', 'GBPJPY', 'AUDJPY', 'EURCHF', 'EURAUD', 'GBPCHF', 'CADJPY', 'AUDNZD'];

const dollarMid = (s: string, i: number) => REF[s] * (1 + 0.02 * Math.sin(i / 9 + s.charCodeAt(0) + s.charCodeAt(4)));
/** USD per one unit of the currency at bar i. */
function usd(ccy: string, i: number): number {
  if (ccy === 'USD') return 1;
  const direct = `${ccy}USD`;
  return direct in REF ? dollarMid(direct, i) : 1 / dollarMid(`USD${ccy}`, i);
}
const mid = (s: string, i: number) => (s in REF ? dollarMid(s, i) : usd(s.slice(0, 3), i) / usd(s.slice(3), i));

function bar(s: string, i: number): Candle {
  const d = getInstrument(s).digits;
  const m = mid(s, i);
  return { t: T0 + i * H, o: roundPrice(m, d), h: roundPrice(m * 1.0005, d), l: roundPrice(m * 0.9995, d), c: roundPrice(m, d), v: 1 };
}
const gen = (symbols: readonly string[], n: number): Record<string, Candle[]> => Object.fromEntries(symbols.map((s) => [s, Array.from({ length: n }, (_, i) => bar(s, i))]));
const ALL = [...DOLLARS, ...CROSSES];

/** The bar with every price times f, on the pair's grid. */
const scaled = (s: string, c: Candle, f: number): Candle => {
  const d = getInstrument(s).digits;
  return { ...c, o: roundPrice(c.o * f, d), h: roundPrice(c.h * f, d), l: roundPrice(c.l * f, d), c: roundPrice(c.c * f, d) };
};
const refused = (pair: string, a: string, b: string, months: number, worst: string, hours: number) =>
  `${pair} disagrees with ${a} and ${b} for 24 hours or more in ${months} calendar month${months > 1 ? 's' : ''} (worst: ${worst}, ${hours} hours)`;
/** Flat bars: n times the same prices. */
const flat = (n: number, o: number, h: number, l: number, c = o): Candle[] => Array.from({ length: n }, (_, i) => ({ t: T0 + i * H, o, h, l, c, v: 1 }));

describe('checkCrossRates', () => {
  it('(a) finds nothing in nine consistent crosses over 2,000 hours', () => {
    const series = gen(ALL, 2000);
    const before = JSON.stringify(series);
    expect(checkCrossRates(series)).toEqual({ problems: [], notCompared: [] });
    expect(JSON.stringify(series)).toBe(before);
  });

  it('(b) refuses a cross that stands still within the day and jumps at midnight', () => {
    const series = gen(ALL, 1200);
    series.CADJPY = series.CADJPY.map((c, i) => ({ ...series.CADJPY[i - (i % 24)], t: c.t }));
    const r = checkCrossRates(series);
    expect(r.notCompared).toEqual([]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/^CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 2 calendar months \(worst: 2024-01, \d+ hours\)$/);
  });

  it('(c) a dollar pair four hours early refuses exactly the crosses that follow from it', () => {
    const series = gen(ALL, 1200);
    series.AUDUSD = series.AUDUSD.slice(4).map((c) => ({ ...c, t: c.t - 4 * H }));
    const r = checkCrossRates(series);
    expect(r.notCompared).toEqual([]);
    expect(r.problems.map((p) => p.split(' ')[0])).toEqual(['AUDJPY', 'EURAUD', 'AUDNZD']);
    expect(r.problems[0]).toMatch(/^AUDJPY disagrees with AUDUSD and USDJPY /);
    expect(r.problems[1]).toMatch(/^EURAUD disagrees with EURUSD and AUDUSD /);
    expect(r.problems[2]).toMatch(/^AUDNZD disagrees with AUDUSD and NZDUSD /);
  });

  describe('(d) counts disagreeing hours per UTC calendar month', () => {
    const base = gen(['USDJPY', 'USDCAD', 'CADJPY'], 24 * 91);
    /** CADJPY with the bars at these indices moved up by 2% (or out on both sides). */
    const moved = (idx: number[], both = false) => {
      const set = new Set(idx);
      const CADJPY = base.CADJPY.map((c, i) => (!set.has(i) ? c : both ? { ...c, h: roundPrice(c.h * 1.02, 3), l: roundPrice(c.l * 0.98, 3) } : scaled('CADJPY', c, 1.02)));
      return checkCrossRates({ ...base, CADJPY });
    };
    const range = (from: number, n: number) => Array.from({ length: n }, (_, k) => from + k);
    const one = (months: number, worst: string, hours: number) => ({ problems: [refused('CADJPY', 'USDCAD', 'USDJPY', months, worst, hours)], notCompared: [] });
    const none = { problems: [], notCompared: [] };

    it('23 versus 24 hours within January', () => {
      expect(moved(range(0, 23))).toEqual(none);
      expect(moved(range(0, 24))).toEqual(one(1, '2024-01', 24));
      expect(moved(range(300, 24))).toEqual(one(1, '2024-01', 24));
    });
    it('23 on each side of the January/February boundary', () => {
      expect(moved([...range(JAN - 23, 23), ...range(JAN, 23)])).toEqual(none);
      // The last hour of January and the first of February belong to their own month.
      expect(moved([...range(JAN - 23, 23), ...range(JAN, 24)])).toEqual(one(1, '2024-02', 24));
      expect(moved([...range(JAN - 24, 24), ...range(JAN, 23)])).toEqual(one(1, '2024-01', 24));
    });
    it('23 then 24 and 24 then 31', () => {
      expect(moved([...range(0, 23), ...range(JAN + 100, 24)])).toEqual(one(1, '2024-02', 24));
      expect(moved([...range(0, 24), ...range(JAN + 100, 31)])).toEqual(one(2, '2024-02', 31));
      expect(moved([...range(0, 31), ...range(JAN + 100, 24)])).toEqual(one(2, '2024-01', 31));
    });
    it('a tie names the earliest month', () => {
      expect(moved([...range(0, 24), ...range(JAN + 100, 24)])).toEqual(one(2, '2024-01', 24));
      expect(moved([...range(0, 24), ...range(JAN + 100, 30), ...range(JAN + 29 * 24 + 10, 30)])).toEqual(one(3, '2024-02', 30));
    });
    it('a bar out on both sides counts once', () => {
      expect(moved(range(0, 23), true)).toEqual(none);
      expect(moved(range(0, 24), true)).toEqual(one(1, '2024-01', 24));
      expect(moved([...range(0, 12)], true).problems).toEqual([]);
    });
  });

  it('(e) allows exactly 5 thousandths beyond the flat dollar range, and not one step more', () => {
    const at = (h: number, l: number) => checkCrossRates({ USDJPY: flat(24, 120, 120, 120), USDCAD: flat(24, 1.2, 1.2, 1.2), CADJPY: flat(24, 100, h, l) }).problems;
    expect(at(100.5, 99.5)).toEqual([]);
    expect(at(100.501, 99.5)).toEqual([refused('CADJPY', 'USDCAD', 'USDJPY', 1, '2024-01', 24)]);
    expect(at(100.5, 99.499)).toEqual([refused('CADJPY', 'USDCAD', 'USDJPY', 1, '2024-01', 24)]);
    const eg = (h: number, l: number) => checkCrossRates({ EURUSD: flat(24, 1.2, 1.2, 1.2), GBPUSD: flat(24, 1.5, 1.5, 1.5), EURGBP: flat(24, 0.8, h, l) }).problems;
    expect(eg(0.804, 0.796)).toEqual([]);
    expect(eg(0.80401, 0.796)).toEqual([refused('EURGBP', 'EURUSD', 'GBPUSD', 1, '2024-01', 24)]);
    expect(eg(0.804, 0.79599)).toEqual([refused('EURGBP', 'EURUSD', 'GBPUSD', 1, '2024-01', 24)]);
    // 23 such hours are not enough.
    expect(checkCrossRates({ EURUSD: flat(23, 1.2, 1.2, 1.2), GBPUSD: flat(23, 1.5, 1.5, 1.5), EURGBP: flat(23, 0.8, 0.9, 0.7) }).problems).toEqual([]);
  });

  it('(f) uses dollar highs and lows on the right side for all nine crosses', () => {
    const D: Record<string, [number, number]> = {
      EURUSD: [1.09873, 1.10137],
      GBPUSD: [1.29825, 1.30097],
      USDJPY: [139.834, 140.309],
      USDCAD: [1.35935, 1.36237],
      USDCHF: [0.89855, 0.90126],
      AUDUSD: [0.66836, 0.67089],
      NZDUSD: [0.60943, 0.61137],
    };
    const X: Record<string, [number, number]> = {
      EURGBP: [0.84033, 0.85259],
      EURJPY: [152.872, 155.304],
      GBPJPY: [180.632, 183.45],
      AUDJPY: [92.993, 94.602],
      EURCHF: [0.98233, 0.99758],
      EURAUD: [1.62954, 1.6561],
      GBPCHF: [1.16071, 1.17837],
      CADJPY: [102.128, 103.733],
      AUDNZD: [1.08776, 1.10635],
    };
    const ranged = (s: string, [l, h]: [number, number]) => {
      const d = getInstrument(s).digits;
      const inside = roundPrice((l + h) / 2, d);
      return Array.from({ length: 24 }, (_, i) => ({ t: T0 + i * H, o: i % 2 ? inside : l, h, l, c: i % 2 ? h : inside, v: 1 }));
    };
    const series: Record<string, Candle[]> = {};
    for (const [s, r] of [...Object.entries(D), ...Object.entries(X)]) series[s] = ranged(s, r);
    expect(checkCrossRates(series)).toEqual({ problems: [], notCompared: [] });
    for (const [s, [l, h]] of Object.entries(X)) {
      const d = getInstrument(s).digits;
      const step = 10 ** -d;
      const up = checkCrossRates({ ...series, [s]: ranged(s, [l, roundPrice(h + step, d)]) }).problems;
      const down = checkCrossRates({ ...series, [s]: ranged(s, [roundPrice(l - step, d), h]) }).problems;
      expect(up, s).toHaveLength(1);
      expect(up[0], s).toMatch(new RegExp(`^${s} disagrees with [A-Z]{6} and [A-Z]{6} for 24 hours or more in 1 calendar month \\(worst: 2024-01, 24 hours\\)$`));
      expect(down, s).toEqual(up);
    }
  });

  it('(g) decides on the prices as read, also with more decimals than the grid', () => {
    const dollars = (a: string, [al, ah]: [number, number], b: string, [bl, bh]: [number, number]) => ({ [a]: flat(24, al, ah, al), [b]: flat(24, bl, bh, bl) });
    const eg = (last: number) =>
      checkCrossRates({
        ...dollars('EURUSD', [1.0624, 1.062755], 'GBPUSD', [1.2503, 1.2507]),
        EURGBP: flat(24, 0.85, 0.86, 0.85).map((c, i) => (i === 23 ? { ...c, h: last } : c)),
      }).problems;
    expect(eg(0.85425)).toEqual([]);
    expect(eg(0.854250001)).toEqual([refused('EURGBP', 'EURUSD', 'GBPUSD', 1, '2024-01', 24)]);
    const highs = (h: number) => checkCrossRates({ ...dollars('AUDUSD', [0.6419, 0.64205], 'NZDUSD', [0.6, 0.6002]), AUDNZD: flat(24, 1.07, h, 1.07) }).problems;
    expect(highs(1.07543375)).toEqual([]);
    expect(highs(1.075435)).toEqual([refused('AUDNZD', 'AUDUSD', 'NZDUSD', 1, '2024-01', 24)]);
    const lows = (l: number) => checkCrossRates({ ...dollars('AUDUSD', [0.6438, 0.6441], 'NZDUSD', [0.5998, 0.6]), AUDNZD: flat(24, 1.07, 1.074, l) }).problems;
    expect(lows(1.067635)).toEqual([]);
    expect(lows(1.067634999)).toEqual([refused('AUDNZD', 'AUDUSD', 'NZDUSD', 1, '2024-01', 24)]);
  });

  it('(h) compares only hours all three have, and names crosses without a dollar pair', () => {
    const base = gen(['EURUSD', 'USDJPY', 'USDCAD', 'EURJPY', 'CADJPY'], 200);
    base.CADJPY = base.CADJPY.map((c, i) => (i < 100 ? scaled('CADJPY', c, 1.02) : c));
    expect(checkCrossRates({ ...base, USDCAD: base.USDCAD.slice(77) })).toEqual({ problems: [], notCompared: [] });
    expect(checkCrossRates({ ...base, USDCAD: base.USDCAD.slice(76) })).toEqual({ problems: [refused('CADJPY', 'USDCAD', 'USDJPY', 1, '2024-01', 24)], notCompared: [] });
    // Missing hours elsewhere are not a warning.
    expect(checkCrossRates({ ...base, USDCAD: base.USDCAD.filter((_, i) => i % 2 === 0 || i >= 100) })).toEqual({ problems: [refused('CADJPY', 'USDCAD', 'USDJPY', 1, '2024-01', 50)], notCompared: [] });

    const without = (...gone: string[]) => checkCrossRates(Object.fromEntries(Object.entries(base).filter(([s]) => !gone.includes(s))));
    const msg = (pair: string, missing: string) => `${pair} was not compared with other pairs, no prices for: ${missing}`;
    expect(without('EURUSD', 'USDCAD')).toEqual({ problems: [], notCompared: [msg('EURJPY', 'EURUSD'), msg('CADJPY', 'USDCAD')] });
    expect(without('USDJPY')).toEqual({ problems: [], notCompared: [msg('EURJPY', 'USDJPY'), msg('CADJPY', 'USDJPY')] });
    expect(without('EURUSD', 'USDCAD', 'USDJPY')).toEqual({ problems: [], notCompared: [msg('EURJPY', 'EURUSD, USDJPY'), msg('CADJPY', 'USDCAD, USDJPY')] });
    // Dollar pairs alone or an absent cross: nothing to say.
    expect(without('EURJPY', 'CADJPY')).toEqual({ problems: [], notCompared: [] });
  });
});

const toCsv = (list: readonly Candle[]) =>
  ['time,open,high,low,close,volume', ...list.map((c) => [new Date(c.t).toISOString().slice(0, 16).replace('T', ' '), c.o, c.h, c.l, c.c, c.v].join(','))].join('\n') + '\n';

let n = 0;
function folder(series: Record<string, readonly Candle[]>): string {
  const dir = join(root, `prices-${++n}`);
  mkdirSync(dir);
  for (const [s, list] of Object.entries(series)) writeFileSync(join(dir, `${s}_H1.csv`), toCsv(list));
  return dir;
}

async function run(args: string[], replay?: CliIo['replay']) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s), replay });
  return { code, err: err.join(''), out: out.join('') };
}

const frozen = (list: readonly Candle[]) => list.map((c, i) => ({ ...list[i - (i % 24)], t: c.t }));
const LAB = ['--lab-bars', '300', '--steps-per-bar', '1', '--warmup-steps', '20'];
const PRIVATE = 'private /secret/path EURUSD 1.23456';

describe('the replay command', () => {
  it('(i) refuses contradicting files before anything runs, with one sanitized message', async () => {
    const s = gen(['USDJPY', 'USDCAD', 'CADJPY'], 400);
    const dir = folder({ ...s, CADJPY: frozen(s.CADJPY) });
    const out = join(root, 'out-i', 'nested');
    const spy = vi.fn<NonNullable<CliIo['replay']>>(async () => {
      throw new Error(PRIVATE);
    });
    const r = await run([dir, out], spy);
    expect(r.code).toBe(1);
    expect(spy).not.toHaveBeenCalled();
    expect(r.out).toBe('');
    expect(existsSync(join(root, 'out-i'))).toBe(false);
    const lines = r.err.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('');
    expect(lines[0]).toMatch(/^Error: The price files contradict each other, so nothing was run: CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month \(worst: 2024-01, \d+ hours\)$/);
    expect(lines[0]).toBe(`Error: The price files contradict each other, so nothing was run: ${checkCrossRates(readPrices(dir).series).problems[0]}`);
    for (const bad of [root, dir, '_H1', '.csv', 'file ', 'sha256']) expect(r.err).not.toContain(bad);

    // Consistent files reach the replay.
    const ok = await run([folder(s), join(root, 'out-i-ok')], spy);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(ok.out).toBe('PAPER replay of strategy swaps: CADJPY (400 bars), USDCAD (400 bars), USDJPY (400 bars)\n');
    expect(ok.err).toBe('Error: an unexpected problem stopped the replay\n');

    // Two contradictions in one message, in pair order.
    const m = gen(['EURUSD', 'GBPUSD', 'USDJPY', 'USDCAD', 'EURGBP', 'CADJPY'], 400);
    const two = await run([folder({ ...m, EURGBP: frozen(m.EURGBP), CADJPY: frozen(m.CADJPY) }), join(root, 'out-i-two')], spy);
    expect(two.code).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(two.out).toBe('');
    expect(two.err).toMatch(
      /^Error: The price files contradict each other, so nothing was run: EURGBP disagrees with EURUSD and GBPUSD for 24 hours or more in 1 calendar month \(worst: 2024-01, \d+ hours\); CADJPY disagrees with USDCAD and USDJPY for 24 hours or more in 1 calendar month \(worst: 2024-01, \d+ hours\)\n$/,
    );
    expect(existsSync(join(root, 'out-i-two'))).toBe(false);
  });

  it('(j) names a cross without its dollar pair and leaves the rest to the replay', async () => {
    const s = gen(['USDJPY', 'CADJPY'], 400);
    const dir = folder(s);
    const WARN = 'CADJPY was not compared with other pairs, no prices for: USDCAD\n';
    const order: string[] = [];
    const err: string[] = [];
    const spy = vi.fn<NonNullable<CliIo['replay']>>(async () => {
      order.push('replay');
      throw new Error(PRIVATE);
    });
    const code = await main([dir, join(root, 'out-j')], { stdout: () => undefined, stderr: (x) => void (err.push(x), order.push(x)), replay: spy });
    expect(code).toBe(1);
    expect(order).toEqual([WARN, 'replay', 'Error: an unexpected problem stopped the replay\n']);
    expect(err.join('')).not.toContain('private');

    const real = await run([dir, join(root, 'out-j-real'), ...LAB]);
    expect(real.code).toBe(1);
    expect(real.out).toBe('PAPER replay of strategy swaps: CADJPY (400 bars), USDJPY (400 bars)\n');
    const lines = real.err.split('\n').filter((l) => l !== '' && !/^progress \d+% \(\d+\/\d+ hours\)$/.test(l));
    expect(lines).toEqual(['CADJPY was not compared with other pairs, no prices for: USDCAD', 'Error: CADJPY cannot convert CAD to USD for its margin from the available closed history']);
    expect(real.err.startsWith(WARN)).toBe(true);
    expect(existsSync(join(root, 'out-j-real'))).toBe(false);
  }, 120_000);

  it('(k) consistent files give the same output and result files as before', async () => {
    const dir = folder(gen(['USDJPY', 'USDCAD', 'CADJPY'], 310));
    const outDir = join(root, 'out-k');
    const argv = [dir, outDir, ...LAB];
    const r = await run(argv);
    expect(r.code).toBe(0);
    for (const line of r.err.split('\n').slice(0, -1)) expect(line).toMatch(/^progress \d+% \(\d+\/\d+ hours\)$/);
    expect(r.err.endsWith('\n')).toBe(true);

    const fresh = readPrices(dir);
    expect(fresh.problems).toEqual([]);
    const payload = buildPayload(await runReplay(fresh.series, parseArgs(argv).overrides), fresh.data);
    expect(r.out).toBe(
      `PAPER replay of strategy swaps: CADJPY (310 bars), USDCAD (310 bars), USDJPY (310 bars)\n${payload.swaps} swaps, verdict ${payload.summary.verdict}. Wrote result.json and report.md to the output folder\n`,
    );
    expect(readFileSync(join(outDir, 'result.json'), 'utf8')).toBe(JSON.stringify(payload, null, 2) + '\n');

    // The report is the base report with protocol version 2's week rule, its added block and the verdict's week count.
    const OLD_LIMIT = '- Weeks are assigned by swap date (Monday 00:00 UTC), not by trade dates.';
    const NEW_LIMIT = '- Weeks are assigned by trade close: each trade counts in the calendar week in which it closed (weeks start Monday 00:00 UTC).';
    const SENTENCE = 'Results are counted in the calendar week in which each trade closed, so overlapping follow-up windows do not count twice.';
    const md = readFileSync(join(outDir, 'report.md'), 'utf8');
    const base = renderReport(payload);
    const verdict = base.split('\n').find((l) => l.startsWith('Verdict: '))!;
    const s = payload.summary;
    const c = s.counts;
    const need = payload.protocol.minCaseTrades;
    const added = [
      SENTENCE,
      '',
      `Overlap: ${s.overlap.overlapping} of ${c.ok} comparable swap moments overlap another one; at most ${s.overlap.maxActive} are active in one week.`,
      '',
      'Dropped for too little evidence:',
      '',
      `- the current variant has fewer than ${need} trades: ${c.thinCurrent}`,
      `- the shadow variant has fewer than ${need} trades: ${c.thinShadow}`,
      `- both variants have fewer than ${need} trades: ${c.thinBoth}`,
      `- the prices end before the window does: ${c.incomplete}`,
      '',
      `comparable: ${c.ok} of ${c.all} swap moments`,
      '',
      '',
    ].join('\n');
    expect(md).toBe(base.replace(`\n${OLD_LIMIT}\n`, `\n${NEW_LIMIT}\n`).replace('\n## Summary\n', `\n${added}## Summary\n`).replace(`\n${verdict}\n`, `\n${verdict} Weeks in the series: ${s.weekly.weeks}.\n`));
  }, 120_000);
});

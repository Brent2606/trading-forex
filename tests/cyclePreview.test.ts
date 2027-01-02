import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../scripts/cycle/cli';
import { renderCycle, renderPreview } from '../scripts/cycle/report';
import { FALLBACK_TEXT, previewCycle, runCycle, type CyclePreview } from '../scripts/cycle/run';
import { Rng } from '../src/core/rng';
import { analyse, outlook, type Cluster } from '../src/diagnosis/analyse';
import { genomeFingerprint } from '../src/memory/fingerprint';
import { serializeRecord } from '../src/memory/store';
import type { MemoryRecord } from '../src/memory/types';
import { candles, donchian, hashOf, marketHours, pair, planMemory, prices, strategyRecord, testRecord, utc } from './cycleFixtures';

/**
 * W-21: the preview of a learning cycle. Every price here is invented from fixed seeds over explicit UTC hours;
 * nothing reads the host clock, the network or real data. A test labelled as real is refusal metadata only.
 *
 * The backtest spy records the bars every real runBacktest call gets and calls through. The fs spy records every
 * path opened or read whole and, when asked, appends one byte to a named file after its fstat and before its first
 * readSync, so that the file grows while it is read.
 */
const spy = vi.hoisted(() => ({ latest: [] as number[], opens: [] as string[], reads: [] as string[], grow: null as string | null, fds: new Map<number, string>(), armed: new Set<number>() }));
vi.mock('../src/core/backtest', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/core/backtest')>();
  return {
    ...mod,
    runBacktest: (cfg: Parameters<typeof mod.runBacktest>[0]) => {
      spy.latest.push(cfg.candles.length === 0 ? -Infinity : cfg.candles[cfg.candles.length - 1].t);
      return mod.runBacktest(cfg);
    },
  };
});
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const openSync = ((...a: Parameters<typeof fs.openSync>) => {
    spy.opens.push(String(a[0]));
    const fd = fs.openSync(...a);
    spy.fds.set(fd, String(a[0]));
    return fd;
  }) as typeof fs.openSync;
  const fstatSync = ((...a: unknown[]) => {
    const out = (fs.fstatSync as (...b: unknown[]) => unknown)(...a);
    const fd = a[0] as number;
    if (spy.grow !== null && spy.fds.get(fd) === spy.grow) spy.armed.add(fd);
    return out;
  }) as typeof fs.fstatSync;
  const readSync = ((...a: unknown[]) => {
    const fd = a[0] as number;
    if (spy.armed.delete(fd)) fs.appendFileSync(spy.fds.get(fd)!, 'x');
    return (fs.readSync as (...b: unknown[]) => number)(...a);
  }) as typeof fs.readSync;
  const readFileSync = ((...a: Parameters<typeof fs.readFileSync>) => {
    spy.reads.push(String(a[0]));
    return (fs.readFileSync as (...b: unknown[]) => unknown)(...a);
  }) as typeof fs.readFileSync;
  const mocked = { ...fs, openSync, fstatSync, readSync, readFileSync };
  return { ...mocked, default: mocked };
});

beforeEach(() => {
  spy.latest.length = 0;
  spy.opens.length = 0;
  spy.reads.length = 0;
  spy.grow = null;
  spy.fds.clear();
  spy.armed.clear();
});

const DAY = 86_400_000;
const root = mkdtempSync(join(tmpdir(), 'cycle-preview-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let fileCount = 0;
const put = (name: string, data: string | Uint8Array) => {
  const p = join(root, `${++fileCount}-${name}`);
  writeFileSync(p, data);
  return p;
};
function run(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(args, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) });
  return { code, out: out.join(''), err: err.join('') };
}
const text = (records: readonly MemoryRecord[]) => records.map((r) => serializeRecord(r) + '\n').join('');

// ---------------------------------------------------------------------------
// The outlook on whole numbers
// ---------------------------------------------------------------------------

/** A Wednesday noon, so that every trade lies in its own week. */
const W0 = utc('2010-01-06', 12);
const weekly = (rs: readonly number[]) => rs.map((rAfter, k) => ({ time: W0 + k * 7 * DAY, rAfter }));
const alternating = (n: number, a: number) => weekly(Array.from({ length: n }, (_, k) => (k % 2 === 0 ? a : -a)));
const SEEN = 350 * DAY;

describe('outlook: whole-number boundaries', () => {
  const seen = alternating(50, 0.5);

  it('needs 1400, 350 and 210 days for targets 0.1, 0.2 and 0.4: yes at the boundary, no one millisecond short', () => {
    for (const [target, days, short] of [
      [0.1, 1400, ['spread']],
      [0.2, 350, ['spread']],
      [0.4, 210, ['trades']],
    ] as const) {
      for (const cluster of ['day', 'week'] as Cluster[]) {
        const at = outlook(seen, SEEN, days * DAY, target, cluster);
        expect(at).toEqual({ canShow: 'yes', short: [], seenCount: 50, expectedTrades: Math.floor((50 * days) / 350), neededDays: days });
        expect(outlook(seen, SEEN, days * DAY - 1, target, cluster)).toEqual({ canShow: 'no', short, seenCount: 50, expectedTrades: Math.floor((50 * days * DAY - 50) / SEEN), neededDays: days });
      }
    }
  });

  it('decides the ±0.1375 R series against a target of 0.055 R exactly, where floating point is off by a hair', () => {
    const s = alternating(50, 0.1375);
    // 2.8 standard errors are exactly the target at the length of the selection.
    expect(outlook(s, SEEN, SEEN, 0.055, 'week')).toEqual({ canShow: 'yes', short: [], seenCount: 50, expectedTrades: 50, neededDays: 350 });
    expect(outlook(s, SEEN, SEEN - 1, 0.055, 'week').short).toEqual(['spread']);
  });

  it('rounds results and target to whole micro-R as analyse does', () => {
    const base = outlook(seen, SEEN, 300 * DAY, 0.2, 'week');
    expect(outlook(weekly(seen.map((t) => (t.rAfter > 0 ? 0.5000004 : -0.4999996))), SEEN, 300 * DAY, 0.2000004, 'week')).toEqual(base);
    expect(outlook(seen, SEEN, 350 * DAY, 0.2000004, 'week').canShow).toBe('yes');
    expect(outlook(seen, SEEN, 350 * DAY, 0.1999996, 'week').canShow).toBe('yes');
    expect(outlook(seen, SEEN, 350 * DAY, 0.199999, 'week').canShow).toBe('no');
  });

  it('floors the expected trades: 29 falls short of 30, 30 does not', () => {
    const t = outlook(seen, SEEN, 210 * DAY - 1, 0.4, 'week');
    expect([t.expectedTrades, t.short]).toEqual([29, ['trades']]);
    expect(outlook(seen, SEEN, 210 * DAY, 0.4, 'week').expectedTrades).toBe(30);
  });

  it('names each shortfall alone and both together', () => {
    expect(outlook(seen, SEEN, 209 * DAY, 0.4, 'week').short).toEqual(['trades']);
    expect(outlook(seen, SEEN, 349 * DAY, 0.2, 'week').short).toEqual(['spread']);
    expect(outlook(seen, SEEN, 100 * DAY, 0.1, 'week')).toEqual({ canShow: 'no', short: ['trades', 'spread'], seenCount: 50, expectedTrades: 14, neededDays: 1400 });
  });

  it('says nothing with fewer than 30 trades, one cluster or no spread, and names why', () => {
    const unknown = (short: string[], seenCount: number) => ({ canShow: 'unknown', short, seenCount, expectedTrades: null, neededDays: null });
    expect(outlook(alternating(29, 0.5), SEEN, 5000 * DAY, 0.2, 'week')).toEqual(unknown(['trades'], 29));
    const oneWeek = (n: number) => Array.from({ length: n }, (_, k) => ({ time: W0 + k * 3_600_000, rAfter: k % 2 === 0 ? 0.5 : -0.5 }));
    expect(outlook(oneWeek(30), SEEN, 5000 * DAY, 0.2, 'week')).toEqual(unknown(['spread'], 30));
    expect(outlook(oneWeek(29), SEEN, 5000 * DAY, 0.2, 'week')).toEqual(unknown(['trades', 'spread'], 29));
    expect(outlook(weekly(Array(50).fill(0.5)), SEEN, 5000 * DAY, 0.2, 'week')).toEqual(unknown(['spread'], 50));
    expect(outlook([], SEEN, 5000 * DAY, 0.2, 'day')).toEqual(unknown(['trades', 'spread'], 0));
  });

  it('does not depend on the mean: a shift by whole micro-R changes nothing', () => {
    for (const shift of [0.123456, -0.3, 2]) {
      const moved = weekly(seen.map((t) => t.rAfter + shift));
      for (const days of [100, 349, 350, 1400]) expect(outlook(moved, SEEN, days * DAY, 0.2, 'week')).toEqual(outlook(seen, SEEN, days * DAY, 0.2, 'week'));
    }
  });

  it('refuses lengths that are not whole milliseconds', () => {
    expect(() => outlook(seen, 0, DAY, 0.2)).toThrow(RangeError);
    expect(() => outlook(seen, SEEN, -1, 0.2)).toThrow(RangeError);
    expect(() => outlook(seen, SEEN, 0.5, 0.2)).toThrow(RangeError);
    expect(() => outlook(seen, SEEN, DAY, Number.NaN)).toThrow(RangeError);
    expect(() => outlook(seen, SEEN, Number.POSITIVE_INFINITY, 0.2)).toThrow(RangeError);
    expect(() => outlook(seen, Number.POSITIVE_INFINITY, DAY, 0.2)).toThrow(RangeError);
  });

  it('takes whole lengths beyond 2^53 milliseconds, also the ones its own needed days give', () => {
    const wide = alternating(50, 100);
    const year = 365 * DAY;
    const days = outlook(wide, year, DAY, 0.05, 'week').neededDays!;
    expect(days).toBe(233_600_000);
    expect(days * DAY).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
    expect(BigInt(days * DAY)).toBe(BigInt(days) * BigInt(DAY));
    expect(BigInt((days - 1) * DAY)).toBe(BigInt(days - 1) * BigInt(DAY));
    expect(outlook(wide, year, days * DAY, 0.05, 'week')).toEqual({ canShow: 'yes', short: [], seenCount: 50, expectedTrades: Number((50n * BigInt(days * DAY)) / BigInt(year)), neededDays: days });
    expect(outlook(wide, year, (days - 1) * DAY, 0.05, 'week')).toMatchObject({ canShow: 'no', short: ['spread'], neededDays: days });
    // The largest whole double still is a length; counts beyond 2^53 are never rounded up (trades) or down (days).
    const huge = outlook(alternating(50, 1e6), year, Number.MAX_VALUE, 1e-6, 'week');
    expect(huge.canShow).toBe('yes');
    expect(BigInt(huge.expectedTrades!)).toBeLessThanOrEqual((50n * BigInt(Number.MAX_VALUE)) / BigInt(year));
    expect(huge.neededDays!).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
    expect(Number.isInteger(huge.neededDays!)).toBe(true);
  });
});

describe('outlook: needed days for 300 seeded series per cluster', () => {
  for (const cluster of ['day', 'week'] as Cluster[]) {
    it(`is yes at the needed days and no one day earlier, whatever the current length (${cluster})`, () => {
      let checked = 0;
      let crossed = 0;
      for (let seed = 1; seed <= 300; seed++) {
        const rng = new Rng(seed + (cluster === 'day' ? 0 : 1000));
        const n = 30 + Math.floor(rng.next() * 120);
        const seenDays = 365 + Math.floor(rng.next() * 1500);
        const B = seenDays * DAY;
        const trades = Array.from({ length: n }, () => ({ time: utc('2005-01-03') + Math.floor(rng.next() * B), rAfter: Math.round((rng.normal() * 1.2 + 0.05) * 1e6) / 1e6 }));
        const target = (50 + Math.floor(rng.next() * 451)) / 1000;
        const now = outlook(trades, B, Math.floor(rng.next() * 3000) * DAY, target, cluster);
        if (now.canShow === 'unknown') continue;
        const needed = now.neededDays!;
        expect(outlook(trades, B, needed * DAY, target, cluster).canShow).toBe('yes');
        if (needed > 0) expect(outlook(trades, B, (needed - 1) * DAY, target, cluster).canShow).toBe('no');
        for (const other of [0, 1, needed, 5000]) expect(outlook(trades, B, other * DAY, target, cluster).neededDays).toBe(needed);
        checked++;
        // At equal lengths the spread limit is analyse's minimum detectable result: compare away from ties.
        const a = analyse({ tries: 1, targetR: target, checksFailed: false, trades: trades.map((t) => ({ ...t, symbol: 'EURUSD', segment: 'test' as const, rBefore: t.rAfter, regime: null })) }, cluster);
        if (a.minDetectableR !== null && Math.abs(a.minDetectableR - target) > 1e-9) {
          expect(outlook(trades, B, B, target, cluster).short.includes('spread')).toBe(a.minDetectableR > target);
          crossed++;
        }
      }
      expect(checked).toBeGreaterThan(250);
      expect(crossed).toBeGreaterThan(250);
    });
  }
});

// ---------------------------------------------------------------------------
// The preview of a written plan
// ---------------------------------------------------------------------------

const GENOMES = [donchian(5), donchian(20), donchian(60)];
const IDS = GENOMES.map(genomeFingerprint);
const FROM = '2010-01-01';
const TO = '2011-12-31';
const SPLIT = utc('2011-01-01');
const bars = (from: string, to: string, reseed?: number) => candles(marketHours(utc(from), utc(to) + DAY), { seed: 10, start: 1.3, reseedAt: reseed === undefined ? undefined : { t: SPLIT, seed: reseed } });
const BYTES = prices([pair('EURUSD', bars(FROM, TO))]);
const records = (bytes: Uint8Array, o: { id?: string; targetMilliR?: number; to?: string } = {}): MemoryRecord[] => [
  ...GENOMES.map((g) => strategyRecord(g)),
  testRecord({ id: o.id ?? 't-cycle', from: FROM, to: o.to ?? TO, testFrom: '2011-01-01', sha: hashOf(bytes), targetMilliR: o.targetMilliR ?? 100, strategies: IDS }),
];
/** The seed-10 bars, flat outside one trading week of the selection part: every selection trade lies in that week. */
const WEEK = [utc('2010-07-12', 0), utc('2010-07-16', 21)];
const flat = (bs: ReturnType<typeof candles>) => {
  let level = bs.find((b) => b.t >= WEEK[0])!.o;
  return bs.map((b) => {
    if (b.t >= WEEK[0] && b.t <= WEEK[1]) {
      level = b.c;
      return b;
    }
    return { ...b, o: level, h: level, l: level, c: level };
  });
};
const FLAT_BARS = flat(bars(FROM, TO));
const FLAT_BYTES = prices([pair('EURUSD', FLAT_BARS, { spreadPips: 3 }), pair('GBPUSD', FLAT_BARS, { spreadPips: 3 })]);
const FLAT_RECORDS: MemoryRecord[] = [strategyRecord(GENOMES[0]), testRecord({ id: 't-cycle', from: FROM, to: TO, testFrom: '2011-01-01', sha: hashOf(FLAT_BYTES), strategies: [IDS[0]] })];
const FLAT_MEMORY = planMemory([GENOMES[0]], { from: FROM, to: TO, testFrom: '2011-01-01', sha: hashOf(FLAT_BYTES) });
const ok = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => {
  if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
};

describe('previewCycle', () => {
  const m = planMemory(GENOMES, { from: FROM, to: TO, testFrom: '2011-01-01', sha: hashOf(BYTES) });

  it('chooses the variant show chooses, a later one here, and runs no variant on a bar of the test part', () => {
    const p = ok(previewCycle(m, 't-cycle', BYTES));
    expect(spy.latest.length).toBe(3);
    expect(spy.latest.every((t) => t < SPLIT)).toBe(true);
    const full = ok(runCycle(m, 't-cycle', BYTES));
    expect([p.chosen, p.fallback]).toEqual([full.chosen, full.fallback]);
    expect(p.chosen).not.toBe([...IDS].sort()[0]);
    expect(p.fallback).toBe(false);
    const chosen = full.selection.find((v) => v.id === p.chosen)!;
    expect(p.outlook.seenCount).toBe(chosen.count);
    expect([p.testId, p.invented, p.from, p.to, p.testFrom, p.testDays, p.targetR]).toEqual(['t-cycle', true, FROM, TO, '2011-01-01', 365, 0.1]);
  });

  it('gives the same preview whatever the prices of the test part are', () => {
    // Reseeded from the split and raised by 100 pips, so that every test-part value differs, its first open included.
    const base = bars(FROM, TO);
    const up = (x: number) => Math.round((x + 0.01) * 1e6) / 1e6;
    const changed = bars(FROM, TO, 999).map((b) => (b.t < SPLIT ? b : { ...b, o: up(b.o), h: up(b.h), l: up(b.l), c: up(b.c) }));
    expect(changed.map((b) => b.t)).toEqual(base.map((b) => b.t));
    let testBars = 0;
    changed.forEach((b, i) => {
      expect(b.h).toBeGreaterThanOrEqual(Math.max(b.o, b.c, b.l));
      expect(b.l).toBeLessThanOrEqual(Math.min(b.o, b.c));
      if (b.t < SPLIT) expect(b).toEqual(base[i]);
      else {
        testBars++;
        for (const k of ['o', 'h', 'l', 'c'] as const) expect(b[k]).not.toBe(base[i][k]);
      }
    });
    expect(testBars).toBeGreaterThan(6000);
    const other = prices([pair('EURUSD', changed)]);
    expect(other).not.toEqual(BYTES);
    const m2 = planMemory(GENOMES, { from: FROM, to: TO, testFrom: '2011-01-01', sha: hashOf(other) });
    expect(previewCycle(m2, 't-cycle', other)).toEqual(previewCycle(m, 't-cycle', BYTES));
    expect(ok(runCycle(m2, 't-cycle', other)).analysis).not.toEqual(ok(runCycle(m, 't-cycle', BYTES)).analysis);
  });

  it('counts a test part of unequal length with a leap day, and a target of 123 milli-R', () => {
    const bytes = prices([pair('EURUSD', bars(FROM, '2012-12-31'))]);
    const m3 = planMemory(GENOMES, { from: FROM, to: '2012-12-31', testFrom: '2011-01-01', sha: hashOf(bytes), targetMilliR: 123 });
    const p = ok(previewCycle(m3, 't-cycle', bytes));
    expect([p.testDays, p.targetR]).toEqual([731, 0.123]);
    expect(renderPreview(p)).toContain('- target after costs: 0.123 R\n');
    expect(renderPreview(p)).toContain('and it has 731 days\n');
  });

  it('falls back to the variant show falls back to when all selection trades lie in one week, and says nothing', () => {
    const p = ok(previewCycle(FLAT_MEMORY, 't-cycle', FLAT_BYTES));
    const full = ok(runCycle(FLAT_MEMORY, 't-cycle', FLAT_BYTES));
    expect([p.chosen, p.fallback]).toEqual([IDS[0], true]);
    expect([full.chosen, full.fallback]).toEqual([IDS[0], true]);
    expect(p.outlook.seenCount).toBeGreaterThanOrEqual(30);
    expect(p.outlook).toEqual({ canShow: 'unknown', short: ['spread'], seenCount: p.outlook.seenCount, expectedTrades: null, neededDays: null });
  });

  it('refuses as runCycle does, before any variant runs', () => {
    const changed = BYTES.slice();
    changed[changed.length - 3] ^= 1;
    expect(previewCycle(m, 't-cycle', changed)).toEqual({ ok: false, code: 'input-hash' });
    expect(previewCycle(m, 'nope', BYTES)).toEqual({ ok: false, code: 'test-unknown' });
    expect(spy.latest).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The report of a preview
// ---------------------------------------------------------------------------

function preview(o: CyclePreview['outlook'], fallback = false): CyclePreview {
  return { ok: true, testId: 't-x', invented: true, from: '2010-01-01', to: '2012-12-31', testFrom: '2011-01-01', testDays: 731, targetR: 0.123, chosen: 'abc', fallback, outlook: o };
}
const BODY = (seen: string, expected: string, needed: string) =>
  [
    '',
    '# Preview of a learning cycle',
    '',
    '- test: t-x',
    '- prices: invented; this preview says nothing about a real market',
    '- period: 2010-01-01 to 2012-12-31',
    '- split: the test part starts on 2011-01-01; no variant ran on a bar of the test part',
    '- target after costs: 0.123 R',
    '- chosen variant: abc',
    `- selection trades of the chosen variant: ${seen}`,
    `- expected trades in the test part: ${expected} (at least 30 needed)`,
    `- length the test part needs for both limits: at least ${needed} days, and it has 731 days`,
    '',
    'This preview predicts no verdict. It assumes that the test part trades at the same pace and with the same weekly spread of results after costs as the selection part of the chosen variant.',
    'A test part that is too short can still pass, and one that is long enough can still fail.',
  ].join('\n');

describe('renderPreview', () => {
  const what = 'variant abc and its target of 0.123 R after costs';
  it('yes', () => {
    expect(renderPreview(preview({ canShow: 'yes', short: [], seenCount: 61, expectedTrades: 122, neededDays: 400 }))).toBe(
      `Yes: the test part is long enough for ${what}: at least 30 expected trades and 2.8 expected standard errors of at most the target.\nNext step: run the cycle with show and record; a long enough test part is no sign that the rule has an edge.\n` + BODY('61', '122', '400') + '\n',
    );
  });
  const NO_NEXT = 'Next step: plan a longer test part, or a rule that trades more often.';
  const UNKNOWN_NEXT = 'Next step: plan a longer selection part, so that it holds enough trades with a computable weekly spread.';
  const cases: [CyclePreview['outlook'], string, string][] = [
    [{ canShow: 'no', short: ['trades'], seenCount: 31, expectedTrades: 29, neededDays: 800 }, `No: the test part is too short for ${what}: fewer than 30 expected trades.\n${NO_NEXT}`, BODY('31', '29', '800')],
    [{ canShow: 'no', short: ['spread'], seenCount: 90, expectedTrades: 180, neededDays: 1000 }, `No: the test part is too short for ${what}: an expected 2.8 standard errors above the target.\n${NO_NEXT}`, BODY('90', '180', '1000')],
    [{ canShow: 'no', short: ['trades', 'spread'], seenCount: 30, expectedTrades: 0, neededDays: 9000 }, `No: the test part is too short for ${what}: fewer than 30 expected trades and an expected 2.8 standard errors above the target.\n${NO_NEXT}`, BODY('30', '0', '9000')],
    [{ canShow: 'unknown', short: ['trades'], seenCount: 12, expectedTrades: null, neededDays: null }, `Unknown: nothing can be said for ${what}: fewer than 30 selection trades.\n${UNKNOWN_NEXT}`, BODY('12', '–', '–')],
    [{ canShow: 'unknown', short: ['spread'], seenCount: 40, expectedTrades: null, neededDays: null }, `Unknown: nothing can be said for ${what}: no computable weekly spread of the selection trades.\n${UNKNOWN_NEXT}`, BODY('40', '–', '–')],
    [{ canShow: 'unknown', short: ['trades', 'spread'], seenCount: 1, expectedTrades: null, neededDays: null }, `Unknown: nothing can be said for ${what}: fewer than 30 selection trades and no computable weekly spread of the selection trades.\n${UNKNOWN_NEXT}`, BODY('1', '–', '–')],
  ];
  for (const [o, opening, body] of cases) {
    it(`${o.canShow} ${o.short.join(' and ')}`, () => {
      expect(renderPreview(preview(o))).toBe(`${opening}\n${body}\n`);
    });
  }

  it('adds the fallback text, here for 30 trades in one week', () => {
    const oneWeek = Array.from({ length: 30 }, (_, k) => ({ time: W0 + k * 3_600_000, rAfter: k % 2 === 0 ? 0.5 : -0.5 }));
    const o = outlook(oneWeek, SEEN, 731 * DAY, 0.123, 'week');
    const out = renderPreview(preview(o, true));
    expect(out).toBe(`Unknown: nothing can be said for ${what}: no computable weekly spread of the selection trades.\n${UNKNOWN_NEXT}\n${BODY('30', '–', '–')}\n\n${FALLBACK_TEXT}\n`);
  });
});

// ---------------------------------------------------------------------------
// The preview command
// ---------------------------------------------------------------------------

describe('cycle command: preview', () => {
  const memory = text(records(BYTES));

  it('prints the preview with exit code 0, runs nothing on the test part and changes no input', () => {
    const file = put('m.jsonl', memory);
    const priceFile = put('p.json', BYTES);
    const r = run('preview', file, 't-cycle', priceFile);
    expect(r).toEqual({ code: 0, out: renderPreview(ok(previewCycle(planMemory(GENOMES, { from: FROM, to: TO, testFrom: '2011-01-01', sha: hashOf(BYTES) }), 't-cycle', BYTES))), err: '' });
    expect(spy.latest.every((t) => t < SPLIT)).toBe(true);
    expect(spy.reads).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(memory);
    expect(readFileSync(priceFile).equals(Buffer.from(BYTES))).toBe(true);
    // show still prints the full report, as before.
    expect(run('show', file, 't-cycle', priceFile).out).toBe(renderCycle(ok(runCycle(planMemory(GENOMES, { from: FROM, to: TO, testFrom: '2011-01-01', sha: hashOf(BYTES) }), 't-cycle', BYTES))));
  });

  it('prints an unknown preview with the fallback text, with exit code 0', () => {
    const file = put('m.jsonl', text(FLAT_RECORDS));
    const priceFile = put('p.json', FLAT_BYTES);
    const r = run('preview', file, 't-cycle', priceFile);
    const seen = ok(previewCycle(FLAT_MEMORY, 't-cycle', FLAT_BYTES)).outlook.seenCount;
    const what = `variant ${IDS[0]} and its target of 0.100 R after costs`;
    expect(r).toEqual({ code: 0, out: renderPreview(ok(previewCycle(FLAT_MEMORY, 't-cycle', FLAT_BYTES))), err: '' });
    expect(seen).toBeGreaterThanOrEqual(30);
    expect(r.out.startsWith(`Unknown: nothing can be said for ${what}: no computable weekly spread of the selection trades.\nNext step: plan a longer selection part, so that it holds enough trades with a computable weekly spread.\n`)).toBe(true);
    expect(r.out).toContain(`- chosen variant: ${IDS[0]}\n- selection trades of the chosen variant: ${seen}\n- expected trades in the test part: – (at least 30 needed)\n- length the test part needs for both limits: at least – days, and it has 365 days\n`);
    expect(r.out.endsWith(`\n\n${FALLBACK_TEXT}\n`)).toBe(true);
    expect(spy.latest.every((t) => t < SPLIT)).toBe(true);
  });

  it('gives the same refusal codes as show and record, with exit code 1', () => {
    const changed = put('p.json', BYTES.slice(0, -1));
    const file = put('m.jsonl', memory);
    // Malformed bytes whose hash the test does commit to.
    const malformed = BYTES.slice(0, -1);
    const malformedMemory = put('m.jsonl', text(records(malformed)));
    for (const cmd of [['preview'], ['show'], ['record', 'r-1', '2020-01-10']]) {
      expect(run(cmd[0], malformedMemory, 't-cycle', put('p.json', malformed), ...cmd.slice(1))).toEqual({ code: 1, out: '', err: 'refused: input-invalid\n' });
    }
    for (const [id, price, err] of [
      ['t-cycle', changed, 'refused: input-hash\n'],
      ['nope', put('p.json', BYTES), 'refused: test-unknown\n'],
      [IDS[0], put('p.json', BYTES), 'refused: test-unknown\n'],
      ['t-cycle', join(root, 'missing.json'), 'cannot read the price file\n'],
    ]) {
      const p = run('preview', file, id, price);
      const s = run('show', file, id, price);
      const rec = run('record', file, id, price, 'r-1', '2020-01-10');
      for (const r of [p, s, rec]) expect(r).toEqual({ code: 1, out: '', err });
    }
  });

  it('prints the usage with exit code 2', () => {
    const u = run();
    expect(u.code).toBe(2);
    expect(u).toEqual({
      code: 2,
      out: '',
      err: [
        'Usage:',
        '  preview MEMORY_FILE TEST_ID PRICE_FILE',
        '      print whether the test part of test TEST_ID is long enough for its target, from the variant show would choose;',
        '      no variant runs on a bar of the test part',
        '  show MEMORY_FILE TEST_ID PRICE_FILE',
        '      print the report of one learning-cycle round of test TEST_ID on the prices in PRICE_FILE',
        '  record MEMORY_FILE TEST_ID PRICE_FILE RESULT_ID DATE',
        '      print the result record of that round as one JSON line, with ID RESULT_ID and DATE as YYYY-MM-DD',
        'Invented prices only: a test whose data is not synthetic is refused, real prices are locked.',
        'Nothing is written: add the printed line to the memory as a separate step, with the add command of src/memory/cli.ts.',
        'Build and run it with:',
        '  npx vite build --ssr scripts/cycle/cli.ts --outDir <folder outside the checkout>',
        '  node <folder>/cli.js <command> ...',
        '',
      ].join('\n'),
    });
    for (const args of [['preview'], ['preview', 'a', 'b'], ['preview', 'a', 'b', 'c', 'd'], ['toString', 'a', 'b', 'c']]) expect(run(...args)).toEqual({ code: 2, out: '', err: u.err });
  });

  it('keeps real prices locked for all three commands, before the price file is opened', () => {
    const real = testRecord({ id: 't-real', from: '2012-01-01', to: '2013-12-31', testFrom: '2013-01-01', synthetic: false, strategies: IDS });
    const realResult: MemoryRecord = { kind: 'result', id: 'r-real', at: '2020-02-01', test: 't-real', outcome: 'failed', reasons: ['too-little-evidence'], border: false, metrics: { trades: 1, beforeCosts: { meanR: null, t: null }, afterCosts: { meanR: null, t: null }, minDetectableR: null }, note: null };
    const correction: MemoryRecord = { kind: 'correction', id: 'c-real', at: '2020-02-01', corrects: 't-real', note: 'Withdrawn.' };
    const base = records(BYTES);
    const layouts: [string, MemoryRecord[]][] = [
      ['real after', [...base, real]],
      ['real first', [...base.slice(0, 3), real, base[3]]],
      ['real resolved', [...base, real, realResult]],
      ['real withdrawn', [...base, real, correction]],
    ];
    const LOCK = 'refused: real prices are locked, this command runs invented prices only\n';
    for (const [name, recs] of layouts) {
      const file = put('m.jsonl', text(recs));
      const priceFile = put('p.json', BYTES);
      for (const cmd of [['preview'], ['show'], ['record']]) {
        const extra = cmd[0] === 'record' ? ['r-x', '2020-03-01'] : [];
        spy.opens.length = 0;
        spy.reads.length = 0;
        expect([name, run(cmd[0], file, 't-real', priceFile, ...extra)]).toEqual([name, { code: 1, out: '', err: LOCK }]);
        expect(spy.opens).toEqual([file]);
        expect(spy.reads).toEqual([]);
        // The invented plan beside it still runs.
        expect(run(cmd[0], file, 't-cycle', priceFile, ...extra).code).toBe(0);
      }
    }
  });

  it('refuses a memory that is not spelled as add writes it, before the lookup and the price file', () => {
    const file = put('m.jsonl', memory.replace('{"kind":"test"', '{ "kind":"test"'));
    for (const id of ['t-cycle', 'nope']) {
      for (const cmd of ['preview', 'show', 'record']) {
        const extra = cmd === 'record' ? ['r-x', '2020-03-01'] : [];
        const priceFile = put('p.json', BYTES);
        spy.opens.length = 0;
        spy.reads.length = 0;
        expect(run(cmd, file, id, priceFile, ...extra)).toEqual({ code: 1, out: '', err: 'refused: memory-not-canonical\n' });
        expect(spy.opens).toEqual([file]);
        expect(spy.reads).toEqual([]);
      }
    }
  });

  it('refuses a memory or price file that grows while it is read, in all three commands', () => {
    for (const which of ['memory', 'price'] as const) {
      for (const cmd of ['preview', 'show', 'record']) {
        const file = put('m.jsonl', memory);
        const priceFile = put('p.json', BYTES);
        spy.grow = which === 'memory' ? file : priceFile;
        const extra = cmd === 'record' ? ['r-x', '2020-03-01'] : [];
        expect(run(cmd, file, 't-cycle', priceFile, ...extra)).toEqual({ code: 1, out: '', err: `cannot read the ${which} file\n` });
        spy.grow = null;
        expect(readFileSync(which === 'memory' ? file : priceFile).length).toBe((which === 'memory' ? Buffer.byteLength(memory) : BYTES.length) + 1);
      }
    }
  });
});

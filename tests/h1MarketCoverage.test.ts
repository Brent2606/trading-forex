import { describe, expect, it } from 'vitest';
import { fileDatasets } from '../bot/labData';
import type { Candle } from '../src/core/candles';
import type { CsvImport } from '../src/core/csv';
import { seriesProblem } from '../src/core/dataQuality';
import { HOUR, isFxOpen } from '../src/core/time';

/** Hourly bars outside market hours never hide hours that are missing within them. Invented prices, fixed UTC times. */

const START = Date.UTC(2026, 0, 4, 22);
const END = Date.UTC(2026, 0, 23, 21);
const RULES = { maxMissing: 0.1 };
const WHY = '15% of the bars in market hours are missing';

const bar = (t: number): Candle => ({ t, o: 1.1, h: 1.1005, l: 1.0995, c: 1.1, v: 3 });

function marketHours(): Candle[] {
  const out: Candle[] = [];
  for (let t = START; t <= END; t += HOUR) if (isFxOpen(t)) out.push(bar(t));
  return out;
}
const full = marketHours();

/** Without n interior hours spread evenly over the series; the first and the last bar stay. */
function without(n: number): Candle[] {
  const gone = new Set<number>();
  for (let i = 0; i < n; i++) gone.add(Math.floor(((i + 1) * full.length) / (n + 1)));
  return full.filter((_, i) => !gone.has(i));
}

const saturday = Array.from({ length: 24 }, (_, h) => bar(Date.UTC(2026, 0, 10, h)));
/** A fresh array, in the order of time. */
const padded = (candles: readonly Candle[]): Candle[] => [...candles, ...saturday].sort((a, b) => a.t - b.t);

const missing54 = without(54);
const missing36 = without(36);

describe('the market hours of an hourly series', () => {
  it('are built as intended', () => {
    expect(full).toHaveLength(360);
    expect([full[0].t, full[full.length - 1].t]).toEqual([START, END]);
    expect(saturday.every((c) => !isFxOpen(c.t))).toBe(true);
    expect(saturday).toHaveLength(24);
    for (const [cut, n] of [[missing54, 306], [missing36, 324]] as const) {
      expect(cut).toHaveLength(n);
      expect([cut[0].t, cut[cut.length - 1].t]).toEqual([START, END]);
      const p = padded(cut);
      expect(p).toHaveLength(n + 24);
      expect(p.filter((c) => !isFxOpen(c.t))).toHaveLength(24);
      expect(p.every((c, i) => i === 0 || c.t > p[i - 1].t)).toBe(true);
      expect([p[0].t, p[p.length - 1].t]).toEqual([START, END]);
    }
  });

  it('count only bars in market hours as supplied', () => {
    expect(seriesProblem(missing54, 'H1', RULES)).toBe(WHY);
    expect(seriesProblem(padded(missing54), 'H1', RULES)).toBe(WHY);
    expect(seriesProblem(missing36, 'H1', RULES)).toBe('');
    expect(seriesProblem(padded(missing36), 'H1', RULES)).toBe('');
    expect(seriesProblem(padded(full), 'H1', RULES)).toBe('');
  });

  it('leave the bars and their order as they are', () => {
    const input = Object.freeze(padded(missing54).map((c) => Object.freeze({ ...c })));
    const copy = JSON.parse(JSON.stringify(input));
    expect(seriesProblem(input, 'H1', RULES)).toBe(WHY);
    expect(input).toEqual(copy);
  });

  it('are only counted when asked for', () => {
    expect(seriesProblem(missing54, 'H1')).toBe('');
    expect(seriesProblem(padded(missing54), 'H1', {})).toBe('');
  });

  it('come after the earlier checks, also for bars outside market hours', () => {
    const p = padded(missing54);
    const sat = p.findIndex((c) => c.t === Date.UTC(2026, 0, 10, 5));
    const twice = [...p.slice(0, sat + 1), p[sat], ...p.slice(sat + 1)];
    expect(seriesProblem(twice, 'H1', RULES)).toBe('the bar of 2026-01-10 05:00 is there twice');
    const off = p.map((c, i) => (i === sat ? { ...c, t: c.t + 60_000 } : c));
    expect(seriesProblem(off, 'H1', RULES)).toBe('the bar of 2026-01-10 05:01 does not start on the H1 grid');
    // And for bars within market hours.
    const twiceOpen = [...p.slice(0, 3), p[2], ...p.slice(3)];
    expect(seriesProblem(twiceOpen, 'H1', RULES)).toBe('the bar of 2026-01-05 00:00 is there twice');
    const offOpen = p.map((c, i) => (i === 2 ? { ...c, t: c.t + 60_000 } : c));
    expect(seriesProblem(offOpen, 'H1', RULES)).toBe('the bar of 2026-01-05 00:01 does not start on the H1 grid');
  });
});

describe('a price file with bars outside market hours', () => {
  it('is left out when hours in the market are missing', () => {
    const candles = padded(missing54);
    expect(candles).toHaveLength(330);
    const file: { name: string; csv: CsvImport } = { name: 'EURUSD.csv', csv: { candles, skipped: 0, symbol: 'EURUSD', pip: 0.0001, digits: 5, barMs: HOUR } };
    const r = fileDatasets([file], 'H1', () => undefined, END + HOUR);
    expect(r.datasets).toEqual([]);
    expect(r.names).toEqual([]);
    expect(r.skipped).toEqual([{ name: 'EURUSD.csv', why: WHY }]);
  });
});

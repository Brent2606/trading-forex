import { describe, expect, it } from 'vitest';
import { correlationMatrix, pearson } from '../src/core/analytics';
import type { Candle } from '../src/core/candles';
import { bar } from './helpers';

const HOUR = 3_600_000;

/** Flat hourly candles at fixed UTC millisecond times; missing hours are simply omitted. */
function candles(hours: readonly number[], closes: readonly number[]): Candle[] {
  return hours.map((h, i) => bar(h * HOUR, closes[i], closes[i], closes[i], closes[i]));
}

function matrix(series: Record<string, Candle[]>, lookback: number): number[][] {
  return correlationMatrix(Object.keys(series), (s) => series[s], lookback);
}

/** Unit diagonal and symmetric off-diagonals (NaN counts as equal to NaN). */
function expectShape(m: number[][], n: number): void {
  expect(m).toHaveLength(n);
  for (let i = 0; i < n; i++) {
    expect(m[i]).toHaveLength(n);
    expect(m[i][i]).toBe(1);
    for (let j = 0; j < n; j++) {
      if (Number.isNaN(m[i][j])) expect(m[j][i]).toBeNaN();
      else expect(m[j][i]).toBeCloseTo(m[i][j], 12);
    }
  }
}

describe('correlationMatrix matches returns on both candle timestamps', () => {
  const missingHour = () => ({
    A: candles([0, 1, 2, 3, 4, 5], [1, 1.001, 1, 1.002, 0.997, 1]),
    B: candles([0, 1, 2, 3, 5], [1, 1.001, 1, 1.002, 0.997]),
  });

  it('pairs only identical intervals when B misses hour 4 (lookback 50)', () => {
    const m = matrix(missingHour(), 50);
    expectShape(m, 2);
    expect(m[0][0]).toBe(1);
    expect(m[1][1]).toBe(1);
    // Only 0→1, 1→2 and 2→3 match; A's 4→5 and B's 3→5 end at the same time but differ.
    expect(m[0][1]).toBeCloseTo(1, 12);
    expect(m[1][0]).toBeCloseTo(1, 12);
  });

  it('windows each series independently and does not backfill (lookback 4)', () => {
    const m = matrix(missingHour(), 4);
    expectShape(m, 2);
    // A keeps 1→2..4→5, B keeps 0→1..3→5: only 1→2 and 2→3 match.
    expect(m[0][1]).toBeNaN();
    expect(m[1][0]).toBeNaN();
  });

  it('matches a shared gap but not intervals with different starts', () => {
    const hours = [0, 1, 2, 4];
    const closes = [1, 1.001, 1, 0.997];
    const shared = matrix({ A: candles(hours, closes), B: candles(hours, closes) }, 50);
    expectShape(shared, 2);
    expect(shared[0][1]).toBeCloseTo(1, 12);
    expect(shared[1][0]).toBeCloseTo(1, 12);

    const extra = matrix(
      { A: candles([0, 1, 2, 3, 4], [1, 1.001, 1, 1.002, 0.997]), B: candles(hours, closes) },
      50,
    );
    expectShape(extra, 2);
    // 3→4 and 2→4 share an end time but not a start: only 0→1 and 1→2 match.
    expect(extra[0][1]).toBeNaN();
    expect(extra[1][0]).toBeNaN();
  });

  it('keeps NaN for zero variance and agrees with pearson on aligned series', () => {
    const hours = [0, 1, 2, 3, 4];
    const flat = matrix(
      { F: candles(hours, [1, 1, 1, 1, 1]), V: candles(hours, [1, 1.001, 1, 1.002, 0.997]) },
      50,
    );
    expectShape(flat, 2);
    expect(flat[0][1]).toBeNaN();
    expect(flat[1][0]).toBeNaN();

    const aCloses = [1.1, 1.102, 1.099, 1.105, 1.101, 1.108];
    const bCloses = [150, 150.3, 149.8, 150.9, 150.1, 150.2];
    const allHours = [0, 1, 2, 3, 4, 5];
    const series = { A: candles(allHours, aCloses), B: candles(allHours, bCloses) };
    const before = structuredClone(series);
    const ra = [1, 2, 3, 4, 5].map((i) => Math.log(aCloses[i] / aCloses[i - 1]));
    const rb = [1, 2, 3, 4, 5].map((i) => Math.log(bCloses[i] / bCloses[i - 1]));
    const expected = pearson(ra, rb);
    expect(Number.isFinite(expected)).toBe(true);

    const m = matrix(series, 50);
    expectShape(m, 2);
    expect(m[0][1]).toBeCloseTo(expected, 12);
    expect(m[1][0]).toBeCloseTo(expected, 12);
    expect(series).toEqual(before);
  });
});

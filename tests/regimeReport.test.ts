import { describe, expect, it } from 'vitest';
import { REGIME_LABELS, type ForwardResult, type ForwardRow, type RegimeLabel } from '../src/regime/forward';
import { renderRegimeReport } from '../src/regime/report';

const empty = (label: RegimeLabel, h: number, baseRate: number | null): ForwardRow => ({
  label,
  h,
  n: 0,
  baseRate,
  persistence: null,
  move: { mean: null, se: null, t: null, days: 0 },
  size: null,
  sizeRatio: null,
});

/** Rows chosen so that rounding the persistence, base rate, mean or se before combining them gives other digits. */
const FILLED: ForwardRow[] = [
  // Rounded first: 0.400 - 0.101 = 0.299 and 0.1234 + 1.96 * 0.0100 = 0.1430.
  { label: 'up-low', h: 24, n: 120, baseRate: 0.1006, persistence: 0.4004, move: { mean: 0.12344, se: 0.01004, t: 12.29482, days: 25 }, size: 0.81236, sizeRatio: 1.23456 },
  // Exactly 20 days: interval and t shown. Rounded first: -0.0501 - 1.96 * 0.0201 = -0.0895.
  { label: 'down-normal', h: 24, n: 40, baseRate: 0.05, persistence: 0.25, move: { mean: -0.05006, se: 0.02006, t: -2.4961, days: 20 }, size: 0.3, sizeRatio: 0.5 },
  // 19 days: no interval and no t although both are known.
  { label: 'range-high', h: 24, n: 30, baseRate: 0.03, persistence: 0.1, move: { mean: 0.2, se: 0.05, t: 4, days: 19 }, size: 0.5, sizeRatio: null },
  { label: 'up-high', h: 1, n: 5, baseRate: 1, persistence: 0.6, move: { mean: 0.1, se: null, t: null, days: 1 }, size: 0.2, sizeRatio: 1 },
];

const RESULT: ForwardResult = {
  horizons: [24, 1],
  rows: [24, 1].flatMap((h) => REGIME_LABELS.map((label) => FILLED.find((r) => r.h === h && r.label === label) ?? empty(label, h, h === 24 ? 0 : null))),
};

const META = { candles: 3000, skipped: 7, first: Date.UTC(2026, 0, 5), last: Date.UTC(2026, 4, 10, 23), horizons: [24, 1] };

describe('renderRegimeReport', () => {
  const md = renderRegimeReport(RESULT, META);
  const lines = md.split('\n');

  it('starts with the title, the metadata line and the approval line', () => {
    const text = lines.filter((l) => l !== '');
    expect(text[0]).toBe('# Market regimes: what the label says about the next bars');
    expect(text[1]).toBe('3000 candles (7 rows skipped), from 2026-01-05T00:00:00.000Z to 2026-05-10T23:00:00.000Z; horizons 24, 1 bars.');
    expect(text[2]).toBe("Made-up and real prices are not told apart here; real prices are run only with the owner's approval.");
  });

  it('renders the horizon sections in result order with all nine labels each', () => {
    expect(lines.filter((l) => l.startsWith('#'))).toEqual(['# Market regimes: what the label says about the next bars', '## After 24 bars', '## After 1 bars']);
    const header = '| Label | n | Days | Base rate | Persistence | Persistence − base rate | Move mean | Move 95% interval | Move t | Size | Size ratio |';
    expect(lines.filter((l) => l === header)).toHaveLength(2);
    const second = lines.indexOf('## After 1 bars');
    for (const [from, to] of [
      [0, second],
      [second, lines.length],
    ]) {
      const labels = lines
        .slice(from, to)
        .filter((l) => l.startsWith('| ') && !l.startsWith('| Label') && !l.startsWith('| ---'))
        .map((l) => l.split(' | ')[0].slice(2));
      expect(labels).toEqual([...REGIME_LABELS]);
    }
  });

  it('rounds each cell once from unrounded values, with the precision of its column', () => {
    expect(lines).toContain('| up-low | 120 | 25 | 0.101 | 0.400 | 0.300 | 0.1234 | 0.1038 to 0.1431 | 12.29 | 0.8124 | 1.235 |');
    expect(lines).toContain('| down-normal | 40 | 20 | 0.050 | 0.250 | 0.200 | -0.0501 | -0.0894 to -0.0107 | -2.50 | 0.3000 | 0.500 |');
  });

  it('shows dashes for null inputs and for the interval and t below 20 days', () => {
    expect(lines).toContain('| range-high | 30 | 19 | 0.030 | 0.100 | 0.070 | 0.2000 | – | – | 0.5000 | – |');
    expect(lines).toContain('| up-high | 5 | 1 | 1.000 | 0.600 | -0.400 | 0.1000 | – | – | 0.2000 | 1.000 |');
    expect(lines).toContain('| up-normal | 0 | 0 | 0.000 | – | – | – | – | – | – | – |');
    expect(lines).toContain('| up-normal | 0 | 0 | – | – | – | – | – | – | – | – |');
    // At 20 days but without an se: still dashes.
    const noSe = renderRegimeReport({ horizons: [4], rows: REGIME_LABELS.map((l) => (l === 'up-low' ? { ...FILLED[0], h: 4, move: { mean: 0.1, se: null, t: null, days: 30 } } : empty(l, 4, 0))) }, { ...META, horizons: [4] });
    expect(noSe).toContain('| up-low | 120 | 30 | 0.101 | 0.400 | 0.300 | 0.1000 | – | – | 0.8124 | 1.235 |');
  });

  it('ends with the three explanatory lines in order', () => {
    const text = lines.filter((l) => l !== '');
    expect(text.slice(-3)).toEqual([
      'Intervals and t are shown only for labels seen on at least 20 days.',
      'Persistence above the base rate and size ratios away from 1 also appear on a random walk, because the indicator windows overlap; they are no evidence by themselves.',
      'Overlapping horizons make neighbouring values dependent; day clusters cover that within one day only, so at 24 hourly bars the interval is about a fifth too narrow.',
    ]);
    expect(md.endsWith('a fifth too narrow.\n')).toBe(true);
  });
});

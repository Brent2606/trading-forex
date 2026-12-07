import { describe, expect, it } from 'vitest';
import { SESSION_NAMES, sessionBucket } from '../src/core/genome';
import { byBucket, byWeekday, computeStats, type BucketBreakdown, type TradeLike } from '../src/core/stats';

const at = (y: number, mo: number, d: number, h: number, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);

// Monday 2 March 2026 (UTC hours decide the session bucket).
const day = (h: number, mi = 0) => at(2026, 3, 2, h, mi);

const fixture: TradeLike[] = [
  // Asia (00:00–06:59 UTC): +12 / -4 / 0 / 0, R 2 / -1 / null / 0.
  { net: 12, r: 2, openTime: day(1), closeTime: day(3) },
  // Opened in Asia, closed in London: must count as Asia.
  { net: -4, r: -1, openTime: day(6, 30), closeTime: day(8) },
  { net: 0, r: null, openTime: day(2), closeTime: day(2, 30) },
  // Timestamp 0 is a valid entry time (1970-01-01 00:00 UTC → Asia).
  { net: 0, r: 0, openTime: 0, closeTime: 60_000 },
  // London (07–11 UTC): win-only.
  { net: 5, r: 1, openTime: day(7), closeTime: day(9) },
  { net: 3, r: 0.5, openTime: day(11, 59), closeTime: day(13) },
  // London/NY overlap (12–15 UTC): loss-only; one closes in New York.
  { net: -2, r: -1, openTime: day(12), closeTime: day(13) },
  { net: -6, r: -3, openTime: day(15, 30), closeTime: day(17) },
  // New York (16–20 UTC): flat-only, no usable R values.
  { net: 0, r: null, openTime: day(16), closeTime: day(17) },
  { net: 0, openTime: day(20, 59), closeTime: day(22) },
  // Late (21–23 UTC): non-finite R is ignored.
  { net: 10, r: 2.5, openTime: day(21), closeTime: day(22) },
  { net: -5, r: Number.NaN, openTime: day(23, 59), closeTime: at(2026, 3, 3, 1) },
  // Unknown: missing or non-finite opening time (closing times inside named sessions).
  { net: 7, r: 1, closeTime: day(9) },
  { net: -1, r: -0.5, openTime: Number.NaN, closeTime: day(17) },
];

function row(rows: BucketBreakdown[], bucket: string): BucketBreakdown {
  const r = rows.find((x) => x.bucket === bucket);
  if (!r) throw new Error(`missing bucket ${bucket}`);
  return r;
}

describe('byBucket with trading sessions', () => {
  const rows = byBucket(fixture, sessionBucket, SESSION_NAMES);

  it('returns populated sessions in SESSION_NAMES order followed by unknown', () => {
    expect(rows.map((r) => r.bucket)).toEqual([...SESSION_NAMES, 'unknown']);
  });

  it('computes all metrics for Asia, including break-even trades and R = 0', () => {
    const r = row(rows, 'Asia');
    expect(r.trades).toBe(4);
    expect(r.winRate).toBe(1 / 4);
    expect(r.net).toBe(8);
    expect(r.profitFactor).toBe(3);
    expect(r.avgR).toBeCloseTo(1 / 3, 12);
  });

  it('computes a win-only London group (infinite profit factor)', () => {
    const r = row(rows, 'London');
    expect(r.trades).toBe(2);
    expect(r.winRate).toBe(1);
    expect(r.net).toBe(8);
    expect(r.profitFactor).toBe(Infinity);
    expect(r.avgR).toBe(0.75);
  });

  it('computes a loss-only overlap group (zero profit factor)', () => {
    const r = row(rows, 'London/NY overlap');
    expect(r.trades).toBe(2);
    expect(r.winRate).toBe(0);
    expect(r.net).toBe(-8);
    expect(r.profitFactor).toBe(0);
    expect(r.avgR).toBe(-2);
  });

  it('computes a flat-only New York group with no usable R values', () => {
    const r = row(rows, 'New York');
    expect(r.trades).toBe(2);
    expect(r.winRate).toBe(0);
    expect(r.net).toBe(0);
    expect(r.profitFactor).toBeNaN();
    expect(r.avgR).toBeNaN();
  });

  it('computes the Late group, ignoring non-finite R', () => {
    const r = row(rows, 'Late');
    expect(r.trades).toBe(2);
    expect(r.winRate).toBe(1 / 2);
    expect(r.net).toBe(5);
    expect(r.profitFactor).toBe(2);
    expect(r.avgR).toBe(2.5);
  });

  it('puts trades with missing or non-finite openTime in unknown', () => {
    const r = row(rows, 'unknown');
    expect(r.trades).toBe(2);
    expect(r.winRate).toBe(1 / 2);
    expect(r.net).toBe(6);
    expect(r.profitFactor).toBe(7);
    expect(r.avgR).toBe(0.25);
  });

  it('sums of trade counts and net equal computeStats on the same trades', () => {
    const all = computeStats(fixture, 1000);
    expect(rows.reduce((a, r) => a + r.trades, 0)).toBe(all.trades);
    expect(rows.reduce((a, r) => a + r.net, 0)).toBe(all.net);
    expect(all.trades).toBe(14);
    expect(all.net).toBe(19);
  });

  it('groups by entry time, not close time', () => {
    const t: TradeLike = { net: 1, openTime: day(6, 30), closeTime: day(8) };
    expect(byBucket([t], sessionBucket, SESSION_NAMES).map((r) => r.bucket)).toEqual(['Asia']);
  });

  it('treats timestamp 0 as valid', () => {
    const rs = byBucket([{ net: 1, openTime: 0, closeTime: 1 }], sessionBucket, SESSION_NAMES);
    expect(rs).toHaveLength(1);
    expect(rs[0].bucket).toBe('Asia');
  });

  it('puts indices without a name in unknown and returns [] for empty input', () => {
    expect(byBucket([], sessionBucket, SESSION_NAMES)).toEqual([]);
    const rs = byBucket(
      [
        { net: 1, openTime: 1, closeTime: 2 },
        { net: 2, openTime: 2, closeTime: 3 },
        { net: 3, openTime: 3, closeTime: 4 },
      ],
      (t) => (t === 1 ? 0 : t === 2 ? 5 : -1),
      ['A', 'B'],
    );
    expect(rs.map((r) => [r.bucket, r.trades, r.net])).toEqual([
      ['A', 1, 1],
      ['unknown', 2, 5],
    ]);
  });

  it('puts an in-range index that hits an empty slot in names into unknown', () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse: readonly string[] = ['A', , 'C'] as string[];
    const rs = byBucket(
      [
        { net: 4, r: 1, openTime: 0, closeTime: 1 },
        { net: -3, r: -1, openTime: 1, closeTime: 2 },
        { net: 2, r: 2, openTime: 2, closeTime: 3 },
      ],
      (t) => t,
      sparse,
    );
    expect(rs).toEqual([
      { bucket: 'A', trades: 1, winRate: 1, net: 4, profitFactor: Infinity, avgR: 1 },
      { bucket: 'C', trades: 1, winRate: 1, net: 2, profitFactor: Infinity, avgR: 2 },
      { bucket: 'unknown', trades: 1, winRate: 0, net: -3, profitFactor: 0, avgR: -1 },
    ]);
  });
});

describe('byWeekday', () => {
  const one = (openTime?: number): TradeLike => ({ net: 1, closeTime: at(2026, 3, 20, 0), openTime });

  it('assigns Monday–Friday by New York trading day across the spring DST change', () => {
    const trades: TradeLike[] = [
      // Before DST (EST, rollover 22:00 UTC).
      one(at(2026, 3, 1, 21, 59)), // Sunday 16:59 NY → unknown
      one(at(2026, 3, 1, 22, 0)), // Sunday 17:00 NY → Monday
      one(at(2026, 3, 2, 12)), // Monday
      one(at(2026, 3, 3, 12)), // Tuesday
      one(at(2026, 3, 4, 12)), // Wednesday
      one(at(2026, 3, 5, 12)), // Thursday
      one(at(2026, 3, 6, 21, 59)), // Friday 16:59 NY → Friday
      one(at(2026, 3, 6, 22, 0)), // Friday 17:00 NY → Saturday → unknown
      one(at(2026, 3, 7, 12)), // Saturday → unknown
      // After DST starts on Sunday 8 March 2026 (EDT, rollover 21:00 UTC).
      one(at(2026, 3, 8, 20, 59)), // Sunday 16:59 NY → unknown
      one(at(2026, 3, 8, 21, 0)), // Sunday 17:00 NY → Monday
      one(at(2026, 3, 10, 21, 30)), // Tuesday 17:30 NY → Wednesday
      one(at(2026, 3, 13, 12)), // Friday
      // No opening time → unknown.
      one(undefined),
    ];
    const rows = byWeekday(trades);
    expect(rows.map((r) => [r.bucket, r.trades])).toEqual([
      ['Monday', 3],
      ['Tuesday', 1],
      ['Wednesday', 2],
      ['Thursday', 1],
      ['Friday', 2],
      ['unknown', 5],
    ]);
  });

  it('pins each rollover minute individually', () => {
    const b = (t: number) => byWeekday([one(t)])[0].bucket;
    expect(b(at(2026, 3, 1, 21, 59))).toBe('unknown');
    expect(b(at(2026, 3, 1, 22, 0))).toBe('Monday');
    expect(b(at(2026, 3, 8, 20, 59))).toBe('unknown');
    expect(b(at(2026, 3, 8, 21, 0))).toBe('Monday');
  });

  it('counts trades without openTime in unknown and reports metrics', () => {
    const rows = byWeekday([
      { net: 4, r: 1, openTime: at(2026, 3, 2, 12), closeTime: at(2026, 3, 2, 13) },
      { net: -2, r: -1, closeTime: at(2026, 3, 2, 13) },
      { net: 0, r: null, closeTime: at(2026, 3, 2, 14) },
    ]);
    expect(rows).toEqual([
      { bucket: 'Monday', trades: 1, winRate: 1, net: 4, profitFactor: Infinity, avgR: 1 },
      { bucket: 'unknown', trades: 2, winRate: 0, net: -2, profitFactor: 0, avgR: -1 },
    ]);
  });
});

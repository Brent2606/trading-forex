import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/core/csv';

// Synthetic, inline CSV only. All expectations use fixed Date.UTC values (no host clock).
const H = 3_600_000;

describe('parseCsv split date/time columns', () => {
  it('a same-date empty-time row does not overwrite the legitimate midnight candle', () => {
    const r = parseCsv(
      'Date,Time,Open,High,Low,Close\n' +
        '2024-01-02,00:00,1.1000,1.1050,1.0950,1.1020\n' +
        '2024-01-02,01:00,1.1020,1.1080,1.1010,1.1060\n' +
        '2024-01-02,,1.5000,1.6000,1.4000,1.5500\n',
    );
    expect(r.candles).toEqual([
      { t: Date.UTC(2024, 0, 2, 0), o: 1.1, h: 1.105, l: 1.095, c: 1.102, v: 0 },
      { t: Date.UTC(2024, 0, 2, 1), o: 1.102, h: 1.108, l: 1.101, c: 1.106, v: 0 },
    ]);
    expect(r.skipped).toBe(1);
    expect(r.barMs).toBe(H);
  });

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
    ['quoted-empty', '""'],
    ['quoted-whitespace', '"  "'],
  ])('header layout rejects a %s time cell exactly once', (_label, time) => {
    const r = parseCsv(
      'Date,Time,Open,High,Low,Close\n' +
        '2024-01-02,01:00,1.1000,1.1050,1.0950,1.1020\n' +
        `2024-01-02,${time},1.1000,1.1050,1.0950,1.1020\n` +
        '2024-01-02,02:00,1.1020,1.1080,1.1010,1.1060\n' +
        `2024-01-03,${time},1.2000,1.2100,1.1900,1.2050\n`,
    );
    expect(r.candles).toEqual([
      { t: Date.UTC(2024, 0, 2, 1), o: 1.1, h: 1.105, l: 1.095, c: 1.102, v: 0 },
      { t: Date.UTC(2024, 0, 2, 2), o: 1.102, h: 1.108, l: 1.101, c: 1.106, v: 0 },
    ]);
    expect(r.candles.some((c) => c.t === Date.UTC(2024, 0, 2, 0))).toBe(false);
    expect(r.skipped).toBe(2);
    expect(r.barMs).toBe(H);
  });

  it('header layout rejects an absent trailing time cell exactly once', () => {
    const r = parseCsv(
      'Date,Open,High,Low,Close,Time\n' +
        '2024-01-02,1.1000,1.1050,1.0950,1.1020,01:00\n' +
        '2024-01-02,1.3000,1.3100,1.2900,1.3050\n' +
        '2024-01-02,1.1020,1.1080,1.1010,1.1060,02:00\n',
    );
    expect(r.candles).toEqual([
      { t: Date.UTC(2024, 0, 2, 1), o: 1.1, h: 1.105, l: 1.095, c: 1.102, v: 0 },
      { t: Date.UTC(2024, 0, 2, 2), o: 1.102, h: 1.108, l: 1.101, c: 1.106, v: 0 },
    ]);
    expect(r.skipped).toBe(1);
    expect(r.barMs).toBe(H);
  });

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
    ['quoted-empty', '""'],
    ['quoted-whitespace', '"  "'],
  ])('headerless MetaTrader layout rejects a %s time cell after positional mapping', (_label, time) => {
    const r = parseCsv(
      '2024.01.02,01:00,1.10372,1.10418,1.10328,1.10388,1029\n' +
        `2024.01.02,${time},1.20000,1.21000,1.19000,1.20500,500\n` +
        '2024.01.02,02:00,1.10388,1.10500,1.10300,1.10450,900\n',
      'EURUSD60.csv',
    );
    expect(r.candles).toEqual([
      { t: Date.UTC(2024, 0, 2, 1), o: 1.10372, h: 1.10418, l: 1.10328, c: 1.10388, v: 1029 },
      { t: Date.UTC(2024, 0, 2, 2), o: 1.10388, h: 1.105, l: 1.103, c: 1.1045, v: 900 },
    ]);
    expect(r.skipped).toBe(1);
    expect(r.barMs).toBe(H);
    expect(r.symbol).toBe('EURUSD');
  });

  it('one valid row plus a missing-time row keeps the minimum-rows error', () => {
    expect(() =>
      parseCsv('Date,Time,Open,High,Low,Close\n2024-01-02,01:00,1.1,1.2,1.0,1.15\n2024-01-02,,1.1,1.2,1.0,1.15\n'),
    ).toThrow('Found 1 valid rows. Need at least 2 OHLC bars');
  });
});

describe('parseCsv compatibility', () => {
  it('keeps an explicit midnight time in a split layout', () => {
    const r = parseCsv('Date,Time,Open,High,Low,Close\n2024-01-02,00:00,1.1,1.2,1.0,1.15\n2024-01-02,01:00,1.15,1.25,1.1,1.2\n');
    expect(r.candles.map((c) => c.t)).toEqual([Date.UTC(2024, 0, 2, 0), Date.UTC(2024, 0, 2, 1)]);
    expect(r.skipped).toBe(0);
  });

  it('keeps date-only imports without a separate time column at midnight UTC', () => {
    const r = parseCsv('Date,Open,High,Low,Close\n2024-01-02,1.1,1.2,1.0,1.15\n2024-01-03,1.15,1.25,1.1,1.2\n');
    expect(r.candles.map((c) => c.t)).toEqual([Date.UTC(2024, 0, 2), Date.UTC(2024, 0, 3)]);
    expect(r.skipped).toBe(0);
    expect(r.barMs).toBe(86_400_000);
  });

  it('keeps combined timestamps', () => {
    const r = parseCsv('Datetime,Open,High,Low,Close\n2024-01-02 05:00,1.1,1.2,1.0,1.15\n2024-01-02 06:00,1.15,1.25,1.1,1.2\n');
    expect(r.candles.map((c) => c.t)).toEqual([Date.UTC(2024, 0, 2, 5), Date.UTC(2024, 0, 2, 6)]);
    expect(r.skipped).toBe(0);
  });

  it('keeps epoch timestamps', () => {
    const r = parseCsv('time,open,high,low,close\n1704153600,1.1,1.2,1.0,1.15\n1704157200,1.15,1.25,1.1,1.2\n');
    expect(r.candles.map((c) => c.t)).toEqual([Date.UTC(2024, 0, 2, 0), Date.UTC(2024, 0, 2, 1)]);
    expect(r.skipped).toBe(0);
  });

  it('keeps last-valid-duplicate-wins for valid split rows', () => {
    const r = parseCsv(
      'Date,Time,Open,High,Low,Close\n' +
        '2024-01-02,00:00,1.1,1.2,1.0,1.15\n' +
        '2024-01-02,01:00,1.15,1.25,1.1,1.2\n' +
        '2024-01-02,00:00,1.3,1.4,1.2,1.35\n',
    );
    expect(r.candles).toEqual([
      { t: Date.UTC(2024, 0, 2, 0), o: 1.3, h: 1.4, l: 1.2, c: 1.35, v: 0 },
      { t: Date.UTC(2024, 0, 2, 1), o: 1.15, h: 1.25, l: 1.1, c: 1.2, v: 0 },
    ]);
    expect(r.skipped).toBe(1);
  });
});

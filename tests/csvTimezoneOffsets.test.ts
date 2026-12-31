import { describe, expect, it } from 'vitest';
import { parseCsv, parseDateTime, type WrittenRange } from '../src/core/csv';

// Synthetic, inline strings only. All expectations use fixed Date.UTC values (no host clock or timezone).
const H = 3_600_000;

describe('parseDateTime numeric UTC offsets', () => {
  it.each([
    ['+01:60'],
    ['-01:60'],
    ['+0160'],
    ['-0160'],
    ['+2400'],
    ['-2400'],
    ['+24:00'],
    ['-24:00'],
    ['+99:00'],
    ['-0099'],
    ['+99:99'],
    ['-2460'],
  ])('rejects the out-of-range offset %s', (offset) => {
    expect(parseDateTime(`2024-01-02T12:00${offset}`)).toBeNull();
    expect(parseDateTime(`2024-01-02 12:00 ${offset}`)).toBeNull();
  });

  it.each([
    ['2024-01-02 12:00 GMT-0560'],
    ['2024-01-02 12:00 GMT+24:00'],
    ['2024-01-02T12:00GMT+0099'],
    ['2024-01-02 12:00 UTC+05:60'],
    ['2024-01-02 12:00 UTC-2400'],
    ['2024-01-02T12:00UTC-99:00'],
  ])('rejects the out-of-range prefixed offset in %s', (value) => {
    expect(parseDateTime(value)).toBeNull();
  });

  it.each([
    ['2024-01-02T12:00+05:30', Date.UTC(2024, 0, 2, 6, 30)],
    ['2024-01-02T12:00-0345', Date.UTC(2024, 0, 2, 15, 45)],
    ['2024-01-02T12:00+23:59', Date.UTC(2024, 0, 1, 12, 1)],
    ['2024-01-02T12:00-23:59', Date.UTC(2024, 0, 3, 11, 59)],
    ['2024-01-02T12:00+00:00', Date.UTC(2024, 0, 2, 12)],
    ['2024-01-02T12:00-0000', Date.UTC(2024, 0, 2, 12)],
    ['2024-01-02 12:00 GMT+02:00', Date.UTC(2024, 0, 2, 10)],
    ['2024-01-02 12:00 GMT-0130', Date.UTC(2024, 0, 2, 13, 30)],
    ['2024-01-02 12:00 UTC+05:30', Date.UTC(2024, 0, 2, 6, 30)],
    ['2024-01-02T12:00UTC-0345', Date.UTC(2024, 0, 2, 15, 45)],
  ])('converts the valid offset in %s to exact UTC', (value, expected) => {
    expect(parseDateTime(value)).toBe(expected);
  });

  it('keeps Z, zone-free, trailing GMT/UTC and split date/time inputs', () => {
    expect(parseDateTime('2024-01-02T12:00Z')).toBe(Date.UTC(2024, 0, 2, 12));
    expect(parseDateTime('2024-01-02T12:00:30.5z')).toBe(Date.UTC(2024, 0, 2, 12, 0, 30, 500));
    expect(parseDateTime('2024-01-02 12:00')).toBe(Date.UTC(2024, 0, 2, 12));
    expect(parseDateTime('2024-01-02 12:00 GMT')).toBe(Date.UTC(2024, 0, 2, 12));
    expect(parseDateTime('2024-01-02 12:00 UTC')).toBe(Date.UTC(2024, 0, 2, 12));
    expect(parseDateTime('2024.01.02', '12:00')).toBe(Date.UTC(2024, 0, 2, 12));
    expect(parseDateTime('20240102', '120000')).toBe(Date.UTC(2024, 0, 2, 12));
    expect(parseDateTime('2024-01-02')).toBe(Date.UTC(2024, 0, 2));
  });
});

describe('parseCsv rows with invalid UTC offsets', () => {
  it('a 12:00+01:60 row does not overwrite the 10:00Z candle or its written range', () => {
    const written = new Map<number, WrittenRange>();
    const r = parseCsv(
      'time,open,high,low,close\n' +
        '2024-01-02T10:00Z,10,12.00,9.00,11\n' +
        '2024-01-02T11:00Z,11,13.00,10.00,12\n' +
        '2024-01-02T12:00+01:60,20,22.00,19.00,21\n',
      '',
      written,
    );
    expect(r.candles).toEqual([
      { t: Date.UTC(2024, 0, 2, 10), o: 10, h: 12, l: 9, c: 11, v: 0 },
      { t: Date.UTC(2024, 0, 2, 11), o: 11, h: 13, l: 10, c: 12, v: 0 },
    ]);
    expect([...written.entries()]).toEqual([
      [Date.UTC(2024, 0, 2, 10), { h: '12.00', l: '9.00' }],
      [Date.UTC(2024, 0, 2, 11), { h: '13.00', l: '10.00' }],
    ]);
    expect(r.skipped).toBe(1);
    expect(r.barMs).toBe(3_600_000);
  });

  it('malformed offsets that used to give distinct timestamps add no candles or written entries', () => {
    const written = new Map<number, WrittenRange>();
    const r = parseCsv(
      'time,open,high,low,close\n' +
        '2024-01-02T10:00Z,10,12.00,9.00,11\n' +
        '2024-01-02T12:00+2400,30,32.00,29.00,31\n' +
        '2024-01-02T11:00Z,11,13.00,10.00,12\n' +
        '2024-01-02 12:00 GMT-0560,40,42.00,39.00,41\n',
      '',
      written,
    );
    expect(r.candles).toEqual([
      { t: Date.UTC(2024, 0, 2, 10), o: 10, h: 12, l: 9, c: 11, v: 0 },
      { t: Date.UTC(2024, 0, 2, 11), o: 11, h: 13, l: 10, c: 12, v: 0 },
    ]);
    expect([...written.entries()]).toEqual([
      [Date.UTC(2024, 0, 2, 10), { h: '12.00', l: '9.00' }],
      [Date.UTC(2024, 0, 2, 11), { h: '13.00', l: '10.00' }],
    ]);
    expect(r.skipped).toBe(2);
    expect(r.barMs).toBe(H);
  });

  it('one valid row plus an invalid-offset row keeps the minimum-rows error', () => {
    const written = new Map<number, WrittenRange>();
    expect(() =>
      parseCsv('time,open,high,low,close\n2024-01-02T10:00Z,10,12.00,9.00,11\n2024-01-02T11:00+24:00,11,13.00,10.00,12\n', '', written),
    ).toThrow('Found 1 valid rows. Need at least 2 OHLC bars');
    expect([...written.entries()]).toEqual([[Date.UTC(2024, 0, 2, 10), { h: '12.00', l: '9.00' }]]);
  });
});

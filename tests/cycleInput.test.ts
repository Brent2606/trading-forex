import { describe, expect, it } from 'vitest';
import { HOUR } from '../src/core/time';
import { MAX_PRICE_FILE_BYTES } from '../scripts/holdout/protocol';
import { parsePrices } from '../scripts/cycle/input';
import { encode, pair, utc } from './cycleFixtures';

/** Invented prices only: a few hand-made H1 bars from Monday 2010-01-04 00:00 UTC. */
const T0 = utc('2010-01-04');
const bar = (i: number, o = 1.3, h = 1.301, l = 1.299, c = 1.3005) => ({ t: T0 + i * HOUR, o, h, l, c, v: 1 });
const BARS = [bar(0), bar(1), bar(2)];
const valid = (o: Record<string, unknown> = {}) => ({ invented: true, source: 'invented', pairs: [pair('EURUSD', BARS)], ...o });
const ok = (v: unknown, limit?: number) => parsePrices(typeof v === 'string' ? new TextEncoder().encode(v) : v instanceof Uint8Array ? v : encode(v), limit);
const INVALID = { ok: false, code: 'input-invalid' };

describe('cycle input: the price bytes', () => {
  it('accepts a valid input and gives pip, base, quote and the rates from the instrument and the pair', () => {
    const r = ok(valid({ pairs: [pair('USDJPY', BARS.map((b) => ({ ...b, o: 100, h: 100.1, l: 99.9, c: 100.05 }))), pair('EURUSD', BARS)] }));
    if (!r.ok) throw new Error('expected ok');
    expect(r.input.pairs.map((p) => [p.symbol, p.base, p.quote, p.pip, p.rates])).toEqual([
      ['USDJPY', 'USD', 'JPY', 0.01, { longPipsPerNight: -0.5, shortPipsPerNight: 0.2 }],
      ['EURUSD', 'EUR', 'USD', 0.0001, { longPipsPerNight: -0.5, shortPipsPerNight: 0.2 }],
    ]);
    expect(r.input.pairs[1].candles).toEqual(BARS);
    expect([r.input.invented, r.input.source]).toEqual([true, 'invented']);
  });

  it('checks the raw byte length against the limit, also a small injected one', () => {
    const bytes = encode(valid());
    expect(ok(bytes, bytes.length).ok).toBe(true);
    expect(ok(bytes, bytes.length - 1)).toEqual(INVALID);
    expect(ok(bytes, 0)).toEqual(INVALID);
    expect(ok(bytes).ok).toBe(true);
    expect(MAX_PRICE_FILE_BYTES).toBe(268_435_456);
  });

  it('wants strict UTF-8 without a byte order mark', () => {
    const text = JSON.stringify(valid({ source: 'é invented' }));
    expect(ok(text).ok).toBe(true);
    expect(ok(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]))).toEqual(INVALID);
    const bad = new TextEncoder().encode(text);
    const i = bad.indexOf(0xc3);
    expect(ok(new Uint8Array([...bad.slice(0, i), 0xc3, 0x28, ...bad.slice(i + 2)]))).toEqual(INVALID);
    expect(ok(new Uint8Array([...bad.slice(0, i), 0xff, ...bad.slice(i + 2)]))).toEqual(INVALID);
    expect(ok('')).toEqual(INVALID);
    expect(ok('not json')).toEqual(INVALID);
  });

  it('refuses repeated and unknown keys at every level and missing ones', () => {
    const text = JSON.stringify(valid());
    expect(ok(text.replace('"invented":true', '"invented":true,"invented":true'))).toEqual(INVALID);
    expect(ok(text.replace('"invented":true', '"invented":true,"\\u0069nvented":true'))).toEqual(INVALID);
    expect(ok(text.replace('"symbol":"EURUSD"', '"symbol":"EURUSD","symbol":"EURUSD"'))).toEqual(INVALID);
    expect(ok(text.replace('"v":1}', '"v":1,"v":1}'))).toEqual(INVALID);
    expect(ok(valid({ extra: 1 }))).toEqual(INVALID);
    expect(ok({ ...valid(), pairs: [{ ...pair('EURUSD', BARS), extra: 1 }] })).toEqual(INVALID);
    expect(ok({ ...valid(), pairs: [pair('EURUSD', [{ ...bar(0), extra: 1 }])] })).toEqual(INVALID);
    for (const key of ['invented', 'source', 'pairs']) {
      const v: Record<string, unknown> = valid();
      delete v[key];
      expect(ok(v)).toEqual(INVALID);
    }
    for (const key of ['symbol', 'spreadPips', 'longPipsPerNight', 'shortPipsPerNight', 'candles']) {
      const p: Record<string, unknown> = { ...pair('EURUSD', BARS) };
      delete p[key];
      expect(ok(valid({ pairs: [p] }))).toEqual(INVALID);
    }
    // No tries, risk or other settings can be supplied.
    for (const key of ['tries', 'riskPct', 'commissionPerLot', 'leverage', 'conv']) {
      expect(ok(valid({ [key]: 1 }))).toEqual(INVALID);
      expect(ok(valid({ pairs: [{ ...pair('EURUSD', BARS), [key]: 1 }] }))).toEqual(INVALID);
    }
    for (const top of [null, [], 'x', 1, true]) expect(ok(top)).toEqual(INVALID);
  });

  it('checks invented, the source and the number of pairs at their limits', () => {
    for (const v of [1, 'true', null]) expect(ok(valid({ invented: v }))).toEqual(INVALID);
    expect(ok(valid({ invented: false })).ok).toBe(true);
    expect(ok(valid({ source: 'x' })).ok).toBe(true);
    expect(ok(valid({ source: 'x'.repeat(200) })).ok).toBe(true);
    for (const v of ['', 'x'.repeat(201), 7, null]) expect(ok(valid({ source: v }))).toEqual(INVALID);
    const symbols = ['EURUSD', 'GBPUSD', 'USDJPY', 'USDCHF', 'AUDUSD', 'USDCAD', 'NZDUSD', 'EURGBP', 'EURJPY', 'GBPJPY', 'AUDJPY', 'EURCHF', 'EURAUD', 'GBPCHF', 'CADJPY', 'AUDNZD'];
    const jpy = BARS.map((b) => ({ ...b, o: 100, h: 100.1, l: 99.9, c: 100.05 }));
    const many = symbols.map((s) => pair(s, s.endsWith('JPY') ? jpy : BARS, { spreadPips: 3 }));
    expect(ok(valid({ pairs: many })).ok).toBe(true);
    expect(ok(valid({ pairs: [...many, pair('EURUSD', BARS)] }))).toEqual(INVALID);
    expect(ok(valid({ pairs: [] }))).toEqual(INVALID);
    expect(ok(valid({ pairs: {} }))).toEqual(INVALID);
  });

  it('wants known unique exact symbols and a spread from the instrument floor through 50', () => {
    for (const s of ['eurusd', 'EUR/USD', 'EURUSD ', 'XAUUSD', 7]) expect(ok(valid({ pairs: [pair(s as string, BARS)] }))).toEqual(INVALID);
    expect(ok(valid({ pairs: [pair('EURUSD', BARS), pair('EURUSD', BARS)] }))).toEqual(INVALID);
    expect(ok(valid({ pairs: [pair('EURUSD', BARS, { spreadPips: 0.6 })] })).ok).toBe(true);
    expect(ok(valid({ pairs: [pair('EURUSD', BARS, { spreadPips: 0.59 })] }))).toEqual(INVALID);
    expect(ok(valid({ pairs: [pair('NZDUSD', BARS, { spreadPips: 1.3 })] })).ok).toBe(true);
    expect(ok(valid({ pairs: [pair('NZDUSD', BARS, { spreadPips: 1.29 })] }))).toEqual(INVALID);
    expect(ok(valid({ pairs: [pair('EURUSD', BARS, { spreadPips: 50 })] })).ok).toBe(true);
    for (const v of [50.01, -1, '1', null]) expect(ok(valid({ pairs: [pair('EURUSD', BARS, { spreadPips: v as number })] }))).toEqual(INVALID);
    expect(ok(JSON.stringify(valid()).replace('"spreadPips":1.5', '"spreadPips":1e999'))).toEqual(INVALID);
  });

  it('wants nightly rates from -20 through 20', () => {
    for (const key of ['longPipsPerNight', 'shortPipsPerNight']) {
      for (const v of [-20, 20, 0]) expect(ok(valid({ pairs: [pair('EURUSD', BARS, { [key]: v })] })).ok).toBe(true);
      for (const v of [-20.01, 20.01, '1', null]) expect(ok(valid({ pairs: [pair('EURUSD', BARS, { [key]: v })] }))).toEqual(INVALID);
      expect(ok(JSON.stringify(valid({ pairs: [pair('EURUSD', BARS, { [key]: 3 })] })).replace(`"${key}":3`, `"${key}":-1e999`))).toEqual(INVALID);
    }
  });

  it('refuses malformed bars and prices outside 0.01..1000', () => {
    for (const bars of [[], 'x', [null], [bar(1), bar(0)], [bar(0), bar(0)], [{ ...bar(0), t: T0 + 1 }], [{ ...bar(0), v: -1 }], [{ ...bar(0), h: 1.2 }], [{ ...bar(0), o: '1.3' }], [bar(0), bar(1, 2.1, 2.2, 2.0, 2.1)]]) {
      expect(ok(valid({ pairs: [pair('EURUSD', bars)] }))).toEqual(INVALID);
    }
    expect(ok(JSON.stringify(valid()).replace('"c":1.3005', '"c":1e999'))).toEqual(INVALID);
    const flat = (x: number) => [{ t: T0, o: x, h: x, l: x, c: x, v: 0 }];
    for (const x of [0.01, 1000]) expect(ok(valid({ pairs: [pair('EURUSD', flat(x))] })).ok).toBe(true);
    for (const x of [0.0099, 1000.1, 1e100]) expect(ok(valid({ pairs: [pair('EURUSD', flat(x))] }))).toEqual(INVALID);
    const wick = (k: 'o' | 'h' | 'l' | 'c', x: number) => [{ ...flat(500)[0], ...(k === 'h' ? { h: x } : k === 'l' ? { l: x } : { [k]: x, h: Math.max(500, x), l: Math.min(500, x) }) }];
    for (const k of ['o', 'h', 'l', 'c'] as const) expect(ok(valid({ pairs: [pair('EURUSD', wick(k, k === 'l' ? 1e-3 : 1000.5))] }))).toEqual(INVALID);
  });

  it('accepts 120,000 bars and refuses 120,001', () => {
    const many = Array.from({ length: 120_001 }, (_, i) => ({ t: T0 + i * HOUR, o: 1, h: 1, l: 1, c: 1, v: 0 }));
    expect(ok(valid({ pairs: [pair('EURUSD', many.slice(0, 120_000))] })).ok).toBe(true);
    expect(ok(valid({ pairs: [pair('EURUSD', many)] }))).toEqual(INVALID);
  });

  it('never exposes the input in a refusal', () => {
    const r = ok(JSON.stringify(valid({ source: 'SECRET-SOURCE' })).replace('"o":1.3', '"o":"SECRET"'));
    expect(r).toEqual(INVALID);
    expect(Object.keys(r)).toEqual(['ok', 'code']);
  });
});

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { freshAutopilotState } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { dataIdentity, scoreIdentity, settingsIdentity } from '../src/core/dataId';
import { marketDatasets } from '../src/core/datasets';
import { strategyById } from '../src/core/genome';
import { DEFAULT_LAB, Lab, scoreSettings, usableBoard, type Dataset } from '../src/core/lab';
import { buildCandidate, cutAtT, exportText, finalBarStart, LAB_CUTOFF_S, LAB_CUTOFF_T, MAX_EXPORT_BYTES, MAX_TIMER_MS, readExport, scheduleAt, type LabExport } from '../src/core/labCutoff';
import { Rng } from '../src/core/rng';
import { DAY, HOUR, isFxOpen, MIN } from '../src/core/time';
import { calendar, finalBarAt, nyLocal, Refusal } from '../scripts/holdout/protocol';
import { checkSnapshot, parseDevData, parseSnapshot } from '../scripts/holdout/selection';

/**
 * R-12C, the pure part: the cutoff T, the cut, the export and its strict reader, the timer for S,
 * and a saved board of a real Lab that the holdout's own parsers accept. Invented prices only.
 */

const T = LAB_CUTOFF_T;
const FINAL = Date.UTC(2027, 0, 15, 21);
const LABEL = 'cTrader demo · SENTINEL-ACCOUNT-123';
const SOURCE = `history H1 · ${LABEL}`;
const FROM = T - 4400 * HOUR;
const BASE: Record<string, number> = { EURUSD: 1.1, GBPUSD: 1.3, USDJPY: 150, EURGBP: 0.85, USDCHF: 0.9, EURCHF: 0.95 };

/** Invented hourly bars in market hours from `from` up to (not including) `to`, in long trends. */
function series(symbol: string, to: number, from = FROM, v = 1, seed = 3): Candle[] {
  const rng = new Rng(seed * 1000 + Object.keys(BASE).indexOf(symbol));
  const out: Candle[] = [];
  let p = BASE[symbol];
  let drift = 0;
  let i = 0;
  for (let t = from; t < to; t += HOUR) {
    if (!isFxOpen(t)) continue;
    if (i++ % 160 === 0) drift = rng.next() < 0.5 ? -0.0005 : 0.0005;
    const o = p;
    p = o * Math.exp(drift + (rng.next() - 0.5) * 0.004);
    const wick = () => o * rng.next() * 0.0008;
    out.push({ t, o, h: Math.max(o, p) + wick(), l: Math.min(o, p) - wick(), c: p, v });
  }
  return out;
}
const research = (symbols: readonly string[], to: number, v = 1) => Object.fromEntries(symbols.map((s) => [s, series(s, to, FROM, v)]));
const UNI = ['EURUSD', 'USDJPY', 'GBPUSD', 'EURGBP'];
const SAT = nyLocal(2027, 0, 16, 9);
const good = research(UNI, SAT);
const built = (r = good, u: readonly string[] = UNI, label = LABEL, o = {}) => buildCandidate(r, u, label, o);
const must = (r: ReturnType<typeof built>): LabExport => {
  if (!r.ok) throw new Error(r.reason);
  return r.value;
};
const EXP = must(built());
const TEXT = new TextDecoder().decode(EXP.bytes);
const enc = (s: string) => new TextEncoder().encode(s);

describe('T, S and the last bar', () => {
  it('match the holdout calendar of week shift 0', () => {
    const cal = calendar(0);
    expect(LAB_CUTOFF_T).toBe(cal.T);
    expect(LAB_CUTOFF_T).toBe(Date.UTC(2027, 0, 15, 22, 0, 0));
    expect(LAB_CUTOFF_S).toBe(Date.UTC(2027, 0, 31, 22, 0, 0));
    expect(LAB_CUTOFF_S).toBe(nyLocal(2027, 0, 31, 17));
    expect(LAB_CUTOFF_S).toBe(calendar(0).start);
    expect(new Date(finalBarStart(T)).toISOString()).toBe('2027-01-15T21:00:00.000Z');
    expect(finalBarStart(T)).toBe(finalBarAt(cal.T));
    expect(finalBarStart(T)).toBe(nyLocal(2027, 0, 15, 16));
    expect(isFxOpen(finalBarStart(T))).toBe(true);
    expect(isFxOpen(T)).toBe(false);
  });

  it('equals finalBarAt for every Friday 17:00 New York of 2027, around each one, also after both DST changes', () => {
    let fridays = 0;
    const seen: number[] = [];
    for (let d = 1; d <= 366; d++) {
      const day = new Date(Date.UTC(2027, 0, d));
      if (day.getUTCFullYear() !== 2027 || day.getUTCDay() !== 5) continue;
      const close = nyLocal(2027, day.getUTCMonth(), day.getUTCDate(), 17);
      fridays++;
      seen.push(close);
      for (const t of [close, close - 1, close + 1, close + 59 * MIN]) expect(finalBarStart(t), new Date(t).toISOString()).toBe(finalBarAt(t));
      expect(finalBarStart(close)).toBe(nyLocal(2027, day.getUTCMonth(), day.getUTCDate(), 16));
      expect(finalBarStart(close + 59 * MIN)).toBe(finalBarStart(close));
    }
    expect(fridays).toBe(53);
    // The Fridays after DST starts (14 March) and ends (7 November): 20:00 and 21:00 UTC.
    expect(seen).toContain(Date.UTC(2027, 2, 19, 21));
    expect(seen).toContain(Date.UTC(2027, 10, 12, 22));
    expect(finalBarStart(Date.UTC(2027, 2, 19, 21))).toBe(Date.UTC(2027, 2, 19, 20));
    expect(finalBarStart(Date.UTC(2027, 10, 12, 22))).toBe(Date.UTC(2027, 10, 12, 21));
    // Just before T the bar that is still forming is not the final one.
    expect(finalBarStart(T - 1)).toBe(FINAL - HOUR);
    expect(finalBarStart(T + 1)).toBe(FINAL);
    expect(finalBarStart(T + 59 * MIN)).toBe(FINAL);
  });
});

describe('cutAtT', () => {
  const sym = 'EURUSD';
  it('keeps Friday 16:00 New York on Saturday, which the ordinary data drops', () => {
    const r = good[sym];
    expect(r.at(-1)!.t).toBe(FINAL);
    const cut = cutAtT(r, FINAL);
    expect(cut).toEqual(r);
    cut.forEach((c, i) => expect(c).toBe(r[i]));
    const ordinary = marketDatasets((s) => good[s], 'H1', [sym], () => undefined)[0].candles;
    expect(ordinary.at(-1)!.t).toBe(FINAL - HOUR);
    expect(must(built()).datasets[0].candles.at(-1)!.t).toBe(FINAL);
  });

  it('drops the forming Sunday 17:00 bar at 17:30 New York and every later bar, and Monday gives the same cut', () => {
    const sunday = series(sym, nyLocal(2027, 0, 17, 17) + HOUR);
    expect(sunday.at(-1)!.t).toBe(nyLocal(2027, 0, 17, 17));
    const monday = series(sym, nyLocal(2027, 0, 18, 9));
    expect(monday.length).toBeGreaterThan(sunday.length);
    expect(cutAtT(sunday, FINAL)).toEqual(good[sym]);
    expect(cutAtT(monday, FINAL)).toEqual(good[sym]);
    const r = { ...good, [sym]: monday };
    expect(built(r).ok && new TextDecoder().decode(must(built(r)).bytes)).toBe(TEXT);
  });

  it('a Sunday 17:30 New York history with the forming 17:00 bar and later 18:00 and 19:00 bars cuts to the Saturday history', () => {
    const opening = nyLocal(2027, 0, 17, 17);
    const fetched = opening + 30 * MIN;
    const hist = series(sym, fetched);
    expect(hist.at(-1)!.t).toBe(opening);
    const forming = hist.at(-1)!;
    const sunday = [...hist, { ...forming, t: nyLocal(2027, 0, 17, 18) }, { ...forming, t: nyLocal(2027, 0, 17, 19) }];
    const late = [opening, nyLocal(2027, 0, 17, 18), nyLocal(2027, 0, 17, 19)];
    expect(late[1]).toBe(opening + HOUR);
    expect(late[2]).toBe(opening + 2 * HOUR);
    for (const t of late) expect(sunday.map((c) => c.t)).toContain(t);
    const cut = cutAtT(sunday, finalBarStart(T));
    expect(cut).toEqual(cutAtT(good[sym], finalBarStart(T)));
    expect(cut.at(-1)!.t).toBe(FINAL);
    for (const t of late) expect(cut.some((c) => c.t === t), new Date(t).toISOString()).toBe(false);
  });

  it('keeps original values and order, and a series complete through T with one later bar stays complete', () => {
    const later = [...good[sym], { t: nyLocal(2027, 0, 17, 17), o: 9, h: 9, l: 9, c: 9, v: 9 }];
    const cut = cutAtT(later, FINAL);
    expect(cut).toEqual(good[sym]);
    expect(cut.at(-1)!.t).toBe(FINAL);
  });

  it('a partial Friday, fetched before the final bar closed, is no candidate', () => {
    const friday = research(UNI, nyLocal(2027, 0, 15, 15));
    const r = built(friday);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toBe('EURUSD: de laatste bar voor de afsluiting ontbreekt');
  });

  it('filters an unsorted series by time without sorting it', () => {
    const final = finalBarStart(T);
    const copy = { ...good.EURUSD.at(-2)! };
    const input = [...good.EURUSD, { t: nyLocal(2027, 0, 17, 17), o: 9, h: 9, l: 9, c: 9, v: 9 }, copy];
    const expected = input.filter((c) => c.t <= final);
    const cut = cutAtT(input, final);
    expect(cut.length).toBe(input.length - 1);
    expect(cut).toStrictEqual(expected);
    cut.forEach((c, i) => expect(c).toBe(expected[i]));
    expect(cut.at(-1)).toBe(copy);
    expect(built({ ...good, EURUSD: input })).toStrictEqual({ ok: false, reason: 'EURUSD: de laatste bar voor de afsluiting ontbreekt' });
    const swapped = [...good.EURUSD];
    [swapped[1500], swapped[1501]] = [swapped[1501], swapped[1500]];
    const cut2 = cutAtT(swapped, final);
    expect(cut2[1500]).toBe(swapped[1500]);
    expect(cut2[1501]).toBe(swapped[1501]);
    expect(cut2[1500]).toBe(good.EURUSD[1501]);
    expect(cut2[1501]).toBe(good.EURUSD[1500]);
    expect(built({ ...good, EURUSD: swapped })).toStrictEqual({ ok: false, reason: 'EURUSD: de koersreeks is ongeldig' });
  });
});

describe('the candidate', () => {
  const bad = (r: ReturnType<typeof built>, why: RegExp | string) => {
    expect(r.ok).toBe(false);
    if (r.ok) return;
    if (typeof why === 'string') expect(r.reason).toBe(why);
    else expect(r.reason).toMatch(why);
    // Fixed words only: no price, time, label or account.
    expect(r.reason).not.toMatch(/\d|SENTINEL|cTrader|\//);
  };
  const edit = (symbol: string, f: (c: Candle[]) => Candle[]) => ({ ...good, [symbol]: f(good[symbol].map((c) => ({ ...c }))) });
  const mid = 1500;

  it('holds the universe in its order with pip, spread and conversions from the cut closes', () => {
    expect(EXP.source).toBe(SOURCE);
    expect(EXP.datasets.map((d) => d.symbol)).toEqual(UNI);
    expect(EXP.datasets.map((d) => [d.pip, d.spreadPips])).toEqual([[0.0001, 0.6], [0.01, 0.8], [0.0001, 0.9], [0.0001, 1.0]]);
    expect(EXP.datasets[0].conv).toEqual({ kind: 'one' });
    expect(EXP.datasets[1].conv).toEqual({ kind: 'inverse' });
    expect(EXP.datasets[3].conv).toEqual({ kind: 'const', k: good.GBPUSD.at(-1)!.c });
    expect(EXP.pairs).toBe(4);
    expect(EXP.bars).toBe(UNI.reduce((a, s) => a + good[s].length, 0));
    expect(good.EURUSD.length).toBeGreaterThanOrEqual(3000);
    // Detached from the broker's arrays.
    expect(EXP.datasets[0].candles[0]).not.toBe(good.EURUSD[0]);
    expect(createHash('sha256').update(EXP.bytes).digest('hex')).toBe(EXP.sha256);
  });

  it('a conversion never comes from today: a later bar of the leg changes nothing', () => {
    const r = { ...good, GBPUSD: [...good.GBPUSD, { t: nyLocal(2027, 0, 17, 17), o: 2, h: 2, l: 2, c: 2, v: 1 }] };
    expect(must(built(r)).datasets[3].conv).toEqual(EXP.datasets[3].conv);
  });

  it('refuses each broken input with a fixed reason, and a later complete load succeeds', () => {
    bad(built(edit('EURUSD', (c) => c.slice(0, -1))), 'EURUSD: de laatste bar voor de afsluiting ontbreekt');
    bad(built(edit('EURUSD', (c) => c.slice(-2999))), 'EURUSD: te weinig bars tot de afsluiting');
    expect(built(edit('EURUSD', (c) => c.slice(-3000))).ok).toBe(true);
    bad(built(edit('EURUSD', (c) => ((c[mid].t += MIN), c))), 'EURUSD: de koersreeks is ongeldig');
    bad(built(edit('EURUSD', (c) => (c.splice(mid, 0, { ...c[mid] }), c))), 'EURUSD: de koersreeks is ongeldig');
    bad(built(edit('EURUSD', (c) => ((c[mid] = { ...c[mid], o: c[mid].o * 2, h: c[mid].h * 2, l: c[mid].l * 2, c: c[mid].c * 2 }), c))), 'EURUSD: de koersreeks is ongeldig');
    bad(built(edit('GBPUSD', (c) => ((c[mid].v = -1), c))), 'GBPUSD: een bar heeft een ongeldige waarde');
    bad(built(edit('GBPUSD', (c) => ((c[mid].v = -0), c))), 'GBPUSD: een bar heeft een ongeldige waarde');
    bad(built(edit('GBPUSD', (c) => ((c[mid].c = NaN), c))), 'GBPUSD: een bar heeft een ongeldige waarde');
    bad(built(edit('GBPUSD', (c) => ((c[mid].t = NaN), c))), 'GBPUSD: een bar heeft een ongeldige waarde');
    bad(built({ ...good, USDJPY: undefined as unknown as Candle[] }), 'USDJPY: geen koersgeschiedenis');
    bad(built(good, Array.from({ length: 65 }, () => 'EURUSD')), 'het aantal paren past niet');
    bad(built(good, []), 'het aantal paren past niet');
    bad(built(good, ['EURUSD', 'EURUSD']), 'een paar staat er twee keer in');
    bad(built(good, ['EURUSD', 'NEOUSD']), 'een paar is onbekend');
    bad(built(good, ['EURGBP']), 'EURGBP: geen omrekening naar dollars in de data');
    for (const label of ['', 'a\nb', 'a\rb', `a${String.fromCharCode(0x2028)}b`, `a${String.fromCharCode(0x2029)}b`]) bad(built(good, UNI, label), 'het bronlabel is ongeldig');
    bad(built(good, UNI, LABEL, { maxBytes: EXP.bytes.length - 1 }), 'de export is te groot');
    expect(built(good, UNI, LABEL, { maxBytes: EXP.bytes.length }).ok).toBe(true);
    // A constant rate that is not finite: USDCHF so small that 1/close overflows.
    const tiny = Array.from({ length: 3000 }, (_, k) => k).map((k) => good.EURUSD[good.EURUSD.length - 3000 + k]).map((c) => ({ ...c, o: 5e-324, h: 5e-324, l: 5e-324, c: 5e-324 }));
    bad(built({ EURCHF: good.EURUSD, USDCHF: tiny }, ['EURCHF', 'USDCHF']), 'EURCHF: de omrekening naar dollars is ongeldig');
    expect(must(built()).bytes).toEqual(EXP.bytes);
    expect(MAX_EXPORT_BYTES).toBe(268435456);
  });

  it('refuses an infinite or NaN field of one GBPUSD bar with the fixed reason', () => {
    const changes: [keyof Candle, number][] = [['v', Infinity], ['v', -Infinity], ['t', Infinity], ['t', -Infinity], ['o', NaN], ['h', Infinity], ['l', -Infinity]];
    for (const [key, x] of changes) {
      const r = built(edit('GBPUSD', (c) => ((c[mid] = { ...c[mid], [key]: x }), c)));
      bad(r, 'GBPUSD: een bar heeft een ongeldige waarde');
      expect(r, `${key} = ${x}`).toStrictEqual({ ok: false, reason: 'GBPUSD: een bar heeft een ongeldige waarde' });
    }
  });

  it('follows the universe, not the order of the research keys, and refuses 64 entries with duplicates as such', () => {
    const reversed = Object.fromEntries([...UNI].reverse().map((s) => [s, good[s]]));
    expect(Object.keys(reversed)).toStrictEqual([...UNI].reverse());
    const r = must(built(reversed));
    expect(r.datasets.map((d) => d.symbol)).toStrictEqual(UNI);
    expect(r.bytes.length).toBe(EXP.bytes.length);
    expect(r.bytes.every((b, i) => b === EXP.bytes[i])).toBe(true);
    const u64 = [...UNI, ...Array.from({ length: 60 }, () => 'EURUSD')];
    expect(u64.length).toBe(64);
    expect(built(good, u64)).toStrictEqual({ ok: false, reason: 'een paar staat er twee keer in' });
  });
});

describe('the canonical export and its reader', () => {
  const read = (bytes: Uint8Array, label = LABEL, o = {}) => readExport(bytes, UNI, label, o);
  const fromText = (s: string) => read(enc(s));
  const J = () => JSON.parse(TEXT);
  const holdout = (s: string) => {
    try {
      parseDevData(s);
      return 'accepts';
    } catch (e) {
      expect(e).toBeInstanceOf(Refusal);
      return 'refuses';
    }
  };

  it('has exactly the ordered keys, no rounding, and reads back to the same export', () => {
    const v = J();
    expect(Object.keys(v)).toEqual(['source', 'datasets']);
    for (const d of v.datasets) {
      expect(Object.keys(d)).toEqual(['symbol', 'pip', 'spreadPips', 'conv', 'candles']);
      expect(Object.keys(d.conv)).toEqual(d.conv.kind === 'const' ? ['kind', 'k'] : ['kind']);
      for (const c of d.candles) expect(Object.keys(c)).toEqual(['t', 'o', 'h', 'l', 'c', 'v']);
    }
    expect(TEXT.startsWith(`{"source":${JSON.stringify(SOURCE)},"datasets":[{"symbol":"EURUSD","pip":0.0001,"spreadPips":0.6,"conv":{"kind":"one"},"candles":[{"t":`)).toBe(true);
    v.datasets[0].candles.forEach((c: Candle, i: number) => expect(Object.is(c.c, good.EURUSD[i].c)).toBe(true));
    expect(exportText(EXP.source, EXP.datasets)).toBe(TEXT);
    const r = read(EXP.bytes);
    expect(r.ok && r.value.sha256).toBe(createHash('sha256').update(EXP.bytes).digest('hex'));
    expect(r.ok && r.value.datasets).toEqual(EXP.datasets);
    expect(holdout(TEXT)).toBe('accepts');
    const dev = parseDevData(TEXT);
    expect(dev.source).toBe(SOURCE);
    expect(dev.usable.map((d) => d.symbol)).toEqual(UNI);
  });

  it('copies every time, price and odd volume of every pair and the conversion constant without rounding', () => {
    const input = Object.fromEntries(UNI.map((s) => [s, good[s].map((c, i) => ({ ...c, v: i % 2 === 0 ? 0.1 + 0.2 : 1e-7 }))]));
    const candidate = must(built(input));
    const parsed = JSON.parse(new TextDecoder().decode(candidate.bytes));
    expect(parsed.datasets.map((d: { symbol: string }) => d.symbol)).toStrictEqual(UNI);
    const keys = ['t', 'o', 'h', 'l', 'c', 'v'] as const;
    UNI.forEach((s, k) => {
      const got: Candle[] = parsed.datasets[k].candles;
      expect(got.length, s).toBe(input[s].length);
      const wrong = input[s].findIndex((c, i) => !keys.every((x) => Object.is(got[i][x], c[x])));
      expect(wrong, s).toBe(-1);
    });
    const k = cutAtT(input.GBPUSD, finalBarStart(T)).at(-1)!.c;
    const parsedConv = parsed.datasets[UNI.indexOf('EURGBP')].conv;
    expect(parsedConv).toStrictEqual({ kind: 'const', k });
    expect(Object.is(parsedConv.k, k)).toBe(true);
    expect(parsedConv).toStrictEqual(candidate.datasets[UNI.indexOf('EURGBP')].conv);
    expect(readExport(candidate.bytes, UNI, LABEL).ok).toBe(true);
  });

  it('refuses every altered file; the holdout parser refuses only some of them', () => {
    const cases: [string, string, 'accepts' | 'refuses'][] = [];
    const add = (name: string, text: string, parser: 'accepts' | 'refuses') => cases.push([name, text, parser]);
    const edited = (f: (v: ReturnType<typeof J>) => void) => {
      const v = J();
      f(v);
      return JSON.stringify(v);
    };
    add('duplicate key', TEXT.replace('{"source":', '{"source":"x","source":'), 'refuses');
    add('whitespace', JSON.stringify(J(), null, 1), 'accepts');
    add('reordered keys', edited((v) => (v.datasets[0] = { pip: v.datasets[0].pip, symbol: v.datasets[0].symbol, spreadPips: v.datasets[0].spreadPips, conv: v.datasets[0].conv, candles: v.datasets[0].candles })), 'accepts');
    add('extra key', edited((v) => (v.extra = 1)), 'refuses');
    add('missing key', edited((v) => delete v.datasets[0].pip), 'refuses');
    add('changed spread', edited((v) => (v.datasets[0].spreadPips = 0.7)), 'accepts');
    add('changed conversion', edited((v) => (v.datasets[3].conv.k *= 1.01)), 'accepts');
    add('changed kind', edited((v) => (v.datasets[1].conv = { kind: 'one' })), 'accepts');
    add('altered pip', edited((v) => (v.datasets[0].pip = 0.0002)), 'accepts');
    add('bar after T', edited((v) => v.datasets[0].candles.push({ t: nyLocal(2027, 0, 17, 17), o: 1.1, h: 1.1, l: 1.1, c: 1.1, v: 1 })), 'accepts');
    add('missing final bar', edited((v) => v.datasets.forEach((d: { candles: unknown[] }) => d.candles.pop())), 'accepts');
    const oneMissing = edited((v) => v.datasets[0].candles.pop());
    add('missing final bar of one pair', oneMissing, 'accepts');
    add('reordered pairs', edited((v) => v.datasets.reverse()), 'accepts');
    add('unknown pair', edited((v) => (v.datasets[2].symbol = 'NEOUSD')), 'accepts');
    add('negative volume', edited((v) => (v.datasets[0].candles[5].v = -1)), 'refuses');
    add('literal negative zero', TEXT.replace(/"v":1\}/, '"v":-0}'), 'accepts');
    add('BOM', String.fromCharCode(0xfeff) + TEXT, 'refuses');
    add('foreign label', edited((v) => (v.source = 'history H1 · cTrader demo · other 9')), 'accepts');
    for (const [name, text, parser] of cases) {
      expect(fromText(text).ok, name).toBe(false);
      expect(holdout(text), name).toBe(parser);
    }
    // Invalid UTF-8 inside the source: a lenient decoder makes it valid text, the reader refuses the bytes.
    const at = enc(`{"source":${JSON.stringify(SOURCE)}`).length - 1;
    const broken = new Uint8Array([...EXP.bytes.slice(0, at), 0xff, ...EXP.bytes.slice(at)]);
    expect(read(broken)).toEqual({ ok: false, reason: 'de export is geen geldige UTF-8' });
    expect(holdout(new TextDecoder().decode(broken))).toBe('accepts');
    expect(read(new Uint8Array([0xef, 0xbb, 0xbf, ...EXP.bytes]))).toEqual({ ok: false, reason: 'de export begint met een BOM' });
    expect(read(enc(`${TEXT} `))).toEqual({ ok: false, reason: 'de export is niet canoniek' });
    expect(read(EXP.bytes, LABEL, { maxBytes: EXP.bytes.length - 1 })).toEqual({ ok: false, reason: 'de export is te groot' });
    expect(fromText(TEXT.replace(/"v":1\}/, '"v":-0}'))).toEqual({ ok: false, reason: 'EURUSD: een bar heeft een ongeldige waarde' });
    expect(read(EXP.bytes, 'cTrader demo · other 9')).toEqual({ ok: false, reason: 'export hoort bij een andere bron', foreign: true });
    expect(readExport(EXP.bytes, [...UNI].reverse(), LABEL).ok).toBe(false);
    expect(fromText(oneMissing)).toStrictEqual({ ok: false, reason: 'EURUSD: de laatste bar voor de afsluiting ontbreekt' });
    // The parser's byte limit, and what only the reader refuses: a trailing space and another pair order.
    expect(() => parseDevData(TEXT, EXP.bytes.length - 1)).toThrow(Refusal);
    expect(parseDevData(TEXT, EXP.bytes.length).source).toBe(SOURCE);
    expect(holdout(`${TEXT} `)).toBe('accepts');
    expect(holdout(TEXT)).toBe('accepts');
    expect(read(enc(`${TEXT} `))).toStrictEqual({ ok: false, reason: 'de export is niet canoniek' });
    expect(readExport(EXP.bytes, [...UNI].reverse(), LABEL)).toStrictEqual({ ok: false, reason: 'de export heeft andere paren' });
  });

  it('reads a truncated export as invalid JSON without a throw, and accepts it at exactly its own size limit', () => {
    const truncated = EXP.bytes.slice(0, -1);
    expect(read(truncated)).toStrictEqual({ ok: false, reason: 'de export is geen geldige JSON' });
    expect(holdout(new TextDecoder().decode(truncated))).toBe('refuses');
    const r = read(EXP.bytes, LABEL, { maxBytes: EXP.bytes.length });
    expect(r.ok).toBe(true);
    expect(r.ok && r.value.sha256).toBe(EXP.sha256);
    expect(r.ok && r.value.sha256).toBe(createHash('sha256').update(EXP.bytes).digest('hex'));
  });

  it('compares the source first: a foreign source stays foreign under any label or an invalid universe', () => {
    const foreign = { ok: false, reason: 'export hoort bij een andere bron', foreign: true };
    const B = 'cTrader demo · OTHER-ACCOUNT-456';
    const dup = [...UNI, 'EURUSD'];
    expect(EXP.datasets[0].pip).toBe(0.0001);
    for (const label of ['', 'a\nb', `a${String.fromCharCode(0x2028)}b`, B]) expect(read(EXP.bytes, label), JSON.stringify(label)).toStrictEqual(foreign);
    const other = must(built(good, UNI, B));
    expect(other.source).toBe(`history H1 · ${B}`);
    expect(readExport(other.bytes, dup, LABEL)).toStrictEqual(foreign);
    for (const label of ['a\rb', `a${String.fromCharCode(0x2029)}b`]) expect(readExport(EXP.bytes, UNI, label), JSON.stringify(label)).toStrictEqual(foreign);
    const invalid: string[][] = [[], ['EURUSD', 'NEOUSD'], Array.from({ length: 65 }, () => 'EURUSD')];
    for (const universe of invalid) expect(readExport(other.bytes, universe, LABEL), `${universe.length} pairs`).toStrictEqual(foreign);
    // The structural check comes before the source.
    for (const s of ['{"source":"history H1 · x"}', '{"source":"history H1 · x","datasets":5}', '{"source":5,"datasets":[]}']) expect(readExport(enc(s), UNI, LABEL), s).toStrictEqual({ ok: false, reason: 'de export heeft niet de vaste opbouw' });
    // Controls: the own source under its universe passes, and under the duplicate universe only that is refused.
    const r = read(EXP.bytes);
    expect(r.ok).toBe(true);
    expect(r.ok && r.value.bytes).toEqual(EXP.bytes);
    expect(r.ok && r.value.sha256).toBe(EXP.sha256);
    expect(r.ok && r.value.sha256).toBe(createHash('sha256').update(EXP.bytes).digest('hex'));
    expect(readExport(EXP.bytes, dup, LABEL)).toStrictEqual({ ok: false, reason: 'een paar staat er twee keer in' });
  });
});

describe('scheduleAt', () => {
  const fake = (start: number) => {
    const s = { clock: start, timers: [] as { run: () => void; ms: number }[] };
    return { s, deps: { now: () => s.clock, setTimer: (run: () => void, ms: number) => void s.timers.push({ run, ms }) } };
  };

  it('waits 60 days with capped delays, re-arms early callbacks and runs exactly once', () => {
    const { s, deps } = fake(LAB_CUTOFF_S - 60 * DAY);
    expect(MAX_TIMER_MS).toBe(2147483647);
    let runs = 0;
    expect(scheduleAt(LAB_CUTOFF_S, () => runs++, deps)).toBe(true);
    const delays: number[] = [];
    let early = false;
    while (s.timers.length) {
      const t = s.timers.shift()!;
      delays.push(t.ms);
      expect(t.ms).toBeLessThanOrEqual(MAX_TIMER_MS);
      expect(t.ms).toBeLessThanOrEqual(2147483647);
      // The last long wait ends a minute early: it waits that minute again, without running.
      const isEarly: boolean = !early && t.ms < MAX_TIMER_MS;
      s.clock += isEarly ? t.ms - MIN : t.ms;
      early ||= isEarly;
      t.run();
      if (isEarly) expect(runs).toBe(0);
    }
    expect(delays.filter((d) => d === MAX_TIMER_MS).length).toBeGreaterThanOrEqual(2);
    expect(delays).toContain(MIN);
    expect(s.clock).toBe(LAB_CUTOFF_S);
    expect(runs).toBe(1);
  });

  it('runs when a callback comes late, and does nothing at or after the target', () => {
    const { s, deps } = fake(LAB_CUTOFF_S - 10);
    let runs = 0;
    scheduleAt(LAB_CUTOFF_S, () => runs++, deps);
    s.clock += 5000;
    s.timers.shift()!.run();
    expect(runs).toBe(1);
    expect(s.timers).toEqual([]);
    for (const at of [LAB_CUTOFF_S, LAB_CUTOFF_S + 1]) {
      const f = fake(at);
      expect(scheduleAt(LAB_CUTOFF_S, () => runs++, f.deps)).toBe(false);
      expect(f.s.timers).toEqual([]);
    }
    expect(runs).toBe(1);
  });
});

describe('a saved board of a real Lab on the export', () => {
  const NOW = Date.UTC(2027, 0, 16, 12);
  afterEach(() => vi.restoreAllMocks());
  const two = ['EURUSD', 'USDJPY'];
  const exp = must(built(research(two, SAT), two));
  const text = new TextDecoder().decode(exp.bytes);
  const settings = scoreSettings(DEFAULT_LAB);
  const snapshot = (lab: Lab, hof = lab.saved(), stats: Record<string, unknown> = { ...lab.stats }) => {
    const autopilot = freshAutopilotState({ tf: 'H1', maxDeployments: 8 });
    autopilot.blacklist = [];
    return JSON.stringify({ version: 1, lab: { hof, stats }, autopilot });
  };
  const check = (snap: string) => checkSnapshot(parseSnapshot(snap), parseDevData(text), calendar(0).T);
  const stepUntil = (lab: Lab, done: () => boolean, max: number) => {
    for (let k = 0; k < max && !done(); k++) lab.step();
    expect(done()).toBe(true);
  };

  it('matches the identity, re-tests a known rule onto the export and passes the holdout checks', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const lab = new Lab(21, DEFAULT_LAB);
    const otherVolume: Dataset[] = exp.datasets.map((d) => ({ ...d, candles: d.candles.map((c) => ({ ...c, v: 2 })) }));
    lab.setData(otherVolume, 'real', 'eerste data', exp.source, false);
    stepUntil(lab, () => lab.saved().some((e) => strategyById(e.genome.strategy)), 4000);
    const rule = lab.saved().find((e) => strategyById(e.genome.strategy))!;
    const first = { saved: lab.saved(), stats: { ...lab.stats } };
    expect(lab.setData(exp.datasets, 'real', 'export', exp.source, false)).toBe(true);
    expect(lab.stats.retest).toBeGreaterThan(0);
    stepUntil(lab, () => lab.stats.retest === 0, 200);
    const again = lab.saved().find((e) => e.id === rule.id)!;
    expect(again).toBeDefined();
    expect(again.dataVersion).toBe(lab.stats.dataVersion);
    expect(lab.stats.dataVersion).toBe(first.stats.dataVersion + 1);
    expect(again.dataId).toBe(lab.stats.dataId);
    expect(again.dataId).not.toBe(rule.dataId);
    const id = scoreIdentity(dataIdentity(exp.source, exp.datasets), settings);
    expect(lab.stats.dataId).toBe(id.id);
    expect(lab.stats.bars).toBe(id.bars);
    expect(lab.stats.lastBar).toBe(FINAL);
    expect(lab.stats.settingsId).toBe(settingsIdentity(settings));
    const snap = snapshot(lab);
    const ok = check(snap);
    expect(ok.board.map((e) => e.id)).toContain(rule.id);
    // Refused: stand-in data, a pending re-test, a board of the earlier version.
    expect(() => parseSnapshot(snapshot(lab, lab.saved(), { ...lab.stats, provisional: true }))).toThrow(Refusal);
    expect(() => parseSnapshot(snapshot(lab, lab.saved(), { ...lab.stats, retest: 1 }))).toThrow(/re-test/);
    expect(() => check(snapshot(lab, first.saved))).toThrow(/stale score/);
    // The same data and source under another display label: same version, the board stays valid.
    const version = lab.stats.dataVersion;
    expect(lab.setData(exp.datasets, 'real', 'een ander label', exp.source, false)).toBe(false);
    expect(lab.stats.dataVersion).toBe(version);
    expect(lab.stats.retest).toBe(0);
    expect(usableBoard(lab.hof(), lab.stats).map((e) => e.id)).toEqual(ok.board.map((e) => e.id));
    expect(check(snapshot(lab)).board.length).toBe(ok.board.length);
  }, 60_000);

  it('a Lab with another commission is refused', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const lab = new Lab(21, { ...DEFAULT_LAB, commissionPerLot: 7 });
    lab.setData(exp.datasets, 'real', 'export', exp.source, false);
    for (let k = 0; k < 20; k++) lab.step();
    expect(() => check(snapshot(lab))).toThrow(/other score settings/);
  });
});

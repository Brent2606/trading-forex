import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Candle, Timeframe } from '../src/core/candles';
import { initAnalysis } from '../src/ui/analysis';
import type { App } from '../src/ui/context';
import { bar } from './helpers';

// Invented prices on fixed UTC timestamps. No real data, no network, no host clock.
const START = Date.UTC(2026, 0, 5);
const STEP = 3_600_000;

/** Equal-open, equal-close candles centred on `mid`; widths[i] is the high-low range of candle i. */
function centred(mid: number, widths: readonly number[]): Candle[] {
  return widths.map((w, i) => bar(START + i * STEP, mid, mid + w / 2, mid - w / 2, mid));
}

/** EURUSD: a first 38-pip range followed by 10-pip ranges. */
const eurusd = (n: number) => centred(1.1, Array.from({ length: n }, (_, i) => (i === 0 ? 0.0038 : 0.001)));

type Listener = (e: unknown) => void;

function fakeElement() {
  const listeners: Record<string, Listener[]> = {};
  return {
    innerHTML: '',
    textContent: '',
    value: '',
    listeners,
    addEventListener(type: string, fn: Listener) {
      (listeners[type] ??= []).push(fn);
    },
  };
}

function setup() {
  const ids = ['sessions', 'str-lb', 'scan-table', 'cor-tf', 'cor-n'];
  const els = new Map(ids.map((id) => [id, fakeElement()]));
  vi.stubGlobal('document', { getElementById: (id: string) => els.get(id) ?? null });
  const fixtures = new Map<string, readonly Candle[]>();
  const app = {
    prefs: { symbol: 'EURUSD', tf: 'H1' },
    market: { series: (symbol: string, tf: Timeframe) => fixtures.get(`${symbol}:${tf}`) ?? [] },
  };
  const { renderScanner } = initAnalysis(app as unknown as App);
  const set = (symbol: string, tf: Timeframe, candles: readonly Candle[]) => fixtures.set(`${symbol}:${tf}`, candles);
  /** Text of every cell in the row whose pair cell carries data-s="symbol". */
  const cells = (symbol: string): string[] => {
    const html = els.get('scan-table')!.innerHTML;
    const row = html.match(new RegExp(`<tr><td class="pairc" data-s="${symbol}">.*?</tr>`));
    expect(row, `row for ${symbol}`).not.toBeNull();
    return [...row![0].matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]+>/g, ''));
  };
  const atrCell = (symbol: string) => cells(symbol).at(-2);
  const dayCell = (symbol: string) => cells(symbol).at(-1);
  return { set, renderScanner, cells, atrCell, dayCell };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('scanner ATR H1 uses the shared Wilder ATR', () => {
  it('shows — until 14 candles, then Wilder-smoothed pips, on the same scanner instance', () => {
    const ctx = setup();
    // A D1 range that differs from every ATR value keeps the final cell distinct from the ATR cell.
    ctx.set('EURUSD', 'D1', [bar(START, 1.1, 1.1025, 1.0975, 1.1)]);
    for (const [n, expected] of [
      [0, '—'],
      [1, '—'],
      [13, '—'],
      [14, '12.0p'],
      [15, '11.9p'],
    ] as const) {
      ctx.set('EURUSD', 'H1', eurusd(n));
      ctx.renderScanner();
      expect(ctx.atrCell('EURUSD'), `${n} candles`).toBe(expected);
      expect(ctx.dayCell('EURUSD'), `${n} candles`).toBe('50.0p');
      expect(ctx.cells('EURUSD')[0]).toBe('EUR/USD');
    }
  });

  it('renders a valid zero ATR as 0.0p', () => {
    const ctx = setup();
    ctx.set('EURUSD', 'H1', centred(1.1, Array.from({ length: 14 }, () => 0)));
    ctx.renderScanner();
    expect(ctx.atrCell('EURUSD')).toBe('0.0p');
    expect(ctx.dayCell('EURUSD')).toBe('0.0p');
  });

  it('converts with each instrument pip size in its own row', () => {
    const ctx = setup();
    ctx.set('EURUSD', 'H1', eurusd(15));
    ctx.set('USDJPY', 'H1', centred(150, Array.from({ length: 14 }, () => 0.12)));
    ctx.renderScanner();
    expect(ctx.cells('USDJPY')[0]).toBe('USD/JPY');
    expect(ctx.atrCell('USDJPY')).toBe('12.0p');
    expect(ctx.atrCell('EURUSD')).toBe('11.9p');
    expect(ctx.dayCell('USDJPY')).toBe('0.0p');
  });
});

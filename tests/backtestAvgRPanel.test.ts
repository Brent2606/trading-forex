import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBacktest, type BacktestResult, type BtTrade } from '../src/core/backtest';
import { getLang, setLang, tr } from '../src/core/i18n';
import { computeStats } from '../src/core/stats';
import { initBacktest } from '../src/ui/backtestPanel';
import type { App } from '../src/ui/context';
import { bar } from './helpers';

// Calls the real engine unless a test scripts one result with mockImplementationOnce.
vi.mock('../src/core/backtest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/backtest')>();
  return { ...actual, runBacktest: vi.fn(actual.runBacktest) };
});

// Invented prices on fixed UTC timestamps. No real data, no network, no host clock.
const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);
const CANDLES = Array.from({ length: 60 }, (_, i) => {
  const p = 1.1 + 0.0004 * Math.sin(i / 3);
  return bar(T0 + i * H, p, p + 0.0006, p - 0.0006, p + 0.0001);
});

type Listener = (e: unknown) => void;

function fakeElement(value = '') {
  const listeners: Record<string, Listener[]> = {};
  return {
    innerHTML: '',
    textContent: '',
    value,
    checked: true,
    disabled: false,
    dataset: {} as Record<string, string>,
    listeners,
    addEventListener(type: string, fn: Listener) {
      (listeners[type] ??= []).push(fn);
    },
    querySelector: (_sel: string): unknown => null,
    querySelectorAll: (_sel: string): unknown[] => [],
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
  };
}

function setup() {
  const values: Record<string, string> = { 'bt-tf': 'H1', 'bt-source': 'chart', 'bt-risk': '1', 'bt-lots': '0.1', 'bt-sl': '2', 'bt-tp': '3', 'bt-trend': '0' };
  const ids = [
    'bt-strategy', 'bt-source', 'bt-params', 'bt-blurb', 'bt-tf', 'bt-form', 'bt-clear-marks', 'bt-file', 'bt-csv-info',
    'bt-risk', 'bt-lots', 'bt-sl', 'bt-tp', 'bt-trend', 'bt-opp', 'bt-long', 'bt-short', 'bt-tiles', 'bt-curve', 'bt-note',
  ];
  const els = new Map(ids.map((id) => [id, fakeElement(values[id] ?? '')]));
  vi.stubGlobal('document', { getElementById: (id: string) => els.get(id) ?? null, documentElement: {} });
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));

  const app = {
    chartSource: 'live',
    csv: null,
    marks: null,
    prefs: { symbol: 'EURUSD', tf: 'H1' },
    market: { series: vi.fn(() => CANDLES), mid: () => undefined },
    engine: { state: { settings: { commissionPerLot: 7, startBalance: 10_000, leverage: 30 } } },
    toast: vi.fn(),
    log: vi.fn(),
    select: vi.fn(),
    showCsvOnChart: vi.fn(),
  };
  initBacktest(app as unknown as App);
  const submit = els.get('bt-form')!.listeners['submit'];
  expect(submit).toHaveLength(1);
  return {
    app,
    els,
    run() {
      submit[0]({ preventDefault() {} });
      return els.get('bt-tiles')!.innerHTML;
    },
  };
}

interface Tile {
  k: string;
  cls: string;
  v: string;
}
function tiles(html: string): Tile[] {
  return [...html.matchAll(/<div class="tile"><span class="k">([^<]*)<\/span><span class="v ([^"]*)">([^<]*)<\/span>/g)].map((m) => ({
    k: m[1],
    cls: m[2].trim(),
    v: m[3],
  }));
}
function avgRTile(html: string): Tile {
  const all = tiles(html);
  const found = all.filter((t) => t.k === 'Avg R');
  expect(found).toHaveLength(1);
  // Placed immediately after Expectancy; every existing tile still there.
  const keys = all.map((t) => t.k);
  expect(keys).toEqual([
    'Net P/L', 'Trades', 'Win rate', 'Profit factor', 'Expectancy', 'Avg R',
    'Max drawdown', 'Avg win', 'Avg loss', 'Exposure', 'Buy & hold',
  ]);
  return found[0];
}

function trade(i: number, net: number, risk: number): BtTrade {
  return { side: 'buy', entryIdx: i, exitIdx: i + 2, entry: 1.1, exit: 1.1, units: 10_000, pips: 0, net, risk, reason: 'end' };
}

/** A scripted engine result: real computeStats over the given trades and R multiples. */
function scriptResult(rows: { net: number; risk: number; r: number | null }[]): BacktestResult {
  const trades = rows.map((x, k) => trade(10 + 5 * k, x.net, x.risk));
  const stats = computeStats(
    trades.map((t, k) => ({ net: t.net, closeTime: CANDLES[t.exitIdx].t, r: rows[k].r })),
    10_000,
  );
  return {
    trades,
    equity: new Float64Array(CANDLES.length).fill(10_000),
    stats,
    maxDrawdown: 0,
    maxDrawdownPct: 0,
    returnPct: 0,
    buyHoldPct: 0,
    exposurePct: 0,
  };
}

afterEach(() => {
  vi.mocked(runBacktest).mockClear();
  vi.unstubAllGlobals();
  setLang('en');
});

describe('backtest panel Avg R tile', () => {
  it('shows a positive average with + sign, two decimals, R suffix and pos styling', () => {
    vi.mocked(runBacktest).mockImplementationOnce(() =>
      scriptResult([
        { net: 150, risk: 100, r: 1.5 },
        { net: -100, risk: 100, r: -1 },
        { net: 125, risk: 100, r: 1.25 },
      ]),
    );
    const t = avgRTile(setup().run());
    expect(t).toEqual({ k: 'Avg R', v: '+0.58R', cls: 'pos' });
  });

  it('shows a negative average with neg styling', () => {
    vi.mocked(runBacktest).mockImplementationOnce(() =>
      scriptResult([
        { net: -100, risk: 100, r: -1 },
        { net: 25, risk: 100, r: 0.25 },
      ]),
    );
    const t = avgRTile(setup().run());
    expect(t).toEqual({ k: 'Avg R', v: '-0.38R', cls: 'neg' });
  });

  it('shows zero as +0.00R with neutral styling', () => {
    vi.mocked(runBacktest).mockImplementationOnce(() => scriptResult([{ net: 0, risk: 100, r: 0 }]));
    const t = avgRTile(setup().run());
    expect(t).toEqual({ k: 'Avg R', v: '+0.00R', cls: '' });
  });

  it('shows a neutral em dash when avgR is unavailable although trades exist', () => {
    vi.mocked(runBacktest).mockImplementationOnce(() =>
      scriptResult([
        { net: 40, risk: 0, r: null },
        { net: -20, risk: 0, r: null },
      ]),
    );
    const html = setup().run();
    expect(tiles(html).find((t) => t.k === 'Trades')!.v).toBe('2');
    expect(avgRTile(html)).toEqual({ k: 'Avg R', v: '—', cls: '' });
  });

  it('shows a neutral em dash for a run without trades', () => {
    vi.mocked(runBacktest).mockImplementationOnce(() => scriptResult([]));
    const html = setup().run();
    expect(tiles(html).find((t) => t.k === 'Trades')!.v).toBe('0');
    expect(avgRTile(html)).toEqual({ k: 'Avg R', v: '—', cls: '' });
  });

  it('renders the real engine result for invented candles', () => {
    const ctx = setup();
    const html = ctx.run();
    expect(ctx.app.market.series).toHaveBeenCalledWith('EURUSD', 'H1');
    expect(runBacktest).toHaveBeenCalledTimes(1);
    const r = vi.mocked(runBacktest).mock.results[0].value as BacktestResult;
    const a = r.stats.avgR;
    const t = avgRTile(html);
    if (Number.isFinite(a)) {
      expect(t.v).toBe((a >= 0 ? '+' : '') + a.toFixed(2) + 'R');
      expect(t.cls).toBe(a > 0 ? 'pos' : a < 0 ? 'neg' : '');
    } else expect(t).toEqual({ k: 'Avg R', v: '—', cls: '' });
    expect(ctx.app.log).toHaveBeenCalledTimes(1);
  });

  it('the tile label uses the existing Dutch translation', () => {
    expect(getLang()).toBe('en');
    setLang('nl');
    expect(tr('Avg R')).toBe('Gem. R');
  });
});

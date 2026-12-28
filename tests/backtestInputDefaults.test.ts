import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultParams, runBacktest, STRATEGIES, type BacktestConfig, type BacktestResult } from '../src/core/backtest';
import { initBacktest } from '../src/ui/backtestPanel';
import type { App } from '../src/ui/context';
import { bar } from './helpers';

// Calls the real engine; individual tests wrap it once to snapshot the inputs at calculation time.
vi.mock('../src/core/backtest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/backtest')>();
  return { ...actual, runBacktest: vi.fn(actual.runBacktest) };
});

// ~200 invented, oscillating EURUSD H1 candles on fixed UTC timestamps. No real data, no network,
// no host clock. The slow wave makes the 20/50 EMA pair cross several times.
const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);
const CANDLES = Array.from({ length: 200 }, (_, i) => {
  const o = 1.1 + 0.004 * Math.sin((i - 1) / 7) + 0.0005 * Math.sin((i - 1) * 1.3);
  const c = 1.1 + 0.004 * Math.sin(i / 7) + 0.0005 * Math.sin(i * 1.3);
  return bar(T0 + i * H, o, Math.max(o, c) + 0.0004, Math.min(o, c) - 0.0004, c);
});

const SETTING_IDS = ['bt-risk', 'bt-lots', 'bt-sl', 'bt-tp', 'bt-trend'] as const;
type SettingId = (typeof SETTING_IDS)[number];
const SETTING_DEFAULTS: Record<SettingId, string> = { 'bt-risk': '1', 'bt-lots': '0.1', 'bt-sl': '2', 'bt-tp': '3', 'bt-trend': '0' };

type Listener = (e: unknown) => void;

interface FakeInput {
  dataset: { k: string };
  value: string;
}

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

interface Snapshot {
  settings: Record<SettingId, string>;
  params: Record<string, string>;
}

function setup(strategyId: string, settings: Partial<Record<SettingId, string>>, paramValues: Record<string, string>) {
  const values: Record<string, string> = { 'bt-tf': 'H1', 'bt-source': 'chart', ...SETTING_DEFAULTS, ...settings };
  const ids = [
    'bt-strategy', 'bt-source', 'bt-params', 'bt-blurb', 'bt-tf', 'bt-form', 'bt-clear-marks', 'bt-file', 'bt-csv-info',
    'bt-risk', 'bt-lots', 'bt-sl', 'bt-tp', 'bt-trend', 'bt-opp', 'bt-long', 'bt-short', 'bt-tiles', 'bt-curve', 'bt-note',
  ];
  const els = new Map(ids.map((id) => [id, fakeElement(values[id] ?? '')]));
  const inputs: FakeInput[] = Object.entries(paramValues).map(([k, value]) => ({ dataset: { k }, value }));
  els.get('bt-params')!.querySelectorAll = (sel: string) => (sel === 'input[data-k]' ? inputs : []);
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
  els.get('bt-strategy')!.value = strategyId;
  const submit = els.get('bt-form')!.listeners['submit'];
  expect(submit).toHaveLength(1);

  const snapshot = (): Snapshot => ({
    settings: Object.fromEntries(SETTING_IDS.map((id) => [id, els.get(id)!.value])) as Record<SettingId, string>,
    params: Object.fromEntries(inputs.map((i) => [i.dataset.k, i.value])),
  });

  return {
    app,
    snapshot,
    async run(): Promise<{ cfg: BacktestConfig; result: BacktestResult; atEngine: Snapshot }> {
      const actual = await vi.importActual<typeof import('../src/core/backtest')>('../src/core/backtest');
      let atEngine: Snapshot | null = null;
      vi.mocked(runBacktest).mockImplementationOnce((cfg) => {
        atEngine = snapshot();
        return actual.runBacktest(cfg);
      });
      submit[0]({ preventDefault() {} });
      expect(app.toast).not.toHaveBeenCalled();
      expect(runBacktest).toHaveBeenCalledTimes(1);
      const call = vi.mocked(runBacktest).mock;
      expect(atEngine).not.toBeNull();
      return { cfg: call.calls[0][0], result: call.results[0].value as BacktestResult, atEngine: atEngine! };
    },
  };
}

function strategy(id: string) {
  const s = STRATEGIES.find((x) => x.id === id);
  expect(s).toBeDefined();
  return s!;
}

afterEach(() => {
  vi.mocked(runBacktest).mockClear();
  vi.unstubAllGlobals();
});

describe('backtest panel: blank numeric inputs fall back to the defaults', () => {
  it.each([
    ['empty strings', ''],
    ['spaces', '   '],
    ['tabs and newlines', '\t \n'],
  ])('restores all five settings from %s before the engine runs', async (_name, blank) => {
    const ctx = setup('ema-cross', Object.fromEntries(SETTING_IDS.map((id) => [id, blank])), { fast: '20', slow: '50' });
    const { cfg, atEngine } = await ctx.run();
    expect(atEngine.settings).toEqual(SETTING_DEFAULTS);
    expect(ctx.snapshot().settings).toEqual(SETTING_DEFAULTS);
    expect(cfg.riskPct).toBe(1);
    expect(cfg.fixedLots).toBe(0.1);
    expect(cfg.slAtr).toBe(2);
    expect(cfg.tpAtr).toBe(3);
    expect(cfg.trendFilter).toBe(0);
  });

  it.each([
    ['empty strings', ''],
    ['whitespace', '  \t '],
  ])('restores macd-cross parameters from %s to their ParamDef defaults', async (_name, blank) => {
    const macd = strategy('macd-cross');
    expect(defaultParams(macd)).toEqual({ fast: 12, slow: 26, signal: 9 });
    const ctx = setup('macd-cross', {}, { fast: blank, slow: blank, signal: blank });
    const { cfg, atEngine } = await ctx.run();
    expect(cfg.strategy.id).toBe('macd-cross');
    expect(atEngine.params).toEqual({ fast: '12', slow: '26', signal: '9' });
    expect(cfg.params).toEqual({ fast: 12, slow: 26, signal: 9 });
  });

  it('restores only the blank macd-cross parameter and keeps the valid overrides', async () => {
    const ctx = setup('macd-cross', {}, { fast: '8', slow: ' ', signal: '5' });
    const { cfg, atEngine } = await ctx.run();
    expect(atEngine.params).toEqual({ fast: '8', slow: '26', signal: '5' });
    expect(cfg.params).toEqual({ fast: 8, slow: 26, signal: 5 });
  });

  it('restores session-breakout open 7 when blank and keeps an explicit 0', async () => {
    expect(defaultParams(strategy('session-breakout'))).toEqual({ open: 7, hours: 6 });

    const blank = setup('session-breakout', {}, { open: '', hours: '  ' });
    const a = await blank.run();
    expect(a.atEngine.params).toEqual({ open: '7', hours: '6' });
    expect(a.cfg.params).toEqual({ open: 7, hours: 6 });
    vi.mocked(runBacktest).mockClear();
    vi.unstubAllGlobals();

    const zero = setup('session-breakout', {}, { open: '0', hours: '4' });
    const b = await zero.run();
    expect(b.atEngine.params).toEqual({ open: '0', hours: '4' });
    expect(b.cfg.params).toEqual({ open: 0, hours: 4 });
  });

  it('keeps explicit zero stop, target and trend and valid nonzero overrides unchanged', async () => {
    const ctx = setup('ema-cross', { 'bt-risk': '0.5', 'bt-lots': '0.3', 'bt-sl': '0', 'bt-tp': '0', 'bt-trend': '0' }, { fast: '10', slow: '30' });
    const { cfg, atEngine } = await ctx.run();
    expect(atEngine.settings).toEqual({ 'bt-risk': '0.5', 'bt-lots': '0.3', 'bt-sl': '0', 'bt-tp': '0', 'bt-trend': '0' });
    expect(cfg).toMatchObject({ riskPct: 0.5, fixedLots: 0.3, slAtr: 0, tpAtr: 0, trendFilter: 0 });
    expect(cfg.params).toEqual({ fast: 10, slow: 30 });
  });

  it('mixes blank settings with valid nonzero overrides', async () => {
    const ctx = setup('ema-cross', { 'bt-risk': '2', 'bt-lots': ' ', 'bt-sl': '1.5', 'bt-tp': '', 'bt-trend': '100' }, { fast: '15', slow: '' });
    const { cfg, atEngine } = await ctx.run();
    expect(atEngine.settings).toEqual({ 'bt-risk': '2', 'bt-lots': '0.1', 'bt-sl': '1.5', 'bt-tp': '3', 'bt-trend': '100' });
    expect(atEngine.params).toEqual({ fast: '15', slow: '50' });
    expect(cfg).toMatchObject({ riskPct: 2, fixedLots: 0.1, slAtr: 1.5, tpAtr: 3, trendFilter: 100 });
    expect(cfg.params).toEqual({ fast: 15, slow: 50 });
  });
});

describe('backtest panel: blank stop sizes like the 2 ATR default on the real engine', () => {
  async function runWithStop(sl: string) {
    const ctx = setup('ema-cross', { 'bt-sl': sl, 'bt-lots': '0.1' }, { fast: '20', slow: '50' });
    const out = await ctx.run();
    vi.mocked(runBacktest).mockClear();
    vi.unstubAllGlobals();
    return out;
  }

  it('blank stop equals explicit 2; explicit 0 keeps fixed lots with zero risk and NaN avg R', async () => {
    const blank = await runWithStop('');
    const two = await runWithStop('2');
    const zero = await runWithStop('0');

    expect(blank.atEngine.settings['bt-sl']).toBe('2');
    expect(blank.cfg.slAtr).toBe(2);
    expect(two.cfg.slAtr).toBe(2);
    expect(zero.cfg.slAtr).toBe(0);
    expect(zero.atEngine.settings['bt-sl']).toBe('0');

    for (const r of [blank.result, two.result, zero.result]) expect(r.trades.length).toBeGreaterThan(0);

    // Blank and explicit 2 give the very same real result.
    expect(blank.result.trades).toEqual(two.result.trades);
    expect(blank.result.stats).toEqual(two.result.stats);
    for (const t of blank.result.trades) expect(t.risk).toBeGreaterThan(0);
    expect(Number.isFinite(blank.result.stats.avgR)).toBe(true);

    // No stop: fixed 0.1 lot = 10,000 units, nothing at risk, average R unavailable.
    for (const t of zero.result.trades) {
      expect(t.units).toBe(10_000);
      expect(t.risk).toBe(0);
    }
    expect(Number.isNaN(zero.result.stats.avgR)).toBe(true);
  });
});

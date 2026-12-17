import { afterEach, describe, expect, it, vi } from 'vitest';
import { freshState, TradingEngine } from '../src/core/account';
import { checkAlerts, type PriceAlert } from '../src/core/alerts';
import { initDesk } from '../src/ui/desk';
import { DEFAULT_PREFS, type App } from '../src/ui/context';
import { FakeMarket } from './helpers';

// PAPER/DEMO only: synthetic FakeMarket quotes (EURUSD bid 1.1, USDJPY bid 150), a fake DOM and
// the real desk alert form listener. No real prices, no external services, no host clock.

type Listener = (e: unknown) => void;

interface FakeEl {
  id: string;
  hidden: boolean;
  value: string;
  innerHTML: string;
  textContent: string;
  dataset: Record<string, string>;
  listeners: Record<string, Listener[]>;
  classList: { toggle(name: string, on?: boolean): boolean; contains(name: string): boolean };
  addEventListener(type: string, fn: Listener): void;
  querySelector(sel: string): FakeEl | null;
  querySelectorAll(sel: string): FakeEl[];
  closest(sel: string): FakeEl | null;
  focus(): void;
  select(): void;
}

function fakeElement(id: string): FakeEl {
  const classes = new Set<string>();
  const el: FakeEl = {
    id,
    hidden: false,
    value: '',
    innerHTML: '',
    textContent: '',
    dataset: {},
    listeners: {},
    classList: {
      toggle(name, on) {
        const want = on ?? !classes.has(name);
        if (want) classes.add(name);
        else classes.delete(name);
        return want;
      },
      contains: (name) => classes.has(name),
    },
    addEventListener(type, fn) {
      (el.listeners[type] ??= []).push(fn);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    focus() {},
    select() {},
  };
  return el;
}

const CREATED_AT = Date.UTC(2026, 10, 25, 12, 0, 0); // fixed synthetic time for Date.now inside the handler
const T1 = Date.UTC(2026, 10, 25, 12, 1, 0);
const T2 = Date.UTC(2026, 10, 25, 12, 2, 0);
const T3 = Date.UTC(2026, 10, 25, 12, 3, 0);

function setup() {
  const market = new FakeMarket(); // EURUSD bid 1.1, USDJPY bid 150
  const engine = new TradingEngine(freshState(), market);
  engine.onTick();

  const els = new Map<string, FakeEl>();
  const tools = fakeElement('pane-tools');
  const el = (id: string) => {
    if (!els.has(id)) els.set(id, fakeElement(id));
    return els.get(id)!;
  };
  vi.stubGlobal('document', {
    getElementById: el,
    querySelector: (sel: string) => (sel === '[data-pane="positions"] .pane-tools' ? tools : null),
  });
  vi.spyOn(Date, 'now').mockReturnValue(CREATED_AT);

  let nextId = 1;
  const alerts: PriceAlert[] = [];
  const app = {
    bot: false,
    engine,
    market,
    prefs: structuredClone(DEFAULT_PREFS),
    alerts,
    positionTag: () => null,
    log: vi.fn(),
    toast: vi.fn(),
    sound: vi.fn(),
    savePrefs: vi.fn(),
    saveAccount: vi.fn(),
    saveAlerts: vi.fn(),
    nextAlertId: vi.fn(() => nextId++),
  };
  initDesk(app as unknown as App);

  const submit = (symbol: string, cond: 'auto' | 'above' | 'below', price: string) => {
    el('al-symbol').value = symbol;
    el('al-cond').value = cond;
    el('al-price').value = price;
    const ls = el('al-form').listeners.submit ?? [];
    expect(ls.length).toBe(1);
    const preventDefault = vi.fn();
    ls[0]({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
  };
  return { market, app, alerts, submit };
}

type Ctx = ReturnType<typeof setup>;

function expectRejected(ctx: Ctx) {
  expect(ctx.app.toast).toHaveBeenCalledTimes(1);
  expect(ctx.app.toast.mock.calls[0][0]).toBe('Alert');
  expect(ctx.app.toast.mock.calls[0][2]).toBe('err');
  expect(ctx.alerts).toEqual([]);
  expect(ctx.app.nextAlertId).not.toHaveBeenCalled();
  expect(ctx.app.saveAlerts).not.toHaveBeenCalled();
  expect(ctx.app.log).not.toHaveBeenCalled();
}

function expectAccepted(ctx: Ctx, symbol: string, cond: 'above' | 'below', price: number, log: string) {
  expect(ctx.app.toast).not.toHaveBeenCalled();
  expect(ctx.alerts).toStrictEqual([{ id: 1, symbol, cond, price, createdAt: CREATED_AT, triggeredAt: null }]);
  expect(ctx.app.nextAlertId).toHaveBeenCalledTimes(1);
  expect(ctx.app.saveAlerts).toHaveBeenCalledTimes(1);
  expect(ctx.app.log).toHaveBeenCalledTimes(1);
  expect(ctx.app.log).toHaveBeenCalledWith(log, 'info');
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('desk alert form rejects thresholds that round onto the bid', () => {
  it.each([
    ['EURUSD', 'above', '1.100004'],
    ['EURUSD', 'below', '1.099996'],
    ['EURUSD', 'auto', '1.100004'],
    ['EURUSD', 'auto', '1.099996'],
    ['USDJPY', 'above', '150.0004'],
    ['USDJPY', 'below', '149.9996'],
    ['USDJPY', 'auto', '150.0004'],
    ['USDJPY', 'auto', '149.9996'],
  ] as const)('%s %s %s', (symbol, cond, price) => {
    const ctx = setup();
    ctx.submit(symbol, cond, price);
    expectRejected(ctx);
  });
});

describe('desk alert form rejects explicit directions on the wrong side', () => {
  it.each([
    ['EURUSD', 'above', '1.09999'],
    ['EURUSD', 'below', '1.10001'],
    ['USDJPY', 'above', '149.999'],
    ['USDJPY', 'below', '150.001'],
  ] as const)('%s %s %s', (symbol, cond, price) => {
    const ctx = setup();
    ctx.submit(symbol, cond, price);
    expectRejected(ctx);
  });
});

describe('desk alert form rejects invalid prices', () => {
  it.each([
    ['positive input rounding to zero', '0.000001'],
    ['zero', '0'],
    ['negative', '-1.1'],
    ['nonnumeric (NaN)', 'abc'],
    ['Infinity', 'Infinity'],
    ['overflow during rounding', '1e308'],
  ])('%s: %s', (_name, price) => {
    const ctx = setup();
    ctx.submit('EURUSD', 'auto', price);
    expectRejected(ctx);
  });
});

describe('desk alert form accepts valid thresholds at instrument precision', () => {
  it.each([
    ['EURUSD', 'auto', '1.100006', 'above', 1.10001, 'Alert set: EUR/USD bid ≥ 1.10001'],
    ['EURUSD', 'auto', '1.099994', 'below', 1.09999, 'Alert set: EUR/USD bid ≤ 1.09999'],
    ['USDJPY', 'auto', '150.0006', 'above', 150.001, 'Alert set: USD/JPY bid ≥ 150.001'],
    ['USDJPY', 'auto', '149.9994', 'below', 149.999, 'Alert set: USD/JPY bid ≤ 149.999'],
    ['EURUSD', 'above', '1.100006', 'above', 1.10001, 'Alert set: EUR/USD bid ≥ 1.10001'],
    ['EURUSD', 'below', '1.099994', 'below', 1.09999, 'Alert set: EUR/USD bid ≤ 1.09999'],
    ['USDJPY', 'above', '150.0006', 'above', 150.001, 'Alert set: USD/JPY bid ≥ 150.001'],
    ['USDJPY', 'below', '149.9994', 'below', 149.999, 'Alert set: USD/JPY bid ≤ 149.999'],
  ] as const)('%s %s %s → %s %s', (symbol, cond, input, want, price, log) => {
    const ctx = setup();
    ctx.submit(symbol, cond, input);
    expectAccepted(ctx, symbol, want, price, log);
  });

  it('the form-created EURUSD alert fires exactly once when the bid reaches 1.10001', () => {
    const ctx = setup();
    ctx.submit('EURUSD', 'auto', '1.100006');
    expectAccepted(ctx, 'EURUSD', 'above', 1.10001, 'Alert set: EUR/USD bid ≥ 1.10001');
    const alert = ctx.alerts[0];

    expect(checkAlerts(ctx.alerts, ctx.market.quote, T1)).toEqual([]);
    expect(alert.triggeredAt).toBeNull();

    ctx.market.set('EURUSD', 1.10001);
    const hits = checkAlerts(ctx.alerts, ctx.market.quote, T2);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toBe(alert);
    expect(alert.triggeredAt).toBe(T2);

    expect(checkAlerts(ctx.alerts, ctx.market.quote, T3)).toEqual([]);
    expect(alert.triggeredAt).toBe(T2);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, freshState, TradingEngine } from '../src/core/account';
import { initDesk } from '../src/ui/desk';
import { DEFAULT_PREFS, type App } from '../src/ui/context';
import { FakeMarket } from './helpers';

// PAPER/DEMO only: the real paper TradingEngine on the hand-driven FakeMarket (synthetic quotes,
// fixed synthetic clock), a fake DOM and simulated orders. No real prices, no external services,
// no host clock.

type Listener = (e: unknown) => void;

interface FakeEl {
  id: string;
  hidden: boolean;
  checked: boolean;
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
  getBoundingClientRect(): { width: number; height: number };
  focus(): void;
  select(): void;
}

function fakeElement(id: string): FakeEl {
  const classes = new Set<string>();
  const el: FakeEl = {
    id,
    hidden: false,
    checked: false,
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
    // Zero-sized: drawCurve returns before it needs a browser canvas.
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    focus() {},
    select() {},
  };
  return el;
}

/**
 * Synthetic paper account: starts at 10000 with zero commission, one closed EURUSD trade of
 * -100 (10000 units bought at the 1.1001 ask, closed manually at a 1.0901 bid), balance 9900.
 */
function setup(opts: { openBook?: boolean } = {}) {
  const market = new FakeMarket(); // EURUSD bid 1.1000 / ask 1.1001
  const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }), market);
  engine.onTick();

  const opened = engine.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'market', slPips: 150 });
  expect(opened.ok).toBe(true);
  if (!opened.ok) throw new Error(opened.error);
  expect('entry' in opened.value && opened.value.entry).toBe(1.1001);
  market.set('EURUSD', 1.0901);
  engine.onTick();
  const closed = engine.close(opened.value.id);
  expect(closed.ok).toBe(true);
  expect(engine.state.history).toHaveLength(1);
  expect(engine.state.history[0].net).toBe(-100);
  expect(engine.state.balance).toBe(9900);
  expect(engine.state.settings.startBalance).toBe(10_000);

  if (opts.openBook) {
    expect(engine.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'market', slPips: 150 }).ok).toBe(true);
    expect(engine.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'limit', price: 1.08, slPips: 150 }).ok).toBe(true);
    expect(engine.state.positions).toHaveLength(1);
    expect(engine.state.orders).toHaveLength(1);
  }

  const els = new Map<string, FakeEl>();
  const el = (id: string) => {
    if (!els.has(id)) els.set(id, fakeElement(id));
    return els.get(id)!;
  };
  const tools = fakeElement('pane-tools');
  vi.stubGlobal('document', {
    getElementById: el,
    querySelector: (sel: string) => (sel === '[data-pane="positions"] .pane-tools' ? tools : null),
  });

  const prefs = structuredClone(DEFAULT_PREFS);
  const app = {
    bot: false,
    engine,
    market,
    prefs,
    alerts: [],
    positionTag: () => null,
    log: vi.fn(),
    toast: vi.fn(),
    sound: vi.fn(),
    savePrefs: vi.fn(),
    saveAccount: vi.fn(),
    saveAlerts: vi.fn(),
    nextAlertId: vi.fn(() => 1),
  };
  const desk = initDesk(app as unknown as App);
  const reset = vi.spyOn(engine, 'reset');
  el('a-reset-confirm').hidden = true;

  const one = (id: string, type: string) => {
    const ls = el(id).listeners[type] ?? [];
    expect(ls).toHaveLength(1);
    return ls[0];
  };
  const change = (id: string, set: (e: FakeEl) => void) => {
    const target = el(id);
    set(target);
    one('acct-form', 'change')({ target });
  };
  const click = (id: string) => one(id, 'click')({ target: el(id) });

  const tiles = () => {
    desk.renderPerformance();
    const html = el('perf-tiles').innerHTML;
    const net = /<span class="k">Net P\/L<\/span>.*?<span class="s">([^<]*) of start<\/span>/.exec(html);
    const dd = /<span class="k">Max drawdown<\/span><span class="v [^"]*">([^<]*)<\/span>/.exec(html);
    expect(net).not.toBeNull();
    expect(dd).not.toBeNull();
    return { ret: net![1], dd: dd![1] };
  };

  return { market, engine, app, desk, reset, el, change, click, tiles };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('desk starting balance waits for reset confirmation', () => {
  it('a starting balance change and opening the confirmation leave the account untouched', () => {
    const ctx = setup({ openBook: true });
    const before = structuredClone(ctx.engine.state);
    const stateRef = ctx.engine.state;
    expect(ctx.el('a-start').value).toBe('10000');

    ctx.change('a-start', (e) => (e.value = '25000'));
    expect(ctx.engine.state).toBe(stateRef);
    expect(ctx.engine.state.settings.startBalance).toBe(10_000);
    expect(ctx.engine.state).toStrictEqual(before);
    expect(ctx.app.saveAccount).not.toHaveBeenCalled();
    expect(ctx.reset).not.toHaveBeenCalled();
    expect(ctx.el('a-start').value).toBe('25000');

    ctx.click('a-reset');
    expect(ctx.el('a-reset-confirm').hidden).toBe(false);
    expect(ctx.engine.state).toBe(stateRef);
    expect(ctx.engine.state).toStrictEqual(before);
    expect(ctx.app.saveAccount).not.toHaveBeenCalled();
    expect(ctx.reset).not.toHaveBeenCalled();
  });

  it('performance keeps the active start before and after cancelling; a later reset uses 10000', () => {
    const ctx = setup();
    expect(ctx.tiles()).toEqual({ ret: '-1.00%', dd: '1.00%' });

    ctx.change('a-start', (e) => (e.value = '25000'));
    expect(ctx.engine.state.settings.startBalance).toBe(10_000);
    expect(ctx.app.saveAccount).not.toHaveBeenCalled();
    expect(ctx.tiles()).toEqual({ ret: '-1.00%', dd: '1.00%' });

    ctx.click('a-reset');
    expect(ctx.el('a-reset-confirm').hidden).toBe(false);
    ctx.click('a-reset-no');
    expect(ctx.el('a-reset-confirm').hidden).toBe(true);
    expect(ctx.el('a-start').value).toBe('10000');
    expect(ctx.engine.state.settings.startBalance).toBe(10_000);
    expect(ctx.app.saveAccount).not.toHaveBeenCalled();
    expect(ctx.reset).not.toHaveBeenCalled();
    expect(ctx.tiles()).toEqual({ ret: '-1.00%', dd: '1.00%' });

    // The cancelled proposal does not come back with another render or another setting change.
    ctx.desk.renderRisk();
    expect(ctx.el('a-start').value).toBe('10000');
    ctx.change('a-comm', (e) => (e.value = '1'));
    expect(ctx.el('a-start').value).toBe('10000');

    ctx.click('a-reset');
    ctx.click('a-reset-yes');
    expect(ctx.reset).toHaveBeenCalledTimes(1);
    expect(ctx.reset).toHaveBeenCalledWith(10_000);
    expect(ctx.engine.state.settings.startBalance).toBe(10_000);
    expect(ctx.engine.state.balance).toBe(10_000);
  });

  it.each([
    ['25000', 25_000],
    ['12345.6', 12_346],
    ['12345.4', 12_345],
    ['50', 100],
    ['100', 100],
    ['100000000', 100_000_000],
    ['1e12', 100_000_000],
    ['abc', 10_000], // the existing clampNum fallback: the active starting balance
  ])('confirming %s resets once to %d', (input, want) => {
    const ctx = setup();
    ctx.change('a-start', (e) => (e.value = input));
    expect(ctx.engine.state.settings.startBalance).toBe(10_000);
    expect(ctx.app.saveAccount).not.toHaveBeenCalled();
    expect(ctx.reset).not.toHaveBeenCalled();

    ctx.click('a-reset');
    expect(ctx.el('a-reset-confirm').hidden).toBe(false);
    ctx.click('a-reset-yes');
    expect(ctx.el('a-reset-confirm').hidden).toBe(true);
    expect(ctx.reset).toHaveBeenCalledTimes(1);
    expect(ctx.reset).toHaveBeenCalledWith(want);
    expect(ctx.engine.state.settings.startBalance).toBe(want);
    expect(ctx.engine.state.balance).toBe(want);
    expect(ctx.engine.state.history).toEqual([]);

    // The proposal is gone once the reset happened: a render shows the new active balance.
    ctx.desk.renderRisk();
    expect(ctx.el('a-start').value).toBe(String(want));
  });

  it('commission, leverage and weekend practice changes keep the active start and the proposal', () => {
    const ctx = setup();
    const savedStarts: number[] = [];
    ctx.app.saveAccount.mockImplementation(() => savedStarts.push(ctx.engine.state.settings.startBalance));

    ctx.change('a-start', (e) => (e.value = '25000'));
    expect(ctx.app.saveAccount).not.toHaveBeenCalled();

    ctx.change('a-comm', (e) => (e.value = '2.5'));
    expect(ctx.engine.state.settings.commissionPerLot).toBe(2.5);
    expect(ctx.app.saveAccount).toHaveBeenCalledTimes(1);
    expect(ctx.el('a-start').value).toBe('25000');

    ctx.change('a-lev', (e) => (e.value = '50'));
    expect(ctx.engine.state.settings.leverage).toBe(50);
    expect(ctx.app.saveAccount).toHaveBeenCalledTimes(2);
    expect(ctx.el('a-start').value).toBe('25000');

    expect(ctx.app.prefs.weekendPractice).toBe(false);
    ctx.change('a-weekend', (e) => (e.checked = true));
    expect(ctx.app.prefs.weekendPractice).toBe(true);
    expect((ctx.market as unknown as { respectHours: boolean }).respectHours).toBe(false);
    expect(ctx.app.savePrefs).toHaveBeenCalledTimes(1);
    expect(ctx.app.saveAccount).toHaveBeenCalledTimes(3);
    expect(ctx.el('a-start').value).toBe('25000');

    ctx.change('a-weekend', (e) => (e.checked = false));
    expect(ctx.app.prefs.weekendPractice).toBe(false);
    expect((ctx.market as unknown as { respectHours: boolean }).respectHours).toBe(true);
    expect(ctx.app.savePrefs).toHaveBeenCalledTimes(2);
    expect(ctx.app.saveAccount).toHaveBeenCalledTimes(4);

    expect(savedStarts).toEqual([10_000, 10_000, 10_000, 10_000]);
    expect(ctx.engine.state.settings.startBalance).toBe(10_000);
    expect(ctx.reset).not.toHaveBeenCalled();
    expect(ctx.el('a-start').value).toBe('25000');

    ctx.click('a-reset');
    ctx.click('a-reset-yes');
    expect(ctx.reset).toHaveBeenCalledTimes(1);
    expect(ctx.reset).toHaveBeenCalledWith(25_000);
    expect(ctx.engine.state.settings.startBalance).toBe(25_000);
    expect(ctx.engine.state.settings.commissionPerLot).toBe(2.5);
    expect(ctx.engine.state.settings.leverage).toBe(50);
  });

  it('a replacement account does not inherit a stale proposal', () => {
    const ctx = setup();
    ctx.change('a-start', (e) => (e.value = '25000'));
    ctx.desk.renderRisk();
    expect(ctx.el('a-start').value).toBe('25000');

    // The account is replaced by another path (not this form): the proposal belonged to the old one.
    ctx.engine.reset(5_000);
    ctx.desk.renderRisk();
    expect(ctx.el('a-start').value).toBe('5000');
  });
});

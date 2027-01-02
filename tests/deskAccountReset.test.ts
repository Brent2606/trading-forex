import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, freshState, TradingEngine, type Position } from '../src/core/account';
import { initDesk, type Desk } from '../src/ui/desk';
import { DEFAULT_PREFS, type App } from '../src/ui/context';
import { FakeMarket } from './helpers';

// PAPER/DEMO only: the real paper TradingEngine on the hand-driven FakeMarket (synthetic quotes,
// fixed synthetic clock, one-pip spread), simulated orders, a fake DOM and the real initDesk
// account form listeners. No real prices, no external services, no host clock.

type Listener = (e: unknown) => void;

interface FakeEl {
  id: string;
  hidden: boolean;
  checked: boolean;
  value: string;
  validity: { badInput: boolean };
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
  getBoundingClientRect(): { width: number; height: number };
}

function fakeElement(id: string): FakeEl {
  const classes = new Set<string>();
  const el: FakeEl = {
    id,
    hidden: false,
    checked: false,
    value: '',
    validity: { badInput: false },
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
    // Zero-sized: drawCurve returns before it touches a canvas context.
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  };
  return el;
}

function setup(opts: { openBook?: boolean } = {}) {
  const market = new FakeMarket(); // EURUSD bid 1.1000 / ask 1.1001
  const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }), market);
  engine.onTick();

  // One closed simulated trade: buy 10000 EURUSD at the 1.1001 ask, close at the 1.0901 bid.
  const opened = engine.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'market', slPips: 150 });
  if (!opened.ok) throw new Error(opened.error);
  expect((opened.value as Position).entry).toBe(1.1001);
  market.set('EURUSD', 1.0901);
  engine.onTick();
  const closed = engine.close((opened.value as Position).id);
  if (!closed.ok) throw new Error(closed.error);
  expect(engine.state.history).toHaveLength(1);
  expect(engine.state.history[0].net).toBe(-100);
  expect(engine.state.balance).toBe(9900);
  expect(engine.state.settings.startBalance).toBe(10_000);

  if (opts.openBook) {
    const pos = engine.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'market', slPips: 150 });
    if (!pos.ok) throw new Error(pos.error);
    const ord = engine.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'limit', price: 1.08, slPips: 150 });
    if (!ord.ok) throw new Error(ord.error);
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
  el('a-reset-confirm').hidden = true;

  const saved: number[] = [];
  const app = {
    bot: false,
    engine,
    market: market as FakeMarket & { respectHours?: boolean },
    prefs: structuredClone(DEFAULT_PREFS),
    alerts: [],
    positionTag: () => null,
    log: vi.fn(),
    toast: vi.fn(),
    sound: vi.fn(),
    savePrefs: vi.fn(),
    saveAccount: vi.fn(() => {
      saved.push(engine.state.settings.startBalance);
    }),
    saveAlerts: vi.fn(),
    nextAlertId: vi.fn(() => 1),
  };
  const desk: Desk = initDesk(app as unknown as App);
  const reset = vi.spyOn(engine, 'reset');

  const aStart = el('a-start');
  const confirmBox = el('a-reset-confirm');
  const fireChange = (target: FakeEl) => {
    const ls = el('acct-form').listeners.change ?? [];
    expect(ls).toHaveLength(1);
    ls[0]({ target });
  };
  const click = (id: string) => {
    const ls = el(id).listeners.click ?? [];
    expect(ls).toHaveLength(1);
    ls[0]({ target: el(id) });
  };
  const typeStart = (value: string, badInput = false) => {
    aStart.value = value;
    aStart.validity.badInput = badInput;
    fireChange(aStart);
    aStart.validity.badInput = false;
  };
  const clear = () => {
    for (const f of [app.log, app.toast, app.sound, app.savePrefs, app.saveAccount, app.saveAlerts, app.nextAlertId, reset]) f.mockClear();
    saved.length = 0;
  };
  const perf = () => {
    desk.renderPerformance();
    const html = el('perf-tiles').innerHTML;
    const net = /<span class="k">Net P\/L<\/span>.*?<span class="s">([^<]*) of start<\/span>/.exec(html);
    const dd = /<span class="k">Max drawdown<\/span><span class="v[^"]*">([^<]*)<\/span>/.exec(html);
    expect(net).not.toBeNull();
    expect(dd).not.toBeNull();
    return { net: net![1], dd: dd![1] };
  };
  const expectNoChange = () => {
    expect(app.saveAccount).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  };
  return { market, engine, app, desk, el, aStart, confirmBox, fireChange, click, typeStart, clear, perf, reset, saved, expectNoChange };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('desk account reset: the starting balance changes only on a confirmed reset', () => {
  it('a proposal and an open confirmation leave the whole paper account untouched', () => {
    const c = setup({ openBook: true });
    const ref = c.engine.state;
    const snap = structuredClone(c.engine.state);
    const expectSame = () => {
      expect(c.engine.state).toBe(ref);
      expect(c.engine.state).toStrictEqual(snap);
      expect(c.engine.state.settings).toStrictEqual(snap.settings);
      expect(c.engine.state.balance).toBe(snap.balance);
      expect(c.engine.state.positions).toStrictEqual(snap.positions);
      expect(c.engine.state.orders).toStrictEqual(snap.orders);
      expect(c.engine.state.history).toStrictEqual(snap.history);
      c.expectNoChange();
    };
    expect(c.aStart.value).toBe('10000');
    c.typeStart('25000');
    expectSame();
    expect(c.aStart.value).toBe('25000');
    expect(c.confirmBox.hidden).toBe(true);
    c.click('a-reset');
    expectSame();
    expect(c.aStart.value).toBe('25000');
    expect(c.confirmBox.hidden).toBe(false);
  });

  it('performance keeps the active start through a proposal and its cancellation', () => {
    const c = setup();
    expect(c.perf()).toEqual({ net: '-1.00%', dd: '1.00%' });
    c.typeStart('25000');
    c.click('a-reset');
    expect(c.perf()).toEqual({ net: '-1.00%', dd: '1.00%' });
    c.click('a-reset-no');
    expect(c.confirmBox.hidden).toBe(true);
    expect(c.aStart.value).toBe('10000');
    c.expectNoChange();
    expect(c.perf()).toEqual({ net: '-1.00%', dd: '1.00%' });

    c.desk.renderRisk();
    expect(c.aStart.value).toBe('10000');
    const comm = c.el('a-comm');
    comm.value = '2.5';
    c.fireChange(comm);
    expect(c.aStart.value).toBe('10000');
    expect(c.saved).toEqual([10_000]);
    expect(c.reset).not.toHaveBeenCalled();

    c.click('a-reset');
    c.click('a-reset-yes');
    expect(c.reset).toHaveBeenCalledTimes(1);
    expect(c.reset).toHaveBeenCalledWith(10_000);
    expect(c.engine.state.settings.startBalance).toBe(10_000);
    expect(c.engine.state.balance).toBe(10_000);
  });

  it.each([
    ['25000', 25_000],
    ['12345.6', 12_346],
    ['12345.4', 12_345],
    ['100.50', 101],
    ['99999999.50', 100_000_000],
    ['50', 100],
    ['100', 100],
    ['100000000', 100_000_000],
    ['1e12', 100_000_000],
    ['-20', 100],
    ['', 100],
  ])('the form shows exactly the amount that the confirmed reset uses: %j → %d', (input, amount) => {
    const c = setup();
    c.typeStart(input);
    expect(c.aStart.value).toBe(String(amount));
    expect(c.engine.state.settings.startBalance).toBe(10_000);
    c.expectNoChange();

    c.click('a-reset');
    c.desk.renderRisk();
    expect(c.confirmBox.hidden).toBe(false);
    expect(c.aStart.value).toBe(String(amount));
    c.expectNoChange();

    c.click('a-reset-yes');
    expect(c.reset).toHaveBeenCalledTimes(1);
    expect(c.reset).toHaveBeenCalledWith(amount);
    expect(c.confirmBox.hidden).toBe(true);
    expect(c.engine.state.settings.startBalance).toBe(amount);
    expect(c.engine.state.balance).toBe(amount);
    expect(c.engine.state.history).toEqual([]);
    c.desk.renderRisk();
    expect(c.aStart.value).toBe(String(amount));
  });

  const scenarios: [string, (c: ReturnType<typeof setup>) => void][] = [
    ['no edit', () => {}],
    ['a value that is not finite', (c) => c.typeStart('1e309')],
    ['an empty field with validity.badInput', (c) => c.typeStart('', true)],
    ['a valid draft followed by a value that is not finite', (c) => {
      c.typeStart('500');
      expect(c.aStart.value).toBe('500');
      c.typeStart('1e309');
    }],
    ['a valid draft followed by validity.badInput', (c) => {
      c.typeStart('500');
      expect(c.aStart.value).toBe('500');
      c.typeStart('', true);
    }],
    ['a cancelled draft', (c) => {
      c.typeStart('500');
      c.click('a-reset');
      c.click('a-reset-no');
      expect(c.confirmBox.hidden).toBe(true);
    }],
  ];
  for (const active of [25_000, 12_345.6, 25_000.49, 100.49]) {
    for (const [name, act] of scenarios) {
      it(`without a draft the exact active balance ${active} is shown and used after ${name}`, () => {
        const c = setup();
        c.engine.reset(active);
        c.desk.renderRisk();
        c.clear();

        act(c);
        expect(c.aStart.value).toBe(String(active));
        c.expectNoChange();

        c.click('a-reset');
        expect(c.aStart.value).toBe(String(active));
        c.click('a-reset-yes');
        expect(c.reset).toHaveBeenCalledTimes(1);
        expect(c.reset).toHaveBeenCalledWith(active);
        expect(c.confirmBox.hidden).toBe(true);
        expect(c.engine.state.settings.startBalance).toBe(active);
        expect(c.engine.state.balance).toBe(active);
      });
    }
  }

  it('other account settings save the active start and keep the proposal for the confirmed reset', () => {
    const c = setup();
    c.typeStart('25000');
    const comm = c.el('a-comm');
    comm.value = '2.5';
    c.fireChange(comm);
    expect(c.aStart.value).toBe('25000');
    const lev = c.el('a-lev');
    lev.value = '50';
    c.fireChange(lev);
    expect(c.aStart.value).toBe('25000');
    const weekend = c.el('a-weekend');
    weekend.checked = true;
    c.fireChange(weekend);
    expect(c.app.prefs.weekendPractice).toBe(true);
    expect(c.app.market.respectHours).toBe(false);
    expect(c.app.savePrefs).toHaveBeenCalledTimes(1);
    expect(c.aStart.value).toBe('25000');
    weekend.checked = false;
    c.fireChange(weekend);
    expect(c.app.prefs.weekendPractice).toBe(false);
    expect(c.app.market.respectHours).toBe(true);
    expect(c.app.savePrefs).toHaveBeenCalledTimes(2);
    expect(c.aStart.value).toBe('25000');

    expect(c.app.saveAccount).toHaveBeenCalledTimes(4);
    expect(c.saved).toEqual([10_000, 10_000, 10_000, 10_000]);
    expect(c.engine.state.settings.commissionPerLot).toBe(2.5);
    expect(c.engine.state.settings.leverage).toBe(50);
    expect(c.reset).not.toHaveBeenCalled();

    c.click('a-reset');
    c.click('a-reset-yes');
    expect(c.reset).toHaveBeenCalledTimes(1);
    expect(c.reset).toHaveBeenCalledWith(25_000);
    expect(c.engine.state.settings).toMatchObject({ startBalance: 25_000, commissionPerLot: 2.5, leverage: 50 });
    expect(c.engine.state.balance).toBe(25_000);
  });

  it('a replaced account drops the draft and the open confirmation, by object identity', () => {
    const c = setup();
    c.typeStart('25000');
    c.click('a-reset');
    c.desk.renderRisk();
    expect(c.aStart.value).toBe('25000');
    expect(c.confirmBox.hidden).toBe(false);

    c.engine.reset(5000); // another path, e.g. the terminal command
    c.desk.renderRisk();
    expect(c.aStart.value).toBe('5000');
    expect(c.confirmBox.hidden).toBe(true);

    // Same starting amount, with a draft.
    c.typeStart('25000');
    c.click('a-reset');
    c.engine.reset(5000);
    c.desk.renderRisk();
    expect(c.aStart.value).toBe('5000');
    expect(c.confirmBox.hidden).toBe(true);

    // Same starting amount, without a draft.
    c.click('a-reset');
    expect(c.confirmBox.hidden).toBe(false);
    c.engine.reset(5000);
    c.desk.renderRisk();
    expect(c.aStart.value).toBe('5000');
    expect(c.confirmBox.hidden).toBe(true);

    c.reset.mockClear();
    c.click('a-reset');
    c.click('a-reset-yes');
    expect(c.reset).toHaveBeenCalledTimes(1);
    expect(c.reset).toHaveBeenCalledWith(5000);
    expect(c.app.saveAccount).not.toHaveBeenCalled();
  });
});

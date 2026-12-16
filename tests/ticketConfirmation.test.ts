import { afterEach, describe, expect, it, vi } from 'vitest';
import { initTicket, type Ticket } from '../src/ui/ticket';
import { DEFAULT_PREFS, type App, type OrderIntent, type UiPrefs } from '../src/ui/context';
import { sizeOrder } from '../src/ui/orders';
import type { Candle } from '../src/core/candles';
import type { Quote } from '../src/core/rates';

// PAPER/DEMO only: synthetic quotes and candles, a fake DOM and a placeOrder spy. No real prices,
// no external services, no host clock.

type Listener = (e: unknown) => void;

interface FakeEl {
  id: string;
  tag: string;
  hidden: boolean;
  checked: boolean;
  disabled: boolean;
  value: string;
  step: string;
  title: string;
  className: string;
  innerHTML: string;
  textContent: string;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  children: FakeEl[];
  listeners: Record<string, Listener[]>;
  focus: ReturnType<typeof vi.fn>;
  setAttribute(name: string, value: string): void;
  classList: { toggle(name: string, on?: boolean): boolean };
  addEventListener(type: string, fn: Listener): void;
  querySelectorAll(sel: string): FakeEl[];
  closest(sel: string): FakeEl | null;
}

function fakeElement(id: string, tag = 'div'): FakeEl {
  const classes = new Set<string>();
  const el: FakeEl = {
    id,
    tag,
    hidden: false,
    checked: false,
    disabled: false,
    value: '',
    step: '',
    title: '',
    className: '',
    innerHTML: '',
    textContent: '',
    dataset: {},
    attrs: {},
    children: [],
    listeners: {},
    focus: vi.fn(),
    setAttribute(name, value) {
      el.attrs[name] = value;
    },
    classList: {
      toggle(name, on) {
        const want = on ?? !classes.has(name);
        if (want) classes.add(name);
        else classes.delete(name);
        return want;
      },
    },
    addEventListener(type, fn) {
      (el.listeners[type] ??= []).push(fn);
    },
    querySelectorAll(sel) {
      return sel === 'button[data-v]' ? el.children.filter((c) => c.tag === 'button' && 'v' in c.dataset) : [];
    },
    closest(sel) {
      return sel === 'button' && el.tag === 'button' ? el : null;
    },
  };
  return el;
}

function segment(id: string, values: string[]): FakeEl {
  const seg = fakeElement(id);
  for (const v of values) {
    const b = fakeElement(`${id}-${v}`, 'button');
    b.dataset.v = v;
    seg.children.push(b);
  }
  return seg;
}

const PV = ['size', 'units', 'pip', 'margin', 'risk', 'reward', 'rr', 'comm', 'buy', 'sell'].map((k) => `pv-${k}`);
const PLAIN = [
  'tk-price-row',
  'tk-price',
  'tk-size',
  'tk-sl',
  'tk-tp',
  'tk-trail-on',
  'tk-trail',
  'tk-confirm-on',
  'tk-bid',
  'tk-ask',
  'tk-spread',
  'tk-warn',
  'tk-confirm',
  'tk-confirm-text',
  'tk-preview',
  'tk-pair',
  'tk-buy-label',
  'tk-sell-label',
  'tk-price-fill',
  'tk-atr',
  ...PV,
];
const BUTTONS = ['tk-buy', 'tk-sell', 'tk-confirm-yes', 'tk-confirm-no'];

// Synthetic EURUSD quote (not a real market price) with a fixed quote time.
const BASE_QUOTE: Quote = { symbol: 'EURUSD', bid: 1.1, ask: 1.1001, mid: 1.10005, spread: 1, t: 1_000_000 };
const MIDS: Record<string, number> = { EURUSD: 1.10005 };

/** 20 flat synthetic bars with a 10-pip range: ATR(14) = 10 pips, so 1.5 × ATR = 15 pips. */
function syntheticCandles(n = 20): Candle[] {
  return Array.from({ length: n }, (_, i) => ({ t: i * 60_000, o: 1.1, h: 1.1005, l: 1.0995, c: 1.1, v: 100 }));
}

function freshPrefs(ticket: Partial<UiPrefs['ticket']> = {}): UiPrefs {
  const p = structuredClone(DEFAULT_PREFS);
  p.symbol = 'EURUSD';
  p.ticket = { ...p.ticket, type: 'market', mode: 'lots', lots: 0.1, risk: 1, sl: 20, tp: 40, trailOn: false, trail: 15, confirm: true, ...ticket };
  return p;
}

function setup(ticket: Partial<UiPrefs['ticket']> = {}, candles: Candle[] = syntheticCandles()) {
  const els = new Map<string, FakeEl>();
  for (const id of PLAIN) els.set(id, fakeElement(id));
  for (const id of BUTTONS) els.set(id, fakeElement(id, 'button'));
  els.set('tk-type', segment('tk-type', ['market', 'limit', 'stop']));
  els.set('tk-mode', segment('tk-mode', ['risk', 'lots']));
  els.set('tk-rr', segment('tk-rr', ['1', '2', '3']));
  els.get('tk-confirm')!.hidden = true;

  vi.stubGlobal('document', { getElementById: (id: string) => els.get(id) ?? null });

  let quote: Quote = { ...BASE_QUOTE };
  const market = {
    quote: (s: string) => (s === 'EURUSD' ? quote : undefined),
    mid: (s: string) => MIDS[s],
    series: () => candles,
    isOpen: () => true,
  };
  const engine = {
    metrics: () => ({ equity: 10_000, freeMargin: 10_000 }),
    state: {
      guard: { enabled: true, maxRiskPct: 2, requireStopLoss: true },
      day: { locked: false, lockReason: '' },
      settings: { leverage: 30, commissionPerLot: 3.5 },
    },
  };
  const placeOrder = vi.fn((_o: OrderIntent) => true);
  const app = {
    prefs: freshPrefs(ticket),
    market,
    engine,
    ghost: null,
    savePrefs: vi.fn(),
    log: vi.fn(),
    placeOrder,
  };
  const tk: Ticket = initTicket(app as unknown as App);

  const el = (id: string) => els.get(id)!;
  const fire = (id: string, type: string, target: FakeEl = el(id)) => {
    const ls = el(id).listeners[type] ?? [];
    expect(ls.length).toBeGreaterThan(0);
    for (const fn of ls) fn({ target });
  };
  const input = (id: string, value: string) => {
    el(id).value = value;
    fire(id, 'input');
  };
  const toggle = (id: string, checked: boolean) => {
    el(id).checked = checked;
    fire(id, 'change');
  };
  const segClick = (id: string, v: string) => fire(id, 'click', el(id).children.find((c) => c.dataset.v === v)!);
  const click = (id: string) => fire(id, 'click');
  const confirmVisible = () => !el('tk-confirm').hidden;
  const confirmText = () => el('tk-confirm-text').textContent;
  const setQuote = (q: Partial<Quote>) => {
    quote = { ...quote, ...q };
  };

  return { app, tk, el, fire, input, toggle, segClick, click, confirmVisible, confirmText, placeOrder, setQuote };
}

type Ctx = ReturnType<typeof setup>;

function intentOf(partial: Partial<OrderIntent> & Pick<OrderIntent, 'side'>): OrderIntent {
  return {
    type: 'market',
    symbol: 'EURUSD',
    lots: 0.1,
    riskPct: undefined,
    price: undefined,
    slPips: 20,
    tpPips: 40,
    trailPips: null,
    ...partial,
  };
}

/** Opens a BUY confirmation and checks it is shown with the current 0.10 lot size. */
function openBuy(ctx: Ctx, expectedText = 'BUY 0.10 lots EUR/USD at market · SL 20p · TP 40p?') {
  ctx.click('tk-buy');
  expect(ctx.confirmVisible()).toBe(true);
  expect(ctx.confirmText()).toBe(expectedText);
  expect(ctx.el('tk-confirm-yes').focus).toHaveBeenCalled();
  expect(ctx.placeOrder).not.toHaveBeenCalled();
}

/** The confirmation is gone and neither a stale Confirm click nor confirmPending() can submit. */
function expectStaleBlocked(ctx: Ctx) {
  expect(ctx.confirmVisible()).toBe(false);
  ctx.click('tk-confirm-yes');
  expect(ctx.placeOrder).not.toHaveBeenCalled();
  expect(ctx.tk.confirmPending()).toBe(false);
  expect(ctx.placeOrder).not.toHaveBeenCalled();
}

function expectedText(ctx: Ctx, o: OrderIntent): string {
  const s = sizeOrder(ctx.app.engine as unknown as App['engine'], ctx.app.market as unknown as App['market'], o);
  expect(s.ok).toBe(true);
  const size = s.ok ? `${s.lots.toFixed(2)} lots` : '?';
  const where = o.type === 'market' ? 'at market' : `${o.type} @ ${o.price}`;
  const parts = [`${o.side.toUpperCase()} ${size} EUR/USD ${where}`];
  if (o.slPips) parts.push(`SL ${o.slPips}p`);
  if (o.tpPips) parts.push(`TP ${o.tpPips}p`);
  if (o.trailPips) parts.push(`trail ${o.trailPips}p`);
  return parts.join(' · ') + '?';
}

/** A fresh order after an edit: shows updated details, submits once, and repeated confirms do nothing. */
function expectFreshSubmit(ctx: Ctx, o: OrderIntent, confirm = true) {
  ctx.click(o.side === 'buy' ? 'tk-buy' : 'tk-sell');
  if (confirm) {
    expect(ctx.confirmVisible()).toBe(true);
    expect(ctx.confirmText()).toBe(expectedText(ctx, o));
    expect(ctx.placeOrder).not.toHaveBeenCalled();
    ctx.click('tk-confirm-yes');
    expect(ctx.confirmVisible()).toBe(false);
  }
  expect(ctx.placeOrder).toHaveBeenCalledTimes(1);
  expect(ctx.placeOrder.mock.calls[0][0]).toStrictEqual(o);
  ctx.click('tk-confirm-yes');
  expect(ctx.tk.confirmPending()).toBe(false);
  expect(ctx.placeOrder).toHaveBeenCalledTimes(1);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ticket confirmation is invalidated by ticket edits', () => {
  it('regression: changing the size from 0.10 to 0.20 lots hides the BUY confirmation and blocks a stale submit', () => {
    const ctx = setup();
    openBuy(ctx);
    ctx.input('tk-size', '0.20');
    expect(ctx.app.prefs.ticket.lots).toBe(0.2);
    expect(ctx.app.savePrefs).toHaveBeenCalled();
    expect(ctx.el('pv-size').textContent).toBe('0.20 lots');
    expectStaleBlocked(ctx);
    expectFreshSubmit(ctx, intentOf({ side: 'buy', lots: 0.2 }));
  });

  interface EditCase {
    name: string;
    prefs?: Partial<UiPrefs['ticket']>;
    candles?: Candle[];
    /** Runs before the confirmation is opened. */
    arrange?: (ctx: Ctx) => void;
    openText?: string;
    edit: (ctx: Ctx) => void;
    /** Verifies the edit changed its intended value. */
    changed: (ctx: Ctx) => void;
    fresh: OrderIntent;
    freshConfirm?: boolean;
  }

  const limitAt1095 = (ctx: Ctx) => ctx.input('tk-price', '1.09500');

  const cases: EditCase[] = [
    {
      name: 'order type segment (market → limit)',
      edit: (c) => c.segClick('tk-type', 'limit'),
      changed: (c) => {
        expect(c.app.prefs.ticket.type).toBe('limit');
        expect(c.el('tk-price').value).toBe('1.10005');
        expect(c.el('tk-price-row').hidden).toBe(false);
      },
      fresh: intentOf({ side: 'sell', type: 'limit', price: 1.10005 }),
    },
    {
      name: 'sizing mode segment (lots → risk)',
      edit: (c) => c.segClick('tk-mode', 'risk'),
      changed: (c) => {
        expect(c.app.prefs.ticket.mode).toBe('risk');
        expect(c.el('tk-size').value).toBe('1');
      },
      fresh: intentOf({ side: 'buy', lots: undefined, riskPct: 1 }),
    },
    {
      name: 'size input',
      edit: (c) => c.input('tk-size', '0.30'),
      changed: (c) => expect(c.app.prefs.ticket.lots).toBe(0.3),
      fresh: intentOf({ side: 'sell', lots: 0.3 }),
    },
    {
      name: 'entry price input (limit order)',
      prefs: { type: 'limit' },
      arrange: limitAt1095,
      openText: 'BUY 0.10 lots EUR/USD limit @ 1.095 · SL 20p · TP 40p?',
      edit: (c) => c.input('tk-price', '1.09000'),
      changed: (c) => expect(c.el('tk-price').value).toBe('1.09000'),
      fresh: intentOf({ side: 'buy', type: 'limit', price: 1.09 }),
    },
    {
      name: 'stop loss input',
      edit: (c) => c.input('tk-sl', '25'),
      changed: (c) => expect(c.app.prefs.ticket.sl).toBe(25),
      fresh: intentOf({ side: 'buy', slPips: 25 }),
    },
    {
      name: 'take profit input',
      edit: (c) => c.input('tk-tp', '55'),
      changed: (c) => expect(c.app.prefs.ticket.tp).toBe(55),
      fresh: intentOf({ side: 'sell', tpPips: 55 }),
    },
    {
      name: 'trailing enable checkbox',
      edit: (c) => c.toggle('tk-trail-on', true),
      changed: (c) => {
        expect(c.app.prefs.ticket.trailOn).toBe(true);
        expect(c.el('tk-trail').disabled).toBe(false);
      },
      fresh: intentOf({ side: 'buy', trailPips: 15 }),
    },
    {
      name: 'trailing distance input',
      prefs: { trailOn: true },
      openText: 'BUY 0.10 lots EUR/USD at market · SL 20p · TP 40p · trail 15p?',
      edit: (c) => c.input('tk-trail', '12'),
      changed: (c) => expect(c.app.prefs.ticket.trail).toBe(12),
      fresh: intentOf({ side: 'sell', trailPips: 12 }),
    },
    {
      name: 'confirmation checkbox (disable while pending, then direct submit)',
      edit: (c) => c.toggle('tk-confirm-on', false),
      changed: (c) => expect(c.app.prefs.ticket.confirm).toBe(false),
      fresh: intentOf({ side: 'sell' }),
      freshConfirm: false,
    },
    {
      name: 'MKT shortcut fills the entry with the synthetic mid',
      prefs: { type: 'limit' },
      arrange: limitAt1095,
      openText: 'BUY 0.10 lots EUR/USD limit @ 1.095 · SL 20p · TP 40p?',
      edit: (c) => c.click('tk-price-fill'),
      changed: (c) => expect(c.el('tk-price').value).toBe('1.10005'),
      fresh: intentOf({ side: 'buy', type: 'limit', price: 1.10005 }),
    },
    {
      name: 'ATR shortcut sets the stop to 1.5 × ATR(14)',
      edit: (c) => c.click('tk-atr'),
      changed: (c) => {
        expect(c.app.prefs.ticket.sl).toBe(15);
        expect(c.el('tk-sl').value).toBe('15');
        expect(c.app.log).toHaveBeenCalledTimes(1);
      },
      fresh: intentOf({ side: 'buy', slPips: 15 }),
    },
    {
      name: 'reward-multiple shortcut (3R)',
      edit: (c) => c.segClick('tk-rr', '3'),
      changed: (c) => {
        expect(c.app.prefs.ticket.tp).toBe(60);
        expect(c.el('tk-tp').value).toBe('60');
      },
      fresh: intentOf({ side: 'sell', tpPips: 60 }),
    },
  ];

  it.each(cases)('$name hides the open confirmation and a stale confirm cannot submit', (tc) => {
    const ctx = setup(tc.prefs, tc.candles);
    tc.arrange?.(ctx);
    openBuy(ctx, tc.openText);
    ctx.app.savePrefs.mockClear();
    tc.edit(ctx);
    tc.changed(ctx);
    expectStaleBlocked(ctx);
    expectFreshSubmit(ctx, tc.fresh, tc.freshConfirm ?? true);
  });

  it('a type click outside any button keeps the confirmation (early return preserved)', () => {
    const ctx = setup();
    openBuy(ctx);
    ctx.fire('tk-type', 'click', ctx.el('tk-type'));
    ctx.fire('tk-rr', 'click', ctx.el('tk-rr'));
    expect(ctx.app.prefs.ticket.type).toBe('market');
    expect(ctx.confirmVisible()).toBe(true);
    ctx.click('tk-confirm-yes');
    expect(ctx.placeOrder).toHaveBeenCalledTimes(1);
    expect(ctx.placeOrder.mock.calls[0][0]).toStrictEqual(intentOf({ side: 'buy' }));
  });

  it('ATR shortcut without enough candles changes nothing and keeps the confirmation', () => {
    const ctx = setup({}, syntheticCandles(5));
    openBuy(ctx);
    ctx.click('tk-atr');
    expect(ctx.app.prefs.ticket.sl).toBe(20);
    expect(ctx.confirmVisible()).toBe(true);
    expect(ctx.tk.confirmPending()).toBe(true);
    expect(ctx.placeOrder).toHaveBeenCalledTimes(1);
    expect(ctx.placeOrder.mock.calls[0][0]).toStrictEqual(intentOf({ side: 'buy' }));
  });
});

describe('ticket confirmation outside edits', () => {
  it('a quote-only tick() keeps the confirmation, which confirms exactly once', () => {
    const ctx = setup();
    openBuy(ctx);
    ctx.setQuote({ bid: 1.1002, ask: 1.1003, mid: 1.10025, t: 1_000_500 });
    ctx.tk.tick();
    expect(ctx.el('tk-bid').innerHTML).toContain('1.10');
    expect(ctx.confirmVisible()).toBe(true);
    expect(ctx.confirmText()).toBe('BUY 0.10 lots EUR/USD at market · SL 20p · TP 40p?');
    ctx.click('tk-confirm-yes');
    expect(ctx.confirmVisible()).toBe(false);
    expect(ctx.placeOrder).toHaveBeenCalledTimes(1);
    expect(ctx.placeOrder.mock.calls[0][0]).toStrictEqual(intentOf({ side: 'buy' }));
    ctx.click('tk-confirm-yes');
    expect(ctx.tk.confirmPending()).toBe(false);
    expect(ctx.placeOrder).toHaveBeenCalledTimes(1);
  });

  it('Cancel clears the confirmation without submitting', () => {
    const ctx = setup();
    openBuy(ctx);
    ctx.click('tk-confirm-no');
    expectStaleBlocked(ctx);
  });

  it('refresh() clears the confirmation without submitting', () => {
    const ctx = setup();
    openBuy(ctx);
    ctx.tk.refresh();
    expectStaleBlocked(ctx);
  });

  it('disabling confirmation while pending clears it; a fresh BUY then submits directly once', () => {
    const ctx = setup();
    openBuy(ctx);
    ctx.toggle('tk-confirm-on', false);
    expect(ctx.app.prefs.ticket.confirm).toBe(false);
    expect(ctx.app.savePrefs).toHaveBeenCalled();
    expectStaleBlocked(ctx);
    expectFreshSubmit(ctx, intentOf({ side: 'buy' }), false);
    expect(ctx.confirmVisible()).toBe(false);
  });
});

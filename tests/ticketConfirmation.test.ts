import { afterEach, describe, expect, it, vi } from 'vitest';
import { initTicket, type Ticket } from '../src/ui/ticket';
import { DEFAULT_PREFS, type App, type OrderIntent, type UiPrefs } from '../src/ui/context';
import { sizeOrder } from '../src/ui/orders';
import type { Candle } from '../src/core/candles';
import type { Quote } from '../src/core/rates';
import { displaySymbol } from '../src/core/instruments';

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
  // Per-test synthetic quotes and mids for other symbols; EURUSD keeps its defaults and setQuote().
  const quotes: Record<string, Quote> = {};
  const mids: Record<string, number> = { ...MIDS };
  const market = {
    quote: (s: string) => (s === 'EURUSD' ? quote : quotes[s]),
    mid: (s: string) => mids[s],
    series: () => candles,
    isOpen: () => true,
  };
  // Per-test synthetic paper account metrics; both default to 10_000.
  let metrics = { equity: 10_000, freeMargin: 10_000 };
  const engine = {
    metrics: () => ({ ...metrics }),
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
  /** Adds a synthetic quote (and its mid lookup) for a non-EURUSD symbol, fixed quote time. */
  const setSymbolQuote = (symbol: string, bid: number, ask: number, mid: number, spread: number) => {
    expect(symbol).not.toBe('EURUSD');
    quotes[symbol] = { symbol, bid, ask, mid, spread, t: 1_000_000 };
    mids[symbol] = mid;
  };
  /** Selects a symbol and/or timeframe the way app.ts select() does: prefs first, then refresh(). */
  const select = (symbol: string, tf: UiPrefs['tf'] = app.prefs.tf) => {
    app.prefs.symbol = symbol;
    app.prefs.tf = tf;
    tk.refresh();
  };

  /** Sets the synthetic paper equity and free margin returned by engine.metrics(). */
  const setMetrics = (equity: number, freeMargin = equity) => {
    metrics = { equity, freeMargin };
  };

  return { app, tk, el, fire, input, toggle, segClick, click, confirmVisible, confirmText, placeOrder, setQuote, setSymbolQuote, select, setMetrics };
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
  const parts = [`${o.side.toUpperCase()} ${size} ${displaySymbol(o.symbol)} ${where}`];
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

describe('fixed-lot risk preview regressions at zero or negative paper equity', () => {
  // Synthetic PAPER/DEMO account: 0.10 lots EURUSD, 20-pip stop, $3.50 per lot per side →
  // 0.1 × 20 × $10 + 2 × 3.5 × 0.1 = $20.70 risk. No real accounts or prices.
  const MARGIN_WARN = 'exceeds free margin';
  const GUARD_WARN = 'is above the guard limit of 2%';
  const STOP_WARN = 'Risk guard requires a stop loss or trailing stop';

  const risk = (ctx: Ctx) => ctx.el('pv-risk');
  const warn = (ctx: Ctx) => ctx.el('tk-warn').innerHTML;
  const expectNoBadNumbers = (ctx: Ctx) => {
    for (const s of [risk(ctx).textContent, warn(ctx)]) {
      expect(s).not.toContain('NaN');
      expect(s).not.toContain('Infinity');
    }
  };

  const stops = [
    { name: '20-pip stop loss', prefs: {} },
    { name: 'trailing-only 20-pip stop', prefs: { sl: 0, trailOn: true, trail: 20 } },
  ];
  const equities = [0, -100];
  const stopCases = stops.flatMap((s) => equities.map((equity) => ({ ...s, equity })));

  it.each(stopCases)('$name at equity $equity: tick() and refresh() render "$20.70 · —" without throwing', (tc) => {
    const ctx = setup(tc.prefs);
    ctx.setMetrics(tc.equity);
    expect(() => ctx.tk.tick()).not.toThrow();
    expect(risk(ctx).textContent).toBe('$20.70 · —');
    expect(risk(ctx).className).toBe('');
    expect(warn(ctx)).toContain(MARGIN_WARN);
    expect(warn(ctx)).not.toContain(GUARD_WARN);
    expect(warn(ctx)).not.toContain(STOP_WARN);
    expectNoBadNumbers(ctx);

    expect(() => ctx.tk.refresh()).not.toThrow();
    expect(risk(ctx).textContent).toBe('$20.70 · —');
    expect(risk(ctx).className).toBe('');
    expect(warn(ctx)).toContain(MARGIN_WARN);
    expect(warn(ctx)).not.toContain(GUARD_WARN);
    expectNoBadNumbers(ctx);
    expect(ctx.placeOrder).not.toHaveBeenCalled();
  });

  it.each(equities)('no stop at equity %d keeps "no stop" and the required-stop guard warning', (equity) => {
    const ctx = setup({ sl: 0, trailOn: false });
    ctx.setMetrics(equity);
    expect(() => ctx.tk.tick()).not.toThrow();
    expect(risk(ctx).textContent).toBe('no stop');
    expect(risk(ctx).className).toBe('');
    expect(warn(ctx)).toContain(STOP_WARN);
    expect(warn(ctx)).toContain(MARGIN_WARN);
    expect(() => ctx.tk.refresh()).not.toThrow();
    expect(risk(ctx).textContent).toBe('no stop');
    expect(warn(ctx)).toContain(STOP_WARN);
    expectNoBadNumbers(ctx);
    expect(ctx.placeOrder).not.toHaveBeenCalled();
  });

  it('consecutive ticks at equity 10_000 → 0 → -100 → 1_000 update the risk row without stale percentages', () => {
    const ctx = setup();
    const steps = [
      { equity: 10_000, text: '$20.70 · 0.21%', neg: false, guard: false, margin: false },
      { equity: 0, text: '$20.70 · —', neg: false, guard: false, margin: true },
      { equity: -100, text: '$20.70 · —', neg: false, guard: false, margin: true },
      { equity: 1_000, text: '$20.70 · 2.07%', neg: true, guard: true, margin: false },
    ];
    for (const s of steps) {
      ctx.setMetrics(s.equity);
      expect(() => ctx.tk.tick()).not.toThrow();
      expect(risk(ctx).textContent).toBe(s.text);
      expect(risk(ctx).className).toBe(s.neg ? 'neg' : '');
      if (s.guard) expect(warn(ctx)).toContain(`Risk 2.07% ${GUARD_WARN}`);
      else expect(warn(ctx)).not.toContain(GUARD_WARN);
      if (s.margin) expect(warn(ctx)).toContain(MARGIN_WARN);
      else expect(warn(ctx)).not.toContain(MARGIN_WARN);
      expectNoBadNumbers(ctx);
    }
    expect(ctx.placeOrder).not.toHaveBeenCalled();
  });
});

describe('pending entry price stays tied to the selected pair', () => {
  // Synthetic PAPER/DEMO quotes (not real market prices) with a fixed quote time.
  const GBP = { bid: 1.25, ask: 1.2501, mid: 1.25005, spread: 1 };
  const JPY = { bid: 150.2, ask: 150.21, mid: 150.205, spread: 1 };
  const addGbp = (ctx: Ctx) => ctx.setSymbolQuote('GBPUSD', GBP.bid, GBP.ask, GBP.mid, GBP.spread);
  const addJpy = (ctx: Ctx) => ctx.setSymbolQuote('USDJPY', JPY.bid, JPY.ask, JPY.mid, JPY.spread);

  it('regression: EURUSD limit 1.09500 → market → GBPUSD refresh → limit uses the GBPUSD mid, not the hidden EURUSD price', () => {
    const ctx = setup({ type: 'limit' });
    addGbp(ctx);
    ctx.input('tk-price', '1.09500');
    ctx.segClick('tk-type', 'market');
    expect(ctx.el('tk-price-row').hidden).toBe(true);
    expect(ctx.el('tk-price').value).toBe('1.09500');

    ctx.select('GBPUSD');
    expect(ctx.el('tk-pair').textContent).toBe('GBP/USD');
    expect(ctx.el('tk-price').value).toBe('');

    ctx.segClick('tk-type', 'limit');
    expect(ctx.app.prefs.ticket.type).toBe('limit');
    expect(ctx.el('tk-price-row').hidden).toBe(false);
    expect(ctx.el('tk-price').value).toBe('1.25005');
    expect(ctx.el('tk-buy').disabled).toBe(false);
    expect(ctx.placeOrder).not.toHaveBeenCalled();
    expectFreshSubmit(ctx, intentOf({ side: 'buy', type: 'limit', symbol: 'GBPUSD', price: 1.25005 }));
  });

  interface SwitchCase {
    type: 'limit' | 'stop';
    symbol: 'GBPUSD' | 'USDJPY';
    add: (ctx: Ctx) => void;
    /** EURUSD entry visible before the switch. */
    before: string;
    /** The new symbol's mid at its instrument precision. */
    filled: string;
    /** A valid new-symbol entry for `side` (a stop cannot sit at the mid). */
    side: 'buy' | 'sell';
    entry: string;
  }
  const switches: SwitchCase[] = [
    { type: 'limit', symbol: 'USDJPY', add: addJpy, before: '1.09500', filled: '150.205', side: 'sell', entry: '150.300' },
    { type: 'stop', symbol: 'GBPUSD', add: addGbp, before: '1.10200', filled: '1.25005', side: 'buy', entry: '1.25100' },
    { type: 'stop', symbol: 'USDJPY', add: addJpy, before: '1.10200', filled: '150.205', side: 'sell', entry: '150.100' },
  ];

  it.each(switches)(
    'a direct switch to $symbol with a visible $type entry refills it with the $symbol mid ($filled) and submits a valid $side $type',
    (tc) => {
      const ctx = setup({ type: tc.type });
      tc.add(ctx);
      ctx.input('tk-price', tc.before);
      expect(ctx.el('tk-price-row').hidden).toBe(false);
      openBuy(ctx, expectedText(ctx, intentOf({ side: 'buy', type: tc.type, price: Number(tc.before) })));

      ctx.select(tc.symbol);
      expect(ctx.el('tk-pair').textContent).toBe(displaySymbol(tc.symbol));
      expect(ctx.el('tk-price').value).toBe(tc.filled);
      expectStaleBlocked(ctx);
      if (tc.type === 'stop') {
        // The mid is neither above the ask nor below the bid.
        expect(ctx.el('tk-buy').disabled).toBe(true);
        expect(ctx.el('tk-sell').disabled).toBe(true);
      } else {
        expect(ctx.el('tk-buy').disabled).toBe(false);
        expect(ctx.el('tk-sell').disabled).toBe(false);
      }

      ctx.input('tk-price', tc.entry);
      expect(ctx.el(tc.side === 'buy' ? 'tk-buy' : 'tk-sell').disabled).toBe(false);
      expectFreshSubmit(ctx, intentOf({ side: tc.side, type: tc.type, symbol: tc.symbol, price: Number(tc.entry) }));
    },
  );

  it('a switch to a symbol without a quote discards the previous entry and leaves the visible field empty', () => {
    const ctx = setup({ type: 'limit' });
    ctx.input('tk-price', '1.09500');
    openBuy(ctx, 'BUY 0.10 lots EUR/USD limit @ 1.095 · SL 20p · TP 40p?');
    ctx.select('AUDUSD');
    expect(ctx.el('tk-pair').textContent).toBe('AUD/USD');
    expect(ctx.el('tk-price').value).toBe('');
    expectStaleBlocked(ctx);
    ctx.tk.refresh();
    ctx.segClick('tk-type', 'stop');
    ctx.segClick('tk-type', 'limit');
    ctx.click('tk-price-fill');
    expect(ctx.el('tk-price').value).toBe('');

    // Once a synthetic quote exists, a refresh fills the empty entry from it.
    ctx.setSymbolQuote('AUDUSD', 0.66, 0.6601, 0.66005, 1);
    ctx.tk.refresh();
    expect(ctx.el('tk-price').value).toBe('0.66005');
  });

  it('a switch to a symbol without a quote in market mode leaves the pending field empty after switching back to limit', () => {
    const ctx = setup({ type: 'limit' });
    ctx.input('tk-price', '1.09500');
    ctx.segClick('tk-type', 'market');
    ctx.select('AUDUSD');
    expect(ctx.el('tk-price').value).toBe('');
    ctx.segClick('tk-type', 'limit');
    expect(ctx.el('tk-price-row').hidden).toBe(false);
    expect(ctx.el('tk-price').value).toBe('');
    expect(ctx.placeOrder).not.toHaveBeenCalled();
  });

  it.each([
    { type: 'limit' as const, manual: '1.09500' },
    { type: 'stop' as const, manual: '1.10200' },
  ])('a manual $type entry survives same-symbol refreshes (M15 → H1) and type changes; MKT replaces it', (tc) => {
    const ctx = setup({ type: tc.type });
    const open = () => openBuy(ctx, expectedText(ctx, intentOf({ side: 'buy', type: tc.type, price: Number(tc.manual) })));
    ctx.input('tk-price', tc.manual);
    ctx.tk.refresh();
    ctx.tk.refresh();
    expect(ctx.el('tk-price').value).toBe(tc.manual);

    expect(ctx.app.prefs.tf).toBe('M15');
    open();
    ctx.select('EURUSD', 'H1');
    expect(ctx.app.prefs.tf).toBe('H1');
    expect(ctx.el('tk-price').value).toBe(tc.manual);
    expectStaleBlocked(ctx);
    ctx.tk.refresh();
    expect(ctx.el('tk-price').value).toBe(tc.manual);

    ctx.segClick('tk-type', 'market');
    ctx.segClick('tk-type', tc.type === 'limit' ? 'stop' : 'limit');
    ctx.segClick('tk-type', tc.type);
    expect(ctx.el('tk-price').value).toBe(tc.manual);

    // A new synthetic quote does not touch the entry; MKT overwrites it with the latest mid.
    ctx.setQuote({ bid: 1.1002, ask: 1.1003, mid: 1.10025, t: 1_000_500 });
    ctx.tk.tick();
    expect(ctx.el('tk-price').value).toBe(tc.manual);
    open();
    ctx.click('tk-price-fill');
    expect(ctx.el('tk-price').value).toBe('1.10025');
    expectStaleBlocked(ctx);
    if (tc.type === 'limit') {
      expectFreshSubmit(ctx, intentOf({ side: 'buy', type: 'limit', price: 1.10025 }));
    } else {
      expect(ctx.el('tk-buy').disabled).toBe(true);
      expect(ctx.el('tk-sell').disabled).toBe(true);
    }
  });
});

describe('market ticket SL preview matches the paper fill with trailing stops', () => {
  // Synthetic PAPER/DEMO quotes (not real market prices) with a fixed quote time. Expected prices are
  // literal: buy SL = higher of (ask − fixed, bid − trail), sell SL = lower of (bid + fixed, ask + trail);
  // TP stays relative to the entry (ask for buys, bid for sells).
  const buyPv = (ctx: Ctx) => ctx.el('pv-buy').textContent;
  const sellPv = (ctx: Ctx) => ctx.el('pv-sell').textContent;

  interface StopCase {
    name: string;
    prefs: Partial<UiPrefs['ticket']>;
    buy: string;
    sell: string;
  }
  const cases: StopCase[] = [
    { name: 'trailing-only 10 pips', prefs: { sl: 0, trailOn: true, trail: 10 }, buy: 'SL 1.09900 · TP 1.10410', sell: 'SL 1.10110 · TP 1.09600' },
    { name: 'fixed 20 + trailing 10 (trailing is tighter)', prefs: { sl: 20, trailOn: true, trail: 10 }, buy: 'SL 1.09900 · TP 1.10410', sell: 'SL 1.10110 · TP 1.09600' },
    { name: 'fixed 7 + trailing 10 (fixed is tighter)', prefs: { sl: 7, trailOn: true, trail: 10 }, buy: 'SL 1.09940 · TP 1.10410', sell: 'SL 1.10070 · TP 1.09600' },
    { name: 'fixed 20, trailing off', prefs: { sl: 20, trailOn: false, trail: 10 }, buy: 'SL 1.09810 · TP 1.10410', sell: 'SL 1.10200 · TP 1.09600' },
  ];

  it.each(cases)('EURUSD $name renders the fill-time SL', (tc) => {
    const ctx = setup(tc.prefs);
    ctx.tk.tick();
    expect(buyPv(ctx)).toBe(tc.buy);
    expect(sellPv(ctx)).toBe(tc.sell);
    expect(ctx.placeOrder).not.toHaveBeenCalled();
  });

  it('fixed 20 + trailing 10 keeps the $20.70 · 0.21% risk and submits the original pip distances', () => {
    const ctx = setup({ sl: 20, trailOn: true, trail: 10 });
    ctx.tk.tick();
    expect(ctx.el('pv-risk').textContent).toBe('$20.70 · 0.21%');
    expect(buyPv(ctx)).toBe('SL 1.09900 · TP 1.10410');
    expect(sellPv(ctx)).toBe('SL 1.10110 · TP 1.09600');
    expectFreshSubmit(ctx, intentOf({ side: 'buy', slPips: 20, trailPips: 10 }));
  });

  it('a new quote followed by tick() recomputes the trailing-only SL from the current quote', () => {
    const ctx = setup({ sl: 0, trailOn: true, trail: 10 });
    ctx.tk.tick();
    expect(buyPv(ctx)).toBe('SL 1.09900 · TP 1.10410');
    expect(sellPv(ctx)).toBe('SL 1.10110 · TP 1.09600');
    ctx.setQuote({ bid: 1.1002, ask: 1.1004, mid: 1.1003, spread: 2, t: 1_000_500 });
    ctx.tk.tick();
    expect(buyPv(ctx)).toBe('SL 1.09920 · TP 1.10440');
    expect(sellPv(ctx)).toBe('SL 1.10140 · TP 1.09620');
  });

  it.each([
    { sl: 20, buy: 'SL 1.09810 · TP 1.10410', sell: 'SL 1.10200 · TP 1.09600' },
    { sl: 0, buy: 'SL — · TP 1.10410', sell: 'SL — · TP 1.09600' },
  ])('disabling trailing with fixed SL $sl updates the preview immediately', (tc) => {
    const ctx = setup({ sl: tc.sl, trailOn: true, trail: 10 });
    ctx.tk.tick();
    expect(buyPv(ctx)).toBe('SL 1.09900 · TP 1.10410');
    expect(sellPv(ctx)).toBe('SL 1.10110 · TP 1.09600');
    ctx.toggle('tk-trail-on', false);
    expect(ctx.app.prefs.ticket.trailOn).toBe(false);
    ctx.tk.tick();
    expect(buyPv(ctx)).toBe(tc.buy);
    expect(sellPv(ctx)).toBe(tc.sell);
  });

  it('USDJPY trailing-only 10 pips uses the 0.01 pip and three decimals', () => {
    const ctx = setup({ sl: 0, trailOn: true, trail: 10 });
    ctx.setSymbolQuote('USDJPY', 150.2, 150.21, 150.205, 1);
    ctx.select('USDJPY');
    ctx.tk.tick();
    expect(buyPv(ctx)).toBe('SL 150.100 · TP 150.610');
    expect(sellPv(ctx)).toBe('SL 150.310 · TP 149.800');
  });

  it.each([
    { type: 'limit' as const, price: '1.09500', sl: 20, buy: 'SL 1.09300 · TP 1.09900', sell: 'SL 1.09700 · TP 1.09100' },
    { type: 'limit' as const, price: '1.09500', sl: 0, buy: 'SL 1.09400 · TP 1.09900', sell: 'SL 1.09600 · TP 1.09100' },
    { type: 'stop' as const, price: '1.10200', sl: 20, buy: 'SL 1.10000 · TP 1.10600', sell: 'SL 1.10400 · TP 1.09800' },
    { type: 'stop' as const, price: '1.10200', sl: 0, buy: 'SL 1.10100 · TP 1.10600', sell: 'SL 1.10300 · TP 1.09800' },
  ])('pending $type at $price with fixed SL $sl + trailing 10 keeps the entry-relative fixed-first preview', (tc) => {
    const ctx = setup({ type: tc.type, sl: tc.sl, trailOn: true, trail: 10 });
    ctx.input('tk-price', tc.price);
    ctx.tk.tick();
    expect(buyPv(ctx)).toBe(tc.buy);
    expect(sellPv(ctx)).toBe(tc.sell);
    ctx.setQuote({ bid: 1.1002, ask: 1.1004, mid: 1.1003, spread: 2, t: 1_000_500 });
    ctx.tk.tick();
    expect(buyPv(ctx)).toBe(tc.buy);
    expect(sellPv(ctx)).toBe(tc.sell);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { freshState, TradingEngine, type Position } from '../src/core/account';
import { initDesk, type Desk } from '../src/ui/desk';
import { DEFAULT_PREFS, type App } from '../src/ui/context';
import { FakeMarket } from './helpers';

// PAPER/DEMO only: the real paper TradingEngine on the hand-driven FakeMarket (synthetic quotes,
// fixed synthetic clock, one-pip spread), a fake DOM and simulated orders. No real prices, no
// external services, no host clock.

type Listener = (e: unknown) => void;

interface FakeEl {
  id: string;
  tag: string;
  hidden: boolean;
  checked: boolean;
  value: string;
  innerHTML: string;
  textContent: string;
  dataset: Record<string, string>;
  listeners: Record<string, Listener[]>;
  parent: FakeEl | null;
  children: FakeEl[];
  classList: { toggle(name: string, on?: boolean): boolean; contains(name: string): boolean };
  addEventListener(type: string, fn: Listener): void;
  querySelector(sel: string): FakeEl | null;
  querySelectorAll(sel: string): FakeEl[];
  closest(sel: string): FakeEl | null;
  focus(): void;
  select(): void;
}

function fakeElement(id: string, tag = 'div', parent: FakeEl | null = null): FakeEl {
  const classes = new Set<string>();
  const el: FakeEl = {
    id,
    tag,
    hidden: false,
    checked: false,
    value: '',
    innerHTML: '',
    textContent: '',
    dataset: {},
    listeners: {},
    parent,
    children: [],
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
    querySelector(sel) {
      const m = /^\[data-c="(\w+)"\]$/.exec(sel);
      return m ? (el.children.find((c) => c.dataset.c === m[1]) ?? null) : null;
    },
    querySelectorAll() {
      return [];
    },
    closest(sel) {
      if (sel === 'button[data-a]') return el.tag === 'button' && 'a' in el.dataset ? el : null;
      if (sel === 'tr') {
        let cur: FakeEl | null = el;
        while (cur && cur.tag !== 'tr') cur = cur.parent;
        return cur;
      }
      return null;
    },
    focus() {},
    select() {},
  };
  return el;
}

const unescape = (s: string) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** Turns the rendered position rows into fake rows with their cells, inputs and buttons. */
function parseRows(html: string): FakeEl[] {
  return html
    .split('<tr')
    .slice(1)
    .map((chunk, i) => {
      const tr = fakeElement(`tr-${i}`, 'tr');
      const head = chunk.slice(0, chunk.indexOf('>'));
      const id = /data-id="(\d+)"/.exec(head);
      const edit = /data-edit="(\d+)"/.exec(head);
      if (id) tr.dataset.id = id[1];
      if (edit) tr.dataset.edit = edit[1];
      for (const m of chunk.matchAll(/data-c="(\w+)"/g)) {
        const c = fakeElement(`c-${m[1]}`, 'td', tr);
        c.dataset.c = m[1];
        tr.children.push(c);
      }
      for (const m of chunk.matchAll(/<input\b[^>]*\bdata-f="(\w+)"[^>]*\bvalue="([^"]*)"/g)) {
        const inp = fakeElement(`in-${m[1]}`, 'input', tr);
        inp.dataset.f = m[1];
        inp.value = unescape(m[2]);
        tr.children.push(inp);
      }
      for (const m of chunk.matchAll(/<button\b[^>]*\bdata-a="(\w+)"/g)) {
        const b = fakeElement(`b-${m[1]}`, 'button', tr);
        b.dataset.a = m[1];
        tr.children.push(b);
      }
      return tr;
    });
}

function setup(opts: { side?: 'buy' | 'sell'; tpPips?: number } = {}) {
  const market = new FakeMarket(); // EURUSD bid 1.1000 / ask 1.1001
  const engine = new TradingEngine(freshState(), market);
  engine.onTick();

  const els = new Map<string, FakeEl>();
  const posBody = fakeElement('pos-body');
  let rows: FakeEl[] = [];
  posBody.querySelectorAll = (sel: string) => {
    expect(sel).toBe('tr[data-id]');
    rows = parseRows(posBody.innerHTML);
    return rows.filter((r) => 'id' in r.dataset);
  };
  els.set('pos-body', posBody);
  const tools = fakeElement('pane-tools');
  vi.stubGlobal('document', {
    getElementById: (id: string) => {
      if (!els.has(id)) els.set(id, fakeElement(id));
      return els.get(id)!;
    },
    querySelector: (sel: string) => (sel === '[data-pane="positions"] .pane-tools' ? tools : null),
  });

  const prefs = structuredClone(DEFAULT_PREFS);
  prefs.tab = 'positions';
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
    nextAlertId: () => 1,
  };
  const desk: Desk = initDesk(app as unknown as App);

  const r = engine.submit({
    symbol: 'EURUSD',
    side: opts.side ?? 'buy',
    units: 10_000,
    type: 'market',
    trailPips: 10,
    ...(opts.tpPips ? { tpPips: opts.tpPips } : {}),
  });
  if (!r.ok) throw new Error(r.error);
  const id = (r.value as Position).id;
  desk.render();
  const modify = vi.spyOn(engine, 'modify');

  const pos = () => engine.state.positions.find((p) => p.id === id);
  const mainRow = () => rows.find((r) => r.dataset.id === String(id));
  const editRow = () => rows.find((r) => r.dataset.edit === String(id));
  const fire = (type: string, target: FakeEl) => {
    const ls = posBody.listeners[type] ?? [];
    expect(ls.length).toBeGreaterThan(0);
    for (const fn of ls) fn({ target });
  };
  const button = (row: FakeEl | undefined, a: string) => {
    expect(row).toBeDefined();
    const b = row!.children.find((c) => c.tag === 'button' && c.dataset.a === a);
    expect(b).toBeDefined();
    return b!;
  };
  const input = (f: string) => {
    const inp = editRow()?.children.find((c) => c.tag === 'input' && c.dataset.f === f);
    expect(inp).toBeDefined();
    return inp!;
  };
  const edit = () => fire('click', button(mainRow(), 'edit'));
  const save = () => fire('click', button(editRow(), 'save'));
  const cancel = () => fire('click', button(editRow(), 'cancel'));
  const type = (f: 'sl' | 'tp' | 'trail', value: string) => {
    const inp = input(f);
    inp.value = value;
    fire('input', inp);
  };
  const values = () => ({ sl: input('sl').value, tp: input('tp').value, trail: input('trail').value });
  /** Moves the synthetic bid (one-pip spread) and runs the engine tick plus the desk tick. */
  const bid = (b: number) => {
    market.set('EURUSD', b);
    engine.onTick();
    desk.tick();
  };
  const slCell = () => mainRow()!.querySelector('[data-c="sl"]')!.innerHTML;

  return { market, engine, app, desk, id, pos, modify, edit, save, cancel, type, values, bid, editRow, slCell };
}

type Ctx = ReturnType<typeof setup>;

/** The single modify payload, compared strictly: keys set to undefined do not count as omitted. */
function expectPayload(ctx: Ctx, call: number, changes: Record<string, number | null>) {
  const [id, payload] = ctx.modify.mock.calls[call];
  expect(id).toBe(ctx.id);
  expect(payload).toStrictEqual(changes);
  expect(Object.keys(payload).sort()).toEqual(Object.keys(changes).sort());
}

function expectNoRejection(ctx: Ctx) {
  expect(ctx.app.toast).not.toHaveBeenCalled();
  expect(ctx.app.sound).not.toHaveBeenCalled();
  expect(ctx.app.log.mock.calls.filter((c) => c[1] === 'err')).toEqual([]);
}

function expectRejected(ctx: Ctx, error: string) {
  expect(ctx.app.toast).toHaveBeenCalledWith('Rejected', error, 'err');
  expect(ctx.app.log).toHaveBeenCalledWith(error, 'err');
  expect(ctx.app.sound).toHaveBeenCalledWith('error');
  expect(ctx.editRow()).toBeDefined();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('desk position editor keeps a trailing stop that advanced while it was open', () => {
  it('regression (buy): saving only a new TP keeps the trailed SL 1.1040, which then closes the trade', () => {
    const ctx = setup();
    expect(ctx.pos()!.sl).toBe(1.099);
    ctx.edit();
    expect(ctx.values()).toStrictEqual({ sl: '1.09900', tp: '', trail: '10' });
    ctx.bid(1.105);
    ctx.bid(1.1045);
    expect(ctx.pos()!.sl).toBe(1.104);
    expect(ctx.editRow()).toBeDefined();
    ctx.type('tp', '1.1100');
    ctx.save();

    expect(ctx.modify).toHaveBeenCalledTimes(1);
    expectPayload(ctx, 0, { tp: 1.11 });
    const p = ctx.pos()!;
    expect(p.sl).toBe(1.104);
    expect(p.trailPips).toBe(10);
    expect(p.tp).toBe(1.11);
    expect(ctx.editRow()).toBeUndefined();
    expectNoRejection(ctx);
    expect(ctx.app.log).toHaveBeenCalledWith(`#${ctx.id} modified: SL 1.104 · TP 1.11 · trail 10p`, 'ok');

    ctx.bid(1.104);
    expect(ctx.pos()).toBeUndefined();
    const t = ctx.engine.state.history.at(-1)!;
    expect(t.positionId).toBe(ctx.id);
    expect(t.reason).toBe('trail');
    expect(t.exit).toBe(1.104);
  });

  it('regression (sell): saving only a new TP keeps the trailed SL 1.0961, which then closes the trade at the ask', () => {
    const ctx = setup({ side: 'sell' });
    expect(ctx.pos()!.sl).toBe(1.1011);
    ctx.edit();
    expect(ctx.values()).toStrictEqual({ sl: '1.10110', tp: '', trail: '10' });
    ctx.bid(1.095); // ask 1.0951 → SL 1.0961
    ctx.bid(1.0955); // ask 1.0956: the stop does not move back
    expect(ctx.pos()!.sl).toBe(1.0961);
    ctx.type('tp', '1.0900');
    ctx.save();

    expect(ctx.modify).toHaveBeenCalledTimes(1);
    expectPayload(ctx, 0, { tp: 1.09 });
    const p = ctx.pos()!;
    expect(p.sl).toBe(1.0961);
    expect(p.trailPips).toBe(10);
    expect(p.tp).toBe(1.09);
    expectNoRejection(ctx);

    ctx.bid(1.096); // ask 1.0961 reaches the stop
    expect(ctx.pos()).toBeUndefined();
    const t = ctx.engine.state.history.at(-1)!;
    expect(t.positionId).toBe(ctx.id);
    expect(t.reason).toBe('trail');
    expect(t.exit).toBe(1.0961);
  });

  it('a rerender and ticks keep the outstanding draft and the opening values; only the edited field is sent', () => {
    const ctx = setup();
    ctx.edit();
    ctx.type('tp', '1.1100');
    ctx.bid(1.105);
    ctx.desk.render();
    expect(ctx.slCell()).toContain('1.10400');
    expect(ctx.values()).toStrictEqual({ sl: '1.09900', tp: '1.1100', trail: '10' });
    ctx.bid(1.1045);
    ctx.desk.render();
    ctx.desk.tick();
    expect(ctx.values()).toStrictEqual({ sl: '1.09900', tp: '1.1100', trail: '10' });
    ctx.save();
    expect(ctx.modify).toHaveBeenCalledTimes(1);
    expectPayload(ctx, 0, { tp: 1.11 });
    expect(ctx.pos()!.sl).toBe(1.104);
    expect(ctx.pos()!.trailPips).toBe(10);
  });

  it('saving an unchanged draft calls modify zero times, closes the editor and logs no modification', () => {
    const ctx = setup();
    ctx.edit();
    ctx.bid(1.105);
    ctx.desk.render();
    ctx.save();
    expect(ctx.modify).not.toHaveBeenCalled();
    expect(ctx.editRow()).toBeUndefined();
    expect(ctx.app.log).not.toHaveBeenCalled();
    expectNoRejection(ctx);
    expect(ctx.pos()!.sl).toBe(1.104);
    expect(ctx.pos()!.tp).toBeNull();
    expect(ctx.pos()!.trailPips).toBe(10);
  });

  it('values restored to their opening number, also in another notation, count as unchanged', () => {
    const ctx = setup();
    ctx.edit();
    ctx.bid(1.105);
    ctx.type('sl', '1.1000');
    ctx.type('sl', '1.099'); // same number as the displayed 1.09900
    ctx.type('trail', '12');
    ctx.type('trail', '10.0');
    ctx.type('tp', '1.2');
    ctx.type('tp', ' '); // back to empty
    ctx.desk.render();
    expect(ctx.values()).toStrictEqual({ sl: '1.099', tp: ' ', trail: '10.0' });
    ctx.save();
    expect(ctx.modify).not.toHaveBeenCalled();
    expect(ctx.editRow()).toBeUndefined();
    expect(ctx.pos()!.sl).toBe(1.104);
    expect(ctx.pos()!.trailPips).toBe(10);

    // With one real change the restored fields stay out of the payload.
    ctx.edit();
    expect(ctx.values()).toStrictEqual({ sl: '1.10400', tp: '', trail: '10' });
    ctx.type('sl', '1.1030');
    ctx.type('sl', '1.104');
    ctx.type('trail', '1e1');
    ctx.type('tp', '1.1150');
    ctx.save();
    expect(ctx.modify).toHaveBeenCalledTimes(1);
    expectPayload(ctx, 0, { tp: 1.115 });
  });

  it('a new EDIT captures a fresh baseline after Cancel', () => {
    const ctx = setup();
    ctx.edit();
    ctx.type('tp', '1.1100');
    ctx.bid(1.105);
    ctx.cancel();
    expect(ctx.editRow()).toBeUndefined();
    expect(ctx.modify).not.toHaveBeenCalled();
    expect(ctx.pos()!.tp).toBeNull();
    ctx.edit();
    expect(ctx.values()).toStrictEqual({ sl: '1.10400', tp: '', trail: '10' });
    ctx.type('sl', '1.1045');
    ctx.bid(1.1048); // candidate 1.1038 is below 1.1040: the stop stays
    expect(ctx.pos()!.sl).toBe(1.104);
    ctx.save();
    expectPayload(ctx, 0, { sl: 1.1045 });
    expect(ctx.pos()!.sl).toBe(1.1045);
  });
});

describe('desk position editor sends explicit changes', () => {
  it('a stop loss change sends only sl', () => {
    const ctx = setup();
    ctx.edit();
    ctx.type('sl', '1.0995');
    ctx.save();
    expect(ctx.modify).toHaveBeenCalledTimes(1);
    expectPayload(ctx, 0, { sl: 1.0995 });
    expect(ctx.pos()!.sl).toBe(1.0995);
    expect(ctx.pos()!.tp).toBeNull();
    expect(ctx.pos()!.trailPips).toBe(10);
    expectNoRejection(ctx);
  });

  it('a trailing distance change sends only trailPips', () => {
    const ctx = setup();
    ctx.edit();
    ctx.type('trail', '15');
    ctx.save();
    expectPayload(ctx, 0, { trailPips: 15 });
    expect(ctx.pos()!.trailPips).toBe(15);
    expect(ctx.pos()!.sl).toBe(1.099);
  });

  it('combined edits send every changed field once', () => {
    const ctx = setup();
    ctx.edit();
    ctx.type('sl', '1.0985');
    ctx.type('tp', '1.1080');
    ctx.type('trail', '20');
    ctx.save();
    expect(ctx.modify).toHaveBeenCalledTimes(1);
    expectPayload(ctx, 0, { sl: 1.0985, tp: 1.108, trailPips: 20 });
    expect(ctx.pos()).toMatchObject({ sl: 1.0985, tp: 1.108, trailPips: 20 });
  });

  it('clearing the stop loss sends sl: null and keeps the trailing distance', () => {
    const ctx = setup();
    ctx.edit();
    ctx.type('sl', '');
    ctx.save();
    expectPayload(ctx, 0, { sl: null });
    expect(ctx.pos()!.sl).toBeNull();
    expect(ctx.pos()!.trailPips).toBe(10);
    expectNoRejection(ctx);
  });

  it('clearing the trailing distance sends trailPips: null and keeps the stop loss', () => {
    const ctx = setup();
    ctx.edit();
    ctx.bid(1.105);
    ctx.type('trail', '');
    ctx.save();
    expectPayload(ctx, 0, { trailPips: null });
    expect(ctx.pos()!.trailPips).toBeNull();
    expect(ctx.pos()!.sl).toBe(1.104);
    expect(ctx.app.log).toHaveBeenCalledWith(`#${ctx.id} modified: SL 1.104 · TP —`, 'ok');
  });

  it('clearing a take profit sends tp: null together with another change', () => {
    const ctx = setup({ tpPips: 50 });
    const tp = ctx.pos()!.tp;
    expect(tp).not.toBeNull();
    ctx.edit();
    expect(ctx.values().tp).toBe(tp!.toFixed(5));
    ctx.type('tp', '');
    ctx.type('trail', '12');
    ctx.save();
    expectPayload(ctx, 0, { tp: null, trailPips: 12 });
    expect(ctx.pos()!.tp).toBeNull();
    expect(ctx.pos()!.trailPips).toBe(12);
    expect(ctx.pos()!.sl).toBe(1.099);
  });
});

describe('desk position editor errors', () => {
  it.each(['-1', '0', 'abc', 'Infinity', '-0.5'])('rejects %s locally and stays open for a correction', (bad) => {
    const ctx = setup();
    ctx.edit();
    ctx.type('trail', bad);
    ctx.save();
    expect(ctx.modify).not.toHaveBeenCalled();
    expectRejected(ctx, 'Enter positive numbers or leave a field empty');
    expect(ctx.values().trail).toBe(bad);
    ctx.type('trail', '10');
    ctx.type('sl', bad);
    ctx.save();
    expect(ctx.modify).not.toHaveBeenCalled();
    ctx.type('sl', '1.0992');
    ctx.save();
    expect(ctx.modify).toHaveBeenCalledTimes(1);
    expectPayload(ctx, 0, { sl: 1.0992 });
    expect(ctx.editRow()).toBeUndefined();
  });

  it('an engine rejection is reported, keeps the editor and draft, and a corrected save succeeds', () => {
    const ctx = setup();
    ctx.edit();
    ctx.type('tp', '1.0950'); // below the bid: the engine refuses
    ctx.save();
    expect(ctx.modify).toHaveBeenCalledTimes(1);
    expectPayload(ctx, 0, { tp: 1.095 });
    expectRejected(ctx, 'Take profit must be above the bid (1.1)');
    expect(ctx.pos()!.tp).toBeNull();
    expect(ctx.app.log).not.toHaveBeenCalledWith(expect.stringContaining('modified'), 'ok');
    ctx.desk.render();
    expect(ctx.values()).toStrictEqual({ sl: '1.09900', tp: '1.0950', trail: '10' });

    ctx.type('tp', '1.1100');
    ctx.save();
    expect(ctx.modify).toHaveBeenCalledTimes(2);
    expectPayload(ctx, 1, { tp: 1.11 });
    expect(ctx.pos()!.tp).toBe(1.11);
    expect(ctx.editRow()).toBeUndefined();
    expect(ctx.app.log).toHaveBeenCalledWith(`#${ctx.id} modified: SL 1.099 · TP 1.11 · trail 10p`, 'ok');
  });
});

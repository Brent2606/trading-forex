import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloseReason, ClosedTrade, Position } from '../src/core/account';
import { setLang } from '../src/core/i18n';
import type { App } from '../src/ui/context';
import { initTrades, type NoteSource } from '../src/ui/tradesPanel';

// Synthetic paper positions and trades on explicit local calendar dates. No real data, no
// network, no host clock: every test sets the (fake) system time itself.

// ---------------------------------------------------------------------------------------------
// A tiny DOM: parses the markup the panel really writes and answers the simple selectors it uses.

type Child = FakeEl | FakeText;

class FakeText {
  parent: FakeEl | null = null;
  constructor(public data: string) {}
}

const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'wbr']);

class FakeEl {
  parent: FakeEl | null = null;
  children: Child[] = [];
  attrs = new Map<string, string>();
  hidden = false;
  /** How often innerHTML was assigned: a replaced table or explanation body shows up here. */
  htmlSets = 0;
  listeners: Record<string, ((e: unknown) => void)[]> = {};
  scrolls = 0;
  constructor(public tag: string) {}

  get id(): string {
    return this.attrs.get('id') ?? '';
  }
  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(v: string) {
    this.attrs.set('class', v);
  }
  get classList() {
    const list = () => this.className.split(/\s+/).filter(Boolean);
    const write = (l: string[]) => (this.className = l.join(' '));
    return {
      contains: (c: string) => list().includes(c),
      add: (c: string) => {
        if (!list().includes(c)) write([...list(), c]);
      },
      remove: (c: string) => write(list().filter((x) => x !== c)),
      toggle: (c: string, force?: boolean) => {
        const on = force ?? !list().includes(c);
        write(on ? (list().includes(c) ? list() : [...list(), c]) : list().filter((x) => x !== c));
        return on;
      },
    };
  }
  get dataset(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.attrs) if (k.startsWith('data-')) out[k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = v;
    return out;
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, v: string): void {
    this.attrs.set(name, v);
  }
  get innerHTML(): string {
    return this.children.map(serialize).join('');
  }
  set innerHTML(html: string) {
    this.htmlSets++;
    this.children = parse(html, this);
  }
  get textContent(): string {
    return this.children.map((c) => (c instanceof FakeText ? c.data : c.textContent)).join('');
  }
  set textContent(v: string) {
    const t = new FakeText(v);
    t.parent = this;
    this.children = [t];
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
  scrollIntoView(): void {
    this.scrolls++;
  }
  *descendants(): Generator<FakeEl> {
    for (const c of this.children) {
      if (c instanceof FakeEl) {
        yield c;
        yield* c.descendants();
      }
    }
  }
  querySelectorAll(sel: string): FakeEl[] {
    const m = matcher(sel);
    return [...this.descendants()].filter(m);
  }
  querySelector(sel: string): FakeEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  closest(sel: string): FakeEl | null {
    const m = matcher(sel);
    for (let e: FakeEl | null = this; e; e = e.parent) if (m(e)) return e;
    return null;
  }
}

function serialize(c: Child): string {
  if (c instanceof FakeText) return c.data;
  const attrs = [...c.attrs].map(([k, v]) => ` ${k}="${v}"`).join('');
  return VOID.has(c.tag) ? `<${c.tag}${attrs}>` : `<${c.tag}${attrs}>${c.innerHTML}</${c.tag}>`;
}

function parse(html: string, host: FakeEl): Child[] {
  const root = new FakeEl('#root');
  const stack: FakeEl[] = [root];
  const token = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:\s*=\s*"[^"]*")?)*)\s*\/?>|[^<]+/gy;
  let m: RegExpExecArray | null;
  let pos = 0;
  while (pos < html.length) {
    token.lastIndex = pos;
    m = token.exec(html);
    if (!m) throw new Error(`fake DOM cannot parse: ${html.slice(pos, pos + 60)}`);
    pos = token.lastIndex;
    const top = stack[stack.length - 1];
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      const tag = m[1].toLowerCase();
      const at = stack.map((e) => e.tag).lastIndexOf(tag);
      if (at <= 0) throw new Error(`fake DOM: unexpected </${tag}>`);
      stack.length = at;
    } else if (m[2]) {
      const el = new FakeEl(m[2].toLowerCase());
      for (const a of (m[3] ?? '').matchAll(/([\w:-]+)(?:\s*=\s*"([^"]*)")?/g)) el.attrs.set(a[1], a[2] ?? '');
      el.parent = top;
      top.children.push(el);
      if (!VOID.has(el.tag) && !m[0].endsWith('/>')) stack.push(el);
    } else {
      const t = new FakeText(m[0]);
      t.parent = top;
      top.children.push(t);
    }
  }
  if (stack.length !== 1) throw new Error(`fake DOM: unclosed <${stack[stack.length - 1].tag}>`);
  for (const c of root.children) c.parent = host;
  return root.children;
}

/** Compound selectors only: tag, #id, .class, [attr], [attr="v"]. Anything else fails loudly. */
function matcher(sel: string): (e: FakeEl) => boolean {
  const m = /^([a-z0-9]*)((?:#[\w-]+|\.[\w-]+|\[[\w-]+(?:="[^"]*")?\])*)$/.exec(sel.trim());
  if (!m) throw new Error(`fake DOM: unsupported selector ${sel}`);
  const tag = m[1];
  const parts = [...m[2].matchAll(/#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)];
  return (e) =>
    (!tag || e.tag === tag) &&
    parts.every((p) =>
      p[1] !== undefined
        ? e.id === p[1]
        : p[2] !== undefined
          ? e.classList.contains(p[2])
          : e.attrs.has(p[3]) && (p[4] === undefined || e.attrs.get(p[3]) === p[4]),
    );
}

// ---------------------------------------------------------------------------------------------
// Synthetic paper data and a minimal App.

const Y = 2026;
const JUN = 5; // June: no daylight-saving switch anywhere near these dates
const at = (day: number, h: number, min = 0) => new Date(Y, JUN, day, h, min).getTime();

function position(id: number, openTime: number): Position {
  return {
    id, symbol: 'EURUSD', side: 'buy', units: 10_000, entry: 1.1, openTime, sl: 1.095, tp: 1.11, trailPips: null,
    slPips: 50, tpPips: 100, trailed: false, openCommission: 0.7, initialRisk: 51.4, mfe: 0, mae: 0, fromOrder: null,
  };
}

function closed(id: number, openTime: number, closeTime: number, net: number): ClosedTrade {
  return {
    id, positionId: 1000 + id, symbol: 'EURUSD', side: 'buy', units: 10_000, entry: 1.1, exit: 1.1002, openTime, closeTime,
    pips: 2, gross: net, commission: 0, net, reason: 'tp', r: null, mfe: 0, mae: 0,
  };
}

const noNotes: NoteSource = { get: () => undefined, status: () => undefined };

function setup(positions: Position[], history: ClosedTrade[], floating: Record<number, number>) {
  const floats = new Map(Object.entries(floating).map(([k, v]) => [Number(k), v]));
  const els = new Map<string, FakeEl>();
  for (const id of ['tr-body', 'explain', 'explain-body', 'explain-close', 'cnt-tr', 'tr-empty', 'tr-sum', 'tr-hint']) {
    const el = new FakeEl(id === 'tr-body' ? 'tbody' : 'div');
    el.attrs.set('id', id);
    els.set(id, el);
  }
  vi.stubGlobal('document', {
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (tag: string) => new FakeEl(tag),
    documentElement: {},
  });
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  const app = {
    chartSource: 'live',
    prefs: { tab: 'trades', symbol: 'EURUSD', tf: 'H1' },
    engine: {
      state: { positions, history },
      floating: (p: Position) => floats.get(p.id) ?? 0,
      floatingPips: (p: Position) => (floats.get(p.id) ?? 0) / 1, // $1 per pip on 0.1 lot, synthetic
    },
    select: vi.fn(),
    chart: { focus: vi.fn(), goLive: vi.fn() },
  };
  const panel = initTrades(app as unknown as App, noNotes);
  const body = els.get('tr-body')!;
  const sum = els.get('tr-sum')!;
  return {
    panel,
    els,
    body,
    setFloating: (id: number, v: number) => floats.set(id, v),
    count: () => els.get('cnt-tr')!.textContent,
    summary: () => ({ text: sum.textContent, amount: sum.querySelector('span')?.textContent, cls: sum.querySelector('span')?.className ?? '' }),
    headers: () =>
      body.querySelectorAll('tr.tr-day').map((h) => ({
        label: h.querySelector('b')!.textContent,
        text: h.textContent,
        amount: h.querySelector('span')!.textContent,
        cls: h.querySelector('span')!.className,
      })),
    row: (key: string) => body.querySelector(`tr[data-k="${key}"]`),
    net: (key: string) => {
      const c = body.querySelector(`tr[data-k="${key}"]`)!.querySelector('[data-c="net"]')!;
      return { text: c.textContent, cls: c.className };
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setLang('en');
});

describe('Trades panel daily totals stay in sync with floating paper P/L', () => {
  it('updates the Today summary, its day header and the open row on one ordinary tick', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 12, 0));
    const ui = setup([position(1, at(10, 10))], [closed(1, at(10, 8), at(10, 9), 2)], { 1: 5 });
    ui.panel.render();
    expect(ui.count()).toBe('2');
    expect(ui.summary()).toEqual({ text: 'Today: 2 trades · +$7.00', amount: '+$7.00', cls: 'pos' });
    expect(ui.headers()).toEqual([{ label: 'Today', text: 'Today · 2 trades · +$7.00', amount: '+$7.00', cls: 'pos' }]);
    expect(ui.net('p1')).toEqual({ text: '+$5.00', cls: 'r pos' });

    const rowsBefore = ui.body.querySelectorAll('tr');
    const setsBefore = ui.body.htmlSets;
    ui.setFloating(1, -8);
    ui.panel.tick();
    expect(ui.summary()).toEqual({ text: 'Today: 2 trades · -$6.00', amount: '-$6.00', cls: 'neg' });
    expect(ui.headers()).toEqual([{ label: 'Today', text: 'Today · 2 trades · -$6.00', amount: '-$6.00', cls: 'neg' }]);
    expect(ui.net('p1')).toEqual({ text: '-$8.00', cls: 'r neg' });
    expect(ui.count()).toBe('2');
    // Updated in place: the table body was not replaced.
    expect(ui.body.htmlSets).toBe(setsBefore);
    const rowsAfter = ui.body.querySelectorAll('tr');
    expect(rowsAfter).toHaveLength(rowsBefore.length);
    rowsAfter.forEach((r, i) => expect(r).toBe(rowsBefore[i]));
  });

  it('updates day totals per opening date independently, counts a trade once on its opening date and never accumulates', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 12, 0));
    const ui = setup(
      [position(1, at(10, 9)), position(2, at(8, 10))],
      [
        closed(1, at(9, 22), at(10, 1), 2), // opened yesterday, closed today
        closed(2, at(10, 8), at(10, 8, 30), 1),
      ],
      { 1: 5, 2: 3 },
    );
    ui.panel.render();
    expect(ui.count()).toBe('2');
    expect(ui.summary().text).toBe('Today: 2 trades · +$6.00');
    const h0 = ui.headers();
    expect(h0.map((h) => h.text.replace(h.label, ''))).toEqual([' · 2 trades · +$6.00', ' · 1 trade · +$2.00', ' · 1 trade · +$3.00']);
    expect(h0.slice(0, 2).map((h) => h.label)).toEqual(['Today', 'Yesterday']);
    expect(h0[2].label).toMatch(/8 June/);

    ui.setFloating(1, -4);
    ui.setFloating(2, 10);
    for (let i = 0; i < 4; i++) {
      ui.panel.tick();
      expect(ui.count()).toBe('2');
      expect(ui.summary()).toEqual({ text: 'Today: 2 trades · -$3.00', amount: '-$3.00', cls: 'neg' });
      expect(ui.headers().map((h) => [h.amount, h.cls])).toEqual([
        ['-$3.00', 'neg'],
        ['+$2.00', 'pos'],
        ['+$10.00', 'pos'],
      ]);
      expect(ui.net('p1')).toEqual({ text: '-$4.00', cls: 'r neg' });
      expect(ui.net('p2')).toEqual({ text: '+$10.00', cls: 'r pos' });
    }

    // Only the older position moves: today's total stays put.
    ui.setFloating(2, -1.5);
    ui.panel.tick();
    expect(ui.summary().amount).toBe('-$3.00');
    expect(ui.headers().map((h) => h.amount)).toEqual(['-$3.00', '+$2.00', '-$1.50']);
  });

  it('shows a daily total that reaches zero as $0.00 without pos or neg styling', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 15, 0));
    const ui = setup([position(1, at(10, 14))], [closed(1, at(10, 9), at(10, 11), 2.1)], { 1: 1 });
    ui.panel.render();
    expect(ui.summary()).toEqual({ text: 'Today: 2 trades · +$3.10', amount: '+$3.10', cls: 'pos' });
    ui.setFloating(1, -2.1);
    ui.panel.tick();
    expect(ui.summary()).toEqual({ text: 'Today: 2 trades · $0.00', amount: '$0.00', cls: '' });
    expect(ui.headers()).toEqual([{ label: 'Today', text: 'Today · 2 trades · $0.00', amount: '$0.00', cls: '' }]);
    expect(ui.net('p1')).toEqual({ text: '-$2.10', cls: 'r neg' });
  });

  it('keeps the Dutch labels and singular count while updating', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 12, 0));
    setLang('nl');
    const ui = setup([position(1, at(10, 10))], [closed(1, at(9, 8), at(9, 9), 2)], { 1: 5 });
    ui.panel.render();
    expect(ui.summary().text).toBe('Vandaag: 1 trade · +$5.00');
    expect(ui.headers().map((h) => h.text)).toEqual(['Vandaag · 1 trade · +$5.00', 'Gisteren · 1 trade · +$2.00']);
    ui.setFloating(1, -0.75);
    ui.panel.tick();
    expect(ui.summary()).toEqual({ text: 'Vandaag: 1 trade · -$0.75', amount: '-$0.75', cls: 'neg' });
    expect(ui.headers().map((h) => h.text)).toEqual(['Vandaag · 1 trade · -$0.75', 'Gisteren · 1 trade · +$2.00']);
  });

  it('counts only the latest 300 closed trades and keeps the empty-list behaviour', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 23, 0));
    const many = Array.from({ length: 305 }, (_, i) => closed(i + 1, at(10, 0, i), at(10, 0, i + 1), i < 5 ? 100 : 1));
    const ui = setup([], many, {});
    ui.panel.render();
    expect(ui.count()).toBe('300');
    expect(ui.summary().text).toBe('Today: 300 trades · +$300.00');
    expect(ui.body.querySelectorAll('tr[data-k]')).toHaveLength(300);

    const empty = setup([], [], {});
    empty.panel.render();
    expect(empty.count()).toBe('0');
    expect(empty.els.get('tr-empty')!.hidden).toBe(false);
    expect(empty.els.get('tr-sum')!.innerHTML).toBe('');
    expect(empty.body.querySelectorAll('tr')).toHaveLength(0);
    empty.panel.tick();
    vi.setSystemTime(new Date(Y, JUN, 11, 0, 5));
    empty.panel.tick();
    expect(empty.count()).toBe('0');
    expect(empty.els.get('tr-empty')!.hidden).toBe(false);
    expect(empty.els.get('tr-sum')!.innerHTML).toBe('');
  });

  it('refreshes count, summary and day labels after local midnight with an open position', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 23, 50));
    const ui = setup([position(1, at(10, 22))], [closed(1, at(9, 8), at(9, 9), 2)], { 1: 5 });
    ui.panel.render();
    expect(ui.count()).toBe('1');
    expect(ui.summary().text).toBe('Today: 1 trade · +$5.00');
    expect(ui.headers().map((h) => h.label)).toEqual(['Today', 'Yesterday']);

    vi.setSystemTime(new Date(Y, JUN, 11, 0, 10));
    ui.setFloating(1, 4);
    ui.panel.tick();
    expect(ui.count()).toBe('0');
    expect(ui.summary()).toEqual({ text: 'Today: 0 trades · $0.00', amount: '$0.00', cls: '' });
    const h = ui.headers();
    expect(h.map((x) => x.label.replace(/\d+ June/, 'D June'))).toEqual(['Yesterday', expect.stringMatching(/D June$/)]);
    expect(h[1].label).toMatch(/9 June/);
    expect(h.map((x) => x.amount)).toEqual(['+$4.00', '+$2.00']);
    expect(ui.net('p1')).toEqual({ text: '+$4.00', cls: 'r pos' });

    // Ordinary ticks on the new day keep going.
    ui.setFloating(1, -3);
    ui.panel.tick();
    expect(ui.summary().text).toBe('Today: 0 trades · $0.00');
    expect(ui.headers().map((x) => x.amount)).toEqual(['-$3.00', '+$2.00']);
  });

  it('refreshes count, summary and day labels after local midnight with closed history only', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 23, 59, 30));
    const ui = setup([], [closed(1, at(10, 8), at(10, 9), 2), closed(2, at(10, 13), at(10, 14), -0.5)], {});
    ui.panel.render();
    expect(ui.count()).toBe('2');
    expect(ui.summary()).toEqual({ text: 'Today: 2 trades · +$1.50', amount: '+$1.50', cls: 'pos' });
    expect(ui.headers().map((h) => h.label)).toEqual(['Today']);

    vi.setSystemTime(new Date(Y, JUN, 11, 0, 0, 30));
    ui.panel.tick();
    expect(ui.count()).toBe('0');
    expect(ui.els.get('tr-empty')!.hidden).toBe(true);
    expect(ui.summary()).toEqual({ text: 'Today: 0 trades · $0.00', amount: '$0.00', cls: '' });
    expect(ui.headers()).toEqual([{ label: 'Yesterday', text: 'Yesterday · 2 trades · +$1.50', amount: '+$1.50', cls: 'pos' }]);
  });

  it('keeps rows, selection and the explanation panel on ordinary ticks while the live result updates', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 12, 0));
    const ui = setup([position(1, at(10, 10))], [closed(1, at(10, 8), at(10, 9), 2)], { 1: 5 });
    ui.panel.render();
    ui.panel.select('p1');
    const ex = ui.els.get('explain-body')!;
    const panel = ui.els.get('explain')!;
    expect(panel.hidden).toBe(false);
    expect(ui.row('p1')!.classList.contains('sel')).toBe(true);
    expect(ex.querySelector('#ex-result')!.textContent).toBe('+$5.00');

    const rowsBefore = ui.body.querySelectorAll('tr');
    const bodySets = ui.body.htmlSets;
    const exSets = ex.htmlSets;
    const showBtn = ex.querySelector('#explain-show');
    const result = ex.querySelector('#ex-result');
    expect(showBtn).not.toBeNull();

    ui.setFloating(1, -8);
    vi.setSystemTime(new Date(Y, JUN, 10, 12, 1));
    ui.panel.tick();
    expect(ui.body.htmlSets).toBe(bodySets);
    const rowsAfter = ui.body.querySelectorAll('tr');
    expect(rowsAfter).toHaveLength(rowsBefore.length);
    rowsAfter.forEach((r, i) => expect(r).toBe(rowsBefore[i]));
    expect(ui.row('p1')!.classList.contains('sel')).toBe(true);
    expect(ui.row('c1')!.classList.contains('sel')).toBe(false);
    expect(panel.hidden).toBe(false);
    expect(ex.htmlSets).toBe(exSets);
    expect(ex.querySelector('#explain-show')).toBe(showBtn);
    expect(ex.querySelector('#ex-result')).toBe(result);
    expect(result!.textContent).toBe('-$8.00');
    expect(result!.classList.contains('neg')).toBe(true);
    expect(ex.querySelector('#ex-outcome')!.textContent).toContain('-$8.00');
    expect(ui.summary()).toEqual({ text: 'Today: 2 trades · -$6.00', amount: '-$6.00', cls: 'neg' });
    expect(ui.headers()[0].amount).toBe('-$6.00');
  });
});

describe('Trades panel keeps the selected trade accurate through partial and final closes', () => {
  // One synthetic paper position (#1, 10,000 EURUSD units) that closes in two portions. Every
  // portion keeps the original openTime and positionId but has its own closed-trade id.
  const OPEN = () => at(10, 9);

  function partial(closeTime: number): ClosedTrade {
    return { ...closed(11, OPEN(), closeTime, 2), positionId: 1, units: 4_000, exit: 1.1005, pips: 5, reason: 'manual' };
  }
  function final(closeTime: number): ClosedTrade {
    return { ...closed(12, OPEN(), closeTime, -6), positionId: 1, units: 6_000, exit: 1.099, pips: -10, reason: 'sl' };
  }
  /** An unrelated position, same opening time, closed after the intended exit. */
  function other(closeTime: number): ClosedTrade {
    return closed(13, OPEN(), closeTime, 3);
  }

  function start() {
    const positions = [position(1, OPEN())];
    const history = [closed(5, at(10, 8), at(10, 8, 30), 1)];
    const ui = setup(positions, history, { 1: 1 });
    ui.panel.render();
    ui.panel.select('p1');
    const ex = ui.els.get('explain-body')!;
    const panel = ui.els.get('explain')!;
    const selRows = () => ui.body.querySelectorAll('tr.sel').map((r) => r.getAttribute('data-k'));
    const text = (sel: string) => ex.querySelector(sel)?.textContent ?? '';
    return { ui, positions, history, ex, panel, selRows, text };
  }

  function closePartially(s: ReturnType<typeof start>, closeTime: number): void {
    s.history.push(partial(closeTime));
    s.positions[0].units = 6_000;
    s.positions[0].initialRisk = 30.84;
    s.ui.panel.render();
  }

  it('shows the remaining lots and risk of the selected open position after a partial close', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 12, 0));
    const s = start();
    expect(s.text('.ex-title')).toContain('0.10 lots');
    expect(s.text('.ex-plan')).toContain('At risk: $51.40');

    closePartially(s, at(10, 10));
    expect(s.selRows()).toEqual(['p1']);
    expect(s.panel.hidden).toBe(false);
    expect(s.text('.ex-title')).toContain('0.06 lots');
    expect(s.text('.ex-title')).not.toContain('0.10 lots');
    expect(s.text('.ex-plan')).toContain('At risk: $30.84');
    expect(s.text('.ex-plan')).not.toContain('$51.40');
    const zone = s.ui.panel.chart().zone!;
    expect(zone.t1).toBeNull();
    expect(zone.exit).toBeNull();
  });

  it('refreshes the explanation when only the units or only the initial risk change', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 12, 0));
    const s = start();
    expect(s.text('.ex-title')).toContain('0.10 lots');

    s.positions[0].units = 6_000;
    s.ui.panel.render();
    expect(s.text('.ex-title')).toContain('0.06 lots');
    expect(s.text('.ex-plan')).toContain('At risk: $51.40');

    s.positions[0].initialRisk = 30.84;
    s.ui.panel.render();
    expect(s.text('.ex-title')).toContain('0.06 lots');
    expect(s.text('.ex-plan')).toContain('At risk: $30.84');
    expect(s.selRows()).toEqual(['p1']);
  });

  it.each([
    ['distinct', at(10, 10), at(10, 11)],
    ['identical', at(10, 11), at(10, 11)],
  ])('selects the final exit, not an earlier portion or a later unrelated trade (%s close times)', (_, partialAt, finalAt) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 12, 0));
    const s = start();
    closePartially(s, partialAt);
    expect(s.selRows()).toEqual(['p1']);

    s.positions.splice(0);
    s.history.push(final(finalAt), other(at(10, 11, 30)));
    s.ui.panel.render();

    const sel = s.ui.body.querySelectorAll('tr.sel');
    expect(sel).toHaveLength(1);
    expect(sel[0].getAttribute('data-k')).toBe('c12');
    expect(s.panel.hidden).toBe(false);
    const outcome = s.text('#ex-outcome');
    expect(outcome).toContain('stop loss');
    expect(outcome).toContain('1.09900');
    expect(outcome).toContain('-$6.00');
    expect(outcome).not.toContain('+$2.00');
    expect(outcome).not.toContain('-$4.00');
    const result = s.ex.querySelector('#ex-result')!;
    expect(result.textContent).toBe('-$6.00');
    expect(result.classList.contains('neg')).toBe(true);

    const { zone, markers } = s.ui.panel.chart();
    expect(zone!.exit).toBe(1.099);
    expect(zone!.t1).toBe(finalAt);
    const outs = markers.filter((m) => m.label?.startsWith('OUT'));
    expect(outs).toHaveLength(1);
    expect(outs[0].price).toBe(1.099);
    expect(outs[0].t).toBe(finalAt);
    expect(outs[0].label).toBe('OUT -$6.00');
  });

  it('keeps an explicitly selected earlier partial close selected after the remainder closes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 12, 0));
    const s = start();
    closePartially(s, at(10, 10));
    s.ui.panel.select('c11');
    expect(s.selRows()).toEqual(['c11']);

    s.positions.splice(0);
    s.history.push(final(at(10, 11)), other(at(10, 11, 30)));
    s.ui.panel.render();

    expect(s.selRows()).toEqual(['c11']);
    expect(s.panel.hidden).toBe(false);
    const outcome = s.text('#ex-outcome');
    expect(outcome).toContain('closed by hand');
    expect(outcome).toContain('1.10050');
    expect(outcome).toContain('+$2.00');
    expect(outcome).not.toContain('-$6.00');
    const result = s.ex.querySelector('#ex-result')!;
    expect(result.textContent).toBe('+$2.00');
    expect(result.classList.contains('pos')).toBe(true);

    const { zone, markers } = s.ui.panel.chart();
    expect(zone!.exit).toBe(1.1005);
    expect(zone!.t1).toBe(at(10, 10));
    const outs = markers.filter((m) => m.label?.startsWith('OUT'));
    expect(outs).toHaveLength(1);
    expect(outs[0]).toMatchObject({ price: 1.1005, t: at(10, 10), label: 'OUT +$2.00' });
  });

  // ---- Following a position whose closed-trade ids are provisional, late or renumbered. ----

  type S = ReturnType<typeof start>;

  /** Fixed fake time, then p1 selected (followed). */
  function begin(): S {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Y, JUN, 10, 12, 0));
    return start();
  }
  /** A synthetic closed portion with the shared opening time unless overridden. */
  function exit(id: number, positionId: number, units: number, net: number, price: number, closeTime: number, reason: CloseReason = 'sl'): ClosedTrade {
    return { ...closed(id, OPEN(), closeTime, net), positionId, units, exit: price, reason };
  }
  /** Replaces the history in place, keeping only the unrelated c5. */
  function setHistory(s: S, ...trades: ClosedTrade[]): void {
    s.history.splice(1, s.history.length, ...trades);
  }
  /** Exactly this closed row is selected and shown, in the list, the explanation and the chart. */
  function expectShown(s: S, key: string, net: string, price: number, closeTime: number): void {
    expect(s.selRows()).toEqual([key]);
    expect(s.panel.hidden).toBe(false);
    expect(s.text('#ex-result')).toBe(net);
    expect(s.text('#ex-outcome')).toContain(net);
    const { zone, markers } = s.ui.panel.chart();
    expect(zone!.exit).toBe(price);
    expect(zone!.t1).toBe(closeTime);
    const outs = markers.filter((m) => m.label?.startsWith('OUT'));
    expect(outs).toHaveLength(1);
    expect(outs[0]).toMatchObject({ price, t: closeTime, label: `OUT ${net}` });
  }
  /** Nothing selected: no row, a hidden explanation and no selected zone or labels on the chart. */
  function expectNone(s: S): void {
    expect(s.selRows()).toEqual([]);
    expect(s.panel.hidden).toBe(true);
    const { zone, markers } = s.ui.panel.chart();
    expect(zone).toBeNull();
    expect(markers.filter((m) => m.label)).toHaveLength(0);
  }

  it.each([
    ['with', true],
    ['without', false],
  ])('follows position 1 to its real last exit after its provisional id goes to another position (%s a partial exit)', (_, withPartial) => {
    const s = begin();
    const rest = withPartial ? 6_000 : 10_000;
    if (withPartial) closePartially(s, at(10, 10));
    const kept = withPartial ? [partial(at(10, 10))] : [];

    s.positions.splice(0);
    s.history.push(exit(12, 1, rest, -6.91, 1.0989, at(10, 11)));
    s.ui.panel.render();
    expectShown(s, 'c12', '-$6.91', 1.0989, at(10, 11));

    setHistory(s, ...kept, exit(12, 2, 10_000, 9, 1.109, at(10, 11, 20), 'tp'), exit(13, 1, rest, -6, 1.099, at(10, 11, 5)));
    s.ui.panel.render();
    expectShown(s, 'c13', '-$6.00', 1.099, at(10, 11, 5));
    expect(s.ex.querySelector('#ex-result')!.classList.contains('neg')).toBe(true);
    expect(s.text('#ex-outcome')).toContain('1.09900');
    expect(s.text('#ex-outcome')).not.toContain('+$9.00');
    expect(s.text('#ex-outcome')).not.toContain('-$6.91');
  });

  it('follows position 1 to its real last exit when its provisional id is given to no trade', () => {
    const s = begin();
    s.positions.splice(0);
    s.history.push(exit(12, 1, 10_000, -6.91, 1.0989, at(10, 11)));
    s.ui.panel.render();
    expect(s.selRows()).toEqual(['c12']);

    setHistory(s, exit(13, 1, 10_000, -6, 1.099, at(10, 11, 5)));
    s.ui.panel.render();
    expectShown(s, 'c13', '-$6.00', 1.099, at(10, 11, 5));
  });

  it('follows position 1 to the last exit that arrives after the position is gone (with a partial exit)', () => {
    const s = begin();
    closePartially(s, at(10, 10));
    s.positions.splice(0);
    s.ui.panel.render();
    expectShown(s, 'c11', '+$2.00', 1.1005, at(10, 10));

    s.history.push(final(at(10, 11)));
    s.ui.panel.render();
    expectShown(s, 'c12', '-$6.00', 1.099, at(10, 11));
  });

  it('selects nothing while the last exit is late and then selects it (without a partial exit)', () => {
    const s = begin();
    s.positions.splice(0);
    s.ui.panel.render();
    expectNone(s);

    s.history.push(exit(12, 1, 10_000, -6, 1.099, at(10, 11)));
    s.ui.panel.render();
    expectShown(s, 'c12', '-$6.00', 1.099, at(10, 11));
  });

  it('goes back to the open row when position 1 returns without its provisional exit', () => {
    const s = begin();
    s.positions.splice(0);
    s.history.push(exit(12, 1, 10_000, -6.91, 1.0989, at(10, 11)));
    s.ui.panel.render();
    expect(s.selRows()).toEqual(['c12']);

    s.positions.push(position(1, OPEN()));
    setHistory(s);
    s.ui.panel.render();
    expect(s.selRows()).toEqual(['p1']);
    expect(s.panel.hidden).toBe(false);
    expect(s.ui.panel.chart().zone!.t1).toBeNull();

    s.positions.splice(0);
    setHistory(s, exit(13, 1, 10_000, -6, 1.099, at(10, 11, 5)));
    s.ui.panel.render();
    expectShown(s, 'c13', '-$6.00', 1.099, at(10, 11, 5));
  });

  it('never follows position 1 to a row with the same id but another opening time', () => {
    const s = begin();
    s.positions.splice(0);
    s.history.push({ ...exit(12, 1, 10_000, -6, 1.099, at(10, 11)), openTime: at(10, 9, 30) });
    s.ui.panel.render();
    expectNone(s);

    setHistory(s);
    s.ui.panel.render();
    expectNone(s);
    s.positions.push(position(1, at(10, 11)));
    s.ui.panel.render();
    expectNone(s);
  });

  it('keeps a continuously present selected open row when its opening time changes', () => {
    const s = begin();
    s.positions[0].openTime = at(10, 9, 30);
    s.ui.panel.render();
    expect(s.selRows()).toEqual(['p1']);
    expect(s.panel.hidden).toBe(false);

    s.positions.splice(0);
    s.history.push(exit(12, 1, 10_000, -6, 1.099, at(10, 11), 'sl'), { ...exit(14, 1, 10_000, 4, 1.104, at(10, 11, 30), 'tp'), openTime: at(10, 9, 30) });
    s.ui.panel.render();
    expectShown(s, 'c14', '+$4.00', 1.104, at(10, 11, 30));
  });

  it.each<[string, (s: S) => void, string[]]>([
    ['select(null)', (s) => s.ui.panel.select(null), []],
    ['a click on the selected row', (s) => s.ui.body.listeners.click[0]({ target: s.ui.row('p1') }), []],
    ['the close button', (s) => s.ui.els.get('explain-close')!.listeners.click[0]({}), []],
    ['selecting another row', (s) => s.ui.panel.select('c5'), ['c5']],
  ])('stops following position 1 after %s', (_, act, after) => {
    const s = begin();
    act(s);
    expect(s.selRows()).toEqual(after);

    s.positions.splice(0);
    s.history.push(final(at(10, 11)));
    s.ui.panel.render();
    expect(s.selRows()).toEqual(after);
    if (after.length) expect(s.text('#ex-result')).toBe('+$1.00');
    else expectNone(s);
  });

  it.each([
    ['returns under another key', true],
    ['does not return', false],
  ])('keeps an explicitly selected partial exit whose key goes to another position when it %s', (_, returns) => {
    const s = begin();
    closePartially(s, at(10, 10));
    s.ui.panel.select('c11');
    expect(s.selRows()).toEqual(['c11']);

    s.positions.splice(0);
    const moved = exit(14, 1, 4_000, 2, 1.1005, at(10, 10), 'manual');
    setHistory(s, exit(11, 2, 10_000, 9, 1.109, at(10, 10, 30), 'tp'), final(at(10, 11)), ...(returns ? [moved] : []));
    for (let i = 0; i < 2; i++) {
      s.ui.panel.render();
      if (returns) {
        expectShown(s, 'c14', '+$2.00', 1.1005, at(10, 10));
        expect(s.text('#ex-outcome')).toContain('closed by hand');
      } else expectNone(s);
      expect(s.text('#ex-outcome')).not.toContain('+$9.00');
    }
  });

  it('shows no selection while the selected closed key is missing and shows it again when the key returns', () => {
    const s = begin();
    closePartially(s, at(10, 10));
    s.ui.panel.select('c11');
    s.positions.splice(0);
    setHistory(s, exit(14, 1, 4_000, 2, 1.1005, at(10, 10), 'manual'), final(at(10, 11)));
    s.ui.panel.render();
    expectNone(s);

    setHistory(s, partial(at(10, 10)), final(at(10, 11)));
    s.ui.panel.render();
    expectShown(s, 'c11', '+$2.00', 1.1005, at(10, 10));
  });
});

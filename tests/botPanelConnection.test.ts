import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotStatus } from '../src/core/botTypes';
import { STATUS_AGE } from '../src/core/health';
import { initBotPanel } from '../src/ui/botPanel';
import type { App } from '../src/ui/context';
import type { BotLink } from '../src/ui/remote';

// Synthetic bot statuses on a fixed UTC clock. No real network, accounts, prices or host clock.
const T0 = Date.UTC(2026, 10, 25, 10);
const URL_A = 'http://127.0.0.1:8787';
const TOKEN = 'synthetic-token-0123456789';
const UNREACHABLE = `Can't reach the bot at ${URL_A}. Is it running, and is this the right address and port?`;

type Listener = (e: unknown) => void;

interface FakeEl {
  id: string;
  innerHTML: string;
  textContent: string;
  value: string;
  hidden: boolean;
  className: string;
  checked: boolean;
  disabled: boolean;
  title: string;
  attrs: Record<string, string>;
  listeners: Record<string, Listener[]>;
  previousElementSibling: FakeEl | null;
  nextElementSibling: FakeEl | null;
  parent: FakeEl | null;
  classes: string[];
  tag: string;
  classList: { contains(c: string): boolean };
  addEventListener(type: string, fn: Listener): void;
  closest(sel: string): FakeEl | null;
  setAttribute(k: string, v: string): void;
  getBoundingClientRect(): { width: number; height: number };
}

function fakeElement(id: string, tag = 'div', classes: string[] = []): FakeEl {
  const el: FakeEl = {
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    hidden: false,
    className: classes.join(' '),
    checked: false,
    disabled: false,
    title: '',
    attrs: {},
    listeners: {},
    previousElementSibling: null,
    nextElementSibling: null,
    parent: null,
    classes,
    tag,
    classList: { contains: (c: string) => el.classes.includes(c) },
    addEventListener(type, fn) {
      (el.listeners[type] ??= []).push(fn);
    },
    closest(sel) {
      for (let n: FakeEl | null = el; n; n = n.parent) {
        if (sel.startsWith('.') ? n.classes.includes(sel.slice(1)) : n.tag === sel) return n;
      }
      return null;
    },
    setAttribute(k, v) {
      el.attrs[k] = v;
    },
    // Zero-sized: drawCurve returns without a canvas.
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  };
  return el;
}

const IDS = [
  'bot-url', 'bot-token', 'bot-state', 'bot-view', 'bot-auto', 'bot-lab', 'bot-form', 'bot-connect', 'bot-disconnect',
  'bot-note', 'cnt-bot', 'bot-meta', 'bot-tiles', 'bot-health', 'bot-curve', 'bot-pos', 'bot-trades', 'bot-week',
  'bot-deps', 'bot-signals-note', 'bot-signals', 'bot-lessons', 'bot-board', 'bot-log', 'auto-chip',
];

function status(tag: string, opts: { enabled: boolean; equity: number }): BotStatus {
  return {
    time: new Date(T0).toISOString(),
    uptimeSec: 3600,
    feed: `feed-${tag}`,
    marketOpen: true,
    closedReason: null,
    lastPrice: T0,
    health: { state: 'ok', items: [{ id: 'mode', label: 'Paper mode', state: 'ok', text: `Paper account ${tag}` }] },
    equityHistory: [],
    account: { balance: opts.equity, equity: opts.equity, floating: 0, margin: 0, freeMargin: opts.equity, marginLevel: null, dayPnl: 0, dayPnlPct: 0, trades: 0 },
    positions: [],
    recentTrades: [],
    autopilot: { enabled: opts.enabled, mode: `mode-${tag}`, timeframe: 'H1', deployments: [], lessons: [], counters: {} },
    lab: { running: false, data: 'sim', generation: 1, tested: 0, perMinute: 0, best: [] },
    broker: null,
    log: [`log line ${tag}`],
  };
}
const A = status('A', { enabled: true, equity: 11111 });
const B = status('B', { enabled: false, equity: 22222 });
const C = status('C', { enabled: true, equity: 33333 });

interface Req {
  url: string;
  method: string;
  body: string | undefined;
  token: string;
  resolve(s: BotStatus): void;
  fail(): void;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function setup(opts: { link?: BotLink | null; saved?: unknown } = {}) {
  vi.useFakeTimers({ now: T0 });
  const els = new Map(IDS.map((id) => [id, fakeElement(id, id === 'bot-auto' || id === 'bot-lab' ? 'input' : 'div')]));
  // bot-view hidden at start, as in the page.
  els.get('bot-view')!.hidden = true;
  // Wrappers for the BotLink mode.
  for (const id of ['bot-pos', 'bot-trades']) {
    const wrap = fakeElement(`${id}-wrap`, 'div', ['scroll']);
    wrap.previousElementSibling = fakeElement(`${id}-h`, 'div', ['mini-h']);
    els.get(id)!.parent = wrap;
  }
  const label = fakeElement('auto-label', 'label');
  els.get('bot-auto')!.parent = label;
  els.get('bot-auto')!.nextElementSibling = fakeElement('auto-text', 'span');
  vi.stubGlobal('document', { getElementById: (id: string) => els.get(id) ?? null });
  vi.stubGlobal('location', { protocol: 'http:' });
  const store = new Map<string, string>();
  if (opts.saved) store.set('neonfx:bot', JSON.stringify(opts.saved));
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  const reqs: Req[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    return new Promise((res, rej) => {
      reqs.push({
        url,
        method: String(init.method ?? 'GET'),
        body: init.body as string | undefined,
        token: (init.headers as Record<string, string>)['x-neonfx-token'],
        resolve: (s) => res({ ok: true, status: 200, json: async () => s } as unknown as Response),
        fail: () => rej(new TypeError('synthetic network failure')),
      });
    });
  });
  const app = {
    prefs: { tab: 'bot' },
    log: vi.fn(),
    toast: vi.fn(),
    setTab: vi.fn(),
  };
  const panel = initBotPanel(app as unknown as App, opts.link ?? null);
  const el = (id: string) => els.get(id)!;
  const fire = (id: string, type: string) => {
    for (const fn of el(id).listeners[type] ?? []) fn({ preventDefault() {} });
  };
  const connect = (url = URL_A, token = TOKEN) => {
    el('bot-url').value = url;
    el('bot-token').value = token;
    fire('bot-form', 'submit');
  };
  const disconnect = () => fire('bot-disconnect', 'click');
  const toggleAuto = (on: boolean) => {
    el('bot-auto').checked = on;
    fire('bot-auto', 'change');
  };
  /** What is shown of the panel. */
  const shown = () => ({
    hidden: el('bot-view').hidden,
    state: el('bot-state').textContent,
    cls: el('bot-state').className,
    badge: el('cnt-bot').textContent,
    meta: el('bot-meta').textContent,
    tiles: el('bot-tiles').innerHTML,
    log: el('bot-log').textContent,
    auto: el('bot-auto').checked,
  });
  return { app, panel, el, reqs, store, connect, disconnect, toggleAuto, shown };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const showsA = (x: ReturnType<ReturnType<typeof setup>['shown']>) => {
  expect(x.hidden).toBe(false);
  expect(x.badge).toBe('ON');
  expect(x.meta).toContain('feed-A');
  expect(x.tiles).toContain('11,111');
  expect(x.log).toBe('log line A');
};

describe('the bot panel ignores answers of an ended connection', () => {
  for (const outcome of ['success', 'failure'] as const) {
    it(`keeps the panel disconnected when a pending status ${outcome} arrives after Disconnect`, async () => {
      const t = setup();
      t.connect();
      expect(t.reqs).toHaveLength(1);
      expect(t.el('bot-state').textContent).toBe('Connecting...');
      t.disconnect();
      const expectDisconnected = () => {
        expect(t.el('bot-view').hidden).toBe(true);
        expect(t.el('bot-state').textContent).toBe('Disconnected');
        expect(t.el('bot-state').className).toBe('ph-note');
        expect(t.el('cnt-bot').textContent).toBe('—');
        expect(t.el('bot-meta').textContent).toBe('');
        expect(t.el('bot-connect').hidden).toBe(false);
        expect(t.el('bot-disconnect').hidden).toBe(true);
      };
      expectDisconnected();
      if (outcome === 'success') t.reqs[0].resolve(A);
      else t.reqs[0].fail();
      await flush();
      expectDisconnected();
      t.panel.render();
      expectDisconnected();
      await vi.advanceTimersByTimeAsync(5000 * 3);
      expect(t.reqs).toHaveLength(1);
      expectDisconnected();
      expect(t.app.log).not.toHaveBeenCalled();
      expect(t.app.toast).not.toHaveBeenCalled();
    });

    it(`keeps the new connection when an old status ${outcome} arrives after reconnecting to the same address`, async () => {
      const t = setup();
      t.connect();
      t.disconnect();
      vi.setSystemTime(T0 + 1000);
      t.connect();
      expect(t.reqs).toHaveLength(2);
      expect(t.reqs[1].url).toBe(`${URL_A}/api/status`);
      expect(t.reqs[0].url).toBe(t.reqs[1].url);
      t.reqs[1].resolve(B);
      await flush();
      const now = t.shown();
      expect(now.hidden).toBe(false);
      expect(now.state).toMatch(/^Connected · updated \d\d:\d\d:\d\d$/);
      expect(now.cls).toBe('ph-note pos');
      expect(now.badge).toBe('OFF');
      expect(now.meta).toContain('feed-B');
      expect(now.tiles).toContain('22,222');
      expect(now.log).toBe('log line B');
      expect(now.auto).toBe(false);
      vi.setSystemTime(T0 + 3000);
      if (outcome === 'success') t.reqs[0].resolve(A);
      else t.reqs[0].fail();
      await flush();
      expect(t.shown()).toEqual(now);
      t.panel.render();
      expect(t.shown()).toEqual(now);
      expect(t.el('bot-connect').hidden).toBe(true);
      expect(t.el('bot-disconnect').hidden).toBe(false);
      // Freshness counts from the new status's own receipt, not from the late answer.
      vi.setSystemTime(T0 + 1000 + STATUS_AGE - 1);
      t.panel.render();
      expect(t.el('bot-meta').textContent).toContain('market open');
      expect(t.el('bot-health').innerHTML).toContain('Paper account B');
      vi.setSystemTime(T0 + 1000 + STATUS_AGE);
      t.panel.render();
      expect(t.el('bot-meta').textContent).toBe('feed-B · no status · up 1h 0m · mode-B, H1');
      expect(t.el('bot-health').innerHTML).toContain('No status from the bot since');
      expect(t.el('bot-health').innerHTML).not.toContain('Paper account');
      expect(t.reqs).toHaveLength(2);
      expect(t.app.toast).not.toHaveBeenCalled();
    });
  }

  it('hides cached data at once on a second valid submission and keeps it hidden when its first poll fails', async () => {
    const t = setup();
    t.connect();
    t.reqs[0].resolve(A);
    await flush();
    showsA(t.shown());
    // Same address and token: still a new connection.
    t.connect();
    expect(t.reqs).toHaveLength(2);
    expect(t.el('bot-view').hidden).toBe(true);
    expect(t.el('cnt-bot').textContent).toBe('—');
    expect(t.el('bot-state').textContent).toBe('Connecting...');
    expect(t.el('bot-state').className).toBe('ph-note');
    t.panel.render();
    expect(t.el('bot-view').hidden).toBe(true);
    expect(t.el('cnt-bot').textContent).toBe('—');
    t.reqs[1].fail();
    await flush();
    expect(t.el('bot-view').hidden).toBe(true);
    expect(t.el('cnt-bot').textContent).toBe('—');
    expect(t.el('bot-state').textContent).toBe(UNREACHABLE);
    expect(t.el('bot-state').className).toBe('ph-note neg');
    t.panel.render();
    expect(t.el('bot-view').hidden).toBe(true);
    expect(t.el('cnt-bot').textContent).toBe('—');
  });

  for (const outcome of ['success', 'failure'] as const) {
    it(`ignores a control ${outcome} that arrives after Disconnect`, async () => {
      const t = setup();
      t.connect();
      t.reqs[0].resolve(A);
      await flush();
      t.toggleAuto(false);
      expect(t.reqs).toHaveLength(2);
      t.disconnect();
      if (outcome === 'success') t.reqs[1].resolve(B);
      else t.reqs[1].fail();
      await flush();
      t.panel.render();
      expect(t.el('bot-view').hidden).toBe(true);
      expect(t.el('bot-state').textContent).toBe('Disconnected');
      expect(t.el('cnt-bot').textContent).toBe('—');
      expect(t.app.log).not.toHaveBeenCalled();
      expect(t.app.toast).not.toHaveBeenCalled();
      const posts = t.reqs.filter((r) => r.method === 'POST');
      expect(posts).toHaveLength(1);
      expect(posts[0].url).toBe(`${URL_A}/api/control`);
      expect(posts[0].body).toBe('{"auto":false}');
      await vi.advanceTimersByTimeAsync(5000 * 2);
      expect(t.reqs).toHaveLength(2);
    });

    it(`ignores a control ${outcome} of the old connection after reconnecting`, async () => {
      const t = setup();
      t.connect();
      t.reqs[0].resolve(A);
      await flush();
      t.panel.setLab(true);
      expect(t.reqs).toHaveLength(2);
      vi.setSystemTime(T0 + 1000);
      t.connect();
      expect(t.reqs).toHaveLength(3);
      t.reqs[2].resolve(B);
      await flush();
      const now = t.shown();
      expect(now.badge).toBe('OFF');
      expect(now.meta).toContain('feed-B');
      vi.setSystemTime(T0 + 4000);
      if (outcome === 'success') t.reqs[1].resolve(C);
      else t.reqs[1].fail();
      await flush();
      expect(t.shown()).toEqual(now);
      t.panel.render();
      expect(t.shown()).toEqual(now);
      expect(t.el('bot-log').textContent).toBe('log line B');
      expect(t.app.log).not.toHaveBeenCalled();
      expect(t.app.toast).not.toHaveBeenCalled();
      const posts = t.reqs.filter((r) => r.method === 'POST');
      expect(posts).toHaveLength(1);
      expect(posts[0].body).toBe('{"lab":true}');
      // The late answer did not refresh receivedAt.
      vi.setSystemTime(T0 + 1000 + STATUS_AGE);
      t.panel.render();
      expect(t.el('bot-meta').textContent).toContain('no status');
      expect(t.el('bot-health').innerHTML).toContain('No status from the bot since');
      expect(t.reqs).toHaveLength(3);
    });
  }
});

describe('the bot panel still works for the current connection', () => {
  it('polls immediately and every 5000 ms and shows each answer', async () => {
    const t = setup();
    t.connect();
    expect(t.reqs).toHaveLength(1);
    expect(t.reqs[0]).toMatchObject({ url: `${URL_A}/api/status`, method: 'GET', token: TOKEN, body: undefined });
    expect(JSON.parse(t.store.get('neonfx:bot')!)).toEqual({ url: URL_A, token: TOKEN, connected: true });
    t.reqs[0].resolve(A);
    await flush();
    showsA(t.shown());
    expect(t.el('bot-health').innerHTML).toContain('Paper account A');
    await vi.advanceTimersByTimeAsync(4999);
    expect(t.reqs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.reqs).toHaveLength(2);
    t.reqs[1].resolve(B);
    await flush();
    expect(t.shown().meta).toContain('feed-B');
    expect(t.shown().badge).toBe('OFF');
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.reqs).toHaveLength(3);
  });

  it('reports a failed poll and keeps the last status of the same connection, marked as old', async () => {
    const t = setup();
    t.connect();
    t.reqs[0].fail();
    await flush();
    expect(t.el('bot-state').textContent).toBe(UNREACHABLE);
    expect(t.el('bot-state').className).toBe('ph-note neg');
    expect(t.el('bot-view').hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    t.reqs[1].resolve(A);
    await flush();
    showsA(t.shown());
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.reqs).toHaveLength(3);
    t.reqs[2].fail();
    await flush();
    expect(t.el('bot-state').textContent).toBe(UNREACHABLE);
    expect(t.el('bot-state').className).toBe('ph-note neg');
    expect(t.el('bot-view').hidden).toBe(false);
    expect(t.el('cnt-bot').textContent).toBe('ON');
    expect(t.el('bot-meta').textContent).toContain('market open');
    vi.setSystemTime(T0 + 5000 + STATUS_AGE);
    t.panel.render();
    expect(t.el('bot-meta').textContent).toContain('no status');
    expect(t.el('bot-health').innerHTML).toContain('No status from the bot since');
  });

  it('processes a successful control and reports a failed one', async () => {
    const t = setup();
    t.connect();
    t.reqs[0].resolve(A);
    await flush();
    t.toggleAuto(false);
    expect(t.reqs[1]).toMatchObject({ url: `${URL_A}/api/control`, method: 'POST', body: '{"auto":false}', token: TOKEN });
    t.reqs[1].resolve(B);
    await flush();
    expect(t.app.log).toHaveBeenCalledWith('24/7 bot: autopilot OFF', 'ok');
    expect(t.shown().badge).toBe('OFF');
    expect(t.shown().meta).toContain('feed-B');
    t.panel.setLab(true);
    expect(t.reqs[2]).toMatchObject({ method: 'POST', body: '{"lab":true}' });
    t.reqs[2].fail();
    await flush();
    expect(t.app.toast).toHaveBeenCalledWith('Bot', UNREACHABLE, 'err');
    expect(t.app.toast).toHaveBeenCalledTimes(1);
    expect(t.shown().meta).toContain('feed-B');
    expect(t.reqs.filter((r) => r.method === 'POST')).toHaveLength(2);
  });

  it('starts automatically with a supplied BotLink', async () => {
    const t = setup({ link: { base: 'http://10.0.0.2:8787', token: TOKEN } });
    expect(t.el('bot-form').hidden).toBe(true);
    expect(t.reqs).toHaveLength(1);
    expect(t.reqs[0]).toMatchObject({ url: 'http://10.0.0.2:8787/api/status', token: TOKEN });
    expect(t.store.has('neonfx:bot')).toBe(false);
    t.reqs[0].resolve(A);
    await flush();
    expect(t.el('bot-view').hidden).toBe(false);
    expect(t.el('cnt-bot').textContent).toBe('ON');
    expect(t.el('bot-meta').textContent).toBe('feed-A · market open');
    expect(t.el('auto-chip').textContent).toBe('AUTO 24/7 · 0');
  });

  it('starts automatically from a saved connection and validates the form', () => {
    const t = setup({ saved: { url: URL_A, token: TOKEN, connected: true } });
    expect(t.reqs).toHaveLength(1);
    t.disconnect();
    expect(JSON.parse(t.store.get('neonfx:bot')!)).toEqual({ url: URL_A, token: TOKEN, connected: false });
    t.connect('ftp://x', TOKEN);
    expect(t.el('bot-state').textContent).toBe('Enter an address like http://127.0.0.1:8787');
    t.connect(URL_A, 'short');
    expect(t.el('bot-state').textContent).toBe('Paste the token from data/neonfx-token.txt');
    expect(t.reqs).toHaveLength(1);
  });
});

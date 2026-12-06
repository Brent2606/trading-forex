import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addPrice, buildSeries, MAX_BARS, mergeBars, repairSeries } from '../bot/bars';
import { CTraderMarket, PT, type Tokens } from '../bot/ctrader';
import { BrokerLink, choosePrices, NO_BROKER, ON_HOLD, PriceFeed, RETRY_AFTER, researchRetry, simulatorAllowed, type BotMarket } from '../bot/feed';
import { OandaMarket, type OandaClient } from '../bot/oanda';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, TradingEngine } from '../src/core/account';
import type { Candle } from '../src/core/candles';
import { INSTRUMENTS } from '../src/core/instruments';
import { isFxOpen } from '../src/core/time';
import { FakeCtrader, FakeWs } from './fakeCtrader';
import { FakeMarket } from './helpers';

/**
 * The bot's prices, as if it runs alone for weeks: the broker is away at the start, drops out
 * for hours, goes silent or sends history that can't be right. Only with made-up brokers.
 */

const MIN = 60_000;
const H = 60 * MIN;
/** A Wednesday, 10:05 UTC. */
const T0 = Date.UTC(2026, 10, 25, 10, 5);
const bar = (t: number, c = 1.1, over: Partial<Candle> = {}): Candle => ({ t, o: c, h: c + 0.001, l: c - 0.001, c, v: 5, ...over });

beforeEach(() => void vi.useFakeTimers({ now: T0 }));
afterEach(() => void vi.useRealTimers());

// ------------------------------------------------------------------ which prices

describe('where the prices come from', () => {
  const ctrader = ['CLIENT_ID', 'CLIENT_SECRET', 'ACCESS_TOKEN', 'REFRESH_TOKEN', 'ACCOUNT', 'URL'].map((n) => `NEONFX_CTRADER_${n}`);
  const oanda = ['TOKEN', 'ACCOUNT', 'URL'].map((n) => `NEONFX_OANDA_${n}`);
  const choose = (env: Record<string, string | undefined>, tokens = false) => choosePrices(env, tokens);

  it('is nowhere without any setting, and only the simulator when that is allowed in so many words', () => {
    for (const no of [undefined, '', 'off', 'no', 'false', '0', '2', 'onn', ' on', 'on ', 'simulator', 'yes please', 'null']) {
      expect([no, simulatorAllowed({ NEONFX_SIMULATOR: no }), choose({ NEONFX_SIMULATOR: no })]).toEqual([no, false, { from: 'nowhere' }]);
    }
    for (const yes of ['on', 'ON', '1', 'true', 'yes']) expect(choose({ NEONFX_SIMULATOR: yes })).toEqual({ from: 'simulator' });
    // Other settings do not allow it, and an empty setting is no setting.
    const others = { NEONFX_AUTO: 'on', NEONFX_LAB: 'on', NEONFX_MODE: 'explore', NEONFX_DATA: '/x', NEONFX_OANDA_TRADE: 'on', NEONFX_OANDA_MAX_UNITS: '1' };
    expect(choose(others)).toEqual({ from: 'nowhere' });
    const empty = Object.fromEntries([...ctrader, ...oanda].map((n) => [n, '']));
    expect([choose(empty), choose({ ...empty, NEONFX_SIMULATOR: 'on' })]).toEqual([{ from: 'nowhere' }, { from: 'simulator' }]);
  });

  it('is a broker with any of its settings, or its tokens: never the simulator, whatever is allowed', () => {
    for (const NEONFX_SIMULATOR of ['', 'on']) {
      for (const n of ctrader) expect([n, choose({ [n]: 'x', NEONFX_SIMULATOR })]).toEqual([n, { from: 'broker', brokers: ['cTrader'] }]);
      for (const n of oanda) expect([n, choose({ [n]: 'x', NEONFX_SIMULATOR })]).toEqual([n, { from: 'broker', brokers: ['OANDA'] }]);
      expect(choose({ NEONFX_SIMULATOR }, true)).toEqual({ from: 'broker', brokers: ['cTrader'] });
      expect(choose({ NEONFX_CTRADER_CLIENT_ID: 'x', NEONFX_CTRADER_CLIENT_SECRET: 'x', NEONFX_SIMULATOR }, true)).toEqual({ from: 'broker', brokers: ['cTrader'] });
    }
  });

  it('is OANDA first, and cTrader after it only when its app is set up', () => {
    const token = { NEONFX_OANDA_TOKEN: 'x' };
    expect(choose({ ...token, NEONFX_CTRADER_CLIENT_ID: 'x' })).toEqual({ from: 'broker', brokers: ['OANDA', 'cTrader'] });
    for (const rest of [{}, { NEONFX_CTRADER_ACCESS_TOKEN: 'x' }]) {
      for (const tokens of [false, true]) expect(choose({ ...token, ...rest }, tokens)).toEqual({ from: 'broker', brokers: ['OANDA'] });
    }
    expect(choose({ NEONFX_OANDA_ACCOUNT: 'x', NEONFX_CTRADER_CLIENT_ID: 'x' })).toEqual({ from: 'broker', brokers: ['cTrader'] });
  });
});

// ------------------------------------------------------------------ no broker yet

describe('while its owner has to choose an account', () => {
  it('there is never a price, whatever source is offered', () => {
    const feed = new PriceFeed();
    feed.hold = true;
    const source: BotMarket = { time: 1, label: 'broker', real: true, lastPrice: 1, quote: () => ({ symbol: 'EURUSD', bid: 1, ask: 1, mid: 1, spread: 0, t: 1 }), mid: () => 1, series: () => [], isOpen: () => true, advanceTo: (_n, f) => f?.() };
    feed.use(source);
    let steps = 0;
    feed.advanceTo(Date.now(), () => steps++);
    expect([feed.ready, feed.real, feed.isOpen(), feed.quote('EURUSD'), feed.mid('EURUSD'), steps]).toEqual([false, false, false, undefined, undefined, 0]);
    expect([feed.label, feed.closedReason()]).toEqual(['PAUSED · waiting for its owner', ON_HOLD]);
    feed.waitingFor = 'cTrader';
    expect([feed.label, feed.closedReason()]).toEqual(['PAUSED · waiting for its owner', ON_HOLD]);
  });
});

it('a hold that begins while there are prices ends them at once', () => {
  const feed = new PriceFeed();
  const bar = { t: 1, o: 1, h: 1, l: 1, c: 1, v: 1 };
  feed.use({ time: 1, label: 'broker', real: true, lastPrice: 1, quote: () => ({ symbol: 'EURUSD', bid: 1, ask: 1, mid: 1, spread: 0, t: 1 }), mid: () => 1, series: () => [bar], isOpen: () => true, closedReason: () => null, advanceTo: (_n, f) => f?.() });
  let steps = 0;
  const all = () => {
    feed.advanceTo(Date.now(), () => steps++);
    return [feed.ready, feed.real, feed.isOpen(), feed.quote('EURUSD')?.bid, feed.mid('EURUSD'), feed.series('EURUSD', 'H1'), feed.lastPrice, feed.label, feed.closedReason(), steps];
  };
  expect(all()).toEqual([true, true, true, 1, 1, [bar], 1, 'broker', null, 1]);
  feed.hold = true;
  for (let k = 0; k < 2; k++) expect(all()).toEqual([false, false, false, undefined, undefined, [], 0, 'PAUSED · waiting for its owner', ON_HOLD, 1]);
});

describe('without a broker and without the simulator', () => {
  it('there is no price, and the reason says what to do', () => {
    const feed = new PriceFeed();
    expect([feed.ready, feed.real, feed.isOpen(), feed.lastPrice, feed.quote('EURUSD'), feed.series('EURUSD', 'H1')]).toEqual([false, false, false, 0, undefined, []]);
    expect([feed.label, feed.closedReason()]).toEqual(['PAUSED · no broker is set up', NO_BROKER]);
    expect(NO_BROKER).toMatch(/^The bot is paused: no broker is set up\. .*NEONFX_SIMULATOR=on/);
    vi.setSystemTime(Date.UTC(2026, 10, 28, 12)); // also in the weekend
    expect(feed.closedReason()).toBe(NO_BROKER);
  });
});

describe('while a configured broker is not connected', () => {
  function paused() {
    const feed = new PriceFeed();
    feed.waitingFor = 'cTrader';
    const state = freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD);
    const first = new FakeMarket();
    const before = new TradingEngine(state, first);
    before.onTick();
    expect(before.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'market', slPips: 20, tpPips: 40 }).ok).toBe(true);
    expect(before.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'limit', price: 1.05, slPips: 20 }).ok).toBe(true);
    // The bot starts again, and now the broker does not answer.
    const engine = new TradingEngine(JSON.parse(JSON.stringify(state)) as typeof state, {
      quote: (s) => feed.quote(s),
      mid: feed.mid,
      now: () => feed.time,
      isOpen: () => feed.isOpen(),
      closedReason: () => feed.closedReason(),
    });
    return { feed, engine };
  }

  it('there is no price at all, and everything says why', () => {
    const { feed } = paused();
    expect([feed.ready, feed.real, feed.isOpen(), feed.lastPrice]).toEqual([false, false, false, 0]);
    expect([feed.quote('EURUSD'), feed.mid('EURUSD'), feed.series('EURUSD', 'H1')]).toEqual([undefined, undefined, []]);
    expect(feed.label).toBe('PAUSED · waiting for cTrader');
    expect(feed.closedReason()).toBe('The bot is paused: it waits for cTrader');
    expect(feed.time).toBe(Date.now());
    let steps = 0;
    feed.advanceTo(Date.now(), () => steps++);
    expect(steps).toBe(0);
  });

  it('the account stays as it is: nothing opens, closes or changes', () => {
    const { feed, engine } = paused();
    const before = JSON.stringify([engine.state.balance, engine.state.positions, engine.state.orders, engine.state.history, engine.state.day]);
    const id = engine.state.positions[0].id;
    for (let k = 0; k < 3; k++) {
      vi.advanceTimersByTime(30 * H); // also into another trading day
      engine.onTick();
      expect(engine.submit({ symbol: 'GBPUSD', side: 'buy', units: 1000, type: 'market', slPips: 20 })).toMatchObject({ ok: false });
      expect(engine.close(id)).toEqual({ ok: false, error: feed.closedReason() });
      expect(engine.close(id, undefined, 'signal')).toEqual({ ok: false, error: 'No price for EURUSD' });
      expect(engine.modify(id, { sl: 1 })).toMatchObject({ ok: false });
      expect(engine.reverse(id)).toMatchObject({ ok: false });
      expect(engine.metrics()).toMatchObject({ unpriced: ['EURUSD'], floating: 0 });
    }
    expect(JSON.stringify([engine.state.balance, engine.state.positions, engine.state.orders, engine.state.history, engine.state.day])).toBe(before);
  });

  it('it goes on with the real prices once they are there', () => {
    const { feed, engine } = paused();
    engine.onTick();
    const m = new FakeMarket();
    const source: BotMarket = { ...({} as BotMarket), time: m.t, label: 'broker', real: true, lastPrice: m.t, quote: m.quote, mid: m.mid, series: () => [], isOpen: () => true, advanceTo: (_n, f) => f?.() };
    feed.use(source);
    expect([feed.ready, feed.real, feed.isOpen(), feed.label, feed.closedReason()]).toEqual([true, true, true, 'broker', null]);
    m.set('EURUSD', 1.09); // beyond the stop loss meanwhile
    feed.advanceTo(0, () => engine.onTick());
    expect(engine.state.positions).toEqual([]);
    expect(engine.state.history).toHaveLength(1);
    expect(engine.state.history[0].reason).toBe('sl');
  });
});

describe('connecting to the broker', () => {
  function link(results: (string | { n: number })[], waits?: readonly number[]) {
    const tries: number[] = [];
    const fails: [string, number, number][] = [];
    const got: { n: number }[] = [];
    const l = new BrokerLink<{ n: number }>(
      async () => {
        tries.push(Date.now() - T0);
        const r = results.shift() ?? 'nothing left';
        if (typeof r === 'string') throw new Error(r);
        return r;
      },
      (...a) => void fails.push(a),
      waits,
    );
    return { l, tries, fails, got };
  }

  it('is done at once when the first attempt works', async () => {
    const { l, tries, fails } = link([{ n: 1 }]);
    expect(await l.attempt()).toEqual({ n: 1 });
    expect(await l.attempt()).toBeNull();
    l.keepTrying(() => expect.unreachable());
    await vi.advanceTimersByTimeAsync(24 * H);
    expect([tries, fails, l.error, l.nextTry]).toEqual([[0], [], '', 0]);
  });

  it('goes on after a failure, each time a bit later, hands over once and then stops', async () => {
    const { l, tries, fails, got } = link(['a', 'b', 'c', 'd', 'e', 'f', 'g', { n: 7 }, { n: 8 }]);
    expect(await l.attempt()).toBeNull();
    expect(l.error).toBe('a');
    l.keepTrying((c) => got.push(c));
    l.keepTrying((c) => got.push(c)); // only one series of attempts
    expect(l.nextTry).toBe(T0 + MIN);
    await vi.advanceTimersByTimeAsync(24 * H);
    expect(tries).toEqual([0, 1, 3, 8, 18, 33, 48, 63].map((m) => m * MIN));
    expect(fails.map((f) => [f[0], f[1] / MIN, f[2]])).toEqual([['a', 1, 1], ['b', 2, 2], ['c', 5, 3], ['d', 10, 4], ['e', 15, 5], ['f', 15, 6], ['g', 15, 7]]);
    expect([got, l.error, l.nextTry, l.attempts]).toEqual([[{ n: 7 }], '', 0, 8]);
    expect(RETRY_AFTER).toEqual([1, 2, 5, 10, 15].map((m) => m * MIN));
  });

  it('never makes two attempts at once, and none after it was stopped', async () => {
    let finish: (v: { n: number }) => void = () => {};
    let started = 0;
    const l = new BrokerLink<{ n: number }>(() => (started++, new Promise((r) => (finish = r))));
    const one = l.attempt();
    expect(await l.attempt()).toBeNull();
    expect(started).toBe(1);
    l.stop();
    finish({ n: 1 });
    expect(await one).toBeNull(); // too late: the bot is stopping
    const { l: other, tries, got } = link(['a', { n: 2 }]);
    await other.attempt();
    other.keepTrying((c) => got.push(c));
    other.stop();
    await vi.advanceTimersByTimeAsync(24 * H);
    expect([tries, got]).toEqual([[0], []]);
  });

  it('a connection that comes in after it was stopped is closed at once, and never handed over', async () => {
    let finish: (v: { n: number }) => void = () => {};
    const closed: number[] = [];
    const l = new BrokerLink<{ n: number }>(() => new Promise((r) => (finish = r)), undefined, undefined, (c) => void closed.push(c.n));
    const one = l.attempt();
    l.stop(); // the bot goes on hold, or stops, while it connects
    finish({ n: 1 });
    expect([await one, closed]).toEqual([null, [1]]);
    // One that comes in in time is handed over, and not closed.
    const { l: other, got } = link([{ n: 2 }]);
    expect([await other.attempt(), got]).toEqual([{ n: 2 }, []]);
    // Also one that an attempt in the background makes.
    let late: (v: { n: number }) => void = () => {};
    let first = true;
    const shut: number[] = [];
    const third = new BrokerLink<{ n: number }>(
      () => (first ? ((first = false), Promise.reject(new Error('down'))) : new Promise((r) => (late = r))),
      undefined,
      [MIN],
      (c) => void shut.push(c.n),
    );
    expect(await third.attempt()).toBeNull();
    const handed: number[] = [];
    third.keepTrying((c) => void handed.push(c.n));
    await vi.advanceTimersByTimeAsync(MIN); // the next attempt has started
    third.stop();
    late({ n: 3 });
    await vi.advanceTimersByTimeAsync(1);
    expect([handed, shut]).toEqual([[], [3]]);
  });

  it('asks for the research history less and less often when that keeps failing', () => {
    expect([1, 2, 3, 4, 5, 6, 50].map((n) => researchRetry(n, true) / MIN)).toEqual([15, 30, 60, 120, 240, 240, 240]);
    expect([1, 5, 50].map((n) => researchRetry(n, false) / MIN)).toEqual([15, 15, 15]);
  });
});

// ------------------------------------------------------------------ bars

describe('bars', () => {
  it('fetched from the broker replace the own ones, and the newest one is joined', () => {
    const own = [bar(0, 1), bar(H, 1.5, { h: 1.6, l: 1.2, v: 9 }), bar(4 * H, 2, { h: 2.2, l: 1.7, v: 3 })];
    const fetched = [bar(H, 1.4), bar(2 * H, 1.3), bar(3 * H, 1.25), bar(4 * H, 1.9, { o: 1.8, h: 2.1, l: 1.6, v: 7 })];
    const joined = { t: 4 * H, o: 1.8, h: 2.2, l: 1.6, v: 7 };
    expect(mergeBars(own, fetched, true)).toEqual([own[0], ...fetched.slice(0, 3), { ...joined, c: 2 }]);
    expect(mergeBars(own, fetched, false)).toEqual([own[0], ...fetched.slice(0, 3), { ...joined, c: 1.9 }]);
    // A newer own bar stays, and nothing fetched changes nothing.
    expect(mergeBars([...own, bar(5 * H, 3)], fetched).at(-1)).toEqual(bar(5 * H, 3));
    expect(mergeBars(own, [])).toEqual(own);
    expect(own[2].c).toBe(2);
  });

  it('of all timeframes are made again after a repair, without a hole in the minutes', () => {
    const minutes = Array.from({ length: 30 }, (_, i) => bar(T0 - T0 % H + i * MIN, 1 + i / 100));
    const hours = Array.from({ length: 300 }, (_, i) => bar(T0 - (T0 % H) - (299 - i) * H, 1 + i / 1000));
    const s = buildSeries(hours.slice(0, 296), minutes.map((m) => ({ ...m, t: m.t - 5 * H })));
    const r = repairSeries(s, hours.slice(295), minutes);
    expect(r).toEqual(buildSeries(mergeBars(hours.slice(0, 296), hours.slice(295)), minutes));
    expect(r.H1).toHaveLength(300);
    expect(r.M1[0].t).toBe(minutes[0].t);
    // No minutes came back: those in use stay.
    expect(repairSeries(s, hours.slice(295), []).M1).toEqual(s.M1);
  });

  it('never grow without end', () => {
    const s = buildSeries([], []);
    for (let i = 0; i < 12_500; i++) addPrice(s, T0 + i * H, 1 + (i % 10) / 100, 1);
    for (let i = 0; i < 100; i++) addPrice(s, T0 + 12_500 * H + i * MIN, 1.5, 1);
    expect(s.H1).toHaveLength(MAX_BARS.H1);
    expect(s.M1).toHaveLength(MAX_BARS.M1);
    expect(s.H1.at(-1)!.t).toBe(Math.floor((T0 + 12_500 * H + 99 * MIN) / H) * H);
    expect(s.H1.every((c, i) => !i || c.t - s.H1[i - 1].t === H)).toBe(true);
    for (const tf of ['M5', 'M15', 'H4', 'D1'] as const) expect(s[tf].length).toBeLessThanOrEqual(MAX_BARS[tf]);
  });
});

// ------------------------------------------------------------------ cTrader

/** The fake broker with bars that differ per hour and minute, and everything that can go wrong. */
class Broker extends FakeCtrader {
  offline = false;
  /** Time a connection takes to open, and when each one was asked for. */
  openMs = 0;
  asked: number[] = [];
  /** Drops the connection instead of answering this kind of request. */
  dropOn = 0;
  /** What happens to the bars of an answer. */
  edit: (bars: Candle[], period: number, symbolId: number) => Candle[] | 'error' = (b) => b;
  order: number[] = [];

  override factory = (url: string) => {
    const ws = new FakeWs(this, url);
    this.sockets.push(ws);
    this.asked.push(Date.now());
    const open = () => (this.offline ? ws.onerror?.() : ws.onopen?.());
    if (this.openMs) setTimeout(open, this.openMs);
    else queueMicrotask(open);
    return ws;
  };
  /** Three decimals, as yen pairs have no more. */
  static price(t: number, step: number): number {
    return 1.1 + (Math.floor(t / step) % 50) / 1000;
  }
  override answer(ws: FakeWs, raw: string): void {
    const msg = JSON.parse(raw) as { clientMsgId?: string; payloadType: number; payload: Record<string, unknown> };
    this.order.push(msg.payloadType);
    if (msg.payloadType === this.dropOn) return void queueMicrotask(() => ws.close());
    if (msg.payloadType !== PT.TRENDBARS_REQ) return super.answer(ws, raw);
    const { fromTimestamp: from, toTimestamp: to, period, symbolId } = msg.payload as Record<string, number>;
    const step = period === 9 ? H : MIN;
    let bars: Candle[] = [];
    for (let t = Math.ceil(from / step) * step; t < to; t += step) if (isFxOpen(t)) bars.push(bar(t, Broker.price(t, step)));
    const out = this.edit(bars, period, symbolId);
    const reply = (payloadType: number, payload: unknown) => queueMicrotask(() => ws.onmessage?.({ data: JSON.stringify({ clientMsgId: msg.clientMsgId, payloadType, payload }) }));
    if (out === 'error') return reply(PT.OA_ERROR_RES, { errorCode: 'HISTORY_FAILED', description: 'history failed' });
    bars = out;
    const n = (x: number) => Math.round(x * 100_000);
    reply(PT.TRENDBARS_RES, {
      trendbar: bars.map((c) => ({ low: n(c.l), deltaOpen: n(c.o) - n(c.l), deltaHigh: n(c.h) - n(c.l), deltaClose: n(c.c) - n(c.l), utcTimestampInMinutes: c.t / MIN, volume: c.v })),
    });
  }
  /** A price for every pair. */
  tick(bid = 1.1): void {
    INSTRUMENTS.forEach((_, i) => this.push(PT.SPOT_EVENT, { symbolId: 100 + i, bid: Math.round(bid * 100_000), ask: Math.round(bid * 100_000) + 10, timestamp: Date.now() }));
  }
  requests(type: number): number {
    return this.order.filter((t) => t === type).length;
  }
}

describe('the cTrader connection', () => {
  let logs: string[] = [];
  const tokens = (): Tokens => ({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 0 });
  const connect = (b: Broker, over: Partial<Parameters<typeof CTraderMarket.create>[0]> = {}) =>
    CTraderMarket.create({ clientId: 'id', clientSecret: 'secret', tokens: tokens(), wsFactory: b.factory, historyGapMs: 0, h1Bars: 900, m1Bars: 200, log: (m) => logs.push(m), ...over });
  const times = (m: CTraderMarket, s = 'EURUSD') => m.series(s, 'H1').slice(-6).map((c) => new Date(c.t).getUTCHours());
  let m: CTraderMarket | null = null;
  beforeEach(() => void (logs = []));
  afterEach(() => {
    m?.stop();
    m = null;
  });
  /** The same price for a long time, without a silence. */
  async function quiet(b: Broker, ms: number): Promise<void> {
    for (let t = 0; t < ms; t += MIN) {
      await vi.advanceTimersByTimeAsync(Math.min(MIN, ms - t));
      b.tick();
    }
  }
  /** Prices return after minutes of silence: the bars of that silence are fetched first. */
  async function back(b: Broker): Promise<void> {
    b.tick();
    expect(m!.isOpen()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    b.tick();
  }
  /** Every hourly bar since the prices stopped is the broker's, in every pair. */
  function complete(x: CTraderMarket, from: number): void {
    for (const { symbol } of INSTRUMENTS) {
      const bars = x.series(symbol, 'H1').filter((c) => c.t >= from);
      const last = bars.pop()!;
      expect(last.t).toBe(Math.floor(Date.now() / H) * H);
      expect(bars.map((c) => c.t)).toEqual(Array.from({ length: (last.t - from) / H }, (_, i) => from + i * H));
      for (const c of bars) expect([c.o, c.c]).toEqual([expect.closeTo(Broker.price(c.t, H), 6), expect.closeTo(Broker.price(c.t, H), 6)]);
      const all = x.series(symbol, 'H4').filter((c) => c.t > from).length;
      expect(all).toBe(buildSeries(x.series(symbol, 'H1'), []).H4.filter((c) => c.t > from).length);
    }
  }

  it('has every bar again after four hours without a connection, before anything is traded', async () => {
    const b = new Broker();
    m = await connect(b);
    expect(m.isOpen()).toBe(false); // no price yet
    expect(m.closedReason()).toContain('No new prices');
    b.tick();
    expect([m.isOpen(), m.closedReason(), m.lastPrice]).toEqual([true, null, T0]);
    await quiet(b, 2 * MIN);
    b.offline = true;
    b.last.close();
    await vi.advanceTimersByTimeAsync(1);
    expect([m.isOpen(), m.online]).toEqual([false, false]);
    expect(m.closedReason()).toContain('No connection with cTrader');
    await vi.advanceTimersByTimeAsync(4 * H);
    expect(times(m).at(-1)).toBe(10);
    b.offline = false;
    b.order = [];
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect([m.online, m.error, m.isOpen()]).toEqual([true, '', false]);
    // First the missed bars, then new prices.
    expect(b.order.lastIndexOf(PT.TRENDBARS_REQ)).toBeLessThan(b.order.indexOf(PT.SUBSCRIBE_SPOTS_REQ));
    expect(b.requests(PT.SUBSCRIBE_SPOTS_REQ)).toBe(1);
    b.tick(1.2);
    expect([m.isOpen(), m.closedReason()]).toEqual([true, null]);
    expect(times(m)).toEqual([9, 10, 11, 12, 13, 14]);
    complete(m, Date.UTC(2026, 10, 25, 10));
    expect(m.series('EURUSD', 'H1').at(-1)).toMatchObject({ c: 1.2, h: 1.2 });
    expect(logs.filter((l) => l.includes('are in'))).toHaveLength(1);
  });

  it('also repairs the bars after a silence on a connection that stayed', async () => {
    const b = new Broker();
    const going = connect(b, { historyGapMs: 100 });
    await vi.advanceTimersByTimeAsync(MIN);
    m = await going;
    b.tick();
    await vi.advanceTimersByTimeAsync(3 * H);
    expect([m.online, m.isOpen()]).toEqual([true, false]);
    expect(m.closedReason()).toContain('No new prices');
    const sockets = b.sockets.length;
    b.tick(1.15);
    // Prices are back, the missed bars are not: nothing is traded yet.
    expect(m.isOpen()).toBe(false);
    expect(m.closedReason()).toContain('are being fetched');
    expect(times(m)).toEqual([6, 7, 8, 9, 10, 13]);
    await vi.advanceTimersByTimeAsync(1000);
    b.tick(1.17); // newer than the first pairs that were fetched, older than the last ones
    expect(m.isOpen()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect([m.isOpen(), m.closedReason(), b.sockets.length]).toEqual([true, null, sockets]);
    expect(times(m)).toEqual([8, 9, 10, 11, 12, 13]);
    complete(m, Date.UTC(2026, 10, 25, 10));
    expect(m.series('EURUSD', 'H1').at(-1)).toMatchObject({ c: 1.17, h: 1.17 });
    const last = INSTRUMENTS.at(-1)!.symbol;
    expect(m.series(last, 'H1').at(-1)).toMatchObject({ c: expect.closeTo(Broker.price(Date.now(), H), 6), h: 1.17 });
  });

  it('goes on after the weekend, also when a last price made a bar that the broker does not have', async () => {
    vi.setSystemTime(Date.UTC(2026, 10, 27, 21, 59)); // Friday: the market closes at 22:00 UTC
    const b = new Broker();
    m = await connect(b);
    b.tick();
    expect(m.isOpen()).toBe(true);
    await vi.advanceTimersByTimeAsync(MIN + 1000);
    b.tick(1.105); // just after the close
    expect(times(m).at(-1)).toBe(22);
    expect([m.isOpen(), m.closedReason()]).toEqual([false, null]);
    await vi.advanceTimersByTimeAsync(24 * H);
    // No prices for a day, and that is as it should be: the market is simply closed.
    expect([new Date().getUTCDay(), m.isOpen(), m.closedReason()]).toEqual([6, false, null]);
    await vi.advanceTimersByTimeAsync(24 * H + 3000); // Sunday 22:00 UTC
    expect(new Date().getUTCDay()).toBe(0);
    await back(b);
    expect([m.isOpen(), m.closedReason(), b.sockets.length]).toEqual([true, null, 1]);
    expect(m.series('EURUSD', 'H1').at(-1)!.t).toBe(Date.UTC(2026, 10, 29, 22));
  });

  it('asks for nothing again while prices keep coming, however little they change', async () => {
    const b = new Broker();
    m = await connect(b);
    b.tick();
    b.order = [];
    await quiet(b, 3 * H);
    expect([m.isOpen(), b.requests(PT.TRENDBARS_REQ), b.sockets.length]).toEqual([true, 0, 1]);
  });

  const broken: [string, (b: Broker) => void][] = [
    ['an error', (b) => void (b.edit = () => 'error')],
    ['nothing', (b) => void (b.edit = () => [])],
    ['only the newest bars', (b) => void (b.edit = (bars) => bars.slice(-2))],
    ['nothing for one pair', (b) => void (b.edit = (bars, _p, id) => (id === 115 ? [] : bars))],
  ];
  it.each(broken)('does not trade, and keeps trying, when the missed bars come back as: %s', async (_name, breakIt) => {
    const b = new Broker();
    m = await connect(b);
    b.tick();
    const before = JSON.stringify(m.series('EURUSD', 'H1'));
    b.last.close();
    await vi.advanceTimersByTimeAsync(1);
    vi.setSystemTime(T0 + 4 * H);
    breakIt(b);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect([m.isOpen(), m.online]).toEqual([false, false]);
    expect(b.requests(PT.SUBSCRIBE_SPOTS_REQ)).toBe(1); // only the one of the start: no new prices were asked for
    expect(JSON.stringify(m.series('EURUSD', 'H1'))).toBe(before);
    expect(m.error).not.toBe('');
    // It tried about every five minutes, not all the time.
    expect(b.sockets.length).toBeGreaterThan(6);
    expect(b.sockets.length).toBeLessThan(16);
    b.edit = (x) => x;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    b.tick();
    expect([m.isOpen(), m.error]).toEqual([true, '']);
    complete(m, Date.UTC(2026, 10, 25, 10));
  });

  it('connects again when the bars after a silence can not be fetched', async () => {
    const b = new Broker();
    m = await connect(b);
    b.tick();
    await vi.advanceTimersByTimeAsync(3 * H);
    b.edit = () => 'error';
    b.tick();
    await vi.advanceTimersByTimeAsync(1000);
    expect([m.isOpen(), m.online]).toEqual([false, false]);
    b.edit = (x) => x;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(m.online).toBe(true);
    await back(b);
    expect(m.isOpen()).toBe(true);
    complete(m, Date.UTC(2026, 10, 25, 10));
  });

  it('makes one new connection, also when it drops during sign-in or while the bars come in', async () => {
    for (const type of [PT.APP_AUTH_REQ, PT.ACCOUNT_AUTH_REQ, PT.TRENDBARS_REQ, PT.SUBSCRIBE_SPOTS_REQ]) {
      vi.setSystemTime(T0);
      const b = new Broker();
      m = await connect(b);
      b.tick();
      b.last.close();
      b.dropOn = type;
      // Attempts after 2, 4, 8, 16 and 32 seconds: one at a time, and each one twice as late.
      await vi.advanceTimersByTimeAsync(63_000);
      expect([type, b.asked.map((t) => (t - T0) / 1000)]).toEqual([type, [0, 2, 6, 14, 30, 62]]);
      expect(b.sockets.filter((s) => !s.closed)).toEqual([]);
      b.dropOn = 0;
      await vi.advanceTimersByTimeAsync(10 * MIN);
      expect(b.sockets.filter((s) => !s.closed)).toHaveLength(1);
      await back(b);
      expect(m.isOpen()).toBe(true);
      m.stop();
    }
  });

  it('leaves no connection behind when the start fails, whatever goes wrong', async () => {
    const wrong: [string, (b: Broker) => void][] = [
      ['symbols', (b) => void (b.symbolNames = b.symbolNames.slice(1))],
      ['history', (b) => void (b.edit = () => 'error')],
      ['too little history', (b) => void (b.edit = (x) => x.slice(-3))],
      ['dropped', (b) => void (b.dropOn = PT.TRENDBARS_REQ)],
      ['dropped at the end', (b) => void (b.dropOn = PT.SUBSCRIBE_SPOTS_REQ)],
      ['sign-in', (b) => void (b.failAppAuth = true)],
    ];
    for (const [name, breakIt] of wrong) {
      const b = new Broker();
      breakIt(b);
      await expect(connect(b), name).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(H);
      expect([name, b.sockets.length, b.sockets.filter((s) => !s.closed).length]).toEqual([name, 1, 0]);
    }
  });

  it('stays away after it was stopped, also when that happens during a new connection', async () => {
    const b = new Broker();
    m = await connect(b);
    b.last.close();
    await vi.advanceTimersByTimeAsync(1);
    m.stop();
    await vi.advanceTimersByTimeAsync(H);
    expect(b.sockets).toHaveLength(1);
    const other = new Broker();
    const going = connect(other, { historyGapMs: 100 });
    await vi.advanceTimersByTimeAsync(MIN);
    m = await going;
    other.last.close();
    await vi.advanceTimersByTimeAsync(2500); // it is fetching the missed bars
    expect(other.sockets).toHaveLength(2);
    m.stop();
    await vi.advanceTimersByTimeAsync(H);
    expect(other.sockets).toHaveLength(2);
    expect(other.sockets.every((s) => s.closed)).toBe(true);
    // Stopped while the new connection is being opened: there is nothing to close at that moment.
    const slow = new Broker();
    m = await connect(slow);
    slow.openMs = 1000;
    slow.last.close();
    await vi.advanceTimersByTimeAsync(2500);
    expect(slow.sockets).toHaveLength(2);
    m.stop();
    await vi.advanceTimersByTimeAsync(H);
    expect([slow.sockets.length, slow.sockets.every((s) => s.closed), m.online]).toEqual([2, true, false]);
  });

  it('has complete bars when an hour ends while the history is loaded at the start', async () => {
    vi.setSystemTime(Date.UTC(2026, 10, 25, 10, 59, 50));
    const b = new Broker();
    // A bar that is still being made has another close than in the end.
    b.edit = (bars, period) => (period === 9 && Math.floor(Date.now() / H) * H === bars.at(-1)?.t ? [...bars.slice(0, -1), { ...bars.at(-1)!, c: bars.at(-1)!.l }] : bars);
    const going = connect(b, { historyGapMs: 250 });
    await vi.advanceTimersByTimeAsync(MIN);
    m = await going;
    b.tick();
    expect(new Date().getUTCHours()).toBe(11);
    complete(m, Date.UTC(2026, 10, 25, 9));
    expect(m.isOpen()).toBe(true);
  });

  it('keeps history requests apart, also when two loads run at once', async () => {
    const at: number[] = [];
    const spaced = new Broker();
    const going = connect(spaced, { historyGapMs: 250 });
    await vi.advanceTimersByTimeAsync(5 * MIN);
    m = await going;
    spaced.answer = (ws, raw) => {
      if (raw.includes(`"payloadType":${PT.TRENDBARS_REQ}`)) at.push(Date.now());
      Broker.prototype.answer.call(spaced, ws, raw);
    };
    spaced.tick();
    await vi.advanceTimersByTimeAsync(3 * MIN);
    const research = m.loadResearch(3000);
    await vi.advanceTimersByTimeAsync(1000);
    spaced.tick(); // after this silence the bars are fetched again at the same time
    expect(m.closedReason()).toContain('are being fetched');
    await quiet(spaced, 2 * MIN);
    expect([await research, m.isOpen()]).toEqual([3000, true]);
    expect(at.length).toBeGreaterThan(100);
    expect(Math.min(...at.slice(1).map((t, i) => t - at[i]))).toBe(250);
  });

  it('refuses history that can not be right, at the start and for the lab', async () => {
    const day = 24 * H;
    const hole = (from: number, to: number) => (bars: Candle[], period: number) => (period === 9 ? bars.filter((c) => c.t < T0 - from * day || c.t > T0 - to * day) : bars);
    const bad: [string, Broker['edit'], string][] = [
      ['a hole of a week', hole(17, 10), 'no bars between'],
      ['old bars', hole(8, 0), 'the newest bar is old'],
      ['a price ten times too high', (bars, p) => (p === 9 ? bars.map((c, i) => (i === bars.length - 4 ? bar(c.t, 11) : c)) : bars), 'the price jumps'],
      ['bars off the hour', (bars, p) => (p === 9 ? bars.map((c) => ({ ...c, t: c.t + 30 * MIN })) : bars), 'grid'],
    ];
    for (const [name, edit, why] of bad) {
      const b = new Broker();
      b.edit = edit;
      await expect(connect(b), name).rejects.toThrow(why);
    }
    // An old hole does not stop the bot, but that history is not used to choose strategies on.
    const b = new Broker();
    b.edit = hole(100, 65);
    m = await connect(b, { h1Bars: 5000 });
    await expect(m.loadResearch(5000)).rejects.toThrow(/research history of \w+ can't be used: no bars between/);
    expect([m.researchReady, Object.keys(m.research)]).toEqual([false, []]);
    b.edit = (x) => x;
    expect(await m.loadResearch(5000)).toBe(5000);
    const good = JSON.stringify(m.research.EURUSD);
    // Later bad answers leave the good history in use, for every pair.
    b.edit = (bars, p, id) => (id === 115 ? hole(100, 65)(bars, p) : bars.map((c) => ({ ...c, v: 99 })));
    await expect(m.loadResearch(5000)).rejects.toThrow("can't be used");
    b.edit = (bars, p) => (p === 9 ? bars.filter((_, i) => i % 5) : bars);
    await expect(m.loadResearch(5000)).rejects.toThrow('20% of the bars in market hours are missing');
    expect([m.researchReady, JSON.stringify(m.research.EURUSD) === good]).toEqual([true, true]);
  });
});

// ------------------------------------------------------------------ OANDA

describe('the OANDA prices', () => {
  it('are complete again after a time without answers, before anything is traded', async () => {
    let down = false;
    let bars: 'ok' | 'error' | 'late' = 'ok';
    let bid = 1.1;
    const asked: string[] = [];
    const client = {
      candles: async (instrument: string, g: 'H1' | 'M1', count: number) => {
        asked.push(`${instrument} ${g}`);
        if (bars === 'error') throw new Error('HTTP 500');
        const step = g === 'H1' ? H : MIN;
        const end = Math.floor(Date.now() / step) * step;
        return Array.from({ length: bars === 'late' ? 1 : count }, (_, i, a = bars === 'late' ? 1 : count) => bar(end - (a - 1 - i) * step, Broker.price(end - (a - 1 - i) * step, step)));
      },
      pricing: async (_a: string, list: string[]) => {
        if (down) throw new Error('Cannot reach OANDA');
        return { prices: list.map((instrument) => ({ instrument, time: String(Date.now() / 1000), tradeable: true, bids: [{ price: String(bid) }], asks: [{ price: String(bid + 0.0001) }] })) };
      },
    } as unknown as OandaClient;
    const logs: string[] = [];
    const m = await OandaMarket.create(client, 'a', (x) => logs.push(x), 400, 60);
    m.start(1000);
    await vi.advanceTimersByTimeAsync(2000);
    expect([m.isOpen(), m.online, m.closedReason()]).toEqual([true, true, null]);
    asked.length = 0;
    down = true;
    await vi.advanceTimersByTimeAsync(4 * H);
    expect([m.isOpen(), m.online, asked.length]).toEqual([false, false, 0]);
    expect(m.closedReason()).toContain('No connection with OANDA');
    for (const wrong of ['error', 'late'] as const) {
      down = false;
      bars = wrong;
      asked.length = 0;
      await vi.advanceTimersByTimeAsync(5 * MIN);
      expect([m.isOpen(), m.online]).toEqual([false, true]);
      expect(m.closedReason()).toContain('are being fetched');
      expect(asked.length).toBeLessThanOrEqual(6); // once a minute, not once a second
    }
    bars = 'ok';
    bid = 1.2;
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect([m.isOpen(), m.closedReason()]).toEqual([true, null]);
    const hours = m.series('EURUSD', 'H1').slice(-6);
    expect(hours.map((c) => new Date(c.t).getUTCHours())).toEqual([9, 10, 11, 12, 13, 14]);
    for (const c of hours.slice(1, -1)) expect(c.c).toBeCloseTo(Broker.price(c.t, H), 6);
    expect(hours.at(-1)!.c).toBe(1.2);
    expect(logs.filter((l) => l.includes('are in'))).toHaveLength(1);
    m.stop();
  });
});

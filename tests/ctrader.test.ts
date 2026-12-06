import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CTraderClient,
  CTraderError,
  CTraderMarket,
  MAY_SEND,
  normalizeBrokerSymbol,
  PT,
  resolveCtraderUrl,
  trendbarToCandle,
  type Tokens,
  type WsLike,
} from '../bot/ctrader';
import { INSTRUMENTS } from '../src/core/instruments';
import { FakeCtrader, FakeWs } from './fakeCtrader';

const MIN = 60_000;

const tokens = (): Tokens => ({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 0 });
let markets: CTraderMarket[] = [];
afterEach(() => {
  for (const m of markets) m.stop();
  markets = [];
});

async function connect(fake: FakeCtrader, extra: Partial<Parameters<typeof CTraderMarket.create>[0]> = {}) {
  const m = await CTraderMarket.create({
    clientId: 'id',
    clientSecret: 'secret',
    tokens: tokens(),
    url: 'ws://127.0.0.1:1',
    wsFactory: fake.factory,
    h1Bars: 400,
    m1Bars: 200,
    historyGapMs: 0,
    ...extra,
  });
  markets.push(m);
  return m;
}

describe('cTrader helpers', () => {
  it('refuses live endpoints and plain remote ws', () => {
    expect(resolveCtraderUrl()).toBe('wss://demo.ctraderapi.com:5036');
    expect(() => resolveCtraderUrl('wss://live.ctraderapi.com:5036')).toThrow(CTraderError);
    expect(() => resolveCtraderUrl('ws://example.com:5036')).toThrow(CTraderError);
    expect(resolveCtraderUrl('ws://127.0.0.1:9999')).toBe('ws://127.0.0.1:9999');
  });

  it('connects only to the demo address, or to one on this computer for tests: any other address is refused before it is used', () => {
    for (const ok of [undefined, '', 'wss://demo.ctraderapi.com:5036', ' wss://demo.ctraderapi.com:5035 ', 'wss://DEMO.ctraderapi.com:5036', 'ws://localhost:1', 'ws://[::1]:1', 'wss://127.0.0.1:9']) {
      expect(() => resolveCtraderUrl(ok)).not.toThrow();
    }
    const refused = [
      'wss://live.ctraderapi.com:5036',
      'wss://LIVE.ctraderapi.com:5036',
      'wss://live-uk.ctraderapi.com:5036',
      'wss://live1.example.com:5036',
      'wss://demo.ctraderapi.com.example.com:5036',
      'wss://demo.ctraderapi.com@example.com:5036',
      'wss://xdemo.ctraderapi.com:5036',
      'wss://ctraderapi.com:5036',
      'wss://example.com:5036',
      'wss://203.0.113.7:5036',
      'ws://demo.ctraderapi.com:5036',
      'https://demo.ctraderapi.com',
      'demo.ctraderapi.com:5036',
      'not an address',
    ];
    for (const url of refused) {
      let e: unknown = null;
      try {
        resolveCtraderUrl(url);
      } catch (x) {
        e = x;
      }
      expect([url, e instanceof CTraderError && ['LIVE_REFUSED', 'BAD_URL'].includes(e.code)]).toEqual([url, true]);
    }
  });

  it('can not be made to send more while it runs: the list of what it may send can not be changed', async () => {
    expect(Object.isFrozen(MAY_SEND)).toBe(true);
    expect(() => (MAY_SEND as number[]).push(2106)).toThrow();
    const fake = new FakeCtrader();
    const c = new CTraderClient('ws://127.0.0.1:1', fake.factory);
    await c.connect();
    const sent = fake.received.length;
    await expect(c.request(2106, { ctidTraderAccountId: 1 })).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
    expect(fake.received.length).toBe(sent);
    c.close();
  });

  it('maps broker symbol names to NEONFX pairs', () => {
    expect(normalizeBrokerSymbol('EURUSD')).toBe('EURUSD');
    expect(normalizeBrokerSymbol('EURUSD.r')).toBe('EURUSD');
    expect(normalizeBrokerSymbol('EUR/USD')).toBe('EURUSD');
    expect(normalizeBrokerSymbol('GBPJPYm')).toBe('GBPJPY');
    expect(normalizeBrokerSymbol('XAUUSD')).toBeNull();
    expect(normalizeBrokerSymbol('EURUSD_MINI_CONTRACT')).toBeNull();
  });

  it('rebuilds OHLC from relative trendbars', () => {
    const c = trendbarToCandle({ low: 108_512, deltaOpen: 10, deltaHigh: 40, deltaClose: 25, utcTimestampInMinutes: 29_000_000, volume: 12 }, 5)!;
    expect(c).toEqual({ t: 29_000_000 * MIN, o: 1.08522, h: 1.08552, l: 1.08512, c: 1.08537, v: 12 });
    const j = trendbarToCandle({ low: 15_012_300, deltaOpen: 0, deltaHigh: 5000, deltaClose: 2000, utcTimestampInMinutes: 1 }, 3)!;
    expect(j.l).toBe(150.123);
    expect(j.h).toBe(150.173);
  });

  it('matches responses to requests and surfaces cTrader errors', async () => {
    const fake = new FakeCtrader();
    const c = new CTraderClient('ws://127.0.0.1:1', fake.factory);
    await c.connect();
    await expect(c.request(PT.APP_AUTH_REQ, { clientId: 'id', clientSecret: 'nope' })).rejects.toMatchObject({ code: 'CH_CLIENT_AUTH_FAILURE' });
    await expect(c.request(PT.APP_AUTH_REQ, { clientId: 'id', clientSecret: 'secret' })).resolves.toEqual({});
    c.close();
  });

  it('never sends an order, a close, a cancel or a stop change, whatever it is asked: those never leave this computer', async () => {
    const fake = new FakeCtrader();
    const c = new CTraderClient('ws://127.0.0.1:1', fake.factory);
    await c.connect();
    const sent = fake.received.length;
    // ProtoOANewOrderReq, ProtoOACancelOrderReq, ProtoOAAmendOrderReq, ProtoOAAmendPositionSLTPReq, ProtoOAClosePositionReq, and one that does not exist.
    for (const order of [2106, 2108, 2109, 2110, 2111, 2999]) {
      await expect(c.request(order, { ctidTraderAccountId: 1, symbolId: 1, orderType: 1, tradeSide: 1, volume: 100_000 })).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
    }
    expect(fake.received.length).toBe(sent);
    c.close();
    // Only what logs in and asks for accounts, symbols, prices and bars.
    expect([...MAY_SEND].sort()).toEqual([PT.HEARTBEAT, PT.APP_AUTH_REQ, PT.ACCOUNT_AUTH_REQ, PT.SYMBOLS_LIST_REQ, PT.SYMBOL_BY_ID_REQ, PT.SUBSCRIBE_SPOTS_REQ, PT.TRENDBARS_REQ, PT.ACCOUNT_LIST_REQ, PT.REFRESH_TOKEN_REQ].sort());
  });
});

describe('CTraderMarket', () => {
  it('authorizes the demo account, loads history for all 16 pairs and streams prices', async () => {
    const fake = new FakeCtrader();
    const m = await connect(fake);
    expect(m.accountLabel).toBe('DemoBroker 5550001');
    for (const inst of INSTRUMENTS) {
      expect(m.series(inst.symbol, 'H1').length).toBe(400);
      expect(m.series(inst.symbol, 'M1').length).toBe(200);
      expect(m.series(inst.symbol, 'H4').length).toBeGreaterThan(50);
    }
    const order = fake.received.map((r) => r.payloadType).filter((t) => t !== PT.TRENDBARS_REQ);
    expect(order).toEqual([PT.APP_AUTH_REQ, PT.ACCOUNT_LIST_REQ, PT.ACCOUNT_AUTH_REQ, PT.SYMBOLS_LIST_REQ, PT.SYMBOL_BY_ID_REQ, PT.SUBSCRIBE_SPOTS_REQ]);
    const sub = fake.received.find((r) => r.payloadType === PT.SUBSCRIBE_SPOTS_REQ)!;
    expect((sub.payload.symbolId as number[]).length).toBe(16);
    expect(sub.payload.symbolId).not.toContain(999);

    // Spot: EURUSD is symbolId 100. Bid only, then ask only: the other side is kept.
    fake.push(PT.SPOT_EVENT, { ctidTraderAccountId: 777, symbolId: 100, bid: 108_500, ask: 108_507, timestamp: Date.now() });
    expect(m.quote('EURUSD')).toMatchObject({ bid: 1.085, ask: 1.08507, spread: 0.7 });
    fake.push(PT.SPOT_EVENT, { ctidTraderAccountId: 777, symbolId: 100, bid: 108_503 });
    expect(m.quote('EURUSD')).toMatchObject({ bid: 1.08503, ask: 1.08507 });
    // A crossed quote (bid above ask) is ignored.
    fake.push(PT.SPOT_EVENT, { ctidTraderAccountId: 777, symbolId: 100, bid: 108_600 });
    expect(m.quote('EURUSD')).toMatchObject({ bid: 1.08503, ask: 1.08507 });
    let steps = 0;
    m.advanceTo(Date.now(), () => steps++);
    m.advanceTo(Date.now(), () => steps++);
    expect(steps).toBe(1);
    expect(m.mid('EURUSD')).toBeCloseTo((1.08503 + 1.08507) / 2, 6);
  });

  it('loads a long research history for the lab without touching the live series', async () => {
    const fake = new FakeCtrader();
    const m = await connect(fake);
    expect(m.researchReady).toBe(false);
    const bars = await m.loadResearch(4000);
    expect(bars).toBe(4000);
    expect(m.researchReady).toBe(true);
    for (const inst of INSTRUMENTS) {
      expect(m.research[inst.symbol]).toHaveLength(4000);
      expect(m.series(inst.symbol, 'H1').length).toBe(400); // live history unchanged
    }
    const r = m.research.EURUSD;
    for (let i = 1; i < r.length; i++) expect(r[i].t).toBeGreaterThan(r[i - 1].t);
    // Too little history is refused, and what was loaded before stays.
    await expect(m.loadResearch(2000)).rejects.toMatchObject({ code: 'SHORT_HISTORY' });
    expect(m.research.EURUSD).toHaveLength(4000);
  }, 20_000);

  it('only uses demo accounts', async () => {
    const fake = new FakeCtrader();
    fake.accounts = [{ ctidTraderAccountId: 1, isLive: true, traderLogin: 1 }];
    await expect(connect(fake)).rejects.toMatchObject({ code: 'NO_DEMO_ACCOUNT' });
    const mixed = new FakeCtrader();
    mixed.accounts = [
      { ctidTraderAccountId: 1, isLive: true, traderLogin: 111 },
      { ctidTraderAccountId: 2, isLive: false, traderLogin: 222, brokerTitleShort: 'B' },
    ];
    const m = await connect(mixed);
    expect(m.accountLabel).toBe('B 222');
    await expect(connect(new FakeCtrader(), { account: '999' })).rejects.toMatchObject({ code: 'NO_DEMO_ACCOUNT' });
  });

  it('only uses an account that cTrader says is demo: one whose kind it does not say is refused, also by name, and so is an answer for another account', async () => {
    const unsaid: Record<string, unknown>[] = [{}, { isLive: null }, { isLive: 'false' }, { isLive: 0 }];
    for (const kind of unsaid) {
      const fake = new FakeCtrader();
      fake.accounts = [{ ctidTraderAccountId: 1, traderLogin: 111, ...kind }];
      await expect(connect(fake)).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT_KIND' });
      const named = new FakeCtrader();
      named.accounts = fake.accounts;
      await expect(connect(named, { account: '111' })).rejects.toMatchObject({ code: 'UNKNOWN_ACCOUNT_KIND' });
    }
    // Next to one that cTrader says is demo, that one is used.
    const mixed = new FakeCtrader();
    mixed.accounts = [{ ctidTraderAccountId: 1, traderLogin: 111 }, { ctidTraderAccountId: 2, isLive: false, traderLogin: 222, brokerTitleShort: 'B' }];
    const m = await connect(mixed);
    expect([m.accountLabel, m.demo]).toEqual(['B 222', true]);
    m.stop();
    // The authorisation is answered for another account than the one that was asked for.
    const other = new FakeCtrader();
    other.authAs = 778;
    await expect(connect(other)).rejects.toMatchObject({ code: 'ACCOUNT_MISMATCH' });
  });

  it('refreshes an expired access token and stores the new pair', async () => {
    const fake = new FakeCtrader();
    fake.validAccess = 'access-2'; // access-1 has expired on the server
    const saved: Tokens[] = [];
    const m = await connect(fake, { saveTokens: (t) => saved.push({ ...t }) });
    expect(m.accountLabel).toBe('DemoBroker 5550001');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2' });
    expect(saved[0].expiresAt).toBeGreaterThan(Date.now() + 29 * 86_400_000);
  });

  it('fails clearly when the broker misses a pair', async () => {
    const fake = new FakeCtrader();
    fake.symbolNames = fake.symbolNames.map((n) => (n.startsWith('AUDNZD') ? 'AUDCAD' : n));
    await expect(connect(fake)).rejects.toMatchObject({ code: 'MISSING_SYMBOLS' });
  });

  it('reconnects after the connection drops and resubscribes', async () => {
    const fake = new FakeCtrader();
    const m = await connect(fake);
    const before = fake.sockets.length;
    fake.last.close();
    await new Promise((r) => setTimeout(r, 2300));
    expect(fake.sockets.length).toBe(before + 1);
    const subs = fake.received.filter((r) => r.payloadType === PT.SUBSCRIBE_SPOTS_REQ);
    expect(subs.length).toBe(2);
    fake.push(PT.SPOT_EVENT, { symbolId: 101, bid: 127_000, ask: 127_009, timestamp: Date.now() });
    expect(m.quote('GBPUSD')?.bid).toBe(1.27);
    expect(m.error).toBe('');
  }, 10_000);
});

describe('a cTrader session that may not be used: nothing leaves the bot, and it is never opened again by itself', () => {
  const DAY = 86_400_000;
  /** A pair that is renewed `after` ms after the session is made (see scheduleRefresh). */
  const renewedAfter = (after: number): Tokens => ({ accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: Date.now() + 3 * DAY + after });
  /** The made-up broker, with what each connection got. While `hold` is set, a new connection only opens when the test says so. */
  function broker() {
    const fake = new FakeCtrader();
    const sent = new Map<FakeWs, number[]>();
    const b = {
      fake,
      sent,
      hold: false,
      opening: [] as FakeWs[],
      /** Everything that was sent, on every connection. */
      all: () => [...sent.values()].flat(),
      /** What a connection got, apart from history and heartbeats. */
      asked: (ws: FakeWs) => sent.get(ws)!.filter((t) => t !== PT.TRENDBARS_REQ && t !== PT.HEARTBEAT),
      factory: (url: string): WsLike => {
        const ws = new FakeWs(fake, url);
        fake.sockets.push(ws);
        const types: number[] = [];
        sent.set(ws, types);
        const send = ws.send.bind(ws);
        ws.send = (data: string) => {
          types.push((JSON.parse(data) as { payloadType: number }).payloadType);
          send(data);
        };
        if (b.hold) b.opening.push(ws);
        else queueMicrotask(() => ws.onopen?.());
        return ws;
      },
    };
    return b;
  }
  const SESSION = [PT.APP_AUTH_REQ, PT.ACCOUNT_LIST_REQ, PT.ACCOUNT_AUTH_REQ, PT.SUBSCRIBE_SPOTS_REQ];
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
  afterEach(() => {
    for (const m of markets) m.stop();
    markets = [];
    vi.useRealTimers();
  });

  it('when it may not be used before it is made: no connection is opened and nothing is sent', async () => {
    const b = broker();
    await expect(connect(b.fake, { wsFactory: b.factory, may: () => 'another bot may use the data folder' })).rejects.toMatchObject({ code: 'NOT_NOW' });
    expect([b.fake.sockets.length, b.all()]).toEqual([0, []]);
  });

  it('a renewal that was planned asks first: when the folder is not provably its own at that moment, nothing is sent, no pair is kept, and the session is closed', async () => {
    const b = broker();
    let no = '';
    const saved: Tokens[] = [];
    const m = await connect(b.fake, { wsFactory: b.factory, tokens: renewedAfter(65_000), may: () => no, saveTokens: (t) => saved.push(t) });
    await vi.advanceTimersByTimeAsync(61_000); // heartbeats until then, while it may
    const before = b.all().length;
    // Nobody tells the session: only the renewal itself, at 65 s, asks (the next heartbeat is at 70 s).
    no = "this bot can't check now that it still owns its data folder";
    await vi.advanceTimersByTimeAsync(5_000);
    expect([b.all().length - before, saved, m.suspended, m.online, b.fake.last.closed]).toEqual([0, [], true, false, true]);
    expect(m.error).toBe(`cTrader session closed: ${no}`);
    // Never again by itself: no reconnect, no renewal, no heartbeat.
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect([b.fake.sockets.length, b.all().length - before, saved]).toEqual([1, 0, []]);
    expect(b.fake.received.some((r) => r.payloadType === PT.REFRESH_TOKEN_REQ)).toBe(false);
  });

  it('a heartbeat asks first as well: when the answer is no, it is not sent, nothing breaks, and the session is closed', async () => {
    const b = broker();
    let no = '';
    const m = await connect(b.fake, { wsFactory: b.factory, may: () => no });
    await vi.advanceTimersByTimeAsync(10_500);
    expect(b.sent.get(b.fake.last)!.filter((t) => t === PT.HEARTBEAT)).toHaveLength(1);
    const before = b.all().length;
    no = 'another bot has taken over this data folder';
    await vi.advanceTimersByTimeAsync(10_000);
    expect([b.all().length - before, m.suspended, b.fake.last.closed]).toEqual([0, true, true]);
  });

  it('pause closes the session at once: the connection ends, a renewal or reconnect that was planned never comes, and nothing more is sent', async () => {
    const b = broker();
    const saved: Tokens[] = [];
    const m = await connect(b.fake, { wsFactory: b.factory, tokens: renewedAfter(1000), saveTokens: (t) => saved.push(t) });
    const before = b.all().length;
    m.pause('test');
    expect([b.fake.last.closed, m.online, m.suspended, m.isOpen()]).toEqual([true, false, true, false]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([b.fake.sockets.length, b.all().length - before, saved]).toEqual([1, 0, []]);
    // Stopped is for good: no resume after it.
    m.stop();
    m.resume();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([b.fake.sockets.length, b.all().length - before, m.suspended]).toEqual([1, 0, false]);
  });

  it('a renewal that was planned before and comes anyway after the session was closed asks nothing', async () => {
    const b = broker();
    const saved: Tokens[] = [];
    const planned: (() => void)[] = [];
    const later = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((f: () => void, ms?: number) => {
      if (String(f).includes('refreshTokens')) planned.push(f);
      return later(f, ms);
    }) as typeof setTimeout);
    try {
      const m = await connect(b.fake, { wsFactory: b.factory, tokens: renewedAfter(1000), saveTokens: (t) => saved.push(t) });
      expect(planned).toHaveLength(1);
      const before = b.all().length;
      m.pause('test');
      planned[0](); // as if it had not been cancelled
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect([b.fake.sockets.length, b.all().length - before, saved, planned.length]).toEqual([1, 0, [], 1]);
    } finally {
      spy.mockRestore();
    }
  });

  it('a load of history that is under way when the session is closed fails, and starts nothing: no connection, no renewal, no pair kept', async () => {
    const b = broker();
    const saved: Tokens[] = [];
    const m = await connect(b.fake, { wsFactory: b.factory, tokens: renewedAfter(1000), saveTokens: (t) => saved.push(t) });
    // From here on the broker does not answer requests for history: the first one stays under way.
    const answer = b.fake.answer.bind(b.fake);
    b.fake.answer = (ws, raw) => ((JSON.parse(raw) as { payloadType: number }).payloadType === PT.TRENDBARS_REQ ? undefined : answer(ws, raw));
    const load = m.loadResearch(3000).then(
      () => 'loaded',
      (e: CTraderError) => e.code,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(b.sent.get(b.fake.last)!.at(-1)).toBe(PT.TRENDBARS_REQ);
    const before = b.all().length;
    m.pause('test');
    expect(await load).toBe('DISCONNECTED');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([b.fake.sockets.length, b.all().length - before, saved, m.suspended]).toEqual([1, 0, [], true]);
    // Asked again while it is closed: it says so, and asks nothing.
    await expect(m.loadResearch(3000)).rejects.toMatchObject({ code: 'CLOSED' });
    expect(b.all().length - before).toBe(0);
  });

  it('what comes in on a connection after it was closed is not used', async () => {
    const b = broker();
    const m = await connect(b.fake, { wsFactory: b.factory });
    const old = b.fake.last;
    b.fake.push(PT.SPOT_EVENT, { symbolId: 100, bid: 108_500, ask: 108_507, timestamp: Date.now() });
    expect(m.quote('EURUSD')?.bid).toBe(1.085);
    m.pause('test');
    old.onmessage?.({ data: JSON.stringify({ payloadType: PT.SPOT_EVENT, payload: { symbolId: 100, bid: 109_000, ask: 109_007, timestamp: Date.now() } }) });
    old.onmessage?.({ data: JSON.stringify({ payloadType: PT.TOKEN_INVALIDATED_EVENT, payload: { reason: 'late' } }) });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([m.quote('EURUSD')?.bid, m.error, b.fake.sockets.length]).toEqual([1.085, 'cTrader session closed: test', 1]);
  });

  it('resume makes a new session, with everything asked again, and none while it may not be used', async () => {
    const b = broker();
    let no = '';
    const m = await connect(b.fake, { wsFactory: b.factory, may: () => no });
    const first = b.fake.last;
    m.pause('test');
    m.resume();
    await vi.advanceTimersByTimeAsync(2100);
    const second = b.fake.last;
    expect([second === first, first.closed, b.asked(second), m.online, m.suspended, m.error]).toEqual([false, true, SESSION, true, false, '']);
    // The bars missed while it was closed are fetched before prices are asked for again.
    expect(b.sent.get(second)!.indexOf(PT.TRENDBARS_REQ)).toBeLessThan(b.sent.get(second)!.indexOf(PT.SUBSCRIBE_SPOTS_REQ));
    m.pause('test');
    no = "this bot can't check now that it still owns its data folder";
    m.resume();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // The status says why: not that a connection failed.
    expect([b.fake.sockets.length, m.suspended, m.online, m.error]).toEqual([2, true, false, `cTrader session closed: ${no}`]);
  });

  it('a connection that was still being made when the session was closed is never used, also when a new session was begun before it opened', async () => {
    const b = broker();
    const m = await connect(b.fake, { wsFactory: b.factory });
    b.hold = true;
    b.fake.last.close(); // the broker drops the connection: a reconnect follows in 2 s
    await vi.advanceTimersByTimeAsync(2100);
    expect(b.opening).toHaveLength(1);
    const early = b.opening[0];
    m.pause('test');
    m.resume(); // before it is open
    b.hold = false;
    early.onopen?.();
    await vi.advanceTimersByTimeAsync(5000);
    expect([b.sent.get(early), early.closed]).toEqual([[], true]);
    const fresh = b.fake.last;
    expect([fresh === early, b.asked(fresh), m.online]).toEqual([false, SESSION, true]);
  });
});

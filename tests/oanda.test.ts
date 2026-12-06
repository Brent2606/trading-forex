import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as oanda from '../bot/oanda';
import { fromOanda, OandaClient, OandaError, OandaMarket, resolveBaseUrl, toOanda } from '../bot/oanda';
import { INSTRUMENTS } from '../src/core/instruments';

/** A small fake of the OANDA v20 REST API. It also accepts orders, closes and other stops, so a test can see that none is sent. */
const TOKEN = 'practice-token';
const ACCOUNT = '101-004-1234567-001';
const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 2, 0);
const calls: { method: string; path: string; body: unknown }[] = [];
const trades = new Map<string, { id: string; instrument: string; currentUnits: string; price: string; unrealizedPL: string }>();
let nextTrade = 500;
let priceShift = 0;
let server: Server;
let base = '';

function basePrice(inst: string): number {
  return inst.endsWith('JPY') ? 150 : 1.1;
}

beforeAll(async () => {
  server = createServer((rq, rs) => {
    let raw = '';
    rq.on('data', (c) => (raw += c));
    rq.on('end', () => {
      const url = new URL(rq.url ?? '/', 'http://x');
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({ method: rq.method ?? '', path: url.pathname + url.search, body });
      const send = (code: number, o: unknown) => rs.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(o));
      if (rq.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { errorMessage: 'Insufficient authorization to perform request.' });
      const p = url.pathname;
      const unix = (ms: number) => (ms / 1000).toFixed(9);
      if (p === '/v3/accounts') return send(200, { accounts: [{ id: ACCOUNT, tags: [] }] });
      if (p === `/v3/accounts/${ACCOUNT}/summary`) {
        return send(200, { account: { currency: 'EUR', balance: '50000.0000', NAV: '50000.0000', unrealizedPL: '0', marginUsed: '0', openTradeCount: trades.size } });
      }
      if (p === `/v3/accounts/${ACCOUNT}/pricing`) {
        const list = (url.searchParams.get('instruments') ?? '').split(',');
        return send(200, {
          prices: list.map((inst) => {
            const b = basePrice(inst) + priceShift;
            const d = inst.endsWith('JPY') ? 3 : 5;
            return { instrument: inst, time: unix(Date.now()), tradeable: true, bids: [{ price: b.toFixed(d) }], asks: [{ price: (b + (inst.endsWith('JPY') ? 0.008 : 0.00008)).toFixed(d) }] };
          }),
        });
      }
      const cm = p.match(/^\/v3\/instruments\/([A-Z_]+)\/candles$/);
      if (cm) {
        if (rq.headers['accept-datetime-format'] !== 'UNIX') return send(400, { errorMessage: 'expected UNIX times' });
        const n = Number(url.searchParams.get('count'));
        const step = url.searchParams.get('granularity') === 'H1' ? H : 60_000;
        const b = basePrice(cm[1]);
        return send(200, {
          candles: Array.from({ length: n }, (_, i) => {
            const v = b * (1 + Math.sin(i / 7) * 0.002);
            return { complete: i < n - 1, volume: 10 + i, time: unix(T0 + i * step), bid: { o: v.toFixed(5), h: (v * 1.001).toFixed(5), l: (v * 0.999).toFixed(5), c: v.toFixed(5) } };
          }),
        });
      }
      if (p === `/v3/accounts/${ACCOUNT}/orders` && rq.method === 'POST') {
        const o = body.order;
        if (o.instrument === 'GBP_JPY') return send(201, { orderCancelTransaction: { reason: 'INSUFFICIENT_MARGIN' } });
        const id = String(nextTrade++);
        trades.set(id, { id, instrument: o.instrument, currentUnits: o.units, price: '1.10008', unrealizedPL: '0' });
        return send(201, { orderFillTransaction: { price: '1.10008', tradeOpened: { tradeID: id, units: o.units } } });
      }
      if (p === `/v3/accounts/${ACCOUNT}/openTrades`) return send(200, { trades: [...trades.values()] });
      const tc = p.match(/^\/v3\/accounts\/[^/]+\/trades\/(\d+)\/(close|orders)$/);
      if (tc && rq.method === 'PUT') {
        if (!trades.has(tc[1])) return send(404, { errorMessage: 'The Trade specified does not exist', errorCode: 'TRADE_DOESNT_EXIST' });
        if (tc[2] === 'close') {
          if (body.units === 'ALL') trades.delete(tc[1]);
          return send(200, { orderFillTransaction: { price: '1.10100', pl: '12.34' } });
        }
        return send(200, {});
      }
      send(404, { errorMessage: 'not found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

describe('OANDA setup', () => {
  it('maps instrument names', () => {
    expect(toOanda('EURUSD')).toBe('EUR_USD');
    expect(fromOanda('USD_JPY')).toBe('USDJPY');
  });

  it('only allows the practice API (or a local test server)', () => {
    expect(resolveBaseUrl()).toBe('https://api-fxpractice.oanda.com');
    expect(resolveBaseUrl('http://127.0.0.1:9999/x')).toBe('http://127.0.0.1:9999');
    expect(() => resolveBaseUrl('https://api-fxtrade.oanda.com')).toThrow(/Real-money/);
    expect(() => resolveBaseUrl('https://evil.example.com')).toThrow(/must be/);
  });

  it('reports a bad token clearly', async () => {
    const c = new OandaClient(base, 'wrong');
    await expect(c.firstAccount()).rejects.toThrow(/rejected the token/);
    await expect(c.firstAccount()).rejects.toBeInstanceOf(OandaError);
    expect(await new OandaClient(base, TOKEN).firstAccount()).toBe(ACCOUNT);
  });
});

describe('OANDA market', () => {
  it('loads history for every pair and turns prices into quotes and ticks', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.UTC(2026, 10, 25, 14, 0))); // a Wednesday: market open
    try {
      const m = await OandaMarket.create(new OandaClient(base, TOKEN), ACCOUNT, () => undefined, 400, 60);
      for (const inst of INSTRUMENTS) {
        // 400 history bars plus the live bar started by the first price poll
        expect(m.series(inst.symbol, 'H1')).toHaveLength(401);
        expect(m.series(inst.symbol, 'D1').length).toBeGreaterThan(10);
      }
      expect(m.series('EURUSD', 'H1')[0].t).toBe(T0);
      const q = m.quote('EURUSD')!;
      expect(q.bid).toBe(1.1);
      expect(q.ask).toBe(1.10008);
      expect(q.spread).toBe(0.8);
      expect(m.quote('USDJPY')!.spread).toBe(0.8);
      expect(m.isOpen()).toBe(true);
      let steps = 0;
      m.advanceTo(Date.now(), () => steps++);
      m.advanceTo(Date.now(), () => steps++);
      expect(steps).toBe(1); // once per fresh price batch
      priceShift = 0.001;
      vi.setSystemTime(new Date(Date.UTC(2026, 10, 25, 14, 0, 5)));
      await m.poll();
      priceShift = 0;
      expect(m.quote('EURUSD')!.bid).toBe(1.101);
      expect(m.series('EURUSD', 'M1').at(-1)!.c).toBe(1.101);
      vi.setSystemTime(new Date(Date.UTC(2026, 10, 28, 12, 0))); // Saturday
      expect(m.isOpen()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('OANDA is only read', () => {
  it('there is nothing that could send an order, a close or another stop', () => {
    // Anything that is added here has to be looked at.
    expect(Object.keys(oanda).sort()).toEqual(['OANDA_PRACTICE', 'OandaClient', 'OandaError', 'OandaMarket', 'fromOanda', 'resolveBaseUrl', 'toOanda']);
    expect(Object.getOwnPropertyNames(OandaClient.prototype).sort()).toEqual(['candles', 'constructor', 'firstAccount', 'get', 'pricing']);
    const source = readFileSync('bot/oanda.ts', 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
    // One place from which something is sent, which always asks and never has a body.
    expect([source.match(/fetch\(/g)?.length, source.match(/method\b.*/g), /\bbody\b|POST|PUT|PATCH|DELETE/.test(source)]).toEqual([1, ["method: 'GET',"], false]);
    expect(source.match(/\/v3\/[^`'?]*/g)).toEqual(['/v3/accounts', '/v3/accounts/${account}/pricing', '/v3/instruments/${instrument}/candles']);
  });

  it('it only asks, whatever it is asked to do', async () => {
    calls.length = 0;
    const c = new OandaClient(base, TOKEN);
    const odd = [ACCOUNT, `${ACCOUNT}/orders`, `${ACCOUNT}/trades/500/close#`, '../../orders', 'x', ''];
    for (const x of odd) {
      for (const ask of [() => c.pricing(x, ['EUR_USD', x]), () => c.candles(x, 'H1', 1), () => c.firstAccount()]) await ask().catch(() => undefined);
    }
    // Also when it is called in a way that its types do not allow.
    const get = (c as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>).get.bind(c);
    for (const extra of [[], [{ order: {} }], ['POST', { order: {} }], [{ method: 'PUT', body: '{}' }]]) await get(`/v3/accounts/${ACCOUNT}/orders`, ...extra).catch(() => undefined);
    expect(calls.length).toBeGreaterThan(15);
    expect(calls.filter((x) => x.method !== 'GET' || x.body !== undefined)).toEqual([]);
    expect(trades.size).toBe(0);
  });

  it('loading history, prices, a failure and the repair of missed bars are all questions', async () => {
    calls.length = 0;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.UTC(2026, 10, 25, 14, 0)));
    try {
      const m = await OandaMarket.create(new OandaClient(base, TOKEN), ACCOUNT, () => undefined, 400, 60);
      for (const minutes of [1, 2, 30, 31, 300]) {
        vi.setSystemTime(new Date(Date.UTC(2026, 10, 25, 14, minutes)));
        await m.poll();
      }
      m.stop();
    } finally {
      vi.useRealTimers();
    }
    expect(calls.filter((x) => x.path.includes('/pricing')).length).toBeGreaterThan(5);
    expect(calls.filter((x) => x.method !== 'GET' || x.body !== undefined)).toEqual([]);
    expect(trades.size).toBe(0);
  });
});

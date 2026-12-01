// Stand-in for the cTrader Open API inside the bot's own process, for a trial run on a COPY of
// the bot's data. Never used by the bot itself: it only works when loaded by hand.
//
//   cd <folder with a copy of data/>   (the state file and, if wanted, data/history/*.csv)
//   NEONFX_DATA=$PWD/data NEONFX_PORT=8791 NEONFX_HOST=127.0.0.1 \
//   NEONFX_CTRADER_CLIENT_ID=test-id NEONFX_CTRADER_CLIENT_SECRET=test-secret \
//   NEONFX_CTRADER_ACCESS_TOKEN=test-access NEONFX_CTRADER_REFRESH_TOKEN=test-refresh \
//   node --import <repo>/scripts/trial-broker.mjs <repo>/dist-bot/neonfx-bot.mjs
//
// No network: the bot's WebSocket is replaced by a class that answers like a demo account with
// made-up, repeatable prices (so what the lab finds on them means nothing). A broker "day"
// passes in FAKE_DAY_MS (150 seconds): the daily refresh of the history can be watched, the
// half-hourly data check runs every 20 seconds and the heartbeat every 30. The long history
// starts FAKE_DAYS_BEHIND (4) days back and catches up a day at a time, never past the clock:
// the bot refuses bars from the future.
//
// FAKE_FAIL_FIRST=n     the first n connections fail
// FAKE_DROP_AFTER_MS=n  the connection drops n ms after the first price, and
// FAKE_DOWN_MS=n        stays away that long
const DAY = 86_400_000, H = 3_600_000, MIN = 60_000;
const SHORT_DAY = Number(process.env.FAKE_DAY_MS ?? 150_000);
const SYMBOLS = { EURUSD: 1.08, GBPUSD: 1.27, USDJPY: 151, USDCHF: 0.88, AUDUSD: 0.66, USDCAD: 1.36, NZDUSD: 0.6, EURGBP: 0.85, EURJPY: 163, GBPJPY: 192, AUDJPY: 99, EURCHF: 0.95, EURAUD: 1.64, GBPCHF: 1.12, CADJPY: 111, AUDNZD: 1.09 };
const NAMES = Object.keys(SYMBOLS);
let brokerClock = -Number(process.env.FAKE_DAYS_BEHIND ?? 4) * DAY; // the end of the long history, against the real clock
let failFirst = Number(process.env.FAKE_FAIL_FIRST ?? 0);
let dropAfter = Number(process.env.FAKE_DROP_AFTER_MS ?? 0);
let downUntil = 0;
const say = (m) => console.log(`${new Date().toISOString()} [FAKE] ${m}`);

const realTimeout = globalThis.setTimeout, realInterval = globalThis.setInterval;
const nextDay = (fn) => (...a) => { brokerClock = Math.min(0, brokerClock + DAY); say(`a day passes at the broker: its long history now ends ${-brokerClock / H} hours ago`); return fn(...a); };
globalThis.setTimeout = (fn, ms, ...a) => (ms === DAY ? realTimeout(nextDay(fn), SHORT_DAY, ...a) : realTimeout(fn, ms, ...a));
globalThis.setInterval = (fn, ms, ...a) =>
  ms === DAY ? realInterval(nextDay(fn), SHORT_DAY, ...a) : realInterval(fn, ms === 30 * MIN ? 20_000 : ms === 15 * MIN ? 30_000 : ms, ...a);

const hash = (n) => { let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; };
function price(k, t) {
  const h = t / H, m = Math.round(t / MIN);
  return SYMBOLS[NAMES[k]] * Math.exp(0.004 * Math.sin((2 * Math.PI * h) / (31 + k)) + 0.01 * Math.sin((2 * Math.PI * h) / (173 + 3 * k)) + 0.03 * Math.sin((2 * Math.PI * h) / (1291 + 17 * k)) + 0.0006 * (hash(m * 16 + k) - 0.5));
}
const S = 100_000;
function bar(k, t, step) {
  const o = price(k, t), c = price(k, t + step);
  const hi = Math.max(o, c) * (1 + 0.0002 * hash(Math.round(t / MIN) * 32 + k)), lo = Math.min(o, c) * (1 - 0.0002 * hash(Math.round(t / MIN) * 32 + 16 + k));
  const low = Math.round(lo * S);
  return { low, deltaOpen: Math.round(o * S) - low, deltaHigh: Math.round(hi * S) - low, deltaClose: Math.round(c * S) - low, utcTimestampInMinutes: t / MIN, volume: 100 };
}

class FakeSocket {
  onopen = null; onmessage = null; onclose = null; onerror = null;
  constructor(url) {
    const fails = failFirst > 0 || Date.now() < downUntil;
    if (failFirst > 0) failFirst--;
    say(`connection asked for ${url}: ${fails ? 'refused' : 'answered'} here, nothing leaves this computer`);
    queueMicrotask(() => (fails ? this.onerror?.() : this.onopen?.()));
  }
  /** Prices start only after the bot subscribed, as at the real broker. */
  subscribe() {
    if (this.spots) return;
    this.spots = realInterval(() => {
      const now = Date.now();
      NAMES.forEach((name, k) => {
        const bid = Math.round(price(k, now) * S), spread = name.endsWith('JPY') ? 12 : 8;
        this.onmessage?.({ data: JSON.stringify({ payloadType: 2131, payload: { ctidTraderAccountId: 777, symbolId: 100 + k, bid, ask: bid + spread, timestamp: now } }) });
      });
    }, 2000);
    this.spots.unref?.();
    if (!dropAfter) return;
    realTimeout(() => {
      downUntil = Date.now() + Number(process.env.FAKE_DOWN_MS ?? 60_000);
      say('the connection drops');
      this.close();
    }, dropAfter).unref?.();
    dropAfter = 0;
  }
  send(raw) {
    if (this.closed) return;
    const q = JSON.parse(raw), p = q.payload ?? {};
    const reply = (payloadType, payload) => queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ clientMsgId: q.clientMsgId, payloadType, payload }) }));
    switch (q.payloadType) {
      case 51: return;
      case 2100: return reply(2101, {});
      case 2149: return reply(2150, { ctidTraderAccount: [{ ctidTraderAccountId: 777, isLive: false, traderLogin: 5550001, brokerTitleShort: 'TestBroker' }] });
      case 2102: return reply(2103, { ctidTraderAccountId: 777 });
      case 2114: return reply(2115, { symbol: NAMES.map((n, i) => ({ symbolId: 100 + i, symbolName: n, enabled: true })) });
      case 2116: return reply(2117, { symbol: p.symbolId.map((id) => ({ symbolId: id, digits: NAMES[id - 100].endsWith('JPY') ? 3 : 5 })) });
      case 2127: this.subscribe(); return reply(2128, { ctidTraderAccountId: 777 });
      case 2137: {
        const step = p.period === 9 ? H : MIN, k = p.symbolId - 100;
        // Only the long history lags: it is asked for after the bot subscribed to prices.
        const shift = p.period === 9 && this.spots ? brokerClock : 0;
        const bars = [];
        for (let t = Math.ceil((p.fromTimestamp + shift) / step) * step; t < p.toTimestamp + shift; t += step) bars.push(bar(k, t, step));
        return reply(2138, { ctidTraderAccountId: 777, period: p.period, symbolId: p.symbolId, trendbar: bars });
      }
      default: return reply(2142, { errorCode: 'UNKNOWN', description: `not answered: ${q.payloadType}` });
    }
  }
  close() { this.closed = true; clearInterval(this.spots); queueMicrotask(() => this.onclose?.()); }
}
globalThis.WebSocket = FakeSocket;
say(`stand-in broker ready; one broker day = ${SHORT_DAY / 1000} s`);

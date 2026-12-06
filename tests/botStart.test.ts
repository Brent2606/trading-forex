import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { build } from 'vite';
import { MAY_SEND, PT } from '../bot/ctrader';
import { ANOTHER_BOT, CANT_CLAIM, IN_DOUBT, TAKEN_OVER } from '../bot/feed';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, TradingEngine, type AccountState } from '../src/core/account';
import { freshAutopilotState, type AutopilotState } from '../src/core/autopilot';
import type { BotStatus, EngineOpResult, MarketDump } from '../src/core/botTypes';
import type { HealthItem } from '../src/core/health';
import { INSTRUMENTS } from '../src/core/instruments';
import { FakeMarket } from './helpers';

/**
 * The real bot, built and started as on a server, on a paper account with trades behind it. What
 * it does with its settings decides which prices open and close those trades. Its connections
 * to the outside are replaced: every attempt is written to its log and fails. Only its messages
 * to the owner arrive, also in that log.
 */

const NO_NETWORK = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = async (url, init) => {
    if (url === 'http://owner.test/') return console.log('SENT ' + JSON.parse(init.body).text), { ok: true, status: 200 };
    console.log('OUTSIDE ' + url);
    throw new Error('no network in a test');
  };
  globalThis.WebSocket = class { constructor(url) { console.log('OUTSIDE ' + url); setTimeout(() => this.onerror?.()); } send() {} close() {} };
`)}`;
/**
 * A made-up OANDA inside the bot's own process, so nothing can reach the real one. It accepts
 * everything, also orders, and writes each request to the bot's log. It is always the same
 * Wednesday, so the market is open. What the bot does every 15 seconds goes faster.
 */
const MADE_UP_OANDA = `data:text/javascript,${encodeURIComponent(`
  const real = Date.now, began = real();
  Date.now = () => ${Date.UTC(2026, 10, 25, 12)} + real() - began;
  const every = globalThis.setInterval;
  globalThis.setInterval = (f, ms, ...a) => every(f, ms === 15000 ? 200 : ms, ...a);
  const PRICES = { EUR_USD: 1.1, GBP_USD: 1.3, AUD_USD: 0.65, NZD_USD: 0.6, USD_CHF: 0.9, USD_CAD: 1.35, EUR_GBP: 0.846 };
  const price = (i) => PRICES[i] ?? (i.endsWith('JPY') ? 150 : 1.1);
  const unix = (ms) => (ms / 1000).toFixed(9);
  const answer = (method, url) => {
    const p = url.pathname, now = Date.now();
    if (method !== 'GET') return { orderFillTransaction: { price: '1.1', pl: '0', tradeOpened: { tradeID: '88', units: '1' } } };
    if (p === '/v3/accounts') return { accounts: [{ id: '101-001-0000000-001' }] };
    if (p.endsWith('/summary')) return { account: { currency: 'USD', balance: '10000', NAV: '10000', unrealizedPL: '0', marginUsed: '0', openTradeCount: 1 } };
    if (p.endsWith('/openTrades')) return { trades: ['77', '88'].map((id) => ({ id, instrument: 'EUR_USD', currentUnits: '1', price: '1', unrealizedPL: '0' })) };
    if (p.endsWith('/pricing')) return { prices: url.searchParams.get('instruments').split(',').map((i) => ({ instrument: i, time: unix(now), tradeable: true, bids: [{ price: price(i).toFixed(5) }], asks: [{ price: (price(i) + (i.endsWith('JPY') ? 0.01 : 0.0001)).toFixed(5) }] })) };
    const step = url.searchParams.get('granularity') === 'H1' ? 3600000 : 60000, n = Number(url.searchParams.get('count')), x = price(p.split('/')[3]);
    return { candles: Array.from({ length: n }, (_, k) => ({ complete: k < n - 1, volume: 1, time: unix((Math.floor(now / step) - n + 1 + k) * step), bid: { o: String(x), h: String(x * 1.0001), l: String(x * 0.9999), c: String(x) } })) };
  };
  globalThis.fetch = async (url, init = {}) => {
    if (url === 'http://owner.test/') return console.log('SENT ' + JSON.parse(init.body).text), { ok: true, status: 200 };
    const u = new URL(url), method = init.method ?? 'GET';
    console.log('OANDA ' + method + ' ' + u.origin + u.pathname + (init.body ? ' with ' + init.body : ''));
    return { ok: true, status: 200, text: async () => JSON.stringify(answer(method, u)) };
  };
  globalThis.WebSocket = class { constructor(url) { console.log('OUTSIDE ' + url); setTimeout(() => this.onerror?.()); } send() {} close() {} };
`)}`;
/**
 * As NO_NETWORK, but the trading round of the bot (prices, stops, signals, once a second) never
 * comes. What is left are its other rounds: the autopilot every 5 seconds, saving every 30.
 */
const NO_TRADING_ROUND = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  const every = globalThis.setInterval;
  globalThis.setInterval = (f, ms, ...a) => (String(f).includes('feed.advanceTo(Date.now()') ? every(() => {}, 3600000) : every(f, ms, ...a));
`)}`;
/** As NO_NETWORK, and the hourly round (only the simulated market is saved every hour) comes every 300 ms. */
const FAST_HOUR = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  const every = globalThis.setInterval;
  globalThis.setInterval = (f, ms, ...a) => every(f, ms === 3600000 ? 300 : ms, ...a);
`)}`;
/** As NO_NETWORK, and SIGUSR2 makes the bot crash: an error that nothing catches. */
const CRASH_ON_USR2 = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  process.on('SIGUSR2', () => setTimeout(() => { throw new Error('a crash made by the test'); }));
`)}`;
/**
 * As NO_NETWORK, and the bot does nothing by itself that looks at its folder or saves: none of its
 * rounds comes (prices, autopilot, daily report, the round of saves, the market every hour). What
 * the test asks for comes instead, as a file next to the data folder: save (the round of saves,
 * once; then SAVED ON ASK) or crash (an error that nothing catches).
 */
const ON_ASK = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  import { existsSync, rmSync } from 'node:fs';
  const every = globalThis.setInterval;
  let save = null;
  globalThis.setInterval = (f, ms, ...a) => {
    const text = String(f);
    if (ms === 30000 && text.includes('stateFile.save(')) return (save = f), every(() => {}, 3600000);
    return text.includes('blocked()') ? every(() => {}, 3600000) : every(f, ms, ...a);
  };
  every(() => {
    if (existsSync('save')) rmSync('save'), save?.(), console.log('SAVED ON ASK');
    if (existsSync('crash')) rmSync('crash'), console.log('CRASH ON ASK'), (() => { throw new Error('a crash made by the test'); })();
  }, 50);
`)}`;
/**
 * As ON_ASK, and a file throw makes the bot throw what it says, in a place where nothing catches it:
 * null, undefined, string ('tekst'), number (123) or error (an Error). Or twice: an Error, and a
 * second one right after, while the crash handler is still busy. Or log-fails: an Error, and the
 * log line of the crash then fails itself. Or one with made-up secrets in it: secret-object (an
 * object with secret fields, also nested and in an array), secret-error (an Error with secrets in
 * its message), env-secret (an Error with the value of NEONFX_CTRADER_CLIENT_SECRET in it). Or
 * huge-error (an Error with a message of 3 MB), or redact-fails (masking can't work any more: an
 * Error with a secret in it). Or cut-secret: an Error whose message and stack are long, with the
 * value of NEONFX_CTRADER_CLIENT_SECRET right where the bot stops looking at them (1256 and 8256
 * characters), so only its first 40 characters are looked at, after a value that is masked. Or
 * next-line: an Error with secrets on the line after their name. Or blank-space (a non-breaking
 * space between a name and its value), value-is-a-name (two names without a value and then a quoted
 * name with its value) or cr-in-value (a value with a carriage return in it, under a name). Or
 * bearer-next-line, basic-blank-space and bearer-in-a-name: a value that ends with the word Bearer
 * or Basic, and the credential on the line after it.
 */
const THROW_ON_ASK = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(ON_ASK.slice('data:text/javascript,'.length))}
  import { readFileSync } from 'node:fs';
  every(() => {
    if (!existsSync('throw')) return;
    const what = readFileSync('throw', 'utf8');
    rmSync('throw');
    console.log('THROWS ' + what);
    if (what === 'twice') {
      process.nextTick(() => { throw new Error('the second error'); });
      throw new Error('the first error');
    }
    if (what === 'log-fails') {
      const real = console.log;
      console.log = (...a) => {
        if (!String(a[0]).includes('[ERR] Crash: ')) return real(...a);
        console.log = real;
        throw new Error('the log line itself fails');
      };
    }
    // Made-up secrets, built from parts: the text of this shim is in every stack, so no secret may be in it whole.
    const S = (n) => ['SECRET', n, 'abcdefgh'].join('-');
    if (what === 'secret-object') throw { code: 'E_PROBE', harmless: 'visible-harmless-value', accessToken: S('A1'), refresh_token: S('R1'), nested: { password: S('P1'), list: [{ API_KEY: S('K1') }, { 'api-key': S('K2') }] }, Authorization: 'Bearer ' + S('B1') };
    if (what === 'secret-error') throw new Error('request failed: access_token=' + S('E1') + '&x=1, Authorization: Bearer ' + S('E2'));
    if (what === 'env-secret') throw new Error('cTrader said no to ' + process.env.NEONFX_CTRADER_CLIENT_SECRET);
    if (what === 'huge-error') throw new Error('H'.repeat(3000000));
    if (what === 'cut-secret') {
      const cut = (limit) => 'token=' + 'T'.repeat(700) + ' ' + 'x'.repeat(limit + 256 - 707 - 40) + process.env.NEONFX_CTRADER_CLIENT_SECRET + ' ' + 'z'.repeat(2000);
      const e = new Error(cut(1000));
      e.stack = cut(8000);
      throw e;
    }
    if (what === 'next-line') throw new Error('request failed\\ntoken:\\n    ' + S('NL1') + ' and more\\npassword =\\n' + S('NL2'));
    if (what === 'blank-space') throw new Error('login failed, token=\\u00a0' + S('NB1'));
    if (what === 'value-is-a-name') throw new Error('pin= key= "token":"' + S('VN1') + '"');
    if (what === 'cr-in-value') throw new Error('token:\\n  "password": "abc\\r' + S('CR1') + '"');
    if (what === 'bearer-next-line') throw new Error('request failed, auth: try Bearer\\n' + S('BR1'));
    if (what === 'basic-blank-space') throw new Error('key' + String.fromCharCode(160) + ': use Basic\\n' + S('BS1'));
    if (what === 'bearer-in-a-name') throw new Error('pin=session:try Bearer\\n' + S('BR2'));
    if (what === 'redact-fails') {
      String.prototype.replace = () => { throw new Error('replace fails in this test'); };
      throw new Error('token=' + S('F1'));
    }
    const values = { null: null, undefined: undefined, string: 'tekst', number: 123 };
    throw what in values ? values[what] : new Error('a crash made by the test');
  }, 50);
`)}`;
/**
 * As NO_NETWORK, and the start fails, as a file start-fails next to the data folder says:
 * `<route>:<kind>`. Route main: the start itself throws (making the status server), so main()
 * rejects. Route early: an error that nothing catches comes in a timer while the start still waits
 * (for the rates of the simulator), before the crash handler is there. Kind: message (an Error with
 * a secret in its message), stack (one with a secret in its stack only), null, undefined, string,
 * object (an object with secret fields), or redact-fails (masking can't work any more, and an Error
 * with a secret), next-line (a secret on the line after its name), or cut-secret (a long stack with
 * the value of NEONFX_CTRADER_CLIENT_SECRET right where the bot stops looking, so only its first 10
 * characters are looked at), blank-space (a non-breaking space between a name and its value),
 * value-is-a-name (two names without a value and then a quoted name with its value), or
 * bearer-next-line and basic-blank-space (a value that ends with the word Bearer or Basic, and the
 * credential on the line after it). The secrets are made up and built from parts, as in THROW_ON_ASK.
 */
const START_FAILS = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  import fs from 'node:fs';
  import http from 'node:http';
  import { syncBuiltinESMExports } from 'node:module';
  const [route, kind] = (fs.existsSync('start-fails') ? fs.readFileSync('start-fails', 'utf8') : '').split(':');
  const S = (n) => ['SECRET', n, 'abcdefgh'].join('-');
  const thrown = () => {
    console.log('START FAILS ' + route + ' ' + kind);
    if (kind === 'message') return new Error('start failed: token=' + S('M1'));
    if (kind === 'stack') { const e = new Error('start failed'); e.stack = 'Error: start failed\\n    at connect (https://api.example.test/?key=' + S('ST1') + ')'; return e; }
    if (kind === 'null') return null;
    if (kind === 'undefined') return undefined;
    if (kind === 'string') return 'session: ' + S('STR1');
    if (kind === 'object') return { code: 'E_START', apiKey: S('O1'), nested: { pin: S('O2') } };
    if (kind === 'redact-fails') { String.prototype.replace = () => { throw new Error('replace fails in this test'); }; return new Error('token=' + S('RF1')); }
    if (kind === 'next-line') { const e = new Error('start failed'); e.stack = 'Error: start failed\\ntoken:\\n    ' + S('NL1') + ' and more\\n    at connect (file.js:10:5)'; return e; }
    if (kind === 'cut-secret') { const e = new Error('start failed'); e.stack = 'token=' + 'T'.repeat(700) + ' ' + 'x'.repeat(8000 + 256 - 707 - 10) + process.env.NEONFX_CTRADER_CLIENT_SECRET + ' ' + 'z'.repeat(2000); return e; }
    if (kind === 'blank-space') { const e = new Error('start failed'); e.stack = 'Error: start failed: token=\\u00a0' + S('NB1'); return e; }
    if (kind === 'value-is-a-name') { const e = new Error('start failed'); e.stack = 'Error: start failed: pin= key= "token":"' + S('VN1') + '"'; return e; }
    if (kind === 'bearer-next-line') { const e = new Error('start failed'); e.stack = 'Error: start failed: auth: try Bearer\\n' + S('BR1') + '\\n    at connect (file.js:10:5)'; return e; }
    if (kind === 'basic-blank-space') { const e = new Error('start failed'); e.stack = 'Error: start failed: key' + String.fromCharCode(160) + ': use Basic\\n' + S('BS1'); return e; }
    return new Error('unknown kind ' + kind);
  };
  if (route === 'main') {
    http.createServer = () => { throw thrown(); };
    syncBuiltinESMExports();
  }
  if (route === 'early') {
    const sent = globalThis.fetch;
    let armed = true;
    // The first request for rates: it never gets an answer, and meanwhile a timer throws.
    globalThis.fetch = (url, init) => {
      if (!armed || url === 'http://owner.test/') return sent(url, init);
      armed = false;
      setTimeout(() => { throw thrown(); });
      return new Promise(() => {});
    };
  }
`)}`;
/**
 * As NO_NETWORK, and a crash in the middle of a step of the simulated market: once a file crash is
 * next to the data folder, the next calculation inside a step throws an error that nothing catches.
 * The clock is a Wednesday noon from TEST_CLOCK_FROM on (the same for each start of a test), so the
 * market is open and moves. The round of saves does not come by itself.
 */
const CRASH_IN_STEP = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  import { existsSync, rmSync } from 'node:fs';
  const real = Date.now, from = Number(process.env.TEST_CLOCK_FROM);
  Date.now = () => ${Date.UTC(2026, 10, 25, 12)} + real() - from;
  const every = globalThis.setInterval;
  globalThis.setInterval = (f, ms, ...a) => (ms === 30000 && String(f).includes('stateFile.save(') ? every(() => {}, 3600000) : every(f, ms, ...a));
  let armed = false;
  const log = Math.log;
  Math.log = (x) => {
    if (armed && /advanceTo/.test(new Error().stack ?? '')) {
      armed = false;
      console.log('CRASH in the middle of a step of the simulated market');
      throw new Error('a crash made by the test');
    }
    return log(x);
  };
  every(() => existsSync('crash') && (rmSync('crash'), (armed = true)), 50);
`)}`;
/**
 * As NO_NETWORK, and the data folder can't be listed any more (EIO) from the second look on after a
 * lock of this very process is in it: the start fails right after the bot made its lock, while it
 * still checks the folder. The first look, right after the claim, still gets an answer: a claim whose
 * look right after can't be answered is refused instead (see the history folder tests).
 */
const LIST_FAILS_AFTER_CLAIM = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import { join, resolve } from 'node:path';
  const folder = resolve(process.env.NEONFX_DATA), real = fs.readdirSync;
  const mine = (n) => /^neonfx-state\\.lock-\\d+$/.test(n) && fs.readFileSync(join(folder, n), 'utf8').includes('"process":' + process.pid);
  let looks = 0;
  fs.readdirSync = function (p, ...a) {
    const found = real.call(this, p, ...a);
    if (resolve(String(p)) === folder && found.some((n) => mine(String(n))) && ++looks > 1) throw Object.assign(new Error('EIO: i/o error, scandir ' + folder), { code: 'EIO' });
    return found;
  };
  syncBuiltinESMExports();
`)}`;
/**
 * As NO_NETWORK, and once this bot made the history folder, the data folder can't be listed while a
 * file hide is next to it; the error is the one written in that file (EACCES or EIO).
 */
const HIDDEN_AFTER_HISTORY = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import { resolve } from 'node:path';
  const folder = resolve(process.env.NEONFX_DATA), realMkdir = fs.mkdirSync, realList = fs.readdirSync;
  let made = false;
  fs.mkdirSync = function (p, ...a) {
    const r = realMkdir.call(this, p, ...a);
    if (/[\\\\/]history$/.test(String(p))) made = true;
    return r;
  };
  fs.readdirSync = function (p, ...a) {
    const code = fs.existsSync('hide') ? fs.readFileSync('hide', 'utf8').trim() : '';
    if (made && code && resolve(String(p)) === folder) throw Object.assign(new Error(code + ': the folder can not be listed, scandir ' + folder), { code });
    return realList.call(this, p, ...a);
  };
  syncBuiltinESMExports();
`)}`;
/** As NO_NETWORK, and the bot stands still for 25 s right when it makes the history folder: as a process that is stopped at that very moment. */
const FROZEN_AT_HISTORY = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const real = fs.mkdirSync;
  fs.mkdirSync = function (p, ...a) {
    if (/[\\\\/]history$/.test(String(p))) {
      console.log('STANDS STILL while it makes the history folder');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25000);
      console.log('RUNS AGAIN');
    }
    return real.call(this, p, ...a);
  };
  syncBuiltinESMExports();
`)}`;
/** As NO_NETWORK, and the bot stands still for 25 s at its first look at the data folder after it made its lock: right after its claim, before it makes anything. */
const FROZEN_AFTER_CLAIM = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import { join, resolve } from 'node:path';
  const folder = resolve(process.env.NEONFX_DATA), real = fs.readdirSync;
  const mine = (n) => /^neonfx-state\\.lock-\\d+$/.test(n) && fs.readFileSync(join(folder, n), 'utf8').includes('"process":' + process.pid);
  let done = false;
  fs.readdirSync = function (p, ...a) {
    if (!done && resolve(String(p)) === folder && real.call(this, p).some((n) => mine(String(n)))) {
      done = true;
      console.log('STANDS STILL right after its claim');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25000);
      console.log('RUNS AGAIN');
    }
    return real.call(this, p, ...a);
  };
  syncBuiltinESMExports();
`)}`;
/** As NO_NETWORK, and a broker that never answers: a bot with one set up stays at its first attempt to connect, right after its claim. */
const BROKER_NEVER_ANSWERS = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  globalThis.WebSocket = class { constructor(url) { console.log('OUTSIDE ' + url); } send() {} close() {} };
`)}`;
/** As NO_NETWORK, and the save of every 30 seconds does not come by itself: it comes when the test sends SIGUSR2. */
const SAVE_ON_USR2 = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  const every = globalThis.setInterval;
  globalThis.setInterval = (f, ms, ...a) => (ms === 30000 && String(f).includes('stateFile.save(') ? (process.on('SIGUSR2', () => f()), every(() => {}, 3600000)) : every(f, ms, ...a));
`)}`;
/**
 * As the given preload, and the bot's clock (Date.now) starts on a Wednesday at noon UTC at the
 * moment origin (a Date.now() of the test) and goes on from there: the market is open whatever day
 * the tests run on. Bots given the same origin share one clock.
 */
const onWeekday = (preload: string, origin: number) => `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(preload.slice('data:text/javascript,'.length))}
  const realNow = Date.now;
  Date.now = () => ${Date.UTC(2026, 10, 25, 12)} + realNow() - ${origin};
`)}`;
/**
 * A made-up cTrader demo account inside the bot's own process: nothing leaves this computer. It
 * answers as a demo account with made-up prices, and gives a new token pair each time one is
 * asked for (written to the log as CTRADER refresh n), until a file no-more-pairs is next to the
 * data folder. Here the bot asks for one every second, instead of a few days before the old one
 * expires, and the pause between requests for history is left out. Each connection and each
 * message it gets is written to the log as well (CTRADER open, CTRADER sent <type>).
 *
 * Files next to the data folder change what it does:
 * - quiet (before the start): the session sends nothing by itself, no new pair and no heartbeat;
 * - hold-old-bars: requests for bars of more than 300 days ago (only the lab's long history) get no answer;
 * - take-on-refresh, hide-on-refresh: at the next request for a new pair, before it answers, another
 *   bot takes the data folder over (a newer lock), or the folder can't be listed any more.
 * And on SIGUSR2 it does what a file ask says: drop (it ends each connection itself), renew
 * (the renewal that the bot planned last runs, also when the bot cancelled it), or crash (an error
 * that nothing catches).
 */
const MADE_UP_CTRADER = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
  import { join } from 'node:path';
  const H = 3600000, MIN = 60000, S = 100000;
  const BASE = { EURUSD: 1.08, GBPUSD: 1.27, USDJPY: 151, USDCHF: 0.88, AUDUSD: 0.66, USDCAD: 1.36, NZDUSD: 0.6, EURGBP: 0.85, EURJPY: 163, GBPJPY: 192, AUDJPY: 99, EURCHF: 0.95, EURAUD: 1.64, GBPCHF: 1.12, CADJPY: 111, AUDNZD: 1.09 };
  const NAMES = Object.keys(BASE);
  const hash = (n) => { let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; };
  const price = (k, t) => { const h = t / H; return BASE[NAMES[k]] * Math.exp(0.004 * Math.sin((2 * Math.PI * h) / (31 + k)) + 0.01 * Math.sin((2 * Math.PI * h) / (173 + 3 * k)) + 0.0006 * (hash(Math.round(t / MIN) * 16 + k) - 0.5)); };
  const bar = (k, t, step) => {
    const o = price(k, t), c = price(k, t + step);
    const low = Math.round(Math.min(o, c) * (1 - 0.0002 * hash(Math.round(t / MIN) * 32 + k)) * S), high = Math.round(Math.max(o, c) * (1 + 0.0002 * hash(Math.round(t / MIN) * 32 + 16 + k)) * S);
    return { low, deltaOpen: Math.round(o * S) - low, deltaHigh: high - low, deltaClose: Math.round(c * S) - low, utcTimestampInMinutes: t / MIN, volume: 100 };
  };
  const later = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms, ...a) => {
    // Only the pause between two requests for history (it resolves a promise): not what is planned while one is under way.
    if (!String(f).includes('refreshTokens')) return later(f, String(f).includes('[native code]') && /CTraderClient\.history/.test(new Error().stack ?? '') ? 0 : ms, ...a);
    globalThis.plannedRenewal = f;
    return later(f, existsSync('quiet') ? ms : 1000, ...a);
  };
  const every = globalThis.setInterval;
  globalThis.setInterval = (f, ms, ...a) => every(f, ms === 10000 && existsSync('quiet') && String(f).includes('HEARTBEAT') ? 3600000 : ms, ...a);
  const open = new Set();
  process.on('SIGUSR2', () => {
    const ask = existsSync('ask') ? readFileSync('ask', 'utf8') : '';
    rmSync('ask', { force: true });
    if (ask === 'drop') for (const ws of open) ws.drop();
    if (ask === 'renew') console.log('CTRADER the planned renewal runs'), globalThis.plannedRenewal?.();
    if (ask === 'crash') later(() => { throw new Error('a crash made by the test'); });
  });
  let pairs = 0;
  globalThis.WebSocket = class {
    constructor() { console.log('CTRADER open'); open.add(this); queueMicrotask(() => this.onopen?.()); }
    send(raw) {
      if (this.closed) return;
      const q = JSON.parse(raw), p = q.payload ?? {};
      console.log('CTRADER sent ' + q.payloadType);
      const reply = (payloadType, payload) => queueMicrotask(() => this.closed || this.onmessage?.({ data: JSON.stringify({ clientMsgId: q.clientMsgId, payloadType, payload }) }));
      switch (q.payloadType) {
        case 51: return;
        case 2100: return reply(2101, {});
        case 2173:
          if (existsSync('take-on-refresh')) rmSync('take-on-refresh'), writeFileSync(join(process.env.NEONFX_DATA, 'neonfx-state.lock-2'), '{}'), console.log('CTRADER another bot takes the folder');
          else if (existsSync('hide-on-refresh')) rmSync('hide-on-refresh'), chmodSync(process.env.NEONFX_DATA, 0o300), console.log('CTRADER the folder can not be listed');
          else if (existsSync('no-more-pairs')) return reply(2142, { errorCode: 'UNKNOWN', description: 'no new pair in this test' });
          pairs++;
          console.log('CTRADER refresh ' + pairs);
          return reply(2174, { accessToken: 'rotated-access-' + pairs, refreshToken: 'rotated-refresh-' + pairs, expiresIn: 2592000 });
        case 2149: return reply(2150, { ctidTraderAccount: [{ ctidTraderAccountId: 777, isLive: false, traderLogin: 5550001, brokerTitleShort: 'MadeUp' }] });
        case 2102: return reply(2103, { ctidTraderAccountId: 777 });
        case 2114: return reply(2115, { symbol: NAMES.map((n, i) => ({ symbolId: 100 + i, symbolName: n, enabled: true })) });
        case 2116: return reply(2117, { symbol: p.symbolId.map((id) => ({ symbolId: id, digits: NAMES[id - 100].endsWith('JPY') ? 3 : 5 })) });
        case 2127:
          if (!this.spots) this.spots = setInterval(() => NAMES.forEach((name, k) => {
            const bid = Math.round(price(k, Date.now()) * S);
            this.onmessage?.({ data: JSON.stringify({ payloadType: 2131, payload: { ctidTraderAccountId: 777, symbolId: 100 + k, bid, ask: bid + (name.endsWith('JPY') ? 12 : 8), timestamp: Date.now() } }) });
          }), 2000);
          return reply(2128, { ctidTraderAccountId: 777 });
        case 2137: {
          if (existsSync('hold-old-bars') && p.toTimestamp < Date.now() - 300 * 24 * H) return console.log('CTRADER holds a request for bars');
          const step = p.period === 9 ? H : MIN, k = p.symbolId - 100, bars = [];
          for (let t = Math.ceil(p.fromTimestamp / step) * step; t < p.toTimestamp; t += step) bars.push(bar(k, t, step));
          return reply(2138, { ctidTraderAccountId: 777, period: p.period, symbolId: p.symbolId, trendbar: bars });
        }
        default: return reply(2142, { errorCode: 'UNKNOWN', description: 'not answered: ' + q.payloadType });
      }
    }
    close() {
      if (this.closed) return;
      this.closed = true;
      open.delete(this);
      clearInterval(this.spots);
      console.log('CTRADER closed');
      queueMicrotask(() => this.onclose?.());
    }
    /** As when the broker ends the connection. */
    drop() {
      if (this.closed) return;
      this.closed = true;
      open.delete(this);
      clearInterval(this.spots);
      console.log('CTRADER dropped');
      queueMicrotask(() => this.onclose?.());
    }
  };
`)}`;
/** As MADE_UP_CTRADER, but the trading round of the bot (once a second) never comes: as in NO_TRADING_ROUND. */
const MADE_UP_CTRADER_NO_TRADING_ROUND = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(MADE_UP_CTRADER.slice('data:text/javascript,'.length))}
  const each = globalThis.setInterval;
  globalThis.setInterval = (f, ms, ...a) => (String(f).includes('feed.advanceTo(Date.now()') ? each(() => {}, 3600000) : each(f, ms, ...a));
`)}`;
/** As NO_NETWORK, and the round that sends the daily report comes every 300 ms, but only while a file report-now is next to the data folder. */
const REPORT_ON_ASK = `data:text/javascript,${encodeURIComponent(`${decodeURIComponent(NO_NETWORK.slice('data:text/javascript,'.length))}
  import { existsSync } from 'node:fs';
  const every = globalThis.setInterval;
  globalThis.setInterval = (f, ms, ...a) => (ms === 60000 && String(f).includes('sendDailyReport') ? every(() => existsSync('report-now') && f(), 300) : every(f, ms, ...a));
`)}`;
const CTRADER = {
  NEONFX_CTRADER_CLIENT_ID: 'made-up-id',
  NEONFX_CTRADER_CLIENT_SECRET: 'made-up-secret',
  NEONFX_CTRADER_ACCESS_TOKEN: 'made-up-access',
  NEONFX_CTRADER_REFRESH_TOKEN: 'made-up-refresh',
};
const SIM_ON = { NEONFX_SIMULATOR: 'on' };
const MESSAGES = { NEONFX_WEBHOOK: 'http://owner.test/' };

// Starting a bot takes longer on a slow or busy computer, and most tests do it twice.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

interface OnDisk {
  savedAt?: number;
  account: AccountState;
  autopilot: AutopilotState;
}
let built = '';
let dir = '';
let bot: ChildProcess | null = null;
/** Other bots of a test: stopped after it, also when it fails. */
const others: ChildProcess[] = [];
let output = '';
let port = 0;

beforeAll(async () => {
  built = mkdtempSync(join(tmpdir(), 'neonfx-built-'));
  await build({ configFile: 'vite.bot.config.ts', logLevel: 'silent', build: { outDir: built, emptyOutDir: false } });
});
afterAll(() => rmSync(built, { recursive: true, force: true }));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'neonfx-bot-'));
  output = '';
});
afterEach(async () => {
  await stop('SIGKILL');
  for (const b of others.splice(0)) {
    if (b.exitCode !== null || b.signalCode !== null) continue;
    const gone = new Promise((r) => b.once('exit', r));
    b.kill('SIGKILL');
    await gone;
  }
  rmSync(dir, { recursive: true, force: true });
});

const path = (name: string) => join(dir, 'data', name);
const read = (name: string) => readFileSync(path(name), 'utf8');
const onDisk = () => JSON.parse(read('neonfx-state.json')) as OnDisk;

/** A paper account as a bot on a demo broker's prices leaves it: a closed trade, an open one and a waiting order. */
function account(): OnDisk {
  const m = new FakeMarket();
  const e = new TradingEngine(freshState({ ...DEFAULT_SETTINGS }, DEFAULT_GUARD), m);
  e.onTick();
  const buy = (symbol: string) => e.submit({ symbol, side: 'buy', units: 10_000, type: 'market', slPips: 20, tpPips: 40 }).ok;
  expect([buy('EURUSD'), e.close(e.state.positions[0].id).ok, buy('GBPUSD')]).toEqual([true, true, true]);
  expect(e.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'limit', price: 1.05, slPips: 20 }).ok).toBe(true);
  const saved: OnDisk = { account: e.state, autopilot: freshAutopilotState() };
  mkdirSync(path(''), { recursive: true });
  writeFileSync(path('neonfx-state.json'), JSON.stringify({ version: 1, savedAt: 0, ...saved, market: { t: 0, rates: null }, lab: { hof: [], stats: {} } }));
  return JSON.parse(JSON.stringify(saved)) as OnDisk;
}
/** What only prices can change, and what the bot may not touch without them. */
const trades = ({ account: a }: OnDisk) => [a.balance, a.positions, a.orders, a.history, a.day, a.nextId];

async function start(env: Record<string, string>, outsideWorld = NO_NETWORK): Promise<BotStatus> {
  // A port that is free now, picked by the system: never one that is in use.
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  bot = spawn(process.execPath, ['--import', outsideWorld, join(built, 'neonfx-bot.mjs')], {
    cwd: dir,
    // Nothing of this computer's own settings.
    env: { PATH: process.env.PATH, NEONFX_DATA: path(''), NEONFX_PORT: String(port), NEONFX_HOST: '127.0.0.1', NEONFX_MODE: 'auto', NEONFX_LAB_DUTY: '0.1', ...env },
  });
  for (const s of [bot.stdout, bot.stderr]) s?.on('data', (d: Buffer) => (output += d.toString()));
  for (const end = Date.now() + 40_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    if (bot.exitCode !== null) break;
    const s = await status().catch(() => null);
    if (s) return s;
  }
  throw new Error(`The bot did not start:\n${output}`);
}
const status = async () => (await (await fetch(`http://127.0.0.1:${port}/status`)).json()) as BotStatus;
async function api<T>(url: string, body?: unknown): Promise<[number, T]> {
  const headers = { 'x-neonfx-token': read('neonfx-token.txt').trim() };
  const r = await fetch(`http://127.0.0.1:${port}${url}`, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
  return [r.status, (await r.json()) as T];
}
async function stop(signal: NodeJS.Signals): Promise<void> {
  const b = bot;
  bot = null;
  if (!b || b.exitCode !== null || b.signalCode !== null) return;
  const gone = new Promise((r) => b.once('exit', r));
  b.kill(signal);
  await gone;
}
const check = (s: BotStatus, id: HealthItem['id']) => s.health!.items.find((i) => i.id === id)!;
const outside = () => [...output.matchAll(/^OUTSIDE (.+)$/gm)].map((m) => m[1]);

/** The bot runs without prices, says why, and leaves the account alone: also by hand, and over a restart. */
async function staysPaused(env: Record<string, string>, label: string, reason: RegExp): Promise<BotStatus> {
  const before = account();
  let s: BotStatus | null = null;
  for (let run = 0; run < 2; run++) {
    s = await start(env);
    await new Promise((r) => setTimeout(r, 1500)); // past the first rounds of prices and signals
    s = await status();
    expect([s.feed, s.marketOpen, s.lastPrice, s.summary?.realPrices]).toEqual([label, false, 0, false]);
    expect(s.closedReason).toMatch(reason);
    expect([check(s, 'broker').state, check(s, 'prices').state, s.health!.state]).toEqual(['fail', 'fail', 'fail']);
    expect(s.health!.items.map((i) => i.text).join()).not.toMatch(/simulated/i);
    // The lab may go on, but nothing is chosen on what it finds.
    expect([s.lab.provisional, s.lab.best, s.lab.validated, check(s, 'data').state]).toEqual([true, [], undefined, 'warn']);
    expect((await api('/api/market'))[0]).toBe(503);
    const [, live] = await api<{ real: boolean; quotes: unknown[] }>('/api/live?h=0');
    expect([live.real, live.quotes]).toEqual([false, []]);
    const id = before.account.positions[0].id;
    for (const op of [{ op: 'close', id }, { op: 'submit', req: { symbol: 'EURUSD', side: 'buy', units: 1000, type: 'market', slPips: 20 } }]) {
      expect((await api<EngineOpResult>('/api/engine', op))[1]).toMatchObject({ ok: false });
    }
    await stop('SIGTERM');
    expect(trades(onDisk())).toEqual(trades(before));
    expect([existsSync(path('neonfx-market.json.gz')), output.includes('Price source: SIM')]).toEqual([false, false]);
  }
  expect(output).not.toMatch(/made-up-|Crash|Fatal/);
  return s!;
}

describe('a bot with an account that was traded on the prices of a demo broker', () => {
  it('without any broker setting: pauses, says why and does not fall back on the simulator', async () => {
    const s = await staysPaused(MESSAGES, 'PAUSED · no broker is set up', /^The bot is paused: no broker is set up/);
    expect(check(s, 'mode')).toMatchObject({ state: 'ok', text: 'Paper account. No broker is set up, so no order can be sent' });
    expect([s.broker, s.autopilot.mode]).toEqual([null, 'strict']);
    expect(output).toMatch(/\[ERR\] The bot is paused: no broker is set up/);
    expect(output.match(/^SENT NEONFX · The bot is paused: no broker is set up/gm)).toHaveLength(2); // once each start
    expect(outside()).toEqual([]);
  });

  it('with the settings of docker-compose.yml and an empty .env: the same', async () => {
    // As compose fills them in, also the ones that are empty.
    const compose = readFileSync('docker-compose.yml', 'utf8');
    const env = Object.fromEntries([...compose.matchAll(/^ {6}(NEONFX_\w+): "(?:\$\{\w+:-(\w*)\}|([^"$]*))"/gm)].map((m) => [m[1], m[2] ?? m[3]]));
    expect(env).toMatchObject({ NEONFX_SIMULATOR: 'off', NEONFX_OANDA_TOKEN: '', NEONFX_CTRADER_CLIENT_ID: '', NEONFX_CTRADER_REFRESH_TOKEN: '', NEONFX_AUTO: 'on' });
    await staysPaused({ ...env, NEONFX_LANG: 'en', NEONFX_LAB_DUTY: '0.1' }, 'PAUSED · no broker is set up', /no broker is set up/);
    expect(outside()).toEqual([]);
  });

  it('with only part of the cTrader settings: pauses, also when the simulator is allowed', async () => {
    const s = await staysPaused({ ...SIM_ON, NEONFX_CTRADER_ACCESS_TOKEN: 'made-up-access' }, 'PAUSED · waiting for cTrader', /it waits for cTrader$/);
    expect(check(s, 'broker').text).toContain('Set both NEONFX_CTRADER_CLIENT_ID and NEONFX_CTRADER_CLIENT_SECRET');
    expect(output).toMatch(/\[WARN\] NEONFX_SIMULATOR is ignored/);
    expect(outside()).toEqual([]);
  });

  it('with cTrader\'s tokens still in the data folder: pauses, also when the simulator is allowed', async () => {
    mkdirSync(path(''), { recursive: true });
    writeFileSync(path('ctrader-tokens.json'), '{}');
    await staysPaused(SIM_ON, 'PAUSED · waiting for cTrader', /it waits for cTrader$/);
    expect(read('ctrader-tokens.json')).toBe('{}');
    expect(outside()).toEqual([]);
  });

  it('when the broker can\'t be reached: pauses, also when the simulator is allowed, and only tries its demo address', async () => {
    const s = await staysPaused({ ...SIM_ON, ...CTRADER }, 'PAUSED · waiting for cTrader', /it waits for cTrader$/);
    expect(check(s, 'broker').text).toMatch(/^Not connected with cTrader: Could not connect/);
    expect([...new Set(outside())]).toEqual(['wss://demo.ctraderapi.com:5036']);
  });
});

it('a bot whose state file is gone goes on with the account of the good copy, and shows it', async () => {
  const before = account();
  await start({});
  await stop('SIGTERM');
  rmSync(path('neonfx-state.json'));
  const s = await start(MESSAGES);
  expect([s.account.balance, s.account.trades, s.positions.map((p) => p.id)]).toEqual([before.account.balance, 1, [before.account.positions[0].id]]);
  const restored = 'The saved state is missing. Restored from neonfx-state.good.json of ';
  expect(check(s, 'save')).toMatchObject({ state: 'warn', text: expect.stringContaining(restored) }); // at once, before the first save
  expect([output.includes(`[ERR] ${restored}`), output.includes(`SENT NEONFX · ${restored}`)]).toEqual([true, true]);
  await stop('SIGTERM');
  expect(trades(onDisk())).toEqual(trades(before));
  expect(check(await start({}), 'save').text).not.toMatch(/missing/);
});

/** The same account a moment later: its open position was closed, with this result. */
function closed(state: OnDisk, net: number): OnDisk {
  const next = JSON.parse(JSON.stringify(state)) as OnDisk;
  const a = next.account;
  const [p] = a.positions.splice(0, 1);
  a.history.push({ ...a.history[0], id: a.nextId++, positionId: p.id, symbol: p.symbol, side: p.side, units: p.units, entry: p.entry, openTime: p.openTime, closeTime: p.openTime + 60_000, net });
  a.balance = Math.round((a.balance + p.openCommission + net) * 100) / 100;
  return { ...next, savedAt: (state.savedAt ?? 0) + 60_000 };
}
const put = (name: string, state: OnDisk) => writeFileSync(path(name), JSON.stringify({ version: 1, market: { t: 0, rates: null }, lab: { hof: [], stats: {} }, ...state }));
/** All that may hold a state. The locks (see locks) do not: they only say which bot uses the folder. */
const stateFiles = () => Object.fromEntries(readdirSync(path('')).filter((n) => n.startsWith('neonfx-state') && !n.includes('.lock-')).map((n) => [n, read(n)]));
const locks = () => readdirSync(path('')).filter((n) => n.startsWith('neonfx-state.lock-')).sort();
/** The locks, each with whether it says that it was given back: a lock keeps its name (see StateFile.release). */
const lockStates = () => locks().map((n) => `${n}${(JSON.parse(read(n)) as { given?: unknown }).given ? ' given back' : ''}`);

it('a bot whose state file is older than its copy goes on with the copy, once, and keeps both', async () => {
  const older = { ...account(), savedAt: Date.UTC(2026, 10, 30, 10) };
  const newer = closed(older, 12.34);
  put('neonfx-state.json', older);
  put('neonfx-state.good.json', newer);
  const before = stateFiles();
  for (let run = 0; run < 2; run++) {
    const started = Date.now();
    const s = await start(run ? {} : MESSAGES);
    // The trade is there once, the position is not open again, and nothing has been written over.
    expect([s.account.balance, s.account.trades, s.positions, check(s, 'save').state]).toEqual([newer.account.balance, 2, [], 'warn']);
    const wasOlder = 'The saved state of 2026-11-30T10:00:00\\.000Z is older than neonfx-state\\.good\\.json of 2026-11-30T10:01:00\\.000Z; it is kept as ';
    // After a kill it first waited until nothing touched the lock of the bot before it, and says so.
    const killed = 'A bot that used this data folder stopped without giving it back \\(neonfx-state\\.lock-1, started \\S+ by process \\d+ on .+\\)\\. This bot uses it now, and compares the files as after a power cut\\. ';
    expect(check(s, 'save').text).toMatch(new RegExp(`^${run ? killed : ''}${wasOlder}`));
    if (run) expect(Date.now() - started).toBeGreaterThanOrEqual(20_000);
    expect([stateFiles(), locks()]).toMatchObject([before, [`neonfx-state.lock-${run + 1}`]]);
    await stop('SIGKILL');
  }
  expect(output).toMatch(/^SENT NEONFX · The saved state of .+ is older than .+ Restored from neonfx-state\.good\.json/m);
  for (let run = 0; run < 2; run++) {
    const s = await start({});
    expect([s.account.balance, s.account.trades, s.positions]).toEqual([newer.account.balance, 2, []]);
    await stop('SIGTERM');
    expect(trades(onDisk())).toEqual(trades(newer));
  }
  expect(check(await start({}), 'save').text).not.toMatch(/older/);
  for (const content of Object.values(before)) expect(Object.values(stateFiles())).toContain(content);
});

it('a bot with two accounts that contradict each other waits for its owner, and touches neither of them', async () => {
  const start0 = { ...account(), savedAt: Date.UTC(2026, 10, 30, 10) };
  const [one, two] = [closed(start0, 12.34), closed(start0, -5)];
  put('neonfx-state.json', one);
  put('neonfx-state.good.json', two);
  const before = stateFiles();
  const everything = { ...SIM_ON, ...CTRADER, ...MESSAGES };
  for (const env of [everything, SIM_ON]) {
    output = '';
    let s = await start(env);
    await new Promise((r) => setTimeout(r, 1500));
    s = await status();
    expect([s.feed, s.marketOpen, s.lastPrice, s.summary?.realPrices]).toEqual(['PAUSED · waiting for its owner', false, 0, false]);
    expect(s.closedReason).toMatch(/^The bot is paused: it is not clear which saved account is the right one/);
    expect(['broker', 'prices', 'account', 'save'].map((id) => check(s, id as HealthItem['id']).state)).toEqual(['fail', 'fail', 'fail', 'fail']);
    // It says what is set up, and that it is not connected because it waits.
    expect([s.broker?.label ?? null, s.broker?.connected ?? null]).toEqual(env === everything ? ['cTrader: not connected', false] : [null, null]);
    expect(check(s, 'broker').text).toBe(env === everything ? `Not connected with cTrader: ${s.closedReason}` : 'No broker is set up, and the simulator is off');
    expect(check(s, 'save').text).toMatch(/It is not clear which saved account .+ neonfx-state\.json: saved .+; neonfx-state\.good\.json: saved .+ Stop the bot, move each file/);
    expect(s.health!.items.map((i) => i.text).join()).not.toMatch(/simulated|Saved \d+ \w+ ago/i);
    expect((await api('/api/market'))[0]).toBe(503);
    // Nothing can be done by hand either: not with a trade, an order or a setting.
    const { guard, settings } = one.account;
    const ops = [
      { op: 'submit', req: { symbol: 'EURUSD', side: 'buy', units: 1000, type: 'market', slPips: 20 } },
      { op: 'closeIds', ids: [1, 2, 3] },
      { op: 'cancelOrder', id: one.account.orders[0].id },
      { op: 'config', guard: { ...guard, maxPositions: 1 }, leverage: 5, commissionPerLot: settings.commissionPerLot },
    ];
    for (const op of ops) expect([op.op, (await api<EngineOpResult>('/api/engine', op))[1]]).toEqual([op.op, { ok: false, error: s.closedReason }]);
    const was = (await status()).lab.running;
    expect(await api('/api/control', { lab: !was })).toEqual([409, { ok: false, error: s.closedReason }]);
    s = await status();
    expect([s.lab.running, s.autopilot.deployments]).toEqual([was, []]);
    await stop('SIGTERM');
    // No connection was even tried, and the two files are as they were.
    expect(outside()).toEqual([]);
    expect(stateFiles()).toMatchObject(before);
    expect(Object.keys(stateFiles())).toHaveLength(4);
    // Waiting, it still had the folder: another bot could not start on it. Now it has given it back.
    expect(lockStates()).toEqual([expect.stringMatching(/^neonfx-state\.lock-\d+ given back$/)]);
    expect([existsSync(path('neonfx-market.json.gz')), existsSync(path('ctrader-tokens.json')), /made-up-|Crash|Fatal|State saved/.test(output)]).toEqual([false, false, false]);
    if (env !== everything) continue;
    const sent = output.match(/^SENT .+$/gm)!;
    expect(sent.map((m) => m.slice(0, 60))).toEqual(['SENT NEONFX · It is not clear which saved account is the rig', expect.stringMatching(/^SENT NEONFX bot stopped/)]);
    expect(sent[1]).toContain('Nothing was saved: the bot was waiting for its owner');
  }
  // The owner keeps the copy, so the other one is moved away.
  renameSync(path('neonfx-state.json'), join(dir, 'not-this-one.json'));
  const s = await start({});
  expect([s.account.balance, s.account.trades, s.positions, s.feed]).toEqual([two.account.balance, 2, [], 'PAUSED · no broker is set up']);
  await stop('SIGTERM');
  expect(trades(onDisk())).toEqual(trades(two));
});

it('a bot with the same account twice, and other strategies and lessons, waits as well, and says what is different', async () => {
  const one = { ...account(), savedAt: Date.UTC(2026, 10, 30, 10) };
  const two = JSON.parse(JSON.stringify(one)) as OnDisk;
  two.savedAt! += 3_600_000;
  two.autopilot.blacklist.push('a rule that lost too much');
  for (const files of [
    { 'neonfx-state.json': one, 'neonfx-state.good.json': two },
    { 'neonfx-state.json': two, 'neonfx-state.json.tmp': one },
  ]) {
    rmSync(path(''), { recursive: true });
    mkdirSync(path(''));
    for (const [name, state] of Object.entries(files)) put(name, state);
    const before = stateFiles();
    for (let run = 0; run < 2; run++) {
      const s = await start(run ? { ...SIM_ON, ...CTRADER } : SIM_ON);
      expect([s.feed, s.health!.state, check(s, 'save').state]).toEqual(['PAUSED · waiting for its owner', 'fail', 'fail']);
      expect(check(s, 'save').text).toMatch(/1 lessons|0 lessons, 0 benched for good.+0 lessons, 1 benched for good|0 lessons, 1 benched for good.+0 lessons, 0 benched for good/);
      expect(check(s, 'save').text).toContain('. Not the same in each: autopilot. Kept as ');
      await new Promise((r) => setTimeout(r, 1500));
      await stop('SIGTERM');
      expect(stateFiles()).toMatchObject(before);
      expect([Object.keys(stateFiles()).length, outside()]).toEqual([4, []]);
    }
  }
});

it('a bot with damaged strategies never starts with empty ones, also when it is the only file', async () => {
  const good = account();
  const broken = JSON.parse(JSON.stringify(good)) as OnDisk;
  (broken.autopilot as { blacklist: unknown }).blacklist = { not: 'a list' };
  put('neonfx-state.json', broken);
  const before = stateFiles();
  const s = await start(SIM_ON);
  expect([s.feed, check(s, 'save').state, (await api<EngineOpResult>('/api/engine', { op: 'closeIds', ids: [1] }))[1].ok]).toEqual(['PAUSED · waiting for its owner', 'fail', false]);
  expect(check(s, 'save').text).toContain("neonfx-state.json can't be used (the strategies in it are not valid), but the account in it is valid: balance ");
  await stop('SIGTERM');
  expect(stateFiles()).toMatchObject(before);
});

it('a bot keeps what only a newer version knows, also after it has saved and restarted', async () => {
  const state = account();
  const other = { id: 'other', genome: { strategy: 'of a newer version', params: {} }, desc: 'x', score: 1 };
  put('neonfx-state.json', { ...state, lab: { hof: [other], stats: { tested: 7, later: 'stats' }, later: 'lab' }, later: { kept: [1, 2] }, account: { ...state.account, later: 'account' }, autopilot: { ...state.autopilot, later: 'autopilot' } } as never);
  for (let run = 0; run < 2; run++) {
    expect(check(await start({}), 'save').state).not.toBe('fail');
    await stop('SIGTERM');
    expect(onDisk()).toMatchObject({ lab: { hof: [other], stats: { tested: 7, later: 'stats' }, later: 'lab' }, later: { kept: [1, 2] }, account: { later: 'account' }, autopilot: { later: 'autopilot' } });
    expect(trades(onDisk())).toEqual(trades(state));
  }
});

it('a running bot whose state file is replaced stops at once, keeps both, and still waits after a restart', async () => {
  account();
  const before = onDisk();
  let s = await start({ ...SIM_ON, ...MESSAGES });
  for (const end = Date.now() + 20_000; check(s, 'save').state === 'unknown' && Date.now() < end; s = await status()) await new Promise((r) => setTimeout(r, 200));
  expect([s.feed.startsWith('SIM · '), s.marketOpen === null]).toEqual([true, false]);
  expect((await api('/api/control', { lab: false }))[0]).toBe(200); // this saves
  const own = onDisk();
  // Its owner puts another state back, with the same account and one more benched rule.
  const theirs = { ...before, autopilot: { ...before.autopilot, blacklist: ['a rule that lost too much'] } };
  put('neonfx-state.json', theirs);
  const there = read('neonfx-state.json');
  // Not even the first thing that is asked of it is done.
  expect((await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id: before.account.orders[0].id }))[1]).toEqual({ ok: false, error: expect.stringMatching(/^The bot is paused: it is not clear/) });
  s = await status();
  const still = (x: BotStatus) => [x.account.balance, x.account.trades, x.positions.map((p) => [p.id, p.sl, p.tp])];
  const held = still(s);
  expect([s.feed, s.marketOpen, s.lastPrice, s.health!.state]).toEqual(['PAUSED · waiting for its owner', false, 0, 'fail']);
  expect(check(s, 'save').text).toMatch(/neonfx-state\.json was changed by something else while the bot was running.+neonfx-state\.unsaved-\w+\.json: saved .+Stop the bot, move each file/);
  expect((await api('/api/market'))[0]).toBe(503);
  // Asked for something, it says that it does not do it, and why.
  expect(await api('/api/control', { lab: true })).toEqual([409, { ok: false, error: s.closedReason }]);
  await new Promise((r) => setTimeout(r, 2500));
  s = await status();
  expect([still(s), s.lab.running]).toEqual([held, false]);
  await stop('SIGTERM');
  expect([read('neonfx-state.json'), output.match(/^SENT .*was changed by something else/gm)?.length]).toEqual([there, 1]);
  expect(output).toMatch(/^SENT NEONFX bot stopped \(SIGTERM\)\. Nothing was saved: the bot was waiting for its owner\.$/m);
  expect([/Crash|Fatal|State saved/.test(output), existsSync(path('neonfx-market.json.gz'))]).toEqual([false, false]);
  const unsaved = Object.keys(stateFiles()).filter((n) => /^neonfx-state\.unsaved-\w{12}\.json$/.test(n));
  expect(unsaved).toHaveLength(1);
  const kept = JSON.parse(read(unsaved[0])) as OnDisk;
  expect([kept.savedAt! > own.savedAt!, kept.autopilot.blacklist, kept.account.history.length, kept.account.balance]).toEqual([true, [], held[1], held[0]]);
  // The restart does not choose either. Its owner does, and then it goes on with that one.
  expect((await start(SIM_ON)).feed).toBe('PAUSED · waiting for its owner');
  await stop('SIGTERM');
  for (const n of ['neonfx-state.good.json', unsaved[0]]) renameSync(path(n), join(dir, n));
  const next = await start({});
  expect([next.feed, next.autopilot.benched]).toEqual(['PAUSED · no broker is set up', 1]);
  await stop('SIGTERM');
  expect(onDisk().autopilot.blacklist).toEqual(theirs.autopilot.blacklist);
});

it.each(['neonfx-state.json.tmp', 'neonfx-state.good.json', 'neonfx-state.good.json.tmp'])('a running bot next to which something else writes another %s stops at once, and a restart does not choose', async (name) => {
  account();
  const before = onDisk();
  await start({ ...SIM_ON, ...MESSAGES });
  expect((await api('/api/control', { lab: false }))[0]).toBe(200); // this saves
  const mine = read('neonfx-state.json');
  put(name, { ...before, autopilot: { ...before.autopilot, blacklist: ['a rule that lost too much'] } });
  const theirs = read(name);
  expect((await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id: before.account.orders[0].id }))[1].ok).toBe(false);
  const s = await status();
  expect([s.feed, s.marketOpen, s.health!.state]).toEqual(['PAUSED · waiting for its owner', false, 'fail']);
  expect(check(s, 'save').text).toContain(`${name} was changed by something else while the bot was running`);
  await new Promise((r) => setTimeout(r, 1500));
  await stop('SIGTERM');
  expect([output.match(/^SENT .*was changed by something else/gm)?.length, /Crash|Fatal|State saved/.test(output)]).toEqual([1, false]);
  for (let run = 0; run < 2; run++) {
    // Nothing was written over, and everything is kept under its own name as well.
    expect(read(name)).toBe(theirs);
    if (name !== 'neonfx-state.good.json') expect(read('neonfx-state.json')).toBe(mine);
    expect(Object.values(stateFiles()).filter((x) => x === theirs)).toHaveLength(2);
    expect((await start(SIM_ON)).feed).toBe('PAUSED · waiting for its owner');
    await stop('SIGTERM');
  }
});

/** Every run of a bot that saved any of the state files (a state put there by hand is `text:` and its hash). */
function savedBy(): Set<string> {
  const found = new Set<string>();
  for (const x of Object.values(stateFiles())) for (const [run] of (JSON.parse(x) as { line?: [string, number][] }).line ?? []) if (!run.startsWith('text:')) found.add(run);
  return found;
}
const PAUSED = 'PAUSED · waiting for its owner';
/** As the health check of saving says it. */
const OTHER_BOT = /^The state is not saved: Another NEONFX bot uses this data folder \(neonfx-state\.lock-1, started \S+ by process \d+ on .+\), so this one does nothing: it does not trade, it does not save and it writes over nothing\. Stop one of them\. Start this one again only after the other one has stopped$/;

it('a second bot on the folder of one that runs does nothing at all, and the first one goes on as if it were alone', async () => {
  account();
  const [orders, id] = [onDisk().account.orders.length, onDisk().account.orders[0].id];
  await start(SIM_ON);
  const [first, firstPort] = [bot!, port];
  others.push(first);
  bot = null;
  // From here on `output` is what the second one says.
  let firstSaid = output;
  for (const x of [first.stdout, first.stderr]) {
    x?.removeAllListeners('data');
    x?.on('data', (d: Buffer) => (firstSaid += d.toString()));
  }
  output = '';
  try {
    const second = await start({ ...SIM_ON, ...CTRADER, ...MESSAGES });
    // It says why, and does nothing: not with prices, not with a broker and not by hand.
    expect([second.feed, second.marketOpen, second.closedReason, check(second, 'save').state]).toEqual([PAUSED, false, ANOTHER_BOT, 'fail']);
    expect(check(second, 'save').text).toMatch(OTHER_BOT);
    expect((await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id }))[1]).toEqual({ ok: false, error: ANOTHER_BOT });
    expect(output).toMatch(/^SENT NEONFX · Another NEONFX bot uses this data folder/m);
    // The first one goes on as before: it trades, and can be asked to.
    port = firstPort;
    const s = await status();
    expect([s.feed.startsWith('SIM · '), s.closedReason === ANOTHER_BOT]).toEqual([true, false]);
    expect((await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id }))[1].ok).toBe(true);
    await new Promise((r) => setTimeout(r, 1500));
    expect([(await status()).feed.startsWith('SIM · '), onDisk().account.orders.length]).toEqual([true, orders - 1]);
    // Nothing on disk is of the second one: no state, no file kept aside, no lock, no prices and no tokens.
    expect([savedBy().size, Object.keys(stateFiles()).filter((n) => /unsaved|original|unreadable/.test(n)), locks()]).toEqual([1, [], ['neonfx-state.lock-1']]);
    expect([outside(), existsSync(path('ctrader-tokens.json'))]).toEqual([[], false]);
  } finally {
    await stop('SIGTERM'); // the second one: it gives back nothing that is not its own
  }
  // Not a line in the log of the first one either: the second one only says it on its own output.
  expect([read('neonfx.log').match(/NEONFX bot starting/g)?.length, /Another NEONFX bot uses this data folder/.test(read('neonfx.log'))]).toEqual([1, false]);
  expect(output).toMatch(/\[ERR\] Another NEONFX bot uses this data folder/);
  expect([locks(), output]).toEqual([['neonfx-state.lock-1'], expect.stringMatching(/SENT NEONFX bot stopped \(SIGTERM\)\. Nothing was saved: the bot was waiting for its owner\./)]);
  port = firstPort;
  expect([(await status()).feed.startsWith('SIM · '), savedBy().size]).toEqual([true, 1]);
  const gone = new Promise((r) => first.once('exit', r));
  first.kill('SIGTERM');
  await gone;
  expect([lockStates(), /Crash|Fatal|PAUSED|another NEONFX bot/i.test(firstSaid)]).toEqual([['neonfx-state.lock-1 given back'], false]);
  // The next start is at once, without a word, and goes on with what the first one did.
  const next = await start(SIM_ON);
  expect([next.feed.startsWith('SIM · '), check(next, 'save').state === 'fail', locks()]).toEqual([true, false, ['neonfx-state.lock-2']]);
  expect(onDisk().account.orders.length).toBe(orders - 1);
});

it('two bots that start at the same moment: one of them trades, the other one touches nothing', async () => {
  account();
  // As in a folder where a bot has run before: it has a token to ask the bots with.
  writeFileSync(path('neonfx-token.txt'), 'a-token-that-is-long-enough\n');
  const free = async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const p = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    return p;
  };
  const ports = [await free(), await free()];
  // Both on one weekday clock: the market is open, so the bot that trades has ticks that make it save.
  const weekday = onWeekday(NO_NETWORK, Date.now());
  const bots = ports.map((p) =>
    spawn(process.execPath, ['--import', weekday, join(built, 'neonfx-bot.mjs')], {
      cwd: dir,
      env: { PATH: process.env.PATH, NEONFX_DATA: path(''), NEONFX_PORT: String(p), NEONFX_HOST: '127.0.0.1', NEONFX_MODE: 'auto', NEONFX_LAB_DUTY: '0.1', ...SIM_ON },
    }),
  );
  others.push(...bots);
  let said = '';
  for (const b of bots) for (const x of [b.stdout, b.stderr]) x?.on('data', (d: Buffer) => (said += d.toString()));
  try {
    const seen: BotStatus[] = [];
    for (const p of ports) {
      port = p;
      for (const end = Date.now() + 40_000; !seen[ports.indexOf(p)] && Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
        const s = await status().catch(() => null);
        if (s) seen.push(s);
      }
    }
    expect(seen).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 1500));
    const feeds: string[] = [];
    for (const p of ports) {
      port = p;
      feeds.push((await status()).feed);
    }
    // Exactly one of them waits, because of the other one; the other one trades.
    expect(feeds.filter((f) => f === PAUSED)).toHaveLength(1);
    expect(feeds.filter((f) => f.startsWith('SIM · '))).toHaveLength(1);
    port = ports[feeds.indexOf(PAUSED)];
    const waiting = await status();
    expect([waiting.closedReason, check(waiting, 'save').text]).toEqual([ANOTHER_BOT, expect.stringMatching(OTHER_BOT)]);
    expect([savedBy().size, locks()]).toEqual([1, ['neonfx-state.lock-1']]);
    expect(Object.keys(stateFiles()).filter((n) => /unsaved|original|unreadable/.test(n))).toEqual([]);
  } finally {
    for (const b of bots) {
      const gone = new Promise((r) => b.once('exit', r));
      b.kill('SIGTERM');
      await gone;
    }
  }
  expect([lockStates(), /Crash|Fatal/.test(said)]).toEqual([['neonfx-state.lock-1 given back'], false]);
});

it('a running bot whose folder another bot takes over stops at once: it trades nothing, writes nothing over, and gives back nothing that is not its own', async () => {
  account();
  const before = onDisk();
  await start({ ...SIM_ON, ...MESSAGES });
  expect((await api('/api/control', { lab: false }))[0]).toBe(200); // this saves
  const [main, copy] = [read('neonfx-state.json'), read('neonfx-state.good.json')];
  expect(locks()).toEqual(['neonfx-state.lock-1']);
  // Another bot takes the folder over: a newer lock, which it keeps touching.
  writeFileSync(path('neonfx-state.lock-2'), '{}');
  const alive = setInterval(() => {
    const t = Date.now() / 1000;
    utimesSync(path('neonfx-state.lock-2'), t, t);
  }, 300);
  try {
    // Not even the first thing that is asked of it is done.
    expect((await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id: before.account.orders[0].id }))[1]).toEqual({ ok: false, error: TAKEN_OVER });
    let s = await status();
    expect([s.feed, s.marketOpen, s.lastPrice, s.closedReason, s.health!.state]).toEqual([PAUSED, false, 0, TAKEN_OVER, 'fail']);
    expect(check(s, 'save').text).toMatch(/^The state is not saved: Another bot has taken over this data folder \(neonfx-state\.lock-2 is newer than neonfx-state\.lock-1 of this bot\), so nothing is traded or saved/);
    const still = (x: BotStatus) => [x.account.balance, x.account.trades, x.positions.map((p) => [p.id, p.sl, p.tp])];
    const held = still(s);
    expect(await api('/api/control', { lab: true })).toEqual([409, { ok: false, error: TAKEN_OVER }]);
    await new Promise((r) => setTimeout(r, 2500)); // rounds of prices, signals and the autopilot
    s = await status();
    expect([still(s), s.lab.running]).toEqual([held, false]);
    await stop('SIGTERM');
  } finally {
    clearInterval(alive);
  }
  // Nothing was written over. Each file is also kept as it was, and what it had not saved yet under a name of its own.
  expect([read('neonfx-state.json'), read('neonfx-state.good.json')]).toEqual([main, copy]);
  expect(Object.keys(stateFiles()).filter((n) => !/^neonfx-state\.(json|good\.json|unsaved-\w{12}\.json|\S*original-\w{12}\.json)$/.test(n))).toEqual([]);
  expect(Object.values(stateFiles()).filter((x) => x === main)).toHaveLength(2);
  // Its lock stays as it is: the folder is not its own to give back.
  expect(locks()).toEqual(['neonfx-state.lock-1', 'neonfx-state.lock-2']);
  expect(output).toMatch(/^SENT NEONFX · Could not save state: Another bot has taken over this data folder/m);
  expect(output).toMatch(/^SENT NEONFX bot stopped \(SIGTERM\)\. Nothing was saved: the bot was waiting for its owner\.$/m);
  expect(/Crash|Fatal|State saved/.test(output)).toBe(false);
});

it('the autopilot round on its own: a bot whose folder is taken over decides nothing more, also when no trading round comes first', async () => {
  account();
  await start({ ...SIM_ON, ...MESSAGES }, NO_TRADING_ROUND);
  const main = read('neonfx-state.json');
  // The trading round, which looks at the lock every second, does not run here.
  writeFileSync(path('neonfx-state.lock-2'), '{}'); // another bot takes the folder over
  const t0 = Date.now();
  const said = output.length;
  let s = await status();
  for (; s.closedReason !== TAKEN_OVER && Date.now() - t0 < 9000; s = await status()) await new Promise((r) => setTimeout(r, 100));
  // The first autopilot round after it (they come every 5 s) stopped the bot, before it decided anything.
  expect([s.closedReason, s.feed, Date.now() - t0 < 7000]).toEqual([TAKEN_OVER, PAUSED, true]);
  const decided = (x: BotStatus) => JSON.stringify([x.autopilot, x.account.balance, x.account.trades, x.positions.map((p) => [p.id, p.sl, p.tp])]);
  const frozen = decided(s);
  await new Promise((r) => setTimeout(r, 5500)); // one more autopilot round
  s = await status();
  expect([decided(s), s.closedReason]).toEqual([frozen, TAKEN_OVER]);
  expect(read('neonfx-state.json')).toBe(main);
  expect(output.slice(said)).not.toMatch(/AUTOPILOT|LAB commission|switched back ON/);
  await stop('SIGTERM');
  expect([read('neonfx-state.json'), /Crash|Fatal|State saved/.test(output)]).toEqual([main, false]);
});

it('a data folder that does not answer for a moment: nothing is done until it does, and then the bot goes on as the owner', async () => {
  account();
  const before = onDisk();
  await start({ ...SIM_ON, ...MESSAGES });
  const id = before.account.orders[0].id;
  // The folder can't be listed any more; its files can still be read and written.
  chmodSync(path(''), 0o300);
  try {
    expect((await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id }))[1]).toEqual({ ok: false, error: IN_DOUBT });
    await new Promise((r) => setTimeout(r, 1500));
    expect((await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id }))[1]).toEqual({ ok: false, error: IN_DOUBT });
    expect((await status()).closedReason === TAKEN_OVER).toBe(false);
  } finally {
    chmodSync(path(''), 0o700);
  }
  // It answers again within ten looks: the bot is still the owner, and does what is asked.
  expect((await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id }))[1]).toEqual({ ok: true });
  const s = await status();
  expect([s.feed.startsWith('SIM · '), s.closedReason === IN_DOUBT, onDisk().account.orders.length]).toEqual([true, false, before.account.orders.length - 1]);
  expect(output).toMatch(/Trading waits: this bot can't check now that it still owns its data folder \(.*EACCES/);
  expect(output).toMatch(/This bot can check again that it owns its data folder: trading goes on/);
  await stop('SIGTERM');
  expect([lockStates(), /Crash|Fatal/.test(output)]).toEqual([['neonfx-state.lock-1 given back'], false]);
});

// Also without prices: the look at the files does not wait for a broker.
for (const [where, prices] of [['on the simulator', SIM_ON], ['without a broker', {}]] as const) {
it(`a save that came by while the data folder did not answer is made as soon as it does: until then the bot does not say that the state is saved (${where})`, async () => {
  account();
  const order = onDisk().account.orders[0].id;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const op = async (x: unknown) => (await api<EngineOpResult>('/api/engine', x))[1];
  /** Which file the state file is now: every save puts a new one in its place. */
  const file = () => {
    const f = statSync(path('neonfx-state.json'));
    return `${f.ino} ${f.mtimeMs}`;
  };
  const save = async () => check(await status(), 'save');
  const saveNumber = () => (onDisk() as OnDisk & { line: [string, number][] }).line.at(-1)![1];
  // Nothing but the save of every 30 seconds can save here, and that one only comes when this test
  // asks for it: the autopilot is off, and the account has no position or order left to trade.
  // Without a broker there are no prices: nothing trades, and the open position can't be closed.
  // On the simulator the position must be closed, which needs an open market: a weekday clock.
  let s = await start({ ...prices, ...MESSAGES, NEONFX_AUTO_LOCK: 'off', NEONFX_AUTO: 'off' }, where === 'on the simulator' ? onWeekday(SAVE_ON_USR2, Date.now()) : SAVE_ON_USR2);
  const priced = s.feed.startsWith('SIM · ');
  const feed = s.feed;
  expect([priced, s.marketOpen === false || priced]).toEqual([where === 'on the simulator', true]);
  expect(await op({ op: 'cancelOrder', id: order })).toEqual({ ok: true });
  for (const end = Date.now() + 10_000; priced && s.positions.length && Date.now() < end; s = await status()) {
    for (const p of s.positions) await op({ op: 'close', id: p.id });
    await sleep(100);
  }
  bot!.kill('SIGUSR2');
  for (const end = Date.now() + 10_000; ((await save()).state !== 'ok' || onDisk().account.orders.length) && Date.now() < end; ) await sleep(50);
  await sleep(300); // a save right after the last trade has been made by now
  const open = priced ? 0 : 1;
  expect([(await save()).state, s.autopilot.enabled, s.positions.length, onDisk().account.positions.length, onDisk().account.orders.length]).toEqual(['ok', false, open, open, 0]);
  const before = file();
  const state = read('neonfx-state.json');
  const made = saveNumber();
  // The folder can't be listed any more, and the save comes by.
  chmodSync(path(''), 0o300);
  try {
    expect(await op({ op: 'cancelOrder', id: order })).toEqual({ ok: false, error: IN_DOUBT });
    bot!.kill('SIGUSR2');
    for (const end = Date.now() + 5000; (await save()).state !== 'fail' && Date.now() < end; ) await sleep(50);
    expect((await save()).text).toMatch(/^The state is not saved: This bot can't check that it still owns the data folder, so nothing is saved now/);
  } finally {
    chmodSync(path(''), 0o700);
  }
  expect([file(), read('neonfx-state.json')]).toEqual([before, state]);
  // It answers again. What follows can only be the bot making that save again.
  const t0 = Date.now();
  /** Each time the bot said that the state is saved while the state file was still the one from before that save. */
  const tooEarly: string[] = [];
  let written = false;
  while (!written && Date.now() - t0 < 6000) {
    const said = await save();
    written = file() !== before;
    if (said.state === 'ok' && !written) tooEarly.push(said.text);
    await sleep(25);
  }
  expect([tooEarly, written, Date.now() - t0 < 4000]).toEqual([[], true, true]);
  s = await status();
  expect([check(s, 'save').state, s.closedReason === IN_DOUBT, s.feed]).toEqual(['ok', false, feed]);
  expect(check(s, 'save').text).toMatch(/^Saved \d seconds ago$/);
  // The one that failed had a number too, so this is the second save after the last good one.
  expect([saveNumber() - made, onDisk().savedAt! > (JSON.parse(state) as OnDisk).savedAt!]).toEqual([2, true]);
  expect(output).toMatch(/Could not save state: This bot can't check that it still owns the data folder, so nothing is saved now/);
  expect(output).toMatch(/The state is saved again/);
  // It is made once, and not at every look from then on.
  await sleep(2500);
  expect(saveNumber() - made).toBe(2);
  await stop('SIGTERM');
  expect([lockStates(), /Crash|Fatal/.test(output)]).toEqual([['neonfx-state.lock-1 given back'], false]);
});
}

it('a lock that can not be looked at is not taken for gone: the bot does nothing, says why, and takes no lock of its own', async () => {
  account();
  symlinkSync('neonfx-state.lock-1', path('neonfx-state.lock-1')); // a link to itself: looking at it fails (ELOOP)
  const state = read('neonfx-state.json');
  const s = await start({ ...SIM_ON, ...MESSAGES });
  expect([s.feed, s.closedReason, check(s, 'save').state]).toEqual([PAUSED, CANT_CLAIM, 'fail']);
  expect(check(s, 'save').text).toMatch(/^The state is not saved: This bot can't check whether another bot uses this data folder \(neonfx-state\.lock-1: ELOOP/);
  // It writes no terminal token either, so nothing can be asked of it.
  const asked = await fetch(`http://127.0.0.1:${port}/api/engine`, { method: 'POST', headers: { 'x-neonfx-token': 'a-made-up-token-123456' }, body: JSON.stringify({ op: 'cancelOrder', id: 1 }) });
  expect([asked.status, existsSync(path('neonfx-token.txt'))]).toEqual([401, false]);
  expect(output).toMatch(/No terminal token is saved: this bot may not write its data folder now/);
  await stop('SIGTERM');
  expect([locks(), read('neonfx-state.json'), existsSync(path('neonfx.log'))]).toEqual([['neonfx-state.lock-1'], state, false]);
});

describe('a data folder of which it is not known that the bot owns it: nothing in it changes, also not the log', () => {
  const LOG = 'neonfx.log';
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /**
   * Every file in the data folder, with all that a write could change (inode, size, time, content),
   * and the folder itself (a name made or removed changes it). While the folder can't be listed,
   * by the names given; a file that can't be read is marked as such.
   */
  function filesIn(names = readdirSync(path('')).sort(), folder = true): Record<string, string> {
    const of = (n: string) => {
      const f = statSync(path(n));
      if (f.isDirectory()) return `folder ${f.ino} ${f.mtimeMs}`;
      let sum = 'unreadable';
      try {
        sum = createHash('sha256').update(readFileSync(path(n))).digest('hex');
      } catch {
        /* it can't be read now: what else is known of it is compared */
      }
      return `${f.ino} ${f.size} ${f.mtimeMs} ${sum}`;
    };
    const d = statSync(path(''));
    return { ...(folder ? { '.': `${d.ino} ${d.mtimeMs}` } : {}), ...Object.fromEntries(names.map((n) => [n, of(n)])) };
  }
  /** A bot that ran on the account and stopped: a log, a terminal token, the state, its copy and a lock given back. */
  async function ranBefore(): Promise<void> {
    account();
    await start(MESSAGES);
    await stop('SIGTERM');
    expect([existsSync(path(LOG)), existsSync(path('neonfx-token.txt')), lockStates()]).toEqual([true, true, ['neonfx-state.lock-1 given back']]);
  }
  async function until(done: () => Promise<boolean> | boolean, ms = 9000): Promise<void> {
    for (const end = Date.now() + ms; !(await done()) && Date.now() < end; ) await sleep(100);
    expect(await done()).toBe(true);
  }

  it('it can not be listed when the bot starts: the bot does nothing, says why on its own output only, and changes no file; once it can, a start goes on as before', async () => {
    await ranBefore();
    const before = filesIn();
    output = '';
    chmodSync(path(''), 0o300); // its files can still be read and written by name
    try {
      const s = await start(MESSAGES);
      expect([s.feed, s.closedReason]).toEqual([PAUSED, CANT_CLAIM]);
      expect(output).toMatch(/\[ERR\] This bot can't check whether another bot uses this data folder \(EACCES: [^)]*\), so it does nothing: it does not trade, it does not save and it writes over nothing/);
      await sleep(1500); // its rounds, and its saves would come now
      await stop('SIGTERM');
    } finally {
      chmodSync(path(''), 0o700);
    }
    expect([filesIn(), /Fatal|Crash/.test(output)]).toEqual([before, false]);
    // Once it can be listed, the next start claims the folder and writes its log, as always.
    output = '';
    const s = await start(MESSAGES);
    expect([s.closedReason === CANT_CLAIM, locks()]).toEqual([false, ['neonfx-state.lock-2']]);
    expect(read(LOG).match(/NEONFX bot starting/g)).toHaveLength(2);
    await stop('SIGTERM');
  });

  it('a start that fails while the bot checks the folder: the fatal error is said on its own output only, and no file but its own new lock changes', async () => {
    await ranBefore();
    const before = filesIn(undefined, false);
    output = '';
    await expect(start(MESSAGES, LIST_FAILS_AFTER_CLAIM)).rejects.toThrow(/The bot did not start/);
    expect([bot?.exitCode ?? null, output]).toEqual([1, expect.stringMatching(/\[ERR\] Fatal: .*EIO: i\/o error, scandir/)]);
    const after = filesIn(undefined, false);
    // The lock it made stays: it can't be given back, so the next bot waits until it stands still.
    expect(Object.keys(after).filter((n) => !(n in before))).toEqual(['neonfx-state.lock-2']);
    delete after['neonfx-state.lock-2'];
    expect(after).toEqual(before);
    expect(read(LOG)).not.toMatch(/Fatal|EIO/);
  });

  it('while it can not check that it owns its folder, it writes nothing to the log and does not rotate it; once it can, it does again', async () => {
    account();
    await start({ ...SIM_ON, ...MESSAGES });
    chmodSync(path(''), 0o300);
    try {
      await until(async () => (await status()).closedReason === IN_DOUBT);
      // A log that is due to be rotated: more than 5 MB.
      appendFileSync(path(LOG), `${'x'.repeat(5.5 * 1024 * 1024)}\n`);
      const log = filesIn([LOG]);
      const said = output.length;
      // Something it says now, and a round of each kind.
      expect((await api('/api/control', { lab: false }))[0]).toBe(409);
      await sleep(1500);
      expect(output.slice(said)).toMatch(/Request from the terminal refused/);
      expect([filesIn([LOG]), existsSync(path(`${LOG}.1`))]).toEqual([log, false]);
    } finally {
      chmodSync(path(''), 0o700);
    }
    // Once it can check again, it is the owner: it rotates the log and writes it again.
    await until(() => existsSync(path(`${LOG}.1`)) && /This bot can check again that it owns its data folder/.test(read(LOG)));
    expect(read(LOG)).not.toMatch(/Request from the terminal refused/);
    await stop('SIGTERM');
  });

  for (const [what, block, unblock] of [
    ['the folder can not be listed', () => chmodSync(path(''), 0o300), () => chmodSync(path(''), 0o700)],
    ['the lock of the first one can not be read', () => chmodSync(path('neonfx-state.lock-1'), 0o000), () => chmodSync(path('neonfx-state.lock-1'), 0o644)],
  ] as const) {
    it(`a second bot while ${what}: it is refused and changes nothing, and the first one stays the owner with its files as they were`, async () => {
      account();
      await start({ ...SIM_ON, ...MESSAGES });
      const [first, firstPort] = [bot!, port];
      others.push(first);
      bot = null;
      let firstSaid = output;
      for (const x of [first.stdout, first.stderr]) {
        x?.removeAllListeners('data');
        x?.on('data', (d: Buffer) => (firstSaid += d.toString()));
      }
      const firstStatus = async () => (await (await fetch(`http://127.0.0.1:${firstPort}/status`)).json()) as BotStatus;
      const names = readdirSync(path('')).sort();
      const token = read('neonfx-token.txt');
      block();
      try {
        // The first one can't check it now either: it waits, and writes nothing.
        await until(async () => (await firstStatus()).closedReason === IN_DOUBT);
        const before = filesIn(names);
        output = '';
        const second = await start({ ...SIM_ON, ...MESSAGES });
        expect([second.feed, second.closedReason]).toEqual([PAUSED, CANT_CLAIM]);
        expect(output).toMatch(/\[ERR\] This bot can't check whether another bot uses this data folder/);
        await sleep(1500);
        await stop('SIGTERM');
        expect(filesIn(names)).toEqual(before);
      } finally {
        unblock();
      }
      // The first one goes on as the owner: its lock, its token and its log hold nothing of the second.
      await until(async () => (await firstStatus()).closedReason !== IN_DOUBT);
      const s = await firstStatus();
      expect([s.feed.startsWith('SIM · '), s.closedReason === TAKEN_OVER, locks(), read('neonfx-token.txt')]).toEqual([true, false, ['neonfx-state.lock-1'], token]);
      expect(read(LOG)).not.toMatch(/can't check whether another bot uses this data folder|Fatal/);
      expect(firstSaid).not.toMatch(/another NEONFX bot|TAKEN_OVER|Fatal/i);
      const gone = new Promise((r) => first.once('exit', r));
      first.kill('SIGTERM');
      await gone;
      expect(lockStates()).toEqual(['neonfx-state.lock-1 given back']);
    });
  }
});

describe('the history folder: made only by the bot that provably owns the data folder', () => {
  const HISTORY = 'history';
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** What a write could change of each name given (inode, size, time, content), and of the data folder itself; the times of the names in `moving` are left out. */
  function filesIn(names: string[], moving: string[] = []): Record<string, string> {
    const of = (n: string) => {
      if (!existsSync(path(n))) return 'none';
      const f = statSync(path(n));
      const time = moving.includes(n) ? '' : ` ${f.mtimeMs}`;
      return f.isDirectory() ? `folder ${f.ino}${time} ${readdirSync(path(n)).sort().join(',')}` : `${f.ino} ${f.size}${time} ${createHash('sha256').update(readFileSync(path(n))).digest('hex')}`;
    };
    const d = statSync(path(''));
    return { '.': `${d.ino} ${d.mtimeMs} ${readdirSync(path('')).sort().join(',')}`, ...Object.fromEntries(names.map((n) => [n, of(n)])) };
  }

  /** A bot of its own, not waited for. */
  async function launch(env: Record<string, string>, outsideWorld: string) {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const at = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    const proc = spawn(process.execPath, ['--import', outsideWorld, join(built, 'neonfx-bot.mjs')], {
      cwd: dir,
      env: { PATH: process.env.PATH, NEONFX_DATA: path(''), NEONFX_PORT: String(at), NEONFX_HOST: '127.0.0.1', NEONFX_MODE: 'auto', NEONFX_LAB_DUTY: '0.1', ...env },
    });
    others.push(proc);
    let said = '';
    for (const x of [proc.stdout, proc.stderr]) x?.on('data', (d: Buffer) => (said += d.toString()));
    const status = async () => (await (await fetch(`http://127.0.0.1:${at}/status`)).json()) as BotStatus;
    return { proc, port: at, said: () => said, status };
  }
  async function until(done: () => boolean | Promise<boolean>, ms: number): Promise<void> {
    const ok = async () => {
      try {
        return await done();
      } catch {
        return false; // not up yet
      }
    };
    for (const end = Date.now() + ms; !(await ok()) && Date.now() < end; ) await sleep(100);
    expect(await ok()).toBe(true);
  }

  it('a start on a data folder that is not there yet: the bot makes it, claims it, and then makes the history folder', async () => {
    expect(existsSync(path(''))).toBe(false);
    const s = await start({});
    expect([s.closedReason === CANT_CLAIM, locks(), statSync(path(HISTORY)).isDirectory()]).toEqual([false, ['neonfx-state.lock-1'], true]);
    await stop('SIGTERM');
  });

  for (const there of [false, true]) {
    it(`a second bot that is refused, ${there ? 'with a history folder that is there' : 'without a history folder'}: it makes no history folder and changes nothing of the first one: lock, state, copy, token, log`, async () => {
      account();
      // The first one owns the folder, and writes nothing by itself here: no prices, no autopilot, and it saves only when asked.
      await start({ ...MESSAGES, NEONFX_AUTO_LOCK: 'off', NEONFX_AUTO: 'off' }, SAVE_ON_USR2);
      const [first, firstPort] = [bot!, port];
      others.push(first);
      bot = null;
      for (const x of [first.stdout, first.stderr]) x?.removeAllListeners('data');
      expect(statSync(path(HISTORY)).isDirectory()).toBe(true); // made by the first one
      if (there) writeFileSync(path(`${HISTORY}/EURUSD_H1.csv`), 'time,open,high,low,close\n');
      else rmSync(path(HISTORY), { recursive: true });
      const names = readdirSync(path('')).sort();
      expect(names).toEqual(expect.arrayContaining(['neonfx-state.lock-1', 'neonfx-state.json', 'neonfx-state.good.json', 'neonfx-token.txt', 'neonfx.log']));
      const all = [...new Set([...names, HISTORY])];
      // The lock is touched by the first one every second: its time changes, nothing else of it.
      const before = filesIn(all, ['neonfx-state.lock-1']);
      output = '';
      const second = await start({ ...MESSAGES });
      expect([second.feed, second.closedReason]).toEqual([PAUSED, ANOTHER_BOT]);
      await sleep(1500);
      await stop('SIGTERM');
      expect(filesIn(all, ['neonfx-state.lock-1'])).toEqual(before);
      expect([existsSync(path(HISTORY)), locks(), read('neonfx.log')]).toEqual([there, ['neonfx-state.lock-1'], expect.not.stringMatching(/Another NEONFX bot uses this data folder/)]);
      // The first one is still the owner.
      const s = (await (await fetch(`http://127.0.0.1:${firstPort}/status`)).json()) as BotStatus;
      expect([s.closedReason === ANOTHER_BOT || s.closedReason === TAKEN_OVER, s.closedReason === IN_DOUBT]).toEqual([false, false]);
    });
  }

  it('a second bot takes the folder over while the first one stands still at the very moment it makes the history folder: the second makes it at its own claim; the first, once it runs again, makes and changes nothing and stops', async () => {
    account();
    expect(existsSync(path(HISTORY))).toBe(false);
    const first = await launch(MESSAGES, FROZEN_AT_HISTORY);
    await until(() => first.said().includes('STANDS STILL while it makes the history folder'), 15_000);
    // Its lock stands still now: after 20 s the second bot takes the folder over. Its broker never
    // answers, so after its claim it stays at its first attempt to connect.
    const second = await launch({ ...CTRADER, ...MESSAGES }, BROKER_NEVER_ANSWERS);
    await until(() => second.said().includes('NEONFX bot starting') && locks().includes('neonfx-state.lock-2'), 24_000);
    expect(first.said()).not.toContain('RUNS AGAIN');
    // The bot that owns the folder now made the history folder at its claim, before anything else.
    expect([statSync(path(HISTORY)).isDirectory(), locks()]).toEqual([true, ['neonfx-state.lock-2']]);
    const names = readdirSync(path('')).sort();
    const before = filesIn([...names, HISTORY], ['neonfx-state.lock-2']);
    // The first one runs again: its making of the folder changes nothing, it sees that it is no owner, and stops.
    await until(() => first.said().includes('RUNS AGAIN'), 10_000);
    await until(async () => (await first.status()).closedReason === TAKEN_OVER, 15_000);
    await sleep(1500);
    expect(filesIn([...names, HISTORY], ['neonfx-state.lock-2'])).toEqual(before);
    expect(first.said()).toMatch(/\[ERR\] Another bot has taken over this data folder \(neonfx-state\.lock-2 is newer than neonfx-state\.lock-1 of this bot\)/);
    expect([locks(), read('neonfx.log')]).toEqual([['neonfx-state.lock-2'], expect.not.stringMatching(/Another bot has taken over this data folder/)]);
  }, 120_000);

  it('the first bot stands still right after its claim, before its last look; a second bot takes the folder over, and its history folder is then removed by hand: the first one, once it runs again, makes nothing and stops', async () => {
    account();
    const first = await launch(MESSAGES, FROZEN_AFTER_CLAIM);
    await until(() => first.said().includes('STANDS STILL right after its claim'), 15_000);
    const second = await launch({ ...CTRADER, ...MESSAGES }, BROKER_NEVER_ANSWERS);
    await until(() => second.said().includes('NEONFX bot starting') && locks().includes('neonfx-state.lock-2'), 24_000);
    expect([first.said().includes('RUNS AGAIN'), statSync(path(HISTORY)).isDirectory()]).toEqual([false, true]);
    rmSync(path(HISTORY), { recursive: true }); // gone again: the first one may not make it
    const names = readdirSync(path('')).sort();
    const before = filesIn([...names, HISTORY], ['neonfx-state.lock-2']);
    await until(() => first.said().includes('RUNS AGAIN'), 10_000);
    await until(async () => (await first.status()).closedReason === TAKEN_OVER, 15_000);
    await sleep(1500);
    expect([existsSync(path(HISTORY)), filesIn([...names, HISTORY], ['neonfx-state.lock-2'])]).toEqual([false, before]);
    expect(first.said()).toMatch(/\[ERR\] Another bot has taken over this data folder \(neonfx-state\.lock-2 is newer than neonfx-state\.lock-1 of this bot\)/);
    expect([locks(), read('neonfx.log')]).toEqual([['neonfx-state.lock-2'], expect.not.stringMatching(/Another bot has taken over this data folder/)]);
  }, 120_000);

  /** A bot that ran on the account and stopped (a log, a token, the state, its copy and a lock given back), and then no history folder. */
  async function ranBeforeWithoutHistory(): Promise<void> {
    account();
    await start(MESSAGES);
    await stop('SIGTERM');
    rmSync(path(HISTORY), { recursive: true });
    expect(lockStates()).toEqual(['neonfx-state.lock-1 given back']);
  }

  for (const code of ['EACCES', 'EIO'] as const) {
    it(`the folder can not be looked at right after the bot made the history folder (${code}): ownership is not proven, so it stops: no old lock removed, no beat, no broker, no file changed`, async () => {
      await ranBeforeWithoutHistory();
      const names = readdirSync(path('')).sort();
      const before = filesIn(names);
      writeFileSync(join(dir, 'hide'), code);
      output = '';
      // With a broker set up: it is never asked for.
      const s = await start({ ...CTRADER, ...MESSAGES }, HIDDEN_AFTER_HISTORY);
      expect([s.feed, s.closedReason]).toEqual([PAUSED, CANT_CLAIM]);
      expect(output).toMatch(new RegExp(`\\[ERR\\] This bot made its lock, but can't check right after that it still owns this data folder \\(${code}: `));
      // Its own lock is there and stands still; the lock of the earlier run is not removed.
      const mine = filesIn(['neonfx-state.lock-2'])['neonfx-state.lock-2'];
      await sleep(2500);
      await stop('SIGTERM');
      rmSync(join(dir, 'hide'));
      expect([filesIn(['neonfx-state.lock-2'])['neonfx-state.lock-2'], readdirSync(path(HISTORY))]).toEqual([mine, []]);
      const after = filesIn(names);
      // Nothing else changed: the given-back lock, the state, its copy, the token, the log. Only the
      // folder itself has the two new names.
      expect(Object.fromEntries(Object.entries(after).filter(([n]) => n !== '.'))).toEqual(Object.fromEntries(Object.entries(before).filter(([n]) => n !== '.')));
      expect([readdirSync(path('')).filter((n) => !names.includes(n)).sort(), /OUTSIDE|Fatal|Crash/.test(output)]).toEqual([[HISTORY, 'neonfx-state.lock-2'], false]);
    });
  }

  it('the folder can be looked at again, but a second bot took it over meanwhile: the bot that could not prove its claim stays stopped and changes nothing of the second', async () => {
    await ranBeforeWithoutHistory();
    writeFileSync(join(dir, 'hide'), 'EIO');
    const first = await launch(MESSAGES, HIDDEN_AFTER_HISTORY);
    await until(async () => (await first.status()).closedReason === CANT_CLAIM, 30_000);
    // Its lock stands still: after 20 s a second bot takes the folder over.
    const second = await launch(MESSAGES, NO_NETWORK);
    await until(async () => (await second.status()).closedReason !== CANT_CLAIM && locks().includes('neonfx-state.lock-3'), 40_000);
    const kept = filesIn(['neonfx-state.lock-3', HISTORY], ['neonfx-state.lock-3']);
    const saidBefore = first.said().length;
    rmSync(join(dir, 'hide')); // the folder answers the first one again
    await sleep(3000);
    expect([(await first.status()).closedReason, filesIn(['neonfx-state.lock-3', HISTORY], ['neonfx-state.lock-3']), locks()]).toEqual([CANT_CLAIM, kept, ['neonfx-state.lock-3']]);
    expect(first.said().slice(saidBefore)).not.toMatch(/trading goes on|NEONFX bot starting|Price source: (?!PAUSED)/);
    expect(read('neonfx.log')).not.toMatch(/can't check right after that it still owns this data folder/);
  }, 120_000);

  it('a history folder that can not be used (a file in its place): the bot that owns the folder says so, leaves it as it is, and goes on as before', async () => {
    const before = account();
    writeFileSync(path(HISTORY), 'not a folder\n');
    const kept = filesIn([HISTORY]);
    const s = await start(MESSAGES);
    // It goes on as the owner, by the normal rules: here without prices, so it trades nothing.
    expect([s.closedReason === CANT_CLAIM || s.closedReason === ANOTHER_BOT, locks()]).toEqual([false, ['neonfx-state.lock-1']]);
    expect(output).toMatch(/\[WARN\] The lab has no price files of its own: .*history/);
    await stop('SIGTERM');
    expect(filesIn([HISTORY])[HISTORY]).toBe(kept[HISTORY]);
    expect([trades(onDisk()), /Fatal|Crash/.test(output)]).toEqual([trades(before), false]);
  });
});

it('while it can not check that it owns its folder, the status says so, and a request from the terminal is refused as such', async () => {
  account();
  await start({ ...SIM_ON, ...MESSAGES });
  chmodSync(path(''), 0o300);
  try {
    expect(await api('/api/control', { lab: false })).toEqual([409, { ok: false, error: IN_DOUBT }]);
    const s = await status();
    expect([s.closedReason, s.marketOpen, check(s, 'prices').state, check(s, 'prices').text.startsWith(IN_DOUBT)]).toEqual([IN_DOUBT, false, 'fail', true]);
  } finally {
    chmodSync(path(''), 0o700);
  }
  // Once it can, it does what is asked again.
  expect((await api('/api/control', { lab: false }))[0]).toBe(200);
  expect((await status()).closedReason === IN_DOUBT).toBe(false);
  await stop('SIGTERM');
});

it('the daily report is not sent while the bot can not check that it owns its folder, and is once it can', async () => {
  account();
  put('neonfx-state.json', { ...onDisk(), report: { day: 1, equity: 1, trades: 0 } } as never);
  await start({ ...SIM_ON, ...MESSAGES }, REPORT_ON_ASK);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  chmodSync(path(''), 0o300);
  try {
    expect((await api('/api/control', { lab: false }))[0]).toBe(409); // it knows now
    writeFileSync(join(dir, 'report-now'), '');
    await sleep(1500); // five rounds of the report
    // Not made at all: the bot logs it at once when it is made, also before the message goes out.
    expect(output).not.toMatch(/NEONFX daily report \(paper trading\)/);
  } finally {
    chmodSync(path(''), 0o700);
  }
  for (const end = Date.now() + 5000; !/^SENT NEONFX daily report \(paper trading\)/m.test(output) && Date.now() < end; ) await sleep(50);
  expect(output).toMatch(/^SENT NEONFX daily report \(paper trading\)/m);
  await stop('SIGTERM');
});

it('a crash does not put what is in memory in the place of the saved state: it is kept aside, and the next start goes on from the last save', async () => {
  account();
  await start({ ...SIM_ON, ...MESSAGES }, CRASH_ON_USR2);
  expect((await api('/api/control', { lab: false }))[0]).toBe(200); // this saves
  const file = () => {
    const f = statSync(path('neonfx-state.json'));
    return `${f.ino} ${f.mtimeMs} ${read('neonfx-state.json')}`;
  };
  const before = file();
  const b = bot!;
  const gone = new Promise((r) => b.once('exit', r));
  b.kill('SIGUSR2');
  await gone;
  // It stops as a crash, says so, and its owner is told.
  expect(b.exitCode).toBe(1);
  expect(output).toMatch(/\[ERR\] Crash: Error: a crash made by the test/);
  expect(output).toMatch(/^SENT NEONFX bot CRASHED: a crash made by the test\. It will restart if run under Docker or a service manager\.$/m);
  expect(file()).toBe(before);
  // Nor is the simulated market saved: it was never saved before, and it is not now.
  expect(existsSync(path('neonfx-market.json.gz'))).toBe(false);
  // It gives the folder back, so the next start does not wait.
  const locks = readdirSync(path('')).filter((n) => /^neonfx-state\.lock-\d+$/.test(n));
  expect([locks.length, (JSON.parse(read(locks[0])) as { given?: string }).given]).toEqual([1, expect.any(String)]);
  const aside = readdirSync(path('')).filter((n) => /^neonfx-state\.crash-[0-9a-f]{12}\.json$/.test(n));
  expect([aside.length, typeof (JSON.parse(read(aside[0])) as OnDisk).account.balance]).toEqual([1, 'number']);
  expect(output).toMatch(/What was in memory is kept as neonfx-state\.crash-[0-9a-f]{12}\.json and is not used: the next start goes on from the last save/);
  // The next start: from the state file, and not held up by what was kept aside.
  output = '';
  const s = await start({ ...SIM_ON, ...MESSAGES });
  expect([s.feed.startsWith('SIM · '), check(s, 'save').state === 'fail', output.includes('No saved state')]).toEqual([true, false, false]);
  await stop('SIGTERM');
  expect(readdirSync(path('')).filter((n) => n.startsWith('neonfx-state.crash-'))).toEqual(aside);
});

describe('a crash saves nothing of what is in memory', () => {
  const env = { ...SIM_ON, ...MESSAGES };
  const MARKET = 'neonfx-market.json.gz';
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function until(done: () => boolean, ms = 9000): Promise<void> {
    for (const end = Date.now() + ms; !done() && Date.now() < end; ) await sleep(50);
    expect(done()).toBe(true);
  }
  /** A file as it is: which file it is, when it was written last, and what is in it. */
  const file = (name: string) => {
    const f = statSync(path(name));
    return `${f.ino} ${f.mtimeMs} ${readFileSync(path(name)).toString('base64')}`;
  };
  /**
   * Every file in the data folder as it is now. Of a lock only what is in it: a running bot touches
   * its time (see StateFile.beat), and what is in it says whether it was given back.
   */
  const files = () =>
    Object.fromEntries(
      readdirSync(path(''))
        .sort()
        .map((n) => [n, statSync(path(n)).isDirectory() ? 'a folder' : /^neonfx-state\.lock-\d+$/.test(n) ? read(n) : file(n)]),
    );
  /** A file next to the data folder, for the bot's shim (see ON_ASK and CRASH_IN_STEP). */
  const ask = (name: 'save' | 'crash') => writeFileSync(join(dir, name), '');
  /** Makes the bot crash (see ON_ASK and CRASH_IN_STEP) and waits until it has stopped. Its exit code. */
  async function crash(): Promise<number | null> {
    const b = bot!;
    const gone = new Promise<number | null>((r) => b.once('exit', (code) => r(code)));
    ask('crash');
    const code = await gone;
    // Its message to the owner may still be behind others in the queue: that is checked where it is the only one.
    expect(output).toMatch(/\[ERR\] Crash: Error: a crash made by the test/);
    return code;
  }

  it('while a save is still to be made: the crash does not make it, and the last good save stays the one the next start uses', async () => {
    account();
    await start(env, ON_ASK);
    expect((await api('/api/control', { lab: false }))[0]).toBe(200); // this saves
    const good = file('neonfx-state.json');
    // A save that fails only because the bot can't check that it owns its folder: it is still to be
    // made, as soon as a look shows that the bot does.
    chmodSync(path(''), 0o300);
    try {
      ask('save');
      await until(() => output.includes('SAVED ON ASK'));
    } finally {
      chmodSync(path(''), 0o700);
    }
    expect(output).toMatch(/\[ERR\] Could not save state: This bot can't check that it still owns the data folder, so nothing is saved now/);
    expect(file('neonfx-state.json')).toBe(good);
    // The folder answers again, and the crash comes before any look of the bot itself.
    const before = files();
    const b = bot!;
    const gone = new Promise<number | null>((r) => b.once('exit', (code) => r(code)));
    ask('crash');
    await until(() => output.includes('[ERR] Crash: Error: a crash made by the test'));
    // A signal while it stops after the crash (its messages to the owner are still under way): no normal stop starts, which would save.
    b.kill('SIGTERM');
    expect(await gone).toBe(1);
    expect(output).not.toMatch(/SIGTERM: (stopping|saving)/);
    const after = files();
    expect(after['neonfx-state.json']).toBe(good);
    // Added is only what was in memory, aside, under a name that no start reads. Nothing else
    // changed but the log (the owner of the folder says what happened) and the lock (given back).
    expect(Object.keys(after).filter((n) => !(n in before))).toEqual([expect.stringMatching(/^neonfx-state\.crash-[0-9a-f]{12}\.json$/)]);
    for (const n of Object.keys(before)) if (!/^neonfx\.log$|^neonfx-state\.lock-\d+$/.test(n)) expect([n, after[n]]).toEqual([n, before[n]]);
    expect([existsSync(path(MARKET)), output.includes('The state is saved again')]).toEqual([false, false]);
    // The next start goes on from that save.
    output = '';
    const s = await start(env);
    expect([check(s, 'save').state === 'fail', output.includes('No saved state'), output.includes('Restored from')]).toEqual([false, false, false]);
    await stop('SIGTERM');
  });

  it('while it can not check that it owns its folder: no file in the folder changes, and nothing is added', async () => {
    account();
    await start(env, ON_ASK);
    expect((await api('/api/control', { lab: false }))[0]).toBe(200);
    const before = files();
    chmodSync(path(''), 0o300);
    let code: number | null = null;
    try {
      code = await crash();
    } finally {
      chmodSync(path(''), 0o700);
    }
    expect([code, files()]).toEqual([1, before]);
    expect(output).not.toMatch(/What was in memory is kept as/);
  });

  it('after another bot took its folder over: no file of the new owner changes, and nothing is added', async () => {
    account();
    await start(env, ON_ASK);
    expect((await api('/api/control', { lab: false }))[0]).toBe(200);
    // Another bot takes the folder over (a newer lock) and saves its own state. This one has not looked since.
    writeFileSync(path('neonfx-state.lock-2'), '{}');
    writeFileSync(path('neonfx-state.json'), JSON.stringify({ ...(JSON.parse(read('neonfx-state.json')) as object), savedAt: Date.now() }));
    const before = files();
    expect(await crash()).toBe(1);
    expect(files()).toEqual(before);
    expect(output).not.toMatch(/What was in memory is kept as|unsaved/);
  });

  it('in the middle of a step of the simulated market: neither the market nor the state is saved', async () => {
    const clock = { ...env, TEST_CLOCK_FROM: String(Date.now()) };
    // A stop saves both, as usual.
    await start(clock, CRASH_IN_STEP);
    await stop('SIGTERM');
    expect(existsSync(path(MARKET))).toBe(true);
    output = '';
    await start(clock, CRASH_IN_STEP);
    await sleep(1500); // the market goes on in memory, step by step
    const before = files();
    expect(await crash()).toBe(1);
    expect(output).toContain('CRASH in the middle of a step of the simulated market');
    const after = files();
    expect([after[MARKET], after['neonfx-state.json']]).toEqual([before[MARKET], before['neonfx-state.json']]);
    expect(Object.keys(after).filter((n) => !(n in before))).toEqual([expect.stringMatching(/^neonfx-state\.crash-[0-9a-f]{12}\.json$/)]);
  });

  /** The bot throws what `what` says (see THROW_ON_ASK) and stops: its exit code. */
  async function thrown(what: string): Promise<number | null> {
    const b = bot!;
    const gone = new Promise<number | null>((r) => b.once('exit', (code) => r(code)));
    writeFileSync(join(dir, 'throw'), what);
    return gone;
  }
  /** A bot that saved its account, and whose messages of the start are out: the one of a crash is then not behind them in the queue. */
  async function saved(): Promise<OnDisk> {
    account();
    await start(env, THROW_ON_ASK);
    expect((await api('/api/control', { lab: false }))[0]).toBe(200); // this saves
    await until(() => /^SENT NEONFX bot started/m.test(output));
    return onDisk();
  }
  /**
   * After a crash: what was in the folder is still there as it was, and only the memory of the bot
   * is added, aside. Only the log (the owner says what happened) and the lock (given back) changed.
   */
  function onlyAside(before: Record<string, string>): void {
    const after = files();
    expect(Object.keys(after).filter((n) => !(n in before))).toEqual([expect.stringMatching(/^neonfx-state\.crash-[0-9a-f]{12}\.json$/)]);
    for (const n of Object.keys(before)) if (!/^neonfx\.log$|^neonfx-state\.lock-\d+$/.test(n)) expect([n, after[n]]).toEqual([n, before[n]]);
    expect(existsSync(path(MARKET))).toBe(false);
    const locks = Object.keys(after).filter((n) => /^neonfx-state\.lock-\d+$/.test(n));
    expect([locks.length, (JSON.parse(read(locks[0])) as { given?: string }).given]).toEqual([1, expect.any(String)]);
  }
  /** The next start goes on from the last good save: the same account, from the state file itself. */
  async function nextStartFrom(last: OnDisk): Promise<void> {
    output = '';
    const s = await start(env);
    expect([s.account.balance, s.account.trades, s.positions.map((p) => p.id)]).toEqual([last.account.balance, last.account.history.length, last.account.positions.map((p) => p.id)]);
    expect([check(s, 'save').state === 'fail', output.includes('No saved state'), output.includes('Restored from')]).toEqual([false, false, false]);
    await stop('SIGTERM');
  }

  it.each([
    ['null', 'null', 'null', 'null'],
    ['undefined', 'undefined', 'undefined', 'undefined'],
    ['a string', 'string', 'tekst', 'tekst'],
    ['a number', 'number', '123', '123'],
    ['an Error', 'error', 'Error: a crash made by the test', 'a crash made by the test'],
  ])('when %s is thrown: the crash handler goes all the way, saves nothing, stops with exit code 1, and the next start uses the last good save', async (_name, what, logged, told) => {
    const last = await saved();
    const before = files();
    expect(await thrown(what)).toBe(1);
    expect(output).toMatch(new RegExp(`\\[ERR\\] Crash: ${logged}$`, 'm'));
    expect(output).toMatch(/\[ERR\] What was in memory is kept as neonfx-state\.crash-[0-9a-f]{12}\.json and is not used/);
    expect(output).toMatch(new RegExp(`^SENT NEONFX bot CRASHED: ${told}\\. It will restart if run under Docker or a service manager\\.$`, 'm'));
    onlyAside(before);
    await nextStartFrom(last);
  });

  it('when the log line of the crash itself fails: the crash handler still goes all the way', async () => {
    const last = await saved();
    const before = files();
    expect(await thrown('log-fails')).toBe(1);
    // The line could not be written; everything after it was still done.
    expect([output.includes('THROWS log-fails'), output.includes('[ERR] Crash: ')]).toEqual([true, false]);
    expect(output).toMatch(/\[ERR\] What was in memory is kept as neonfx-state\.crash-[0-9a-f]{12}\.json and is not used/);
    expect(output).toMatch(/^SENT NEONFX bot CRASHED: a crash made by the test\. It will restart/m);
    onlyAside(before);
    await nextStartFrom(last);
  });

  it('a second error while it stops after a crash: it is said, and nothing of the crash handling is done twice', async () => {
    const last = await saved();
    const before = files();
    expect(await thrown('twice')).toBe(1);
    expect(output).toMatch(/\[ERR\] Crash: Error: the first error$/m);
    expect(output).toMatch(/\[ERR\] Another error while the bot stops after a crash: Error: the second error$/m);
    expect(output.match(/^SENT NEONFX bot CRASHED: .*$/gm)).toEqual(['SENT NEONFX bot CRASHED: the first error. It will restart if run under Docker or a service manager.']);
    expect(output.match(/What was in memory is kept as/g)).toHaveLength(1);
    onlyAside(before);
    await nextStartFrom(last);
  });

  it('null thrown after another bot took its folder over: no file of the new owner changes, and nothing is added', async () => {
    await saved();
    // Another bot takes the folder over (a newer lock) and saves its own state. This one has not looked since.
    writeFileSync(path('neonfx-state.lock-2'), '{}');
    writeFileSync(path('neonfx-state.json'), JSON.stringify({ ...(JSON.parse(read('neonfx-state.json')) as object), savedAt: Date.now() }));
    const before = files();
    expect(await thrown('null')).toBe(1);
    expect(output).toMatch(/\[ERR\] Crash: null$/m);
    expect(files()).toEqual(before);
    expect(output).not.toMatch(/What was in memory is kept as|unsaved/);
  });

  /** No made-up secret anywhere: not on the bot's own output, not in its messages to the owner (also there), not in any file in its data folder. */
  function noSecret(): void {
    expect(output).not.toMatch(/SECRET-[A-Z0-9]+-abcdefgh/);
    for (const n of readdirSync(path(''))) {
      if (!statSync(path(n)).isFile()) continue;
      expect([n, /SECRET-[A-Z0-9]+-abcdefgh/.test(readFileSync(path(n), 'latin1'))]).toEqual([n, false]);
    }
  }
  const lineOf = (start: string) => output.split('\n').find((l) => l.includes(start)) ?? '';

  it('an object with secrets in it is thrown: the log masks them, the owner hears nothing of its content, and nothing else changes', async () => {
    const last = await saved();
    const before = files();
    expect(await thrown('secret-object')).toBe(1);
    const said = lineOf('[ERR] Crash: ');
    expect(said).toMatch(/\[ERR\] Crash: a thrown object: \{"code":"E_PROBE","harmless":"visible-harmless-value","accessToken":"\[redacted\]","refresh_token":"\[redacted\]","nested":\{"password":"\[redacted\]","list":\[\{"API_KEY":"\[redacted\]"\},\{"api-key":"\[redacted\]"\}\]\},"Authorization":"\[redacted\]"\}$/);
    expect(output).toMatch(/^SENT NEONFX bot CRASHED: a thrown object \(code E_PROBE\)\. It will restart if run under Docker or a service manager\.$/m);
    noSecret();
    onlyAside(before);
    await nextStartFrom(last);
  });

  it('an Error with secrets in its message: masked in the log and in the message to the owner', async () => {
    const last = await saved();
    const before = files();
    expect(await thrown('secret-error')).toBe(1);
    expect(lineOf('[ERR] Crash: ')).toMatch(/\[ERR\] Crash: Error: request failed: access_token=\[redacted\]&x=1, Authorization: \[redacted\]$/);
    expect(output).toMatch(/^SENT NEONFX bot CRASHED: request failed: access_token=\[redacted\]&x=1, Authorization: \[redacted\]\. It will restart/m);
    noSecret();
    onlyAside(before);
    await nextStartFrom(last);
  });

  it('an Error with a secret setting of the bot in it: that value is masked, also without a name in front of it', async () => {
    account();
    // Only part of the cTrader settings: the bot waits for cTrader, and connects to nothing.
    await start({ ...env, NEONFX_CTRADER_CLIENT_SECRET: ['SECRET', 'ENV1', 'abcdefgh'].join('-') }, THROW_ON_ASK);
    expect(await thrown('env-secret')).toBe(1);
    expect(lineOf('[ERR] Crash: ')).toMatch(/\[ERR\] Crash: Error: cTrader said no to \[redacted\]$/);
    noSecret();
  });

  it('an Error with a secret setting of the bot right where the bot stops looking at a long text: no part of it is said', async () => {
    account();
    const held = ['SECRET', 'ENV2', 'abcdefgh', 'q7w3'.repeat(15)].join('-');
    await start({ ...env, NEONFX_CTRADER_CLIENT_SECRET: held }, THROW_ON_ASK);
    await until(() => /^SENT NEONFX bot started/m.test(output));
    expect(await thrown('cut-secret')).toBe(1);
    // Only x after the masked value: nothing of the secret, and said to be cut off.
    expect(lineOf('[ERR] Crash: ')).toMatch(/\[ERR\] Crash: token=\[redacted\] x{6000,}… \[truncated\]$/);
    expect(lineOf('SENT NEONFX bot CRASHED: ')).toMatch(/^SENT NEONFX bot CRASHED: token=\[redacted\] x{200,}… \[truncated\]\. It will restart/);
    expect(output).not.toContain('SECRET-ENV2');
    expect(read('neonfx.log')).not.toContain('SECRET-ENV2');
    noSecret();
  });

  it('an Error with secrets on the line after their name: masked in the log and in the message to the owner', async () => {
    const last = await saved();
    const before = files();
    expect(await thrown('next-line')).toBe(1);
    expect(output).toMatch(/\[ERR\] Crash: Error: request failed\ntoken:\n {4}\[redacted\]\npassword =\n\[redacted\]\n {4}at /);
    expect(output).toMatch(/^SENT NEONFX bot CRASHED: request failed\ntoken:\n {4}\[redacted\]\npassword =\n\[redacted\]\. It will restart/m);
    noSecret();
    onlyAside(before);
    await nextStartFrom(last);
  });

  it.each([
    ['a non-breaking space between a name and its value', 'blank-space', 'login failed, token=\u00a0[redacted]'],
    ['two names without a value, and then a quoted name with its value', 'value-is-a-name', 'pin= [redacted] "[redacted]":"[redacted]"'],
    ['a value with a carriage return in it, under a name', 'cr-in-value', 'token:\n  [redacted]'],
    ['a value that ends with Bearer, and the token on the next line', 'bearer-next-line', 'request failed, auth: [redacted] [redacted]'],
    ['a non-breaking space, a value that ends with Basic, and the credential on the next line', 'basic-blank-space', 'key\u00a0: [redacted] [redacted]'],
    ['a name inside a value that ends with Bearer, and the token on the next line', 'bearer-in-a-name', 'pin=[redacted] [redacted]'],
  ])('an Error with %s: masked in the log and in the message to the owner', async (_, what, said) => {
    const last = await saved();
    const before = files();
    expect(await thrown(what)).toBe(1);
    expect(output).toContain(`[ERR] Crash: Error: ${said}\n    at `);
    expect(output).toContain(`SENT NEONFX bot CRASHED: ${said}. It will restart`);
    noSecret();
    onlyAside(before);
    await nextStartFrom(last);
  });

  it('an Error with a message of 3 MB: what is said of it is cut off, in the log and for the owner', async () => {
    const last = await saved();
    const before = files();
    expect(await thrown('huge-error')).toBe(1);
    const said = lineOf('[ERR] Crash: ');
    expect(said.slice(said.indexOf('Crash: ') + 'Crash: '.length)).toMatch(/^Error: H{7980,}… \[truncated\]$/);
    expect(said.length).toBeLessThan(8100);
    const log = read('neonfx.log').split('\n');
    expect(Math.max(...log.map((l) => l.length))).toBeLessThan(8100);
    const sent = lineOf('SENT NEONFX bot CRASHED: ');
    expect(sent).toMatch(/^SENT NEONFX bot CRASHED: H{980,}… \[truncated\]\. It will restart/);
    expect(sent.length).toBeLessThan(1100);
    onlyAside(before);
    await nextStartFrom(last);
  });

  it('when masking itself fails: nothing of the error is said, and the crash handler still goes all the way', async () => {
    const last = await saved();
    const before = files();
    expect(await thrown('redact-fails')).toBe(1);
    expect(output).toMatch(/\[ERR\] Crash: an error that can not be described safely$/m);
    expect(output).toMatch(/\[ERR\] What was in memory is kept as neonfx-state\.crash-[0-9a-f]{12}\.json and is not used/);
    noSecret();
    onlyAside(before);
    await nextStartFrom(last);
  });

  it('an object with secrets thrown after another bot took its folder over: no file of the new owner changes, and no secret is said', async () => {
    await saved();
    writeFileSync(path('neonfx-state.lock-2'), '{}');
    writeFileSync(path('neonfx-state.json'), JSON.stringify({ ...(JSON.parse(read('neonfx-state.json')) as object), savedAt: Date.now() }));
    const before = files();
    expect(await thrown('secret-object')).toBe(1);
    expect(files()).toEqual(before);
    expect(lineOf('[ERR] Crash: ')).toContain('"accessToken":"[redacted]"');
    noSecret();
  });

  describe('an error that stops the start: said as any crash, with its secrets masked, and exit code 1', () => {
    const KINDS: [string, RegExp][] = [
      ['message', /^.*\[ERR\] Fatal: Error: start failed: token=\[redacted\]$/m],
      ['stack', /^.*\[ERR\] Fatal: Error: start failed\n {4}at connect \(https:\/\/api\.example\.test\/\?key=\[redacted\]\)$/m],
      ['null', /^.*\[ERR\] Fatal: null$/m],
      ['undefined', /^.*\[ERR\] Fatal: undefined$/m],
      ['string', /^.*\[ERR\] Fatal: session: \[redacted\]$/m],
      ['object', /^.*\[ERR\] Fatal: a thrown object: \{"code":"E_START","apiKey":"\[redacted\]","nested":\{"pin":"\[redacted\]"\}\}$/m],
      ['redact-fails', /^.*\[ERR\] Fatal: an error that can not be described safely$/m],
      ['next-line', /^.*\[ERR\] Fatal: Error: start failed\ntoken:\n {4}\[redacted\]\n {4}at connect \(file\.js:10:5\)$/m],
      // The secret setting the bot holds here is made-up-secret: only x after the masked value, nothing of it.
      ['cut-secret', /^.*\[ERR\] Fatal: token=\[redacted\] x{6000,}… \[truncated\]$/m],
      ['blank-space', /^.*\[ERR\] Fatal: Error: start failed: token=\u00a0\[redacted\]$/m],
      ['value-is-a-name', /^.*\[ERR\] Fatal: Error: start failed: pin= \[redacted\] "\[redacted\]":"\[redacted\]"$/m],
      ['bearer-next-line', /^.*\[ERR\] Fatal: Error: start failed: auth: \[redacted\] \[redacted\]\n {4}at connect \(file\.js:10:5\)$/m],
      ['basic-blank-space', /^.*\[ERR\] Fatal: Error: start failed: key\u00a0: \[redacted\] \[redacted\]$/m],
    ];
    for (const route of ['main', 'early']) {
      it.each(KINDS)(`${route === 'main' ? 'the start itself throws' : 'a timer throws while the start waits'}: %s`, async (kind, line) => {
        const before = account();
        writeFileSync(join(dir, 'start-fails'), `${route}:${kind}`);
        await expect(start(env, START_FAILS)).rejects.toThrow(/did not start/);
        const b = bot!;
        if (b.exitCode === null && b.signalCode === null) await new Promise((r) => b.once('exit', r));
        expect(b.exitCode).toBe(1);
        expect(output).toContain(`START FAILS ${route} ${kind}`);
        expect(output).toMatch(line);
        // Not said as it is: no secret, and not printed by Node itself (that ends with its version), nor by the crash handler.
        noSecret();
        expect(output).not.toMatch(/^Node\.js v\d|^\s*\^+\s*$|\[ERR\] Crash: /m);
        // Nothing saved: the account on disk is the one the start found, and no market and no crash state.
        expect(trades(onDisk())).toEqual(trades(before));
        expect(readdirSync(path('')).filter((n) => n === MARKET || /^neonfx-state\.(crash|unsaved)-/.test(n))).toEqual([]);
      });
    }
  });

  it('without a crash, saving goes on as before: the round of saves writes the state, and a stop saves the state and the market', async () => {
    account();
    await start(env, ON_ASK);
    const first = file('neonfx-state.json');
    ask('save');
    await until(() => output.includes('SAVED ON ASK'));
    const second = file('neonfx-state.json');
    expect([second === first, existsSync(path(MARKET))]).toEqual([false, false]);
    await stop('SIGTERM');
    expect([file('neonfx-state.json') === second, existsSync(path(MARKET))]).toEqual([false, true]);
    expect(output).toMatch(/^SENT NEONFX bot stopped \(SIGTERM\)\. Equity .+ State saved\.$/m);
  });
});

describe('the cTrader session of a bot that may not use its data folder', () => {
  const TOKENS = 'ctrader-tokens.json';
  const tokens = () => JSON.parse(read(TOKENS)) as { accessToken: string; refreshToken: string };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** How many token pairs the made-up broker has given so far. */
  const pairs = () => [...output.matchAll(/^CTRADER refresh (\d+)$/gm)].length;
  /** What went to the made-up broker in `said` after `from`: a new connection, or a message of a type. */
  const asked = (from = 0, said = output) => [...said.slice(from).matchAll(/^CTRADER (open|sent \d+)$/gm)].map((m) => m[1]);
  /** The token file as it is: what is in it, which file it is, and when it was written last. */
  const tokenFile = () => {
    const f = statSync(path(TOKENS));
    return { bytes: read(TOKENS), ino: f.ino, mtime: f.mtimeMs };
  };
  async function until(done: () => boolean | Promise<boolean>, ms = 9000): Promise<void> {
    for (const end = Date.now() + ms; !(await done()) && Date.now() < end; ) await sleep(50);
    expect(await done()).toBe(true);
  }
  async function takenOver(at = port): Promise<BotStatus> {
    const look = async () => (await (await fetch(`http://127.0.0.1:${at}/status`)).json()) as BotStatus;
    let s = await look();
    for (const end = Date.now() + 9000; s.closedReason !== TAKEN_OVER && Date.now() < end; s = await look()) await sleep(50);
    expect(s.closedReason).toBe(TAKEN_OVER);
    return s;
  }
  /** A file next to the data folder, for the made-up broker (see MADE_UP_CTRADER). */
  const flag = (name: string) => writeFileSync(join(dir, name), '');
  const ask = (what: 'drop' | 'renew' | 'crash') => {
    writeFileSync(join(dir, 'ask'), what);
    bot!.kill('SIGUSR2');
  };
  /**
   * A bot on a made-up cTrader demo account, with a stored token pair that is not about to expire.
   * Unless it is `quiet`, it renews its pair every second here, and keeps each one.
   */
  async function connected(quiet = false, outsideWorld = MADE_UP_CTRADER): Promise<void> {
    account();
    writeFileSync(path(TOKENS), JSON.stringify({ accessToken: 'stored-access', refreshToken: 'stored-refresh', expiresAt: Date.now() + 30 * 86_400_000, seedRefresh: CTRADER.NEONFX_CTRADER_REFRESH_TOKEN }));
    if (quiet) flag('quiet');
    const s = await start({ ...CTRADER, ...MESSAGES }, outsideWorld);
    expect(s.feed).toMatch(/^cTrader demo · MadeUp 5550001/);
    if (quiet) return;
    // While it owns its folder, each new pair is kept: the next start needs it.
    for (const end = Date.now() + 10_000; !/^rotated-access-\d+$/.test(tokens().accessToken) && Date.now() < end; ) await sleep(100);
    expect(tokens().accessToken).toMatch(/^rotated-access-\d+$/);
  }
  /** The bot that runs now goes on aside: `output`, `status` and `stop` are for the next one, and what it says from now on is in `said`. */
  function aside(): { proc: ChildProcess; port: number; said: () => string } {
    const proc = bot!;
    const at = port;
    bot = null;
    others.push(proc);
    let said = '';
    for (const x of [proc.stdout, proc.stderr]) {
      x?.removeAllListeners('data');
      x?.on('data', (d: Buffer) => (said += d.toString()));
    }
    output = '';
    return { proc, port: at, said: () => said };
  }

  it('a normal demo session: the prices of a demo account, nothing but the messages that may be sent, and each new pair is kept', async () => {
    await connected();
    const s = await status();
    expect(s.broker).toMatchObject({ connected: true, mirror: false, label: 'cTrader demo · MadeUp 5550001 · prices only', error: '' });
    expect(check(s, 'broker').state).toBe('ok');
    const sent = asked().filter((x) => x !== 'open').map((x) => Number(x.slice('sent '.length)));
    expect([asked().filter((x) => x === 'open').length, sent.slice(0, 5)]).toEqual([1, [PT.APP_AUTH_REQ, PT.ACCOUNT_LIST_REQ, PT.ACCOUNT_AUTH_REQ, PT.SYMBOLS_LIST_REQ, PT.SYMBOL_BY_ID_REQ]]);
    expect(sent.filter((t) => !MAY_SEND.includes(t))).toEqual([]);
    expect([sent.includes(PT.SUBSCRIBE_SPOTS_REQ), sent.includes(PT.REFRESH_TOKEN_REQ), tokens().refreshToken]).toEqual([true, true, expect.stringMatching(/^rotated-refresh-\d+$/)]);
    await stop('SIGTERM');
  });

  it('taken over: the session ends at once, no new token pair is asked for, and the token file stays byte for byte the same file', async () => {
    await connected();
    writeFileSync(path('neonfx-state.lock-2'), '{}'); // another bot takes the folder over
    await takenOver();
    const kept = tokenFile();
    const asks = pairs();
    await sleep(4000); // four times the time between two pairs
    expect([pairs() - asks, tokenFile(), output.includes('CTRADER closed')]).toEqual([0, kept, true]);
    expect(existsSync(path(`${TOKENS}.tmp`))).toBe(false);
    await stop('SIGTERM');
    expect([tokenFile(), pairs() - asks]).toEqual([kept, 0]);
  });

  it('taken over: the session ends at once, also when it would send nothing by itself', async () => {
    await connected(true);
    await until(() => /cTrader research history (loaded|not loaded)/.test(output), 30_000);
    const from = output.length;
    writeFileSync(path('neonfx-state.lock-2'), '{}'); // another bot takes the folder over
    // No message asks for it here (no heartbeat, no new pair): going on hold itself ends it.
    await until(() => output.slice(from).includes('CTRADER closed'), 2500);
    expect((await status()).closedReason).toBe(TAKEN_OVER);
    await sleep(2000);
    expect(asked(from)).toEqual([]);
    await stop('SIGTERM');
  });

  it('another bot takes the folder over while this one stood still: once it runs again it sends nothing, and the token file stays as the other bot left it', async () => {
    await connected();
    const first = aside();
    first.proc.kill('SIGSTOP');
    try {
      // The second bot waits until the lock of the first one has stood still for 20 s, and then takes over.
      const second = await start({ ...CTRADER, ...MESSAGES }, MADE_UP_CTRADER);
      expect([second.feed, locks()]).toEqual([expect.stringMatching(/^cTrader demo · MadeUp 5550001/), ['neonfx-state.lock-2']]);
      // It keeps its own pairs, and then ends without giving the folder back: its lock stays the newest.
      await until(() => pairs() >= 2 && output.includes('cTrader access token refreshed'));
      await sleep(300);
      await stop('SIGKILL');
      const left = tokenFile();
      const from = first.said().length;
      first.proc.kill('SIGCONT');
      await takenOver(first.port);
      await sleep(3000); // three times the time between two pairs
      expect([asked(from, first.said()), first.said().slice(from).includes('CTRADER closed'), tokenFile()]).toEqual([[], true, left]);
      expect(first.said().slice(from)).not.toMatch(/^CTRADER refresh/m);
      expect(existsSync(path(`${TOKENS}.tmp`))).toBe(false);
    } finally {
      first.proc.kill('SIGCONT');
    }
  });

  it('its folder can not be checked for a moment: the session is closed at its first look, also when it would send nothing by itself, and nothing leaves the bot', async () => {
    await connected(true);
    await until(() => /cTrader research history (loaded|not loaded)/.test(output), 30_000);
    const from = output.length;
    chmodSync(path(''), 0o300); // the folder can't be listed
    try {
      // No message asks for it here (no heartbeat, no new pair): the round of the bot itself closes it.
      await until(() => output.slice(from).includes('CTRADER closed'), 2500);
      const s = await status();
      expect([s.closedReason, s.broker?.connected]).toEqual([IN_DOUBT, false]);
      expect(s.broker?.error).toMatch(/^cTrader session closed: Trading waits: this bot can't check now that it still owns its data folder \(.*EACCES/);
      await sleep(2000);
      expect(asked(from)).toEqual([]);
    } finally {
      chmodSync(path(''), 0o700);
    }
    await stop('SIGTERM');
  });

  it('its folder can not be checked for a moment: no new token pair is asked for, and the token file stays exactly as it was', async () => {
    await connected();
    chmodSync(path(''), 0o300); // the folder can't be listed; its files can still be written
    try {
      const kept = tokenFile();
      await until(() => output.includes('CTRADER closed'));
      await sleep(300); // what was said before it is in by now
      const [from, asks] = [output.length, pairs()];
      await sleep(3000); // three times the time between two pairs
      expect([pairs() - asks, asked(from), tokenFile()]).toEqual([0, [], kept]);
      expect(output).toMatch(/cTrader session closed: Trading waits: this bot can't check now that it still owns its data folder/);
      expect((await status()).closedReason).toBe(IN_DOUBT);
    } finally {
      chmodSync(path(''), 0o700);
    }
    await stop('SIGTERM');
  });

  it('taken over: it never connects again, also not when the broker drops the connection at that very moment, before a round of the bot notices', async () => {
    // The trading round, which looks at the lock every second, does not run here: the autopilot round notices it, within 5 s.
    // And the session sends nothing by itself, so nothing else asks first.
    await connected(true, MADE_UP_CTRADER_NO_TRADING_ROUND);
    await until(() => /cTrader research history (loaded|not loaded)/.test(output), 30_000);
    writeFileSync(path('neonfx-state.lock-2'), '{}'); // another bot takes the folder over
    ask('drop'); // and the broker ends the connection: a lost connection is made again after 2 s
    await until(() => output.includes('CTRADER dropped'));
    const from = output.indexOf('CTRADER dropped');
    await takenOver();
    await sleep(4000); // past the next attempts to connect again
    expect(asked(from)).toEqual([]);
    expect((await status()).broker?.connected).toBe(false);
    await stop('SIGTERM');
  });

  it('a renewal that was planned and comes anyway after the bot went on hold asks nothing', async () => {
    await connected();
    writeFileSync(path('neonfx-state.lock-2'), '{}');
    await takenOver();
    await sleep(300);
    const [kept, from] = [tokenFile(), output.length];
    ask('renew');
    await until(() => output.slice(from).includes('CTRADER the planned renewal runs'));
    await sleep(2500);
    expect([asked(from), tokenFile()]).toEqual([[], kept]);
    expect(output.slice(from)).not.toMatch(/token refresh|token pair/);
    await stop('SIGTERM');
  });

  it('a load of history that is under way when the folder can not be checked starts nothing: no connection, no new pair, no write', async () => {
    flag('hold-old-bars'); // the load of the lab's long history stays under way
    await connected();
    await until(() => output.includes('CTRADER holds a request for bars'), 20_000);
    chmodSync(path(''), 0o300);
    try {
      const kept = tokenFile();
      // At once, and not only when the bot goes on hold after ten looks.
      await until(() => output.includes('CTRADER closed'), 2500);
      await until(() => /cTrader research history not loaded \(Not connected to cTrader|cTrader research history not loaded \(closed by bot/.test(output));
      await sleep(300);
      const [from, asks] = [output.length, pairs()];
      await sleep(3000);
      expect([asked(from), pairs() - asks, tokenFile()]).toEqual([[], 0, kept]);
    } finally {
      chmodSync(path(''), 0o700);
    }
    await stop('SIGTERM');
  });

  it('a bot that is refused opens no session and can not change the token file', async () => {
    await connected();
    flag('no-more-pairs'); // the first bot keeps its pair from here on
    await sleep(1500);
    const kept = tokenFile();
    aside();
    const second = await start({ ...CTRADER, ...MESSAGES }, MADE_UP_CTRADER);
    expect(second.closedReason).toBe(ANOTHER_BOT);
    await sleep(3000);
    expect([asked(), output.match(/^CTRADER .*$/gm), tokenFile()]).toEqual([[], null, kept]);
    await stop('SIGTERM');
    expect(tokenFile()).toEqual(kept);
  });

  it('the folder answers again: the old session is not taken up again; a new one is made only after a look shows that the bot owns it', async () => {
    await connected();
    chmodSync(path(''), 0o300);
    let from = 0;
    try {
      await until(() => output.includes('CTRADER closed'));
      // Until a round of the bot has seen it as well.
      await until(async () => (await status()).closedReason === IN_DOUBT);
      await sleep(300);
      from = output.length;
    } finally {
      chmodSync(path(''), 0o700);
    }
    await until(() => output.slice(from).includes('cTrader reconnected'));
    const after = output.slice(from);
    // First the look, then a new connection, on which everything is asked again.
    const look = after.indexOf('This bot can check again that it owns its data folder');
    expect([look >= 0, look < after.indexOf('CTRADER open')]).toEqual([true, true]);
    expect(asked(from).slice(0, 4)).toEqual(['open', `sent ${PT.APP_AUTH_REQ}`, `sent ${PT.ACCOUNT_LIST_REQ}`, `sent ${PT.ACCOUNT_AUTH_REQ}`]);
    // It renews and keeps its pairs again.
    const asks = pairs();
    await until(() => pairs() > asks && tokens().accessToken === `rotated-access-${pairs()}`);
    const s = await status();
    expect([s.closedReason === IN_DOUBT, s.broker?.connected, s.broker?.error]).toEqual([false, true, '']);
    await stop('SIGTERM');
  });

  it('the folder answers again, but another bot took it over meanwhile: no new session at all, and the token file stays as it was', async () => {
    await connected();
    chmodSync(path(''), 0o300);
    let from = 0;
    let kept = tokenFile();
    try {
      await until(() => output.includes('CTRADER closed'));
      await sleep(300);
      [from, kept] = [output.length, tokenFile()];
      writeFileSync(path('neonfx-state.lock-2'), '{}'); // made while the folder could not be listed
    } finally {
      chmodSync(path(''), 0o700);
    }
    await takenOver();
    await sleep(3000);
    expect([asked(from), tokenFile()]).toEqual([[], kept]);
    await stop('SIGTERM');
  });

  it('a normal start again, with the folder its own, works again: a new session, new pairs, and each one kept', async () => {
    await connected();
    writeFileSync(path('neonfx-state.lock-2'), '{}');
    await takenOver();
    await stop('SIGTERM');
    // The other bot stops as well, and gives the folder back.
    writeFileSync(path('neonfx-state.lock-2'), JSON.stringify({ given: new Date().toISOString() }));
    output = '';
    const s = await start({ ...CTRADER, ...MESSAGES }, MADE_UP_CTRADER);
    expect([s.feed, s.closedReason === TAKEN_OVER, locks()]).toEqual([expect.stringMatching(/^cTrader demo · MadeUp 5550001/), false, ['neonfx-state.lock-3']]);
    await until(() => pairs() >= 1 && tokens().accessToken === `rotated-access-${pairs()}`);
    await stop('SIGTERM');
  });

  it('a renewal and the loss of the folder at the same moment: the new pair is not written, and nothing more is sent', async () => {
    await connected();
    flag('no-more-pairs'); // no new pair for now: what is on disk stays
    await sleep(1500);
    const kept = tokenFile();
    flag('take-on-refresh'); // at the next request for a pair, another bot takes the folder over before the answer comes
    await until(() => output.includes('CTRADER another bot takes the folder'));
    const from = output.indexOf('CTRADER another bot takes the folder');
    await takenOver();
    await sleep(2000);
    expect(output).toMatch(/\[ERR\] The new cTrader token pair is not saved: this bot may no longer use its data folder\. If cTrader refuses the stored pair at the next start, authorise again/);
    // Not even the authorisation that follows a new pair.
    expect([asked(from), tokenFile()]).toEqual([[], kept]);
    await stop('SIGTERM');
    expect(tokenFile()).toEqual(kept);
  });

  it('a crash while a new pair waits because the folder can not be checked: the pair is not written, and the token file stays exactly as it was', async () => {
    await connected();
    flag('no-more-pairs');
    await sleep(1500);
    const kept = tokenFile();
    flag('hide-on-refresh'); // at the next request for a pair, the folder can't be listed before the answer comes
    const b = bot!;
    try {
      await until(() => output.includes('The new cTrader token pair is not saved yet'));
      const gone = new Promise((r) => b.once('exit', r));
      ask('crash');
      await gone;
      expect([b.exitCode, tokenFile()]).toEqual([1, kept]);
    } finally {
      chmodSync(path(''), 0o700);
    }
    expect(output).toMatch(/\[ERR\] Crash: Error: a crash made by the test/);
    expect([tokenFile(), existsSync(path(`${TOKENS}.tmp`))]).toEqual([kept, false]);
  });

  it('a crash right after the folder was taken over while a new pair waited: the pair is not written, and the token file stays as it was', async () => {
    await connected();
    flag('no-more-pairs');
    await sleep(1500);
    const kept = tokenFile();
    flag('hide-on-refresh');
    const b = bot!;
    try {
      await until(() => output.includes('The new cTrader token pair is not saved yet'));
      writeFileSync(path('neonfx-state.lock-2'), '{}'); // meanwhile another bot takes the folder over
    } finally {
      chmodSync(path(''), 0o700);
    }
    const gone = new Promise((r) => b.once('exit', r));
    ask('crash');
    await gone;
    expect([b.exitCode, tokenFile(), existsSync(path(`${TOKENS}.tmp`))]).toEqual([1, kept, false]);
    expect(output).toMatch(/\[ERR\] Crash: Error: a crash made by the test/);
  });

  it('a renewal and a folder that can not be checked at the same moment: the pair waits in memory, nothing is sent, and once the folder answers the pair is written before a new session is made', async () => {
    await connected();
    flag('no-more-pairs');
    await sleep(1500);
    const kept = tokenFile();
    flag('hide-on-refresh'); // at the next request for a pair, the folder can't be listed before the answer comes
    let from = 0;
    try {
      await until(() => output.includes('CTRADER the folder can not be listed'));
      from = output.indexOf('CTRADER the folder can not be listed');
      await until(() => output.includes('CTRADER closed'));
      await sleep(2000);
      expect(output).toMatch(/\[WARN\] The new cTrader token pair is not saved yet: this bot can't check now that it still owns its data folder/);
      expect([asked(from), tokenFile()]).toEqual([[], kept]);
    } finally {
      chmodSync(path(''), 0o700);
    }
    await until(() => output.slice(from).includes('cTrader reconnected'));
    const newest = `rotated-access-${pairs()}`;
    const after = output.slice(from);
    expect([tokens().accessToken, after.indexOf('The new cTrader token pair is saved') >= 0, after.indexOf('The new cTrader token pair is saved') < after.indexOf('CTRADER open')]).toEqual([newest, true, true]);
    expect(tokenFile().ino === kept.ino && tokenFile().bytes === kept.bytes).toBe(false);
    await stop('SIGTERM');
  });

  it('taken over on OANDA: the session ends too, and no request leaves the bot after it', async () => {
    account();
    let s = await start({ NEONFX_OANDA_TOKEN: 'made-up-token', NEONFX_OANDA_ACCOUNT: '101-001-0000000-001', ...MESSAGES }, MADE_UP_OANDA);
    for (const end = Date.now() + 20_000; !s.marketOpen && Date.now() < end; s = await status()) await sleep(100);
    expect(s.marketOpen).toBe(true);
    const requests = () => [...output.matchAll(/^OANDA (.+)$/gm)].length;
    writeFileSync(path('neonfx-state.lock-2'), '{}');
    for (const end = Date.now() + 9000; s.closedReason !== TAKEN_OVER && Date.now() < end; s = await status()) await sleep(50);
    expect(s.closedReason).toBe(TAKEN_OVER);
    await sleep(300); // a request that was under way has its answer by now
    const asked = requests();
    await sleep(2000); // prices are asked for every 200 ms here
    expect(requests() - asked).toBe(0);
    await stop('SIGTERM');
  });
});
describe('the simulated market is not saved while the bot can not check that it still owns its folder', () => {
  const MARKET = 'neonfx-market.json.gz';
  /** The snapshot as it is on disk: its content, and which file holds it. Each save makes a new file, also with the same content. */
  const market = () => {
    if (!existsSync(path(MARKET))) return null;
    const s = statSync(path(MARKET));
    return `${s.ino} ${s.mtimeMs} ${readFileSync(path(MARKET)).toString('hex')}`;
  };
  /** The folder can't be listed from now on, and the bot has noticed: it refuses what is asked. */
  async function doubtful(id: number): Promise<void> {
    chmodSync(path(''), 0o300);
    expect((await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id }))[1]).toEqual({ ok: false, error: IN_DOUBT });
  }
  const env = { ...SIM_ON, ...MESSAGES };

  it('when it stops: nothing is written while it is not known, and the market and the state are saved again once it is', async () => {
    account();
    const id = onDisk().account.orders[0].id;
    // A normal stop saves the market.
    await start(env);
    await stop('SIGTERM');
    const first = market();
    expect(first).not.toBeNull();
    // A stop while the folder does not answer: the market and the state stay as they were.
    const state = read('neonfx-state.json');
    await start(env);
    try {
      await doubtful(id);
      await stop('SIGTERM');
    } finally {
      chmodSync(path(''), 0o700);
    }
    expect([market() === first, read('neonfx-state.json') === state]).toEqual([true, true]);
    expect(output).toMatch(/^SENT NEONFX bot stopped \(SIGTERM\)\. Equity .+ State NOT saved: This bot can't check that it still owns the data folder/m);
    // Once the folder answers again, the bot is still the owner: it goes on, and saves both as usual.
    output = '';
    await start(env);
    try {
      await doubtful(id);
    } finally {
      chmodSync(path(''), 0o700);
    }
    expect((await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id }))[1]).toEqual({ ok: true });
    await stop('SIGTERM');
    expect([market() === first, read('neonfx-state.json') === state, onDisk().account.orders.some((o) => o.id === id)]).toEqual([false, false, false]);
    expect(output).toMatch(/^SENT NEONFX bot stopped \(SIGTERM\)\. Equity .+ State saved\.$/m);
  });

  it('every hour: nothing is written while it is not known, and it is again once it is', async () => {
    account();
    const id = onDisk().account.orders[0].id;
    await start(env, FAST_HOUR);
    // The hourly round writes the market (here every 300 ms).
    let first = market();
    for (const end = Date.now() + 5000; first === null && Date.now() < end; first = market()) await new Promise((r) => setTimeout(r, 100));
    expect(first).not.toBeNull();
    let seen = first;
    try {
      await doubtful(id);
      seen = market();
      // Some three hourly rounds. Each round looks at the files, and ten looks without an answer mean
      // hold: at 300 ms a round that comes after about three seconds instead of about ten.
      await new Promise((r) => setTimeout(r, 900));
      expect(market()).toBe(seen);
    } finally {
      chmodSync(path(''), 0o700);
    }
    // Once the folder answers again, the bot is still the owner, and the hourly round writes again.
    expect((await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id }))[1]).toEqual({ ok: true });
    let after = market();
    for (const end = Date.now() + 5000; after === seen && Date.now() < end; after = market()) await new Promise((r) => setTimeout(r, 100));
    expect(after === seen).toBe(false);
    await stop('SIGTERM');
  });

  it('when it crashes: nothing is written, also not while it is known that the bot owns its folder', async () => {
    account();
    const id = onDisk().account.orders[0].id;
    const crash = async () => {
      const b = bot!;
      const gone = new Promise((r) => b.once('exit', r));
      b.kill('SIGUSR2');
      await gone;
      expect(output).toMatch(/\[ERR\] Crash: Error: a crash made by the test/);
    };
    // A stop saves the market.
    await start(env);
    await stop('SIGTERM');
    const first = market();
    expect(first).not.toBeNull();
    // A crash while the bot knows it owns the folder: the market may be half way through a step, so it stays as it was.
    output = '';
    await start(env, CRASH_ON_USR2);
    await crash();
    expect(market()).toBe(first);
    // A crash while the folder does not answer: the same.
    output = '';
    await start(env, CRASH_ON_USR2);
    try {
      await doubtful(id);
      await crash();
    } finally {
      chmodSync(path(''), 0o700);
    }
    expect(market()).toBe(first);
  });
});

it('a bot that can\'t save when it stops says so, and never that it did', async () => {
  account();
  await start(MESSAGES);
  mkdirSync(path('neonfx-state.json.tmp')); // the first step of a write now fails
  await stop('SIGTERM');
  expect(output).toMatch(/^SENT NEONFX bot stopped \(SIGTERM\)\. Equity .+\. State NOT saved: EISDIR/m);
  expect(output).not.toContain('State saved');
});

it('a bot with nothing saved says that this is a new start', async () => {
  expect((await start({})).account).toMatchObject({ balance: DEFAULT_SETTINGS.startBalance, trades: 0 });
  expect(output).toContain('No saved state: this is a new start');
});

it('the simulator runs when it is allowed and there is no broker at all, and never looks like real prices', async () => {
  const s = await start({ ...SIM_ON, ...MESSAGES });
  expect([s.feed, s.summary?.realPrices, s.broker, s.autopilot.mode]).toEqual([expect.stringMatching(/^SIM · /), false, null, 'explore']);
  expect(check(s, 'mode').text).toBe('Paper account on simulated prices, without a broker');
  expect([check(s, 'broker').state, check(s, 'prices').state, s.health!.state].filter((x) => x === 'ok')).toEqual([]);
  const on = 'The simulator is on (NEONFX_SIMULATOR)';
  expect([output.includes(`[WARN] ${on}`), output.includes(`SENT NEONFX · ${on}`)]).toEqual([true, true]);
  const [code, m] = await api<MarketDump>('/api/market');
  expect([code, m.real, m.quotes.length]).toEqual([200, false, INSTRUMENTS.length]);
  // Only the reference rates it starts from; no broker.
  expect(outside().filter((u) => !u.startsWith('https://api.frankfurter.app/'))).toEqual([]);
  await stop('SIGTERM');
  expect(existsSync(path('neonfx-market.json.gz'))).toBe(true);
});

/** Every setting that had to do with copying trades, and some that never existed. */
const ASKED_FOR: [string, Record<string, string>][] = [
  ['on', { NEONFX_OANDA_TRADE: 'on', NEONFX_OANDA_MAX_UNITS: '100000' }],
  ['TRUE, with the address and everything else that sounds like it', { NEONFX_OANDA_TRADE: 'TRUE', NEONFX_OANDA_MAX_UNITS: '1', NEONFX_OANDA_URL: 'https://api-fxpractice.oanda.com', NEONFX_OANDA_MIRROR: 'on', NEONFX_MIRROR: 'on', NEONFX_TRADE: 'on', NEONFX_LIVE: 'on', NEONFX_MODE: 'explore' }],
  ['1, with a local address and without an account', { NEONFX_OANDA_TRADE: '1', NEONFX_OANDA_URL: 'http://127.0.0.1:1', NEONFX_OANDA_ACCOUNT: '' }],
  ['off', { NEONFX_OANDA_TRADE: 'off' }],
];
it.each(ASKED_FOR)('OANDA gives prices and is never sent an order, a close or another stop, with NEONFX_OANDA_TRADE %s', async (name, env) => {
  const { account: before } = account();
  const [held] = before.positions;
  // As copying left it behind: this trade has one at the practice account.
  const links = { trades: { [held.id]: '77' }, sent: { [held.id]: { sl: held.sl, tp: held.tp } } };
  put('neonfx-state.json', { ...onDisk(), mirror: links } as never);
  await start({ NEONFX_OANDA_TOKEN: 'made-up-token', NEONFX_OANDA_ACCOUNT: '101-001-0000000-001', ...MESSAGES, ...env }, MADE_UP_OANDA);
  let s = await status();
  for (const end = Date.now() + 20_000; !s.marketOpen && Date.now() < end; s = await status()) await new Promise((r) => setTimeout(r, 100));
  expect([s.marketOpen, s.summary?.realPrices, s.positions.map((p) => p.id)]).toEqual([true, true, [held.id]]);

  // Everything that happens to a paper trade: another stop, an order, half of it closed, turned around, closed.
  const op = async (x: unknown) => expect([x, (await api<EngineOpResult>('/api/engine', x))[1]]).toEqual([x, { ok: true }]);
  const wait = () => new Promise((r) => setTimeout(r, 700)); // past the rounds that sent other stops
  const { guard, settings } = before;
  await op({ op: 'config', guard: { ...guard, enabled: false }, leverage: settings.leverage, commissionPerLot: settings.commissionPerLot });
  await op({ op: 'modify', id: held.id, changes: { sl: held.sl! - 0.001, tp: null } });
  await wait();
  await op({ op: 'submit', req: { symbol: 'AUDUSD', side: 'buy', units: 10_000, type: 'market', slPips: 20, tpPips: 40, trailPips: 10 } });
  await wait();
  const added = (await status()).positions.find((p) => p.symbol === 'AUDUSD')!;
  await op({ op: 'close', id: added.id, units: 4000 });
  await op({ op: 'reverse', id: added.id });
  await op({ op: 'cancelOrder', id: before.orders[0].id });
  await op({ op: 'close', id: held.id });
  await op({ op: 'closeIds', ids: (await status()).positions.map((p) => p.id) });
  await wait();
  s = await status();
  await stop('SIGTERM');
  const requests = [...output.matchAll(/^OANDA (.+)$/gm)].map((m) => m[1]);
  const origin = env.NEONFX_OANDA_URL ?? 'https://api-fxpractice.oanda.com';
  const paths = new Set(requests.map((r) => r.replace(/[A-Z]{3}_[A-Z]{3}/, 'PAIR')));
  expect([...paths].sort()).toEqual(
    [...(env.NEONFX_OANDA_ACCOUNT === '' ? [`GET ${origin}/v3/accounts`] : []), `GET ${origin}/v3/accounts/101-001-0000000-001/pricing`, `GET ${origin}/v3/instruments/PAIR/candles`].sort(),
  );
  expect([requests.length > 30, outside()]).toEqual([true, []]);
  // All of that happened in the paper account, and nowhere else.
  expect([s.positions, s.account.trades]).toEqual([[], 5]);
  expect([s.broker?.mirror, s.broker?.label.endsWith('prices only'), check(s, 'mode')]).toMatchObject([false, true, { state: 'ok', text: 'Paper account. The OANDA demo account only gives prices: no orders are sent' }]);
  // What is known about the practice account is kept, and its owner is told about both.
  expect((onDisk() as OnDisk & { mirror: unknown }).mirror).toEqual(links);
  const ignored = /NEONFX_OANDA_TRADE is ignored: NEONFX never sends an order, a close or another stop to a broker/;
  const told = output.split('\n').filter((l) => ignored.test(l));
  expect(told.map((l) => l.startsWith('SENT '))).toEqual(name === 'off' ? [] : [false, true]);
  expect(output.match(/^SENT NEONFX · 1 practice trade that was copied before may still be open at OANDA\. NEONFX does not touch it: check it there by hand$/gm)).toHaveLength(1);
  expect(output).not.toMatch(/made-up-token|Crash|Fatal|mirrored/);
});

it('the bot as it is built knows no order, no close and no other stop for OANDA', () => {
  const code = readFileSync(join(built, 'neonfx-bot.mjs'), 'utf8');
  expect(code).toContain('api-fxpractice.oanda.com');
  expect(code.match(/\/v3\/[a-z]+/g)?.sort()).toEqual(['/v3/accounts', '/v3/accounts', '/v3/instruments']);
  // Parts of an address come after a value that is filled in; a text like "positions/orders" does not.
  for (const word of [/\}\/(orders|close|trades|positions)\b/, /OnFill/, /positionFill/, /\bFOK\b/, /tradeOpened/, /["'`](PUT|PATCH|DELETE)["'`]/]) expect([word, word.test(code)]).toEqual([word, false]);
  // Only messages to the owner are sent in another way than as a question.
  expect(code.match(/method:\s*["'`]\w+["'`]/g)?.map((m) => m.replace(/\s|["'`]/g, '')).sort()).toEqual(['method:GET', 'method:POST']);
});

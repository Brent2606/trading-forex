import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { build } from 'vite';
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

async function start(env: Record<string, string>): Promise<BotStatus> {
  // A port that is free now, picked by the system: never one that is in use.
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  bot = spawn(process.execPath, ['--import', NO_NETWORK, join(built, 'neonfx-bot.mjs')], {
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
const stateFiles = () => Object.fromEntries(readdirSync(path('')).filter((n) => n.startsWith('neonfx-state')).map((n) => [n, read(n)]));

it('a bot whose state file is older than its copy goes on with the copy, once, and keeps both', async () => {
  const older = { ...account(), savedAt: Date.UTC(2026, 10, 30, 10) };
  const newer = closed(older, 12.34);
  put('neonfx-state.json', older);
  put('neonfx-state.good.json', newer);
  const before = stateFiles();
  for (let run = 0; run < 2; run++) {
    const s = await start(run ? {} : MESSAGES);
    // The trade is there once, the position is not open again, and nothing has been written over.
    expect([s.account.balance, s.account.trades, s.positions, check(s, 'save').state]).toEqual([newer.account.balance, 2, [], 'warn']);
    expect(check(s, 'save').text).toMatch(/^The saved state of 2026-11-30T10:00:00\.000Z is older than neonfx-state\.good\.json of 2026-11-30T10:01:00\.000Z; it is kept as /);
    expect(stateFiles()).toMatchObject(before);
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
    expect((await api('/api/control', { lab: !was }))[0]).toBe(200);
    s = await status();
    expect([s.lab.running, s.autopilot.deployments]).toEqual([was, []]);
    await stop('SIGTERM');
    // No connection was even tried, and the two files are as they were.
    expect(outside()).toEqual([]);
    expect(stateFiles()).toMatchObject(before);
    expect(Object.keys(stateFiles())).toHaveLength(4);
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
  expect((await api('/api/control', { lab: true }))[0]).toBe(200);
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

it('two bots on one folder at the same time: both stop, and nothing that either of them saved is lost', async () => {
  account();
  const id = onDisk().account.orders[0].id;
  await start(SIM_ON);
  const [first, firstPort] = [bot!, port];
  bot = null;
  try {
    await start(SIM_ON);
    const ports = [firstPort, port];
    const PAUSED = 'PAUSED · waiting for its owner';
    const feeds = async () => {
      const found: string[] = [];
      for (port of ports) found.push((await status()).feed);
      return found;
    };
    // Each save of one of them is a change for the other one. Made-up prices can make them save, and so does this.
    let cancelled = false;
    for (const end = Date.now() + 30_000; Date.now() < end && !(await feeds()).every((f) => f === PAUSED); await new Promise((r) => setTimeout(r, 200))) {
      for (port of ports) if (!cancelled) cancelled = (await api<EngineOpResult>('/api/engine', { op: 'cancelOrder', id })).some((r) => typeof r === 'object' && r.ok);
    }
    expect(await feeds()).toEqual([PAUSED, PAUSED]);
    const after = stateFiles();
    await new Promise((r) => setTimeout(r, 1500));
    expect([stateFiles(), await feeds()]).toEqual([after, [PAUSED, PAUSED]]);
    // The state of each of them is there, and what one of them did when it still could is in it.
    const states = Object.values(after).map((x) => JSON.parse(x) as OnDisk & { line?: [string, number][] });
    expect(new Set(states.flatMap((x) => (x.line ? [x.line[x.line.length - 1][0]] : []))).size).toBe(2);
    if (cancelled) expect(states.some((x) => !x.account.orders.some((o) => o.id === id))).toBe(true);
    await stop('SIGTERM');
    expect(stateFiles()).toMatchObject(after);
    expect(output).not.toMatch(/Crash|Fatal/);
  } finally {
    const gone = new Promise((r) => first.once('exit', r));
    first.kill('SIGTERM');
    await gone;
  }
  for (let run = 0; run < 2; run++) {
    expect((await start(SIM_ON)).feed).toBe('PAUSED · waiting for its owner');
    await stop('SIGTERM');
  }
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

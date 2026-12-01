import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PT } from '../bot/ctrader';
import { freshMirrorState, OandaClient, OandaMirror } from '../bot/oanda';
import { soon, StateFile } from '../bot/stateFile';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, parseState, TradingEngine, type AccountState } from '../src/core/account';
import { Autopilot, freshAutopilotState, parseAutopilotState, type AutopilotState } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { ALL_SESSIONS, genomeId, normalize } from '../src/core/genome';
import { segmentStats, type Evaluation } from '../src/core/lab';
import { FakeMarket } from './helpers';

/**
 * The paper account stands on its own: whatever a broker does, it never leads to a second order
 * or to a change in the paper account. And the paper account survives a crash at any moment.
 * Every answer here is made up; nothing leaves this computer.
 */

const H = 3_600_000;
const MIN = 60_000;

// ------------------------------------------------------------------ broker errors

describe('a paper trade that is copied to the OANDA practice account', () => {
  type Call = { method: string; path: string };
  let calls: Call[] = [];
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  beforeEach(() => {
    calls = [];
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 25, 10) });
  });
  const reply = (status: number, body: string) => ({ ok: status < 400, status, text: async () => body }) as Response;
  const summary = JSON.stringify({ account: { currency: 'USD', balance: '10000', NAV: '10000', unrealizedPL: '0', marginUsed: '0', openTradeCount: 0 } });

  function setup(order: (init: RequestInit) => Promise<Response>) {
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      calls.push({ method: String(init.method), path });
      if (path.endsWith('/summary')) return Promise.resolve(reply(200, summary));
      if (path.endsWith('/openTrades')) return Promise.resolve(reply(200, '{"trades":[]}'));
      return order(init);
    });
    const m = new FakeMarket();
    const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD), m);
    engine.onTick();
    const logs: string[] = [];
    const mirror = new OandaMirror(new OandaClient('http://127.0.0.1:1', 'practice'), 'acc', freshMirrorState(), engine, m.mid, 100_000, (x) => logs.push(x), 10);
    const jobs: Promise<void>[] = [];
    engine.on((e) => {
      if (e.type === 'open') jobs.push(mirror.onOpen(e.position));
      if (e.type === 'close') jobs.push(mirror.onClose(e.trade));
    });
    return { m, engine, mirror, logs, jobs };
  }
  const orders = () => calls.filter((c) => c.method === 'POST');

  const failures: [string, (init: RequestInit) => Promise<Response>][] = [
    ['an error of the server', async () => reply(500, '{"errorMessage":"internal"}')],
    ['an error without a text', async () => reply(503, '')],
    ['an answer that can not be read', async () => reply(201, '<html>')],
    ['an empty answer', async () => reply(201, '')],
    ['a refused order', async () => reply(201, '{"orderCancelTransaction":{"reason":"INSUFFICIENT_MARGIN"}}')],
    ['a rejected token', async () => reply(401, '{"errorMessage":"no"}')],
    ['no connection', () => Promise.reject(new Error('ECONNRESET'))],
    ['no answer at all', (init) => new Promise((_r, no) => init.signal?.addEventListener('abort', () => no(new Error('aborted'))))],
  ];
  it.each(failures)('%s: the order is sent once, never again, and the paper trade goes on by itself', async (_name, order) => {
    const { m, engine, mirror, logs, jobs } = setup(order);
    expect(engine.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'market', slPips: 20, tpPips: 40, trailPips: 10 }).ok).toBe(true);
    const paper = JSON.stringify(engine.state);
    await vi.advanceTimersByTimeAsync(20_000);
    await Promise.all(jobs);
    expect(orders()).toHaveLength(1);
    expect(JSON.stringify(engine.state)).toBe(paper);
    expect(mirror.state).toEqual(freshMirrorState());
    expect(logs.some((l) => /failed|did not fill/.test(l))).toBe(true);
    // Hours later, with everything that runs by itself, and after a restart of the copying.
    for (let k = 0; k < 60; k++) {
      m.set('EURUSD', 1.1 + k / 20_000); // the trailing stop moves as well
      engine.onTick();
      await mirror.syncStops();
      await mirror.refreshAccount();
      await vi.advanceTimersByTimeAsync(5 * MIN);
    }
    const again = new OandaMirror(new OandaClient('http://127.0.0.1:1', 'practice'), 'acc', JSON.parse(JSON.stringify(mirror.state)) as ReturnType<typeof freshMirrorState>, engine, m.mid, 100_000, () => {}, 10);
    await again.refreshAccount();
    await again.syncStops();
    // Closing the paper trade has nothing to close at the broker.
    for (const p of [...engine.state.positions]) expect(engine.close(p.id).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    await Promise.all(jobs);
    expect(orders()).toHaveLength(1);
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(1);
    expect(engine.state.history).toHaveLength(1);
    expect(engine.state.positions).toEqual([]);
  });

  it('a failed close at the broker leaves the paper trade closed, and opens nothing', async () => {
    const { engine, jobs, logs } = setup(async (init) =>
      init.method === 'POST' ? reply(201, '{"orderFillTransaction":{"price":"1.1","tradeOpened":{"tradeID":"9","units":"1"}}}') : reply(500, '{}'),
    );
    engine.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'market', slPips: 20 });
    await Promise.all(jobs);
    const id = engine.state.positions[0].id;
    engine.close(id, 4000);
    engine.close(id);
    await Promise.all(jobs);
    expect(orders()).toHaveLength(1);
    expect([engine.state.positions.length, engine.state.history.length]).toEqual([0, 2]);
    expect(logs.filter((l) => l.includes('failed')).length).toBeGreaterThan(0);
  });

  it('without the copying, trades in the paper account reach no broker at all', async () => {
    const { m } = setup(async () => reply(500, ''));
    const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS }, DEFAULT_GUARD), m);
    engine.onTick();
    engine.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'market', slPips: 20 });
    engine.close(engine.state.positions[0].id);
    await vi.advanceTimersByTimeAsync(H);
    expect(calls).toEqual([]);
  });
});

it('the cTrader connection knows no message that places, changes or closes an order', () => {
  // Orders, positions, deals and their answers have numbers in these two ranges of the Open API.
  expect(Object.entries(PT).filter(([name, type]) => /ORDER|POSITION|DEAL|EXECUTION/.test(name) || (type >= 2104 && type <= 2113) || (type >= 2118 && type <= 2126))).toEqual([]);
});

// ------------------------------------------------------------------ the whole chain

describe('the paper account as a whole: signal, order, save, crash, restart', () => {
  interface Saved {
    account: unknown;
    autopilot: unknown;
  }
  let dir = '';
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'neonfx-paper-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const check = (d: Partial<Saved>) => (parseState(d.account) && parseAutopilotState(d.autopilot) ? '' : 'not valid');
  const file = () => new StateFile<Saved>(join(dir, 'state.json'), check);
  const genome = normalize({ strategy: 'donchian', params: { period: 20 }, slAtr: 1.5, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });
  const stats = segmentStats(Array.from({ length: 40 }, (_, i) => (i % 3 ? 1 : -1)));
  const rule: Evaluation = { id: genomeId(genome), genome, desc: 'x', train: stats, val: stats, hold: stats, fitness: 2, score: 3, breadth: 1, breadthN: 4, validated: true, robust: true, at: 0, dataVersion: 1, dataId: 'A' };
  /** Quiet prices, and a break upwards in the bar that just closed. */
  function breakout(begin: number): Candle[] {
    const out: Candle[] = [];
    for (let i = 400; i >= 1; i--) {
      const at = (k: number) => 1.1 + Math.sin(k / 3) * 0.001;
      const [o, c] = [at(i + 1), i === 1 ? 1.12 : at(i)];
      out.push({ t: begin - i * H, o, h: Math.max(o, c) + 0.0003, l: Math.min(o, c) - 0.0003, c, v: 1 });
    }
    return [...out, { t: begin, o: 1.1, h: 1.1001, l: 1.0999, c: 1.1, v: 1 }];
  }
  /** The bot as it starts: everything from the file, and a save right after each trade. */
  function start(m: FakeMarket, series: () => Candle[], universe = ['EURUSD']) {
    const f = file();
    const l = f.load();
    const engine = new TradingEngine(parseState(l.data.account) ?? freshState({ ...DEFAULT_SETTINGS }, DEFAULT_GUARD), m);
    const state: AutopilotState = parseAutopilotState(l.data.autopilot) ?? freshAutopilotState({ enabled: true, universe, tf: 'H1', maxDeployments: 1 });
    const ap = new Autopilot(state, { engine, series, quote: m.quote, mid: m.mid, now: m.now, validate: async () => ({ ok: false, detail: '' }), log: () => {}, punctual: true });
    const save = () => f.save({ account: engine.state, autopilot: ap.state });
    const saveSoon = soon(save);
    engine.on((e) => {
      if (e.type !== 'modify') saveSoon();
      if (e.type === 'close') ap.onClose(e.trade);
    });
    return { engine, ap, save, from: l.from, problem: l.problem };
  }
  const settled = () => new Promise((r) => setImmediate(() => setImmediate(r)));
  const onDisk = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { account: AccountState; autopilot: AutopilotState };

  it('a trade is on disk with its owner at once, is not opened twice, and ends as planned', async () => {
    const m = new FakeMarket();
    const begin = m.t;
    let series = breakout(begin - H);
    const one = start(m, () => series);
    expect(one.from).toBe('new');
    one.ap.sync([rule]);
    one.engine.onTick();
    one.ap.onTick();
    series = breakout(begin);
    m.t = begin + 2 * MIN;
    one.ap.onTick();
    expect(one.engine.state.positions).toHaveLength(1);
    expect(existsSync(join(dir, 'state.json'))).toBe(false); // not inside the event: the owner is not known then
    await settled();
    const pos = one.engine.state.positions[0];
    expect(onDisk().account.positions).toEqual([JSON.parse(JSON.stringify(pos))]);
    expect(onDisk().autopilot.owned[String(pos.id)]).toMatchObject({ dep: rule.id });
    const limit = one.ap.config.probationRiskPct;
    expect((pos.initialRisk! / one.engine.state.balance) * 100).toBeLessThanOrEqual(limit * 1.02);

    // The power goes out: nothing is saved any more. The bot starts again in the same bar.
    const two = start(m, () => series);
    expect([two.from, two.problem]).toEqual(['file', '']);
    for (let k = 0; k < 5; k++) {
      two.engine.onTick();
      two.ap.onTick();
    }
    // The same trade, apart from the furthest it has moved against it, which prices keep up.
    expect(two.engine.state.positions).toEqual([{ ...(JSON.parse(JSON.stringify(pos)) as object), mae: expect.any(Number) }]);
    expect(two.ap.state.counters.orders).toBe(1);
    expect(two.engine.state.nextId).toBe(one.engine.state.nextId);
    // Also with the same signal in the next bar: this pair already has a trade.
    series = breakout(begin + H);
    m.t = begin + H + MIN;
    two.ap.onTick();
    expect(two.engine.state.positions).toHaveLength(1);

    // The price falls through the stop loss while the bot is off.
    m.set('EURUSD', pos.sl! - 0.002);
    const three = start(m, () => series);
    const balance = three.engine.state.balance;
    three.engine.onTick();
    expect(three.engine.state.positions).toEqual([]);
    const [trade] = three.engine.state.history;
    expect(trade).toMatchObject({ positionId: pos.id, reason: 'sl', exit: m.quote('EURUSD')!.bid });
    expect(trade.r!).toBeLessThan(-1); // at the price of now, not at the stop
    expect(three.engine.state.balance).toBeCloseTo(balance + trade.gross - (trade.commission - pos.openCommission), 2);
    expect(three.ap.state.owned).toEqual({});
    expect(three.ap.state.journal).toHaveLength(1);
    await settled();

    // The result is there after another crash, once.
    const four = start(m, () => series);
    expect(four.engine.state.history).toEqual([JSON.parse(JSON.stringify(trade))]);
    expect(four.ap.state.deployments[0].live).toMatchObject({ n: 1, consecLoss: 1 });
    four.engine.onTick();
    four.ap.onTick();
    expect([four.engine.state.history.length, four.ap.state.journal.length]).toEqual([1, 1]);
  });

  it('keeps the limits on positions, pairs and risk over a restart', async () => {
    const m = new FakeMarket();
    const begin = m.t;
    let series = breakout(begin - H);
    const pairs = ['EURUSD', 'GBPUSD', 'AUDUSD', 'NZDUSD', 'USDCAD', 'USDCHF'];
    const one = start(m, () => series, pairs);
    one.ap.config.maxOpen = 2;
    one.ap.sync([rule]);
    one.engine.onTick();
    one.ap.onTick();
    series = breakout(begin);
    m.t = begin + MIN;
    one.ap.onTick();
    const open = one.engine.state.positions.map((p) => p.symbol);
    expect(open).toHaveLength(2);
    await settled();
    const two = start(m, () => series, pairs);
    expect(two.ap.config.maxOpen).toBe(2);
    for (let h = 1; h <= 4; h++) {
      series = breakout(begin + h * H);
      m.t = begin + h * H + MIN;
      two.ap.onTick();
    }
    expect(two.engine.state.positions.map((p) => p.symbol)).toEqual(open);
    // The risk guard of the account holds for every order, whoever places it.
    const g = two.engine.state.guard;
    expect(g).toEqual(DEFAULT_GUARD);
    const refused = two.engine.submit({ symbol: 'EURGBP', side: 'buy', units: 100_000, type: 'market', slPips: 50 });
    expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/^Risk guard: this trade risks/) });
    expect(two.engine.submit({ symbol: 'EURGBP', side: 'buy', units: 1000, type: 'market' }).ok).toBe(!g.requireStopLoss);
  });

  it('a removed file costs nothing that was in the good copy: same account, same trade, same owner', async () => {
    const m = new FakeMarket();
    const begin = m.t;
    let series = breakout(begin - H);
    const one = start(m, () => series);
    one.ap.sync([rule]);
    one.engine.onTick();
    one.ap.onTick();
    series = breakout(begin);
    m.t = begin + 2 * MIN;
    one.ap.onTick();
    await settled();
    const pos = JSON.parse(JSON.stringify(one.engine.state.positions[0])) as AccountState['positions'][number];
    const copy = readFileSync(join(dir, 'state.good.json'), 'utf8');
    rmSync(join(dir, 'state.json'));

    // The bot restarts twice before anything is saved, in the same bar with the same signal.
    for (let k = 0; k < 2; k++) {
      const two = start(m, () => series);
      expect([two.from, two.problem]).toEqual(['copy', expect.stringMatching(/^The saved state is missing\. Restored from state\.good\.json of /)]);
      for (let n = 0; n < 5; n++) two.ap.onTick();
      expect(two.engine.state.positions).toEqual([pos]);
      expect([two.ap.state.counters.orders, two.ap.state.owned[String(pos.id)].dep, two.engine.state.nextId]).toEqual([1, rule.id, one.engine.state.nextId]);
      expect(existsSync(join(dir, 'state.json'))).toBe(false);
    }

    // Then it ends as planned, and is there once after another restart. The copy has not moved yet.
    const three = start(m, () => series);
    m.set('EURUSD', pos.sl! - 0.002);
    three.engine.onTick();
    await settled();
    expect(readFileSync(join(dir, 'state.good.json'), 'utf8')).toBe(copy);
    const four = start(m, () => series);
    expect([four.from, four.problem, four.engine.state.positions]).toEqual(['file', '', []]);
    expect(four.engine.state.history).toEqual([expect.objectContaining({ positionId: pos.id, reason: 'sl' })]);
    expect([four.engine.state.balance, four.ap.state.journal.length]).toEqual([three.engine.state.balance, 1]);
  });

  describe('with a file and a copy of two moments', () => {
    const path = (name: string) => join(dir, name);
    const read = (name: string) => readFileSync(path(name), 'utf8');
    type Bot = ReturnType<typeof start>;
    /** Everything that a trade changes, and that would change again if it were handled twice. */
    const facts = (b: Bot) => {
      const { balance, nextId, positions, orders, history } = b.engine.state;
      const { counters, owned, journal, deployments } = b.ap.state;
      const opened = positions.map((p) => [p.id, p.symbol, p.side, p.units, p.entry, p.openTime]);
      return JSON.parse(JSON.stringify({ balance, nextId, opened, orders, history, counters, owned: Object.keys(owned), journal, live: deployments.map((d) => d.live) })) as object;
    };
    /** The state on disk at three moments: before a trade, while it is open, and after its stop. */
    async function moments() {
      const m = new FakeMarket();
      const begin = m.t;
      const series = [breakout(begin - H), breakout(begin), breakout(begin + H)];
      let bar = 0;
      const bot = start(m, () => series[bar]);
      bot.ap.sync([rule]);
      bot.engine.onTick();
      bot.ap.onTick();
      bot.save();
      const states = [{ text: read('state.json'), facts: facts(bot) }];
      bar = 1;
      m.t = begin + 2 * MIN;
      bot.ap.onTick();
      await settled();
      const position = bot.engine.state.positions[0];
      states.push({ text: read('state.json'), facts: facts(bot) });
      const open = m.quote('EURUSD')!.bid;
      m.set('EURUSD', position.sl! - 0.002);
      bot.engine.onTick();
      await settled();
      states.push({ text: read('state.json'), facts: facts(bot) });
      expect(states.map((x) => (JSON.parse(x.text) as { account: AccountState }).account).map((x) => [x.positions.length, x.history.length])).toEqual([[0, 0], [1, 0], [0, 1]]);
      rmSync(dir, { recursive: true });
      mkdirSync(dir);
      return { m, states, series, begin, position: JSON.parse(JSON.stringify(position)) as AccountState['positions'][number], open, next: () => void (bar = 2), now: () => series[bar] };
    }
    const cases: [string, number, number, 'file' | 'copy', number][] = [
      ['the copy is newer: the trade has ended', 1, 2, 'copy', 2],
      ['the copy is newer: the trade is open', 0, 1, 'copy', 1],
      ['the copy is newer: the trade came and went', 0, 2, 'copy', 2],
      ['the file is newer: the trade has ended', 2, 1, 'file', 2],
      ['the file is newer: the trade is open', 1, 0, 'file', 1],
      ['the file is newer: the trade came and went', 2, 0, 'file', 2],
    ];
    it.each(cases)('%s: over many restarts it is handled once', async (_name, inFile, inCopy, from, newest) => {
      const x = await moments();
      const { m, states, position } = x;
      writeFileSync(path('state.json'), states[inFile].text);
      writeFileSync(path('state.good.json'), states[inCopy].text);
      // At the price it was opened at, or still past its stop when it has ended.
      m.set('EURUSD', newest === 1 ? x.open : position.sl! - 0.002);

      // Crashes before anything is saved: each time the same, also with the same signal in the same bar.
      for (let k = 0; k < 4; k++) {
        const bot = start(m, x.now);
        expect([k, bot.from, facts(bot)]).toEqual([k, from, states[newest].facts]);
        for (let n = 0; n < 4; n++) {
          bot.engine.onTick();
          bot.ap.onTick();
        }
        await settled();
        expect([k, facts(bot)]).toEqual([k, states[newest].facts]);
        expect(read('state.json')).toBe(states[inFile].text);
      }
      // Then saved, with restarts in between, and nothing changes either.
      for (let k = 0; k < 3; k++) {
        const bot = start(m, x.now);
        expect([k, bot.from, facts(bot)]).toEqual([k, k ? 'file' : from, states[newest].facts]);
        bot.engine.onTick();
        bot.ap.onTick();
        expect(bot.save()).toBe(true);
      }
      if (newest === 1) {
        // The open trade ends once, with one result.
        m.set('EURUSD', position.sl! - 0.002);
        start(m, x.now).engine.onTick();
        await settled();
        for (let k = 0; k < 3; k++) {
          const bot = start(m, x.now);
          bot.engine.onTick();
          expect([k, bot.from, bot.engine.state.positions, bot.engine.state.history.map((t) => [t.positionId, t.reason]), bot.ap.state.journal.length]).toEqual([k, 'file', [], [[position.id, 'sl']], 1]);
          expect(bot.ap.state.deployments[0].live.n).toBe(1);
        }
      }
      // The next trade gets a number that was never used, and is opened once.
      const used = JSON.parse(read('state.json')) as { account: AccountState };
      x.next();
      m.t = x.begin + H + 2 * MIN;
      m.set('EURUSD', 1.12);
      const ids = new Set<number>();
      for (let k = 0; k < 3; k++) {
        const bot = start(m, x.now);
        bot.engine.onTick();
        bot.ap.onTick();
        await settled();
        expect([k, bot.engine.state.positions.length, bot.ap.state.counters.orders]).toEqual([k, 1, 2]);
        ids.add(bot.engine.state.positions[0].id);
      }
      expect([...ids]).toEqual([used.account.nextId]);
      // What the file and the copy held is still there when one of them was restored.
      const kept = readdirSync(dir).filter((n) => n.includes('original')).map(read);
      expect(kept.sort()).toEqual(from === 'copy' ? [states[inFile].text, states[inCopy].text].sort() : []);
    });

    it('two ways from the same moment: nothing is ever saved over either of them', async () => {
      const { m, states, now } = await moments();
      const ended = JSON.parse(states[2].text) as { account: AccountState };
      ended.account.history[0].exit += 0.001;
      writeFileSync(path('state.json'), states[2].text);
      writeFileSync(path('state.good.json'), JSON.stringify(ended));
      const before = [read('state.json'), read('state.good.json')];
      for (let k = 0; k < 3; k++) {
        const bot = start(m, now);
        expect([bot.from, bot.save()]).toEqual(['unclear', false]);
        await settled();
        expect([read('state.json'), read('state.good.json')]).toEqual(before);
      }
    });
  });

  it('a damaged file costs nothing that was in the good copy, and the bot says so', async () => {
    const m = new FakeMarket();
    const one = start(m, () => []);
    one.engine.onTick();
    one.engine.submit({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'market', slPips: 20 });
    await settled();
    const { positions, balance } = one.engine.state;
    const path = join(dir, 'state.json');
    writeFileSync(path, readFileSync(path, 'utf8').slice(0, 200));
    const two = start(m, () => []);
    expect([two.from, two.engine.state.balance]).toEqual(['copy', balance]);
    expect(two.engine.state.positions).toEqual(JSON.parse(JSON.stringify(positions)));
    expect(two.problem).toContain("can't be used");
  });
});

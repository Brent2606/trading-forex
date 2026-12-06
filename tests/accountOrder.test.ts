import { describe, expect, it } from 'vitest';
import { accountSummary, continues } from '../bot/accountOrder';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, HISTORY_CAP, TradingEngine, type AccountState, type ClosedTrade } from '../src/core/account';
import { Rng } from '../src/core/rng';
import { FakeMarket } from './helpers';

/** Which of two saved accounts can be used without losing anything of the other one. */

const copy = (a: AccountState) => JSON.parse(JSON.stringify(a)) as AccountState;
const PAIRS = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'EURJPY'];

/** The real engine with a market, and a step that does something at random, as a bot or its owner does. */
function trader(seed: number, state = freshState({ ...DEFAULT_SETTINGS }, { ...DEFAULT_GUARD, enabled: false })) {
  const m = new FakeMarket();
  const e = new TradingEngine(state, m);
  const rng = new Rng(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(rng.next() * list.length)];
  const step = () => {
    m.t += 1 + Math.floor(rng.next() * 600_000);
    for (const s of PAIRS) m.set(s, m.quote(s)!.bid * (1 + (rng.next() - 0.5) * 0.004));
    const symbol = pick(PAIRS);
    const side = rng.next() < 0.5 ? 'buy' : 'sell';
    const units = 1000 * (1 + Math.floor(rng.next() * 9));
    const roll = rng.next();
    const open = e.state.positions;
    if (roll < 0.35) e.submit({ symbol, side, units, type: 'market', slPips: 10 + rng.next() * 30, tpPips: 20 + rng.next() * 60, trailPips: rng.next() < 0.3 ? 15 : null });
    else if (roll < 0.5) e.submit({ symbol, side, units, type: 'limit', price: m.quote(symbol)!.bid * (side === 'buy' ? 0.998 : 1.002), slPips: 20 });
    else if (roll < 0.6 && open.length) e.close(pick(open).id, 1000);
    else if (roll < 0.7 && open.length) e.close(pick(open).id);
    else if (roll < 0.78 && open.length) e.modify(pick(open).id, { tp: null });
    else if (roll < 0.86 && e.state.orders.length) e.cancelOrder(pick(e.state.orders).id);
    else if (roll < 0.9 && open.length) e.reverse(pick(open).id);
    e.onTick();
  };
  return { e, m, step, now: () => copy(e.state) };
}

describe('the same account at two moments', () => {
  it('a later one holds everything of each earlier one, whatever the engine did in between', () => {
    const seen = { trades: 0, partial: 0, fromOrder: 0, cancelled: 0, pairs: 0 };
    for (let seed = 1; seed <= 12; seed++) {
      const t = trader(seed);
      t.e.on((ev) => {
        if (ev.type === 'cancel') seen.cancelled++;
        if (ev.type === 'open' && ev.position.fromOrder !== null) seen.fromOrder++;
        if (ev.type === 'close' && t.e.state.positions.some((p) => p.id === ev.trade.positionId)) seen.partial++;
      });
      const moments = [t.now()];
      for (let k = 0; k < 240; k++) {
        t.step();
        if (k % 8 === 0) moments.push(t.now());
      }
      seen.trades += t.e.state.history.length;
      for (let i = 0; i < moments.length; i++) {
        for (let j = i; j < moments.length; j++) {
          seen.pairs++;
          expect([seed, i, j, continues(moments[j], moments[i])]).toEqual([seed, i, j, true]);
          // The other way round only when nothing got a number in between.
          if (moments[j].nextId > moments[i].nextId) expect([seed, i, j, continues(moments[i], moments[j])]).toEqual([seed, i, j, false]);
        }
      }
    }
    // It really did all of that.
    expect(Math.min(seen.trades / 400, seen.partial / 50, seen.fromOrder / 20, seen.cancelled / 20, seen.pairs / 5000)).toBeGreaterThan(1);
  });

  it('one that went its own way is never taken for a later one, from any moment', () => {
    let pairs = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const start = trader(seed);
      for (let k = 0; k < 20 * seed; k++) start.step();
      const base = start.now();
      const ways = [100 + seed, 200 + seed].map((s) => {
        const t = trader(s, copy(base));
        t.m.t = start.m.t + s * 1000;
        const moments: AccountState[] = [];
        for (let k = 0; k < 60; k++) {
          t.step();
          if (t.e.state.nextId > base.nextId) moments.push(t.now());
        }
        return moments;
      });
      for (const a of ways[0]) {
        for (const b of ways[1]) {
          pairs++;
          expect([seed, continues(a, b), continues(b, a)]).toEqual([seed, false, false]);
          expect([continues(a, base), continues(b, base)]).toEqual([true, true]);
        }
      }
    }
    expect(pairs).toBeGreaterThan(20_000);
  });

  it('a new account is the beginning of every one with the same start balance, and of no other', () => {
    const t = trader(3);
    for (let k = 0; k < 80; k++) t.step();
    expect(continues(t.now(), freshState())).toBe(true);
    expect(continues(freshState(), t.now())).toBe(false);
    expect(continues(t.now(), freshState({ ...DEFAULT_SETTINGS, startBalance: 5000 }))).toBe(false);
  });

  it('it still tells when the oldest trades are gone, and says no when it can not', () => {
    const one = (n: number): ClosedTrade => ({ id: 1002 + 2 * n, positionId: 1001 + 2 * n, symbol: 'EURUSD', side: 'buy', units: 1000, entry: 1.1, exit: 1.2, openTime: n, closeTime: n + 1, pips: 1, gross: 1, commission: 0, net: 1, reason: 'tp', r: 1, mfe: 1, mae: 0 });
    /** The account after n trades, as the engine keeps it. */
    const after = (n: number): AccountState => ({ ...freshState(), balance: 10_000 + n, nextId: 1001 + 2 * n, history: Array.from({ length: n }, (_, k) => one(k)).slice(-HISTORY_CAP) });
    for (const [earlier, later] of [[10, 2000], [10, 2005], [1999, 2001], [2500, 4499]]) {
      expect([earlier, later, continues(after(later), after(earlier)), continues(after(earlier), after(later))]).toEqual([earlier, later, true, false]);
    }
    // Every trade of then has gone, or some of those since then: it can't be told.
    for (const [earlier, later] of [[10, 2010], [10, 5000], [2500, 4501], [0, 2001]]) expect([earlier, later, continues(after(later), after(earlier))]).toEqual([earlier, later, false]);
    // Only an account that is full may miss its oldest trades: one that is not has lost them.
    for (const n of [50, 1999]) {
      for (const lost of [1, 5]) {
        const less = after(n);
        less.history.splice(0, lost);
        expect([n, lost, continues(less, after(10)), continues(less, after(n)), continues(after(n + 1), less)]).toEqual([n, lost, false, false, false]);
      }
    }
    const changed = after(2005);
    changed.history[1] = { ...changed.history[1], net: 2 };
    expect(continues(changed, after(10))).toBe(false);
  });
});

describe('what makes it another account', () => {
  /** An earlier moment with a trade, two open positions and two orders, and a later one. */
  function moments(): { earlier: AccountState; later: AccountState } {
    const m = new FakeMarket();
    const e = new TradingEngine(freshState({ ...DEFAULT_SETTINGS }, { ...DEFAULT_GUARD, enabled: false }), m);
    const buy = (symbol: string, units = 10_000) => expect(e.submit({ symbol, side: 'buy', units, type: 'market', slPips: 50 }).ok).toBe(true);
    const wait = (price: number) => expect(e.submit({ symbol: 'EURUSD', side: 'buy', units: 1000, type: 'limit', price, slPips: 20 }).ok).toBe(true);
    buy('USDCHF');
    e.close(e.state.positions[0].id);
    buy('EURUSD');
    buy('GBPUSD');
    wait(1.098);
    wait(1.05);
    const earlier = copy(e.state);
    m.t += 60_000;
    e.close(e.state.positions[0].id, 4000);
    e.close(e.state.positions[1].id);
    m.set('EURUSD', 1.0978);
    e.onTick(); // the first order fills, and no stop is reached
    const later = copy(e.state);
    expect([later.history.length, later.positions.length, later.orders.length, continues(later, earlier)]).toEqual([3, 2, 1, true]);
    return { earlier, later };
  }

  type Change = [string, (x: ReturnType<typeof moments>) => void];
  const changes: Change[] = [
    ['another start balance', ({ later }) => void (later.settings.startBalance = 5000)],
    ['a lower next number', ({ later }) => void (later.nextId = 1005)],
    ['a trade of before is gone', ({ later }) => void later.history.shift()],
    ['a trade of before is another one', ({ later }) => void (later.history[0].exit += 0.001)],
    ['a trade of before that was not there', ({ earlier }) => void earlier.history.shift()],
    ['a trade of before has another result, and so has the balance', ({ later }) => void ((later.history[0].net += 5), (later.balance += 5))],
    ['an open position is gone without a trade', ({ later }) => void (later.positions = later.positions.filter((p) => p.fromOrder !== null))],
    ['an open position has another entry', ({ later }) => void (later.positions[0].entry += 0.001)],
    ['an open position has another side', ({ later }) => void (later.positions[0].side = 'sell')],
    ['an open position was opened at another time', ({ later }) => void (later.positions[0].openTime += 1)],
    ['an open position is another pair', ({ later }) => void (later.positions[0].symbol = 'USDCAD')],
    ['an open position became larger', ({ later }) => void (later.positions[0].units += 1000)],
    ['a part that was closed is larger than that', ({ later }) => void (later.history[1].units += 1000)],
    ['a closed position has another entry', ({ later }) => void (later.history[2].entry += 0.001)],
    ['a closed position is open again', ({ earlier, later }) => void later.positions.push({ ...earlier.positions[1] })],
    ['an open position of before that was not there', ({ earlier }) => void earlier.positions.shift()],
    ['a position of before that was not there was closed', ({ earlier }) => void earlier.positions.pop()],
    ['a waiting order of before has another price', ({ later }) => void (later.orders[0].price += 0.001)],
    ['a waiting order of before that was not there', ({ earlier }) => void earlier.orders.pop()],
    ['an order that was not there has filled', ({ earlier }) => void earlier.orders.shift()],
    ['a balance that does not follow from the trades', ({ later }) => void (later.balance += 0.01)],
    ['a commission that does not follow either', ({ later }) => void (later.positions[0].openCommission += 0.01)],
  ];
  it.each(changes)('%s', (_name, change) => {
    const x = moments();
    change(x);
    expect(continues(x.later, x.earlier)).toBe(false);
  });

  it('a moved stop, a cancelled order and other settings do not', () => {
    const { earlier, later } = moments();
    later.positions[0].sl = 1.01;
    later.positions[0].mfe = 99;
    later.orders = [];
    later.settings.leverage = 10;
    later.guard.maxPositions = 3;
    later.day.trades = 9;
    expect(continues(later, earlier)).toBe(true);
  });
});

it('an account is told apart by a few figures', () => {
  expect(accountSummary({ ...freshState(), balance: 9924.01, nextId: 1019 })).toBe('balance 9924.01, 0 closed trades, 0 open positions, 0 waiting orders, next number 1019');
});

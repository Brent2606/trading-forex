import { describe, expect, it } from 'vitest';
import { freshState, HISTORY_CAP, type AccountState, type ClosedTrade, type MarketView } from '../src/core/account';
import type { LiveDump } from '../src/core/botTypes';
import { RemoteEngine } from '../src/ui/remote';

// Synthetic PAPER data only: fixed timestamps, no prices, no host clock, no network.
const T0 = Date.UTC(2026, 10, 25, 10);
const link = { base: 'http://localhost:8787', token: 'token-123456789' };
const view: MarketView = { quote: () => undefined, mid: () => undefined, now: () => T0, isOpen: () => true };

function trade(id: number): ClosedTrade {
  return {
    id,
    positionId: 100_000 + id,
    symbol: 'EURUSD',
    side: 'buy',
    units: 1000,
    entry: 1.1,
    exit: 1.1,
    openTime: T0,
    closeTime: T0 + 60_000,
    pips: 0,
    gross: 0,
    commission: 0,
    net: 0,
    reason: 'manual',
    r: null,
    mfe: 0,
    mae: 0,
  };
}

function setup(initial: number) {
  const bot: AccountState = freshState();
  let nextId = 1;
  const close = (n: number) => {
    for (let k = 0; k < n; k++) bot.history.push(trade(nextId++));
    if (bot.history.length > HISTORY_CAP) bot.history.splice(0, bot.history.length - HISTORY_CAP);
  };
  close(initial);
  // The mirror starts from its own, independent snapshot.
  const engine = new RemoteEngine(freshState(), view, link);
  const offsets: number[] = [];
  const sizes: number[] = [];
  const poll = (): boolean => {
    const asked = engine.confirmed;
    const historyFrom = asked <= bot.history.length ? asked : 0;
    const state = JSON.parse(JSON.stringify({ ...bot, history: bot.history.slice(historyFrom) })) as AccountState;
    const d: LiveDump = { time: T0, label: 'SIM · test', real: false, open: true, quotes: [], state, historyFrom, owned: [], notesRev: 1 };
    offsets.push(asked);
    sizes.push(state.history.length);
    return engine.sync(d);
  };
  const ids = (h: ClosedTrade[]) => h.map((t) => t.id);
  const matches = () => {
    const m = ids(engine.state.history);
    expect(m).toEqual(ids(bot.history));
    expect(new Set(m).size).toBe(m.length);
  };
  return { bot, engine, close, poll, offsets, sizes, ids, matches };
}

describe('RemoteEngine history at HISTORY_CAP', () => {
  it('keeps a small overlap on unchanged capped polls and returns false', () => {
    const s = setup(HISTORY_CAP);
    expect(s.poll()).toBe(true);
    s.matches();
    expect(s.engine.confirmed).toBe(HISTORY_CAP - 1);
    for (let k = 0; k < 5; k++) {
      expect(s.poll()).toBe(false);
      s.matches();
    }
    expect(s.offsets).toEqual([0, ...Array(5).fill(HISTORY_CAP - 1)]);
    expect(s.sizes).toEqual([HISTORY_CAP, 1, 1, 1, 1, 1]);
  });

  it.each([1, 3, 250])('follows %i eviction(s) after a full capped sync with unchanged balance, positions and orders', (n) => {
    const s = setup(HISTORY_CAP);
    s.poll();
    const balance = s.engine.state.balance;
    s.close(n);
    expect(s.bot.history).toHaveLength(HISTORY_CAP);
    const before = s.ids(s.engine.state.history);
    // The overlap shows the shift; the mirror keeps what it showed and asks for everything again.
    expect(s.poll()).toBe(false);
    expect(s.ids(s.engine.state.history)).toEqual(before);
    expect(s.engine.confirmed).toBe(0);
    // The follow-up poll installs the bot's history and reports the change.
    expect(s.poll()).toBe(true);
    s.matches();
    expect(s.engine.state.history[0].id).toBe(n + 1);
    expect([s.engine.state.balance, s.engine.state.positions.length, s.engine.state.orders.length]).toEqual([balance, 0, 0]);
    // Afterwards it is back to the overlap, without full downloads.
    expect(s.poll()).toBe(false);
    expect(s.poll()).toBe(false);
    s.matches();
    expect(s.offsets).toEqual([0, HISTORY_CAP - 1, 0, HISTORY_CAP - 1, HISTORY_CAP - 1]);
    expect(s.sizes).toEqual([HISTORY_CAP, 1, HISTORY_CAP, 1, 1]);
  });

  it.each([
    [HISTORY_CAP - 1, 2],
    [HISTORY_CAP - 1, 1],
    [HISTORY_CAP - 3, 5],
    [HISTORY_CAP - 10, 40],
  ])('crosses the cap from %i with %i close(s) between polls', (start, n) => {
    const s = setup(start - 5);
    s.poll();
    s.close(5);
    // An ordinary incremental poll below the cap.
    expect(s.poll()).toBe(true);
    s.matches();
    expect(s.engine.confirmed).toBe(start);
    const before = s.ids(s.engine.state.history);
    s.close(n);
    // The suffix reaches the cap: no guessed mixture is shown, a refresh is requested.
    expect(s.poll()).toBe(false);
    expect(s.ids(s.engine.state.history)).toEqual(before);
    expect(s.engine.confirmed).toBe(0);
    expect(s.poll()).toBe(true);
    s.matches();
    expect(s.engine.confirmed).toBe(HISTORY_CAP - 1);
    expect(s.poll()).toBe(false);
    s.matches();
    expect(s.offsets).toEqual([0, start - 5, start, 0, HISTORY_CAP - 1]);
    // Across the cap the bot's suffix is cut short by its evictions: it cannot rebuild the prefix.
    expect(s.sizes).toEqual([start - 5, 5, Math.min(n, HISTORY_CAP - start), HISTORY_CAP, 1]);
  });

  it('keeps the incremental cursor below the cap and transfers only new trades', () => {
    const s = setup(10);
    expect(s.poll()).toBe(true);
    expect(s.engine.confirmed).toBe(10);
    expect(s.poll()).toBe(false);
    s.close(3);
    expect(s.poll()).toBe(true);
    s.matches();
    expect(s.engine.confirmed).toBe(13);
    s.close(1);
    expect(s.poll()).toBe(true);
    s.matches();
    expect(s.engine.confirmed).toBe(14);
    expect(s.offsets).toEqual([0, 10, 10, 13]);
    expect(s.sizes).toEqual([10, 0, 3, 1]);
  });

  it('returns true when an authoritative replacement changes only the trade ids', () => {
    const s = setup(HISTORY_CAP);
    s.poll();
    s.close(1);
    s.poll();
    const r = s.poll();
    expect(s.offsets.at(-1)).toBe(0);
    expect(r).toBe(true);
    s.matches();
  });
});

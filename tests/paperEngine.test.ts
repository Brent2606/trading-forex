import { describe, expect, it } from 'vitest';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, MARKET_CLOSED, parseState, TradingEngine, validQuote, type AccountState, type EngineEvent, type GuardSettings, type OrderRequest, type Position } from '../src/core/account';
import { getInstrument, INSTRUMENTS, LOT_UNITS } from '../src/core/instruments';
import type { Quote } from '../src/core/rates';
import { lotsForRisk } from '../src/core/risk';
import { Rng } from '../src/core/rng';
import { FakeMarket } from './helpers';

/**
 * The paper account when it runs unattended for a long time: bad, missing and returning
 * prices, restarts with open positions, and limits that hold at every moment. Nothing here
 * talks to a broker: the prices are made up in the test.
 */

/** A market whose prices can go missing or wrong per pair, and come back. */
class BrokenMarket extends FakeMarket {
  readonly broken = new Map<string, Partial<Quote> | null>();
  override quote = (s: string): Quote | undefined => {
    const b = this.broken.get(s);
    return b === undefined ? this.quotes[s] : b === null ? undefined : { ...this.quotes[s], ...b };
  };
  override mid = (s: string): number | undefined => {
    const b = this.broken.get(s);
    return b === undefined ? this.quotes[s]?.mid : b === null ? undefined : (b.mid ?? this.quotes[s]?.mid);
  };
}

function setup(guard: Partial<GuardSettings> = {}, state?: AccountState, market = new BrokenMarket()) {
  const engine = new TradingEngine(state ?? freshState(DEFAULT_SETTINGS, { ...DEFAULT_GUARD, ...guard }), market);
  const events: EngineEvent[] = [];
  engine.on((e) => events.push(e));
  engine.onTick();
  return { m: market, engine, events };
}
const buy = (over: Partial<OrderRequest> = {}): OrderRequest => ({ symbol: 'EURUSD', side: 'buy', units: 10_000, type: 'market', slPips: 30, tpPips: 60, ...over });
const ok = <T>(r: { ok: true; value: T } | { ok: false; error: string }): T => {
  if (!r.ok) throw new Error(r.error);
  return r.value;
};
const restart = (engine: TradingEngine, market: BrokenMarket) => {
  const state = parseState(JSON.parse(JSON.stringify(engine.state)));
  expect(state).not.toBeNull();
  return setup({}, state!, market);
};

const WRONG: [string, Partial<Quote> | null][] = [
  ['is missing', null],
  ['is not a number', { bid: NaN, ask: NaN, mid: NaN }],
  ['has no bid', { bid: undefined as unknown as number }],
  ['is zero', { bid: 0, ask: 0, mid: 0 }],
  ['is negative', { bid: -1.1, ask: -1.1, mid: -1.1 }],
  ['is infinite', { bid: Infinity, ask: Infinity, mid: Infinity }],
  ['has an ask below the bid', { bid: 1.1, ask: 1.0, mid: 1.05 }],
];

describe('when the price of an open position is wrong', () => {
  it.each(WRONG)('%s: nothing is closed or crashes, and the account keeps its money', (_name, wrong) => {
    const { m, engine, events } = setup();
    const p = ok(engine.submit(buy()));
    m.set('EURUSD', 1.1004);
    engine.onTick();
    const before = { balance: engine.state.balance, floating: engine.metrics().floating };
    m.broken.set('EURUSD', wrong);
    expect(validQuote(m.quote('EURUSD'))).toBe(false);
    for (let k = 0; k < 3; k++) engine.onTick();
    expect(engine.state.positions.map((x) => x.id)).toEqual([p.id]);
    expect(engine.state.history).toEqual([]);
    expect(engine.state.balance).toBe(before.balance);
    // Valued at the last valid price, and the figures say that they are not up to date.
    expect(engine.metrics()).toMatchObject({ floating: before.floating, unpriced: ['EURUSD'] });
    expect(engine.close(p.id)).toEqual({ ok: false, error: 'No price for EURUSD' });
    expect(engine.modify(p.id, { sl: 1.09 })).toMatchObject({ ok: false });
    expect(engine.reverse(p.id)).toMatchObject({ ok: false });
    expect(engine.breakEven(p.id)).toMatchObject({ ok: false });
    expect(events.filter((e) => e.type === 'close')).toEqual([]);
    expect(parseState(JSON.parse(JSON.stringify(engine.state)))).not.toBeNull();
    // Also no new risk on any pair while the account can't be valued.
    expect(engine.submit(buy({ symbol: 'GBPUSD' }))).toMatchObject({ ok: false, error: expect.stringContaining('No valid price for EURUSD') });

    // The price is back, below the stop: the stop works at the price of now.
    m.broken.clear();
    m.set('EURUSD', 1.096);
    engine.onTick();
    expect(engine.state.positions).toEqual([]);
    expect(engine.state.history[0]).toMatchObject({ reason: 'sl', exit: 1.096 });
    expect(engine.metrics().unpriced).toBeUndefined();
    expect(engine.submit(buy({ symbol: 'GBPUSD' })).ok).toBe(true);
  });

  it.each(WRONG)('%s on a pair without a position: that pair is refused, others are not', (_name, wrong) => {
    const { m, engine } = setup();
    m.broken.set('EURUSD', wrong);
    expect(engine.submit(buy())).toEqual({ ok: false, error: 'No price for EURUSD' });
    expect(engine.submit(buy({ type: 'limit', price: 1.05 }))).toMatchObject({ ok: false });
    expect(engine.submit(buy({ symbol: 'GBPUSD' })).ok).toBe(true);
  });
});

describe('when the price to convert with is wrong', () => {
  it('keeps using the last valid one for what is open, and takes no new order without any', () => {
    const { m, engine } = setup();
    const p = ok(engine.submit(buy({ symbol: 'EURGBP', units: 5000 })));
    const before = engine.metrics();
    m.broken.set('GBPUSD', { mid: NaN, bid: NaN, ask: NaN });
    m.broken.set('EURUSD', { mid: NaN, bid: NaN, ask: NaN });
    engine.onTick();
    expect(engine.metrics()).toEqual(before);
    expect(engine.close(p.id).ok).toBe(true);
    expect(Number.isFinite(engine.state.balance)).toBe(true);

    // After a restart there is no last valid price: positions wait, and nothing crashes.
    m.broken.clear();
    ok(engine.submit(buy({ symbol: 'EURGBP', units: 5000 })));
    m.broken.set('GBPUSD', null);
    const { engine: again } = restart(engine, m);
    expect(again.metrics()).toMatchObject({ floating: 0, unpriced: ['EURGBP'] });
    expect(again.close(again.state.positions[0].id)).toEqual({ ok: false, error: 'No price to convert EURGBP with' });
    expect(again.submit(buy()).ok).toBe(false);
    m.broken.clear();
    again.onTick();
    expect(again.metrics().unpriced).toBeUndefined();
    expect(again.close(again.state.positions[0].id).ok).toBe(true);
  });

  it('refuses an order on a pair that can not be converted, with no position open', () => {
    const { m, engine } = setup();
    const { engine: fresh } = setup({}, freshState(), Object.assign(new BrokenMarket(), { broken: new Map([['GBPUSD', null]]) }));
    expect(fresh.submit(buy({ symbol: 'EURGBP' }))).toEqual({ ok: false, error: 'No price to convert EURGBP with' });
    expect(engine.submit(buy({ symbol: 'EURGBP' })).ok).toBe(true);
    expect(m.broken.size).toBe(0);
  });
});

describe('a restart with an open position', () => {
  it('goes on with the same position, stop, target and money, and pays nothing twice', () => {
    const { m, engine } = setup();
    ok(engine.submit(buy()));
    ok(engine.submit(buy({ type: 'limit', price: 1.09 })));
    m.set('EURUSD', 1.101);
    engine.onTick();
    const before = { state: JSON.stringify(engine.state), metrics: engine.metrics() };
    const { engine: again, events } = restart(engine, m);
    expect(JSON.stringify(again.state)).toBe(before.state);
    expect(again.metrics()).toEqual(before.metrics);
    expect(events).toEqual([]);
    m.set('EURUSD', 1.1062);
    again.onTick();
    expect(again.state.history).toHaveLength(1);
    expect(again.state.history[0]).toMatchObject({ reason: 'tp', exit: 1.1062 });
    expect(again.state.balance).toBeCloseTo(10_000 + again.state.history[0].net, 2);
  });

  it('waits for the first price: no crash, no close, no new trading day on an unknown equity', () => {
    const { m, engine } = setup();
    ok(engine.submit(buy()));
    engine.state.day.locked = true;
    engine.state.day.lockReason = 'test';
    const day = { ...engine.state.day };
    m.broken.set('EURUSD', null);
    m.t += 2 * 86_400_000;
    const { engine: again } = restart(engine, m);
    for (let k = 0; k < 3; k++) again.onTick();
    expect(again.metrics()).toMatchObject({ floating: 0, unpriced: ['EURUSD'] });
    expect(again.state.positions).toHaveLength(1);
    expect(again.state.day).toEqual(day); // still locked
    m.broken.clear();
    m.set('EURUSD', 1.1);
    again.onTick();
    expect(again.state.day).toMatchObject({ locked: false, startEquity: again.metrics().equity });
  });

  it('fills a stop that was passed meanwhile at the first price, not at the stop', () => {
    const { m, engine } = setup();
    ok(engine.submit(buy()));
    m.set('EURUSD', 1.08);
    const { engine: again } = restart(engine, m);
    expect(again.state.history[0]).toMatchObject({ reason: 'sl', exit: 1.08 });
    expect(again.state.history[0].r).toBeLessThan(-5);
  });
});

describe('a waiting order that triggers', () => {
  const place = () => {
    const s = setup();
    ok(s.engine.submit(buy({ units: 30_000, type: 'limit', price: 1.098, slPips: 50 })));
    return s;
  };
  const trigger = (s: ReturnType<typeof place>) => {
    s.m.set('EURUSD', 1.0975);
    s.engine.onTick();
    return s.events.filter((e) => e.type === 'cancel').map((e) => (e.type === 'cancel' ? e.reason : ''));
  };

  it('opens when it is still within the limits', () => {
    const s = place();
    expect(trigger(s)).toEqual([]);
    expect(s.engine.state.positions).toHaveLength(1);
  });

  it('is cancelled when its risk is above the limit of now', () => {
    const s = place();
    s.engine.state.guard.maxRiskPct = 0.5;
    expect(trigger(s)[0]).toContain('limit 0.5%');
    expect(s.engine.state.positions).toEqual([]);
    expect(s.engine.state.orders).toEqual([]);
  });

  it('is cancelled when the equity has become too small for it', () => {
    const s = place();
    s.engine.state.balance = 4000;
    expect(trigger(s)[0]).toContain('Risk guard: this trade risks');
    expect(s.engine.state.positions).toEqual([]);
  });

  it('is cancelled when it has no stop and one is required by now', () => {
    const s = setup({ requireStopLoss: false });
    ok(s.engine.submit(buy({ type: 'limit', price: 1.098, slPips: null })));
    s.engine.state.guard.requireStopLoss = true;
    expect(trigger(s)[0]).toContain('stop loss (or trailing stop) is required');
    expect(s.engine.state.positions).toEqual([]);
  });

  it('waits while the account can not be valued, and is checked when it can', () => {
    const s = setup();
    ok(s.engine.submit(buy({ symbol: 'GBPUSD' })));
    ok(s.engine.submit(buy({ type: 'limit', price: 1.098 })));
    s.m.broken.set('GBPUSD', null);
    expect(trigger(s)).toEqual([]);
    expect(s.engine.state).toMatchObject({ orders: [{ price: 1.098 }], positions: [{ symbol: 'GBPUSD' }] });
    s.m.broken.clear();
    s.engine.onTick();
    expect(s.engine.state.positions).toHaveLength(2);
    expect(s.engine.state.orders).toEqual([]);
  });
});

describe('closing everything at the daily loss limit', () => {
  it('goes on until every position is closed, also when a price was missing at first', () => {
    const s = setup({ autoFlatten: true, dailyLossPct: 1 });
    ok(s.engine.submit(buy({ units: 30_000, slPips: 60 })));
    ok(s.engine.submit(buy({ symbol: 'GBPUSD', units: 1000 })));
    s.m.broken.set('GBPUSD', null);
    s.m.set('EURUSD', 1.0955);
    s.engine.onTick();
    expect(s.engine.state.day.locked).toBe(true);
    expect(s.engine.state.positions.map((p) => p.symbol)).toEqual(['GBPUSD']);
    s.engine.onTick();
    expect(s.engine.state.positions).toHaveLength(1);
    s.m.broken.clear();
    s.engine.onTick();
    expect(s.engine.state.positions).toEqual([]);
    expect(s.engine.state.history.map((t) => t.reason)).toEqual(['guard', 'guard']);
    expect(s.events.filter((e) => e.type === 'guard-lock')).toHaveLength(1);
    expect(s.engine.submit(buy()).ok).toBe(false); // still locked
  });

  /** The guard locks and closes EURUSD; GBPUSD has no price and stays open. */
  const lockedWithGbpUnquoted = () => {
    const s = setup({ autoFlatten: true, dailyLossPct: 1 });
    const eur = ok(s.engine.submit(buy({ units: 30_000, slPips: 60 })));
    const gbp = ok(s.engine.submit(buy({ symbol: 'GBPUSD', units: 1000 })));
    const seen: boolean[] = [];
    s.engine.on((e) => {
      if (e.type === 'close') seen.push(s.engine.state.flattenPending);
    });
    s.m.broken.set('GBPUSD', null);
    s.m.set('EURUSD', 1.0955);
    s.engine.onTick();
    expect(s.engine.state.day.locked).toBe(true);
    expect(s.engine.state.history.map((t) => [t.positionId, t.reason])).toEqual([[eur.id, 'guard']]);
    expect(s.engine.state.positions.map((p) => p.id)).toEqual([gbp.id]);
    expect(s.engine.state.flattenPending).toBe(true);
    // A snapshot taken by a listener at the close keeps the intent.
    expect(seen).toEqual([true]);
    return { ...s, gbp };
  };

  it('goes on after a restart while a price is still missing, and closes the rest exactly once', () => {
    const s = lockedWithGbpUnquoted();
    const r = restart(s.engine, s.m);
    expect(r.engine.state.flattenPending).toBe(true);
    expect(r.engine.state.day.locked).toBe(true);
    const copy = () => JSON.parse(JSON.stringify({ positions: r.engine.state.positions, history: r.engine.state.history }));
    const before = copy();
    for (let k = 0; k < 3; k++) r.engine.onTick();
    expect(copy()).toEqual(before);
    expect(r.engine.state.flattenPending).toBe(true);
    expect(r.events.filter((e) => e.type === 'close')).toEqual([]);

    s.m.broken.clear();
    s.m.set('GBPUSD', 1.302); // between its stop (1.2971) and target (1.3061)
    for (let k = 0; k < 3; k++) r.engine.onTick();
    expect(r.engine.state.positions).toEqual([]);
    const trades = r.engine.state.history.filter((t) => t.positionId === s.gbp.id);
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ symbol: 'GBPUSD', exit: 1.302, reason: 'guard' });
    const closes = r.events.filter((e) => e.type === 'close' && e.trade.positionId === s.gbp.id);
    expect(closes).toHaveLength(1);
    expect(r.events.filter((e) => e.type === 'close')).toHaveLength(1);
    expect(r.engine.state.history).toHaveLength(2);
    expect(r.engine.state.flattenPending).toBe(false);
    expect(parseState(JSON.parse(JSON.stringify(r.engine.state)))?.flattenPending).toBe(false);
  });

  it('a reset clears a pending flatten', () => {
    const s = lockedWithGbpUnquoted();
    s.engine.reset();
    expect(s.engine.state.flattenPending).toBe(false);
    expect(s.engine.state.positions).toEqual([]);
  });

  it('an older snapshot without the flag loads, and the lock alone closes nothing', () => {
    const s = lockedWithGbpUnquoted();
    const raw = JSON.parse(JSON.stringify(s.engine.state)) as Record<string, unknown>;
    delete raw.flattenPending;
    expect(parseState({ ...raw, flattenPending: 'true' })?.flattenPending).toBe(false);
    const state = parseState(raw);
    expect(state).not.toBeNull();
    expect(state!.flattenPending).toBe(false);
    expect(state!.day.locked).toBe(true);
    const r = setup({}, state!, s.m);
    s.m.broken.clear();
    s.m.set('GBPUSD', 1.302);
    for (let k = 0; k < 3; k++) r.engine.onTick();
    expect(r.engine.state.day.locked).toBe(true);
    expect(r.engine.state.positions.map((p) => p.id)).toEqual([s.gbp.id]);
    expect(r.engine.state.history).toHaveLength(1);
    expect(r.events.filter((e) => e.type === 'close')).toEqual([]);
  });

  it('a stop-out goes past a position that has no price now', () => {
    const s = setup({ enabled: false });
    ok(s.engine.submit(buy({ units: 150_000, slPips: null, tpPips: null })));
    ok(s.engine.submit(buy({ symbol: 'GBPUSD', units: 80_000, slPips: null, tpPips: null })));
    s.m.set('GBPUSD', 1.25); // the largest loss, and then its price is gone
    s.engine.onTick();
    expect(s.engine.state.positions).toHaveLength(2);
    s.m.broken.set('GBPUSD', null);
    s.m.set('EURUSD', 1.087);
    const [eur, gbp] = s.engine.state.positions.map((p) => s.engine.floating(p));
    expect(gbp).toBeLessThan(eur);
    s.engine.onTick();
    expect(s.engine.state.history.map((t) => [t.symbol, t.reason])).toEqual([['EURUSD', 'stopout']]);
    expect(s.engine.state.positions.map((p) => p.symbol)).toEqual(['GBPUSD']);
  });
});

describe('limits of a trade and of the account', () => {
  it('refuses a stop or target that is not a price, so a stop can not be lost that way', () => {
    const { engine } = setup();
    const p = ok(engine.submit(buy())) as Position;
    const before = { sl: p.sl, tp: p.tp };
    for (const v of [NaN, Infinity, 0, -1]) {
      expect(engine.modify(p.id, { sl: v }).ok).toBe(false);
      expect(engine.modify(p.id, { tp: v }).ok).toBe(false);
      for (const name of ['slPips', 'tpPips', 'trailPips'] as const) expect(engine.submit(buy({ [name]: v })).ok).toBe(false);
    }
    expect({ sl: p.sl, tp: p.tp }).toEqual(before);
    for (const units of [NaN, Infinity, 0, -1000, 1500, 1000.5]) expect(engine.submit(buy({ units })).ok).toBe(false);
    expect(engine.state.positions).toHaveLength(1);
  });

  it('takes no new risk without any equity', () => {
    const { engine } = setup();
    engine.state.balance = 0;
    expect(engine.submit(buy({ units: 1000 })).ok).toBe(false);
    engine.state.balance = -500;
    expect(engine.submit(buy({ units: 1000 })).ok).toBe(false);
    expect(engine.state.positions).toEqual([]);
  });

  it('says why trading is not possible: the weekend, or what the price source reports', () => {
    const m = new BrokenMarket();
    let why: string | null = null;
    Object.assign(m, { isOpen: () => false, closedReason: () => why });
    const { engine } = setup({}, freshState(), m);
    expect(engine.submit(buy())).toEqual({ ok: false, error: MARKET_CLOSED });
    why = 'No price from the broker for 2 minutes';
    expect(engine.submit(buy())).toEqual({ ok: false, error: why });
  });

  it('adds up what is lost when every stop is hit, with costs, and counts what has no stop', () => {
    const { m, engine } = setup({ requireStopLoss: false });
    expect(engine.openRisk()).toEqual({ usd: 0, pct: 0, withoutStop: 0 });
    const p = ok(engine.submit(buy())) as { sl: number };
    ok(engine.submit(buy({ symbol: 'GBPUSD', slPips: null })));
    m.set('EURUSD', 1.1005);
    engine.onTick();
    const usd = (1.1005 - p.sl) * 10_000 + 0.35;
    expect(engine.openRisk().usd).toBeCloseTo(usd, 6);
    expect(engine.openRisk().pct).toBeCloseTo((usd / engine.metrics().equity) * 100, 6);
    expect(engine.openRisk().withoutStop).toBe(1);
    // In yen: the same sum through the price to convert with.
    const { m: m2, engine: e2 } = setup();
    ok(e2.submit(buy({ symbol: 'USDJPY', side: 'sell', units: 2000 })));
    expect(e2.openRisk().usd).toBeCloseTo((0.29 * 2000) / m2.mid('USDJPY')! + 0.07, 2);
  });

  it('loses exactly the risk that was asked for at the stop, on every pair the test has prices for', () => {
    for (const inst of INSTRUMENTS.filter((i) => new FakeMarket().quote(i.symbol))) {
      for (const side of ['buy', 'sell'] as const) {
        const { m, engine } = setup();
        const slPips = 25;
        const pip = (LOT_UNITS * inst.pip) / (inst.quote === 'USD' ? 1 : inst.quote === 'GBP' ? 1 / m.mid('GBPUSD')! : m.mid(`USD${inst.quote}`)!);
        const lots = lotsForRisk({ equity: 10_000, riskPct: 0.5, slPips, pipValuePerLot: pip, commissionPerLotRoundTrip: 7 });
        const p = ok(engine.submit(buy({ symbol: inst.symbol, side, units: Math.round(lots * LOT_UNITS), slPips, tpPips: null }))) as { sl: number };
        // Exactly at the stop: the bid for a long, the ask for a short.
        m.set(inst.symbol, side === 'buy' ? p.sl : p.sl - inst.pip);
        engine.onTick();
        const [t] = engine.state.history;
        expect(t.reason, inst.symbol).toBe('sl');
        expect(t.r, inst.symbol).toBeCloseTo(-1, 1);
        expect(-t.net).toBeLessThanOrEqual(50.5);
        expect(-t.net).toBeGreaterThan(42);
      }
    }
  });
});

describe('thousands of steps with prices that come and go', () => {
  it('keeps the books right, stays within every limit, and survives restarts at any moment', () => {
    const pairs = ['EURUSD', 'GBPUSD', 'USDJPY', 'EURGBP', 'EURJPY', 'AUDUSD'];
    let opened = 0;
    let refused = 0;
    let closedWhileOthersMissing = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const rng = new Rng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng.next() * xs.length)];
      const m = new BrokenMarket();
      let s = setup({ maxPositions: 5 }, undefined, m);
      for (let step = 0; step < 700; step++) {
        m.t += 60_000 * Math.ceil(rng.next() * 90);
        for (const sym of pairs) {
          const inst = getInstrument(sym);
          if (rng.next() < 0.8) m.set(sym, m.quotes[sym].bid * (1 + (rng.next() - 0.5) * 0.004), 0.5 + rng.next() * (rng.next() < 0.02 ? 30 : 1.5));
          if (rng.next() < 0.03) m.broken.set(sym, pick(WRONG)[1]);
          else if (rng.next() < 0.25) m.broken.delete(sym);
          expect(inst.symbol).toBe(sym);
        }
        const before = { history: s.engine.state.history.length, missing: m.broken.size };
        const roll = rng.next();
        if (roll < 0.35) {
          const sym = pick(pairs);
          const q = m.quotes[sym];
          const type = pick(['market', 'market', 'limit', 'stop'] as const);
          const side = pick(['buy', 'sell'] as const);
          const away = q.bid * 0.002 * ((type === 'limit') === (side === 'buy') ? -1 : 1);
          const eq = s.engine.metrics().equity;
          const r = s.engine.submit({ symbol: sym, side, units: 1000 * Math.ceil(rng.next() * 40), type, price: q.bid + away, slPips: rng.next() < 0.9 ? 10 + rng.next() * 60 : null, tpPips: rng.next() < 0.5 ? 20 + rng.next() * 80 : null, trailPips: rng.next() < 0.2 ? 15 + rng.next() * 30 : null });
          if (r.ok && type === 'market') {
            opened++;
            const p = r.value as { initialRisk: number | null };
            expect(p.initialRisk! / eq).toBeLessThanOrEqual(0.02 + 1e-9);
          } else if (!r.ok) refused++;
        } else if (roll < 0.45 && s.engine.state.positions.length) s.engine.close(pick(s.engine.state.positions).id);
        else if (roll < 0.5 && s.engine.state.positions.length) s.engine.modify(pick(s.engine.state.positions).id, { sl: pick([NaN, 0, 1.05, null]) });
        else if (roll < 0.55) s = restart(s.engine, m);
        s.engine.onTick();
        if (before.missing && s.engine.state.history.length > before.history) closedWhileOthersMissing++;

        const st = s.engine.state;
        // The books: the start, every closed trade, and the opening costs of what is open.
        const net = st.history.reduce((a, t) => a + t.net, 0);
        const open = st.positions.reduce((a, p) => a + p.openCommission, 0);
        expect(st.balance).toBeCloseTo(10_000 + net - open, 1);
        expect(st.positions.length + st.orders.length).toBeLessThanOrEqual(5);
        for (const p of st.positions) expect(p.sl !== null && p.sl > 0).toBe(true);
        for (const t of st.history) expect([t.net, t.exit, t.commission].every(Number.isFinite) && t.exit > 0).toBe(true);
        expect(new Set([...st.positions, ...st.history, ...st.orders].map((x) => x.id)).size).toBe(st.positions.length + st.history.length + st.orders.length);
        const x = s.engine.metrics();
        expect([x.equity, x.margin, x.floating, s.engine.openRisk().usd].every(Number.isFinite)).toBe(true);
        expect((x.unpriced ?? []).every((u) => m.broken.has(u) || u.length === 6)).toBe(true);
        if (st.balance < 2000) break;
      }
    }
    expect(opened).toBeGreaterThan(150);
    expect(refused).toBeGreaterThan(150);
    expect(closedWhileOthersMissing).toBeGreaterThan(20);
  }, 60_000);
});

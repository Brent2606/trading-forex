import { afterEach, describe, expect, it, vi } from 'vitest';
import { stateProblem, type Saved } from '../bot/savedState';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, MARKET_CLOSED, freshState, TradingEngine } from '../src/core/account';
import { Autopilot, freshAutopilotState, parseAutopilotState, type AutopilotDeps, type AutopilotState } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { dateTime } from '../src/core/format';
import { ALL_SESSIONS, genomeId, normalize, type Genome } from '../src/core/genome';
import { setLang } from '../src/core/i18n';
import { segmentStats, type Evaluation } from '../src/core/lab';
import {
  readSignalLog,
  recordSignal,
  SIGNAL_LOG_CAP,
  SIGNAL_REASON_GROUPS,
  SIGNAL_ROWS_MAX,
  signalReasonGroup,
  summarizeSignalLog,
  type SignalLog,
  type SignalLogSummary,
  type SignalRecord,
} from '../src/core/signalLog';
import { formatSignalLog } from '../src/ui/signalLog';
import { FakeMarket } from './helpers';

// ---------------------------------------------------------------------------------------------
// Fixture: the UTC H1 Donchian breakout of tests/lastDecision.test.ts, on a controllable market.

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 23, 0);
const inBarAfter = (n: number, ms = 2000) => T0 + (n - 1) * H + ms;

function series(n: number, breakout: boolean, base = 1.1): Candle[] {
  const c: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const p = base + Math.sin(i / 3) * 0.0005;
    c.push({ t: T0 + i * H, o: p, h: p + 0.0006, l: p - 0.0006, c: p, v: 10 });
  }
  if (breakout) c[n - 2] = { t: T0 + (n - 2) * H, o: base, h: base + 0.004, l: base - 0.0002, c: base + 0.0035, v: 10 };
  return c;
}

const donchian: Genome = normalize({ strategy: 'donchian', params: { period: 20 }, slAtr: 1.5, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });
const A = genomeId(donchian);

function evaluation(g: Genome): Evaluation {
  const s = segmentStats(Array.from({ length: 40 }, (_, i) => (i % 3 ? 1 : -1)));
  return { id: genomeId(g), genome: g, desc: 'x', train: s, val: s, hold: s, fitness: 2, score: 2, breadth: 1, breadthN: 4, validated: true, robust: true, at: 0, dataVersion: 0 };
}

class Market extends FakeMarket {
  open = true;
  isOpen = (): boolean => this.open;
}

function setup() {
  const m = new Market();
  const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD), m);
  engine.onTick();
  let data: Record<string, Candle[]> = { EURUSD: series(400, false), GBPUSD: series(400, false, 1.3) };
  const deps: AutopilotDeps = {
    engine,
    series: (s) => data[s] ?? [],
    quote: m.quote,
    mid: m.mid,
    now: m.now,
    validate: async () => ({ ok: true, detail: 'ok' }),
    log: () => {},
  };
  const ap = new Autopilot(freshAutopilotState({ enabled: true, universe: ['EURUSD', 'GBPUSD'], tf: 'H1' }), deps);
  engine.on((e) => {
    if (e.type === 'close') ap.onClose(e.trade);
  });
  /** Moves the clock and refreshes the quotes, so their time is that of now. */
  const at = (t: number) => {
    m.t = t;
    m.set('EURUSD', 1.1035, 1);
    m.set('GBPUSD', 1.3035, 1);
  };
  ap.sync([evaluation(donchian)]);
  expect(ap.liveDeployments().map((d) => d.id)).toEqual([A]);
  at(inBarAfter(400));
  ap.onTick(); // first sight of both pairs: only remembered
  expect(ap.state.counters.signals).toBe(0);
  const submit = vi.spyOn(engine, 'submit');
  /** Moves to the bar after the `n`-candle series and gives each pair a breakout or not. */
  const bar = (n: number, eur: boolean, gbp: boolean) => {
    at(inBarAfter(n));
    data = { EURUSD: series(n, eur), GBPUSD: series(n, gbp, 1.3) };
  };
  return { m, engine, ap, deps, submit, bar };
}

const REC: SignalRecord = { at: Date.UTC(2026, 11, 1, 10), dep: 'd1', desc: 'Donchian 20 breakout', strategy: 'donchian', symbol: 'EURUSD', side: 'buy', outcome: 'skipped', reason: 'already in a trade on this pair' };
const rec = (over: Record<string, unknown> = {}) => ({ ...REC, ...over }) as SignalRecord;
const LOST: SignalLog = { entries: [], dropped: 1 };
const throwing = () =>
  new Proxy(
    {},
    {
      get: () => {
        throw new Error('boom');
      },
    },
  );
function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

// ---------------------------------------------------------------------------------------------

describe('signal log in a real paper run (TradingEngine + Autopilot)', () => {
  it('keeps one record per judged signal, as decided, over a restart and after retirement', () => {
    const s = setup();
    const dep = s.ap.state.deployments[0];
    const expected: SignalRecord[] = [];
    const judged = () => {
      const d = s.ap.lastDecisionFor(A)!;
      expect(d).not.toBeNull();
      expected.push({ ...d, dep: A, desc: dep.desc, strategy: 'donchian' });
      expect(s.ap.state.signalLog).toEqual({ entries: expected, dropped: 0 });
    };
    // 1. A fresh EURUSD breakout opens a paper trade.
    s.bar(401, true, false);
    s.ap.onTick();
    expect(s.engine.state.positions).toHaveLength(1);
    judged();
    expect(expected[0]).toMatchObject({ at: inBarAfter(401), symbol: 'EURUSD', side: 'buy', outcome: 'opened', positionId: s.engine.state.positions[0].id });
    // 2. Another EURUSD breakout: already in a trade on this pair.
    s.bar(402, true, false);
    s.ap.onTick();
    judged();
    expect(expected[1]).toMatchObject({ outcome: 'skipped', reason: 'already in a trade on this pair' });
    // 3. A GBPUSD-only breakout with room for one autopilot position (test only): portfolio limit.
    s.ap.state.config.maxOpen = 1;
    s.bar(403, false, true);
    s.ap.onTick();
    judged();
    expect(expected[2]).toMatchObject({ symbol: 'GBPUSD', outcome: 'skipped', reason: 'max 1 autopilot positions open' });
    // 4. The paper engine refuses: market closed while the quotes are fresh.
    s.ap.state.config.maxOpen = 6;
    s.m.open = false;
    s.bar(404, false, true);
    s.ap.onTick();
    s.m.open = true;
    judged();
    expect(expected[3]).toMatchObject({ symbol: 'GBPUSD', outcome: 'rejected', reason: MARKET_CLOSED });
    expect(s.submit.mock.results.map((r) => r.value.ok)).toEqual([true, false]);

    const st = s.ap.state;
    const log = st.signalLog!;
    const n = (o: SignalRecord['outcome']) => log.entries.filter((r) => r.outcome === o).length;
    expect(st.counters).toEqual({ signals: 4, orders: 1, rejected: 1, skipped: 2, vetoed: 0 });
    expect(log.entries).toHaveLength(st.counters.signals);
    expect(n('opened')).toBe(st.counters.orders);
    expect(n('rejected')).toBe(st.counters.rejected);
    expect(n('skipped')).toBe(st.counters.skipped + st.counters.vetoed);
    for (const r of log.entries.filter((x) => x.outcome === 'skipped')) expect(signalReasonGroup(r.reason)).not.toBe('other reason');

    // Restart from JSON.
    const saved = JSON.parse(JSON.stringify(st));
    const restored = parseAutopilotState(saved)!;
    expect(restored.version).toBe(1);
    expect(restored.signalLog).toEqual(log);
    const again = new Autopilot(restored, s.deps);
    s.engine.on((e) => {
      if (e.type === 'close') again.onClose(e.trade);
    });
    for (const d of restored.deployments) expect(again.lastDecisionFor(d.id)).toBeNull();
    s.bar(405, true, false);
    again.onTick();
    const next = again.lastDecisionFor(A)!;
    expect(next).toMatchObject({ at: inBarAfter(405), outcome: 'skipped', reason: 'already in a trade on this pair' });
    expect(again.state.signalLog).toEqual({ entries: [...expected, { ...next, dep: A, desc: dep.desc, strategy: 'donchian' }], dropped: 0 });
    const kept = again.state.signalLog!.entries;

    // Retired through sync after its positions are closed: the records stay.
    again.state.deployments[0].status = 'benched';
    for (const p of [...s.engine.state.positions]) expect(s.engine.close(p.id).ok).toBe(true);
    expect(again.state.owned).toEqual({});
    again.sync([]);
    expect(again.state.deployments).toEqual([]);
    expect(again.state.retired.map((d) => d.id)).toEqual([A]);
    expect(again.lastDecisionFor(A)).toBeNull();
    expect(again.state.signalLog!.entries).toEqual(kept);
    const row = { dep: A, desc: dep.desc, deployed: false, last: inBarAfter(405), signals: 5, opened: 1, skipped: 3, rejected: 1 };
    expect(summarizeSignalLog(again.state.signalLog, []).rows).toEqual([
      { ...row, reasons: [{ group: 'already in a trade on this pair', n: 2 }, { group: 'maximum of open positions', n: 1 }] },
    ]);
    // ... and also once it has left `retired`.
    const old = again.state.retired[0];
    for (let i = 0; i < 12; i++) again.state.deployments.push({ ...JSON.parse(JSON.stringify(old)), id: `x${i}`, status: 'benched' });
    again.sync([]);
    expect(again.state.retired).toHaveLength(12);
    expect(again.state.retired.some((d) => d.id === A)).toBe(false);
    expect(again.state.signalLog!.entries).toEqual(kept);
    const sum = summarizeSignalLog(again.state.signalLog, again.state.deployments.map((d) => ({ id: d.id, desc: d.desc })));
    expect(sum.rows).toEqual([{ ...row, reasons: [{ group: 'already in a trade on this pair', n: 2 }, { group: 'maximum of open positions', n: 1 }] }]);
    expect(formatSignalLog(JSON.parse(JSON.stringify(sum))).tableHtml).toContain('<span>replaced</span>');
  });

  it('trades exactly the same whatever damaged log the state holds before each judged bar', () => {
    const frozen = deepFreeze({ entries: [rec()], dropped: 0 });
    const frozenCopy = JSON.parse(JSON.stringify(frozen));
    const badEntries = {
      dropped: 0,
      get entries(): unknown {
        throw new Error('boom');
      },
    };
    const corruptions: unknown[] = ['a string', null, [rec()], { entries: { 0: rec() }, dropped: 0 }, frozen, badEntries];
    const bars: [number, boolean, boolean][] = [
      [401, true, false], // opens EURUSD
      [402, true, false], // same pair
      [403, false, true], // opens GBPUSD
      [404, true, true], // both same pair
      [405, false, true], // same pair
      [406, true, false], // same pair
    ];
    const run = (corrupt: boolean) => {
      const s = setup();
      bars.forEach(([n, eur, gbp], i) => {
        if (corrupt) s.ap.state.signalLog = corruptions[i] as never;
        const before = s.ap.state.counters.signals;
        s.bar(n, eur, gbp);
        s.ap.onTick();
        expect(s.ap.state.counters.signals).toBeGreaterThan(before); // a judged bar, completed
        expect(s.ap.state.lastBar['EURUSD:H1']).toBe(T0 + (n - 2) * H);
      });
      const st = s.ap.state;
      return {
        calls: s.submit.mock.calls,
        results: s.submit.mock.results,
        orders: s.engine.state.orders,
        positions: s.engine.state.positions,
        history: s.engine.state.history,
        counters: st.counters,
        journal: st.journal,
        owned: st.owned,
        notes: st.notes,
        last: st.deployments.map((d) => s.ap.lastDecisionFor(d.id)),
        log: st.signalLog,
      };
    };
    const control = run(false);
    const damaged = run(true);
    expect(control.calls).toHaveLength(2);
    const { log: controlLog, ...controlRest } = control;
    const { log: damagedLog, ...damagedRest } = damaged;
    expect(damagedRest).toEqual(controlRest);
    expect(controlLog!.entries).toHaveLength(control.counters.signals);
    // The last damage (a throwing `entries`) is replaced by an empty log that says records are missing.
    expect(damagedLog).toEqual({ entries: controlLog!.entries.slice(-1), dropped: 1 });
    expect(frozen).toEqual(frozenCopy);
  });
});

describe('readSignalLog', () => {
  const log = (entries: unknown[], dropped: unknown = 0) => ({ entries, dropped });

  it('reads nothing as nothing and what cannot be read as a loss', () => {
    expect(readSignalLog(undefined)).toBeUndefined();
    for (const v of [null, 0, 1, 'x', '', true, NaN, Symbol('s'), () => 1, [], [rec()], {}, { entries: undefined }, { entries: null }, { entries: 'x' }, { entries: {} }, { entries: { length: 1, 0: rec() } }])
      expect(readSignalLog(v)).toEqual(LOST);
    expect(readSignalLog(throwing())).toEqual(LOST);
    expect(readSignalLog(Object.defineProperty({}, 'entries', { get: () => { throw new Error('boom'); } }))).toEqual(LOST);
    expect(readSignalLog({ entries: new Proxy([rec()], { get: () => { throw new Error('boom'); } }) })).toEqual(LOST);
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(readSignalLog(proxy)).toEqual(LOST);
  });

  it('checks every field and its bounds', () => {
    const good: Record<string, unknown>[] = [
      {},
      { dep: 'x' },
      { dep: 'x'.repeat(64) },
      { desc: '' },
      { desc: 'x'.repeat(300) },
      { strategy: '' },
      { strategy: 'x'.repeat(40) },
      { symbol: 'X' },
      { symbol: 'X'.repeat(20) },
      { reason: '' },
      { reason: 'x'.repeat(300) },
      { side: 'sell' },
      { outcome: 'opened', positionId: 1 },
      { outcome: 'opened', positionId: Number.MAX_SAFE_INTEGER },
      { outcome: 'rejected' },
      { at: -1 },
      { at: 0 },
    ];
    for (const g of good) expect(readSignalLog(log([rec(g)]))).toEqual(log([rec(g)]));
    const bad: Record<string, unknown>[] = [
      { at: NaN },
      { at: Infinity },
      { at: -Infinity },
      { at: '1' },
      { at: undefined },
      { dep: '' },
      { dep: 'x'.repeat(65) },
      { dep: 5 },
      { desc: 'x'.repeat(301) },
      { desc: undefined },
      { strategy: 'x'.repeat(41) },
      { strategy: null },
      { symbol: '' },
      { symbol: 'X'.repeat(21) },
      { side: 'BUY' },
      { side: undefined },
      { outcome: 'closed' },
      { outcome: undefined },
      { reason: 'x'.repeat(301) },
      { reason: null },
      { positionId: 0 },
      { positionId: -1 },
      { positionId: 1.5 },
      { positionId: 2 ** 53 },
      { positionId: NaN },
      { positionId: '3' },
      { positionId: null },
    ];
    for (const b of bad) expect(readSignalLog(log([rec(b)]))).toEqual({ entries: [], dropped: 1 });
    for (const v of [null, 1, 'x', [rec()], throwing(), Object.defineProperty({ ...REC }, 'reason', { get: () => { throw new Error('boom'); }, enumerable: true })])
      expect(readSignalLog(log([v]))).toEqual({ entries: [], dropped: 1 });
  });

  it('keeps the valid records in order, strips extra fields, and leaves its input as it is', () => {
    const a = rec({ at: 3, extra: 'x', positionId: undefined });
    const b = rec({ at: 1, dep: 'd2', outcome: 'opened', positionId: 9 });
    const input = deepFreeze(log([a, null, b, rec({ side: 'x' }), rec({ at: 2 })], 4));
    const copy = JSON.parse(JSON.stringify(input));
    const out = readSignalLog(input)!;
    expect(out).toEqual({ entries: [rec({ at: 3 }), b, rec({ at: 2 })], dropped: 6 });
    expect(Object.keys(out.entries[0])).toEqual(['at', 'dep', 'desc', 'strategy', 'symbol', 'side', 'outcome', 'reason']);
    expect(out.entries[0]).not.toBe(a);
    expect(input).toEqual(copy);
    // A sound log round-trips with equal content.
    expect(readSignalLog(JSON.parse(JSON.stringify(out)))).toEqual(out);
  });

  it('keeps the newest records within the cap and counts what is left out', () => {
    const many = Array.from({ length: SIGNAL_LOG_CAP + 5 }, (_, i) => rec({ at: i }));
    const out = readSignalLog(log([...many.slice(0, 3), 'bad', ...many.slice(3)], 2))!;
    expect(out.entries).toEqual(many.slice(5));
    expect(out.dropped).toBe(2 + 5 + 1);
    const exact = readSignalLog(log(many.slice(0, SIGNAL_LOG_CAP)))!;
    expect(exact).toEqual(log(many.slice(0, SIGNAL_LOG_CAP)));
  });

  it('starts from 1 for a saved count that is not valid, and saturates', () => {
    for (const d of [-1, 1.5, NaN, Infinity, '3', null, undefined, 2 ** 53]) expect(readSignalLog({ entries: [rec()], dropped: d })).toEqual(log([rec()], 1));
    expect(readSignalLog({ entries: [rec()] })).toEqual(log([rec()], 1));
    expect(readSignalLog(log([rec()], Number.MAX_SAFE_INTEGER))).toEqual(log([rec()], Number.MAX_SAFE_INTEGER));
    expect(readSignalLog(log([rec(), 'bad'], Number.MAX_SAFE_INTEGER))).toEqual(log([rec()], Number.MAX_SAFE_INTEGER));
    expect(readSignalLog(log(['bad', 'bad'], Number.MAX_SAFE_INTEGER - 1))).toEqual(log([], Number.MAX_SAFE_INTEGER));
  });

  it('treats an array that reports an impossible length as a loss, and appends a valid log after it', () => {
    const lying = (length: unknown) => new Proxy([rec()], { get: (t, k) => (k === 'length' ? length : Reflect.get(t, k)) });
    for (const length of [-1, 1.5, NaN, Infinity, -Infinity, '1', 2 ** 32, Number.MAX_SAFE_INTEGER, undefined]) {
      expect(readSignalLog(log(lying(length), 0))).toEqual(LOST);
      const state = { signalLog: log(lying(length), 0) as never as SignalLog };
      recordSignal(state, rec({ at: 9 }));
      expect(state.signalLog).toEqual({ entries: [rec({ at: 9 })], dropped: 1 });
      expect(readSignalLog(JSON.parse(JSON.stringify(state.signalLog)))).toEqual(state.signalLog);
    }
  });

  it('reads back until the cap is full or the array is done, past any number of bad entries', () => {
    const nulls = Array.from({ length: 10_000 }, () => null);
    expect(readSignalLog(log([rec({ at: 1 }), ...nulls], 0))).toEqual(log([rec({ at: 1 })], 10_000));
    const state = { signalLog: log([rec({ at: 1 }), ...nulls], 0) as never as SignalLog };
    recordSignal(state, rec({ at: 2 }));
    expect(state.signalLog).toEqual(log([rec({ at: 1 }), rec({ at: 2 })], 10_000));
  });

  it('keeps readable records when the saved count cannot be read', () => {
    const withBadCount = () => Object.defineProperty({ entries: [rec({ at: 1 })] }, 'dropped', { get: () => { throw new Error('boom'); }, enumerable: true });
    expect(readSignalLog(withBadCount())).toEqual(log([rec({ at: 1 })], 1));
    const state = { signalLog: withBadCount() as never as SignalLog };
    recordSignal(state, rec({ at: 2 }));
    expect(state.signalLog).toEqual(log([rec({ at: 1 }), rec({ at: 2 })], 1));
  });
});

describe('recordSignal', () => {
  it('keeps the last SIGNAL_LOG_CAP records in order and counts the rest as dropped', () => {
    const k = 7;
    const state: { signalLog?: SignalLog } = {};
    const all = Array.from({ length: SIGNAL_LOG_CAP + k }, (_, i) => rec({ at: i, dep: `d${i % 5}` }));
    for (const r of all) recordSignal(state, r);
    expect(state.signalLog!.entries).toEqual(all.slice(k));
    expect(state.signalLog!.dropped).toBe(k);
    expect(summarizeSignalLog(state.signalLog, []).complete).toBe(false);
    expect(readSignalLog(JSON.parse(JSON.stringify(state.signalLog)))).toEqual(state.signalLog);
  });

  it('starts a log, cuts long texts, leaves out a bad position id and counts a bad record', () => {
    const state: { a: number; signalLog?: SignalLog } = { a: 1 };
    recordSignal(state, rec({ desc: 'd'.repeat(400), strategy: 's'.repeat(50), reason: 'r'.repeat(301), positionId: 0, extra: 1 }));
    expect(state).toEqual({ a: 1, signalLog: { entries: [rec({ desc: 'd'.repeat(300), strategy: 's'.repeat(40), reason: 'r'.repeat(300) })], dropped: 0 } });
    recordSignal(state, rec({ outcome: 'opened', positionId: 12 }));
    expect(state.signalLog!.entries[1]).toEqual(rec({ outcome: 'opened', positionId: 12 }));
    for (const bad of [rec({ dep: 'x'.repeat(65) }), rec({ symbol: '' }), rec({ at: NaN }), rec({ side: 'long' }), null, 'x', Object.defineProperty({ ...REC }, 'at', { get: () => { throw new Error('boom'); } })])
      recordSignal(state, bad as never);
    expect(state.signalLog!.entries).toHaveLength(2);
    expect(state.signalLog!.dropped).toBe(7);
    expect(state.a).toBe(1);
    expect(readSignalLog(JSON.parse(JSON.stringify(state.signalLog)))).toEqual(state.signalLog);
  });

  it('repairs a damaged log before it appends and saturates the count', () => {
    const state = { signalLog: { entries: [rec({ at: 1 }), rec({ side: 'x' })], dropped: 0 } as SignalLog };
    recordSignal(state, rec({ at: 2 }));
    expect(state.signalLog).toEqual({ entries: [rec({ at: 1 }), rec({ at: 2 })], dropped: 1 });
    for (const v of ['x', null, [rec()], { entries: 5 }]) {
      const s = { signalLog: v as never as SignalLog };
      recordSignal(s, rec());
      expect(s.signalLog).toEqual({ entries: [rec()], dropped: 1 });
    }
    const full = { signalLog: { entries: Array.from({ length: SIGNAL_LOG_CAP }, (_, i) => rec({ at: i })), dropped: Number.MAX_SAFE_INTEGER } };
    recordSignal(full, rec({ at: -5 }));
    expect(full.signalLog.dropped).toBe(Number.MAX_SAFE_INTEGER);
    expect(full.signalLog.entries.at(-1)).toEqual(rec({ at: -5 }));
    expect(full.signalLog.entries[0]).toEqual(rec({ at: 1 }));
    recordSignal(full, null as never);
    expect(full.signalLog.dropped).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('never throws, and leaves frozen states and logs as they are', () => {
    const frozenLog = deepFreeze({ entries: [rec()], dropped: 0 });
    const frozenState = Object.freeze({ other: 1, signalLog: frozenLog });
    expect(() => recordSignal(frozenState, rec({ at: 5 }))).not.toThrow();
    expect(frozenState.signalLog).toBe(frozenLog);
    expect(frozenLog).toEqual({ entries: [rec()], dropped: 0 });
    const emptyFrozen = Object.freeze({}) as { signalLog?: SignalLog };
    expect(() => recordSignal(emptyFrozen, rec())).not.toThrow();
    expect('signalLog' in emptyFrozen).toBe(false);
    // A frozen log in a state that can change: a new log takes its place, the old one stays.
    const s = { other: 'x', signalLog: frozenLog };
    recordSignal(s, rec({ at: 5 }));
    expect(s).toEqual({ other: 'x', signalLog: { entries: [rec(), rec({ at: 5 })], dropped: 0 } });
    expect(frozenLog.entries).toHaveLength(1);
    // A state whose log can't be read or written.
    const thrower = Object.defineProperty({}, 'signalLog', {
      get: () => {
        throw new Error('get');
      },
      set: () => {
        throw new Error('set');
      },
    });
    expect(() => recordSignal(thrower, rec())).not.toThrow();
    let written: unknown;
    const unreadable = Object.defineProperty({}, 'signalLog', {
      get: () => {
        throw new Error('get');
      },
      set: (v) => void (written = v),
    });
    recordSignal(unreadable, rec());
    expect(written).toEqual({ entries: [rec()], dropped: 1 });
    expect(() => recordSignal(throwing() as never, rec())).not.toThrow();
    expect(() => recordSignal(new Proxy({}, { set: () => { throw new Error('set'); } }), rec())).not.toThrow();
  });
});

describe('signalReasonGroup', () => {
  it('groups the reasons of the autopilot by their whole text', () => {
    const cases: [string, string][] = [
      ['already in a trade on this pair', 'already in a trade on this pair'],
      ['another strategy holds the opposite side', 'another strategy holds the opposite side'],
      ['GBP exposure would exceed 3 positions', 'currency exposure limit'],
      ['max 10 autopilot positions open', 'maximum of open positions'],
      ['max 0 autopilot positions open', 'maximum of open positions'],
      ['the moment to enter was 17 minutes ago', 'too late to enter'],
      ['lesson "Avoid entries in the Asia session"', 'lesson'],
      ['lesson "Avoid trades against the 200 EMA", as a precaution until it is checked on the prices and costs of now', 'lesson, as a precaution'],
      ['0.25% risk is below 0.01 lots with a 67.8-pip stop', 'position too small'],
    ];
    for (const [r, g] of cases) expect(signalReasonGroup(r)).toBe(g);
    expect(new Set(cases.map(([, g]) => g)).size).toBe(8);
    for (const [, g] of cases) expect(SIGNAL_REASON_GROUPS).toContain(g);
  });

  it('gives `other reason` for partial matches, other texts and non-strings', () => {
    const others: unknown[] = [
      '',
      ' ',
      'something else',
      MARKET_CLOSED,
      ' already in a trade on this pair',
      'already in a trade on this pair ',
      'Already in a trade on this pair',
      'another strategy holds the opposite side.',
      'GBP exposure would exceed 3 positions now',
      ' exposure would exceed 3 positions',
      'GBP exposure would exceed x positions',
      'max 10 autopilot positions',
      'max ten autopilot positions open',
      'the moment to enter was 17 minutes',
      'the moment to enter was 1.5 minutes ago',
      'lesson "',
      'lesson "x',
      'lesson x"',
      'Lesson "x"',
      'lesson "x", as a precaution',
      '0.25% risk is below 0.01 lots with a 67.8-pip stop!',
      '0.25 risk is below 0.01 lots with a 67.8-pip stop',
      'other reason',
      undefined,
      null,
      3,
      ['already in a trade on this pair'],
      { toString: () => 'already in a trade on this pair' },
    ];
    for (const r of others) expect(signalReasonGroup(r)).toBe('other reason');
    expect(SIGNAL_REASON_GROUPS).toEqual([
      'already in a trade on this pair',
      'another strategy holds the opposite side',
      'currency exposure limit',
      'maximum of open positions',
      'too late to enter',
      'lesson',
      'lesson, as a precaution',
      'position too small',
      'other reason',
    ]);
  });
});

// ---------------------------------------------------------------------------------------------

const REASONS = [
  'already in a trade on this pair',
  'another strategy holds the opposite side',
  'GBP exposure would exceed 3 positions',
  'max 10 autopilot positions open',
  'the moment to enter was 17 minutes ago',
  'lesson "Avoid entries in the Asia session"',
  'lesson "Avoid trades against the 200 EMA", as a precaution until it is checked on the prices and costs of now',
  '0.25% risk is below 0.01 lots with a 67.8-pip stop',
  'something else',
];
const BASE = Date.UTC(2026, 11, 1);

/** A deterministic log: 700 records of 45 strategies, many at the same time. */
function bigLog(): SignalLog {
  let x = 12345;
  const next = () => (x = (x * 1103515245 + 12345) % 2 ** 31);
  const entries: SignalRecord[] = [];
  for (let i = 0; i < 700; i++) {
    const dep = `d${next() % 45}`;
    const o = next() % 3;
    const outcome = (['opened', 'skipped', 'rejected'] as const)[o];
    entries.push({
      at: BASE + (next() % 200) * 60_000,
      dep,
      desc: `${dep} v${i}`,
      strategy: 'donchian',
      symbol: 'EURUSD',
      side: i % 2 ? 'buy' : 'sell',
      outcome,
      reason: outcome === 'opened' ? 'BUY signal; no check stopped it' : outcome === 'rejected' ? MARKET_CLOSED : REASONS[i % REASONS.length],
      ...(outcome === 'opened' ? { positionId: i + 1 } : {}),
    });
  }
  return { entries, dropped: 0 };
}

/** Counted another way: by filtering the whole list per question. */
function naive(recs: SignalRecord[]) {
  return {
    signals: recs.length,
    opened: recs.filter((r) => r.outcome === 'opened').length,
    skipped: recs.filter((r) => r.outcome === 'skipped').length,
    rejected: recs.filter((r) => r.outcome === 'rejected').length,
    reasons: SIGNAL_REASON_GROUPS.map((g) => ({ group: g, n: recs.filter((r) => r.outcome === 'skipped' && signalReasonGroup(r.reason) === g).length })).filter((x) => x.n > 0),
  };
}

const KEYS = ['signals', 'opened', 'skipped', 'rejected'] as const;
function reconciles(s: SignalLogSummary): void {
  for (const c of [s.total, s.rest, ...s.rows]) {
    expect(c.opened + c.skipped + c.rejected).toBe(c.signals);
    expect(c.reasons.reduce((a, r) => a + r.n, 0)).toBe(c.skipped);
    expect(c.reasons.map((r) => r.group)).toEqual(SIGNAL_REASON_GROUPS.filter((g) => c.reasons.some((r) => r.group === g)));
    for (const r of c.reasons) expect(r.n).toBeGreaterThan(0);
  }
  for (const k of KEYS) expect(s.rows.reduce((a, r) => a + r[k], s.rest[k])).toBe(s.total[k]);
  for (const g of SIGNAL_REASON_GROUPS) {
    const n = (c: { reasons: { group: string; n: number }[] }) => c.reasons.find((r) => r.group === g)?.n ?? 0;
    expect(s.rows.reduce((a, r) => a + n(r), n(s.rest))).toBe(n(s.total));
  }
}

describe('summarizeSignalLog', () => {
  it('counts per strategy, deployed first, then the newest replaced ones, and the rest together', () => {
    const log = bigLog();
    const deployed = [{ id: 'd3', desc: 'Three' }, { id: 'd3', desc: 'dup' }, { id: 5 }, null, 'd4', { desc: 'no id' }, { id: 'zero', desc: 7 }, { id: 'd10', desc: 'Ten' }];
    const logCopy = JSON.parse(JSON.stringify(log));
    const depCopy = JSON.parse(JSON.stringify(deployed));
    deepFreeze(log);
    deepFreeze(deployed);
    const s = summarizeSignalLog(log, deployed);
    expect(log).toEqual(logCopy);
    expect(deployed).toEqual(depCopy);
    const e = log.entries;
    expect(new Set(e.map((r) => r.dep)).size).toBe(45);
    expect(new Set(e.filter((r) => r.outcome === 'skipped').map((r) => signalReasonGroup(r.reason))).size).toBe(9);
    expect(s.since).toBe(Math.min(...e.map((r) => r.at)));
    expect(s.complete).toBe(true);
    expect(s.total).toEqual(naive(e));
    expect(s.total.signals).toBe(700);

    const newest = (id: string) => {
      const mine = e.map((r, i) => [r, i] as const).filter(([r]) => r.dep === id);
      const last = Math.max(...mine.map(([r]) => r.at));
      const idx = Math.max(...mine.filter(([r]) => r.at === last).map(([, i]) => i));
      return { last, idx, desc: e[idx].desc };
    };
    expect(s.rows.slice(0, 3)).toEqual([
      { dep: 'd3', desc: 'Three', deployed: true, last: newest('d3').last, ...naive(e.filter((r) => r.dep === 'd3')) },
      { dep: 'zero', desc: '', deployed: true, last: null, signals: 0, opened: 0, skipped: 0, rejected: 0, reasons: [] },
      { dep: 'd10', desc: 'Ten', deployed: true, last: newest('d10').last, ...naive(e.filter((r) => r.dep === 'd10')) },
    ]);
    const replaced = [...new Set(e.map((r) => r.dep))]
      .filter((id) => !['d3', 'd10'].includes(id))
      .map((id) => ({ id, ...newest(id) }))
      .sort((a, b) => (a.last !== b.last ? b.last - a.last : b.idx - a.idx));
    expect(replaced).toHaveLength(43);
    expect(s.rows.slice(3)).toEqual(
      replaced.slice(0, SIGNAL_ROWS_MAX).map((r) => ({ dep: r.id, desc: r.desc, deployed: false, last: r.last, ...naive(e.filter((x) => x.dep === r.id)) })),
    );
    const restIds = new Set(replaced.slice(SIGNAL_ROWS_MAX).map((r) => r.id));
    expect(s.rest).toEqual({ ...naive(e.filter((r) => restIds.has(r.dep))), strategies: 13 });
    reconciles(s);
    // It passes the terminal's checks as it is.
    expect(formatSignalLog(JSON.parse(JSON.stringify(s))).tableHtml).toContain('Other replaced strategies (13)');
  });

  it('takes the newest record of a strategy, the later one on equal times, and sorts ties by it', () => {
    const r = (dep: string, at: number, desc: string) => rec({ dep, at, desc });
    const log = { entries: [r('p', 5, 'p1'), r('q', 5, 'q1'), r('p', 5, 'p2'), r('q', 3, 'q2'), r('s', 9, 's1'), r('s', 1, 's2'), r('t', 2, 't1')], dropped: 0 };
    const s = summarizeSignalLog(log, []);
    expect(s.rows.map((x) => [x.dep, x.desc, x.last])).toEqual([
      ['s', 's1', 9],
      ['p', 'p2', 5],
      ['q', 'q1', 5],
      ['t', 't1', 2],
    ]);
    expect(s.since).toBe(1);
    expect(s.rest).toEqual({ signals: 0, opened: 0, skipped: 0, rejected: 0, reasons: [], strategies: 0 });
    reconciles(s);
  });

  it('keeps a deployed strategy whose description cannot be read, with an empty description', () => {
    const badDesc = (id: string) => Object.defineProperty({ id }, 'desc', { get: () => { throw new Error('boom'); }, enumerable: true });
    const log = { entries: [rec({ dep: 'a', desc: 'logged a' }), rec({ dep: 'b', desc: 'logged b' })], dropped: 0 };
    const s = summarizeSignalLog(log, [badDesc('a'), { id: 'a', desc: 'later duplicate' }, badDesc('c')]);
    expect(s.rows.map((r) => [r.dep, r.desc, r.deployed, r.signals])).toEqual([
      ['a', '', true, 1],
      ['c', '', true, 0],
      ['b', 'logged b', false, 1],
    ]);
    reconciles(s);
  });

  it('reads the whole deployed list, also after many duplicates', () => {
    const log = { entries: [rec({ dep: 'b', desc: 'logged b' })], dropped: 0 };
    const deployed = [...Array.from({ length: 1000 }, () => ({ id: 'a', desc: 'A' })), { id: 'b', desc: 'B' }, { id: 'c', desc: 'C' }];
    const s = summarizeSignalLog(log, deployed);
    expect(s.rows.map((r) => [r.dep, r.desc, r.deployed, r.signals, r.last])).toEqual([
      ['a', 'A', true, 0, null],
      ['b', 'B', true, 1, REC.at],
      ['c', 'C', true, 0, null],
    ]);
    expect(s.rest.strategies).toBe(0);
    reconciles(s);
  });

  it('never throws on malformed values and says when records are missing', () => {
    const empty = { since: null, total: { signals: 0, opened: 0, skipped: 0, rejected: 0, reasons: [] }, rows: [], rest: { signals: 0, opened: 0, skipped: 0, rejected: 0, reasons: [], strategies: 0 } };
    expect(summarizeSignalLog(undefined, undefined)).toEqual({ ...empty, complete: true });
    for (const v of ['x', null, 5, [], {}, { entries: 'x' }, throwing()]) expect(summarizeSignalLog(v, 'x')).toEqual({ ...empty, complete: false });
    for (const d of [undefined, null, 'x', {}, { length: 2 }, throwing(), new Proxy([{ id: 'a' }], { get: () => { throw new Error('boom'); } })])
      expect(summarizeSignalLog({ entries: [], dropped: 0 }, d)).toEqual({ ...empty, complete: true });
    const getter = Object.defineProperty({}, 'id', { get: () => { throw new Error('boom'); }, enumerable: true });
    expect(summarizeSignalLog({ entries: [], dropped: 0 }, [getter, { id: 'b' }]).rows.map((r) => r.dep)).toEqual(['b']);
    // A list that reports an impossible length counts as no deployments.
    for (const length of [-1, 1.5, NaN, Infinity, '1', 2 ** 32])
      expect(summarizeSignalLog({ entries: [], dropped: 0 }, new Proxy([{ id: 'a' }], { get: (t, k) => (k === 'length' ? length : Reflect.get(t, k)) }))).toEqual({ ...empty, complete: true });
    const s = summarizeSignalLog({ entries: [rec(), 'bad'], dropped: 0 }, []);
    expect(s.complete).toBe(false);
    expect(s.total.signals).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------

const SINCE = Date.UTC(2026, 11, 1, 9, 0);
const zeros = () => ({ signals: 0, opened: 0, skipped: 0, rejected: 0, reasons: [] as { group: string; n: number }[] });
/** A valid summary as /api/status sends it. */
const sample = () => ({
  since: SINCE,
  complete: true,
  total: { signals: 9, opened: 2, skipped: 6, rejected: 1, reasons: [{ group: 'already in a trade on this pair', n: 3 }, { group: 'lesson', n: 1 }, { group: 'other reason', n: 2 }] },
  rows: [
    { dep: 'a', desc: 'Alpha <b>x</b>', deployed: true, last: SINCE + 5, signals: 5, opened: 1, skipped: 3, rejected: 1, reasons: [{ group: 'already in a trade on this pair', n: 3 }] },
    { dep: 'z', desc: '', deployed: true, last: null, ...zeros() },
    { dep: 'old', desc: 'Old one', deployed: false, last: SINCE + 1, signals: 2, opened: 1, skipped: 1, rejected: 0, reasons: [{ group: 'lesson', n: 1 }] },
  ],
  rest: { signals: 2, opened: 0, skipped: 2, rejected: 0, reasons: [{ group: 'other reason', n: 2 }], strategies: 2 },
});
type Sample = ReturnType<typeof sample>;
const zeroSample = () => ({ since: null as number | null, complete: true, total: zeros(), rows: [{ dep: 'a', desc: 'A', deployed: true, last: null, ...zeros() }], rest: { ...zeros(), strategies: 0 } });
const UNKNOWN = { noteHtml: '<span>Signal log:</span> <span>unknown</span>', tableHtml: '' };
const INCOMPLETE = '<span style="display:block"><span>Signal log incomplete: earlier signals are missing</span></span>';
const HEAD =
  '<thead><tr><th><span>Strategy</span></th><th class="r"><span>Signals</span></th><th class="r"><span>Trade opened</span></th>' +
  '<th class="r"><span>No trade</span></th><th class="r"><span>Order rejected</span></th><th><span>Why no trade</span></th></tr></thead>';
const why = (n: number, g: string) => `<span style="display:block">${n} × <span>${g}</span></span>`;
const tr = (label: string, c: number[], reasons = '') => `<tr><td class="desc">${label}</td>${c.map((n) => `<td class="r">${n}</td>`).join('')}<td>${reasons}</td></tr>`;

describe('formatSignalLog (24/7 Bot tab)', () => {
  afterEach(() => setLang('en'));

  it('renders the note, the headers, the rows in order and the aggregate row', () => {
    const v = sample();
    const copy = JSON.parse(JSON.stringify(v));
    const out = formatSignalLog(v);
    expect(v).toEqual(copy);
    expect(out.noteHtml).toBe(`<span>Signals recorded since</span> <span>${dateTime(SINCE)}</span>`);
    expect(out.tableHtml).toBe(
      HEAD +
        '<tbody>' +
        tr('<b><span>All strategies</span></b>', [9, 2, 6, 1], why(3, 'already in a trade on this pair') + why(1, 'lesson') + why(2, 'other reason')) +
        tr('Alpha &lt;b&gt;x&lt;/b&gt;', [5, 1, 3, 1], why(3, 'already in a trade on this pair')) +
        tr('<span>unknown</span>', [0, 0, 0, 0]) +
        tr('Old one<span class="dim" style="display:block"><span>replaced</span></span>', [2, 1, 1, 0], why(1, 'lesson')) +
        tr('<span>Other replaced strategies (2)</span>', [2, 0, 2, 0], why(2, 'other reason')) +
        '</tbody>',
    );
    // Incomplete: the extra line; without replaced strategies beyond the rows: no aggregate row.
    const w: Sample = { ...sample(), complete: false, rest: { ...zeros(), strategies: 0 } };
    w.total = { signals: 7, opened: 2, skipped: 4, rejected: 1, reasons: [{ group: 'already in a trade on this pair', n: 3 }, { group: 'lesson', n: 1 }] };
    const o2 = formatSignalLog(w);
    expect(o2.noteHtml).toBe(`<span>Signals recorded since</span> <span>${dateTime(SINCE)}</span>${INCOMPLETE}`);
    expect(o2.tableHtml).not.toContain('Other replaced');
    expect(o2.tableHtml).toContain(tr('<b><span>All strategies</span></b>', [7, 2, 4, 1], why(3, 'already in a trade on this pair') + why(1, 'lesson')));
    // The date follows the language; the labels stay English for the DOM translation.
    setLang('nl');
    expect(formatSignalLog(sample()).noteHtml).toBe(`<span>Signals recorded since</span> <span>${dateTime(SINCE)}</span>`);
  });

  it('shows an empty log and unknown input', () => {
    expect(formatSignalLog(zeroSample())).toEqual({ noteHtml: '<span>Signal log:</span> <span>no signals recorded yet</span>', tableHtml: '' });
    expect(formatSignalLog({ ...zeroSample(), complete: false })).toEqual({ noteHtml: `<span>Signal log:</span> <span>no signals recorded yet</span>${INCOMPLETE}`, tableHtml: '' });
    expect(formatSignalLog({ ...zeroSample(), rows: [] }).noteHtml).toContain('no signals recorded yet');
    expect(formatSignalLog(summarizeSignalLog(undefined, []))).toEqual({ noteHtml: '<span>Signal log:</span> <span>no signals recorded yet</span>', tableHtml: '' });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    class Summary {
      since = null;
      complete = true;
    }
    for (const v of [undefined, null, 'x', 5, [], [sample()], new Summary(), Object.assign(Object.create({}), sample()), throwing(), proxy, () => sample()]) expect(formatSignalLog(v)).toEqual(UNKNOWN);
    expect(formatSignalLog(Object.defineProperty(sample(), 'rows', { get: () => { throw new Error('boom'); } }))).toEqual(UNKNOWN);
    expect(formatSignalLog(Object.assign(Object.create(null), sample())).tableHtml).not.toBe('');
  });

  it('checks each field and each invariant on its own', () => {
    const ok = (f: (s: Sample) => void) => {
      const v = sample();
      f(v);
      return formatSignalLog(v);
    };
    const bad = (f: (s: Sample) => void) => expect(ok(f)).toEqual(UNKNOWN);
    const good = (f: (s: Sample) => void) => expect(ok(f)).not.toEqual(UNKNOWN);
    const lo = Date.UTC(2000, 0, 1);
    const hi = Date.UTC(2100, 0, 1);
    good((s) => (s.since = lo));
    good((s) => (s.since = hi - 1));
    for (const since of [lo - 1, hi, NaN, Infinity, String(SINCE), undefined]) bad((s) => (s.since = since as never));
    bad((s) => (s.since = null as never)); // with signals
    expect(formatSignalLog({ ...zeroSample(), since: SINCE })).toEqual(UNKNOWN); // without signals
    for (const complete of ['true', 1, undefined, null]) bad((s) => (s.complete = complete as never));
    // rows
    for (const rows of [undefined, null, {}, 'x']) bad((s) => (s.rows = rows as never));
    const zeroRow = { dep: 'n', desc: 'N', deployed: true, last: null, ...zeros() };
    good((s) => s.rows.push(...Array.from({ length: 97 }, () => ({ ...zeroRow }))));
    bad((s) => s.rows.push(...Array.from({ length: 98 }, () => ({ ...zeroRow }))));
    bad((s) => (s.rows[1] = null as never));
    bad((s) => (s.rows[1] = [] as never));
    for (const dep of [undefined, 5, null]) bad((s) => (s.rows[0].dep = dep as never));
    good((s) => (s.rows[0].dep = ''));
    for (const desc of [undefined, 5, null, 'x'.repeat(301)]) bad((s) => (s.rows[0].desc = desc as never));
    good((s) => (s.rows[0].desc = 'x'.repeat(300)));
    for (const deployed of ['yes', 1, undefined, null]) bad((s) => (s.rows[0].deployed = deployed as never));
    // counts in each place: total, a row, rest
    const places: ((s: Sample) => { signals: number; opened: number; skipped: number; rejected: number; reasons: { group: string; n: number }[] })[] = [(s) => s.total, (s) => s.rows[0], (s) => s.rest];
    for (const at of places) {
      for (const k of KEYS) for (const v of [-1, 1.5, 100_001, NaN, '1', undefined, null]) bad((s) => (at(s)[k] = v as never));
      bad((s) => (at(s).signals += 1)); // outcomes no longer add up
      bad((s) => (at(s).opened += 1));
      bad((s) => (at(s).rejected += 1));
      for (const reasons of [undefined, null, {}, 'x']) bad((s) => (at(s).reasons = reasons as never));
      bad((s) => at(s).reasons.push({ group: 'lesson', n: 0 }));
      bad((s) => at(s).reasons.push(null as never));
      bad((s) => (at(s).reasons[0].n = 1.5));
      bad((s) => (at(s).reasons[0].n = 100_001));
      bad((s) => (at(s).reasons[0].n += 1)); // reasons no longer add up to skipped
      bad((s) => (at(s).reasons[0].group = '<b>x</b>'));
      bad((s) => (at(s).reasons[0].group = 'Lesson'));
      bad((s) => (at(s).reasons[0].group = undefined as never));
      bad((s) => {
        // a duplicate group, while the sum stays right
        const c = at(s);
        c.reasons = [{ group: c.reasons[0].group, n: c.skipped - 1 }, { group: c.reasons[0].group, n: 1 }];
      });
      bad((s) => {
        // moved to another place: the totals no longer reconcile
        const c = at(s);
        c.signals += 1;
        c.opened += 1;
      });
    }
    bad((s) => {
      // ten reasons
      s.rest.reasons = [...SIGNAL_REASON_GROUPS, 'lesson'].map((group) => ({ group, n: 1 }));
      s.rest.skipped = s.rest.signals = 10;
      s.total.skipped = 14;
      s.total.signals = 17;
    });
    good((s) => {
      // all nine
      s.rest.reasons = SIGNAL_REASON_GROUPS.map((group) => ({ group, n: 1 }));
      s.rest.skipped = s.rest.signals = 9;
      s.total.skipped = 13;
      s.total.signals = 16;
      s.total.reasons = [{ group: 'already in a trade on this pair', n: 4 }, ...SIGNAL_REASON_GROUPS.slice(1).map((group) => ({ group, n: group === 'lesson' ? 2 : 1 }))];
    });
    // each of the four totals against rows plus rest, with the total itself sound
    bad((s) => ((s.total.signals += 1), (s.total.opened += 1)));
    bad((s) => ((s.total.signals += 1), (s.total.rejected += 1)));
    bad((s) => ((s.total.signals += 1), (s.total.skipped += 1), (s.total.reasons[0].n += 1)));
    bad((s) => ((s.total.opened += 1), (s.total.rejected -= 1)));
    bad((s) => ((s.rows[2].skipped -= 1), (s.rows[2].signals -= 1), (s.rows[2].reasons = [])));
    // rest
    for (const strategies of [-1, 1.5, 100_001, '2', undefined, null]) bad((s) => (s.rest.strategies = strategies as never));
    bad((s) => (s.rest.strategies = 0)); // with signals
    bad((s) => (s.rest = null as never));
    expect(formatSignalLog({ ...zeroSample(), rest: { ...zeros(), strategies: 3 } }).noteHtml).toContain('no signals recorded yet');
    bad((s) => (s.total = undefined as never));
    // Arrays whose reported length is impossible, or disagrees with their iterator: read by index up to the checked length.
    const lying = <T extends object>(a: T[], length: unknown) => new Proxy(a, { get: (t, k) => (k === 'length' ? length : Reflect.get(t, k)) });
    for (const length of [-1, 1.5, NaN, Infinity, '3', 101]) bad((s) => (s.rows = lying(s.rows, length)));
    for (const length of [-1, 1.5, NaN, Infinity, '1', 10]) bad((s) => (s.rows[0].reasons = lying(s.rows[0].reasons, length)));
    bad((s) => (s.rows = lying([...s.rows, ...Array.from({ length: 98 }, () => ({ ...zeroRow }))], 0))); // only the first 0 are read: totals off
    bad((s) => (s.rows[0].reasons = lying(s.rows[0].reasons, 0)));
    const many = sample();
    many.rows = lying([...many.rows, ...Array.from({ length: 101 }, () => ({ ...zeroRow }))], 3);
    expect((formatSignalLog(many).tableHtml.match(/<tr>/g) ?? []).length).toBe(1 + 1 + 3 + 1); // head, total, 3 rows, rest
  });

  it('shows markup in a description as text and translates fixed labels on their own', () => {
    const v = sample();
    v.rows[0].desc = '<img src=x onerror=alert(1)>';
    const html = formatSignalLog(v).tableHtml;
    expect(html).toContain('<td class="desc">&lt;img src=x onerror=alert(1)&gt;</td>');
    expect(html).not.toContain('<img');
    for (const label of ['All strategies', 'replaced', 'unknown', 'Other replaced strategies (2)', 'lesson', 'other reason', 'already in a trade on this pair'])
      expect(html).toContain(`<span>${label}</span>`);
  });
});

// ---------------------------------------------------------------------------------------------

describe('saved state with a signal log', () => {
  /** An autopilot state with a deployment and a judged signal, as saved. */
  function savedAutopilot(): Record<string, unknown> {
    const s = setup();
    s.bar(401, true, false);
    s.ap.onTick();
    return JSON.parse(JSON.stringify(s.ap.state));
  }
  const base = savedAutopilot();
  const sound = base.signalLog as SignalLog;
  const withoutLog = () => {
    const c = JSON.parse(JSON.stringify(base));
    delete c.signalLog;
    return c as Record<string, unknown>;
  };
  const saved = (autopilot: unknown): Saved => ({ version: 1, account: freshState(), autopilot, market: { t: BASE, rates: null }, lab: { hof: [], stats: { tested: 0 } } });
  const many = Array.from({ length: SIGNAL_LOG_CAP + 3 }, (_, i) => rec({ at: i }));

  it('keeps the base state and repairs the log, and the saved state stays usable', () => {
    expect(sound.entries).toHaveLength(1);
    expect(stateProblem(saved(withoutLog()))).toBe('');
    const noLog = parseAutopilotState(withoutLog())!;
    expect(Object.hasOwn(noLog, 'signalLog')).toBe(false);
    const cases: [unknown, SignalLog | undefined][] = [
      [sound, sound],
      ['x', LOST],
      [null, LOST],
      [5, LOST],
      [[sound.entries[0]], LOST],
      [{}, LOST],
      [{ entries: 'x', dropped: 0 }, LOST],
      [{ entries: [sound.entries[0], { at: 'x' }], dropped: 2 }, { entries: [sound.entries[0]], dropped: 3 }],
      [{ entries: many, dropped: 0 }, { entries: many.slice(3), dropped: 3 }],
      [{ entries: [sound.entries[0]], dropped: -4 }, { entries: [sound.entries[0]], dropped: 1 }],
      [{ entries: ['bad'], dropped: Number.MAX_SAFE_INTEGER }, { entries: [], dropped: Number.MAX_SAFE_INTEGER }],
    ];
    const expectedBase = parseAutopilotState(withoutLog())!;
    for (const [log, repaired] of cases) {
      const raw = { ...withoutLog(), signalLog: log };
      const copy = JSON.parse(JSON.stringify(raw));
      const p = parseAutopilotState(raw)!;
      expect(p).not.toBeNull();
      const { signalLog, ...rest } = p;
      expect(rest).toEqual(expectedBase);
      expect(signalLog).toEqual(repaired);
      expect(raw).toEqual(copy);
      expect(stateProblem(saved(raw))).toBe(stateProblem(saved(withoutLog())));
    }
    // An own key that is undefined: what the reader says about undefined.
    const undef = parseAutopilotState({ ...withoutLog(), signalLog: undefined })!;
    expect(undef.signalLog).toBeUndefined();
    expect({ ...undef, signalLog: undefined }).toEqual({ ...expectedBase, signalLog: undefined });
    // A getter that throws is never called by the spread of the rest, and counts as a loss.
    let calls = 0;
    const getter = Object.defineProperty(withoutLog(), 'signalLog', {
      enumerable: true,
      get: () => {
        calls++;
        throw new Error('boom');
      },
    });
    const g = parseAutopilotState(getter)!;
    expect(calls).toBe(1);
    expect(g.signalLog).toEqual(LOST);
    const { signalLog: _g, ...gRest } = g;
    expect(gRest).toEqual(expectedBase);
    expect(stateProblem(saved(getter))).toBe('');
    // A valid record behind many bad entries, and a saved count that can't be read, keep their records.
    const behindNulls = parseAutopilotState({ ...withoutLog(), signalLog: { entries: [sound.entries[0], ...Array.from({ length: 10_000 }, () => null)], dropped: 0 } })!;
    expect(behindNulls.signalLog).toEqual({ entries: [sound.entries[0]], dropped: 10_000 });
    const badCount = { ...withoutLog(), signalLog: Object.defineProperty({ entries: [sound.entries[0]] }, 'dropped', { get: () => { throw new Error('boom'); }, enumerable: true }) };
    const bc = parseAutopilotState(badCount)!;
    expect(bc.signalLog).toEqual({ entries: [sound.entries[0]], dropped: 1 });
    const { signalLog: _bc, ...bcRest } = bc;
    expect(bcRest).toEqual(expectedBase);
    expect(stateProblem(saved(badCount))).toBe('');
    // A state that is not valid for another reason stays not valid.
    const broken = { ...withoutLog(), journal: {}, signalLog: sound };
    expect(parseAutopilotState(broken)).toBeNull();
    expect(stateProblem(saved(broken))).toBe(stateProblem(saved({ ...withoutLog(), journal: {} })));
    // The restored log goes on with the next decision as a sound one.
    const restored = parseAutopilotState({ ...withoutLog(), signalLog: { entries: many, dropped: 0 } }) as AutopilotState;
    recordSignal(restored, rec({ at: 5000 }));
    expect(restored.signalLog!.entries.at(-1)).toEqual(rec({ at: 5000 }));
    expect(restored.signalLog!.dropped).toBe(4);
  });
});

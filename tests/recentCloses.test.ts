import { describe, expect, it } from 'vitest';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, HISTORY_CAP, TradingEngine, type CloseReason } from '../src/core/account';
import { Autopilot, freshAutopilotState } from '../src/core/autopilot';
import { ALL_SESSIONS, genomeId, normalize, type Genome } from '../src/core/genome';
import { segmentStats, type Evaluation } from '../src/core/lab';
import { summarizeRecentCloses } from '../src/core/recentCloses';
import { summarizeRecentResults } from '../src/core/recentResults';
import { DAY } from '../src/core/time';
import { closes7dHtml } from '../src/ui/botPanel';
import { closes7dLineText, formatCloses7d } from '../src/ui/closes7d';
import { FakeMarket } from './helpers';

/** The paper account's closed trades of the last seven days (24/7 Bot tab), all on fixed clocks. */

const WEEK = 7 * DAY;
const NOW = Date.UTC(2026, 11, 1, 12);
const CUTOFF = NOW - WEEK;
const AUTO: CloseReason[] = ['sl', 'tp', 'trail', 'signal', 'stopout', 'guard'];
const MANUAL: CloseReason[] = ['manual', 'reverse'];
const ALL: CloseReason[] = [...AUTO, ...MANUAL];

const close = (closeTime: unknown, net: unknown, reason: unknown = 'sl') => ({ closeTime, net, reason });
const cents = (v: number) => Math.round(v * 100);
const ZERO = { auto: { trades: 0, net: 0 }, manual: { trades: 0, net: 0 }, total: { trades: 0, net: 0 } };

/** Counts and whole cents of the entries in the window, summed apart from the code under test. */
function expected(list: { closeTime: number; net: number; reason: string }[], cutoff = CUTOFF) {
  const inWindow = list.filter((e) => e.closeTime > cutoff);
  const autos = inWindow.filter((e) => (AUTO as string[]).includes(e.reason));
  const hands = inWindow.filter((e) => (MANUAL as string[]).includes(e.reason));
  const sum = (xs: typeof list) => xs.reduce((s, e) => s + cents(e.net), 0);
  return { autoN: autos.length, autoC: sum(autos), manualN: hands.length, manualC: sum(hands) };
}

describe('summarizeRecentCloses', () => {
  it('gives zeros and incomplete for a value that is not a list', () => {
    for (const v of [undefined, null, 0, 1, 'x', true, {}, { length: 3, 0: close(NOW, 1) }, { closeTime: NOW, net: 1, reason: 'sl' }]) {
      expect(summarizeRecentCloses(v, NOW, WEEK)).toEqual({ ...ZERO, complete: false });
    }
  });

  it('gives zeros and complete for an empty list', () => {
    expect(summarizeRecentCloses([], NOW, WEEK)).toEqual({ ...ZERO, complete: true });
  });

  it('leaves out entries that are not objects or have no usable time, and says it is incomplete', () => {
    const good = close(NOW - DAY, 12.5, 'tp');
    for (const bad of [null, 0, 'x', true, [], [NOW, 1, 'sl'], {}, close(undefined, 1), close(null, 1), close('2026-12-01', 1), close(NaN, 1), close(Infinity, 1), close(-Infinity, 1), close(String(NOW), 1)]) {
      const r = summarizeRecentCloses([good, bad], NOW, WEEK);
      expect(r).toEqual({ auto: { trades: 1, net: 12.5 }, manual: { trades: 0, net: 0 }, total: { trades: 1, net: 12.5 }, complete: false });
    }
    expect(summarizeRecentCloses([good], NOW, WEEK).complete).toBe(true);
  });

  it('leaves out entries in the window with an unusable net or reason, and says it is incomplete', () => {
    const good = close(NOW - DAY, -3.25, 'manual');
    const bads = [
      close(NOW - DAY, NaN),
      close(NOW - DAY, Infinity),
      close(NOW - DAY, -Infinity),
      close(NOW - DAY, '5'),
      close(NOW - DAY, null),
      close(NOW - DAY, undefined),
      close(NOW - DAY, 1e9 + 1),
      close(NOW - DAY, -1e9 - 1),
      { closeTime: NOW - DAY, net: 5 },
      close(NOW - DAY, 5, 'MANUAL'),
      close(NOW - DAY, 5, 'close'),
      close(NOW - DAY, 5, ''),
      close(NOW - DAY, 5, null),
      close(NOW - DAY, 5, 7),
    ];
    for (const bad of bads) {
      expect(summarizeRecentCloses([bad, good], NOW, WEEK)).toEqual({ auto: { trades: 0, net: 0 }, manual: { trades: 1, net: -3.25 }, total: { trades: 1, net: -3.25 }, complete: false });
      // The same defects outside the window are not looked at.
      const old = { ...bad, closeTime: CUTOFF - 1 };
      expect(summarizeRecentCloses([old, good], NOW, WEEK)).toEqual({ auto: { trades: 0, net: 0 }, manual: { trades: 1, net: -3.25 }, total: { trades: 1, net: -3.25 }, complete: true });
      const atCutoff = { ...bad, closeTime: CUTOFF };
      expect(summarizeRecentCloses([atCutoff, good], NOW, WEEK).complete).toBe(true);
    }
  });

  it('counts a net of exactly 1e9 of either sign', () => {
    const r = summarizeRecentCloses([close(NOW - 1, 1e9, 'tp'), close(NOW - 1, -1e9, 'reverse')], NOW, WEEK);
    expect(r).toEqual({ auto: { trades: 1, net: 1e9 }, manual: { trades: 1, net: -1e9 }, total: { trades: 2, net: 0 }, complete: true });
  });

  it('puts each of the eight reasons in its group', () => {
    for (const reason of ALL) {
      const r = summarizeRecentCloses([close(NOW - DAY, 2, reason)], NOW, WEEK);
      const one = { trades: 1, net: 2 };
      const none = { trades: 0, net: 0 };
      expect(r).toEqual({ auto: AUTO.includes(reason) ? one : none, manual: MANUAL.includes(reason) ? one : none, total: one, complete: true });
    }
  });

  it('leaves out a close at the cutoff exactly and counts one 1 ms later and one after now, like the strategy rows', () => {
    const list = [
      { dep: 'A', closeTime: CUTOFF, net: 100, reason: 'sl' as const },
      { dep: 'A', closeTime: CUTOFF + 1, net: 2, reason: 'tp' as const },
      { dep: 'A', closeTime: NOW + 60_000, net: -0.5, reason: 'sl' as const },
    ];
    const r = summarizeRecentCloses(list, NOW, WEEK);
    expect(r).toEqual({ auto: { trades: 2, net: 1.5 }, manual: { trades: 0, net: 0 }, total: { trades: 2, net: 1.5 }, complete: true });
    const row = summarizeRecentResults(list, 'A', NOW, WEEK);
    expect(row).toEqual({ trades: 2, wins: 1, net: 1.5, complete: true });
    // Entry by entry, both helpers agree on what is in the window.
    for (const e of list) {
      expect(summarizeRecentCloses([e], NOW, WEEK).total.trades).toBe(summarizeRecentResults([e], 'A', NOW, WEEK).trades);
    }
    expect(list.map((e) => summarizeRecentCloses([e], NOW, WEEK).total.trades)).toEqual([0, 1, 1]);
  });

  it('sums a generated list of a few hundred closes by group in whole cents', () => {
    const list: { closeTime: number; net: number; reason: CloseReason }[] = [];
    for (let i = 0; i < 360; i++) {
      // Times from 9 days ago to 1 day ahead, nets with fractions of a cent and both signs.
      const closeTime = NOW - 9 * DAY + i * 40 * 60_000 + (i % 7) * 1000;
      const net = (((i * 7919) % 200_001) - 100_000) / 1000;
      list.push({ closeTime, net, reason: ALL[i % ALL.length] });
    }
    // Both sides of the cutoff, all eight reasons in the window.
    expect(list.some((e) => e.closeTime <= CUTOFF)).toBe(true);
    expect(list.some((e) => e.closeTime > NOW)).toBe(true);
    expect(new Set(list.filter((e) => e.closeTime > CUTOFF).map((e) => e.reason)).size).toBe(8);
    const x = expected(list);
    const r = summarizeRecentCloses(list, NOW, WEEK);
    expect(r).toEqual({
      auto: { trades: x.autoN, net: x.autoC / 100 },
      manual: { trades: x.manualN, net: x.manualC / 100 },
      total: { trades: x.autoN + x.manualN, net: (x.autoC + x.manualC) / 100 },
      complete: true,
    });
    expect(x.autoN).toBeGreaterThan(100);
    expect(x.manualN).toBeGreaterThan(30);
    expect(r.auto.trades + r.manual.trades).toBe(r.total.trades);
    expect(cents(r.auto.net) + cents(r.manual.net)).toBe(cents(r.total.net));
  });

  it('rounds each close to cents before adding', () => {
    // Per close: 0 cents each by hand and 1 cent each automatic. Rounding the sums would give 1 and 2 cents.
    const list = [0.004, 0.004, 0.004].map((n) => close(NOW - 1, n, 'manual')).concat([0.006, 0.006, 0.006].map((n) => close(NOW - 1, n, 'tp')));
    const r = summarizeRecentCloses(list, NOW, WEEK);
    expect(r).toEqual({ auto: { trades: 3, net: 0.03 }, manual: { trades: 3, net: 0 }, total: { trades: 6, net: 0.03 }, complete: true });
  });

  it('gives a positive zero when closes cancel out', () => {
    const r = summarizeRecentCloses([close(NOW - 1, 5.25, 'sl'), close(NOW - 2, -5.25, 'tp'), close(NOW - 3, -0.004, 'manual')], NOW, WEEK);
    expect(r.auto.trades).toBe(2);
    expect(r.manual.trades).toBe(1);
    for (const v of [r.auto.net, r.manual.net, r.total.net]) expect(Object.is(v, 0)).toBe(true);
  });

  it('does not change the list or its entries', () => {
    const list = [close(NOW - 1, 1.5, 'sl'), close(CUTOFF, 2, 'manual'), close(NOW - 1, NaN, 'tp'), null, 'x'].map((e) => (e && typeof e === 'object' ? Object.freeze(e) : e));
    Object.freeze(list);
    const before = JSON.stringify(list);
    expect(() => summarizeRecentCloses(list, NOW, WEEK)).not.toThrow();
    expect(JSON.stringify(list)).toBe(before);
    const loose = [close(NOW - 1, 1.5, 'sl'), close(NOW - 2, 2, 'manual')];
    const snap = structuredClone(loose);
    summarizeRecentCloses(loose, NOW, WEEK);
    expect(loose).toEqual(snap);
  });

  it('does not throw on JSON-shaped values of any kind', () => {
    const values: unknown[] = [
      [[]],
      [[1, 2]],
      [{ closeTime: { a: 1 } }],
      [{ closeTime: [NOW] }],
      [{ closeTime: NOW - 1, net: { n: 1 }, reason: 'sl' }],
      [{ closeTime: NOW - 1, net: 1, reason: ['sl'] }],
      [{ closeTime: NOW - 1, net: 1, reason: { toString: null } }],
      JSON.parse('[{"closeTime":1e400,"net":1,"reason":"sl"},{"__proto__":{"closeTime":5}}]'),
      new Array(5),
    ];
    for (const v of values) {
      expect(() => summarizeRecentCloses(v, NOW, WEEK)).not.toThrow();
      expect(summarizeRecentCloses(v, NOW, WEEK)).toMatchObject({ ...ZERO, complete: false });
    }
  });

  it('handles lists longer than 90,000 closes exactly and without throwing', () => {
    const n = 90_001;
    const list = Array.from({ length: n }, (_, i) => close(NOW - 1 - i, i % 2 ? -1e9 : 1e9, i % 2 ? 'manual' : 'tp'));
    const r = summarizeRecentCloses(list, NOW, WEEK);
    expect(r.auto).toEqual({ trades: 45_001, net: 45_001e9 });
    expect(r.manual).toEqual({ trades: 45_000, net: -45_000e9 });
    expect(r.total).toEqual({ trades: n, net: 1e9 });
    // At the cap with its oldest close inside the window: incomplete.
    expect(r.complete).toBe(false);
    const same = Array.from({ length: n }, (_, i) => close(NOW - 1 - (i % 1000), 1e9, AUTO[i % AUTO.length]));
    const s = summarizeRecentCloses(same, NOW, WEEK);
    expect(s.auto).toEqual({ trades: n, net: n * 1e9 });
    expect(s.total).toEqual({ trades: n, net: n * 1e9 });
    expect(() => summarizeRecentCloses(Array.from({ length: 200_000 }, () => 'x'), NOW, WEEK)).not.toThrow();
  });

  describe('at the history cap', () => {
    /** `length` valid closes inside the window, with the oldest close of the list at `oldest`, placed in the middle. */
    function full(length: number, oldest: number) {
      const list = Array.from({ length }, (_, i) => close(NOW - 1000 - i, 1, 'sl'));
      list[Math.floor(length / 2)] = close(oldest, 1, 'sl');
      return list;
    }

    it('is complete below the cap, also with the oldest close inside the window', () => {
      expect(summarizeRecentCloses(full(HISTORY_CAP - 1, CUTOFF + 1), NOW, WEEK).complete).toBe(true);
    });

    it('is incomplete at or above the cap when the oldest close is inside the window', () => {
      expect(summarizeRecentCloses(full(HISTORY_CAP, CUTOFF + 1), NOW, WEEK).complete).toBe(false);
      expect(summarizeRecentCloses(full(HISTORY_CAP + 1, CUTOFF + 1), NOW, WEEK).complete).toBe(false);
    });

    it('is complete at or above the cap when the oldest close is at the cutoff or earlier', () => {
      for (const length of [HISTORY_CAP, HISTORY_CAP + 1]) {
        expect(summarizeRecentCloses(full(length, CUTOFF), NOW, WEEK).complete).toBe(true);
        expect(summarizeRecentCloses(full(length, CUTOFF - DAY), NOW, WEEK).complete).toBe(true);
      }
      // The minimum over the whole list counts, not the first entry.
      const list = full(HISTORY_CAP, CUTOFF - 5);
      expect(list[0].closeTime).toBeGreaterThan(CUTOFF);
      expect(summarizeRecentCloses(list, NOW, WEEK).complete).toBe(true);
    });

    it('takes the oldest time also from an entry whose net or reason is not usable', () => {
      const list = full(HISTORY_CAP, CUTOFF + 1);
      list[10] = close(CUTOFF - 1, 'not a number', 'nonsense');
      expect(summarizeRecentCloses(list, NOW, WEEK).complete).toBe(true);
    });
  });
});

// ------------------------------------------------------------------ the real engine and autopilot

const rule = (strategy: string, params: Record<string, number>): Genome =>
  normalize({ strategy, params, slAtr: 1.5, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });
const donchian = rule('donchian', { period: 20 });
const ema = rule('ema-cross', { fast: 10, slow: 50 });
const A = genomeId(donchian);
const B = genomeId(ema);

function scoreOf(g: Genome, score: number): Evaluation {
  const s = segmentStats(Array.from({ length: 40 }, (_, i) => (i % 3 ? 1 : -1)));
  return { id: genomeId(g), genome: g, desc: 'x', train: s, val: s, hold: s, fitness: 2, score, breadth: 1, breadthN: 4, validated: true, robust: true, at: 0, dataVersion: 1, dataId: 'A | 4 | 100 | now | aaaa' };
}

/** A real engine and autopilot (one place), with the engine's closes going to Autopilot.onClose. */
function setup() {
  const m = new FakeMarket();
  const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD), m);
  engine.onTick();
  const ap = new Autopilot(freshAutopilotState({ enabled: true, universe: ['EURUSD'], tf: 'H1', maxDeployments: 1 }), {
    engine,
    series: () => [],
    quote: m.quote,
    mid: m.mid,
    now: m.now,
    validate: async () => ({ ok: true, detail: 'ok' }),
    log: () => {},
  });
  engine.on((e) => {
    if (e.type === 'close') ap.onClose(e.trade);
  });
  /** Moves the clock and refreshes the quotes, so their time is that of now. */
  const at = (t: number, eurusd = 1.1) => {
    m.t = t;
    m.set('EURUSD', eurusd, 1);
    m.set('GBPUSD', 1.3, 1);
    engine.onTick();
  };
  /** A real paper position with a stop at entry, owned by deployment `dep`. */
  const open = (dep: string, units = 1000, side: 'buy' | 'sell' = 'buy') => {
    const r = engine.submit({ symbol: 'EURUSD', side, units, type: 'market', slPips: 30, tpPips: 60 });
    expect(r.ok).toBe(true);
    const id = engine.state.positions[engine.state.positions.length - 1].id;
    ap.state.owned[String(id)] = { dep, ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
    return id;
  };
  return { m, engine, ap, at, open };
}

describe('the paper overview with a real engine and autopilot', () => {
  it('keeps the closes of a replaced strategy that its row no longer shows', () => {
    const { m, engine, ap, at, open } = setup();
    const t0 = m.t;
    ap.sync([scoreOf(donchian, 1)]);
    expect(ap.state.deployments.map((d) => d.id)).toEqual([A]);

    // A: a buy hits its stop.
    const a = open(A);
    at(t0 + 60 * 60_000, 1.095);
    expect(engine.state.positions.some((p) => p.id === a)).toBe(false);
    const closeA = engine.state.history[engine.state.history.length - 1];
    expect(closeA).toMatchObject({ positionId: a, reason: 'sl' });
    expect(closeA.net).toBeLessThan(0);

    // A stronger candidate replaces A.
    at(t0 + 2 * 60 * 60_000);
    ap.sync([scoreOf(ema, 5)], Infinity, [scoreOf(donchian, 1)]);
    expect(ap.state.deployments.map((d) => d.id)).toEqual([B]);
    expect(ap.state.deployments.some((d) => d.id === A)).toBe(false);

    // B: a buy reaches its target.
    const b = open(B);
    at(t0 + 3 * 60 * 60_000, 1.11);
    expect(engine.state.positions.some((p) => p.id === b)).toBe(false);
    const closeB = engine.state.history[engine.state.history.length - 1];
    expect(closeB).toMatchObject({ positionId: b, reason: 'tp' });
    expect(closeB.net).toBeGreaterThan(0);

    const nowMs = m.t + DAY;
    // The current strategy rows (#42): only B is there, with its own close.
    const rows = ap.state.deployments.map((d) => ({ id: d.id, last7d: summarizeRecentResults(ap.state.journal, d.id, nowMs, WEEK) }));
    expect(rows).toEqual([{ id: B, last7d: { trades: 1, wins: 1, net: closeB.net, complete: true } }]);

    // The account overview keeps A's close as well.
    const overview = summarizeRecentCloses(engine.state.history, nowMs, WEEK);
    const journal = ap.state.journal.filter((j) => (j.dep === A || j.dep === B) && j.closeTime > nowMs - WEEK);
    expect(journal.map((j) => j.dep)).toEqual([A, B]);
    const journalCents = journal.reduce((s, j) => s + cents(j.net), 0);
    expect(overview.auto).toEqual({ trades: journal.length, net: journalCents / 100 });
    expect(cents(overview.auto.net)).toBe(cents(closeA.net) + cents(closeB.net));
    expect(overview.manual).toEqual({ trades: 0, net: 0 });
    expect(overview.total).toEqual(overview.auto);
    expect(overview.complete).toBe(true);
  });

  it('counts closes by hand, a partial close and a reversal as manual and keeps them out of the journal', () => {
    const { m, engine, ap, at, open } = setup();
    const t0 = m.t;
    ap.sync([scoreOf(donchian, 1)]);
    expect(ap.state.deployments.map((d) => d.id)).toEqual([A]);

    // An automatic close first: a buy hits its stop.
    const s = open(A);
    at(t0 + 10 * 60_000, 1.095);
    expect(engine.state.positions.map((p) => p.id)).not.toContain(s);

    // Three owned positions, closed by hand at a higher price.
    at(t0 + 20 * 60_000, 1.1);
    const full = open(A);
    const part = open(A, 3000);
    const rev = open(A);
    at(t0 + 30 * 60_000, 1.1012);
    const c1 = engine.close(full);
    expect(c1.ok).toBe(true);
    const c2 = engine.close(part, 1000);
    expect(c2.ok).toBe(true);
    // The rest of the partly closed position is still open.
    expect(engine.state.positions.find((p) => p.id === part)?.units).toBe(2000);
    const c3 = engine.reverse(rev);
    expect(c3.ok).toBe(true);

    const h = engine.state.history;
    expect(h.map((t) => [t.positionId, t.reason, t.units])).toEqual([
      [s, 'sl', 1000],
      [full, 'manual', 1000],
      [part, 'manual', 1000],
      [rev, 'reverse', 1000],
    ]);
    if (!c1.ok || !c2.ok) throw new Error('unreachable');
    expect(h[1].net).toBe(c1.value.net);
    expect(h[2].net).toBe(c2.value.net);
    for (const t of h.slice(1)) expect(t.net).toBeGreaterThan(0);
    expect(h[0].net).toBeLessThan(0);

    // Only the automatic close reached the journal.
    expect(ap.state.journal).toEqual([
      expect.objectContaining({ positionId: s, dep: A, reason: 'sl', net: h[0].net, closeTime: h[0].closeTime, r: h[0].r }),
    ]);
    expect(ap.state.journal).toHaveLength(1);

    const nowMs = m.t;
    const r = summarizeRecentCloses(h, nowMs, WEEK);
    expect(r.auto).toEqual({ trades: 1, net: h[0].net });
    const handCents = cents(h[1].net) + cents(h[2].net) + cents(h[3].net);
    expect(r.manual).toEqual({ trades: 3, net: handCents / 100 });
    expect(r.total).toEqual({ trades: 4, net: (cents(h[0].net) + handCents) / 100 });
    expect(r.complete).toBe(true);
    // The automatic group matches the journal.
    expect(r.auto.net).toBe(ap.state.journal.reduce((x, j) => x + cents(j.net), 0) / 100);
  });
});

// ------------------------------------------------------------------ terminal text

const valid = (over: Record<string, unknown> = {}) => ({
  auto: { trades: 10, net: 37.17 },
  manual: { trades: 4, net: 6.46 },
  total: { trades: 14, net: 43.63 },
  complete: true,
  ...over,
});
const text = (v: unknown) => formatCloses7d(v).map(closes7dLineText);
const UNKNOWN = ['Last 7 days, paper account: unknown'];
const WARNING = 'History incomplete: trades of these seven days may be missing';

describe('formatCloses7d', () => {
  it('shows the heading and the three lines in order', () => {
    expect(text(valid())).toEqual([
      'Last 7 days, paper account:',
      'Closed automatically: 10 trades · +$37.17',
      'Closed by hand: 4 trades · +$6.46',
      'Total: 14 trades · +$43.63',
    ]);
  });

  it('says 1 trade, signs losses and shows an empty group as $0.00', () => {
    expect(text(valid({ auto: { trades: 1, net: -12.4 }, manual: { trades: 0, net: 0 }, total: { trades: 1, net: -12.4 } }))).toEqual([
      'Last 7 days, paper account:',
      'Closed automatically: 1 trade · -$12.40',
      'Closed by hand: 0 trades · $0.00',
      'Total: 1 trade · -$12.40',
    ]);
  });

  it('says no closed trades, without amounts, when the total is empty', () => {
    const empty = { auto: { trades: 0, net: 0 }, manual: { trades: 0, net: 0 }, total: { trades: 0, net: 0 } };
    expect(text({ ...empty, complete: true })).toEqual(['Last 7 days, paper account: no closed trades']);
    expect(text({ ...empty, complete: false })).toEqual(['Last 7 days, paper account: no closed trades', WARNING]);
  });

  it('adds the history warning to a populated result that is incomplete', () => {
    expect(text(valid({ complete: false }))).toEqual([
      'Last 7 days, paper account:',
      'Closed automatically: 10 trades · +$37.17',
      'Closed by hand: 4 trades · +$6.46',
      'Total: 14 trades · +$43.63',
      WARNING,
    ]);
  });

  it('accepts the bounds of count and net', () => {
    const big = { auto: { trades: 99_999, net: 1e9 }, manual: { trades: 1, net: -1e9 }, total: { trades: 100_000, net: 0 } };
    expect(text({ ...big, complete: true })).toEqual([
      'Last 7 days, paper account:',
      'Closed automatically: 99999 trades · +$1,000,000,000.00',
      'Closed by hand: 1 trade · -$1,000,000,000.00',
      'Total: 100000 trades · $0.00',
    ]);
    const low = { auto: { trades: 1, net: -1e9 }, manual: { trades: 1, net: 0 }, total: { trades: 2, net: -1e9 } };
    expect(text({ ...low, complete: true })).toEqual([
      'Last 7 days, paper account:',
      'Closed automatically: 1 trade · -$1,000,000,000.00',
      'Closed by hand: 1 trade · $0.00',
      'Total: 2 trades · -$1,000,000,000.00',
    ]);
  });

  it('shows only unknown for a group without trades whose net is not zero cents', () => {
    for (const net of [0.01, -0.01, 0.005, 1, -1, 1e9, -1e9]) {
      expect(text(valid({ auto: { trades: 4, net: 0 }, manual: { trades: 0, net }, total: { trades: 4, net } }))).toEqual(UNKNOWN);
      expect(text(valid({ auto: { trades: 0, net }, manual: { trades: 4, net: 0 }, total: { trades: 4, net } }))).toEqual(UNKNOWN);
      expect(text(valid({ auto: { trades: 0, net }, manual: { trades: 0, net: 0 }, total: { trades: 0, net } }))).toEqual(UNKNOWN);
      expect(text(valid({ auto: { trades: 0, net }, manual: { trades: 0, net: -net }, total: { trades: 0, net: 0 } }))).toEqual(UNKNOWN);
    }
    // Below half a cent an empty group rounds to zero cents and shows $0.00.
    expect(text(valid({ auto: { trades: 1, net: 2 }, manual: { trades: 0, net: -0.004 }, total: { trades: 1, net: 2 } }))).toEqual([
      'Last 7 days, paper account:',
      'Closed automatically: 1 trade · +$2.00',
      'Closed by hand: 0 trades · $0.00',
      'Total: 1 trade · +$2.00',
    ]);
  });

  it('shows the same rounded cents it checked, so the shown amounts add up', () => {
    // -0.005, 0.005 and 0.01 round to 0, 1 and 1 cent.
    expect(text(valid({ auto: { trades: 1, net: -0.005 }, manual: { trades: 1, net: 0.005 }, total: { trades: 2, net: 0.01 } }))).toEqual([
      'Last 7 days, paper account:',
      'Closed automatically: 1 trade · $0.00',
      'Closed by hand: 1 trade · +$0.01',
      'Total: 2 trades · +$0.01',
    ]);
    // 1.006 and 2.004 round to 101 and 200 cents, together the 301 of 3.01.
    expect(text(valid({ auto: { trades: 2, net: 1.006 }, manual: { trades: 1, net: 2.004 }, total: { trades: 3, net: 3.01 } }))).toEqual([
      'Last 7 days, paper account:',
      'Closed automatically: 2 trades · +$1.01',
      'Closed by hand: 1 trade · +$2.00',
      'Total: 3 trades · +$3.01',
    ]);
  });

  it('accepts what the bot makes', () => {
    const list = [close(NOW - 1, 1.5, 'sl'), close(NOW - 2, -0.25, 'manual')];
    expect(text(JSON.parse(JSON.stringify(summarizeRecentCloses(list, NOW, WEEK))))).toEqual([
      'Last 7 days, paper account:',
      'Closed automatically: 1 trade · +$1.50',
      'Closed by hand: 1 trade · -$0.25',
      'Total: 2 trades · +$1.25',
    ]);
  });

  it('shows only unknown for a missing or non-plain value', () => {
    class Box {
      auto = { trades: 0, net: 0 };
      manual = { trades: 0, net: 0 };
      total = { trades: 0, net: 0 };
      complete = true;
    }
    for (const v of [undefined, null, 0, 'x', true, [], [valid()], new Box(), new Date(0), new Map()]) expect(text(v)).toEqual(UNKNOWN);
  });

  it('shows only unknown for a malformed group, count or net', () => {
    const bads: unknown[] = [
      undefined,
      null,
      [],
      [10, 37.17],
      5,
      'x',
      {},
      { trades: 10 },
      { net: 37.17 },
      { trades: -1, net: 0 },
      { trades: 1.5, net: 0 },
      { trades: 100_001, net: 0 },
      { trades: NaN, net: 0 },
      { trades: Infinity, net: 0 },
      { trades: '10', net: 37.17 },
      { trades: 10, net: '37.17' },
      { trades: 10, net: NaN },
      { trades: 10, net: Infinity },
      { trades: 10, net: -Infinity },
      { trades: 10, net: 1e9 + 1 },
      { trades: 10, net: -1e9 - 1 },
      { trades: 10, net: null },
    ];
    for (const key of ['auto', 'manual', 'total']) {
      for (const bad of bads) expect(text(valid({ [key]: bad }))).toEqual(UNKNOWN);
      const rest: Record<string, unknown> = valid();
      delete rest[key];
      expect(text(rest)).toEqual(UNKNOWN);
    }
  });

  it('shows only unknown when complete is not a boolean', () => {
    for (const c of [undefined, null, 0, 1, 'true', 'false', {}]) expect(text(valid({ complete: c }))).toEqual(UNKNOWN);
    const rest: Record<string, unknown> = valid();
    delete rest.complete;
    expect(text(rest)).toEqual(UNKNOWN);
  });

  it('shows only unknown when the total does not add up', () => {
    expect(text(valid({ total: { trades: 13, net: 43.63 } }))).toEqual(UNKNOWN);
    expect(text(valid({ total: { trades: 15, net: 43.63 } }))).toEqual(UNKNOWN);
    expect(text(valid({ total: { trades: 14, net: 43.64 } }))).toEqual(UNKNOWN);
    expect(text(valid({ total: { trades: 14, net: 43.62 } }))).toEqual(UNKNOWN);
    // In rounded cents: 0 + 0 is not 1.
    expect(text(valid({ auto: { trades: 1, net: 0.004 }, manual: { trades: 1, net: 0.004 }, total: { trades: 2, net: 0.008 } }))).toEqual(UNKNOWN);
    // A difference below half a cent rounds to the same cents.
    expect(text(valid({ total: { trades: 14, net: 43.631 } }))).toHaveLength(4);
  });

  it('shows only unknown, and does not throw, when reading the value throws', () => {
    const getter = (key: string) =>
      Object.defineProperty(valid(), key, {
        get() {
          throw new Error('boom');
        },
      });
    const groupGetter = Object.defineProperty({ trades: 1 }, 'net', {
      get() {
        throw new Error('boom');
      },
    });
    const trap = new Proxy(valid(), {
      get() {
        throw new Error('boom');
      },
    });
    const protoTrap = new Proxy(valid(), {
      getPrototypeOf() {
        throw new Error('boom');
      },
    });
    const values = [getter('auto'), getter('manual'), getter('total'), getter('complete'), valid({ manual: groupGetter }), trap, protoTrap, valid({ auto: trap })];
    for (const v of values) {
      expect(() => formatCloses7d(v)).not.toThrow();
      expect(text(v)).toEqual(UNKNOWN);
    }
  });
});

describe('closes7dHtml', () => {
  it('puts each line in a wrapping block and each part in its own span', () => {
    expect(closes7dHtml(valid({ complete: false }))).toBe(
      '<span style="display:block"><span>Last 7 days, paper account:</span></span>' +
        '<span style="display:block"><span>Closed automatically:</span> <span>10 trades</span> · <span>+$37.17</span></span>' +
        '<span style="display:block"><span>Closed by hand:</span> <span>4 trades</span> · <span>+$6.46</span></span>' +
        '<span style="display:block"><span>Total:</span> <span>14 trades</span> · <span>+$43.63</span></span>' +
        `<span style="display:block"><span>${WARNING}</span></span>`,
    );
  });

  it('shows one line for unknown and for no closed trades', () => {
    expect(closes7dHtml(undefined)).toBe('<span style="display:block"><span>Last 7 days, paper account:</span> <span>unknown</span></span>');
    const empty = { auto: { trades: 0, net: 0 }, manual: { trades: 0, net: 0 }, total: { trades: 0, net: 0 }, complete: true };
    expect(closes7dHtml(empty)).toBe('<span style="display:block"><span>Last 7 days, paper account:</span> <span>no closed trades</span></span>');
  });

  it('has no table and no fixed width', () => {
    const html = closes7dHtml(valid({ complete: false }));
    expect(html).not.toMatch(/<table|width|nowrap|white-space/);
    expect(html.match(/<span style="display:block">/g)).toHaveLength(5);
  });
});

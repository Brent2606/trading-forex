import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, MARKET_CLOSED, freshState, TradingEngine } from '../src/core/account';
import { Autopilot, freshAutopilotState, parseAutopilotState, type ApLogKind, type AutopilotDeps, type LastDecision } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { dateTime } from '../src/core/format';
import { ALL_SESSIONS, genomeId, normalize, type Genome } from '../src/core/genome';
import { setLang, tr } from '../src/core/i18n';
import { displaySymbol } from '../src/core/instruments';
import { segmentStats, type Evaluation } from '../src/core/lab';
import { lastSignalHtml } from '../src/ui/botPanel';
import { formatLastDecision } from '../src/ui/lastDecision';
import { FakeMarket } from './helpers';

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 23, 0);
/** Two seconds into the bar after the closed bar of a series of `n` candles. */
const inBarAfter = (n: number, ms = 2000) => T0 + (n - 1) * H + ms;

/** Flat candles around `base`; optionally the last closed bar breaks out upward. */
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
/** Another Donchian rule that only enters in the London/NY overlap (12:00-16:00 UTC). */
const overlapOnly: Genome = normalize({ ...donchian, params: { period: 55 }, sessions: 1 << 2 });

function evaluation(g: Genome): Evaluation {
  const s = segmentStats(Array.from({ length: 40 }, (_, i) => (i % 3 ? 1 : -1)));
  return { id: genomeId(g), genome: g, desc: 'x', train: s, val: s, hold: s, fitness: 2, score: 2, breadth: 1, breadthN: 4, validated: true, robust: true, at: 0, dataVersion: 0 };
}

/** A fake market that can be closed while its quotes stay valid. */
class Market extends FakeMarket {
  open = true;
  isOpen = (): boolean => this.open;
}

function setup(opts: { universe?: string[]; punctual?: boolean } = {}) {
  const m = new Market();
  const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD), m);
  engine.onTick();
  let data: Record<string, Candle[]> = { EURUSD: series(400, false), GBPUSD: series(400, false, 1.3) };
  const logs: [ApLogKind | undefined, string][] = [];
  const deps: AutopilotDeps = {
    engine,
    series: (s) => data[s] ?? [],
    quote: m.quote,
    mid: m.mid,
    now: m.now,
    validate: async () => ({ ok: true, detail: 'ok' }),
    log: (msg, kind) => logs.push([kind, msg]),
    ...(opts.punctual ? { punctual: true } : {}),
  };
  const ap = new Autopilot(freshAutopilotState({ enabled: true, universe: opts.universe ?? ['EURUSD'], tf: 'H1' }), deps);
  engine.on((e) => {
    if (e.type === 'close') ap.onClose(e.trade);
  });
  /** Moves the clock and refreshes the quotes, so their time is that of now. */
  const at = (t: number) => {
    m.t = t;
    m.set('EURUSD', 1.1035, 1);
    m.set('GBPUSD', 1.3035, 1);
  };
  return { m, engine, ap, deps, logs, at, setData: (d: Record<string, Candle[]>) => (data = { ...data, ...d }) };
}

/** Deploys the given rules, observes the first closed bar and forgets the logs of that. */
function ready(s: ReturnType<typeof setup>, rules: Genome[] = [donchian]) {
  s.ap.sync(rules.map(evaluation));
  expect(s.ap.liveDeployments().map((d) => d.id)).toEqual(rules.map(genomeId));
  s.at(inBarAfter(400));
  s.ap.onTick(); // first sight: the bar is only remembered
  expect(s.ap.lastDecisionFor(genomeId(rules[0]))).toBeNull();
  s.logs.length = 0;
  return vi.spyOn(s.engine, 'submit');
}

const ZERO = { signals: 0, orders: 0, rejected: 0, skipped: 0, vetoed: 0 };
const A = genomeId(donchian);
const B = genomeId(overlapOnly);
/** The market request of the Donchian rule on the breakout bar of `series(401, true)`, fixed by the candle fixture. */
const BREAKOUT_REQUEST = { symbol: 'EURUSD', side: 'buy', units: 11_000, type: 'market', slPips: 21.2, tpPips: 42.4 };

describe('last judged signal per deployment (autopilot)', () => {
  it('records a paper opening with the clock of now, the position and the fixed reason', () => {
    const s = setup();
    const submit = ready(s);
    const t = inBarAfter(401);
    s.at(t);
    s.setData({ EURUSD: series(401, true) });
    s.ap.onTick();
    expect(s.engine.state.positions).toHaveLength(1);
    const p = s.engine.state.positions[0];
    const note = s.ap.state.notes[String(p.id)];
    expect(submit.mock.calls).toEqual([[BREAKOUT_REQUEST]]);
    expect(p).toMatchObject({ symbol: 'EURUSD', side: 'buy', units: BREAKOUT_REQUEST.units });
    expect(note).toMatchObject({ slPips: BREAKOUT_REQUEST.slPips, tpPips: BREAKOUT_REQUEST.tpPips });
    expect(s.engine.state.orders).toEqual([]);
    expect(s.ap.state.owned[String(p.id)].dep).toBe(A);
    expect(s.ap.state.counters).toEqual({ ...ZERO, signals: 1, orders: 1 });
    expect(s.logs).toEqual([]); // an opening has no decision log
    expect(s.ap.lastDecisionFor(A)).toEqual({ at: t, symbol: 'EURUSD', side: 'buy', outcome: 'opened', reason: 'BUY signal; no check stopped it', positionId: p.id } satisfies LastDecision);
  });

  it('records a portfolio skip with the reason of the log', () => {
    const s = setup();
    s.ap.state.config.maxOpen = 0; // test only: no room for any autopilot position
    const submit = ready(s);
    const t = inBarAfter(401);
    s.at(t);
    s.setData({ EURUSD: series(401, true) });
    s.ap.onTick();
    expect(submit).not.toHaveBeenCalled();
    expect(s.engine.state.positions).toEqual([]);
    expect(s.engine.state.orders).toEqual([]);
    expect(s.ap.state.counters).toEqual({ ...ZERO, signals: 1, skipped: 1 });
    expect(s.logs).toEqual([['info', 'AUTOPILOT skipped BUY EURUSD: max 0 autopilot positions open']]);
    const r = s.ap.lastDecisionFor(A)!;
    expect(r).toEqual({ at: t, symbol: 'EURUSD', side: 'buy', outcome: 'skipped', reason: 'max 0 autopilot positions open' });
    expect(s.logs[0][1].endsWith(`: ${r.reason}`)).toBe(true);
  });

  it('records a late bar as a skip with the reason of the log', () => {
    const s = setup({ punctual: true });
    const submit = ready(s);
    const t = inBarAfter(401, 30 * 60_000); // half an hour into the next bar: too late to enter
    s.at(t);
    s.setData({ EURUSD: series(401, true) });
    s.ap.onTick();
    expect(submit).not.toHaveBeenCalled();
    expect(s.engine.state.positions).toEqual([]);
    expect(s.engine.state.orders).toEqual([]);
    expect(s.ap.state.counters).toEqual({ ...ZERO, signals: 1, skipped: 1 });
    expect(s.logs).toEqual([['info', 'AUTOPILOT skipped BUY EURUSD: the moment to enter was 30 minutes ago']]);
    const r = s.ap.lastDecisionFor(A)!;
    expect(r).toEqual({ at: t, symbol: 'EURUSD', side: 'buy', outcome: 'skipped', reason: 'the moment to enter was 30 minutes ago' });
    expect(s.logs[0][1].endsWith(`: ${r.reason}`)).toBe(true);
  });

  it('records a refusal of the paper engine with its error', () => {
    const s = setup();
    const submit = ready(s);
    const t = inBarAfter(401);
    s.at(t);
    s.m.open = false; // the quotes stay valid, the market is closed
    s.setData({ EURUSD: series(401, true) });
    s.ap.onTick();
    expect(submit.mock.calls).toEqual([[BREAKOUT_REQUEST]]);
    expect(submit.mock.results[0].value).toEqual({ ok: false, error: MARKET_CLOSED });
    expect(s.engine.state.positions).toEqual([]);
    expect(s.engine.state.orders).toEqual([]);
    expect(s.ap.state.owned).toEqual({});
    expect(s.ap.state.counters).toEqual({ ...ZERO, signals: 1, rejected: 1 });
    expect(s.logs).toEqual([['warn', `AUTOPILOT order rejected (EURUSD): ${MARKET_CLOSED}`]]);
    const r = s.ap.lastDecisionFor(A)!;
    expect(r).toEqual({ at: t, symbol: 'EURUSD', side: 'buy', outcome: 'rejected', reason: MARKET_CLOSED });
    expect(s.logs[0][1].endsWith(`: ${r.reason}`)).toBe(true);
  });

  it('keeps the record on an unchanged or signal-free bar, and replaces it on the next judged signal', () => {
    const s = setup();
    ready(s);
    const t1 = inBarAfter(401);
    s.at(t1);
    s.setData({ EURUSD: series(401, true) });
    s.ap.onTick();
    const opened = s.ap.lastDecisionFor(A);
    expect(opened).toMatchObject({ at: t1, outcome: 'opened' });
    s.at(t1 + 60_000);
    s.ap.onTick(); // the same bar again
    expect(s.ap.lastDecisionFor(A)).toEqual(opened);
    s.at(inBarAfter(402));
    s.setData({ EURUSD: series(402, false) });
    s.ap.onTick(); // a new bar without a signal
    expect(s.ap.state.counters.signals).toBe(1);
    expect(s.ap.lastDecisionFor(A)).toEqual(opened);
    const t3 = inBarAfter(403);
    s.at(t3);
    s.setData({ EURUSD: series(403, true) });
    s.logs.length = 0;
    s.ap.onTick();
    expect(s.logs).toEqual([['info', 'AUTOPILOT skipped BUY EURUSD: already in a trade on this pair']]);
    expect(s.ap.lastDecisionFor(A)).toEqual({ at: t3, symbol: 'EURUSD', side: 'buy', outcome: 'skipped', reason: 'already in a trade on this pair' });
    expect(s.ap.state.counters).toEqual({ ...ZERO, signals: 2, orders: 1, skipped: 1 });
  });

  it('keeps the pair judged last when two pairs are judged in one tick at the same time', () => {
    const s = setup({ universe: ['EURUSD', 'GBPUSD'] });
    ready(s);
    const t = inBarAfter(401);
    s.at(t);
    s.setData({ EURUSD: series(401, true), GBPUSD: series(401, true, 1.3) });
    s.ap.onTick();
    expect(s.engine.state.positions.map((p) => p.symbol)).toEqual(['EURUSD', 'GBPUSD']);
    const gbp = s.engine.state.positions[1];
    expect(s.ap.lastDecisionFor(A)).toEqual({ at: t, symbol: 'GBPUSD', side: 'buy', outcome: 'opened', reason: 'BUY signal; no check stopped it', positionId: gbp.id });
  });

  it("leaves another deployment's record as it is while the first one changes", () => {
    const s = setup();
    ready(s, [donchian, overlapOnly]);
    const t1 = inBarAfter(401); // the breakout bar starts at 15:00 UTC: both rules enter
    s.at(t1);
    s.setData({ EURUSD: series(401, true) });
    s.ap.onTick();
    const [pa, pb] = s.engine.state.positions;
    expect(s.ap.lastDecisionFor(A)).toEqual({ at: t1, symbol: 'EURUSD', side: 'buy', outcome: 'opened', reason: 'BUY signal; no check stopped it', positionId: pa.id });
    const b = s.ap.lastDecisionFor(B);
    expect(b).toEqual({ at: t1, symbol: 'EURUSD', side: 'buy', outcome: 'opened', reason: 'BUY signal; no check stopped it', positionId: pb.id });
    const t2 = inBarAfter(402); // the next breakout bar starts at 16:00 UTC: only the first rule signals
    s.at(t2);
    s.setData({ EURUSD: series(402, true) });
    s.ap.onTick();
    expect(s.ap.lastDecisionFor(A)).toEqual({ at: t2, symbol: 'EURUSD', side: 'buy', outcome: 'skipped', reason: 'already in a trade on this pair' });
    expect(s.ap.lastDecisionFor(B)).toEqual(b);
  });

  it('drops the record of a deployment that sync() retires, and keeps it while it is still listed', () => {
    const s = setup();
    s.ap.state.config.maxOpen = 0;
    ready(s);
    s.at(inBarAfter(401));
    s.setData({ EURUSD: series(401, true) });
    s.ap.onTick();
    const r = s.ap.lastDecisionFor(A);
    expect(r).toMatchObject({ outcome: 'skipped' });
    s.ap.state.deployments[0].status = 'benched';
    expect(s.ap.lastDecisionFor(A)).toEqual(r); // benched, but still in the list
    s.ap.sync([]);
    expect(s.ap.state.deployments).toEqual([]);
    expect(s.ap.state.retired.map((d) => d.id)).toEqual([A]);
    expect(s.ap.lastDecisionFor(A)).toBeNull();
  });

  it('starts without records after a restart from saved state, even with a saved note', () => {
    const s = setup();
    ready(s);
    s.at(inBarAfter(401));
    s.setData({ EURUSD: series(401, true) });
    s.ap.onTick();
    const p = s.engine.state.positions[0];
    expect(s.ap.lastDecisionFor(A)).not.toBeNull();
    const saved = JSON.parse(JSON.stringify(s.ap.state));
    expect(saved.signalLog.entries).toEqual([
      { at: inBarAfter(401), dep: A, desc: s.ap.state.deployments[0].desc, strategy: 'donchian', symbol: 'EURUSD', side: 'buy', outcome: 'opened', reason: 'BUY signal; no check stopped it', positionId: p.id },
    ]);
    const { signalLog: _signalLog, ...withoutSignalLog } = saved;
    expect(JSON.stringify(withoutSignalLog)).not.toContain('no check stopped it');
    const restored = parseAutopilotState(saved)!;
    expect(restored.notes[String(p.id)]).toBeDefined();
    const again = new Autopilot(restored, s.deps);
    expect(again.lastDecisionFor(A)).toBeNull();
    expect(s.ap.lastDecisionFor(A)).not.toBeNull();
  });
});

describe('formatLastDecision', () => {
  afterEach(() => setLang('en'));
  const AT = Date.UTC(2026, 11, 8, 14, 30);
  const full = { at: AT, symbol: 'EURUSD', side: 'buy', outcome: 'opened', reason: 'BUY signal; no check stopped it', positionId: 1023 };
  const rec = (over: Record<string, unknown>) => ({ kind: 'record', prefix: 'Last signal:', pair: 'EUR/USD', side: 'BUY', time: dateTime(AT), outcome: 'Trade opened', position: ' #1023', reason: 'BUY signal; no check stopped it', ...over });
  const allUnknown = { kind: 'record', prefix: 'Last signal:', pair: 'unknown', side: null, time: 'unknown', outcome: 'unknown', position: null, reason: 'unknown' };

  it('shows the three outcomes, with the position only for an opening', () => {
    expect(formatLastDecision(full)).toEqual(rec({}));
    expect(formatLastDecision({ ...full, side: 'sell', outcome: 'skipped', reason: 'max 0 autopilot positions open' })).toEqual(
      rec({ side: 'SELL', outcome: 'No trade', position: null, reason: 'max 0 autopilot positions open' }),
    );
    expect(formatLastDecision({ ...full, outcome: 'rejected', reason: MARKET_CLOSED })).toEqual(rec({ outcome: 'Order rejected', position: null, reason: MARKET_CLOSED }));
  });

  it('tells a missing field apart from null', () => {
    expect(formatLastDecision(undefined)).toEqual({ kind: 'absent', prefix: 'Last signal:', value: 'unknown' });
    expect(formatLastDecision(null)).toEqual({ kind: 'none', text: 'No signal judged since the bot started' });
  });

  it('checks each part on its own', () => {
    for (const symbol of [undefined, '', '   ', 42, null, 'X'.repeat(21)]) expect(formatLastDecision({ ...full, symbol })).toEqual(rec({ pair: 'unknown' }));
    expect(formatLastDecision({ ...full, symbol: 'Y'.repeat(20) })).toEqual(rec({ pair: 'Y'.repeat(20) }));
    expect(formatLastDecision({ ...full, symbol: 'XAU' })).toEqual(rec({ pair: 'XAU' }));
    for (const side of [undefined, 'BUY', 'long', 1, null]) expect(formatLastDecision({ ...full, side })).toEqual(rec({ side: null }));
    const lo = Date.UTC(2000, 0, 1);
    const hi = Date.UTC(2100, 0, 1);
    expect(formatLastDecision({ ...full, at: lo })).toEqual(rec({ time: dateTime(lo) }));
    expect(formatLastDecision({ ...full, at: hi - 1 })).toEqual(rec({ time: dateTime(hi - 1) }));
    for (const at of [lo - 1, hi, NaN, Infinity, -Infinity, String(AT), undefined, null]) expect(formatLastDecision({ ...full, at })).toEqual(rec({ time: 'unknown' }));
    for (const outcome of [undefined, 'Opened', 'closed', 3]) expect(formatLastDecision({ ...full, outcome })).toEqual(rec({ outcome: 'unknown', position: null }));
    for (const reason of [undefined, '', ' \n\t ', 7, null]) expect(formatLastDecision({ ...full, reason })).toEqual(rec({ reason: 'unknown' }));
    for (const positionId of [undefined, 0, -3, 1.5, NaN, Infinity, 2 ** 53, '1023', null]) expect(formatLastDecision({ ...full, positionId })).toEqual(rec({ position: null }));
    expect(formatLastDecision({ ...full, positionId: Number.MAX_SAFE_INTEGER })).toEqual(rec({ position: ` #${Number.MAX_SAFE_INTEGER}` }));
    expect(formatLastDecision({})).toEqual(allUnknown);
  });

  it('cuts a long reason after 300 characters', () => {
    expect(formatLastDecision({ ...full, reason: 'a'.repeat(300) })).toEqual(rec({ reason: 'a'.repeat(300) }));
    expect(formatLastDecision({ ...full, reason: 'a'.repeat(300) + 'b' })).toEqual(rec({ reason: 'a'.repeat(300) + '…' }));
    // Counted in code points: an emoji (two UTF-16 units) counts once and is never cut in half.
    const e = '😀';
    expect(formatLastDecision({ ...full, reason: e.repeat(300) })).toEqual(rec({ reason: e.repeat(300) }));
    expect(formatLastDecision({ ...full, reason: e.repeat(301) })).toEqual(rec({ reason: e.repeat(300) + '…' }));
    expect(formatLastDecision({ ...full, reason: 'a'.repeat(299) + e + 'b' })).toEqual(rec({ reason: 'a'.repeat(299) + e + '…' }));
    expect(formatLastDecision({ ...full, symbol: e.repeat(20) })).toEqual(rec({ pair: e.repeat(20) }));
    expect(formatLastDecision({ ...full, symbol: e.repeat(21) })).toEqual(rec({ pair: 'unknown' }));
    // Every accepted symbol goes through displaySymbol, as everywhere else in the app.
    expect(formatLastDecision({ ...full, symbol: `EU${e}SD` })).toEqual(rec({ pair: displaySymbol(`EU${e}SD`) }));
    expect(formatLastDecision({ ...full, symbol: `${e}ABCD` })).toEqual(rec({ pair: displaySymbol(`${e}ABCD`) }));
    expect(formatLastDecision({ ...full, symbol: `${e}ABCD` })).toEqual(rec({ pair: `${e}A/BCD` }));
    expect(formatLastDecision({ ...full, reason: '<img src=x onerror=alert(1)>' })).toEqual(rec({ reason: '<img src=x onerror=alert(1)>' }));
  });

  it('renders a pair from the bot as literal text and translates a reason with `$` itself (24/7 Bot tab)', () => {
    const at = Date.UTC(2026, 10, 23, 9, 30);
    const lesson = 'lesson "a $& b"';
    const v = { at, symbol: 'BUY', side: 'buy', outcome: 'skipped', reason: lesson };
    setLang('en');
    let time = dateTime(at);
    expect(lastSignalHtml(v)).toBe(
      `<span>Last signal:</span> <span class="no-tr">BUY</span> <span>BUY</span> · <span>${time}</span> · <span>No trade</span> · <span>lesson &quot;a $&amp; b&quot;</span>`,
    );
    setLang('nl');
    time = dateTime(at); // the date follows the language
    expect(tr(lesson)).toBe('les "a $& b"');
    expect(lastSignalHtml(v)).toBe(
      `<span>Last signal:</span> <span class="no-tr">BUY</span> <span>BUY</span> · <span>${time}</span> · <span>No trade</span> · <span class="no-tr">les &quot;a $&amp; b&quot;</span>`,
    );
    // An ordinary reason and the 'unknown' fallbacks stay on the DOM translation path.
    expect(lastSignalHtml({ ...v, symbol: 'EURUSD', reason: 'BUY signal; no check stopped it', outcome: 'opened', positionId: 7 })).toBe(
      `<span>Last signal:</span> <span class="no-tr">EUR/USD</span> <span>BUY</span> · <span>${time}</span> · <span>Trade opened</span><span> #7</span> · <span>BUY signal; no check stopped it</span>`,
    );
    expect(lastSignalHtml({})).toBe(
      '<span>Last signal:</span> <span>unknown</span> · <span>unknown</span> · <span>unknown</span> · <span>unknown</span>',
    );
    expect(lastSignalHtml(undefined)).toBe('<span>Last signal:</span> <span>unknown</span>');
    expect(lastSignalHtml(null)).toBe('<span>No signal judged since the bot started</span>');
    expect(lastSignalHtml({ ...v, symbol: '<b>x</b>', reason: '<img src=x onerror=alert(1)>' })).toBe(
      `<span>Last signal:</span> <span class="no-tr">&lt;b&gt;x&lt;/b&gt;</span> <span>BUY</span> · <span>${time}</span> · <span>No trade</span> · <span>&lt;img src=x onerror=alert(1)&gt;</span>`,
    );
    setLang('en');
  });

  it('never throws on malformed input', () => {
    for (const v of [[], [full], 'opened', 0, 1, true, NaN, () => full, Symbol('x')]) expect(formatLastDecision(v)).toEqual(allUnknown);
    const throwing = new Proxy({}, { get: () => { throw new Error('boom'); } });
    expect(formatLastDecision(throwing)).toEqual(allUnknown);
    // A field that throws when read is unknown on its own; the other fields still show.
    const getter = Object.defineProperty({ ...full }, 'reason', { get: () => { throw new Error('boom'); } });
    expect(formatLastDecision(getter)).toEqual(rec({ reason: 'unknown' }));
    const badSymbol = Object.defineProperty({ ...full }, 'symbol', { get: () => { throw new Error('boom'); } });
    expect(formatLastDecision(badSymbol)).toEqual(rec({ pair: 'unknown' }));
    // positionId is only read for an opening: a throwing one cannot spoil a skip.
    const badId = Object.defineProperty({ ...full, outcome: 'skipped', reason: 'x' }, 'positionId', { get: () => { throw new Error('boom'); } });
    expect(formatLastDecision(badId)).toEqual(rec({ outcome: 'No trade', position: null, reason: 'x' }));
    expect(formatLastDecision(Object.defineProperty({ ...full }, 'positionId', { get: () => { throw new Error('boom'); } }))).toEqual(rec({ position: null }));
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(formatLastDecision(proxy)).toEqual(allUnknown);
  });
});

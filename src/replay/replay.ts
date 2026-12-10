import type { ApLogKind, Deployment } from '../core/autopilot';
import type { Candle } from '../core/candles';
import { quoteConv, ratesFromData } from '../core/datasets';
import type { Genome } from '../core/genome';
import { findInstrument, getInstrument } from '../core/instruments';
import { dataOf, DEFAULT_LAB, Lab, usableBoard, type Dataset, type Evaluation, type LabConfig, type LabStats } from '../core/lab';
import { convert } from '../core/rates';
import type { ScoreSettings } from '../core/scoreSettings';
import { clockBar, followDeployment, gridQuote, PaperRun, SERIES_BARS, type ClockBar, type RunTrade } from './paperRun';
import { PROTOCOL, resolveSettings, type ReplayOverrides } from './protocol';

const HOUR = 3_600_000;
/** Fixed, so neither the label nor the time changes the identity of the lab's data. */
export const REPLAY_SOURCE = 'replay: local hourly csv';
const MAX_DRAIN = 10_000;
/** The autopilot's swap and lesson timers start at time zero: before 1970 they would still be waiting. */
export const EARLIEST = Date.UTC(1970, 0, 1);
/** The last whole hour whose close, 59 minutes later, is still a valid Date (the Date range ends at 8.64e15 ms). */
export const LATEST = 8.64e15 - HOUR;

export interface ReplayLab {
  readonly stats: LabStats;
  setData(datasets: Dataset[], kind: 'sim' | 'real', label: string, source?: string): boolean;
  step(): Evaluation | null;
  watch(genomes: readonly Genome[]): void;
  hof(): Evaluation[];
  watched(): Evaluation[];
  ban(id: string): void;
  data(): readonly Dataset[];
  scoreSettings(): ScoreSettings;
}

/** What one sync call was given, and the strategies just before it. */
export interface SyncCall {
  hof: readonly Evaluation[];
  tested: number;
  watched: readonly Evaluation[];
  before: { id: string; desc: string; trades: number; open: number }[];
}

/** A narrow view into a replay, for tests. */
export interface ReplayObserver {
  refresh?(T: number, datasets: readonly Dataset[]): void;
  open?(T: number, symbol: string, series: readonly Candle[]): void;
  sync?(T: number, call: SyncCall): void;
  log?(run: string, msg: string, kind: ApLogKind): void;
  /** A follow-up is shown after its first open step. */
  run?(name: 'main' | 'out' | 'in', run: PaperRun, at: number): void;
}

export interface ReplayHooks {
  lab?: (seed: number, cfg: LabConfig) => ReplayLab;
  observer?: ReplayObserver;
  progress?(done: number, total: number): void;
}

export interface StrategySwap {
  at: number;
  out: { id: string; desc: string; genome: Genome; trades: number };
  in: { id: string; desc: string; genome: Genome };
  outScore: number | null;
  inScore: number | null;
  note: string;
}

export interface FollowRun {
  role: 'out' | 'in';
  id: string;
  desc: string;
  /** The first clock time at or after the end of the window, or null when the prices end first. */
  deadline: number | null;
  complete: boolean;
  lastSeen: number;
  trades: RunTrade[];
}

export type ReplayResult = Awaited<ReturnType<typeof runReplay>>;

export type PriceSeries = Readonly<Record<string, readonly Candle[]>>;

/** The text for a bar's time in a message: the number itself, or a fixed text with the bar's position (from 1). */
function barTime(t: unknown, index: number): string {
  return typeof t === 'number' ? String(t) : `[no number, bar ${index + 1}]`;
}

/**
 * The first reason one pair's bars cannot be replayed, or undefined. Of the input only a pair name, a bar time that is
 * a number and a counted position reach the message. Plain data (what a JSON or CSV reader makes) never makes it throw;
 * objects with getters, proxies and own toString methods are not covered: each bar field is read once, never as text.
 */
export function replaySeriesProblem(symbol: string, candles: readonly Candle[]): string | undefined {
  if (typeof symbol !== 'string') return 'Unknown pair (malformed name)';
  const inst = findInstrument(symbol);
  if (!inst) {
    // Echo the key only when it looks like a pair, so no other input text reaches the message.
    const name = /^[A-Z]{6}$/.test(symbol) ? `Unknown pair ${symbol}` : 'Unknown pair (malformed name)';
    const first: unknown = Array.isArray(candles) ? candles[0] : undefined;
    return typeof first === 'object' && first !== null ? `${name} (bar at ${barTime((first as { t?: unknown }).t, 0)})` : name;
  }
  if (!Array.isArray(candles)) return `${symbol}: the bars are not a list`;
  // As gridQuote with a bid: a positive integer bid and a larger integer ask, both safe, for every price.
  const f = 10 ** inst.digits;
  const s = Math.round(inst.spread * 10);
  const onGrid = (x: number) => {
    const bid = Math.round(x * f);
    const ask = bid + s;
    return Number.isSafeInteger(bid) && Number.isSafeInteger(ask) && bid > 0 && ask > bid;
  };
  let prev = -Infinity;
  for (let i = 0; i < candles.length; i++) {
    const bar: unknown = candles[i];
    if (typeof bar !== 'object' || bar === null) return `${symbol}: bar ${i + 1} is not an object`;
    const { t, o, h, l, c } = bar as Candle;
    const at = barTime(t, i);
    const ok = [o, h, l, c].every((x) => Number.isFinite(x) && x > 0) && h >= Math.max(o, c, l) && l <= Math.min(o, c, h);
    if (!ok) return `${symbol}: bar at ${at} has no valid positive OHLC prices`;
    if (![o, h, l, c].every(onGrid)) return `${symbol}: bar at ${at} has a price the quote grid cannot hold`;
    if (!Number.isSafeInteger(t) || t % HOUR !== 0) return `${symbol}: bar time ${at} is not a whole UTC hour`;
    if (t < EARLIEST) return `${symbol}: bars before 1970-01-01 UTC cannot be replayed (bar at ${at})`;
    if (t > LATEST) return `${symbol}: bars after the JavaScript Date range cannot be replayed (bar at ${at})`;
    if (!(t > prev)) return `${symbol}: bar times must strictly increase (at ${at})`;
    prev = t;
  }
  return undefined;
}

function checkSeries(input: PriceSeries): string[] {
  const pairs = Object.keys(input).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!pairs.length) throw new Error('No price series to replay');
  for (const s of pairs) {
    const problem = replaySeriesProblem(s, input[s]);
    if (problem !== undefined) throw new Error(problem);
  }
  return pairs;
}

function closedCount(c: readonly Candle[], T: number): number {
  let lo = 0;
  let hi = c.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (c[m].t < T) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** Lab data at T: the last `labBars` bars of every pair that start before T, converted with their own closes. */
export function datasetsAt(input: PriceSeries, pairs: readonly string[], T: number, labBars: number): Dataset[] {
  const closed = pairs.map((s) => {
    const c = input[s];
    const n = closedCount(c, T);
    return [s, c.slice(Math.max(0, n - labBars), n)] as const;
  });
  const rate = ratesFromData(closed, () => undefined);
  return closed.map(([symbol, candles]) => {
    const inst = getInstrument(symbol);
    let conv: Dataset['conv'];
    try {
      conv = quoteConv(inst, rate);
    } catch {
      conv = { kind: 'const', k: NaN };
    }
    if (conv.kind === 'const' && !(Number.isFinite(conv.k) && conv.k > 0)) {
      throw new Error(`${symbol} cannot convert its result to USD from the available closed history`);
    }
    return { symbol, candles, pip: inst.pip, spreadPips: inst.spread, conv };
  });
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

interface Active {
  run: PaperRun;
  info: FollowRun;
  until: number;
}

export async function runReplay(input: PriceSeries, overrides: ReplayOverrides = {}, hooks: ReplayHooks = {}) {
  const pairs = checkSeries(input);
  const settings = resolveSettings(pairs, overrides);
  const { lab: L, account, autopilot: apCfg } = settings;
  const union = [...new Set(pairs.flatMap((s) => input[s].map((c) => c.t)))].sort((a, b) => a - b);
  const ready = (T: number) => pairs.every((s) => closedCount(input[s], T) >= L.labBars);
  const clocks = union.filter((T) => (settings.from === null || T >= settings.from) && (settings.to === null || T <= settings.to));
  const first = clocks.findIndex(ready);
  if (first < 0) throw new Error(`No usable period: every pair needs ${L.labBars} closed hourly bars before the first clock time, within the bounds`);
  const times = clocks.slice(first);
  // Conversion must work on the starting prefix before anything is stepped; margin needs the base currency in USD.
  datasetsAt(input, pairs, times[0], L.labBars);
  const startQuotes = pairs.map((s) => gridQuote(s, input[s][closedCount(input[s], times[0]) - 1].c, times[0]));
  const startMid = (sym: string) => startQuotes.find((q) => q.symbol === sym)?.mid;
  for (const s of pairs) {
    const { base } = getInstrument(s);
    let usd = NaN;
    try {
      usd = convert(1, base, 'USD', startMid);
    } catch {
      // reported below
    }
    if (!(Number.isFinite(usd) && usd > 0)) throw new Error(`${s} cannot convert ${base} to USD for its margin from the available closed history`);
  }

  const labCfg: LabConfig = { ...DEFAULT_LAB, commissionPerLot: account.commissionPerLot, hofSize: Math.max(12, apCfg.maxDeployments * 3) };
  const lab = hooks.lab ? hooks.lab(L.seed, labCfg) : new Lab(L.seed, labCfg);
  const obs = hooks.observer ?? {};
  const cfg = { account: settings.account, guard: settings.guard, autopilot: apCfg };
  const logTo = (run: string) => (msg: string, kind: ApLogKind) => obs.log?.(run, msg, kind);

  const main = new PaperRun(cfg, lab, { log: logTo('main') });
  const ap = main.autopilot;
  main.market.t = times[0];
  for (const q of startQuotes) main.market.quotes.set(q.symbol, q);
  obs.run?.('main', main, times[0]);

  const drain = () => {
    for (let n = 0; lab.stats.retest > 0; n++) {
      if (n >= MAX_DRAIN) throw new Error(`The lab still has ${lab.stats.retest} rules to re-test after ${MAX_DRAIN} steps`);
      lab.step();
    }
  };

  const swaps: StrategySwap[] = [];
  const followUps: { out: FollowRun; in: FollowRun }[] = [];
  let active: Active[] = [];
  let watching = '';
  let banned = 0;
  let fu = 0;

  for (let k = 0; k < times.length; k++) {
    const T = times[k];
    if (k % L.refreshBars === 0) {
      const ds = datasetsAt(input, pairs, T, L.labBars);
      obs.refresh?.(T, ds);
      lab.setData(ds, 'real', `replay before ${new Date(T).toISOString()}`, REPLAY_SOURCE);
      drain();
      if (k === 0) for (let i = 0; i < L.warmupSteps; i++) lab.step();
    }
    const bars: ClockBar[] = [];
    for (const s of pairs) {
      const c = input[s];
      const n = closedCount(c, T);
      if (c[n]?.t === T) bars.push(clockBar(s, c[n], c.slice(Math.max(0, n - SERIES_BARS), n)));
    }
    const byPair = new Map(bars.map((b) => [b.symbol, b]));

    main.open(T, bars);
    if (obs.open) for (const b of bars) obs.open(T, b.symbol, b.series);
    for (let i = 0; i < L.stepsPerBar; i++) lab.step();
    const trading = ap.liveDeployments();
    const key = trading.map((d) => d.id).join(' ');
    if (key !== watching) {
      watching = key;
      lab.watch(trading.map((d) => d.genome));
    }
    drain();

    // Evidence from just before the call, which sync may change.
    const owned = ap.state.owned;
    const openOf = (id: string) => main.engine.state.positions.filter((p) => owned[String(p.id)]?.dep === id).length;
    const before = ap.liveDeployments().map((d) => ({ dep: structuredClone(d) as Deployment, open: openOf(d.id) }));
    const hofAll = lab.hof();
    const watchedAll = lab.watched();
    const stats = lab.stats;
    const hof = usableBoard(hofAll, stats);
    const watched = usableBoard(watchedAll, stats);
    const tested = stats.tested;
    obs.sync?.(T, { hof, tested, watched, before: before.map((b) => ({ id: b.dep.id, desc: b.dep.desc, trades: b.dep.live.n, open: b.open })) });
    const prev = ap.state.swapped;
    ap.sync(hof, tested, watched);
    void ap.recheckLessons();
    if (ap.state.blacklist.length > banned) {
      for (const id of ap.state.blacklist.slice(banned)) lab.ban(id);
      banned = ap.state.blacklist.length;
    }

    const fresh: Active[] = [];
    const sw = ap.state.swapped;
    if (sw && sw !== prev && ap.swapLook?.swapped && ap.swapLook.at === T) {
      const after = ap.liveDeployments();
      const was = new Set(before.map((b) => b.dep.id));
      const now = new Set(after.map((d) => d.id));
      const gone = before.filter((b) => !now.has(b.dep.id));
      const came = after.filter((d) => !was.has(d.id));
      if (gone.length !== 1 || came.length !== 1) throw new Error(`A swap at ${new Date(T).toISOString()} did not replace exactly one strategy`);
      const out = gone[0].dep;
      const inn = came[0];
      const inEval = hof.find((e) => e.id === inn.id);
      const outEval = watched.find((e) => e.id === out.id && (!inEval || dataOf(e) === dataOf(inEval)));
      const finite = (e: Evaluation | undefined) => (e && Number.isFinite(e.score) ? e.score : null);
      swaps.push({
        at: T,
        out: { id: out.id, desc: out.desc, genome: out.genome, trades: out.live.n },
        in: { id: inn.id, desc: inn.desc, genome: structuredClone(inn.genome) },
        outScore: finite(outEval),
        inScore: finite(inEval),
        note: sw.note,
      });
      if (settings.follow) {
        const pair = { out: null as FollowRun | null, in: null as FollowRun | null };
        for (const [role, d] of [
          ['out', out],
          ['in', inn],
        ] as const) {
          const run = new PaperRun(cfg, lab, { market: main.market.copy(), deployment: followDeployment(d, T), log: logTo(`follow ${++fu}`) });
          const info: FollowRun = { role, id: d.id, desc: d.desc, deadline: null, complete: false, lastSeen: T, trades: run.trades };
          pair[role] = info;
          fresh.push({ run, info, until: T + PROTOCOL.followMs });
          // First sight only remembers the bar: no follow-up trade opens at T.
          run.open(T, bars);
          obs.run?.(role, run, T);
        }
        followUps.push({ out: pair.out!, in: pair.in! });
      }
    }

    const going: Active[] = [];
    for (const f of active) {
      if (T >= f.until) {
        f.run.liquidate(T, bars);
        Object.assign(f.info, { deadline: T, complete: true, lastSeen: T });
        continue;
      }
      f.run.open(T, bars);
      void f.run.autopilot.recheckLessons();
      going.push(f);
    }
    active = [...going, ...fresh];

    main.fill(T, byPair);
    for (const f of active) f.run.fill(T, byPair);
    main.close(T, bars);
    for (const f of active) {
      f.run.close(T, bars);
      f.info.lastSeen = f.run.lastSeen;
    }
    // Lesson checks answer before the next refresh.
    await tick();
    hooks.progress?.(k + 1, times.length);
  }

  return {
    protocolVersion: PROTOCOL.version,
    settings,
    pairs,
    period: { from: times[0], to: times[times.length - 1], clocks: times.length },
    main: { trades: main.trades, swaps, tested: lab.stats.tested, lastSeen: main.lastSeen },
    followUps,
  };
}

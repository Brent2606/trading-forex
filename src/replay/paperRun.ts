import { freshState, TradingEngine, type AccountSettings, type CloseReason, type GuardSettings, type MarketView, type Side } from '../core/account';
import { Autopilot, emptyLive, freshAutopilotState, lessonMatches, type ApLogKind, type AutopilotConfig, type Deployment } from '../core/autopilot';
import type { Candle } from '../core/candles';
import { atr } from '../core/indicators';
import { getInstrument } from '../core/instruments';
import { DEFAULT_LAB, scoreId, scoreSettings, validateLessonOnHistory, type Dataset, type LabStats } from '../core/lab';
import type { Quote } from '../core/rates';
import type { ScoreSettings } from '../core/scoreSettings';
import { exactSum } from './compare';

const MINUTE = 60_000;
export const FILL_AT = 30 * MINUTE;
export const CLOSE_AT = 59 * MINUTE;
export const SERIES_BARS = 1200;

export interface RunTrade {
  positionId: number;
  symbol: string;
  side: Side;
  openTime: number;
  closeTime: number;
  net: number;
  r: number;
  reason: CloseReason;
  /** Closed by a follow-up deadline, not by the strategy. */
  atEnd: boolean;
}

/** A quote on the integer pipette grid with the pair's fixed spread (as FakeMarket.set), given its bid or ask. */
export function gridQuote(symbol: string, price: number, t: number, side: 'bid' | 'ask' = 'bid'): Quote {
  const inst = getInstrument(symbol);
  const f = 10 ** inst.digits;
  const s = Math.round(inst.spread * 10);
  const bidInt = Math.round(price * f) - (side === 'ask' ? s : 0);
  const askInt = bidInt + s;
  return { symbol, bid: bidInt / f, ask: askInt / f, mid: (bidInt + askInt) / 2 / f, spread: inst.spread, t };
}

/** Quotes, series and time of one run. No isOpen: history only replays when it traded. */
export class ReplayMarket implements MarketView {
  quotes = new Map<string, Quote>();
  bars = new Map<string, readonly Candle[]>();
  t = 0;
  quote = (s: string): Quote | undefined => this.quotes.get(s);
  mid = (s: string): number | undefined => this.quotes.get(s)?.mid;
  now = (): number => this.t;
  series = (s: string): readonly Candle[] => this.bars.get(s) ?? [];

  copy(): ReplayMarket {
    const m = new ReplayMarket();
    m.quotes = new Map(this.quotes);
    m.bars = new Map(this.bars);
    m.t = this.t;
    return m;
  }
}

/** One pair's bar at a clock time; `series`: up to SERIES_BARS closed bars, then the open-only forming bar. */
export interface ClockBar {
  symbol: string;
  bar: Candle;
  series: readonly Candle[];
  /** ATR(14) at the newest closed bar. */
  atr(): number;
}

export function clockBar(symbol: string, bar: Candle, closedBefore: readonly Candle[]): ClockBar {
  const closed = closedBefore.slice(Math.max(0, closedBefore.length - SERIES_BARS));
  const series = [...closed, { t: bar.t, o: bar.o, h: bar.o, l: bar.o, c: bar.o, v: 0 }];
  let a: number | undefined;
  return { symbol, bar, series, atr: () => (a ??= closed.length ? atr(closed, 14)[closed.length - 1] : NaN) };
}

export interface LabView {
  readonly stats: LabStats;
  data(): readonly Dataset[];
  scoreSettings(): ScoreSettings;
}

export interface RunConfig {
  account: AccountSettings;
  guard: GuardSettings;
  autopilot: AutopilotConfig;
}

export class PaperRun {
  readonly market: ReplayMarket;
  readonly engine: TradingEngine;
  readonly autopilot: Autopilot;
  readonly trades: RunTrade[] = [];
  lastSeen = 0;
  private ending = false;

  constructor(cfg: RunConfig, lab: LabView, opts: { market?: ReplayMarket; deployment?: Deployment; log?: (msg: string, kind: ApLogKind) => void } = {}) {
    this.market = opts.market ?? new ReplayMarket();
    this.lastSeen = this.market.t;
    this.engine = new TradingEngine(freshState(cfg.account, cfg.guard), this.market);
    const state = freshAutopilotState(cfg.autopilot);
    if (opts.deployment) state.deployments.push(opts.deployment);
    this.autopilot = new Autopilot(state, {
      engine: this.engine,
      series: (s) => this.market.series(s),
      quote: this.market.quote,
      mid: this.market.mid,
      now: this.market.now,
      // Answered at once, as src/core/labHost.ts does it.
      validate: async (lesson, genomes) => {
        const data = lab.data();
        const r = validateLessonOnHistory(genomes, data, lab.scoreSettings(), (ctx) => lessonMatches(lesson.key, ctx));
        return { ...r, ...(genomes.length > 0 && data.length > 0 ? { on: lab.stats.dataId } : {}) };
      },
      log: opts.log ?? (() => {}),
      settings: () => lab.stats.settingsId,
      scores: () => scoreId(lab.stats),
      punctual: true,
    });
    this.engine.on((e) => {
      if (e.type !== 'close') return;
      const t = e.trade;
      this.autopilot.onClose(t);
      this.trades.push({ positionId: t.positionId, symbol: t.symbol, side: t.side, openTime: t.openTime, closeTime: t.closeTime, net: t.net, r: t.r ?? 0, reason: t.reason, atEnd: this.ending });
    });
  }

  private see(t: number): void {
    this.market.t = t;
    this.lastSeen = t;
  }

  /** Other pairs keep their last quote and series. */
  publishOpen(T: number, bars: readonly ClockBar[]): void {
    this.see(T);
    for (const b of bars) {
      this.market.quotes.set(b.symbol, gridQuote(b.symbol, b.bar.o, T));
      this.market.bars.set(b.symbol, b.series);
    }
  }

  /** The open of T: the engine first (gaps through a stop fill at the open), then the autopilot. */
  open(T: number, bars: readonly ClockBar[]): void {
    this.publishOpen(T, bars);
    this.engine.onTick();
    this.autopilot.onTick();
  }

  /** T + 30 minutes: touched stops and targets, stop first, as the lab's backtest fills them. */
  fill(T: number, bars: ReadonlyMap<string, ClockBar>): void {
    const t = T + FILL_AT;
    this.see(t);
    const slipAtr = scoreSettings(DEFAULT_LAB).stopSlipAtr;
    for (const p of [...this.engine.state.positions].sort((a, b) => a.id - b.id)) {
      const b = bars.get(p.symbol);
      if (!b || !this.engine.state.positions.includes(p)) continue;
      const inst = getInstrument(p.symbol);
      const S = Math.round(inst.spread * 10) / 10 ** inst.digits;
      // Exact touches: an ask of 1.09906 + 0.00006 reaches 1.09912.
      const reaches = (x: number, level: number, spread = 0) => exactSum([x, spread, -level]);
      const a = b.atr();
      const slip = Number.isFinite(a) ? a * slipAtr : 0;
      const { h, l } = b.bar;
      let q: Quote | null = null;
      let reason: 'sl' | 'tp' = 'sl';
      if (p.side === 'buy') {
        if (p.sl !== null && reaches(l, p.sl) <= 0) q = gridQuote(p.symbol, Math.max(l, p.sl - slip), t);
        else if (p.tp !== null && reaches(h, p.tp) >= 0) [q, reason] = [gridQuote(p.symbol, p.tp, t), 'tp'];
      } else {
        if (p.sl !== null && reaches(h, p.sl, S) >= 0) q = gridQuote(p.symbol, Math.min(h + S, p.sl + slip), t, 'ask');
        else if (p.tp !== null && reaches(l, p.tp, S) <= 0) [q, reason] = [gridQuote(p.symbol, p.tp, t, 'ask'), 'tp'];
      }
      if (!q) continue;
      const before = this.market.quotes.get(p.symbol);
      this.market.quotes.set(p.symbol, q);
      try {
        const r = this.engine.close(p.id, undefined, reason);
        if (!r.ok) throw new Error(`Replay could not close #${p.id} ${p.symbol}: ${r.error}`);
      } finally {
        if (before) this.market.quotes.set(p.symbol, before);
        else this.market.quotes.delete(p.symbol);
      }
    }
  }

  /** T + 59 minutes: the closes as quotes, for the engine only. */
  close(T: number, bars: readonly ClockBar[]): void {
    const t = T + CLOSE_AT;
    this.see(t);
    for (const b of bars) this.market.quotes.set(b.symbol, gridQuote(b.symbol, b.bar.c, t));
    this.engine.onTick();
  }

  /** A follow-up deadline: every position closed at the opens of T (a pair without a bar: its last quote). */
  liquidate(T: number, bars: readonly ClockBar[]): void {
    this.publishOpen(T, bars);
    this.ending = true;
    try {
      this.engine.closeWhere(() => true, 'manual');
    } finally {
      this.ending = false;
    }
    if (this.engine.state.positions.length) throw new Error(`Replay could not close every position at ${new Date(T).toISOString()}`);
  }
}

export function followDeployment(d: Deployment, T: number): Deployment {
  return {
    id: d.id,
    genome: structuredClone(d.genome),
    desc: d.desc,
    expected: { ...d.expected },
    ...(d.scoredOn === undefined ? {} : { scoredOn: d.scoredOn }),
    ...(d.settings === undefined ? {} : { settings: d.settings }),
    status: 'probation',
    since: T,
    note: '',
    live: emptyLive(),
    stage: emptyLive(),
  };
}

import { getInstrument, LOT_UNITS, MAX_LOTS, MIN_UNITS, roundPrice, type Instrument } from './instruments';
import { marginRequired, pipValuePerLot, profitUsd, type MidLookup, type Quote } from './rates';
import { isNum } from './record';
import { riskUsdFor } from './risk';
import { tradingDayKey } from './time';

export type Side = 'buy' | 'sell';
export type OrderType = 'market' | 'limit' | 'stop';
export type CloseReason = 'manual' | 'sl' | 'tp' | 'trail' | 'stopout' | 'guard' | 'reverse' | 'signal';

export interface Position {
  id: number;
  symbol: string;
  side: Side;
  units: number;
  entry: number;
  openTime: number;
  sl: number | null;
  tp: number | null;
  trailPips: number | null;
  /** Stop / target distances (pips) requested at entry. */
  slPips: number | null;
  tpPips: number | null;
  /** True once a trailing stop has moved the stop loss. */
  trailed: boolean;
  /** Opening commission still attributable to the open units (already debited). */
  openCommission: number;
  /** Money at risk at entry (stop distance + round-trip commission), for R multiples. */
  initialRisk: number | null;
  /** Maximum favourable / adverse excursion in pips. */
  mfe: number;
  mae: number;
  /** Pending order this position came from, if any. */
  fromOrder: number | null;
}

export interface PendingOrder {
  id: number;
  symbol: string;
  side: Side;
  type: 'limit' | 'stop';
  price: number;
  units: number;
  slPips: number | null;
  tpPips: number | null;
  trailPips: number | null;
  createdAt: number;
}

export interface ClosedTrade {
  id: number;
  positionId: number;
  symbol: string;
  side: Side;
  units: number;
  entry: number;
  exit: number;
  openTime: number;
  closeTime: number;
  pips: number;
  gross: number;
  commission: number;
  net: number;
  reason: CloseReason;
  /** Net result in multiples of initial risk, when a stop was set at entry. */
  r: number | null;
  mfe: number;
  mae: number;
}

export interface AccountSettings {
  startBalance: number;
  leverage: number;
  /** Commission per lot per side, account currency. */
  commissionPerLot: number;
  /** Positions are closed when margin level falls below this (%). */
  stopOutLevel: number;
  marginCallLevel: number;
}

export interface GuardSettings {
  enabled: boolean;
  requireStopLoss: boolean;
  /** Max money at risk per trade, % of equity. */
  maxRiskPct: number;
  /** Lock trading for the rest of the trading day after losing this % (0 = off). */
  dailyLossPct: number;
  /** Max open positions + pending orders. */
  maxPositions: number;
  /** Close everything when the daily loss limit is hit. */
  autoFlatten: boolean;
}

export interface DayState {
  key: number;
  startEquity: number;
  locked: boolean;
  lockReason: string;
  trades: number;
}

export interface AccountState {
  version: 1;
  balance: number;
  nextId: number;
  positions: Position[];
  orders: PendingOrder[];
  history: ClosedTrade[];
  settings: AccountSettings;
  guard: GuardSettings;
  day: DayState;
  /** The daily loss guard is still closing positions that had no price yet (auto-flatten). */
  flattenPending: boolean;
}

export interface OrderRequest {
  symbol: string;
  side: Side;
  units: number;
  type: OrderType;
  /** Required for limit / stop orders. */
  price?: number;
  slPips?: number | null;
  tpPips?: number | null;
  trailPips?: number | null;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export type EngineEvent =
  | { type: 'open'; position: Position }
  | { type: 'close'; trade: ClosedTrade }
  | { type: 'order'; order: PendingOrder }
  | { type: 'cancel'; order: PendingOrder; reason: string }
  | { type: 'modify'; position: Position }
  | { type: 'margin-call'; level: number }
  | { type: 'guard-lock'; reason: string }
  | { type: 'reset' };

export interface MarketView {
  quote(symbol: string): Quote | undefined;
  mid: MidLookup;
  now(): number;
  /** False while the FX market is closed (weekend). Omit for an always-open market. */
  isOpen?(): boolean;
  /** Why trading is not possible while isOpen() is false, when that is not the weekend. */
  closedReason?(): string | null;
}

export const MARKET_CLOSED = 'The FX market is closed for the weekend. It reopens Sunday 17:00 New York time';

export interface AccountMetrics {
  balance: number;
  equity: number;
  floating: number;
  margin: number;
  freeMargin: number;
  /** Equity / margin × 100, or Infinity with no open positions. */
  marginLevel: number;
  dayPnl: number;
  dayPnlPct: number;
  /**
   * Pairs of open positions without a valid price now (left out when there are none). They are
   * valued at their last valid price, or at their entry when there never was one, so the
   * figures above are not up to date.
   */
  unpriced?: string[];
}

/** Money lost when every stop is hit from here: see TradingEngine.openRisk. */
export interface OpenRisk {
  usd: number;
  /** % of the equity. */
  pct: number;
  /** Open positions without a stop: their risk is not in the figures. */
  withoutStop: number;
}

export const DEFAULT_SETTINGS: AccountSettings = {
  startBalance: 10_000,
  leverage: 30,
  commissionPerLot: 3.5,
  stopOutLevel: 50,
  marginCallLevel: 100,
};

export const DEFAULT_GUARD: GuardSettings = {
  enabled: true,
  requireStopLoss: true,
  maxRiskPct: 2,
  dailyLossPct: 5,
  maxPositions: 10,
  autoFlatten: false,
};

/** Closed trades that the account keeps: the oldest go first. */
export const HISTORY_CAP = 2000;
const cents = (v: number) => Math.round(v * 100) / 100;

export function freshState(settings: AccountSettings = DEFAULT_SETTINGS, guard: GuardSettings = DEFAULT_GUARD): AccountState {
  return {
    version: 1,
    balance: settings.startBalance,
    nextId: 1001,
    positions: [],
    orders: [],
    history: [],
    settings: { ...settings },
    guard: { ...guard },
    day: { key: -1, startEquity: settings.startBalance, locked: false, lockReason: '', trades: 0 },
    flattenPending: false,
  };
}

/** A price the engine may act on: real numbers above zero, and the ask not below the bid. */
export function validQuote(q: Quote | undefined): q is Quote {
  return !!q && isNum(q.bid) && isNum(q.ask) && q.bid > 0 && q.ask >= q.bid;
}

/**
 * Validates persisted state. Returns null when it cannot be trusted.
 *
 * A number that went wrong is saved as null. In a price, a stop, a cost or a limit that would
 * count as 0, or switch a stop or a limit off, without anyone noticing. So such a state is not
 * trusted as a whole, and the caller decides what to do (see bot/stateFile.ts).
 */
export function parseState(raw: unknown): AccountState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as AccountState;
  if (s.version !== 1 || !isNum(s.balance) || !isNum(s.nextId)) return null;
  if (!Array.isArray(s.positions) || !Array.isArray(s.orders) || !Array.isArray(s.history)) return null;
  if (!s.settings || !isNum(s.settings.leverage) || !isNum(s.settings.startBalance)) return null;
  /** Absent is fine (older states): the default is used. Present but not a number is not. */
  const sound = (o: object, names: readonly string[]) => names.every((n) => (o as Record<string, unknown>)[n] === undefined || isNum((o as Record<string, unknown>)[n]));
  const price = (v: unknown) => v === null || v === undefined || (isNum(v) && v > 0);
  if (!(s.settings.leverage > 0) || !sound(s.settings, ['commissionPerLot', 'stopOutLevel', 'marginCallLevel'])) return null;
  if (s.guard && !sound(s.guard, ['maxRiskPct', 'dailyLossPct', 'maxPositions'])) return null;
  for (const p of s.positions) {
    if (!p || !isNum(p.id) || !isNum(p.units) || !isNum(p.entry) || (p.side !== 'buy' && p.side !== 'sell')) return null;
    if (!(p.units > 0) || !(p.entry > 0) || !price(p.sl) || !price(p.tp) || !price(p.trailPips)) return null;
    if (!sound(p, ['openCommission', 'mfe', 'mae', 'openTime']) || !(p.initialRisk === null || p.initialRisk === undefined || isNum(p.initialRisk))) return null;
    try {
      getInstrument(p.symbol);
    } catch {
      return null;
    }
  }
  for (const o of s.orders) {
    if (!o || !isNum(o.id) || !isNum(o.units) || !isNum(o.price)) return null;
    if (!(o.units > 0) || !(o.price > 0) || !price(o.slPips) || !price(o.tpPips) || !price(o.trailPips)) return null;
    try {
      getInstrument(o.symbol);
    } catch {
      return null;
    }
  }
  return {
    ...s,
    settings: { ...DEFAULT_SETTINGS, ...s.settings },
    guard: { ...DEFAULT_GUARD, ...(s.guard ?? {}) },
    day: s.day && isNum(s.day.key) && isNum(s.day.startEquity) ? s.day : { key: -1, startEquity: s.balance, locked: false, lockReason: '', trades: 0 },
    // Only a literal true with positions left; absent (older states) or anything else is false.
    flattenPending: s.flattenPending === true && s.positions.length > 0,
  };
}

function validPips(v: number | null | undefined, name: string): string | null {
  if (v === null || v === undefined) return null;
  if (!isNum(v) || v <= 0) return `${name} must be a positive number of pips`;
  if (v > 10_000) return `${name} is too far away`;
  return null;
}

export class TradingEngine {
  state: AccountState;
  private readonly market: MarketView;
  private readonly listeners: ((e: EngineEvent) => void)[] = [];
  private marginCallActive = false;
  /** Last valid price and conversion price per pair, only to value positions while there is none. */
  private readonly lastQuote = new Map<string, Quote>();
  private readonly lastMid = new Map<string, number>();
  /** The daily loss limit asked to close everything, and not every position could be closed yet. */

  constructor(state: AccountState, market: MarketView) {
    this.state = state;
    this.market = market;
  }

  on(fn: (e: EngineEvent) => void): void {
    this.listeners.push(fn);
  }

  protected emit(e: EngineEvent): void {
    for (const fn of this.listeners) fn(e);
  }

  // ---------------------------------------------------------------- metrics

  /** The price of a pair now, when it is one to act on (see validQuote). */
  private price(symbol: string): Quote | undefined {
    const q = this.market.quote(symbol);
    if (!validQuote(q)) return undefined;
    this.lastQuote.set(symbol, q);
    return q;
  }

  /** Conversion prices: the one of now, or the last valid one. */
  private readonly rate: MidLookup = (symbol) => {
    const now = this.market.mid(symbol);
    if (now === undefined || !(now > 0) || !Number.isFinite(now)) return this.lastMid.get(symbol);
    this.lastMid.set(symbol, now);
    return now;
  };

  /** The result of a calculation that needs conversion prices, or null when one is missing. */
  private converted(calc: () => number): number | null {
    try {
      const v = calc();
      return Number.isFinite(v) ? v : null;
    } catch {
      return null;
    }
  }

  /**
   * Exit price of a position: bid for longs, ask for shorts. Without a valid price now it is
   * the last valid one, or the entry when there never was one. That is only for showing and
   * valuing: nothing is closed at such a price.
   */
  exitPrice(p: { symbol: string; side: Side; entry: number }): number {
    const q = this.price(p.symbol) ?? this.lastQuote.get(p.symbol);
    if (!q) return p.entry;
    return p.side === 'buy' ? q.bid : q.ask;
  }

  floating(p: Position): number {
    return this.converted(() => profitUsd(getInstrument(p.symbol), p.side, p.units, p.entry, this.exitPrice(p), this.rate)) ?? 0;
  }

  /** Pairs of open positions that can't be valued now: no valid price, or none to convert with. */
  unpriced(): string[] {
    const missing = (p: Position) =>
      !this.price(p.symbol) || this.converted(() => marginRequired(getInstrument(p.symbol), p.units, 1, this.rate) + pipValuePerLot(getInstrument(p.symbol), this.rate)) === null;
    return [...new Set(this.state.positions.filter(missing).map((p) => p.symbol))];
  }

  /** Money lost, with costs, when every open position is stopped out from its price of now. */
  openRisk(): OpenRisk {
    let usd = 0;
    let withoutStop = 0;
    for (const p of this.state.positions) {
      if (p.sl === null) {
        withoutStop++;
        continue;
      }
      const inst = getInstrument(p.symbol);
      const dir = p.side === 'buy' ? 1 : -1;
      const move = Math.max(0, (this.exitPrice(p) - p.sl) * dir);
      const loss = this.converted(() => -profitUsd(inst, p.side, p.units, 0, -move * dir, this.rate));
      usd += (loss ?? 0) + (this.state.settings.commissionPerLot * p.units) / LOT_UNITS;
    }
    const { equity } = this.metrics();
    return { usd, pct: equity > 0 ? (usd / equity) * 100 : 0, withoutStop };
  }

  floatingPips(p: Position): number {
    const inst = getInstrument(p.symbol);
    const dir = p.side === 'buy' ? 1 : -1;
    return ((this.exitPrice(p) - p.entry) * dir) / inst.pip;
  }

  metrics(): AccountMetrics {
    const { balance, settings, positions, day } = this.state;
    let floating = 0;
    let margin = 0;
    for (const p of positions) {
      floating += this.floating(p);
      margin += this.converted(() => marginRequired(getInstrument(p.symbol), p.units, settings.leverage, this.rate)) ?? 0;
    }
    const unpriced = this.unpriced();
    const equity = balance + floating;
    const dayPnl = day.key === -1 ? 0 : equity - day.startEquity;
    return {
      balance,
      equity,
      floating,
      margin,
      freeMargin: equity - margin,
      marginLevel: margin > 0 ? (equity / margin) * 100 : Infinity,
      dayPnl,
      dayPnlPct: day.startEquity > 0 ? (dayPnl / day.startEquity) * 100 : 0,
      ...(unpriced.length ? { unpriced } : {}),
    };
  }

  // ---------------------------------------------------------------- orders

  /** Checks applied to every new order and to pending orders when they trigger. */
  private preTradeChecks(inst: Instrument, req: OrderRequest): string | null {
    // Without these prices neither the account nor the risk of the order can be worked out.
    const unpriced = this.unpriced();
    if (unpriced.length) return `No valid price for ${unpriced.join(', ')}: the account can't be valued, so no new orders`;
    const pipValue = this.converted(() => pipValuePerLot(inst, this.rate));
    if (pipValue === null || this.converted(() => marginRequired(inst, req.units, 1, this.rate)) === null) return `No price to convert ${inst.symbol} with`;
    const g = this.state.guard;
    if (!g.enabled) return null;
    if (this.state.day.locked) return `Risk guard: trading locked for today (${this.state.day.lockReason})`;
    const stop = req.slPips ?? req.trailPips ?? null;
    if (g.requireStopLoss && !stop) return 'Risk guard: a stop loss (or trailing stop) is required';
    if (stop && g.maxRiskPct > 0) {
      const eq = this.metrics().equity;
      const risk = riskUsdFor(req.units, stop, pipValue, this.state.settings.commissionPerLot);
      const pct = (risk / eq) * 100;
      if (!(eq > 0) || !(pct <= g.maxRiskPct + 1e-9)) {
        return `Risk guard: this trade risks ${pct.toFixed(2)}% of equity (limit ${g.maxRiskPct}%). Reduce size or tighten the stop`;
      }
    }
    return null;
  }

  /** Stop/target prices for a fill at the current quote, or an error if the stop sits inside the spread. */
  private stopsFor(inst: Instrument, req: OrderRequest, q: Quote): Result<{ entry: number; sl: number | null; tp: number | null }> {
    const buy = req.side === 'buy';
    const entry = buy ? q.ask : q.bid;
    const dir = buy ? 1 : -1;
    let sl = req.slPips ? roundPrice(entry - dir * req.slPips * inst.pip, inst.digits) : null;
    const tp = req.tpPips ? roundPrice(entry + dir * req.tpPips * inst.pip, inst.digits) : null;
    if (sl !== null && (buy ? sl >= q.bid : sl <= q.ask)) {
      return { ok: false, error: `Stop loss is inside the spread (${q.spread.toFixed(1)} pips). Widen it` };
    }
    if (req.trailPips) {
      // A trailing stop trails the exit price (bid for longs, ask for shorts) from the start.
      const trail = roundPrice(buy ? q.bid - req.trailPips * inst.pip : q.ask + req.trailPips * inst.pip, inst.digits);
      if (sl === null || (buy ? trail > sl : trail < sl)) sl = trail;
    }
    return { ok: true, value: { entry, sl, tp } };
  }

  submit(req: OrderRequest): Result<Position | PendingOrder> {
    let inst: Instrument;
    try {
      inst = getInstrument(req.symbol);
    } catch {
      return { ok: false, error: `Unknown pair ${req.symbol}` };
    }
    const q = this.price(req.symbol);
    if (!q) return { ok: false, error: `No price for ${req.symbol}` };
    if (!Number.isInteger(req.units) || req.units < MIN_UNITS || req.units % MIN_UNITS !== 0) {
      return { ok: false, error: 'Size must be a multiple of 0.01 lots (minimum 0.01)' };
    }
    if (req.units > MAX_LOTS * LOT_UNITS) return { ok: false, error: `Maximum size is ${MAX_LOTS} lots` };
    for (const [v, n] of [
      [req.slPips, 'Stop loss'],
      [req.tpPips, 'Take profit'],
      [req.trailPips, 'Trailing stop'],
    ] as const) {
      const err = validPips(v, n);
      if (err) return { ok: false, error: err };
    }
    const g = this.state.guard;
    if (g.enabled && this.state.positions.length + this.state.orders.length >= g.maxPositions) {
      return { ok: false, error: `Risk guard: max ${g.maxPositions} open positions/orders` };
    }

    if (req.type === 'market') {
      if (this.market.isOpen && !this.market.isOpen()) return { ok: false, error: this.closedReason() };
      const err = this.preTradeChecks(inst, req);
      if (err) return { ok: false, error: err };
      return this.openPosition(inst, req, q, null);
    }

    const price = req.price;
    if (!isNum(price) || price <= 0) return { ok: false, error: 'Enter a valid order price' };
    const px = roundPrice(price, inst.digits);
    const valid =
      req.type === 'limit' ? (req.side === 'buy' ? px < q.ask : px > q.bid) : req.side === 'buy' ? px > q.ask : px < q.bid;
    if (!valid) {
      const rel = (req.type === 'limit') === (req.side === 'buy') ? 'below' : 'above';
      const ref = req.side === 'buy' ? 'ask' : 'bid';
      return { ok: false, error: `A ${req.side} ${req.type} must be ${rel} the current ${ref}` };
    }
    const err = this.preTradeChecks(inst, req);
    if (err) return { ok: false, error: err };
    const order: PendingOrder = {
      id: this.state.nextId++,
      symbol: inst.symbol,
      side: req.side,
      type: req.type,
      price: px,
      units: req.units,
      slPips: req.slPips ?? null,
      tpPips: req.tpPips ?? null,
      trailPips: req.trailPips ?? null,
      createdAt: this.market.now(),
    };
    this.state.orders.push(order);
    this.emit({ type: 'order', order });
    return { ok: true, value: order };
  }

  private closedReason(): string {
    return this.market.closedReason?.() ?? MARKET_CLOSED;
  }

  /** Call preTradeChecks first: it makes sure that everything here can be converted. */
  private openPosition(inst: Instrument, req: OrderRequest, q: Quote, fromOrder: number | null): Result<Position> {
    const stops = this.stopsFor(inst, req, q);
    if (!stops.ok) return stops;
    const { entry, sl, tp } = stops.value;
    const need = marginRequired(inst, req.units, this.state.settings.leverage, this.rate);
    const free = this.metrics().freeMargin;
    if (need > free) {
      return { ok: false, error: `Not enough free margin: need $${need.toFixed(2)}, free $${free.toFixed(2)}` };
    }
    const lots = req.units / LOT_UNITS;
    const commission = cents(this.state.settings.commissionPerLot * lots);
    this.state.balance = cents(this.state.balance - commission);
    const stopDist = req.slPips ?? req.trailPips ?? null;
    const p: Position = {
      id: this.state.nextId++,
      symbol: inst.symbol,
      side: req.side,
      units: req.units,
      entry,
      openTime: q.t,
      sl,
      tp,
      trailPips: req.trailPips ?? null,
      slPips: req.slPips ?? null,
      tpPips: req.tpPips ?? null,
      trailed: false,
      openCommission: commission,
      initialRisk: stopDist
        ? riskUsdFor(req.units, stopDist, pipValuePerLot(inst, this.rate), this.state.settings.commissionPerLot)
        : null,
      mfe: 0,
      mae: 0,
      fromOrder,
    };
    this.state.positions.push(p);
    this.state.day.trades++;
    this.emit({ type: 'open', position: p });
    return { ok: true, value: p };
  }

  cancelOrder(id: number, reason = 'Cancelled'): Result<PendingOrder> {
    const i = this.state.orders.findIndex((o) => o.id === id);
    if (i < 0) return { ok: false, error: `No pending order #${id}` };
    const [o] = this.state.orders.splice(i, 1);
    this.emit({ type: 'cancel', order: o, reason });
    return { ok: true, value: o };
  }

  // ---------------------------------------------------------------- positions

  close(id: number, units?: number, reason: CloseReason = 'manual'): Result<ClosedTrade> {
    const idx = this.state.positions.findIndex((p) => p.id === id);
    if (idx < 0) return { ok: false, error: `No open position #${id}` };
    if ((reason === 'manual' || reason === 'reverse') && this.market.isOpen && !this.market.isOpen()) {
      return { ok: false, error: this.closedReason() };
    }
    const p = this.state.positions[idx];
    const q = this.price(p.symbol);
    if (!q) return { ok: false, error: `No price for ${p.symbol}` };
    const qty = units ?? p.units;
    if (!Number.isInteger(qty) || qty < MIN_UNITS || qty % MIN_UNITS !== 0 || qty > p.units) {
      return { ok: false, error: 'Close size must be a multiple of 0.01 lots and no larger than the position' };
    }
    const inst = getInstrument(p.symbol);
    const exit = p.side === 'buy' ? q.bid : q.ask;
    const dir = p.side === 'buy' ? 1 : -1;
    const frac = qty / p.units;
    const result = this.converted(() => profitUsd(inst, p.side, qty, p.entry, exit, this.rate));
    if (result === null) return { ok: false, error: `No price to convert ${p.symbol} with` };
    const gross = cents(result);
    const openComm = qty === p.units ? p.openCommission : cents(p.openCommission * frac);
    const closeComm = cents(this.state.settings.commissionPerLot * (qty / LOT_UNITS));
    this.state.balance = cents(this.state.balance + gross - closeComm);
    const net = cents(gross - openComm - closeComm);
    const risk = p.initialRisk !== null ? p.initialRisk * frac : null;
    const trade: ClosedTrade = {
      id: this.state.nextId++,
      positionId: p.id,
      symbol: p.symbol,
      side: p.side,
      units: qty,
      entry: p.entry,
      exit,
      openTime: p.openTime,
      closeTime: this.market.now(),
      pips: Math.round((((exit - p.entry) * dir) / inst.pip) * 10) / 10,
      gross,
      commission: cents(openComm + closeComm),
      net,
      reason,
      r: risk && risk > 0 ? net / risk : null,
      mfe: p.mfe,
      mae: p.mae,
    };
    if (qty === p.units) {
      this.state.positions.splice(idx, 1);
      if (this.state.positions.length === 0) this.state.flattenPending = false;
    } else {
      p.units -= qty;
      p.openCommission = cents(p.openCommission - openComm);
      if (p.initialRisk !== null) p.initialRisk -= risk ?? 0;
    }
    this.state.history.push(trade);
    if (this.state.history.length > HISTORY_CAP) this.state.history.splice(0, this.state.history.length - HISTORY_CAP);
    this.emit({ type: 'close', trade });
    return { ok: true, value: trade };
  }

  /** Closes every position matching the predicate; returns the closed trades. */
  closeWhere(pred: (p: Position) => boolean, reason: CloseReason = 'manual'): ClosedTrade[] {
    const out: ClosedTrade[] = [];
    for (const p of this.state.positions.filter(pred)) {
      const r = this.close(p.id, undefined, reason);
      if (r.ok) out.push(r.value);
    }
    return out;
  }

  modify(id: number, changes: { sl?: number | null; tp?: number | null; trailPips?: number | null }): Result<Position> {
    const p = this.state.positions.find((x) => x.id === id);
    if (!p) return { ok: false, error: `No open position #${id}` };
    const inst = getInstrument(p.symbol);
    const q = this.price(p.symbol);
    if (!q) return { ok: false, error: `No price for ${p.symbol}` };
    for (const v of [changes.sl, changes.tp]) {
      if (v !== undefined && v !== null && !(isNum(v) && v > 0)) return { ok: false, error: 'A stop loss or take profit must be a valid price' };
    }
    const sl = changes.sl === undefined ? p.sl : changes.sl === null ? null : roundPrice(changes.sl, inst.digits);
    const tp = changes.tp === undefined ? p.tp : changes.tp === null ? null : roundPrice(changes.tp, inst.digits);
    const trail = changes.trailPips === undefined ? p.trailPips : changes.trailPips;
    const trailErr = validPips(trail, 'Trailing stop');
    if (trailErr) return { ok: false, error: trailErr };
    if (p.side === 'buy') {
      if (sl !== null && sl >= q.bid) return { ok: false, error: `Stop loss must be below the bid (${q.bid})` };
      if (tp !== null && tp <= q.bid) return { ok: false, error: `Take profit must be above the bid (${q.bid})` };
    } else {
      if (sl !== null && sl <= q.ask) return { ok: false, error: `Stop loss must be above the ask (${q.ask})` };
      if (tp !== null && tp >= q.ask) return { ok: false, error: `Take profit must be below the ask (${q.ask})` };
    }
    const g = this.state.guard;
    if (g.enabled && g.requireStopLoss && sl === null && !trail) {
      return { ok: false, error: 'Risk guard: a stop loss (or trailing stop) is required' };
    }
    p.sl = sl;
    p.tp = tp;
    p.trailPips = trail ?? null;
    this.emit({ type: 'modify', position: p });
    return { ok: true, value: p };
  }

  /** Moves the stop loss to the entry price (position must already be beyond entry). */
  breakEven(id: number): Result<Position> {
    const p = this.state.positions.find((x) => x.id === id);
    if (!p) return { ok: false, error: `No open position #${id}` };
    const q = this.price(p.symbol);
    if (!q) return { ok: false, error: `No price for ${p.symbol}` };
    const inProfit = p.side === 'buy' ? q.bid > p.entry : q.ask < p.entry;
    if (!inProfit) return { ok: false, error: `#${id} must be in profit to move the stop to break-even` };
    return this.modify(id, { sl: p.entry });
  }

  /** Closes a position and opens the same size in the opposite direction. */
  reverse(id: number): Result<Position> {
    const p = this.state.positions.find((x) => x.id === id);
    if (!p) return { ok: false, error: `No open position #${id}` };
    const inst = getInstrument(p.symbol);
    const q = this.price(p.symbol);
    if (!q) return { ok: false, error: `No price for ${p.symbol}` };
    const side: Side = p.side === 'buy' ? 'sell' : 'buy';
    const req: OrderRequest = {
      symbol: p.symbol,
      side,
      units: p.units,
      type: 'market',
      slPips: p.slPips,
      tpPips: p.tpPips,
      trailPips: p.trailPips,
    };
    // Validate the new trade before touching the existing one.
    const err = this.preTradeChecks(inst, req);
    if (err) return { ok: false, error: err };
    const stops = this.stopsFor(inst, req, q);
    if (!stops.ok) return stops;
    const closed = this.close(id, undefined, 'reverse');
    if (!closed.ok) return closed;
    const r = this.openPosition(inst, req, q, null);
    if (!r.ok) return { ok: false, error: `Closed #${id}, but the reverse trade failed. ${r.error}` };
    return r;
  }

  // ---------------------------------------------------------------- tick processing

  /** Runs after every price update: pending orders, trailing stops, SL/TP, risk guard, stop-out. */
  onTick(): void {
    const now = this.market.now();
    this.rollDay(now);

    // Pending orders
    for (const o of [...this.state.orders]) {
      const q = this.price(o.symbol);
      if (!q) continue;
      const hit =
        o.type === 'limit'
          ? o.side === 'buy'
            ? q.ask <= o.price
            : q.bid >= o.price
          : o.side === 'buy'
            ? q.ask >= o.price
            : q.bid <= o.price;
      // While the account can't be valued the order waits: its risk can't be checked.
      if (!hit || this.unpriced().length) continue;
      this.state.orders.splice(this.state.orders.indexOf(o), 1);
      const inst = getInstrument(o.symbol);
      const req: OrderRequest = {
        symbol: o.symbol,
        side: o.side,
        units: o.units,
        type: 'market',
        slPips: o.slPips,
        tpPips: o.tpPips,
        trailPips: o.trailPips,
      };
      if (this.state.guard.enabled && this.state.day.locked) {
        this.emit({ type: 'cancel', order: o, reason: 'Risk guard lock' });
        continue;
      }
      // The equity or the limits may be others than when the order was placed.
      const err = this.preTradeChecks(inst, req);
      const r: Result<Position> = err ? { ok: false, error: err } : this.openPosition(inst, req, q, o.id);
      if (!r.ok) this.emit({ type: 'cancel', order: o, reason: r.error });
    }

    // Positions: excursions, trailing stops, SL / TP
    for (const p of [...this.state.positions]) {
      const q = this.price(p.symbol);
      if (!q) continue;
      const inst = getInstrument(p.symbol);
      if (p.side === 'buy') {
        const pips = (q.bid - p.entry) / inst.pip;
        if (pips > p.mfe) p.mfe = pips;
        if (pips < p.mae) p.mae = pips;
        if (p.trailPips) {
          const cand = roundPrice(q.bid - p.trailPips * inst.pip, inst.digits);
          if (p.sl === null || cand > p.sl) {
            if (p.sl !== null) p.trailed = true;
            p.sl = cand;
          }
        }
        if (p.sl !== null && q.bid <= p.sl) this.close(p.id, undefined, p.trailed ? 'trail' : 'sl');
        else if (p.tp !== null && q.bid >= p.tp) this.close(p.id, undefined, 'tp');
      } else {
        const pips = (p.entry - q.ask) / inst.pip;
        if (pips > p.mfe) p.mfe = pips;
        if (pips < p.mae) p.mae = pips;
        if (p.trailPips) {
          const cand = roundPrice(q.ask + p.trailPips * inst.pip, inst.digits);
          if (p.sl === null || cand < p.sl) {
            if (p.sl !== null) p.trailed = true;
            p.sl = cand;
          }
        }
        if (p.sl !== null && q.ask >= p.sl) this.close(p.id, undefined, p.trailed ? 'trail' : 'sl');
        else if (p.tp !== null && q.ask <= p.tp) this.close(p.id, undefined, 'tp');
      }
    }

    if (this.state.flattenPending) this.flatten();

    if (this.state.positions.length === 0) {
      this.marginCallActive = false;
      this.checkDailyLoss();
      return;
    }

    // Stop-out: close the worst position until the margin level recovers.
    let m = this.metrics();
    while (this.state.positions.length > 0 && m.marginLevel < this.state.settings.stopOutLevel) {
      // A position that can't be closed now (no price) must not keep the others open.
      const worstFirst = [...this.state.positions].sort((a, b) => this.floating(a) - this.floating(b));
      if (!worstFirst.some((p) => this.close(p.id, undefined, 'stopout').ok)) break;
      m = this.metrics();
    }
    if (m.marginLevel < this.state.settings.marginCallLevel) {
      if (!this.marginCallActive) {
        this.marginCallActive = true;
        this.emit({ type: 'margin-call', level: m.marginLevel });
      }
    } else this.marginCallActive = false;

    this.checkDailyLoss();
  }

  private rollDay(now: number): void {
    const key = tradingDayKey(now);
    const d = this.state.day;
    if (d.key === key) return;
    // The day starts with the equity of now. While that isn't known, the lock and the loss
    // limit of the day before stay as they are.
    if (d.key !== -1 && this.unpriced().length) return;
    this.state.day = { key, startEquity: this.metrics().equity, locked: false, lockReason: '', trades: 0 };
  }

  private checkDailyLoss(): void {
    const g = this.state.guard;
    const d = this.state.day;
    if (!g.enabled || d.locked || !(g.dailyLossPct > 0) || d.key === -1) return;
    const m = this.metrics();
    if (m.dayPnl <= -(d.startEquity * g.dailyLossPct) / 100) {
      d.locked = true;
      d.lockReason = `daily loss limit of ${g.dailyLossPct}% reached`;
      // Set before any event, so a snapshot taken by a listener keeps the intent.
      if (g.autoFlatten && this.state.positions.length > 0) this.state.flattenPending = true;
      for (const o of [...this.state.orders]) this.cancelOrder(o.id, 'Risk guard lock');
      if (g.autoFlatten) this.flatten();
      this.emit({ type: 'guard-lock', reason: d.lockReason });
    }
  }

  /** Closes everything. What can't be closed for lack of a price is tried again on the next ticks. */
  private flatten(): void {
    this.closeWhere(() => true, 'guard');
    this.state.flattenPending = this.state.positions.length > 0;
  }

  reset(startBalance = this.state.settings.startBalance): void {
    const settings = { ...this.state.settings, startBalance };
    this.state = freshState(settings, this.state.guard);
    this.marginCallActive = false;
    this.emit({ type: 'reset' });
  }
}

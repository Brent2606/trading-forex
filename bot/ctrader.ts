/**
 * cTrader Open API integration for the 24/7 bot (DEMO accounts only), JSON over WebSocket.
 *
 *   NEONFX_CTRADER_CLIENT_ID      Open API application client id (required)
 *   NEONFX_CTRADER_CLIENT_SECRET  Open API application client secret (required)
 *   NEONFX_CTRADER_ACCESS_TOKEN   access token for your cTrader ID (required the first time)
 *   NEONFX_CTRADER_REFRESH_TOKEN  refresh token (required the first time)
 *   NEONFX_CTRADER_ACCOUNT        trader login (account number) to use (optional: first demo account)
 *
 * With these set the bot runs on the broker's real streaming prices and candle history instead of
 * the simulator. The bot keeps paper-trading its own account; no orders are sent to cTrader.
 * Access tokens last ~30 days; the bot refreshes them itself and stores the new pair in
 * <data>/ctrader-tokens.json (the environment values are only the starting point).
 * Live accounts and the live endpoint are deliberately refused.
 */
import { bucketStart, type Candle, type Timeframe } from '../src/core/candles';
import { MAX_HOLE, MAX_MISSING, seriesProblem } from '../src/core/dataQuality';
import { getInstrument, INSTRUMENTS } from '../src/core/instruments';
import type { MidLookup, Quote } from '../src/core/rates';
import { isFxOpen } from '../src/core/time';
import { addPrice, buildSeries, joinsUp, jointOf, repairSeries, type PairSeries } from './bars';
import { brokerClosedReason, type BotMarket } from './feed';

export const CTRADER_DEMO = 'wss://demo.ctraderapi.com:5036';

/** Payload types used (cTrader Open API ProtoOAPayloadType / ProtoPayloadType). */
export const PT = {
  HEARTBEAT: 51,
  ERROR_RES: 50,
  APP_AUTH_REQ: 2100,
  APP_AUTH_RES: 2101,
  ACCOUNT_AUTH_REQ: 2102,
  ACCOUNT_AUTH_RES: 2103,
  SYMBOLS_LIST_REQ: 2114,
  SYMBOLS_LIST_RES: 2115,
  SYMBOL_BY_ID_REQ: 2116,
  SYMBOL_BY_ID_RES: 2117,
  SUBSCRIBE_SPOTS_REQ: 2127,
  SUBSCRIBE_SPOTS_RES: 2128,
  SPOT_EVENT: 2131,
  TRENDBARS_REQ: 2137,
  TRENDBARS_RES: 2138,
  OA_ERROR_RES: 2142,
  TOKEN_INVALIDATED_EVENT: 2147,
  CLIENT_DISCONNECT_EVENT: 2148,
  ACCOUNT_LIST_REQ: 2149,
  ACCOUNT_LIST_RES: 2150,
  REFRESH_TOKEN_REQ: 2173,
  REFRESH_TOKEN_RES: 2174,
} as const;

/**
 * The only messages NEONFX ever sends to cTrader: logging in, the accounts, the symbols, prices
 * and bars. No order, close, cancel or stop change can leave this file, also not by mistake
 * (see CTraderClient.sendRaw). NEONFX is a paper account; cTrader only gives it prices.
 */
export const MAY_SEND: readonly number[] = Object.freeze([
  PT.HEARTBEAT,
  PT.APP_AUTH_REQ,
  PT.ACCOUNT_AUTH_REQ,
  PT.ACCOUNT_LIST_REQ,
  PT.REFRESH_TOKEN_REQ,
  PT.SYMBOLS_LIST_REQ,
  PT.SYMBOL_BY_ID_REQ,
  PT.SUBSCRIBE_SPOTS_REQ,
  PT.TRENDBARS_REQ,
]);
/** The one address of cTrader that NEONFX connects to: the one of demo accounts. */
const DEMO_HOST = 'demo.ctraderapi.com';
/** An address on this computer, for tests. */
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/** ProtoOATrendbarPeriod values. */
const PERIOD = { M1: 1, H1: 9 } as const;
const PRICE_SCALE = 100_000;
const MIN = 60_000;

const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Without a price for this long, trading pauses. */
const STALE = 2 * MIN;
/** Hourly bars at the end of the live series that have to be sound before the bot starts. */
const RECENT = 600;

/**
 * The demo endpoint, or one on this computer for testing. Any other address is refused, so also
 * a live endpoint under a name that is not known here: only what is listed may be used.
 */
export function resolveCtraderUrl(override?: string): string {
  const url = (override ?? '').trim() || CTRADER_DEMO;
  let u: URL | null = null;
  try {
    u = new URL(url);
  } catch {
    /* not an address at all */
  }
  const demo = u?.protocol === 'wss:' && u.hostname === DEMO_HOST && !u.username && !u.password;
  const local = (u?.protocol === 'wss:' || u?.protocol === 'ws:') && LOCAL_HOST.test(u.hostname) && !u.username && !u.password;
  if (demo || local) return url;
  if (u && /live/i.test(u.hostname)) throw new CTraderError('Live cTrader endpoints are not allowed. NEONFX only connects to demo accounts.', 'LIVE_REFUSED');
  throw new CTraderError(`Unsupported cTrader URL ${url}: NEONFX only connects to ${CTRADER_DEMO}`, 'BAD_URL');
}

export class CTraderError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'CTraderError';
  }
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  /** Unix ms when the access token expires (0 = unknown). */
  expiresAt: number;
}

/** Minimal WebSocket surface, so tests can inject a fake. */
export interface WsLike {
  send(data: string): void;
  close(): void;
  onopen: ((ev?: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev?: unknown) => void) | null;
  onerror: ((ev?: unknown) => void) | null;
}
export type WsFactory = (url: string) => WsLike;

const defaultWs: WsFactory = (url) => {
  const W = (globalThis as { WebSocket?: new (u: string) => WsLike }).WebSocket;
  if (!W) throw new CTraderError('This Node.js has no WebSocket support (Node 22+ needed)', 'NO_WS');
  return new W(url);
};

interface Envelope {
  clientMsgId?: string;
  payloadType: number;
  payload?: Record<string, unknown>;
}

const num = (v: unknown): number => (typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN);

/** One JSON WebSocket connection to the cTrader Open API with request/response matching. */
export class CTraderClient {
  private ws: WsLike | null = null;
  private seq = 0;
  private readonly pending = new Map<string, { resolve: (p: Record<string, unknown>) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private lastHistory = 0;
  onEvent: (payloadType: number, payload: Record<string, unknown>) => void = () => {};
  onClose: (reason: string) => void = () => {};

  constructor(
    readonly url: string,
    private readonly wsFactory: WsFactory = defaultWs,
    private readonly timeoutMs = 15_000,
    private readonly historyGapMs = 250,
    /**
     * Why nothing may be sent now ('' = it may). Asked before the connection is opened and right
     * before each message, also a heartbeat: what is refused never leaves this computer.
     */
    private readonly gate: () => string = () => '',
  ) {}

  get connected(): boolean {
    return this.ws !== null;
  }

  connect(): Promise<void> {
    const no = this.gate();
    if (no) return Promise.reject(new CTraderError(`No connection is made with cTrader now: ${no}`, 'NOT_NOW'));
    return new Promise((resolve, reject) => {
      let opened = false;
      const ws = this.wsFactory(this.url);
      ws.onopen = () => {
        opened = true;
        this.ws = ws;
        this.heartbeat = setInterval(() => {
          try {
            this.sendRaw({ payloadType: PT.HEARTBEAT, payload: {} });
          } catch {
            /* closed, or not allowed now: then the connection is closed (see the gate) */
          }
        }, 10_000);
        resolve();
      };
      // What comes in on a connection that is closed is of no use any more: nothing of it is handled.
      ws.onmessage = (ev) => {
        if (this.ws === ws) this.handle(ev.data);
      };
      ws.onerror = () => {
        if (!opened) reject(new CTraderError(`Could not connect to ${this.url}`, 'CONNECT'));
      };
      ws.onclose = () => {
        const was = this.ws === ws;
        this.teardown('connection closed');
        if (!opened) reject(new CTraderError(`Connection to ${this.url} closed`, 'CONNECT'));
        else if (was) this.onClose('connection closed');
      };
    });
  }

  close(): void {
    const ws = this.ws;
    this.teardown('closed by bot');
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
  }

  private teardown(reason: string): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.ws = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new CTraderError(reason, 'DISCONNECTED'));
    }
    this.pending.clear();
  }

  private sendRaw(msg: Envelope): void {
    if (!MAY_SEND.includes(msg.payloadType)) throw new CTraderError(`NEONFX never sends cTrader message ${msg.payloadType}: it only asks for prices and bars`, 'NOT_ALLOWED');
    const no = this.gate();
    if (no) throw new CTraderError(`Nothing is sent to cTrader now: ${no}`, 'NOT_NOW');
    if (!this.ws) throw new CTraderError('Not connected to cTrader', 'DISCONNECTED');
    this.ws.send(JSON.stringify(msg));
  }

  private handle(data: unknown): void {
    let msg: Envelope;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : String(data)) as Envelope;
    } catch {
      return;
    }
    const payload = msg.payload ?? {};
    const p = msg.clientMsgId ? this.pending.get(msg.clientMsgId) : undefined;
    if (p) {
      this.pending.delete(msg.clientMsgId!);
      clearTimeout(p.timer);
      if (msg.payloadType === PT.OA_ERROR_RES || msg.payloadType === PT.ERROR_RES) {
        const code = String(payload.errorCode ?? 'ERROR');
        p.reject(new CTraderError(`cTrader ${code}${payload.description ? `: ${String(payload.description)}` : ''}`, code));
      } else p.resolve(payload);
      return;
    }
    if (msg.payloadType !== PT.HEARTBEAT) this.onEvent(msg.payloadType, payload);
  }

  /** Sends a request and resolves with the matching response payload. */
  request(payloadType: number, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const clientMsgId = `nfx_${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(clientMsgId);
        reject(new CTraderError(`cTrader did not answer request ${payloadType} in time`, 'TIMEOUT'));
      }, this.timeoutMs);
      this.pending.set(clientMsgId, { resolve, reject, timer });
      try {
        this.sendRaw({ clientMsgId, payloadType, payload });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(clientMsgId);
        reject(e as Error);
      }
    });
  }

  /** Historical requests are limited to 5 per second per connection: keep them 250 ms apart. */
  async history(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    // Each request books its own moment, so two loads at once keep to the limit together.
    const now = Date.now();
    this.lastHistory = Math.max(now, this.lastHistory + this.historyGapMs);
    if (this.lastHistory > now) await new Promise((r) => setTimeout(r, this.lastHistory - now));
    return this.request(PT.TRENDBARS_REQ, payload);
  }
}

/** Converts a ProtoOATrendbar to a candle (prices are integers in 1/100000). */
export function trendbarToCandle(b: Record<string, unknown>, digits: number): Candle | null {
  const low = num(b.low);
  const ts = num(b.utcTimestampInMinutes);
  if (!Number.isFinite(low) || !Number.isFinite(ts)) return null;
  const f = 10 ** digits;
  const px = (v: number) => Math.round((v / PRICE_SCALE) * f) / f;
  const o = px(low + (num(b.deltaOpen) || 0));
  const h = px(low + (num(b.deltaHigh) || 0));
  const c = px(low + (num(b.deltaClose) || 0));
  const l = px(low);
  if (!(l > 0)) return null;
  return { t: ts * MIN, o, h: Math.max(h, o, c), l: Math.min(l, o, c), c, v: num(b.volume) || 0 } as Candle;
}

/** Strips broker suffixes and separators: "EURUSD.r", "EUR/USD", "EURUSDm" → "EURUSD". */
export function normalizeBrokerSymbol(name: string): string | null {
  const letters = name.toUpperCase().replace(/[^A-Z]/g, '');
  for (const inst of INSTRUMENTS) if (letters === inst.symbol) return inst.symbol;
  for (const inst of INSTRUMENTS) if (letters.startsWith(inst.symbol) && letters.length <= 8) return inst.symbol;
  return null;
}

export interface CTraderConfig {
  clientId: string;
  clientSecret: string;
  tokens: Tokens;
  account?: string;
  url?: string;
  wsFactory?: WsFactory;
  /** Called whenever cTrader issues a new access/refresh token pair. */
  saveTokens?: (t: Tokens) => void;
  log?: (m: string) => void;
  h1Bars?: number;
  m1Bars?: number;
  /** Pause between history requests (cTrader allows 5 per second). */
  historyGapMs?: number;
  /**
   * Why cTrader may not be used now ('' = it may): for the bot, while it does not provably own its
   * data folder. Asked before a connection is opened and right before each message, also by a
   * refresh, a reconnect or a load of history that was planned before. When it says no, the
   * session is closed at once (see pause).
   */
  may?: () => string;
}

interface SymbolInfo {
  symbol: string;
  symbolId: number;
  digits: number;
}

// ---------------------------------------------------------------------------
// Real-price market: cTrader spots and trendbars behind the simulator's interface.
// ---------------------------------------------------------------------------

export class CTraderMarket implements BotMarket {
  readonly real = true;
  label = 'cTrader demo · real prices';
  time = Date.now();
  error = '';
  accountLabel = '';
  /** The account in use was checked not to be a live one, on an endpoint that is not for live accounts. */
  demo = false;
  readonly candles: Record<string, PairSeries> = {};
  private readonly quotes: Record<string, Quote> = {};
  private readonly symbols = new Map<number, SymbolInfo>();
  private client: CTraderClient | null = null;
  private accountId = 0;
  private lastSpot = 0;
  private fresh = false;
  private stopped = false;
  private reconnectDelay = 2_000;
  /** A connection is being made: when that fails, the attempt itself sees to the next one. */
  private connecting = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  /**
   * When the prices stopped, while the bars since then are still to be fetched (0 = none are).
   * Until they are in, the series have a hole and nothing is traded on them.
   */
  private missedFrom = 0;
  private repairing: Promise<void> | null = null;
  /** When the last price of each pair came in, by this computer's clock. */
  private readonly seen = new Map<string, number>();
  /** When the bars in use were last fetched: they are complete up to then, also without a price yet. */
  private loadedAt = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** Why the session is closed until resume ('' = it is not, see pause). */
  private closedFor = '';
  /**
   * One more at each pause. A connection belongs to the one it was begun in: one that was begun
   * before a pause can never be used, also not after resume, and also not when it was still being made.
   */
  private epoch = 0;
  private readonly log: (m: string) => void;

  private constructor(private readonly cfg: CTraderConfig) {
    this.log = cfg.log ?? (() => {});
  }

  /** Connects, authorizes a demo account, loads history for the 16 pairs and subscribes to prices. */
  static async create(cfg: CTraderConfig): Promise<CTraderMarket> {
    const m = new CTraderMarket(cfg);
    m.connecting = true;
    try {
      await m.connectAndAuth(true);
      await m.loadHistory(cfg.h1Bars ?? 5000, cfg.m1Bars ?? 1440);
      if (bucketStart(Date.now(), 'H1') !== bucketStart(m.loadedAt, 'H1')) {
        // An hour ended while the history was loaded: its bar may not be complete yet.
        m.missedFrom = m.loadedAt;
        await m.repair();
      }
      await m.subscribe();
      m.conn();
      m.connecting = false;
      return m;
    } catch (e) {
      // Nobody gets this market: leave no connection behind that stays open or reconnects.
      m.stop();
      throw e;
    }
  }

  /** The connection, or an error when it was lost. */
  private conn(): CTraderClient {
    if (!this.client) throw new CTraderError('Not connected to cTrader', 'DISCONNECTED');
    return this.client;
  }

  /**
   * Why nothing may be sent on a connection of `epoch` now ('' = it may): stopped, closed by a pause,
   * begun before the last pause, or `may` says no. In that last case the session is closed at once.
   */
  private why(epoch: number): string {
    if (this.stopped) return 'the cTrader session is stopped';
    if (this.closedFor) return this.closedFor;
    if (epoch !== this.epoch) return 'this connection was begun before the cTrader session was closed';
    const no = this.cfg.may?.() ?? '';
    if (no) this.pause(no);
    return no;
  }

  private async connectAndAuth(first: boolean): Promise<void> {
    const epoch = this.epoch;
    const client = new CTraderClient(resolveCtraderUrl(this.cfg.url), this.cfg.wsFactory, 15_000, this.cfg.historyGapMs ?? 250, () => this.why(epoch));
    client.onEvent = (t, p) => this.onEvent(t, p);
    client.onClose = (r) => this.onDisconnect(r);
    await client.connect();
    this.client = client;
    try {
      await client.request(PT.APP_AUTH_REQ, { clientId: this.cfg.clientId, clientSecret: this.cfg.clientSecret });
      if (this.cfg.tokens.expiresAt && this.cfg.tokens.expiresAt - Date.now() < 3 * DAY) await this.refreshTokens();
      let list: Record<string, unknown>;
      try {
        list = await client.request(PT.ACCOUNT_LIST_REQ, { accessToken: this.cfg.tokens.accessToken });
      } catch (e) {
        if (!(e instanceof CTraderError) || !/TOKEN|ACCESS/i.test(e.code)) throw e;
        await this.refreshTokens();
        list = await client.request(PT.ACCOUNT_LIST_REQ, { accessToken: this.cfg.tokens.accessToken });
      }
      const accounts = (list.ctidTraderAccount as Record<string, unknown>[] | undefined) ?? [];
      // Only an account that cTrader itself says is demo. One whose kind it does not say counts as
      // unknown, and unknown is never taken for demo.
      const demo = accounts.filter((a) => a.isLive === false);
      const unsaid = accounts.filter((a) => typeof a.isLive !== 'boolean');
      const wanted = this.cfg.account?.trim();
      const named = (a: Record<string, unknown>) => String(a.traderLogin) === wanted || String(a.ctidTraderAccountId) === wanted;
      const acc = wanted ? demo.find(named) : demo[0];
      if (!acc) {
        const unknown = wanted ? unsaid.find(named) : unsaid[0];
        if (unknown) {
          throw new CTraderError(
            `cTrader does not say whether account ${String(unknown.traderLogin ?? unknown.ctidTraderAccountId)} is demo or live. NEONFX only uses accounts that cTrader reports as demo.`,
            'UNKNOWN_ACCOUNT_KIND',
          );
        }
        const liveOnly = accounts.length > 0 && demo.length === 0;
        throw new CTraderError(
          liveOnly
            ? 'This cTrader ID only has live accounts. NEONFX only uses demo accounts.'
            : wanted
              ? `Demo account ${wanted} not found for this cTrader ID`
              : 'No demo account found for this cTrader ID',
          'NO_DEMO_ACCOUNT',
        );
      }
      this.accountId = num(acc.ctidTraderAccountId);
      this.demo = acc.isLive === false;
      const auth = await client.request(PT.ACCOUNT_AUTH_REQ, { ctidTraderAccountId: this.accountId, accessToken: this.cfg.tokens.accessToken });
      // The answer has to be for the account that was asked for, and for no other.
      if (num(auth.ctidTraderAccountId) !== this.accountId) {
        throw new CTraderError(`cTrader authorised account ${String(auth.ctidTraderAccountId)} instead of ${this.accountId}. NEONFX uses no account it did not choose.`, 'ACCOUNT_MISMATCH');
      }
      this.accountLabel = `${String(acc.brokerTitleShort ?? 'demo')} ${String(acc.traderLogin ?? this.accountId)}`;
      this.label = `cTrader demo · ${this.accountLabel}`;
      if (first) await this.loadSymbols();
      this.scheduleRefresh();
    } catch (e) {
      client.close();
      this.client = null;
      throw e;
    }
  }

  private async refreshTokens(): Promise<void> {
    const r = await this.conn().request(PT.REFRESH_TOKEN_REQ, { refreshToken: this.cfg.tokens.refreshToken });
    const accessToken = String(r.accessToken ?? '');
    const refreshToken = String(r.refreshToken ?? '');
    if (!accessToken || !refreshToken) throw new CTraderError('cTrader returned no new token', 'REFRESH_FAILED');
    const expiresIn = num(r.expiresIn);
    this.cfg.tokens = { accessToken, refreshToken, expiresAt: Date.now() + (Number.isFinite(expiresIn) ? expiresIn * 1000 : 30 * DAY) };
    this.cfg.saveTokens?.(this.cfg.tokens);
    this.log('cTrader access token refreshed');
  }

  /** Refresh the access token a few days before it expires, without dropping the connection. */
  private scheduleRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    // A session that is stopped or closed renews nothing: a new one plans its own (see connectAndAuth).
    if (this.halted) return;
    const exp = this.cfg.tokens.expiresAt || Date.now() + 27 * DAY;
    const due = Math.min(Math.max(exp - 3 * DAY - Date.now(), 60_000), 2 ** 31 - 1);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      // Also when it comes anyway: nothing is asked for in a session that was stopped or closed meanwhile.
      if (this.halted) return;
      this.refreshTokens()
        .then(() => this.client?.request(PT.ACCOUNT_AUTH_REQ, { ctidTraderAccountId: this.accountId, accessToken: this.cfg.tokens.accessToken }).catch(() => {}))
        .catch((e) => this.log(`cTrader token refresh failed: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => this.scheduleRefresh());
    }, due);
    this.refreshTimer.unref?.();
  }

  private async loadSymbols(): Promise<void> {
    const list = await this.conn().request(PT.SYMBOLS_LIST_REQ, { ctidTraderAccountId: this.accountId, includeArchivedSymbols: false });
    const found = new Map<string, number>();
    for (const s of (list.symbol as Record<string, unknown>[] | undefined) ?? []) {
      if (s.enabled === false) continue;
      const sym = normalizeBrokerSymbol(String(s.symbolName ?? ''));
      if (!sym) continue;
      const exact = String(s.symbolName ?? '').toUpperCase().replace(/[^A-Z]/g, '') === sym;
      if (!found.has(sym) || exact) found.set(sym, num(s.symbolId));
    }
    const missing = INSTRUMENTS.filter((i) => !found.has(i.symbol)).map((i) => i.symbol);
    if (missing.length) throw new CTraderError(`The broker does not offer: ${missing.join(', ')}`, 'MISSING_SYMBOLS');
    const ids = [...found.values()];
    const detail = await this.conn().request(PT.SYMBOL_BY_ID_REQ, { ctidTraderAccountId: this.accountId, symbolId: ids });
    const digitsById = new Map<number, number>();
    for (const s of (detail.symbol as Record<string, unknown>[] | undefined) ?? []) digitsById.set(num(s.symbolId), num(s.digits));
    for (const [symbol, symbolId] of found) {
      const inst = getInstrument(symbol);
      const d = digitsById.get(symbolId);
      this.symbols.set(symbolId, { symbol, symbolId, digits: Number.isFinite(d) && d! > 0 ? d! : inst.digits });
    }
  }

  private async bars(info: SymbolInfo, period: number, want: number, windowMs: number, maxRequests: number): Promise<Candle[]> {
    const byTime = new Map<number, Candle>();
    let to = Date.now();
    for (let i = 0; i < maxRequests && byTime.size < want; i++) {
      const from = to - windowMs;
      const r = await this.conn().history({ ctidTraderAccountId: this.accountId, symbolId: info.symbolId, period, fromTimestamp: from, toTimestamp: to });
      for (const b of (r.trendbar as Record<string, unknown>[] | undefined) ?? []) {
        const c = trendbarToCandle(b, info.digits);
        if (c) byTime.set(c.t, c);
      }
      to = from;
    }
    return [...byTime.values()].sort((a, b) => a.t - b.t).slice(-want);
  }

  /** Long hourly history per pair for strategy research; filled by loadResearch(). */
  readonly research: Record<string, Candle[]> = {};
  /** True once every pair has its research history. */
  researchReady = false;

  /**
   * Loads years of the broker's own hourly bars for the strategy lab (the live series keep
   * their shorter history, so start-up and the terminal stay fast). Safe to call again to
   * refresh: all pairs change at once when everything is in, and on an error the previous
   * research history of every pair stays in use.
   */
  async loadResearch(h1Bars = 18_000): Promise<number> {
    let min = Infinity;
    const next: Record<string, Candle[]> = {};
    for (const info of this.symbols.values()) {
      if (this.stopped) return 0;
      if (this.closedFor) throw new CTraderError(`the cTrader session is closed: ${this.closedFor}`, 'CLOSED');
      this.conn();
      const c = await this.bars(info, PERIOD.H1, h1Bars, 35 * DAY, Math.ceil(h1Bars / 500) + 8);
      if (c.length < 3000) throw new CTraderError(`cTrader returned only ${c.length} hourly bars of research history for ${info.symbol}`, 'SHORT_HISTORY');
      const problem = seriesProblem(c, 'H1', { maxHole: MAX_HOLE, maxMissing: MAX_MISSING, now: Date.now(), maxAge: MAX_HOLE, maxAhead: HOUR });
      if (problem) throw new CTraderError(`The research history of ${info.symbol} can't be used: ${problem}`, 'BAD_HISTORY');
      next[info.symbol] = c;
      min = Math.min(min, c.length);
    }
    Object.assign(this.research, next);
    this.researchReady = Object.keys(this.research).length === this.symbols.size;
    return this.researchReady ? min : 0;
  }

  private async loadHistory(h1: number, m1: number): Promise<void> {
    this.loadedAt = Date.now();
    for (const info of this.symbols.values()) {
      const hours = await this.bars(info, PERIOD.H1, h1, 35 * DAY, Math.ceil(h1 / 500) + 4);
      const minutes = await this.bars(info, PERIOD.M1, m1, 2 * DAY, 6);
      if (hours.length < 300) throw new CTraderError(`cTrader returned only ${hours.length} hourly bars for ${info.symbol}`, 'SHORT_HISTORY');
      // Only the part that signals look at: an old hole says nothing about the trades of now.
      const problem = seriesProblem(hours.slice(-RECENT), 'H1', { maxHole: MAX_HOLE, now: Date.now(), maxAge: MAX_HOLE, maxAhead: HOUR });
      if (problem) throw new CTraderError(`The price history of ${info.symbol} can't be used: ${problem}`, 'BAD_HISTORY');
      this.candles[info.symbol] = buildSeries(hours, minutes);
      // Seed a quote from the last close so the bot has a price before the first spot arrives.
      const last = hours[hours.length - 1];
      const inst = getInstrument(info.symbol);
      if (last && !this.quotes[info.symbol]) {
        const half = (inst.spread * inst.pip) / 2;
        this.quotes[info.symbol] = { symbol: info.symbol, bid: last.c - half, ask: last.c + half, mid: last.c, spread: inst.spread, t: last.t };
      }
    }
  }

  /**
   * Fetches the bars since the prices stopped, for every pair, and only then puts them in place.
   * Throws when that fails: then the hole stays known, and trading waits.
   */
  private repair(): Promise<void> {
    this.repairing ??= this.fetchMissed().finally(() => (this.repairing = null));
    return this.repairing;
  }

  private async fetchMissed(): Promise<void> {
    if (!this.missedFrom) return;
    const fixed: { symbol: string; hours: Candle[]; minutes: Candle[]; at: number }[] = [];
    let started: number;
    do {
      started = Date.now();
      fixed.length = 0;
      for (const info of this.symbols.values()) {
        // The bar in which the prices stopped was cut short, so it is fetched as well.
        const joint = jointOf(this.candles[info.symbol].H1, this.missedFrom);
        const want = Math.ceil((Date.now() - joint.from) / HOUR) + 1;
        const at = Date.now();
        const bars = await this.bars(info, PERIOD.H1, want, Math.min(35 * DAY, want * HOUR), Math.ceil(want / 840));
        const hours = bars.filter((c) => c.t >= joint.from);
        if (!joinsUp(hours, joint)) {
          throw new CTraderError(`the ${info.symbol} bars from cTrader do not join up with those in use, which end at ${new Date(joint.last).toISOString()}`, 'MISSING_BARS');
        }
        fixed.push({ symbol: info.symbol, hours, minutes: await this.bars(info, PERIOD.M1, this.cfg.m1Bars ?? 1440, 2 * DAY, 6), at });
      }
      // When an hour ended meanwhile, some of its bars were fetched before they were complete.
    } while (bucketStart(Date.now(), 'H1') !== bucketStart(started, 'H1'));
    this.conn();
    for (const x of fixed) this.candles[x.symbol] = repairSeries(this.candles[x.symbol], x.hours, x.minutes, (this.seen.get(x.symbol) ?? 0) > x.at);
    this.log(`cTrader: the bars missed since ${new Date(this.missedFrom).toISOString()} are in`);
    this.missedFrom = 0;
    this.loadedAt = started;
  }

  /** The bars in use are complete up to this moment. */
  private completeTo(): number {
    return Math.max(this.lastSpot, this.loadedAt);
  }

  private async subscribe(): Promise<void> {
    await this.conn().request(PT.SUBSCRIBE_SPOTS_REQ, {
      ctidTraderAccountId: this.accountId,
      symbolId: [...this.symbols.keys()],
      subscribeToSpotTimestamp: true,
    });
  }

  private onEvent(type: number, p: Record<string, unknown>): void {
    if (type === PT.SPOT_EVENT) this.onSpot(p);
    else if (type === PT.TOKEN_INVALIDATED_EVENT) {
      this.error = `cTrader token invalidated: ${String(p.reason ?? '')}`;
      this.log(this.error);
      this.client?.close();
      this.onDisconnect('token invalidated');
    } else if (type === PT.CLIENT_DISCONNECT_EVENT) {
      this.log(`cTrader disconnected the bot: ${String(p.reason ?? '')}`);
    }
  }

  /** Applies a spot event: bid/ask are optional and only sent when they change. */
  onSpot(p: Record<string, unknown>): void {
    const info = this.symbols.get(num(p.symbolId));
    if (!info) return;
    const inst = getInstrument(info.symbol);
    const prev = this.quotes[info.symbol];
    const f = 10 ** info.digits;
    const px = (v: unknown) => Math.round((num(v) / PRICE_SCALE) * f) / f;
    const bid = p.bid !== undefined ? px(p.bid) : prev?.bid;
    const ask = p.ask !== undefined ? px(p.ask) : prev?.ask;
    if (!(bid && bid > 0) || !(ask && ask >= bid)) return;
    const ts = num(p.timestamp);
    const t = Number.isFinite(ts) && ts > 0 ? ts : Date.now();
    this.quotes[info.symbol] = { symbol: info.symbol, bid, ask, mid: (bid + ask) / 2, spread: Math.round(((ask - bid) / inst.pip) * 10) / 10, t };
    if (bid !== prev?.bid) addPrice(this.candles[info.symbol], t, bid, 1);
    const now = Date.now();
    // No prices for so long that trading was paused: bars may be missing, also when the connection stayed.
    if (now - this.completeTo() >= STALE && !this.missedFrom) {
      this.missedFrom = this.completeTo();
      this.repair().catch((e) => this.repairFailed(e));
    }
    this.time = now;
    this.lastSpot = now;
    this.seen.set(info.symbol, now);
    this.fresh = true;
    if (this.error) {
      this.log('cTrader prices are flowing again');
      this.error = '';
    }
  }

  /** Bars are still missing: connect again, which fetches them before any price comes in. */
  private repairFailed(e: unknown): void {
    if (this.halted || this.connecting || !this.client) return;
    this.log(`cTrader: the missed bars could not be fetched (${e instanceof Error ? e.message : String(e)})`);
    this.drop();
    this.onDisconnect('missed bars not fetched');
  }

  private drop(): void {
    this.client?.close();
    this.client = null;
  }

  private onDisconnect(reason: string): void {
    this.client = null;
    if (!this.missedFrom) this.missedFrom = this.completeTo();
    // One attempt at a time: one that is under way fails by itself and then comes back here.
    // A session that is stopped or closed never connects again by itself (see pause).
    if (this.halted || this.connecting || this.retry) return;
    if (!this.error) this.error = `cTrader ${reason}`;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 5 * MIN);
    this.log(`cTrader ${reason}; reconnecting in ${Math.round(delay / 1000)}s. Trading pauses until prices return`);
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.reconnect();
    }, delay);
    this.retry.unref?.();
  }

  /** Connects again and fetches the missed bars before any new price is asked for. */
  private async reconnect(): Promise<void> {
    if (this.halted || this.client || this.connecting) return;
    this.connecting = true;
    let failed = '';
    try {
      await this.connectAndAuth(false);
      await this.repair();
      await this.subscribe();
      this.conn();
      this.reconnectDelay = 2_000;
      this.error = '';
      this.log('cTrader reconnected');
    } catch (e) {
      failed = e instanceof Error ? e.message : String(e);
      this.drop();
    }
    this.connecting = false;
    if (this.stopped) this.stop();
    // Closed meanwhile (see pause): its reason stays, and it is not tried again by itself.
    else if (failed && !this.closedFor) {
      this.error = failed;
      this.onDisconnect('reconnect failed');
    }
  }

  quote(symbol: string): Quote | undefined {
    return this.quotes[symbol];
  }

  readonly mid: MidLookup = (symbol) => this.quotes[symbol]?.mid;

  series(symbol: string, tf: Timeframe): Candle[] {
    return this.candles[symbol][tf];
  }

  /** Connected and signed in, with nothing left to do before prices can come in. */
  get online(): boolean {
    return this.client !== null && !this.connecting;
  }

  get lastPrice(): number {
    return this.lastSpot;
  }

  /** A price was seen in the last 2 minutes. */
  private isFresh(): boolean {
    return Date.now() - this.lastSpot < STALE;
  }

  /** Trading allowed only while connected, during FX hours, with complete bars and a price seen in the last 2 minutes. */
  isOpen(): boolean {
    return this.online && !this.missedFrom && this.isFresh() && isFxOpen(Date.now());
  }

  closedReason(): string | null {
    return brokerClosedReason('cTrader', { connected: this.online, repairing: this.missedFrom > 0, fresh: this.isFresh() });
  }

  /** Calls onStep once when new prices arrived since the last call. */
  advanceTo(_now: number, onStep?: () => void): void {
    if (!this.fresh) return;
    this.fresh = false;
    onStep?.();
  }

  /** Stopped or closed: nothing is sent, renewed or connected (see pause). */
  private get halted(): boolean {
    return this.stopped || this.closedFor !== '';
  }

  /** Closed by pause, until resume. */
  get suspended(): boolean {
    return this.closedFor !== '' && !this.stopped;
  }

  /**
   * Closes the session at once, until resume: the connection, a reconnect that is planned or under
   * way, the renewal of the tokens that is planned, and what was asked and not answered yet (a load
   * of history too). From now on nothing is sent and nothing is connected, also not by what was
   * planned before: each of those asks first (see why). The prices it had stay, but count as old:
   * the bars missed meanwhile are fetched by the next session before any new price is used.
   */
  pause(why: string): void {
    if (this.halted) return;
    this.closedFor = why;
    this.epoch++;
    this.error = `cTrader session closed: ${why}`;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    if (!this.missedFrom) this.missedFrom = this.completeTo();
    this.drop();
    this.log(`cTrader session closed: ${why}. Nothing is sent to cTrader until a new session is made, once this bot can show again that it owns its data folder`);
  }

  /**
   * After pause, once the bot has shown again that it owns its data folder: a new session, made as
   * after a lost connection (see reconnect). Nothing of the old one is used again; each message of
   * the new one asks `may` again.
   */
  resume(): void {
    if (!this.suspended) return;
    this.closedFor = '';
    this.error = '';
    this.reconnectDelay = 2_000;
    this.onDisconnect('session was closed while this bot could not show that it owns its data folder');
  }

  stop(): void {
    this.stopped = true;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.drop();
  }
}


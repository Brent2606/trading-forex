/**
 * Prices from OANDA's v20 REST API for the 24/7 bot (PRACTICE accounts only).
 *
 *   NEONFX_OANDA_TOKEN     personal access token of a practice account (required)
 *   NEONFX_OANDA_ACCOUNT   account id (optional: the first account of the token is used)
 *
 * With a token the bot uses OANDA's real prices and candle history instead of the
 * simulator. Real-money accounts are deliberately not supported.
 *
 * Nothing is ever sent to OANDA but a question for data: no order, no close and no other stop,
 * not even on a practice account. There is no code here that could do it, so no setting can
 * turn it on. All trading happens in the paper account.
 */
import type { Candle, Timeframe } from '../src/core/candles';
import { getInstrument, INSTRUMENTS } from '../src/core/instruments';
import type { MidLookup, Quote } from '../src/core/rates';
import { isFxOpen } from '../src/core/time';
import { addPrice, buildSeries, joinsUp, jointOf, repairSeries, type PairSeries } from './bars';
import { brokerClosedReason, type BotMarket } from './feed';

export const OANDA_PRACTICE = 'https://api-fxpractice.oanda.com';
const OANDA_LIVE_HOSTS = ['api-fxtrade.oanda.com', 'stream-fxtrade.oanda.com'];

export const toOanda = (symbol: string) => `${symbol.slice(0, 3)}_${symbol.slice(3)}`;
export const fromOanda = (instrument: string) => instrument.replace('_', '');

/** Practice API, or a local URL for testing. Live endpoints are refused. */
export function resolveBaseUrl(override?: string): string {
  if (!override) return OANDA_PRACTICE;
  const u = new URL(override);
  if (OANDA_LIVE_HOSTS.includes(u.hostname)) {
    throw new Error('Real-money OANDA accounts are not supported by NEONFX. Use a practice (demo) account.');
  }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (!local && u.origin !== OANDA_PRACTICE) throw new Error(`NEONFX_OANDA_URL must be ${OANDA_PRACTICE} (or a local test server)`);
  return u.origin;
}

export class OandaError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const unixMs = (t: string) => Math.round(parseFloat(t) * 1000);

/** Reads from OANDA, and can do nothing else: see get. */
export class OandaClient {
  constructor(
    private readonly base: string,
    private readonly token: string,
  ) {}

  /**
   * The only way in which anything goes to OANDA. It always asks (GET), and never has a body:
   * everything that changes an account there takes another method.
   */
  private async get<T>(path: string): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15_000);
    try {
      const res = await fetch(this.base + path, {
        method: 'GET',
        signal: ctrl.signal,
        headers: {
          authorization: `Bearer ${this.token}`,
          'accept-datetime-format': 'UNIX',
        },
      });
      const text = await res.text();
      const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (!res.ok) {
        const msg = typeof data.errorMessage === 'string' ? data.errorMessage : `HTTP ${res.status}`;
        throw new OandaError(res.status === 401 ? `OANDA rejected the token (${msg})` : `OANDA: ${msg}`, res.status);
      }
      return data as T;
    } catch (e) {
      if (e instanceof OandaError) throw e;
      throw new OandaError(`Cannot reach OANDA: ${e instanceof Error ? e.message : String(e)}`, 0);
    } finally {
      clearTimeout(timer);
    }
  }

  async firstAccount(): Promise<string> {
    const r = await this.get<{ accounts?: { id: string }[] }>('/v3/accounts');
    const id = r.accounts?.[0]?.id;
    if (!id) throw new OandaError('This token has no OANDA accounts', 404);
    return id;
  }

  pricing(account: string, instruments: string[]) {
    return this.get<{
      prices: { instrument: string; time: string; tradeable?: boolean; status?: string; bids: { price: string }[]; asks: { price: string }[] }[];
    }>(`/v3/accounts/${account}/pricing?instruments=${instruments.join(',')}`);
  }

  async candles(instrument: string, granularity: 'M1' | 'H1', count: number): Promise<Candle[]> {
    const r = await this.get<{ candles: { complete: boolean; volume: number; time: string; bid?: { o: string; h: string; l: string; c: string } }[] }>(
      `/v3/instruments/${instrument}/candles?granularity=${granularity}&count=${count}&price=B`,
    );
    return (r.candles ?? [])
      .filter((c) => c.bid)
      .map((c) => ({ t: unixMs(c.time), o: +c.bid!.o, h: +c.bid!.h, l: +c.bid!.l, c: +c.bid!.c, v: c.volume ?? 0 }));
  }
}

// ---------------------------------------------------------------------------
// Real-price market: OANDA quotes and candles behind the simulator's interface.
// ---------------------------------------------------------------------------

/** After this long without an answer the bars may miss prices: they are fetched again. */
const MISSED = 60_000;
/** Time between attempts to fetch them. */
const REPAIR_EVERY = 60_000;

export class OandaMarket implements BotMarket {
  readonly label = 'OANDA practice · real prices';
  readonly real = true;
  time = Date.now();
  error = '';
  readonly candles: Record<string, PairSeries> = {};
  private readonly quotes: Record<string, Quote> = {};
  private tradeable = false;
  private lastOk = 0;
  private fresh = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private failures = 0;
  /** When the prices stopped, while the bars since then are still to be fetched (0 = none are). */
  private missedFrom = 0;
  private repairing = false;
  private nextRepair = 0;

  private constructor(
    private readonly client: OandaClient,
    private readonly account: string,
    private readonly log: (m: string) => void,
    private readonly m1Bars: number,
  ) {}

  /** Loads ~5000 hourly and 1440 minute bars per pair, then the current prices. */
  static async create(client: OandaClient, account: string, log: (m: string) => void, h1 = 5000, m1 = 1440): Promise<OandaMarket> {
    const m = new OandaMarket(client, account, log, m1);
    for (const inst of INSTRUMENTS) {
      const hours = await client.candles(toOanda(inst.symbol), 'H1', h1);
      const minutes = await client.candles(toOanda(inst.symbol), 'M1', m1);
      if (hours.length < 300) throw new OandaError(`OANDA returned only ${hours.length} hourly bars for ${inst.symbol}`, 0);
      m.candles[inst.symbol] = buildSeries(hours, minutes);
    }
    await m.poll();
    if (!Object.keys(m.quotes).length) throw new OandaError(m.error || 'No prices from OANDA', 0);
    return m;
  }

  quote(symbol: string): Quote | undefined {
    return this.quotes[symbol];
  }

  readonly mid: MidLookup = (symbol) => this.quotes[symbol]?.mid;

  series(symbol: string, tf: Timeframe): Candle[] {
    return this.candles[symbol][tf];
  }

  get lastPrice(): number {
    return this.lastOk;
  }

  /** OANDA answered in the last 15 seconds. */
  get online(): boolean {
    return Date.now() - this.lastOk < 15_000;
  }

  /** Trading allowed only on fresh, tradeable prices and complete bars during market hours. */
  isOpen(): boolean {
    return this.tradeable && this.online && !this.missedFrom && isFxOpen(Date.now());
  }

  closedReason(): string | null {
    return brokerClosedReason('OANDA', { connected: this.online, repairing: this.missedFrom > 0, fresh: this.tradeable });
  }

  /**
   * Fetches the bars since the prices stopped, for every pair, and only then puts them in place.
   * When that fails the hole stays known, trading waits, and it is tried again.
   */
  private async repair(): Promise<void> {
    if (this.repairing || Date.now() < this.nextRepair) return;
    this.repairing = true;
    this.nextRepair = Date.now() + REPAIR_EVERY;
    try {
      const fixed: { symbol: string; hours: Candle[]; minutes: Candle[] }[] = [];
      for (const { symbol } of INSTRUMENTS) {
        const joint = jointOf(this.candles[symbol].H1, this.missedFrom);
        const count = Math.min(5000, Math.ceil((Date.now() - joint.from) / 3_600_000) + 1);
        const hours = (await this.client.candles(toOanda(symbol), 'H1', count)).filter((c) => c.t >= joint.from);
        if (!joinsUp(hours, joint)) throw new OandaError(`the ${symbol} bars do not join up with those in use, which end at ${new Date(joint.last).toISOString()}`, 0);
        fixed.push({ symbol, hours, minutes: await this.client.candles(toOanda(symbol), 'M1', this.m1Bars) });
      }
      // Prices are asked for every second, so those in use are newer than the bars.
      for (const x of fixed) this.candles[x.symbol] = repairSeries(this.candles[x.symbol], x.hours, x.minutes, true);
      this.log(`OANDA: the bars missed since ${new Date(this.missedFrom).toISOString()} are in`);
      this.missedFrom = 0;
    } catch (e) {
      this.log(`OANDA: the missed bars could not be fetched (${e instanceof Error ? e.message : String(e)}); trying again in a minute`);
    } finally {
      this.repairing = false;
    }
  }

  start(intervalMs = 1000): void {
    this.timer ??= setInterval(() => void this.poll(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Calls onStep once when new prices arrived since the last call. */
  advanceTo(_now: number, onStep?: () => void): void {
    if (!this.fresh) return;
    this.fresh = false;
    onStep?.();
  }

  async poll(): Promise<void> {
    try {
      const r = await this.client.pricing(
        this.account,
        INSTRUMENTS.map((i) => toOanda(i.symbol)),
      );
      let tradeable = false;
      for (const p of r.prices ?? []) {
        const symbol = fromOanda(p.instrument);
        const inst = getInstrument(symbol);
        const bid = Number(p.bids?.[0]?.price);
        const ask = Number(p.asks?.[0]?.price);
        if (!(bid > 0) || !(ask >= bid)) continue;
        const t = unixMs(p.time);
        tradeable ||= p.tradeable ?? p.status === 'tradeable';
        const prev = this.quotes[symbol];
        this.quotes[symbol] = { symbol, bid, ask, mid: (bid + ask) / 2, spread: Math.round(((ask - bid) / inst.pip) * 10) / 10, t };
        if (!prev || prev.t !== t) {
          addPrice(this.candles[symbol], t, bid, prev && prev.bid !== bid ? 1 : 0);
        }
      }
      this.tradeable = tradeable;
      this.time = Date.now();
      if (this.lastOk && this.time - this.lastOk >= MISSED && !this.missedFrom) {
        this.missedFrom = this.lastOk;
        this.nextRepair = 0;
      }
      this.lastOk = this.time;
      if (this.missedFrom) void this.repair();
      this.fresh = true;
      if (this.failures > 2) this.log('OANDA prices are flowing again');
      this.failures = 0;
      this.error = '';
    } catch (e) {
      this.failures++;
      this.error = e instanceof Error ? e.message : String(e);
      if (this.failures === 3) this.log(`OANDA price feed failing: ${this.error}. Trading pauses until prices return`);
    }
  }
}

import type { Candle, Timeframe } from '../src/core/candles';
import type { MidLookup, Quote } from '../src/core/rates';
import { isFxOpen } from '../src/core/time';

const MIN = 60_000;

/** What the bot needs from a price source: the simulator, OANDA or cTrader. */
export interface BotMarket {
  readonly time: number;
  readonly label: string;
  readonly real: boolean;
  /** When the last price came in (UTC ms), 0 when there was none yet. */
  readonly lastPrice: number;
  quote(symbol: string): Quote | undefined;
  mid: MidLookup;
  series(symbol: string, tf: Timeframe): Candle[];
  isOpen(): boolean;
  /** Why trading is not possible now, or null when the market is open or simply closed. */
  closedReason?(): string | null;
  advanceTo(now: number, onStep?: () => void): void;
}

/**
 * The bot's one price source. Everything asks this object, so what is behind it can come later.
 *
 * With a broker configured there is nothing behind it until the broker is connected. The bot is
 * paused then: no prices, no trades, and open positions wait. It never falls back to the
 * simulator, because made-up prices would open and close trades in the account that is
 * otherwise traded on the broker's prices.
 */
export class PriceFeed implements BotMarket {
  private source: BotMarket | null = null;
  /** What the bot waits for while there is no source. */
  waitingFor = '';

  use(source: BotMarket): void {
    this.source = source;
    this.waitingFor = '';
  }

  get ready(): boolean {
    return this.source !== null;
  }

  get time(): number {
    return this.source?.time ?? Date.now();
  }

  get label(): string {
    return this.source?.label ?? `PAUSED · waiting for ${this.waitingFor}`;
  }

  /** Real prices come in: false while there are none. */
  get real(): boolean {
    return this.source?.real ?? false;
  }

  get lastPrice(): number {
    return this.source?.lastPrice ?? 0;
  }

  quote(symbol: string): Quote | undefined {
    return this.source?.quote(symbol);
  }

  readonly mid: MidLookup = (symbol) => this.source?.mid(symbol);

  series(symbol: string, tf: Timeframe): Candle[] {
    return this.source?.series(symbol, tf) ?? [];
  }

  isOpen(): boolean {
    return this.source?.isOpen() ?? false;
  }

  closedReason(): string | null {
    if (!this.source) return `The bot is paused: it waits for ${this.waitingFor}`;
    return this.source.closedReason?.() ?? null;
  }

  advanceTo(now: number, onStep?: () => void): void {
    this.source?.advanceTo(now, onStep);
  }
}

/** Why a broker's prices can't be traded on now, or null when they can or the market is simply closed. */
export function brokerClosedReason(broker: string, s: { connected: boolean; repairing: boolean; fresh: boolean }): string | null {
  if (!isFxOpen(Date.now())) return null;
  if (!s.connected) return `No connection with ${broker}: trading waits until prices return`;
  if (s.repairing) return `The prices missed from ${broker} are being fetched: trading waits until they are in`;
  return s.fresh ? null : `No new prices from ${broker}: trading waits until they return`;
}

/** Time before each next attempt to connect; the last one repeats. */
export const RETRY_AFTER: readonly number[] = [1, 2, 5, 10, 15].map((m) => m * MIN);

/**
 * Connects to the broker, and keeps trying until that works: one attempt at a time, each one
 * after a longer wait, and none after it has worked.
 */
export class BrokerLink<T extends object> {
  attempts = 0;
  /** Why the last attempt failed ('' when it did not), and when the next one is (0 = none planned). */
  error = '';
  nextTry = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private busy = false;
  private done = false;

  constructor(
    private readonly connect: () => Promise<T>,
    /** Called after each failed attempt that will be followed by another one. */
    private readonly onFail: (error: string, waitMs: number, attempts: number) => void = () => {},
    private readonly waits: readonly number[] = RETRY_AFTER,
  ) {}

  /** One attempt: the connection, or null when it failed (see `error`) or when there is nothing left to do. */
  async attempt(): Promise<T | null> {
    if (this.busy || this.done) return null;
    this.busy = true;
    this.attempts++;
    this.nextTry = 0;
    try {
      const connected = await this.connect();
      if (this.done) return null;
      this.done = true;
      this.error = '';
      return connected;
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      return null;
    } finally {
      this.busy = false;
    }
  }

  /** Keeps trying in the background, and hands over the connection once. */
  keepTrying(connected: (c: T) => void): void {
    if (this.timer || this.done) return;
    const wait = this.waits[Math.min(Math.max(this.attempts, 1), this.waits.length) - 1];
    this.nextTry = Date.now() + wait;
    this.onFail(this.error, wait, this.attempts);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.attempt().then((c) => (c ? connected(c) : this.keepTrying(connected)));
    }, wait);
  }

  stop(): void {
    this.done = true;
    this.nextTry = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/**
 * Time before the research history is asked for again after `failures` failures in a row. A
 * load takes hundreds of requests, so each failure doubles the wait, up to four hours. Without
 * a connection nothing is asked at all, so then it stays at 15 minutes.
 */
export function researchRetry(failures: number, connected: boolean): number {
  return connected ? Math.min(15 * 2 ** Math.max(0, failures - 1), 240) * MIN : 15 * MIN;
}

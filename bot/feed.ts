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

type Settings = Readonly<Record<string, string | undefined>>;

/** Where the bot gets its prices. */
export type PriceChoice = { from: 'broker'; brokers: ('OANDA' | 'cTrader')[] } | { from: 'simulator' } | { from: 'nowhere' };

/** The simulator has to be allowed in so many words. Anything else, and nothing at all, means no. */
export function simulatorAllowed(env: Settings): boolean {
  return /^(1|on|true|yes)$/i.test(env.NEONFX_SIMULATOR ?? '');
}

/**
 * Chooses where the prices come from. Made-up prices would open and close trades in an account
 * that was traded on the prices of a broker, so they need two things: the simulator is allowed,
 * and nothing says that there should be a broker. One broker setting is enough to say so, also
 * when the others are missing, and so are cTrader's tokens in the data folder (`storedTokens`):
 * they are left there by an earlier connection.
 */
export function choosePrices(env: Settings, storedTokens: boolean): PriceChoice {
  const has = (...names: string[]) => names.some((n) => !!env[n]);
  const oanda = has('NEONFX_OANDA_TOKEN');
  const ctrader = has('NEONFX_CTRADER_CLIENT_ID', 'NEONFX_CTRADER_CLIENT_SECRET');
  if (oanda || ctrader) return { from: 'broker', brokers: [...(oanda ? (['OANDA'] as const) : []), ...(ctrader ? (['cTrader'] as const) : [])] };
  // Not enough to connect with. The attempt says what is missing, and the bot waits.
  if (storedTokens || has('NEONFX_CTRADER_ACCESS_TOKEN', 'NEONFX_CTRADER_REFRESH_TOKEN', 'NEONFX_CTRADER_ACCOUNT', 'NEONFX_CTRADER_URL')) return { from: 'broker', brokers: ['cTrader'] };
  if (has('NEONFX_OANDA_ACCOUNT', 'NEONFX_OANDA_URL')) return { from: 'broker', brokers: ['OANDA'] };
  return { from: simulatorAllowed(env) ? 'simulator' : 'nowhere' };
}

/** Why there are no prices without a broker and without the simulator. */
export const NO_BROKER = 'The bot is paused: no broker is set up. Set one up, or allow made-up prices with NEONFX_SIMULATOR=on';

/** Why there are no prices while the owner has to choose a saved account, with everything that goes with it (see StateFile). */
export const ON_HOLD = 'The bot is paused: it is not clear which saved account is the right one, so it waits for its owner';
/** Why it is paused when another bot uses the same data folder (see StateFile.own). */
export const ANOTHER_BOT = 'The bot is paused: another NEONFX bot uses this data folder, so this one does nothing until it is started again';
/** Why it is paused when another bot has taken the data folder over from this one, while it ran (see StateFile.owner). */
export const TAKEN_OVER = 'The bot is paused: another NEONFX bot has taken over this data folder, so this one does nothing any more: stop it';
/** Why nothing is done for a moment when the data folder does not answer (see StateFile.doubt). */
export const IN_DOUBT = "Trading waits: this bot can't check now that it still owns its data folder";
/** Why it is paused when it could not find out at the start whether it may use the data folder (see StateFile.own). */
export const CANT_CLAIM = "The bot is paused: it can't check that it may use this data folder, so it does nothing until it is started again";

/**
 * The bot's one price source. Everything asks this object, so what is behind it can come later.
 *
 * Until something is, the bot is paused: no prices, no trades, and open positions wait. With a
 * broker that lasts until it is connected. Without one it lasts until the bot is started with
 * other settings (see choosePrices). It never falls back on the simulator by itself. On hold it
 * has no prices at all, also when there were prices before, because they would open and close
 * trades in an account that may be the wrong one.
 */
export class PriceFeed implements BotMarket {
  private connected: BotMarket | null = null;
  /** The broker that the bot waits for while there is no source ('' when none is set up). */
  waitingFor = '';
  /** The owner has to choose an account first: until the bot is started again, no source is used. */
  hold = false;
  /** Why, for the owner. */
  holdReason = ON_HOLD;
  /**
   * Not '' while it is not known that this bot still owns its data folder (see StateFile.doubt):
   * nothing is done then, so the market does not count as open, and that is the reason.
   */
  doubt = '';

  use(source: BotMarket): void {
    this.connected = source;
    this.waitingFor = '';
  }

  private get source(): BotMarket | null {
    return this.hold ? null : this.connected;
  }

  get ready(): boolean {
    return this.source !== null;
  }

  get time(): number {
    return this.source?.time ?? Date.now();
  }

  get label(): string {
    if (this.hold) return 'PAUSED · waiting for its owner';
    return this.source?.label ?? (this.waitingFor ? `PAUSED · waiting for ${this.waitingFor}` : 'PAUSED · no broker is set up');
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
    return !this.doubt && (this.source?.isOpen() ?? false);
  }

  closedReason(): string | null {
    if (this.hold) return this.holdReason;
    if (this.doubt) return IN_DOUBT;
    if (!this.source) return this.waitingFor ? `The bot is paused: it waits for ${this.waitingFor}` : NO_BROKER;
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
    /** Closes a connection that came in after the link was stopped: nobody gets it, so nothing of it may stay open. */
    private readonly drop: (c: T) => void = () => {},
  ) {}

  /** One attempt: the connection, or null when it failed (see `error`) or when there is nothing left to do. */
  async attempt(): Promise<T | null> {
    if (this.busy || this.done) return null;
    this.busy = true;
    this.attempts++;
    this.nextTry = 0;
    try {
      const connected = await this.connect();
      if (this.done) {
        this.drop(connected);
        return null;
      }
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

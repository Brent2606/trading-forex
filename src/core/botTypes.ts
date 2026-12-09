import type { AccountState, GuardSettings, OpenRisk, OrderRequest } from './account';
import type { LastDecision } from './autopilot';
import type { Evidence } from './evidence';
import type { TradeNote } from './explain';
import type { HealthItem, HealthState } from './health';
import type { Quote } from './rates';
import type { RecentResults } from './recentResults';
import type { RecentCloses } from './recentCloses';
import type { SignalLogSummary } from './signalLog';

/** A candle as a compact array: [time, open, high, low, close, volume]. */
export type CandleRow = [number, number, number, number, number, number];

/** GET /api/market: everything the terminal needs to draw the bot's market once at start-up. */
export interface MarketDump {
  time: number;
  label: string;
  real: boolean;
  open: boolean;
  /** Why trading is not possible, when the market is not simply closed (missing in older bots). */
  closed?: string | null;
  quotes: Quote[];
  /** Hourly and minute history per pair; the terminal aggregates the other timeframes. */
  candles: Record<string, { H1: CandleRow[]; M1: CandleRow[] }>;
}

/** GET /api/live?h=<history length the terminal has>: prices and the bot's account, polled every second. */
export interface LiveDump {
  time: number;
  label: string;
  real: boolean;
  open: boolean;
  /** Why trading is not possible, when the market is not simply closed (missing in older bots). */
  closed?: string | null;
  quotes: Quote[];
  /** The bot's account; `history` holds only the trades after index `historyFrom`. */
  state: AccountState;
  historyFrom: number;
  /** Ids of positions the autopilot opened. */
  owned: number[];
  /** Changes when a trade note was added: fetch /api/notes again. */
  notesRev: number;
}

/** GET /api/notes: why each autopilot trade was taken, by position id. */
export interface NotesDump {
  rev: number;
  notes: Record<string, TradeNote>;
  /** Status of each strategy (deployment id): probation, active, benched or retired. */
  status: Record<string, string>;
}

/** POST /api/engine: the terminal's manual actions on the bot's account. */
export type EngineOp =
  | { op: 'submit'; req: OrderRequest }
  | { op: 'close'; id: number; units?: number }
  | { op: 'closeIds'; ids: number[] }
  | { op: 'modify'; id: number; changes: { sl?: number | null; tp?: number | null; trailPips?: number | null } }
  | { op: 'breakEven'; id: number }
  | { op: 'reverse'; id: number }
  | { op: 'cancelOrder'; id: number }
  | { op: 'config'; guard: GuardSettings; leverage: number; commissionPerLot: number };

export type EngineOpResult = { ok: true } | { ok: false; error: string };

/** The JSON the 24/7 bot serves at /api/status (shared by the bot and the terminal). */
export interface BotStatus {
  time: string;
  uptimeSec: number;
  feed: string;
  marketOpen: boolean;
  /** Why trading is not possible, when the market is not simply closed. */
  closedReason?: string | null;
  /** When the last price came in (UTC ms, 0 = none yet). */
  lastPrice?: number;
  /** What the bot checks about itself, and the worst of it (missing in older bots, and so not known). */
  health?: { state: HealthState; items: HealthItem[] };
  /** What is lost when every open position is stopped out now. */
  risk?: OpenRisk;
  equityHistory: [number, number][];
  account: {
    balance: number;
    equity: number;
    floating: number;
    margin: number;
    freeMargin: number;
    marginLevel: number | null;
    dayPnl: number;
    dayPnlPct: number;
    trades: number;
  };
  positions: { id: number; symbol: string; side: 'buy' | 'sell'; lots: number; entry: number; sl: number | null; tp: number | null; pl: number; autopilot: boolean }[];
  recentTrades: { closeTime: number; symbol: string; side: 'buy' | 'sell'; lots: number; net: number; r: number | null; reason: string }[];
  /** Closed trades of the whole paper account in the last seven days; missing from an older bot. */
  closes7d?: RecentCloses;
  autopilot: {
    enabled: boolean;
    mode: string;
    timeframe: string;
    deployments: {
      strategy: string;
      status: string;
      note: string;
      liveTrades: number;
      avgR: number;
      net: number;
      riskPct: number;
      /** Three separate things: the average R per trade that history promised when it was chosen, ... */
      expectedR?: number;
      /** ... what a backtest with the prices and costs of now says (null while there is none), ... */
      backtestR?: number | null;
      /** ... and, above, what the paper trades show: `avgR` over `liveTrades`. */
      /** The last signal judged for an entry in this run (null: none yet; missing: a bot from before this field). */
      lastDecision?: LastDecision | null;
      /** Closed paper trades of the last seven days, from the journal (missing: a bot from before this field). */
      last7d?: RecentResults;
    }[];
    /**
     * `check`: the last check against history (missing when there was none on known data).
     * `precautionUntil`: it blocks trades only as a precaution, until this time at most (null: it does not).
     */
    lessons: { lesson: string; status: string; detail: string; check?: { at: number; result: string; current: boolean }; precautionUntil?: number | null }[];
    counters: Record<string, number>;
    /** Benched on their own results: they don't come back. */
    benched?: number;
    lastSwap?: { at: number; out: string; in: string; note: string } | null;
    /** The last time the autopilot looked for a swap, and what came of it. */
    swapLook?: { at: number; swapped: boolean; reason: string } | null;
    /** Every judged signal kept per strategy, summarized (missing: a bot from before this field). */
    signalLog?: SignalLogSummary;
  };
  lab: {
    running: boolean;
    data: string;
    generation: number;
    tested: number;
    perMinute: number;
    /** Identity of the prices the lab works on, and the start of their newest closed bar (UTC ms). */
    dataId?: string;
    lastBar?: number;
    /** True while the prices only stand in for the broker's long history. */
    provisional?: boolean;
    /** Rules still waiting for a new score after a change of prices. */
    retest?: number;
    /**
     * Rules on the leaderboard that passed the checks on the validation data, and those that also
     * passed the extra check. Missing while no score may decide anything.
     */
    validated?: number;
    robust?: number;
    /** What the results say after so many tries (see evidenceOf). */
    evidence?: Evidence;
    /** `why`: why it does not trade ('' when it does). `holdoutT`: its t-value on the last part of the data. */
    best: { strategy: string; score: number; trainR: number; validR: number; holdoutR: number; pairsPositive: string; robust: boolean; holdoutT?: number; why?: string }[];
  };
  broker: { connected: boolean; label: string; mirror: boolean; nav: number | null; openTrades: number; error: string } | null;
  log: string[];
  /** Plain-language summary for the bot's own dashboard (optional for older bots). */
  summary?: {
    startBalance: number;
    totalNet: number;
    wins: number;
    losses: number;
    /** True when auto-trading cannot be switched off from a browser. */
    autoLocked: boolean;
    /** Risk guard locked trading for the rest of the day. */
    dayLocked: boolean;
    dayLockReason: string;
    /** Next moment (UTC ms) the autopilot evaluates closed bars. */
    nextDecision: number;
    /** When the FX market reopens (UTC ms), or null while it is open. */
    marketOpensAt: number | null;
    realPrices: boolean;
    labData: string;
  };
}

export interface BotControl {
  auto?: boolean;
  lab?: boolean;
}

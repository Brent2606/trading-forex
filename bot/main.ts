/**
 * NEONFX 24/7 BOT
 *
 * Headless version of the terminal for an always-on machine (VPS, home server, Raspberry Pi).
 * It runs the paper account, the autopilot and the strategy lab continuously on the prices of a
 * demo broker, saves its state to disk, and serves a read-only status page. Without a broker it
 * is paused. Made-up prices, for trying things out, have to be allowed: NEONFX_SIMULATOR=on.
 *
 *   npm run bot                     # build + start
 *   docker compose up -d            # or run it in Docker with auto-restart
 *
 * Settings (environment variables):
 *   NEONFX_DATA      data folder (default ./data)       NEONFX_PORT  status port (8787)
 *   NEONFX_HOST      status host (127.0.0.1)            NEONFX_AUTO  on|off  (on)
 *   NEONFX_LAB       on|off (on)                        NEONFX_MODE  explore|strict|auto (explore)
 *   NEONFX_RISK      risk % per trade (0.5)             NEONFX_TF    H1|H4 (H1)
 *   NEONFX_LAB_DUTY  share of CPU time for the lab, 0.1–1 (1)
 *   NEONFX_MAX_STRATEGIES  strategies trading at once, 1–12 (3)
 *   NEONFX_MAX_OPEN        autopilot positions open at once, 1–20 (6)
 *   NEONFX_MAX_PER_CCY     autopilot positions per currency, 1–8 (3)
 *   NEONFX_SIMULATOR       on|off (off): made-up prices, only when no broker is set up at all
 * Put real OHLC CSV exports in <data>/history/ and the lab researches on those instead.
 * Notifications (Telegram, Discord, Slack, ntfy, webhook): see bot/notify.ts and the README.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { gunzipSync, gzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshState, parseState, TradingEngine, type EngineEvent } from '../src/core/account';
import { Autopilot, DEFAULT_AUTOPILOT, freshAutopilotState, liveMean, parseAutopilotState, type ApLogKind, type Lesson } from '../src/core/autopilot';
import { parseCsv, type CsvImport } from '../src/core/csv';
import { evidenceOf, tValue } from '../src/core/evidence';
import { escapeHtml, money, moneySigned } from '../src/core/format';
import { strategyById, type Genome } from '../src/core/genome';
import { healthChecks, worst } from '../src/core/health';
import { displaySymbol, FALLBACK_RATES, INSTRUMENTS, unitsToLots } from '../src/core/instruments';
import { scoreId, usableBoard, type Dataset, type Evaluation, type LabStats, type LessonCheck } from '../src/core/lab';
import { createLabHost, type LabOut } from '../src/core/labHost';
import { isValidSnapshot, MarketSim, sanitizeRates, type MarketSeed, type MarketSnapshot } from '../src/core/market';
import { randomSeed } from '../src/core/rng';
import { summarizeRecentResults } from '../src/core/recentResults';
import { summarizeRecentCloses } from '../src/core/recentCloses';
import { summarizeSignalLog } from '../src/core/signalLog';
import { DAY, isFxOpen, nextFxChange, tradingDayKey } from '../src/core/time';
import { bucketStart, TF_MS } from '../src/core/candles';
import { channelsFromEnv, createNotifier } from './notify';
import { setLang, trLines } from '../src/core/i18n';
import { OandaClient, OandaMarket, resolveBaseUrl } from './oanda';
import type { Candle, Timeframe } from '../src/core/candles';
import type { Quote } from '../src/core/rates';
import { handleRequest, loadOrCreateToken } from './api';
import { CTraderMarket, type Tokens } from './ctrader';
import { ANOTHER_BOT, BrokerLink, CANT_CLAIM, choosePrices, IN_DOUBT, NO_BROKER, ON_HOLD, PriceFeed, researchRetry, simulatorAllowed, TAKEN_OVER, type BotMarket } from './feed';
import { chooseLabData, fileDatasets } from './labData';
import { boundaryHandler, LabFreeze, nodeFreezeFs, ResearchTracker, type CutoffStatus } from './labFreeze';
import { LAB_CUTOFF_S, scheduleAt } from '../src/core/labCutoff';
import { stateProblem, stateSummary, type Saved } from './savedState';
import { OwnedWrite } from './ownedWrite';
import { soon, StateFile } from './stateFile';
import { addSecret, isSecretName } from './redact';
import { thrownText } from './thrown';
import type { BotControl, BotStatus, CandleRow, EngineOp, EngineOpResult, LiveDump, MarketDump, NotesDump } from '../src/core/botTypes';

const env = process.env;
const DATA = env.NEONFX_DATA ?? join(process.cwd(), 'data');
const HISTORY = join(DATA, 'history');
const STATE_FILE = join(DATA, 'neonfx-state.json');
const LOG_FILE = join(DATA, 'neonfx.log');
const MARKET_FILE = join(DATA, 'neonfx-market.json.gz');
/** Written by the research queue on the same machine (research/runner.py); the terminal shows it in the Lab view. */
const RESEARCH_FILE = join(DATA, 'research.json');
const PORT = Number(env.NEONFX_PORT ?? 8787);
const HOST = env.NEONFX_HOST ?? '127.0.0.1';
const DUTY = Math.min(1, Math.max(0.1, Number(env.NEONFX_LAB_DUTY ?? 1) || 1));
const flag = (v: string | undefined, def: boolean) => (v === undefined ? def : /^(1|on|true|yes)$/i.test(v));

// Before the bot owns its data folder, nothing in it is made or changed. Only the folder itself is
// made, and only when it is not there yet: without it no bot can claim it (see StateFile.own), and
// one that is there stays as it is. When that fails, the claim says why. The history folder in it
// is made in the claim itself, by the bot that owns the data folder (see StateFile.own).
try {
  mkdirSync(DATA, { recursive: true });
} catch {
  /* the claim says why the data folder can't be used */
}

// ---------------------------------------------------------------- logging
const recent: string[] = [];
/**
 * Whether this bot may write the log file in its data folder. Only the bot that provably owns the
 * folder right then does (see main): one that was refused, was taken over, has given the folder back
 * or can't check now that it owns it writes to its own output only, so it never adds to or renames
 * the log of the bot that uses the folder. Until that is known, at the start, it does not either:
 * also an error that stops the start before then is said on its own output only.
 */
let logToFile = (): boolean => false;
function log(msg: string, kind: ApLogKind | 'ok' = 'info'): void {
  const line = `${new Date().toISOString()} [${kind.toUpperCase()}] ${msg}`;
  console.log(line);
  recent.push(line);
  if (recent.length > 200) recent.shift();
  if (!logToFile()) return;
  try {
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > 5 * 1024 * 1024) renameSync(LOG_FILE, LOG_FILE + '.1');
    appendFileSync(LOG_FILE, line + '\n');
  } catch {
    /* logging must never stop the bot */
  }
}

// ---------------------------------------------------------------- prices
async function chooseSeed(saved: Partial<Saved>): Promise<MarketSeed> {
  if (saved.market && Date.now() - saved.market.t < 7 * DAY) {
    const rates = sanitizeRates(saved.market.rates);
    if (rates) return { rates, source: 'resumed', label: 'resumed last session' };
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch('https://api.frankfurter.app/latest?from=USD&to=EUR,GBP,JPY,CHF,AUD,CAD,NZD', { signal: ctrl.signal });
    clearTimeout(timer);
    if (res.ok) {
      const j = (await res.json()) as { rates?: Record<string, number>; date?: string };
      const rates = sanitizeRates({ USD: 1, ...(j.rates ?? {}) });
      if (rates) return { rates, source: 'ecb', label: `ECB ${String(j.date ?? '').slice(0, 10)}` };
    }
  } catch {
    /* offline */
  }
  return { rates: FALLBACK_RATES, source: 'builtin', label: 'built-in rates' };
}

/** Files in the history folder that are not used, with the reason. */
const skippedFiles = new Map<string, string>();
/** Why the claim did not make the history folder ('' = it did, or it was there; see StateFile.unmade). */
let historyUnmade = '';
/** Why the lab has no price files of its own ('' = it has the folder), said once each time it changes. */
let historyProblem = '';
function realDatasets(tf: Timeframe, mid: MarketSim['mid']): { datasets: Dataset[]; names: string[] } {
  const before = new Map(skippedFiles);
  skippedFiles.clear();
  const skip = (name: string, why: string) => {
    skippedFiles.set(name, why);
    if (before.get(name) !== why) log(`Skipping ${name}: ${why}`, 'warn');
  };
  const files: { name: string; csv: CsvImport }[] = [];
  // Only read here: the folder is made in the claim, by the bot that owns the data folder (see StateFile.own).
  let problem = '';
  let found: string[] = [];
  try {
    found = readdirSync(HISTORY);
  } catch (e) {
    problem = historyUnmade || `the history folder can't be read (${e instanceof Error ? e.message : String(e)})`;
  }
  if (problem !== historyProblem) {
    historyProblem = problem;
    if (problem) log(`The lab has no price files of its own: ${problem}`, 'warn');
  }
  for (const f of found) {
    if (!/\.(csv|txt)$/i.test(f)) continue;
    try {
      files.push({ name: f, csv: parseCsv(readFileSync(join(HISTORY, f), 'utf8'), f) });
    } catch (e) {
      skip(f, e instanceof Error ? e.message : String(e));
    }
  }
  const { datasets, names, skipped } = fileDatasets(files, tf, mid, Date.now());
  for (const s of skipped) skip(s.name, s.why);
  return { datasets, names };
}

/** The simulated market of the previous run, so history and prices continue after a restart. */
function loadMarketSnapshot(): MarketSnapshot | null {
  try {
    const snap: unknown = JSON.parse(gunzipSync(readFileSync(MARKET_FILE)).toString('utf8'));
    if (isValidSnapshot(snap) && Date.now() - snap.time < 14 * DAY && snap.time <= Date.now()) return snap;
    log('Saved market history is too old or invalid; generating fresh history', 'warn');
  } catch {
    /* no snapshot yet */
  }
  return null;
}

function saveMarketSnapshot(market: MarketSim): void {
  try {
    writeFileSync(MARKET_FILE + '.tmp', gzipSync(JSON.stringify(market.snapshot())));
    renameSync(MARKET_FILE + '.tmp', MARKET_FILE);
  } catch (e) {
    log(`Could not save market history: ${e instanceof Error ? e.message : String(e)}`, 'err');
  }
}

/** A broker that is connected. */
interface Connection {
  market: BotMarket;
  oanda: { account: string; market: OandaMarket } | null;
  ctrader: CTraderMarket | null;
}

const maskId = (id: string) => id.replace(/\d(?=\d{3})/g, '•');

// ---- cTrader tokens: the environment gives the first pair; refreshed pairs are kept on disk.
const CTRADER_TOKENS_FILE = join(DATA, 'ctrader-tokens.json');
function loadCtraderTokens(): Tokens | null {
  try {
    const t = JSON.parse(readFileSync(CTRADER_TOKENS_FILE, 'utf8')) as Tokens & { seedRefresh?: string };
    // A new refresh token in the environment (re-authorised by hand) wins over the stored pair.
    const envRefresh = env.NEONFX_CTRADER_REFRESH_TOKEN;
    if (t.accessToken && t.refreshToken && (!envRefresh || envRefresh === t.seedRefresh)) return t;
  } catch {
    /* none stored yet */
  }
  if (!env.NEONFX_CTRADER_ACCESS_TOKEN || !env.NEONFX_CTRADER_REFRESH_TOKEN) return null;
  return { accessToken: env.NEONFX_CTRADER_ACCESS_TOKEN, refreshToken: env.NEONFX_CTRADER_REFRESH_TOKEN, expiresAt: 0 };
}
function saveCtraderTokens(t: Tokens): void {
  const tmp = `${CTRADER_TOKENS_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...t, seedRefresh: env.NEONFX_CTRADER_REFRESH_TOKEN ?? '' }), { mode: 0o600 });
  renameSync(tmp, CTRADER_TOKENS_FILE);
}

/**
 * The settings that hold a secret: what the bot says about an error never holds their value (see
 * redact). Also every other NEONFX_ setting whose name says it holds one.
 */
const SECRET_SETTINGS = ['NEONFX_TOKEN', 'NEONFX_OANDA_TOKEN', 'NEONFX_CTRADER_CLIENT_ID', 'NEONFX_CTRADER_CLIENT_SECRET', 'NEONFX_CTRADER_ACCESS_TOKEN', 'NEONFX_CTRADER_REFRESH_TOKEN', 'NEONFX_TELEGRAM_TOKEN', 'NEONFX_TELEGRAM_CHAT', 'NEONFX_DISCORD_WEBHOOK', 'NEONFX_SLACK_WEBHOOK', 'NEONFX_NTFY_URL', 'NEONFX_WEBHOOK'];

/**
 * An error that stops the start: said as any crash is (bounded, with its secrets masked: see
 * thrownText), and the bot stops with exit code 1. Saying it can't stop that. Nothing is saved:
 * this comes before the bot trades, or instead of the crash handler (see main).
 */
function fatal(e: unknown): void {
  try {
    log(`Fatal: ${thrownText(e, 'log')}`, 'err');
  } catch {
    /* the exit below still comes */
  }
  process.exit(1);
}

async function main(): Promise<void> {
  // Until the crash handler is there (at the end of the start), an error that nothing catches, in a
  // timer or a connection while the start waits for a broker, stops the bot the same way: also not
  // said as it is.
  const early = (e: unknown) => fatal(e);
  process.on('uncaughtException', early);
  for (const [name, value] of Object.entries(env)) if (SECRET_SETTINGS.includes(name) || (name.startsWith('NEONFX_') && isSecretName(name.slice('NEONFX_'.length)))) addSecret(value);
  // What has to be kept is kept first; if even that fails the bot does not start.
  // One bot per data folder. One that stops without giving it back is waited for this long (see StateFile.own).
  const stateFile = new StateFile<Saved>(STATE_FILE, stateProblem, undefined, undefined, stateSummary, { wait: 20_000, beat: 1000, folders: ['history'] });
  const loaded = stateFile.load();
  // Asked again at each line: 'unknown' and 'no' are no yes, for adding a line as for renaming the log.
  logToFile = () => stateFile.mayWrite() === 'yes';
  historyUnmade = stateFile.unmade;
  const saved = loaded.data;
  log(`NEONFX bot starting · data ${DATA}`);
  if (env.NEONFX_LANG === 'nl') setLang('nl');
  const notifier = createNotifier(channelsFromEnv(env), env.NEONFX_NOTIFY === 'all' ? 'all' : 'important', (m) => log(m, 'warn'), 1500, trLines);
  log(notifier.channels ? `Notifications: ${notifier.channels} channel(s), level ${notifier.level}` : 'Notifications: none configured (see README)');

  if (loaded.problem) {
    log(loaded.problem, 'err');
    notifier.send(`NEONFX · ${loaded.problem}`, 'state', true);
  } else if (loaded.from === 'new') log('No saved state: this is a new start');

  // ---- price source: a broker (real prices, demo only), or the simulator when that is allowed (see choosePrices)
  const feed = new PriceFeed();
  /**
   * Only the owner can say which saved state is the right one. Until then the bot touches
   * nothing: no prices (so no broker and no simulator), no trades, no changes by hand, and
   * nothing is saved. The account that is shown is only one of them. This can also begin while
   * the bot runs (see blocked).
   */
  feed.hold = stateFile.held;
  // Taken over during its claim (see StateFile.own) is taken over, also when it never ran.
  if (stateFile.displaced) feed.holdReason = TAKEN_OVER;
  else if (stateFile.refused) feed.holdReason = /^Another NEONFX bot uses this data folder/.test(stateFile.error) ? ANOTHER_BOT : CANT_CLAIM;
  let sim = null as MarketSim | null;
  let oanda = null as Connection['oanda'];
  let ctrader = null as CTraderMarket | null;
  const prices = choosePrices(env, existsSync(CTRADER_TOKENS_FILE));
  const names = prices.from === 'broker' ? prices.brokers : [];
  const brokers = names.join(' or ');
  if (brokers && simulatorAllowed(env)) log(`NEONFX_SIMULATOR is ignored: there are settings or saved tokens for ${brokers}, and the simulator never takes the place of a broker`, 'warn');
  const connectOanda = async (): Promise<Connection> => {
    const token = env.NEONFX_OANDA_TOKEN;
    if (!token) throw new Error('Set NEONFX_OANDA_TOKEN');
    const client = new OandaClient(resolveBaseUrl(env.NEONFX_OANDA_URL), token);
    const account = env.NEONFX_OANDA_ACCOUNT || (await client.firstAccount());
    log(`Connecting to OANDA practice account ${maskId(account)}: loading real price history...`);
    const market = await OandaMarket.create(client, account, (m) => log(m, 'warn'));
    market.start(1000);
    log(`OANDA connected: real prices and ${market.candles.EURUSD.H1.length} hourly bars per pair`, 'ok');
    return { market, oanda: { account, market }, ctrader: null };
  };
  /**
   * The cTrader token file belongs to the bot that owns the data folder, like the state: a new
   * pair is only written while this bot provably owns it (see OwnedWrite). One that waits is
   * written at the next look that shows it still does (see blocked).
   */
  const tokenFile = new OwnedWrite<Tokens>(
    'The new cTrader token pair',
    saveCtraderTokens,
    () => stateFile.mayWrite(),
    () => stateFile.doubt,
    log,
    'If cTrader refuses the stored pair at the next start, authorise again',
  );
  const keepTokens = (t: Tokens) => {
    // A new pair is a secret like the first one (see redact). addSecret never throws.
    addSecret(t.accessToken);
    addSecret(t.refreshToken);
    tokenFile.keep(t);
  };
  const saveTokens = () => tokenFile.flush();
  /**
   * Why cTrader may not be used now ('' = it may). Like its token file, a cTrader session belongs to
   * the bot that owns the data folder: a session can renew the tokens, and so make those of the bot
   * that uses the folder now useless. So only 'yes' is a yes, and this is asked again right before
   * each message to cTrader: also by a refresh, a reconnect or a load of history that was planned
   * before (see CTraderMarket.pause). It is also asked before a session is made again (see blocked).
   */
  const brokerMay = (): string => {
    if (feed.hold) return feed.holdReason;
    if (stateFile.held) return stateFile.displaced ? TAKEN_OVER : ON_HOLD;
    const may = stateFile.mayWrite();
    if (may === 'yes') return '';
    if (may === 'no') return stateFile.displaced ? TAKEN_OVER : 'this bot may no longer use its data folder';
    return `${IN_DOUBT} (${stateFile.doubt})`;
  };
  const connectCtrader = async (): Promise<Connection> => {
    if (!env.NEONFX_CTRADER_CLIENT_ID || !env.NEONFX_CTRADER_CLIENT_SECRET) throw new Error('Set both NEONFX_CTRADER_CLIENT_ID and NEONFX_CTRADER_CLIENT_SECRET');
    const tokens = loadCtraderTokens();
    if (!tokens) throw new Error('No cTrader tokens: set NEONFX_CTRADER_ACCESS_TOKEN and NEONFX_CTRADER_REFRESH_TOKEN');
    addSecret(tokens.accessToken);
    addSecret(tokens.refreshToken);
    log('Connecting to cTrader demo account: loading real price history (this takes a minute)...');
    const market = await CTraderMarket.create({
      clientId: env.NEONFX_CTRADER_CLIENT_ID,
      clientSecret: env.NEONFX_CTRADER_CLIENT_SECRET,
      tokens,
      account: env.NEONFX_CTRADER_ACCOUNT,
      url: env.NEONFX_CTRADER_URL,
      saveTokens: keepTokens,
      may: brokerMay,
      log: (m) => log(m, 'warn'),
    });
    log(`cTrader connected (${market.accountLabel}): real prices and ${market.candles.EURUSD.H1.length} hourly bars per pair`, 'ok');
    return { market, oanda: null, ctrader: market };
  };
  const connectBroker = async (): Promise<Connection> => {
    if (!names.includes('OANDA')) return connectCtrader();
    try {
      return await connectOanda();
    } catch (e) {
      if (!names.includes('cTrader')) throw e;
      log(`OANDA unavailable: ${e instanceof Error ? e.message : String(e)}. Trying cTrader`, 'err');
      return connectCtrader();
    }
  };
  const link = prices.from === 'broker' && !feed.hold
    ? new BrokerLink(connectBroker, (error, wait, attempts) => {
        const msg = `${brokers} unavailable: ${error}. The bot is paused: no prices and no trades, and open positions wait. It tries again in ${Math.round(wait / 60_000)} min`;
        log(msg, 'err');
        if (attempts === 1) notifier.send(`NEONFX · ${msg}`, 'broker', true);
      }, undefined, (late) => {
        // It came in after the bot went on hold or began to stop: nothing of it may stay open.
        late.ctrader?.stop();
        late.oanda?.market.stop();
      })
    : null;
  const useBroker = (c: Connection) => {
    oanda = c.oanda;
    ctrader = c.ctrader;
    feed.use(c.market);
  };
  const first = link ? await link.attempt() : null;
  const snap = prices.from === 'simulator' && !feed.hold ? loadMarketSnapshot() : null;
  if (feed.hold) log(feed.holdReason, 'err');
  else if (first) useBroker(first);
  else if (link) feed.waitingFor = brokers;
  else if (prices.from === 'simulator') {
    const msg = 'The simulator is on (NEONFX_SIMULATOR): this paper account now trades on made-up prices';
    log(msg, 'warn');
    notifier.send(`NEONFX · ${msg}`, 'broker', true);
    const seed = snap ? snap.seed : await chooseSeed(saved);
    const s = new MarketSim(seed, Date.now(), randomSeed(), snap ?? undefined);
    sim = s;
    feed.use({
      get time() {
        return s.time;
      },
      get lastPrice() {
        return s.time;
      },
      label: `SIM · ${s.seed.label}`,
      real: false,
      quote: (x) => s.quote(x),
      mid: s.mid,
      series: (x, tf) => s.series(x, tf),
      isOpen: () => s.isOpen(),
      advanceTo: (n, f) => s.advanceTo(n, f),
    });
  } else {
    const msg = `${NO_BROKER}. Until then nothing opens or closes, and open positions wait`;
    log(msg, 'err');
    notifier.send(`NEONFX · ${msg}`, 'broker', true);
  }
  log(`Price source: ${feed.label}`);
  const engine = new TradingEngine(parseState(saved.account) ?? freshState(), {
    quote: (s) => feed.quote(s),
    mid: feed.mid,
    now: () => feed.time,
    isOpen: () => feed.isOpen(),
    closedReason: () => feed.closedReason(),
  });
  if (snap && sim) {
    const behind = (Date.now() - snap.time) / 3_600_000;
    log(`Market history restored (${sim.candles.EURUSD.H1.length} hourly bars). Simulating the ${behind.toFixed(1)} hours the bot was off...`);
    sim.advanceTo(Date.now(), () => engine.onTick());
  }
  // Nothing is ever sent to a broker but a question for data (see bot/oanda.ts and bot/ctrader.ts).
  const tell = (msg: string) => {
    log(msg, 'warn');
    notifier.send(`NEONFX · ${msg}`, 'broker', true);
  };
  if (flag(env.NEONFX_OANDA_TRADE, false)) tell('NEONFX_OANDA_TRADE is ignored: NEONFX never sends an order, a close or another stop to a broker');
  const copied = feed.hold ? 0 : Object.keys(saved.mirror?.trades ?? {}).length;
  if (copied === 1) tell('1 practice trade that was copied before may still be open at OANDA. NEONFX does not touch it: check it there by hand');
  else if (copied) tell(`${copied} practice trades that were copied before may still be open at OANDA. NEONFX does not touch them: check them there by hand`);
  const apState = parseAutopilotState(saved.autopilot) ?? freshAutopilotState();
  // Auto-trading is locked ON unless NEONFX_AUTO_LOCK=off: the bot is meant to trade 24/7.
  const AUTO_LOCK = flag(env.NEONFX_AUTO_LOCK, true);
  apState.config.enabled = AUTO_LOCK || flag(env.NEONFX_AUTO, true);
  apState.config.lab = flag(env.NEONFX_LAB, true);
  if (env.NEONFX_MODE === 'strict' || env.NEONFX_MODE === 'explore') apState.config.mode = env.NEONFX_MODE;
  // auto: on real prices only strategies that also passed the holdout; on the simulator any validated one.
  else if (env.NEONFX_MODE === 'auto') apState.config.mode = sim ? 'explore' : 'strict';
  if (env.NEONFX_RISK && Number(env.NEONFX_RISK) > 0) apState.config.riskPct = Math.min(2, Number(env.NEONFX_RISK));
  if (env.NEONFX_TF === 'H1' || env.NEONFX_TF === 'H4') apState.config.tf = env.NEONFX_TF;
  // More strategies at once = more trades = data sooner; each strategy keeps its own rules.
  const intEnv = (v: string | undefined, min: number, max: number, def: number) => {
    const n = Math.round(Number(v));
    return v && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
  };
  apState.config.maxDeployments = intEnv(env.NEONFX_MAX_STRATEGIES, 1, 12, DEFAULT_AUTOPILOT.maxDeployments);
  apState.config.maxOpen = intEnv(env.NEONFX_MAX_OPEN, 1, 20, DEFAULT_AUTOPILOT.maxOpen);
  apState.config.maxPerCurrency = intEnv(env.NEONFX_MAX_PER_CCY, 1, 8, DEFAULT_AUTOPILOT.maxPerCurrency);

  // ---- lab (in-process, time-sliced)
  let hof: Evaluation[] = [];
  /** The rules to store on disk: never the temporary ones found on stand-in data. */
  let hofToSave: Evaluation[] = [];
  /** The lab's scores on the data in use for the strategies that trade now. */
  let watched: Evaluation[] = [];
  let labStats: LabStats | null = null;
  let retested = 0;
  let labRate = 0;
  let req = 0;
  const pending = new Map<number, (r: LessonCheck & { on?: string }) => void>();
  const labIn = createLabHost((m: LabOut) => {
    if (m.type === 'progress') {
      hof = m.hof;
      hofToSave = m.saved;
      watched = m.watched;
      labStats = m.stats;
      labRate = m.rate;
      if (m.stats.retest) retested = Math.max(retested, m.stats.retest);
      else if (retested) {
        log(`LAB re-test done: ${retested} rules have a new score on these prices${m.stats.provisional ? ' (temporary prices: no strategy is chosen from them)' : ''}`);
        retested = 0;
      }
    } else {
      pending.get(m.req)?.({ ok: m.ok, detail: m.detail, refuted: m.refuted, on: m.on });
      pending.delete(m.req);
    }
  });
  /** Rules on the leaderboard that only another version knows. They take no part here, and stay as they are. */
  const otherRules = (saved.lab?.hof ?? []).filter((e) => !strategyById(e.genome.strategy));
  let labCommission = engine.state.settings.commissionPerLot;
  labIn({
    type: 'init',
    seed: randomSeed(),
    commission: labCommission,
    hof: saved.lab?.hof ?? [],
    stats: saved.lab?.stats ?? {},
    blacklist: apState.blacklist,
    // A leaderboard three times the number of strategies, so there is always a choice.
    hofSize: Math.max(12, apState.config.maxDeployments * 3),
  });
  /**
   * The lab scores with the account's commission. When that has changed, its scores are void at
   * once and are made again. Called where it is changed and before the autopilot looks at a
   * score, so another way to change it can't be missed.
   */
  const syncLabSettings = () => {
    const commission = engine.state.settings.commissionPerLot;
    if (Object.is(commission, labCommission)) return;
    const before = labCommission;
    labCommission = commission;
    labIn({ type: 'settings', commission });
    log(`LAB commission changed from ${before} to ${commission} per lot per side: ${labStats?.retest ?? 0} rules to re-test first`);
  };
  let dataLabel = '';
  let labPairs = 0;
  // R-12C: from the first export after T until S the lab stays on the H1 history as it was at T
  // (docs/holdout-afsluiting.md). Only the export file is written, and only by the owner.
  const researchTracker = new ResearchTracker(Date.now);
  const freeze = new LabFreeze({
    dataDir: DATA,
    now: Date.now,
    mayWrite: () => stateFile.mayWrite() === 'yes' && !feed.hold,
    log,
    uid: process.getuid?.() ?? -1,
    fs: nodeFreezeFs(),
    tracker: researchTracker,
  });
  // The lab compares the prices and settings themselves (see scoreIdentity), so this can run as
  // often as needed: the same prices change nothing, and new ones always get through.
  // `shown` replaces the label in the log line only (the S callback passes fixed words, no account).
  const refreshData = (shown?: string) => {
    const { tf, universe } = apState.config;
    const d = freeze.select(chooseLabData({ tf, universe, mid: feed.mid, market: feed, ctrader, waiting: !feed.ready, files: () => realDatasets(tf, feed.mid) }), { tf, universe, ctrader });
    const before = labStats?.dataId;
    apState.config.labData = d.labData;
    dataLabel = d.label;
    labPairs = d.datasets.length;
    labIn({ type: 'data', datasets: d.datasets, kind: d.kind, label: d.label, source: d.source, provisional: d.provisional });
    if (labStats && labStats.dataId !== before) {
      const until = labStats.lastBar ? new Date(labStats.lastBar).toISOString() : 'none';
      log(`LAB researching ${shown ?? d.label} · newest closed bar ${until} · data ${labStats.dataId.split(' | ').pop()} · ${labStats.retest} rules to re-test first`);
    }
  };
  // Once, before the first refresh: at S a lab on the export gets its ordinary data at once.
  scheduleAt(LAB_CUTOFF_S, boundaryHandler(freeze, refreshData), { now: Date.now, setTimer: (run, ms) => setTimeout(run, ms) });
  refreshData();
  labIn({ type: 'run', on: apState.config.lab, duty: DUTY });
  /** Why the last load of the research history failed ('' = it did not). */
  let researchError = '';
  /** Fetches the long research history in the background (a few minutes), and again every day. */
  const research = (c: CTraderMarket, failures = 0): void => {
    void researchTracker
      .load(c)
      .then((bars) => {
        if (bars) {
          researchError = '';
          log(`cTrader research history loaded: ${bars}+ hourly bars per pair`, 'ok');
          refreshData();
        }
        return { wait: DAY, failed: 0 };
      })
      .catch((e) => {
        // Until the first load works, no new strategy is chosen. So it is tried again, each time a bit later.
        researchError = e instanceof Error ? e.message : String(e);
        const wait = researchRetry(failures + 1, c.online);
        log(`cTrader research history not loaded (${researchError}); the lab keeps its current data and tries again in ${Math.round(wait / 60_000)} minutes`, 'warn');
        return { wait, failed: failures + 1 };
      })
      .then(({ wait, failed }) => void setTimeout(() => research(c, failed), wait));
  };

  const autopilot = new Autopilot(apState, {
    engine,
    series: (s, tf) => feed.series(s, tf),
    quote: (s) => feed.quote(s),
    mid: feed.mid,
    now: () => feed.time,
    validate: (lesson: Lesson, genomes: Genome[]) =>
      new Promise((resolve) => {
        const id = ++req;
        pending.set(id, resolve);
        labIn({ type: 'validate', req: id, lesson, genomes });
      }),
    settings: () => labStats?.settingsId,
    scores: () => scoreId(labStats),
    punctual: true,
    log: (msg, kind) => {
      log(msg, kind);
      if (/^AUTOPILOT (deployed|promoted|demoted|benched|learned|drops a lesson|upgrade)/.test(msg)) notifier.send(`NEONFX · ${msg.slice(10)}`, 'autopilot', true);
    },
  });
  /** What can only start once there are prices. */
  const withPrices = () => {
    if (ctrader) research(ctrader);
    // Explanations for trades from before the bot recorded them (rebuilt from this price history).
    const backfilled = autopilot.backfillNotes();
    if (backfilled) log(`Trade notes: rebuilt the reasons for ${backfilled} earlier trade(s)`);
  };
  if (feed.ready) withPrices();
  else
    link?.keepTrying((c) => {
      useBroker(c);
      log(`Price source: ${feed.label}. The bot goes on`, 'ok');
      notifier.send(`NEONFX · Connected after ${link.attempts} attempts: ${feed.label}. The bot goes on.`, 'broker', true);
      refreshData();
      withPrices();
    });
  // A restart must look like a change to a terminal that is already open.
  const notesBase = Date.now();

  const saveSoon = soon(persist);
  engine.on((e: EngineEvent) => {
    // A trade is on disk right away, and not up to 30 seconds later.
    if (e.type !== 'modify' && e.type !== 'margin-call') saveSoon();
    if (e.type === 'open') {
      const p = e.position;
      const msg = `FILLED #${p.id} ${p.side.toUpperCase()} ${unitsToLots(p.units)} ${displaySymbol(p.symbol)} @ ${p.entry} SL ${p.sl ?? '-'} TP ${p.tp ?? '-'}`;
      log(msg, 'ok');
      notifier.send(`NEONFX · ${msg}`, 'fill', false);
    } else if (e.type === 'close') {
      const t = e.trade;
      const msg = `CLOSED #${t.positionId} ${displaySymbol(t.symbol)} ${moneySigned(t.net)} (${t.r === null ? '-' : t.r.toFixed(2) + 'R'}) · ${t.reason}`;
      log(msg, t.net >= 0 ? 'ok' : 'warn');
      notifier.send(`NEONFX · ${msg}`, 'close', t.reason === 'stopout');
      autopilot.onClose(t);
    } else if (e.type === 'guard-lock') {
      log(`RISK GUARD LOCK: ${e.reason}`, 'err');
      notifier.send(`NEONFX · Risk guard locked trading: ${e.reason}`, 'guard', true);
    } else if (e.type === 'margin-call') {
      log(`MARGIN CALL: ${e.level.toFixed(0)}%`, 'err');
      notifier.send(`NEONFX · MARGIN CALL: margin level ${e.level.toFixed(0)}%`, 'margin', true);
    } else if (e.type === 'cancel') log(`CANCELLED #${e.order.id}: ${e.reason}`, 'warn');
  });

  // ---- equity history and daily report
  const equityLog: [number, number][] = Array.isArray(saved.equity) ? saved.equity.slice(-24 * 180) : [];
  let report = saved.report ?? { day: tradingDayKey(feed.time), equity: engine.metrics().equity, trades: engine.state.history.length };
  const sendDailyReport = () => {
    const m = engine.metrics();
    const closed = engine.state.history.slice(Math.min(report.trades, engine.state.history.length));
    const wins = closed.filter((t) => t.net > 0).length;
    const dayPnl = m.equity - report.equity;
    const deps = autopilot.state.deployments
      .map((d) => `  ${d.status.toUpperCase()} ${d.desc} · ${d.live.n} trades · ${liveMean(d.live) >= 0 ? '+' : ''}${liveMean(d.live).toFixed(2)}R`)
      .join('\n');
    const lessons = autopilot.state.lessons
      .filter((l) => l.status === 'active')
      .map((l) => `  ${l.label}${autopilot.precautionUntil(l) === null ? '' : ' (waits for a new check)'}`)
      .join('\n');
    const text = [
      `NEONFX daily report (paper trading)`,
      `Equity ${money(m.equity)} · day ${moneySigned(dayPnl)} (${report.equity > 0 ? ((dayPnl / report.equity) * 100).toFixed(2) : '0.00'}%)`,
      `Closed trades: ${closed.length} (${wins} won) · net ${moneySigned(closed.reduce((a, t) => a + t.net, 0))} · open now: ${engine.state.positions.length}`,
      `Strategies:\n${deps || '  none deployed'}`,
      `Lessons in force:\n${lessons || '  none'}`,
      `Lab: ${labStats?.tested ?? 0} tested, best score ${labStats && Number.isFinite(labStats.bestScore) ? labStats.bestScore.toFixed(2) : '-'} (${dataLabel})`,
    ].join('\n');
    log(text.replace(/\n/g, ' | '));
    notifier.send(text, 'report', true);
    report = { day: tradingDayKey(feed.time), equity: m.equity, trades: engine.state.history.length };
  };
  setInterval(() => {
    // Like every round: nothing while it is not known that this bot owns its folder, or on hold.
    if (blocked()) return;
    // Without prices there is no equity to note or report.
    if (!feed.ready || engine.unpriced().length) return;
    const now = feed.time;
    const hour = Math.floor(now / 3_600_000) * 3_600_000;
    if (!equityLog.length || equityLog[equityLog.length - 1][0] < hour) {
      equityLog.push([hour, Math.round(engine.metrics().equity * 100) / 100]);
      if (equityLog.length > 24 * 180) equityLog.shift();
    }
    if (tradingDayKey(now) !== report.day) sendDailyReport();
  }, 60_000);

  // ---- persistence
  /**
   * Set at once when an error that nothing caught arrives (see the crash handler below). What is in
   * memory may then be half changed, so from that moment nothing of it is saved any more, by any
   * route: no state, no market, no save that was still to be made, no look that confirms an earlier
   * one, and no broker session made again. The last save on disk stays the one the next start uses.
   */
  let crashed = false;
  let saveError = stateFile.error;
  let copyError = '';
  /** The whole state of the bot, as it is saved. */
  const snapshot = (): Saved => ({
    // Also what this version does not know.
    ...saved,
    version: 1,
    account: engine.state,
    autopilot: autopilot.state,
    market: { t: feed.time, rates: sim ? sim.snapshotRates() : (saved.market?.rates ?? null) },
    lab: { ...saved.lab, hof: [...hofToSave, ...otherRules], stats: { ...saved.lab?.stats, ...labStats } },
    equity: equityLog,
    report,
  });
  function persist(): void {
    if (crashed) return;
    stateFile.save(snapshot());
    if (stateFile.held && !feed.hold) {
      feed.hold = true;
      if (stateFile.displaced) feed.holdReason = TAKEN_OVER;
      // As when it starts on hold: no broker at all. A session that stays open could renew its
      // tokens, and so make those of the bot that uses the folder now useless.
      link?.stop();
      oanda?.market.stop();
      ctrader?.stop();
      log(feed.holdReason, 'err');
    }
    if (stateFile.copyError !== copyError) {
      copyError = stateFile.copyError;
      log(copyError || 'The good copy is renewed again', copyError ? 'err' : 'ok');
      if (copyError) notifier.send(`NEONFX · ${copyError}`, 'state', true);
    }
    if (stateFile.error === saveError) return;
    saveError = stateFile.error;
    if (!saveError) return log('The state is saved again', 'ok');
    log(`Could not save state: ${saveError}`, 'err');
    notifier.send(`NEONFX · Could not save state: ${saveError}`, 'state', true);
  }

  /**
   * Whether nothing may be done with the account. Asked before anything that can trade or change
   * something: when something else has changed the state file, such as its owner with a backup
   * or a second bot, it is no longer clear which state is the right one.
   */
  let doubted = '';
  function blocked(): boolean {
    // After a crash nothing is done any more: also no look, which could make up a save or confirm one.
    if (crashed) return true;
    if (!feed.hold && stateFile.changed()) persist();
    // A save that could not be made while it was not known that this bot owns its data folder is
    // made as soon as that is known again, and not with the next round of saves: until it is on
    // disk, the bot says that the state is not saved.
    if (stateFile.owed) persist();
    // A cTrader token pair that could not be written yet (see saveTokens).
    saveTokens();
    if (feed.hold) return true;
    // Not knowing whether this bot still owns its data folder is no yes: nothing is done until it is known again.
    feed.doubt = stateFile.doubt;
    if (stateFile.doubt !== doubted) {
      doubted = stateFile.doubt;
      log(doubted ? `${IN_DOUBT} (${doubted})` : 'This bot can check again that it owns its data folder: trading goes on', doubted ? 'warn' : 'ok');
    }
    // The cTrader session as well: it is closed as soon as it is not known, and it is never opened
    // again as it was. A new one is only made after one more look, now, shows that this bot owns
    // its data folder (see brokerMay), and each of its messages asks that again.
    if (doubted) ctrader?.pause(`${IN_DOUBT} (${doubted})`);
    else if (ctrader?.suspended && brokerMay() === '') ctrader.resume();
    return doubted !== '';
  }
  /** Why a request is not done now. */
  const notNow = () => (feed.hold ? feed.holdReason : IN_DOUBT);

  /**
   * The simulated market goes on with the account, so it is not saved on hold either, nor while
   * it is not known that this bot still owns its data folder. blocked() looks again right now:
   * also when the bot stops, a look of a moment ago is no answer. After a crash it is not saved at
   * all: it may be half way through a step.
   */
  const saveMarket = () => {
    if (sim && !blocked()) saveMarketSnapshot(sim);
  };

  // ---- loops
  let banned = 0;
  let watching = '-';
  setInterval(() => {
    if (blocked()) return;
    feed.advanceTo(Date.now(), () => engine.onTick());
    // Only on complete and current prices: a bar that is still to be repaired gives false signals.
    if (feed.isOpen()) autopilot.onTick();
  }, 1000);
  setInterval(() => {
    // As before every trade: this bot still is the only one, and nothing else has changed its files.
    if (blocked()) return;
    if (AUTO_LOCK && !apState.config.enabled) {
      apState.config.enabled = true;
      log('Autopilot was off; switched back ON (auto-trading is locked on)', 'warn');
    }
    syncLabSettings();
    // The lab keeps a score on the data in use for every strategy that trades, so a candidate
    // is only ever compared with it on the same prices and settings.
    const trading = autopilot.liveDeployments();
    const key = trading.map((d) => d.id).join(' ');
    if (key !== watching) {
      watching = key;
      labIn({ type: 'watch', genomes: trading.map((d) => d.genome) });
    }
    if (apState.config.enabled) autopilot.sync(usableBoard(hof, labStats), labStats?.tested ?? 0, usableBoard(watched, labStats));
    void autopilot.recheckLessons();
    if (apState.blacklist.length > banned) {
      labIn({ type: 'ban', ids: apState.blacklist.slice(banned) });
      banned = apState.blacklist.length;
    }
  }, 5000);
  setInterval(refreshData, 30 * 60_000);
  setInterval(persist, 30_000);
  setInterval(saveMarket, 60 * 60_000);
  setInterval(() => {
    const m = engine.metrics();
    log(
      `HEARTBEAT ${feed.ready ? '' : `${feed.label} · `}equity ${money(m.equity)} · ${engine.state.positions.length} open · ${autopilot.liveDeployments().length} strategies live · lab ${labStats?.tested ?? 0} tested (${labRate}/min), best ${labStats && Number.isFinite(labStats.bestScore) ? labStats.bestScore.toFixed(2) : '-'}`,
    );
  }, 15 * 60_000);

  // ---- status server (read-only)
  const brokerStatus = (): BotStatus['broker'] =>
    oanda
      ? {
          connected: oanda.market.online,
          label: `practice ${maskId(oanda.account)} · prices only`,
          mirror: false,
          nav: null,
          openTrades: 0,
          error: oanda.market.error,
        }
      : ctrader
        ? { connected: ctrader.online, label: `${ctrader.label} · prices only`, mirror: false, nav: null, openTrades: 0, error: ctrader.error }
        : brokers
          ? { connected: false, label: `${brokers}: not connected`, mirror: false, nav: null, openTrades: 0, error: link?.error ?? feed.holdReason }
          : null;
  const health = () => {
    const b = brokerStatus();
    const live = autopilot.liveDeployments();
    const items = healthChecks({
      now: Date.now(),
      broker: b && {
        name: oanda ? 'OANDA' : ctrader ? 'cTrader' : brokers,
        connected: b.connected,
        // OANDA's address can only be that of practice accounts (resolveBaseUrl).
        demo: ctrader ? ctrader.demo : !!oanda,
        mirror: b.mirror,
        error: b.error,
        nextTry: link?.nextTry ?? 0,
      },
      simulator: !!sim,
      hold: feed.hold,
      prices: { last: feed.lastPrice, open: feed.isOpen(), closedReason: feed.closedReason() },
      lab: {
        running: apState.config.lab,
        perMinute: labRate,
        data: labStats && { kind: labStats.dataKind, pairs: labPairs, provisional: labStats.provisional, retest: labStats.retest, lastBar: labStats.lastBar },
        error: researchError,
        // With the broker's own history the files are not used at all.
        skipped: ctrader?.researchReady ? [] : [...skippedFiles].map(([name, why]) => `${name} (${why})`),
      },
      autopilot: {
        enabled: apState.config.enabled,
        active: live.filter((d) => d.status === 'active').length,
        probation: live.filter((d) => d.status === 'probation').length,
        benched: apState.blacklist.length,
      },
      account: {
        open: engine.state.positions.length,
        unpriced: engine.unpriced(),
        locked: engine.state.guard.enabled && engine.state.day.locked ? engine.state.day.lockReason : '',
        risk: engine.openRisk(),
      },
      save: { at: stateFile.savedAt, error: stateFile.error, problem: [loaded.problem, stateFile.copyError].filter(Boolean).join('. ') },
    });
    return { state: worst(items), items };
  };
  /** The status of this bot: the shared one with the cutoff of the lab's data (R-12C) under lab. */
  type LocalStatus = Omit<BotStatus, 'lab'> & { lab: BotStatus['lab'] & { cutoff: CutoffStatus } };
  const status = (): LocalStatus => {
    const m = engine.metrics();
    const board = usableBoard(hof, labStats);
    const checkedOn = scoreId(labStats);
    const round = (x: number, d = 1000) => Math.round(x * d) / d;
    const nowMs = Date.now();
    return {
      time: new Date(nowMs).toISOString(),
      uptimeSec: Math.round(process.uptime()),
      feed: feed.label,
      marketOpen: feed.isOpen(),
      closedReason: feed.closedReason(),
      lastPrice: feed.lastPrice,
      health: health(),
      risk: engine.openRisk(),
      equityHistory: equityLog.slice(-24 * 30),
      account: { ...m, marginLevel: Number.isFinite(m.marginLevel) ? m.marginLevel : null, trades: engine.state.history.length },
      positions: engine.state.positions.map((p) => ({
        id: p.id,
        symbol: p.symbol,
        side: p.side,
        lots: unitsToLots(p.units),
        entry: p.entry,
        sl: p.sl,
        tp: p.tp,
        pl: Math.round(engine.floating(p) * 100) / 100,
        autopilot: !!autopilot.state.owned[String(p.id)],
      })),
      recentTrades: engine.state.history
        .slice(-20)
        .reverse()
        .map((t) => ({ closeTime: t.closeTime, symbol: t.symbol, side: t.side, lots: unitsToLots(t.units), net: t.net, r: t.r, reason: t.reason })),
      closes7d: summarizeRecentCloses(engine.state.history, nowMs, 7 * DAY),
      autopilot: {
        enabled: apState.config.enabled,
        mode: apState.config.mode,
        timeframe: apState.config.tf,
        deployments: apState.deployments.map((d) => ({
          strategy: d.desc,
          status: d.status,
          note: d.note,
          liveTrades: d.live.n,
          avgR: Math.round(liveMean(d.live) * 100) / 100,
          net: Math.round(d.live.net * 100) / 100,
          riskPct: d.status === 'benched' ? 0 : autopilot.riskFor(d),
          expectedR: round(d.expected.valMeanR),
          backtestR: ((e) => (e ? round(e.val.meanR) : null))(autopilot.current(d)),
          lastDecision: autopilot.lastDecisionFor(d.id),
          last7d: summarizeRecentResults(apState.journal, d.id, nowMs, 7 * DAY),
        })),
        lessons: apState.lessons.map((l) => ({
          lesson: l.label,
          status: l.status,
          detail: l.detail,
          ...(l.check ? { check: { at: l.check.at, result: l.check.result, current: l.check.on === checkedOn } } : {}),
          precautionUntil: autopilot.precautionUntil(l),
        })),
        counters: apState.counters,
        benched: apState.blacklist.length,
        lastSwap: apState.swapped ?? null,
        swapLook: autopilot.swapLook,
        signalLog: summarizeSignalLog(apState.signalLog, apState.deployments.map((d) => ({ id: d.id, desc: d.desc }))),
      },
      lab: {
        running: apState.config.lab,
        data: dataLabel,
        generation: labStats?.generation ?? 0,
        tested: labStats?.tested ?? 0,
        perMinute: labRate,
        dataId: labStats?.dataId,
        lastBar: labStats?.lastBar,
        provisional: labStats?.provisional,
        retest: labStats?.retest,
        // Not known, and not zero, while no score may decide anything.
        ...(checkedOn === undefined ? {} : { validated: board.filter((e) => e.validated).length, robust: board.filter((e) => e.robust).length }),
        evidence: evidenceOf(board, labStats?.tested ?? 0),
        // Only what may decide something is shown as a result: no score that waits for a re-test
        // and nothing scored on stand-in prices.
        best: board.slice(0, 12).map((e) => ({
          strategy: e.desc,
          score: Math.round(e.score * 100) / 100,
          trainR: Math.round(e.train.meanR * 1000) / 1000,
          validR: Math.round(e.val.meanR * 1000) / 1000,
          holdoutR: Math.round(e.hold.meanR * 1000) / 1000,
          pairsPositive: e.breadthN ? `${Math.round(e.breadth * e.breadthN)}/${e.breadthN}` : '-',
          robust: e.robust,
          holdoutT: round(tValue(e.hold), 100),
          why: autopilot.whyNot(e),
        })),
        cutoff: freeze.status(),
      },
      broker: brokerStatus(),
      log: recent.slice(-40),
      summary: (() => {
        const hist = engine.state.history;
        const now = Date.now();
        const tf = apState.config.tf as Timeframe;
        const open = isFxOpen(now);
        return {
          startBalance: engine.state.settings.startBalance,
          totalNet: Math.round(hist.reduce((a, t) => a + t.net, 0) * 100) / 100,
          wins: hist.filter((t) => t.net > 0).length,
          losses: hist.filter((t) => t.net <= 0).length,
          autoLocked: AUTO_LOCK,
          dayLocked: engine.state.guard.enabled && engine.state.day.locked,
          dayLockReason: engine.state.day.lockReason,
          nextDecision: bucketStart(now, tf) + TF_MS[tf],
          marketOpensAt: open ? null : nextFxChange(now),
          realPrices: feed.real,
          labData: dataLabel,
        };
      })(),
    };
  };
  const sparkline = (pts: [number, number][]) => {
    if (pts.length < 2) return '<div style="color:#5d5788">Collecting data: one point per hour.</div>';
    const vs = pts.map((p) => p[1]);
    const lo = Math.min(...vs);
    const hi = Math.max(...vs);
    const span = hi - lo || 1;
    const w = 600;
    const h = 90;
    const path = vs.map((v, i) => `${((i / (vs.length - 1)) * w).toFixed(1)},${(h - 4 - ((v - lo) / span) * (h - 8)).toFixed(1)}`).join(' ');
    const col = vs[vs.length - 1] >= vs[0] ? '#00f0b5' : '#ff2f7d';
    return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-width:${w}px;height:auto;background:#0d0b19;border:1px solid #2a2452"><polyline fill="none" stroke="${col}" stroke-width="2" points="${path}"/></svg><div style="color:#8f88bf">${escapeHtml(money(lo))} – ${escapeHtml(money(hi))}</div>`;
  };
  const page = () => {
    const s = status();
    const at = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    const COLOR = { ok: '#00f0b5', unknown: '#8f88bf', warn: '#ffc23d', fail: '#ff2f7d' };
    const checks = (s.health?.items ?? [])
      .map((i) => `<tr><td>${escapeHtml(i.label)}</td><td style="color:${COLOR[i.state]}">${i.state.toUpperCase()}</td><td>${escapeHtml(i.text)}</td></tr>`)
      .join('');
    const ap = s.autopilot;
    const count = (status: string) => ap.deployments.filter((d) => d.status === status).length;
    const ev = s.lab.evidence;
    const row = (cells: (string | number)[]) => `<tr>${cells.map((c) => `<td>${escapeHtml(String(c))}</td>`).join('')}</tr>`;
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="15"><title>NEONFX bot</title>
<style>body{margin:0;padding:16px;background:#07060d;color:#ece9ff;font:13px/1.45 ui-monospace,Menlo,monospace}h1{font:700 18px system-ui;color:#2de2ff;margin:0 0 4px}h2{font:600 12px system-ui;letter-spacing:.14em;text-transform:uppercase;color:#8f88bf;margin:18px 0 6px}table{border-collapse:collapse;width:100%;max-width:1100px}td{border-bottom:1px solid #2a2452;padding:4px 8px;vertical-align:top}.wrap{overflow-x:auto}pre{white-space:pre-wrap;color:#8f88bf;font-size:11px}</style></head><body>
<h1>NEONFX bot</h1><div>${escapeHtml(s.time)} · up ${Math.round(s.uptimeSec / 60)} min · ${escapeHtml(s.feed)} · paper trading</div>
${s.marketOpen ? '' : `<div style="color:#ffc23d">${escapeHtml(feed.closedReason() ?? 'FX market closed for the weekend: prices are frozen until Sunday 17:00 New York.')}</div>`}
<h2>Checks</h2><div class="wrap"><table>${checks}</table></div>
<h2>Equity (hourly, last 30 days)</h2>${sparkline(s.equityHistory)}
<h2>Account</h2><div class="wrap"><table>${row(['Equity', money(s.account.equity)])}${row(['Balance', money(s.account.balance)])}${row(['Floating', moneySigned(s.account.floating)])}${row(['Day P/L', moneySigned(s.account.dayPnl)])}${row(['Closed trades', s.account.trades])}</table></div>
<h2>Positions</h2><div class="wrap"><table>${s.positions.map((p) => row([`#${p.id}`, displaySymbol(p.symbol), p.side, p.lots, p.entry, `SL ${p.sl ?? '-'}`, `TP ${p.tp ?? '-'}`, moneySigned(p.pl), p.autopilot ? 'autopilot' : 'manual'])).join('') || row(['none'])}</table></div>
<h2>Autopilot (${s.autopilot.enabled ? 'ON' : 'OFF'}, ${escapeHtml(s.autopilot.mode)}, ${escapeHtml(s.autopilot.timeframe)})</h2><div class="wrap"><table>${s.autopilot.deployments.map((d) => row([d.strategy, d.status, `paper ${d.liveTrades} trades, ${d.avgR}R`, `promised ${d.expectedR}R`, `backtest now ${typeof d.backtestR === 'number' ? `${d.backtestR}R` : '-'}`, moneySigned(d.net), `${d.riskPct}%`, d.note])).join('') || row(['waiting for the lab'])}${row(['In numbers', `${count('active')} active, ${count('probation')} on probation, ${ap.benched ?? 0} benched for good`])}${row(['Last swap', ap.lastSwap ? `${at(ap.lastSwap.at)}: ${ap.lastSwap.in} for ${ap.lastSwap.out}. ${ap.lastSwap.note}` : 'none yet'])}${row(['Last look for a swap', ap.swapLook ? `${at(ap.swapLook.at)}: ${ap.swapLook.reason}` : 'not yet'])}</table></div>
<h2>Lessons</h2><div class="wrap"><table>${s.autopilot.lessons.map((l) => row([l.precautionUntil ? `${l.status}, only as a precaution until it is checked again, at most until ${at(l.precautionUntil)}` : l.status, l.lesson, l.detail, l.check ? `checked ${at(l.check.at)}: ${l.check.result}${l.check.current ? '' : ' (on earlier prices or costs)'}` : 'not checked on known data'])).join('') || row(['none yet'])}</table></div>
<h2>Lab (${escapeHtml(s.lab.data)})</h2><div>generation ${s.lab.generation} · ${s.lab.tested} tested · ${s.lab.perMinute}/min · ${s.lab.validated ?? '-'} validated, of which ${s.lab.robust ?? '-'} also passed the extra check</div><div>${ev ? `Luck bar after ${ev.tries} rules: t ${ev.bar.toFixed(2)} on the last part of the data. Best here: ${ev.best?.toFixed(2) ?? '-'}, above it: ${ev.above}. The extra check helps to choose, so it is no independent evidence.` : ''}</div><div class="wrap"><table>${s.lab.best.map((b) => row([b.strategy, `score ${b.score}`, `train ${b.trainR}R`, `valid ${b.validR}R`, `extra check ${b.holdoutR}R (t ${b.holdoutT})`, b.robust ? 'robust' : '', b.why || 'trades now'])).join('')}</table></div>
<h2>Log</h2><pre>${escapeHtml(s.log.slice().reverse().join('\n'))}</pre></body></html>`;
  };
  const access = loadOrCreateToken(DATA, env.NEONFX_TOKEN, () => stateFile.mayWrite());
  addSecret(access.token);
  if (access.problem) log(access.problem, 'err');
  /** Does what the terminal asks, all of it or nothing, and says which. */
  const control = (c: BotControl): { ok: true } | { ok: false; error: string } => {
    if (blocked()) {
      log(`Request from the terminal refused. ${notNow()}`, 'warn');
      return { ok: false, error: notNow() };
    }
    if (c.auto === false && AUTO_LOCK) {
      const error = 'The autopilot can not be switched off: auto-trading is locked on (NEONFX_AUTO_LOCK)';
      log(`Request from the terminal refused. ${error}`, 'warn');
      return { ok: false, error };
    }
    if (c.auto !== undefined && c.auto !== apState.config.enabled) {
      apState.config.enabled = c.auto;
      const msg = `Autopilot switched ${c.auto ? 'ON' : 'OFF'} from the terminal`;
      log(msg);
      notifier.send(`NEONFX · ${msg}`, 'control', true);
    }
    if (c.lab !== undefined && c.lab !== apState.config.lab) {
      apState.config.lab = c.lab;
      labIn({ type: 'run', on: c.lab, duty: DUTY });
      log(`Lab switched ${c.lab ? 'ON' : 'OFF'} from the terminal`);
    }
    persist();
    return { ok: true };
  };
  // ---- the NEONFX terminal, served by the bot and connected to its account
  const terminalFile = [
    env.NEONFX_UI,
    join(dirname(fileURLToPath(import.meta.url)), 'terminal.html'),
    join(process.cwd(), 'dist-single', 'index.html'),
  ].find((f): f is string => !!f && existsSync(f));
  let terminalHtml: string | null = null;
  const terminal = () => {
    // The terminal needs prices and bars. Without them the plain page shows what the bot waits for.
    if (!terminalFile || !feed.ready) return null;
    try {
      terminalHtml ??= readFileSync(terminalFile, 'utf8');
    } catch {
      terminalHtml = null;
    }
    return terminalHtml;
  };
  const rows = (cs: readonly Candle[]): CandleRow[] => cs.map((c) => [c.t, c.o, c.h, c.l, c.c, c.v]);
  const quotes = () => INSTRUMENTS.map((i) => feed.quote(i.symbol)).filter((q): q is Quote => !!q);
  const marketDump = (): MarketDump => ({
    time: feed.time,
    label: feed.label,
    real: feed.real,
    open: feed.isOpen(),
    closed: feed.closedReason(),
    quotes: quotes(),
    candles: Object.fromEntries(INSTRUMENTS.map((i) => [i.symbol, { H1: rows(feed.series(i.symbol, 'H1')), M1: rows(feed.series(i.symbol, 'M1')) }])),
  });
  const live = (from: number): LiveDump => {
    const st = engine.state;
    const historyFrom = from <= st.history.length ? from : 0;
    return {
      time: feed.time,
      label: feed.label,
      real: feed.real,
      open: feed.isOpen(),
      closed: feed.closedReason(),
      quotes: quotes(),
      state: { ...st, history: st.history.slice(historyFrom) },
      historyFrom,
      owned: Object.keys(autopilot.state.owned).map(Number),
      notesRev: notesBase + autopilot.notesRev,
    };
  };
  const notesDump = (): NotesDump => ({
    rev: notesBase + autopilot.notesRev,
    notes: autopilot.state.notes,
    status: Object.fromEntries([...apState.retired.map((d) => [d.id, 'retired']), ...apState.deployments.map((d) => [d.id, d.status])]),
  });
  // The research journal is a file another process rewrites: read it again only when it changed.
  let researchCache: { mtime: number; data: unknown } | null = null;
  const researchDump = (): unknown => {
    try {
      const mtime = statSync(RESEARCH_FILE).mtimeMs;
      if (!researchCache || researchCache.mtime !== mtime) researchCache = { mtime, data: JSON.parse(readFileSync(RESEARCH_FILE, 'utf8')) };
      return researchCache.data;
    } catch {
      return null;
    }
  };
  const res = (r: { ok: boolean; error?: string }): EngineOpResult => (r.ok ? { ok: true } : { ok: false, error: r.error ?? 'Rejected' });
  const engineOp = (op: EngineOp): EngineOpResult => {
    if (blocked()) return { ok: false, error: notNow() };
    let out: EngineOpResult;
    switch (op.op) {
      case 'submit':
        out = res(engine.submit(op.req));
        if (out.ok) log(`MANUAL ${op.req.side.toUpperCase()} ${unitsToLots(op.req.units)} ${displaySymbol(op.req.symbol)} ${op.req.type} from the terminal`);
        break;
      case 'close':
        out = res(engine.close(op.id, op.units));
        break;
      case 'closeIds': {
        const ids = new Set(op.ids);
        engine.closeWhere((p) => ids.has(p.id));
        out = { ok: true };
        break;
      }
      case 'modify':
        out = res(engine.modify(op.id, op.changes));
        break;
      case 'breakEven':
        out = res(engine.breakEven(op.id));
        break;
      case 'reverse':
        out = res(engine.reverse(op.id));
        break;
      case 'cancelOrder':
        out = res(engine.cancelOrder(op.id, 'Cancelled from the terminal'));
        break;
      case 'config':
        engine.state.guard = { ...op.guard };
        engine.state.settings.leverage = op.leverage;
        engine.state.settings.commissionPerLot = op.commissionPerLot;
        syncLabSettings();
        log(`Risk settings changed from the terminal: guard ${op.guard.enabled ? 'ON' : 'OFF'}, max risk ${op.guard.maxRiskPct}%, daily limit ${op.guard.dailyLossPct}%, max ${op.guard.maxPositions} positions, leverage 1:${op.leverage}`);
        out = { ok: true };
        break;
    }
    persist();
    return out;
  };
  createServer((rq, rs) =>
    handleRequest(rq, rs, { token: access.token, status, page, control, terminal, market: () => (feed.ready ? marketDump() : null), live, notes: notesDump, engine: engineOp, research: researchDump }),
  )
    .on('error', (e) => log(`Status server: ${e.message}`, 'err'))
    .listen(PORT, HOST, () =>
      log(
        `Status page on http://${HOST}:${PORT}/ · terminal API at /api (token ${access.created ? 'created' : 'stored'} in ${access.token === env.NEONFX_TOKEN ? 'NEONFX_TOKEN' : access.file})`,
      ),
    );

  /**
   * After an error that nothing caught, what is in memory may be half changed. It never takes the
   * place of the saved state: the next start goes on from the last save, which was checked when it
   * was written (trades are saved right after they happen). What was in memory is kept next to it,
   * under a name that no start reads, for its owner. Only by the bot that owns the folder, and
   * never over another file.
   */
  const keepCrashState = () => {
    if (feed.hold || stateFile.mayWrite() !== 'yes') return;
    try {
      const text = JSON.stringify(snapshot());
      const name = `neonfx-state.crash-${createHash('sha256').update(text).digest('hex').slice(0, 12)}.json`;
      writeFileSync(join(DATA, name), text, { flag: 'wx' });
      log(`What was in memory is kept as ${name} and is not used: the next start goes on from the last save (${stateFile.savedAt ? new Date(stateFile.savedAt).toISOString() : 'none yet'})`, 'err');
    } catch (e) {
      log(`What was in memory could not be kept (${e instanceof Error ? e.message : String(e)}): the next start goes on from the last save`, 'err');
    }
  };
  let stopping = false;
  const shutdown = async (sig: string) => {
    // After a crash the crash handler stops the bot, and says why (see below).
    if (stopping || crashed) return;
    stopping = true;
    log(feed.hold ? `${sig}: stopping, without saving anything` : `${sig}: saving state and stopping`);
    persist();
    saveMarket();
    saveTokens();
    // From here on nothing is traded or saved any more, so the next bot may use the files at once.
    const held = feed.hold;
    feed.hold = true;
    stateFile.release();
    link?.stop();
    oanda?.market.stop();
    ctrader?.stop();
    const ending = held ? `Nothing was saved: the bot was waiting for its owner.${stateFile.lost ? ` ${stateFile.error}` : ''}` : `Equity ${money(engine.metrics().equity)}. ${stateFile.error ? `State NOT saved: ${stateFile.error}` : 'State saved.'}`;
    notifier.send(`NEONFX bot stopped (${sig}). ${ending}`, 'stop', true);
    await notifier.flush(8000);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  /**
   * An error that nothing caught. Nothing of what is in memory is saved any more (see crashed): not
   * the state, not the simulated market, and no save that was still to be made. What is in memory is
   * kept aside (keepCrashState). A new token pair of the broker is written only while this bot
   * provably owns its folder (see OwnedWrite): the old pair may no longer work. Then it gives the
   * folder back and stops.
   *
   * What was thrown can be anything, also null or undefined, so nothing is read from it before the
   * flag is set. Each step after it runs on its own: one that fails, such as the log line itself,
   * stops neither the others nor the stop with exit code 1. What is said about it is bounded and
   * has its secrets masked; the owner, whose message goes to an outside service, never gets the
   * content of a thrown object (see thrownText).
   */
  const step = (f: () => void) => {
    try {
      f();
    } catch {
      /* the next step still runs */
    }
  };
  // From here on the crash handler takes over: the start is done.
  process.off('uncaughtException', early);
  process.on('uncaughtException', (e: unknown) => {
    // A second error while it stops: it is said, and the bot stops as the first one said.
    if (crashed) return step(() => log(`Another error while the bot stops after a crash: ${thrownText(e, 'log')}`, 'err'));
    crashed = true;
    step(() => log(`Crash: ${thrownText(e, 'log')}`, 'err'));
    step(keepCrashState);
    step(saveTokens);
    feed.hold = true;
    step(() => stateFile.release());
    step(() => notifier.send(`NEONFX bot CRASHED: ${thrownText(e)}. It will restart if run under Docker or a service manager.`, 'crash', true));
    void notifier.flush(4000).finally(() => process.exit(1));
  });
  // On hold the owner has been told already, and the figures may be of the wrong account.
  if (feed.hold) return;
  notifier.send(
    `NEONFX bot started · equity ${money(engine.metrics().equity)} · autopilot ${apState.config.enabled ? 'ON' : 'OFF'} · lab ${apState.config.lab ? 'ON' : 'OFF'} · ${feed.isOpen() ? 'market open' : (feed.closedReason() ?? 'market closed (weekend)')}`,
    'start',
    true,
  );
  log(
    `Autopilot ${apState.config.enabled ? 'ON' : 'OFF'} (${apState.config.mode}, ${apState.config.riskPct}% risk, ${apState.config.tf}, up to ${apState.config.maxDeployments} strategies / ${apState.config.maxOpen} positions) · lab ${apState.config.lab ? 'ON' : 'OFF'} · ${engine.state.positions.length} open positions · balance ${money(engine.state.balance)}`,
  );
}

main().catch(fatal);

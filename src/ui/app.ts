import { freshState, parseState, TradingEngine, type EngineEvent } from '../core/account';
import { Autopilot, freshAutopilotState, parseAutopilotState } from '../core/autopilot';
import type { Evaluation, LabStats } from '../core/lab';
import { checkAlerts, inferCondition, validateAlert, type PriceAlert } from '../core/alerts';
import { TIMEFRAMES, type Candle, type Timeframe } from '../core/candles';
import { HELP_LINES, parseCommand, type Command } from '../core/command';
import { evidenceOf, tValue } from '../core/evidence';
import { clock, duration, escapeHtml, lots as fmtLots, money, moneySigned, pct, pips as fmtPips, price as fmtPrice } from '../core/format';
import { healthChecks, worst } from '../core/health';
import { displaySymbol, FALLBACK_RATES, getInstrument, INSTRUMENTS, unitsToLots } from '../core/instruments';
import { MarketSim, sanitizeRates, type MarketSeed } from '../core/market';
import { randomSeed } from '../core/rng';
import { load, save, loadValid } from '../core/storage';
import { DAY, nextFxChange } from '../core/time';
import { initAnalysis } from './analysis';
import { initAutopilotPanel } from './autopilotPanel';
import { initBotPanel } from './botPanel';
import { LabClient } from './labClient';
import { initBacktest, tfForBarMs } from './backtestPanel';
import { CandleChart, type PriceLine } from './chart';
import { loadPrefs, type App, type OrderIntent, type SoundKind, type ToastKind, type UiMarket } from './context';
import type { BotStatus, LiveDump, MarketDump, NotesDump } from '../core/botTypes';
import { liveMean } from '../core/autopilot';
import { isFxOpen } from '../core/time';
import { initDeck, type Deck, type ResearchDump } from './deck';
import { botGet, readBotLink, RemoteEngine, RemoteMarket, type BotLink } from './remote';
import { initDesk } from './desk';
import { modeChip, modeStatusOf, type ModeStatus } from './modeChip';
import { $, pressSeg, priceHtml, setSigned, setText } from './dom';
import { sizeOrder } from './orders';
import { initTicket } from './ticket';
import { initTrades, type NoteSource } from './tradesPanel';
import { initHelp } from './help';
import type { TradeNote } from '../core/explain';
import { detectLang, getLang, setLang, tr, type Lang } from '../core/i18n';
import { applyLang, startTranslation } from './i18nDom';

const TICK_MS = 250;
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

// ---------------------------------------------------------------- price seed

async function fetchEcbRates(timeoutMs: number): Promise<{ rates: MarketSeed['rates']; date: string } | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch('https://api.frankfurter.app/latest?from=USD&to=EUR,GBP,JPY,CHF,AUD,CAD,NZD', {
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { rates?: Record<string, number>; date?: string };
    const rates = sanitizeRates({ USD: 1, ...(j.rates ?? {}) });
    if (!rates) return null;
    return { rates, date: typeof j.date === 'string' ? j.date.slice(0, 10) : '' };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface SavedMarket {
  t: number;
  rates: unknown;
}

async function chooseSeed(say: (s: string) => Promise<void>): Promise<MarketSeed> {
  const saved = load<SavedMarket>('market');
  if (saved && typeof saved.t === 'number' && Date.now() - saved.t < 7 * DAY) {
    const rates = sanitizeRates(saved.rates);
    if (rates) {
      await say('> RESUMING FROM YOUR LAST SESSION PRICES ......... OK');
      return { rates, source: 'resumed', label: 'resumed last session' };
    }
  }
  await say('> FETCHING ECB REFERENCE RATES ...');
  const ecb = await fetchEcbRates(2500);
  if (ecb) {
    await say(`  ECB ${ecb.date} · 1 USD = ${ecb.rates.EUR.toFixed(4)} EUR · ${ecb.rates.JPY.toFixed(2)} JPY ... OK`);
    return { rates: ecb.rates, source: 'ecb', label: `ECB ${ecb.date}` };
  }
  await say('  OFFLINE · USING BUILT-IN REFERENCE RATES ......... OK');
  return { rates: FALLBACK_RATES, source: 'builtin', label: 'built-in rates' };
}

// ---------------------------------------------------------------- sound

let audio: AudioContext | null = null;
function initAudioOnGesture(): void {
  const start = () => {
    if (!audio) {
      try {
        audio = new AudioContext();
      } catch {
        audio = null;
      }
    }
    audio?.resume().catch(() => undefined);
  };
  window.addEventListener('pointerdown', start, { once: true, capture: true });
  window.addEventListener('keydown', start, { once: true, capture: true });
}
function blip(freqs: number[], dur: number, type: OscillatorType, gain = 0.05): void {
  if (!audio || audio.state !== 'running') return;
  const t0 = audio.currentTime;
  freqs.forEach((f, i) => {
    const o = audio!.createOscillator();
    const g = audio!.createGain();
    o.type = type;
    o.frequency.value = f;
    const s = t0 + i * dur;
    g.gain.setValueAtTime(0, s);
    g.gain.linearRampToValueAtTime(gain, s + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, s + dur);
    o.connect(g).connect(audio!.destination);
    o.start(s);
    o.stop(s + dur + 0.02);
  });
}
const SOUNDS: Record<SoundKind, () => void> = {
  fill: () => blip([880, 1320], 0.07, 'square', 0.035),
  win: () => blip([660, 880, 1320], 0.08, 'triangle', 0.06),
  loss: () => blip([440, 330, 220], 0.09, 'sawtooth', 0.03),
  alert: () => blip([1200, 0, 1200, 0, 1200], 0.07, 'square', 0.04),
  error: () => blip([180, 140], 0.09, 'sawtooth', 0.04),
  click: () => blip([1400], 0.03, 'square', 0.02),
};

// ---------------------------------------------------------------- boot

export async function boot(): Promise<void> {
  const savedLang = load<Lang>('lang');
  setLang(savedLang === 'nl' || savedLang === 'en' ? savedLang : detectLang(navigator.language));
  document.documentElement.lang = getLang();
  startTranslation(document.body);
  const bootEl = $('boot');
  const bootLog = $('boot-log');
  let fast = reducedMotion();
  bootEl.addEventListener('click', () => (fast = true));
  const say = async (line: string) => {
    bootLog.textContent += tr(line) + '\n';
    await new Promise((r) => setTimeout(r, fast ? 0 : 140));
  };
  const paint = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

  await say('> NEONFX CORE v1.0 ................................. OK');
  const link = readBotLink();
  if (link) {
    // Served by the 24/7 bot: show the bot's market and account instead of a local simulator.
    await say('> CONNECTING TO YOUR 24/7 BOT ...');
    let dump: MarketDump | null = null;
    let live: LiveDump | null = null;
    for (let tries = 0; !dump || !live; tries++) {
      try {
        dump = await botGet<MarketDump>(link, '/api/market', 60_000);
        live = await botGet<LiveDump>(link, '/api/live?h=0');
      } catch {
        if (tries === 0) await say('  BOT NOT REACHABLE YET · RETRYING EVERY 5 SECONDS ...');
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
    await say(`  ${dump.label} · ${dump.real ? 'REAL PRICES' : 'SIMULATED PRICES'} ... OK`);
    await say(`> BOT ACCOUNT ${money(live.state.balance)} · ${live.state.positions.length} OPEN POSITIONS`);
    await say('> THE BOT TRADES 24/7. YOU SEE AND TRADE THE SAME ACCOUNT.');
    start(new RemoteMarket(dump), live.state, { link, live });
    bootEl.classList.add('done');
    setTimeout(() => (bootEl.hidden = true), fast ? 0 : 400);
    return;
  }
  const seed = await chooseSeed(say);
  await say('> SYNTHESIZING 250 TRADING DAYS × 16 PAIRS ...');
  await paint();
  const market = new MarketSim(seed, Date.now(), randomSeed());
  await say('  CROSS RATES LOCKED · NO TRIANGULAR ARBITRAGE ...... OK');
  const account = loadValid('account', parseState);
  const state = account.value ?? freshState();
  if (account.kept) await say('! SAVED ACCOUNT NOT USABLE · KEPT ASIDE · NEW ACCOUNT STARTED');
  await say(`> RISK ENGINE ARMED · STOP-OUT ${state.settings.stopOutLevel}% · GUARD ${state.guard.enabled ? 'ON' : 'OFF'}`);
  await say('> PAPER TRADING. NO REAL MONEY IS AT RISK.');
  start(market, state);
  bootEl.classList.add('done');
  setTimeout(() => (bootEl.hidden = true), fast ? 0 : 400);
}

// ---------------------------------------------------------------- app

function start(market: UiMarket, state: ReturnType<typeof freshState>, bot: { link: BotLink; live: LiveDump } | null = null): void {
  initAudioOnGesture();
  const prefs = loadPrefs();
  if (!bot) market.respectHours = !prefs.weekendPractice;
  const view = {
    quote: (s: string) => market.quote(s),
    mid: market.mid,
    now: () => market.time,
    isOpen: () => market.isOpen(),
    closedReason: () => market.closedReason?.() ?? null,
  };
  const remote = bot ? new RemoteEngine(state, view, bot.link) : null;
  if (remote && bot) remote.sync(bot.live);
  const engine: TradingEngine = remote ?? new TradingEngine(state, view);
  const remoteMarket = bot ? (market as RemoteMarket) : null;
  let configTimer: ReturnType<typeof setTimeout> | null = null;
  // The bot's autopilot is the only one: the browser autopilot tab gives way to the bot's.
  if (bot && prefs.tab === 'autopilot') prefs.tab = 'bot';
  if (!prefs.tradesTab) {
    // First visit since the Trades tab exists: start there.
    prefs.tradesTab = true;
    prefs.tab = 'trades';
  }
  const alertsRaw = load<PriceAlert[]>('alerts');
  const alerts: PriceAlert[] = Array.isArray(alertsRaw)
    ? alertsRaw.filter((a) => a && INSTRUMENTS.some((i) => i.symbol === a.symbol) && typeof a.price === 'number')
    : [];
  let alertId = alerts.reduce((m, a) => Math.max(m, a.id), 0);
  const chart = new CandleChart($<HTMLCanvasElement>('chart'), $('chart-wrap'));
  let accountDirty = false;

  // ---- toasts & log
  const toastsEl = $('toasts');
  const logEl = $('cmd-log');
  function toast(title: string, body: string, kind: ToastKind): void {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.innerHTML = `<b>${escapeHtml(title)}</b>${escapeHtml(body)}`;
    el.addEventListener('click', () => el.remove());
    toastsEl.prepend(el);
    while (toastsEl.children.length > 4) toastsEl.lastElementChild?.remove();
    setTimeout(() => el.remove(), kind === 'err' ? 6000 : 4200);
  }
  function log(text: string, kind: ToastKind = 'info'): void {
    const line = document.createElement('div');
    line.className = `l-${kind}`;
    line.innerHTML = `<span class="ts">${clock(Date.now())}</span>${escapeHtml(text)}`;
    logEl.append(line);
    while (logEl.children.length > 200) logEl.firstElementChild?.remove();
    logEl.scrollTop = logEl.scrollHeight;
  }

  const app: App = {
    market,
    bot: !!bot,
    engine,
    prefs,
    alerts,
    chart,
    chartSource: 'live',
    csv: null,
    marks: null,
    ghost: null,
    select,
    showCsvOnChart,
    chartKey: () => (app.chartSource === 'csv' ? 'csv' : `live:${prefs.symbol}:${prefs.tf}`),
    chartCandles: (): readonly Candle[] =>
      app.chartSource === 'csv' && app.csv ? app.csv.candles : market.series(prefs.symbol, prefs.tf),
    toast,
    log,
    sound: (k) => {
      if (prefs.sound) SOUNDS[k]();
    },
    savePrefs: () => save('ui', prefs),
    saveAccount: () => {
      if (!remote) {
        accountDirty = true;
        return;
      }
      // Bot mode: risk and account settings live on the bot.
      if (configTimer) clearTimeout(configTimer);
      configTimer = setTimeout(() => remote.pushConfig(), 400);
    },
    saveAlerts: () => save('alerts', alerts),
    deskChanged: () => desk.render(),
    placeOrder,
    nextAlertId: () => ++alertId,
    setTab,
    positionTag: () => null,
  };

  // ---- order placement (ticket, command line, keyboard)
  function placeOrder(o: OrderIntent): boolean {
    const sized = sizeOrder(engine, market, o);
    const fail = (msg: string) => {
      toast('Order rejected', msg, 'err');
      log(`REJECTED: ${msg}`, 'err');
      app.sound('error');
      return false;
    };
    if (!sized.ok) return fail(sized.error);
    const r = engine.submit({
      symbol: o.symbol,
      side: o.side,
      units: sized.units,
      type: o.type,
      price: o.price,
      slPips: o.slPips ?? null,
      tpPips: o.tpPips ?? null,
      trailPips: o.trailPips ?? null,
    });
    if (!r.ok) return fail(r.error);
    return true;
  }

  // ---- engine events
  engine.on((e: EngineEvent) => {
    switch (e.type) {
      case 'open': {
        const p = e.position;
        const inst = getInstrument(p.symbol);
        const msg = `${p.side.toUpperCase()} ${fmtLots(unitsToLots(p.units))} ${displaySymbol(p.symbol)} @ ${fmtPrice(p.entry, inst.digits)}${p.sl !== null ? ` · SL ${fmtPrice(p.sl, inst.digits)}` : ''}${p.tp !== null ? ` · TP ${fmtPrice(p.tp, inst.digits)}` : ''}`;
        toast(p.fromOrder ? `Order #${p.fromOrder} filled` : 'Filled', `#${p.id} ${msg}`, 'ok');
        log(`FILLED #${p.id} ${msg}`, 'ok');
        app.sound('fill');
        break;
      }
      case 'close': {
        const t = e.trade;
        const reason = { manual: 'closed', sl: 'stop loss', tp: 'take profit', trail: 'trailing stop', stopout: 'STOP-OUT', guard: 'risk guard', reverse: 'reversed', signal: 'strategy exit' }[t.reason];
        const msg = `#${t.positionId} ${displaySymbol(t.symbol)} ${moneySigned(t.net)} (${fmtPips(t.pips)} pips) · ${reason}`;
        toast(t.net >= 0 ? 'Closed in profit' : 'Closed at a loss', msg, t.net >= 0 ? 'ok' : t.reason === 'stopout' ? 'err' : 'warn');
        log(`CLOSED ${msg}`, t.net >= 0 ? 'ok' : 'warn');
        app.sound(t.net >= 0 ? 'win' : 'loss');
        break;
      }
      case 'order': {
        const o = e.order;
        const msg = `#${o.id} ${o.side.toUpperCase()} ${o.type.toUpperCase()} ${fmtLots(unitsToLots(o.units))} ${displaySymbol(o.symbol)} @ ${fmtPrice(o.price, getInstrument(o.symbol).digits)}`;
        toast('Order placed', msg, 'info');
        log(`PLACED ${msg}`, 'info');
        app.sound('click');
        break;
      }
      case 'cancel':
        toast('Order cancelled', `#${e.order.id} ${displaySymbol(e.order.symbol)}: ${e.reason}`, 'warn');
        log(`CANCELLED #${e.order.id}: ${e.reason}`, 'warn');
        break;
      case 'margin-call':
        toast('Margin call', `Margin level ${e.level.toFixed(0)}%. Stop-out at ${engine.state.settings.stopOutLevel}%`, 'err');
        log(`MARGIN CALL: level ${e.level.toFixed(0)}%`, 'err');
        app.sound('alert');
        break;
      case 'guard-lock':
        toast('Trading locked', `Risk guard: ${e.reason}. New orders are blocked until the next trading day.`, 'err');
        log(`RISK GUARD LOCK: ${e.reason}`, 'err');
        app.sound('alert');
        break;
      case 'reset':
        toast('Account reset', `Balance ${money(engine.state.balance)}`, 'info');
        log(`Account reset to ${money(engine.state.balance)}`, 'info');
        desk.renderRisk();
        break;
      case 'modify':
        break;
    }
    accountDirty = true;
    deskDirty = true;
  });

  // ---- header
  const mEls = {
    balance: $('m-balance'),
    equity: $('m-equity'),
    floating: $('m-floating'),
    day: $('m-day'),
    margin: $('m-margin'),
    free: $('m-free'),
    level: $('m-level'),
  };
  function renderHeader(): void {
    const m = engine.metrics();
    setText(mEls.balance, money(m.balance));
    setText(mEls.equity, money(m.equity));
    setSigned(mEls.floating, moneySigned(m.floating), m.floating);
    setSigned(mEls.day, `${moneySigned(m.dayPnl)} · ${pct(m.dayPnlPct, 2, true)}`, m.dayPnl);
    setText(mEls.margin, money(m.margin));
    setText(mEls.free, money(m.freeMargin));
    setText(mEls.level, Number.isFinite(m.marginLevel) ? `${m.marginLevel.toFixed(0)}%` : '—');
    mEls.level.classList.toggle('neg', m.marginLevel < engine.state.settings.marginCallLevel);
    const g = $('guard-chip');
    const d = engine.state.day;
    const gs = !engine.state.guard.enabled ? ['GUARD OFF', 'chip'] : d.locked ? ['GUARD LOCKED', 'chip bad'] : ['GUARD ARMED', 'chip ok'];
    setText(g, gs[0]);
    if (g.className !== gs[1]) g.className = gs[1];
  }
  const feed = $('feed-chip');
  feed.textContent = bot ? `BOT · ${market.seed.label}` : `SIM · ${market.seed.label}`;
  feed.className = 'chip info';
  feed.title = bot
    ? remoteMarket?.real
      ? 'Real prices from the broker feed of your 24/7 bot.'
      : "Prices from your 24/7 bot's simulator. It is not a live market feed."
    : 'Prices come from a simulator anchored to ' +
      (market.seed.source === 'ecb' ? 'European Central Bank reference rates.' : market.seed.source === 'resumed' ? 'your last session.' : 'built-in reference rates.') +
      ' It is not a live market feed.';

  // ---- mode chip: display only. In bot mode it shows what the last status that came in proves,
  // and only while that status is current (STATUS_AGE): an old one proves nothing about now.
  const modeEl = $('mode-chip');
  const modeText = $('mode-text');
  const modeDetail = $('mode-detail');
  const topEl = modeEl.parentElement ?? modeEl;
  let modeSnap: ModeStatus | null = null;
  let modeAt = 0;
  /** Status requests sent, and the newest of them whose answer the chip uses: an older one that comes in later is not. */
  let modeAsked = 0;
  let modeTaken = 0;
  /** The header's wrapped height and that of its last row (the chip), for the pinned row and scroll clearance (styles.css). */
  function pinHeader(): void {
    const h = topEl.getBoundingClientRect();
    const c = modeEl.getBoundingClientRect();
    if (!(h.height > 0)) return;
    const root = document.documentElement.style;
    const topH = `${Math.ceil(h.height)}px`;
    // The chip, the header's padding below it, and a little room above it.
    const pin = `${Math.min(Math.ceil(h.height), Math.max(0, Math.ceil(h.bottom - c.top) + 4))}px`;
    if (root.getPropertyValue('--top-h') !== topH) root.setProperty('--top-h', topH);
    if (root.getPropertyValue('--mode-pin') !== pin) root.setProperty('--mode-pin', pin);
    // Visible toasts (fixed, top right): the chip keeps clear of them, below (scrolling layout) or
    // left (desktop). Their box does not depend on the header, so this settles in one step.
    const t = toastsEl.children.length ? toastsEl.getBoundingClientRect() : null;
    const shown = !!t && t.height > 0 && t.width > 0;
    const toastsH = shown ? `${Math.max(0, Math.ceil(t.bottom) + 6)}px` : '0px';
    const toastsW = shown ? `${Math.max(0, Math.ceil(document.documentElement.clientWidth - t.left) + 6)}px` : '0px';
    if (root.getPropertyValue('--toasts-h') !== toastsH) root.setProperty('--toasts-h', toastsH);
    if (root.getPropertyValue('--toasts-w') !== toastsW) root.setProperty('--toasts-w', toastsW);
  }
  function renderMode(): void {
    const m = modeChip(bot ? { kind: 'remote', status: modeSnap, receivedAt: modeAt, now: Date.now() } : { kind: 'local' });
    setText(modeText, m.text);
    setText(modeDetail, m.detail);
    if (modeDetail.hidden !== !m.detail) modeDetail.hidden = !m.detail;
    if (modeEl.dataset.state !== m.state) modeEl.dataset.state = m.state;
    pinHeader();
  }
  /** Passes the bot's status on unchanged (also a failure), and keeps what the chip needs of it. */
  function tapStatus(p: Promise<BotStatus>): Promise<BotStatus> {
    const seq = ++modeAsked;
    return p.then((s) => {
      if (seq > modeTaken) {
        modeTaken = seq;
        modeSnap = modeStatusOf(s);
        modeAt = Date.now();
        try {
          renderMode();
        } catch {
          // The chip is drawn again within a second; the status still goes to the views.
        }
      }
      return s;
    });
  }
  renderMode();
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => pinHeader()).observe(topEl);
  new MutationObserver(() => pinHeader()).observe(toastsEl, { childList: true });
  // The pinned header sits above the viewport except for the chip, so the browser cannot scroll a
  // focused header control into view itself: scroll to where that control is in the page's flow.
  topEl.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!(el instanceof Element) || el.getBoundingClientRect().top >= 0) return;
    topEl.style.position = 'static';
    const y = el.getBoundingClientRect().top;
    topEl.style.position = '';
    if (Number.isFinite(y) && y < 0) window.scrollBy(0, y - 8);
  });
  window.addEventListener('resize', pinHeader);

  // The views and the 3D world are set up further down; the toggles above them only use it once it exists.
  let deck: Deck | null = null;

  // ---- language
  const langBtn = $('lang-toggle');
  const syncLangBtn = () => {
    langBtn.textContent = getLang() === 'nl' ? 'NL' : 'EN';
    langBtn.title = getLang() === 'nl' ? 'Language: Nederlands. Click for English' : 'Language: English. Click for Dutch';
    if (getLang() === 'nl') langBtn.title = tr(langBtn.title);
  };
  langBtn.addEventListener('click', () => {
    setLang(getLang() === 'nl' ? 'en' : 'nl');
    save('lang', getLang());
    applyLang();
    syncLangBtn();
    renderMode();
    chart.refresh();
    analysis.renderTech();
    desk.render();
    apPanel.render();
    botPanel.render();
    trades.render();
    help.render();
    deck?.render();
    renderTape();
    if (prefs.tab === 'performance') desk.renderPerformance();
    log(getLang() === 'nl' ? 'Taal: Nederlands' : 'Language: English', 'info');
  });
  syncLangBtn();

  // ---- fx & sound toggles
  const fxBtn = $('fx-toggle');
  const sndBtn = $('sound-toggle');
  function applyFx(): void {
    document.documentElement.classList.toggle('fx-off', !prefs.fx);
    fxBtn.setAttribute('aria-pressed', String(prefs.fx));
    sndBtn.setAttribute('aria-pressed', String(prefs.sound));
    chart.glow = prefs.fx;
    chart.request();
    deck?.setFx(prefs.fx);
  }
  fxBtn.addEventListener('click', () => {
    prefs.fx = !prefs.fx;
    applyFx();
    app.savePrefs();
  });
  sndBtn.addEventListener('click', () => {
    prefs.sound = !prefs.sound;
    applyFx();
    app.savePrefs();
    if (prefs.sound) SOUNDS.click();
  });
  applyFx();

  // ---- ticker tape
  const track = $('tape-track');
  const tapeCells: { sym: string; px: HTMLElement; chg: HTMLElement }[] = [];
  for (let copy = 0; copy < 2; copy++) {
    for (const inst of INSTRUMENTS) {
      const item = document.createElement('span');
      item.className = 'tape-item';
      item.innerHTML = `<b>${displaySymbol(inst.symbol)}</b><span></span><span></span>`;
      track.append(item);
      tapeCells.push({ sym: inst.symbol, px: item.children[1] as HTMLElement, chg: item.children[2] as HTMLElement });
    }
  }
  function dayChange(sym: string): number {
    const d1 = market.series(sym, 'D1');
    const q = market.quote(sym);
    const bar = d1[d1.length - 1];
    return bar && q ? ((q.bid - bar.o) / bar.o) * 100 : 0;
  }
  function renderTape(): void {
    for (const c of tapeCells) {
      const q = market.quote(c.sym);
      if (!q) continue;
      setText(c.px, fmtPrice(q.bid, getInstrument(c.sym).digits));
      const ch = dayChange(c.sym);
      setSigned(c.chg, `${ch >= 0 ? '▲' : '▼'} ${pct(Math.abs(ch), 2)}`, ch);
    }
  }

  // ---- market watch
  const watchBody = $('watch-body');
  watchBody.innerHTML = INSTRUMENTS.map(
    (i) =>
      `<tr data-s="${i.symbol}"><td class="pair">${i.base}<small>/${i.quote}</small></td><td class="r" data-c="bid"></td><td class="r" data-c="ask"></td><td class="r dim" data-c="spr"></td><td class="r" data-c="chg"></td></tr>`,
  ).join('');
  const watchRows = new Map<string, { tr: HTMLElement; bid: HTMLElement; ask: HTMLElement; spr: HTMLElement; chg: HTMLElement; last: number; flip: boolean }>();
  for (const tr of watchBody.querySelectorAll<HTMLTableRowElement>('tr')) {
    const q = (c: string) => tr.querySelector<HTMLElement>(`[data-c="${c}"]`)!;
    watchRows.set(tr.dataset.s!, { tr, bid: q('bid'), ask: q('ask'), spr: q('spr'), chg: q('chg'), last: NaN, flip: false });
  }
  watchBody.addEventListener('click', (e) => {
    const tr = (e.target as HTMLElement).closest<HTMLElement>('tr[data-s]');
    if (tr) select(tr.dataset.s!);
  });
  function renderWatch(full = false): void {
    for (const inst of INSTRUMENTS) {
      const r = watchRows.get(inst.symbol)!;
      const q = market.quote(inst.symbol);
      if (!q) continue;
      if (q.bid !== r.last || full) {
        const dir = Number.isNaN(r.last) ? 0 : Math.sign(q.bid - r.last);
        r.bid.innerHTML = priceHtml(q.bid, inst.digits);
        r.ask.innerHTML = priceHtml(q.ask, inst.digits);
        if (dir !== 0 && prefs.fx) {
          r.flip = !r.flip;
          const cls = dir > 0 ? (r.flip ? 'fu1' : 'fu2') : r.flip ? 'fd1' : 'fd2';
          r.bid.className = `r ${cls}`;
          r.ask.className = `r ${cls}`;
        }
        r.last = q.bid;
      }
      setText(r.spr, q.spread.toFixed(1));
      const ch = dayChange(inst.symbol);
      setSigned(r.chg, pct(ch, 2, true), ch);
      r.tr.classList.toggle('sel', app.chartSource === 'live' && inst.symbol === prefs.symbol);
    }
  }

  // ---- chart toolbar
  const symSel = $<HTMLSelectElement>('chart-symbol');
  function renderSymbolOptions(): void {
    symSel.innerHTML =
      INSTRUMENTS.map((i) => `<option value="${i.symbol}">${displaySymbol(i.symbol)}</option>`).join('') +
      (app.csv ? `<option value="__csv">CSV · ${escapeHtml(app.csv.name)}</option>` : '');
    symSel.value = app.chartSource === 'csv' ? '__csv' : prefs.symbol;
  }
  symSel.addEventListener('change', () => {
    if (symSel.value === '__csv') showCsvOnChart();
    else select(symSel.value);
  });
  const tfSeg = $('tf-seg');
  tfSeg.innerHTML = TIMEFRAMES.map((tf, i) => `<button type="button" data-v="${tf}" title="${tf} (key ${i + 1})">${tf}</button>`).join('');
  tfSeg.addEventListener('click', (e) => {
    const v = (e.target as HTMLElement).closest('button')?.dataset.v as Timeframe | undefined;
    if (v) select(prefs.symbol, v);
  });
  const typeSeg = $('type-seg');
  typeSeg.addEventListener('click', (e) => {
    const v = (e.target as HTMLElement).closest('button')?.dataset.v;
    if (v !== 'candles' && v !== 'heikin' && v !== 'line') return;
    prefs.chartType = v;
    chart.type = v;
    pressSeg(typeSeg, v);
    chart.refresh();
    app.savePrefs();
  });
  const ovSeg = $('ov-seg');
  function syncOverlayButtons(): void {
    for (const b of ovSeg.querySelectorAll<HTMLButtonElement>('button[data-v]')) {
      b.setAttribute('aria-pressed', String(prefs.overlays[b.dataset.v as keyof typeof prefs.overlays]));
    }
  }
  ovSeg.addEventListener('click', (e) => {
    const v = (e.target as HTMLElement).closest('button')?.dataset.v as keyof typeof prefs.overlays | undefined;
    if (!v) return;
    prefs.overlays[v] = !prefs.overlays[v];
    chart.overlays = { ...prefs.overlays };
    syncOverlayButtons();
    chart.request();
    app.savePrefs();
  });
  const lowerSel = $<HTMLSelectElement>('lower-sel');
  lowerSel.addEventListener('change', () => {
    prefs.lower = lowerSel.value as typeof prefs.lower;
    chart.lower = prefs.lower;
    chart.request();
    app.savePrefs();
  });
  $('zoom-in').addEventListener('click', () => chart.zoom(1.25));
  $('zoom-out').addEventListener('click', () => chart.zoom(1 / 1.25));
  $('go-live').addEventListener('click', () => chart.goLive());
  const goLiveBtn = $('go-live');
  chart.onFollowChange = (f) => goLiveBtn.setAttribute('aria-pressed', String(f));
  goLiveBtn.setAttribute('aria-pressed', 'true');

  chart.type = prefs.chartType;
  chart.overlays = { ...prefs.overlays };
  chart.lower = prefs.lower;
  pressSeg(typeSeg, prefs.chartType);
  syncOverlayButtons();
  lowerSel.value = prefs.lower;

  function loadChart(reset: boolean): void {
    if (app.chartSource === 'csv' && app.csv) {
      chart.title = `CSV ${app.csv.symbol ? displaySymbol(app.csv.symbol) : app.csv.name}`;
      chart.setQuote(null, null);
      chart.setData(app.csv.candles, app.csv.digits, tfForBarMs(app.csv.barMs), reset);
      setText($('chart-note'), `${app.csv.candles.length} imported bars · not live`);
    } else {
      const inst = getInstrument(prefs.symbol);
      chart.title = displaySymbol(prefs.symbol);
      chart.setData(market.series(prefs.symbol, prefs.tf), inst.digits, prefs.tf, reset);
      setText($('chart-note'), '');
    }
    pressSeg(tfSeg, app.chartSource === 'csv' ? '' : prefs.tf);
    renderSymbolOptions();
  }

  function select(symbol: string, tf: Timeframe = prefs.tf): void {
    const changed = symbol !== prefs.symbol || tf !== prefs.tf || app.chartSource !== 'live';
    prefs.symbol = symbol;
    prefs.tf = tf;
    app.chartSource = 'live';
    app.savePrefs();
    if (changed) {
      loadChart(true);
      ticket.refresh();
      analysis.renderTech();
      renderWatch(true);
    }
  }

  function showCsvOnChart(): void {
    if (!app.csv) return;
    apPanel.csvAvailable();
    app.chartSource = 'csv';
    loadChart(true);
    analysis.renderTech();
    renderWatch(true);
  }

  // ---- chart lines
  function chartLines(): PriceLine[] {
    if (app.chartSource !== 'live') return [];
    const th = getComputedStyle(document.documentElement);
    const c = (n: string, fb: string) => th.getPropertyValue(n).trim() || fb;
    const up = c('--up', '#00f0b5');
    const down = c('--down', '#ff2f7d');
    const warn = c('--warn', '#ffc23d');
    const accent = c('--accent', '#8a6bff');
    const dim = c('--dim', '#8f88bf');
    const lines: PriceLine[] = [];
    const sym = prefs.symbol;
    for (const p of engine.state.positions) {
      if (p.symbol !== sym) continue;
      const pl = engine.floating(p);
      lines.push({
        price: p.entry,
        color: p.side === 'buy' ? up : down,
        label: `#${p.id} ${p.side.toUpperCase()} ${fmtLots(unitsToLots(p.units))}  ${moneySigned(pl)}`,
        dash: [],
      });
      if (p.sl !== null) lines.push({ price: p.sl, color: down, label: `SL #${p.id}${p.trailPips ? ' trailing' : ''}` });
      if (p.tp !== null) lines.push({ price: p.tp, color: up, label: `TP #${p.id}` });
    }
    for (const o of engine.state.orders) {
      if (o.symbol !== sym) continue;
      lines.push({ price: o.price, color: warn, label: `#${o.id} ${o.side.toUpperCase()} ${o.type.toUpperCase()} ${fmtLots(unitsToLots(o.units))}`, dash: [2, 3] });
    }
    for (const a of alerts) {
      if (a.symbol !== sym || a.triggeredAt !== null) continue;
      lines.push({ price: a.price, color: accent, label: `ALERT ${a.cond === 'above' ? '≥' : '≤'}`, dash: [8, 3, 2, 3] });
    }
    if (app.ghost) {
      const t = prefs.ticket;
      const q = market.quote(sym);
      const inst = getInstrument(sym);
      if (q) {
        const entry = t.type === 'market' ? (app.ghost === 'buy' ? q.ask : q.bid) : Number(($<HTMLInputElement>('tk-price')).value);
        if (Number.isFinite(entry) && entry > 0) {
          const dir = app.ghost === 'buy' ? 1 : -1;
          const stop = t.sl > 0 ? t.sl : t.trailOn ? t.trail : 0;
          lines.push({ price: entry, color: dim, label: `PLAN ${app.ghost.toUpperCase()}`, dash: [1, 3] });
          if (stop) lines.push({ price: entry - dir * stop * inst.pip, color: down, label: `PLAN SL ${stop}p`, dash: [1, 3] });
          if (t.tp > 0) lines.push({ price: entry + dir * t.tp * inst.pip, color: up, label: `PLAN TP ${t.tp}p`, dash: [1, 3] });
        }
      }
    }
    return lines;
  }

  // ---- tabs
  const tabs = $('tabs');
  function setTab(tab: string): void {
    prefs.tab = tab;
    for (const b of tabs.querySelectorAll<HTMLButtonElement>('button[data-tab]')) {
      b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    }
    for (const p of document.querySelectorAll<HTMLElement>('.tabpane')) p.hidden = p.dataset.pane !== tab;
    if (tab === 'performance') desk.renderPerformance();
    if (tab === 'scanner') analysis.renderScanner();
    if (tab === 'correlation') analysis.renderCorrelation();
    if (tab === 'risk') desk.renderRisk();
    if (tab === 'autopilot') apPanel.render();
    if (tab === 'bot') botPanel.render();
    if (tab === 'trades') trades.render();
    app.savePrefs();
  }
  tabs.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-tab]')?.dataset.tab;
    if (t) setTab(t);
  });
  const maxBtn = $('desk-max');
  const applyDeskMax = () => {
    $('app').classList.toggle('desk-max', prefs.deskMax);
    maxBtn.setAttribute('aria-pressed', String(prefs.deskMax));
    maxBtn.title = prefs.deskMax ? 'Give the chart more room' : 'Give the desk more room';
  };
  maxBtn.addEventListener('click', () => {
    prefs.deskMax = !prefs.deskMax;
    applyDeskMax();
    app.savePrefs();
  });
  applyDeskMax();

  // ---- command line
  const cmdForm = $('cmd-form');
  const cmdInput = $<HTMLInputElement>('cmd-input');
  const history: string[] = [];
  let hIdx = -1;
  cmdForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = cmdInput.value.trim();
    if (!text) return;
    history.push(text);
    hIdx = history.length;
    cmdInput.value = '';
    log(`> ${text}`, 'info');
    runCommand(parseCommand(text));
  });
  cmdInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' && history.length) {
      hIdx = Math.max(0, hIdx - 1);
      cmdInput.value = history[hIdx] ?? '';
      e.preventDefault();
    } else if (e.key === 'ArrowDown' && history.length) {
      hIdx = Math.min(history.length, hIdx + 1);
      cmdInput.value = history[hIdx] ?? '';
      e.preventDefault();
    } else if (e.key === 'Escape') cmdInput.blur();
  });

  function runCommand(c: Command): void {
    const t = prefs.ticket;
    switch (c.kind) {
      case 'error':
        log(c.message, 'err');
        app.sound('error');
        return;
      case 'help':
        for (const l of HELP_LINES) log(l, 'info');
        log('Keys: Shift+B buy · Shift+S sell · 1–6 timeframe · [ ] previous/next pair · / command line · Esc cancel', 'info');
        return;
      case 'clear':
        logEl.innerHTML = '';
        return;
      case 'order': {
        const explicitStops = c.slPips !== undefined || c.tpPips !== undefined || c.trailPips !== undefined;
        const o: OrderIntent = {
          side: c.side,
          type: c.type,
          symbol: c.symbol ?? prefs.symbol,
          price: c.price,
          slPips: explicitStops ? (c.slPips ?? null) : t.sl > 0 ? t.sl : null,
          tpPips: explicitStops ? (c.tpPips ?? null) : t.tp > 0 ? t.tp : null,
          trailPips: explicitStops ? (c.trailPips ?? null) : t.trailOn && t.trail > 0 ? t.trail : null,
        };
        if (c.lots !== undefined) o.lots = c.lots;
        else if (c.riskPct !== undefined) o.riskPct = c.riskPct;
        else if (t.mode === 'risk') o.riskPct = t.risk;
        else o.lots = t.lots;
        if (!explicitStops && (o.slPips || o.tpPips || o.trailPips)) {
          log(`Using ticket stops: SL ${o.slPips ?? '—'} · TP ${o.tpPips ?? '—'}${o.trailPips ? ` · trail ${o.trailPips}` : ''}`, 'info');
        }
        placeOrder(o);
        return;
      }
      case 'close': {
        const tg = c.target;
        let closed;
        if (tg === 'all') closed = engine.closeWhere(() => true);
        else if (tg === 'winners') closed = engine.closeWhere((p) => engine.floating(p) > 0);
        else if (tg === 'losers') closed = engine.closeWhere((p) => engine.floating(p) < 0);
        else if ('id' in tg) {
          const r = engine.close(tg.id);
          if (!r.ok) log(r.error, 'err');
          return;
        } else closed = engine.closeWhere((p) => p.symbol === tg.symbol);
        log(`Closed ${closed.length} position${closed.length === 1 ? '' : 's'}`, closed.length ? 'ok' : 'warn');
        return;
      }
      case 'breakeven': {
        const ids = c.target === 'all' ? engine.state.positions.map((p) => p.id) : [c.target.id];
        for (const id of ids) {
          const r = engine.breakEven(id);
          log(r.ok ? `#${id} stop → break-even ${r.value.sl}` : r.error, r.ok ? 'ok' : 'warn');
        }
        if (!ids.length) log('No open positions', 'warn');
        return;
      }
      case 'cancel': {
        const ids = c.target === 'all' ? engine.state.orders.map((o) => o.id) : [c.target.id];
        for (const id of ids) {
          const r = engine.cancelOrder(id, 'Cancelled by you');
          if (!r.ok) log(r.error, 'err');
        }
        if (!ids.length) log('No pending orders', 'warn');
        return;
      }
      case 'reverse': {
        const r = engine.reverse(c.id);
        if (!r.ok) {
          log(r.error, 'err');
          app.sound('error');
        }
        return;
      }
      case 'chart':
        select(c.symbol ?? prefs.symbol, c.tf ?? prefs.tf);
        log(`Chart ${displaySymbol(prefs.symbol)} ${prefs.tf}`, 'info');
        return;
      case 'alert': {
        const symbol = c.symbol ?? prefs.symbol;
        const q = market.quote(symbol)!;
        const cond = c.cond ?? inferCondition(c.price, q.bid);
        const err = validateAlert(cond, c.price, q.bid);
        if (err) {
          log(err, 'err');
          return;
        }
        alerts.push({ id: ++alertId, symbol, cond, price: c.price, createdAt: Date.now(), triggeredAt: null });
        app.saveAlerts();
        desk.render();
        log(`Alert: ${displaySymbol(symbol)} bid ${cond === 'above' ? '≥' : '≤'} ${c.price}`, 'ok');
        return;
      }
      case 'risk':
        t.mode = 'risk';
        t.risk = c.pct;
        app.savePrefs();
        ticket.refresh();
        log(`Ticket sizing: ${c.pct}% of equity per trade`, 'ok');
        return;
      case 'auto':
        if (bot) {
          log(c.on === false ? 'Auto-trading of the 24/7 bot is always on' : 'The 24/7 bot trades automatically, 24/7', 'info');
          return;
        }
        if (c.on === undefined) {
          const n = autopilot!.liveDeployments().length;
          log(`Autopilot is ${autopilot!.config.enabled ? 'ON' : 'OFF'} · ${n} strateg${n === 1 ? 'y' : 'ies'} deployed · lab ${autopilot!.config.lab ? 'searching' : 'paused'}`, 'info');
        } else apPanel.setEnabled(c.on);
        return;
      case 'lab':
        if (bot) {
          if (c.on !== undefined) botPanel.setLab(c.on);
          else log('The strategy lab runs on the 24/7 bot: see the Autopilot 24/7 tab', 'info');
          return;
        }
        if (c.on === undefined) {
          const s = lab!.stats;
          log(s ? `Lab: generation ${s.generation}, ${s.tested} strategies tested, ${lab!.hof.length} on the leaderboard (${s.dataLabel})` : 'Lab starting', 'info');
        } else apPanel.setLab(c.on);
        return;
      case 'reset':
        if (!c.confirmed) {
          log('This wipes positions, orders and history. Type "reset confirm" (or "reset 25000 confirm").', 'warn');
          return;
        }
        engine.reset(c.balance ?? engine.state.settings.startBalance);
        return;
    }
  }

  // ---- keyboard
  window.addEventListener('keydown', (e) => {
    const target = e.target as HTMLElement;
    const typing = target.matches('input, select, textarea');
    if (e.key === 'Escape') {
      ticket.cancelConfirm();
      return;
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '/') {
      e.preventDefault();
      cmdInput.focus();
    } else if (e.key === 'B' && e.shiftKey) {
      ticket.trigger('buy');
    } else if (e.key === 'S' && e.shiftKey) {
      ticket.trigger('sell');
    } else if (e.key >= '1' && e.key <= '6') {
      select(prefs.symbol, TIMEFRAMES[Number(e.key) - 1]);
    } else if (e.key === '[' || e.key === ']') {
      const i = INSTRUMENTS.findIndex((x) => x.symbol === prefs.symbol);
      const n = INSTRUMENTS.length;
      select(INSTRUMENTS[(i + (e.key === ']' ? 1 : -1) + n) % n].symbol);
    }
  });

  // ---- autopilot + strategy lab
  // In bot mode the bot runs the autopilot and lab; the browser runs neither.
  let autopilot: Autopilot | null = null;
  let lab: LabClient | null = null;
  if (!bot) {
    const apSaved = loadValid('autopilot', parseAutopilotState).value ?? freshAutopilotState();
    const labSaved = load<{ hof?: Evaluation[]; stats?: Partial<LabStats> }>('lab');
    const lc = new LabClient({
      type: 'init',
      seed: randomSeed(),
      commission: engine.state.settings.commissionPerLot,
      hof: Array.isArray(labSaved?.hof) ? labSaved.hof : [],
      stats: labSaved?.stats ?? {},
      blacklist: apSaved.blacklist,
    });
    const ap = new Autopilot(apSaved, {
      engine,
      series: (s, tf) => market.series(s, tf),
      quote: (s) => market.quote(s),
      mid: market.mid,
      now: () => market.time,
      validate: (lesson, genomes) => lc.validate(lesson, genomes),
      settings: () => lc.settingsId(),
      scores: () => lc.scoresOn(),
      log: (msg, kind) => log(msg, kind),
    });
    engine.on((e) => {
      if (e.type === 'close') ap.onClose(e.trade);
    });
    app.positionTag = (id) => (ap.state.owned[String(id)] ? 'AUTO' : null);
    autopilot = ap;
    lab = lc;
  } else {
    app.positionTag = (id) => (remote!.owned.has(id) ? 'AUTO' : null);
    // One autopilot: hide the browser's own and show the bot's as "Autopilot 24/7".
    const apTab = document.querySelector<HTMLElement>('#tabs button[data-tab="autopilot"]');
    if (apTab) apTab.hidden = true;
    const botTab = document.querySelector<HTMLElement>('#tabs button[data-tab="bot"]');
    if (botTab) botTab.innerHTML = `${tr('Autopilot 24/7')} <b id="cnt-bot">—</b>`;
    const bar = $('tabs');
    const first = ['trades', 'positions', 'bot', 'performance'].map((t) => bar.querySelector<HTMLElement>(`button[data-tab="${t}"]`));
    for (const b of first.reverse()) if (b) bar.prepend(b);
  }

  // ---- modules
  const ticket = initTicket(app);
  const desk = initDesk(app);
  const analysis = initAnalysis(app);
  initBacktest(app);
  const apPanel =
    autopilot && lab
      ? initAutopilotPanel(app, autopilot, lab)
      : { render() {}, tick() {}, setEnabled() {}, setLab() {}, csvAvailable() {}, currentHof: () => [] };
  const botPanel = initBotPanel(app, bot?.link ?? null);
  // Why each trade was taken: from the bot (fetched when it changes) or the browser's own autopilot.
  let botNotes: Record<string, TradeNote> = {};
  let botDepStatus: Record<string, string> = {};
  let notesRev = -1;
  const noteSource: NoteSource = autopilot
    ? {
        get: (id) => autopilot!.state.notes[String(id)],
        status: (dep) => autopilot!.state.deployments.find((d) => d.id === dep)?.status ?? (autopilot!.state.retired.some((d) => d.id === dep) ? 'retired' : undefined),
      }
    : { get: (id) => botNotes[String(id)], status: (dep) => botDepStatus[dep] };
  const trades = initTrades(app, noteSource);
  const help = initHelp(!!bot);
  let deskDirty = false;

  // ---- the three views (overview, terminal, lab) and the 3D world behind them
  /** Without a bot: the browser's own account, autopilot and lab in the shape the bot reports them. */
  const localStatus = (): BotStatus => {
    const m = engine.metrics();
    const now = Date.now();
    const hist = engine.state.history;
    const hof = apPanel.currentHof();
    const stats = lab?.stats ?? null;
    const trading = autopilot?.liveDeployments() ?? [];
    const risk = engine.openRisk();
    const items = healthChecks({
      now,
      broker: null,
      simulator: true,
      hold: false,
      prices: { last: market.time, open: market.isOpen(), closedReason: null },
      lab: {
        running: lab?.running ?? false,
        perMinute: lab?.rate ?? 0,
        // The simulator's pairs, or the one pair of an imported file.
        data: stats && { kind: stats.dataKind, pairs: stats.bars > 0 ? 1 : 0, provisional: stats.provisional, retest: stats.retest, lastBar: stats.lastBar },
        error: '',
        skipped: [],
      },
      autopilot: {
        enabled: autopilot?.state.config.enabled ?? false,
        active: trading.filter((d) => d.status === 'active').length,
        probation: trading.filter((d) => d.status === 'probation').length,
        benched: autopilot?.state.blacklist.length ?? 0,
      },
      account: { open: engine.state.positions.length, unpriced: engine.unpriced(), locked: engine.state.guard.enabled && engine.state.day.locked ? engine.state.day.lockReason : '', risk },
      save: null,
    });
    return {
      health: { state: worst(items), items },
      risk,
      time: new Date(now).toISOString(),
      uptimeSec: 0,
      feed: market.seed.label,
      marketOpen: market.isOpen(),
      equityHistory: [],
      account: { ...m, marginLevel: Number.isFinite(m.marginLevel) ? m.marginLevel : null, trades: hist.length },
      positions: engine.state.positions.map((p) => ({
        id: p.id,
        symbol: p.symbol,
        side: p.side,
        lots: unitsToLots(p.units),
        entry: p.entry,
        sl: p.sl,
        tp: p.tp,
        pl: Math.round(engine.floating(p) * 100) / 100,
        autopilot: !!autopilot?.state.owned[String(p.id)],
      })),
      recentTrades: hist
        .slice(-20)
        .reverse()
        .map((t) => ({ closeTime: t.closeTime, symbol: t.symbol, side: t.side, lots: unitsToLots(t.units), net: t.net, r: t.r, reason: t.reason })),
      autopilot: {
        enabled: autopilot?.state.config.enabled ?? false,
        mode: autopilot?.state.config.mode ?? 'explore',
        timeframe: autopilot?.state.config.tf ?? 'H1',
        deployments: (autopilot?.state.deployments ?? []).map((d) => ({
          strategy: d.desc,
          status: d.status,
          note: d.note,
          liveTrades: d.live.n,
          avgR: Math.round(liveMean(d.live) * 100) / 100,
          net: Math.round(d.live.net * 100) / 100,
          riskPct: 0,
        })),
        lessons: [],
        counters: {},
      },
      lab: {
        running: autopilot?.state.config.lab ?? false,
        data: lab?.stats?.dataLabel ?? '',
        generation: lab?.stats?.generation ?? 0,
        tested: lab?.stats?.tested ?? 0,
        perMinute: lab?.rate ?? 0,
        ...(lab?.scoresOn() === undefined ? {} : { validated: hof.filter((e) => e.validated).length, robust: hof.filter((e) => e.robust).length }),
        evidence: evidenceOf(hof, stats?.tested ?? 0),
        best: hof.slice(0, 12).map((e) => ({
          strategy: e.desc,
          score: Math.round(e.score * 100) / 100,
          trainR: Math.round(e.train.meanR * 1000) / 1000,
          validR: Math.round(e.val.meanR * 1000) / 1000,
          holdoutR: Math.round(e.hold.meanR * 1000) / 1000,
          pairsPositive: '-',
          robust: e.robust,
          holdoutT: Math.round(tValue(e.hold) * 100) / 100,
          why: autopilot?.whyNot(e) ?? '',
        })),
      },
      broker: null,
      log: [],
      summary: {
        startBalance: engine.state.settings.startBalance,
        totalNet: Math.round(hist.reduce((a, t) => a + t.net, 0) * 100) / 100,
        wins: hist.filter((t) => t.net > 0).length,
        losses: hist.filter((t) => t.net <= 0).length,
        autoLocked: false,
        dayLocked: engine.state.guard.enabled && engine.state.day.locked,
        dayLockReason: engine.state.day.lockReason,
        nextDecision: 0,
        marketOpensAt: isFxOpen(now) ? null : nextFxChange(now),
        realPrices: false,
        labData: lab?.stats?.dataLabel ?? '',
      },
    };
  };
  deck = initDeck({
    status: bot ? () => tapStatus(botGet<BotStatus>(bot.link, '/api/status', 8000)) : async () => localStatus(),
    quotes: () =>
      INSTRUMENTS.map((i) => {
        const q = market.quote(i.symbol);
        return { symbol: i.symbol, bid: q?.bid ?? NaN, digits: i.digits, change: dayChange(i.symbol), spread: q ? (q.ask - q.bid) / i.pip : i.spread };
      }),
    openSymbol: (sym) => select(sym),
    research: bot ? () => botGet<ResearchDump>(bot.link, '/api/research', 8000).catch(() => null) : async () => null,
    view: prefs.view,
    fx: prefs.fx,
    onView: (v) => {
      prefs.view = v;
      app.savePrefs();
    },
  });

  loadChart(true);
  setTab(prefs.tab);
  trades.render();
  renderHeader();
  renderWatch(true);
  renderTape();
  ticket.tick();
  analysis.renderTech();
  analysis.renderSessions();
  analysis.renderStrength();
  if (bot) {
    log('NEONFX online, connected to your 24/7 bot. You see and trade the bot\'s account; it trades automatically around the clock. Type "help" for commands.', 'ok');
    log(`Price feed: ${market.seed.label}.`, 'info');
  } else {
    log('NEONFX online. Paper trading on a simulated feed. Type "help" for commands.', 'ok');
    log(`Price anchor: ${market.seed.label}. Spreads widen at the 17:00 New York rollover.`, 'info');
  }

  // ---- persistence
  let flushes = 0;
  function flush(): void {
    if (bot) return; // the bot keeps its own account; nothing to store in the browser
    if (accountDirty) {
      save('account', engine.state);
      accountDirty = false;
    }
    save('market', { t: market.time, rates: market.snapshotRates() });
    if (autopilot) save('autopilot', autopilot.state);
    if (lab && flushes++ % 10 === 0 && lab.stats) save('lab', { hof: lab.hof, stats: lab.stats });
  }
  setInterval(flush, 3000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', flush);

  // ---- bot mode: poll the bot's prices and account every second
  if (bot && remote && remoteMarket) {
    let inFlight = false;
    let fails = 0;
    let lastCandles = Date.now();
    remote.onRejected = (msg) => {
      toast('Bot refused', msg, 'err');
      log(`BOT REFUSED: ${msg}`, 'err');
      app.sound('error');
    };
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const d = await botGet<LiveDump>(bot.link, `/api/live?h=${remote.confirmed}`, 8000);
        remoteMarket.apply(d);
        if (remote.sync(d)) deskDirty = true;
        if (d.notesRev !== notesRev) {
          const want = d.notesRev;
          void botGet<NotesDump>(bot.link, '/api/notes')
            .then((n) => {
              botNotes = n.notes;
              botDepStatus = n.status;
              notesRev = want;
              trades.render();
            })
            .catch(() => undefined);
        }
        if (fails >= 3) {
          toast('Bot connected', 'Prices and account are live again', 'ok');
          log('Connection to the 24/7 bot restored', 'ok');
        }
        fails = 0;
        remoteMarket.connected = true;
      } catch {
        fails++;
        if (fails === 3) {
          remoteMarket.connected = false;
          toast('No connection to the bot', 'The bot keeps trading on the server. Reconnecting...', 'err');
          log('Connection to the 24/7 bot lost; retrying every second', 'err');
        }
      } finally {
        inFlight = false;
      }
    };
    remote.onSent = () => void poll();
    setInterval(() => void poll(), 1000);
    // After the tab slept, reload the candles so the chart has no gaps.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastCandles < 5 * 60_000) return;
      lastCandles = Date.now();
      void botGet<MarketDump>(bot.link, '/api/market', 60_000)
        .then((d) => {
          remoteMarket.loadCandles(d);
          loadChart(false);
          analysis.renderTech();
        })
        .catch(() => undefined);
    });
  }

  // ---- main loop
  let lastEvent = market.events.length ? market.events[market.events.length - 1].t : 0;
  let slow = 0;
  setInterval(() => {
    // Orders, stops and alerts are evaluated on every simulation step, so nothing is
    // skipped when the browser throttles a background tab and the loop catches up.
    const fired: PriceAlert[] = [];
    market.advanceTo(Date.now(), () => {
      engine.onTick();
      if (alerts.length) fired.push(...checkAlerts(alerts, (s) => market.quote(s), market.time));
    });
    autopilot?.onTick();
    for (const a of fired) {
      const msg = `${displaySymbol(a.symbol)} bid ${a.cond === 'above' ? '≥' : '≤'} ${a.price}`;
      toast('Price alert', msg, 'warn');
      log(`ALERT ${msg}`, 'warn');
      app.sound('alert');
    }
    if (fired.length) {
      app.saveAlerts();
      deskDirty = true;
    }
    for (const ev of market.events) {
      if (ev.t <= lastEvent) continue;
      lastEvent = ev.t;
      log(`VOLATILITY SPIKE (sim) ${ev.ccy} ${ev.pct >= 0 ? '+' : ''}${ev.pct.toFixed(2)}%`, 'warn');
    }
    if (engine.state.positions.length) accountDirty = true;
    if (deskDirty) {
      desk.render();
      trades.render();
      deskDirty = false;
    } else {
      desk.tick();
      trades.tick();
    }

    renderHeader();
    renderWatch();
    ticket.tick();
    if (app.chartSource === 'live') {
      const q = market.quote(prefs.symbol);
      chart.setQuote(q?.bid ?? null, q?.ask ?? null);
      chart.refresh();
    }
    chart.lines = chartLines();
    const tc = trades.chart();
    chart.zone = tc.zone;
    chart.setStudy(tc.study);
    chart.markers = app.marks && app.marks.key === app.chartKey() ? app.marks.markers : tc.markers;
    chart.request();

    slow++;
    if (slow % 4 === 0) {
      const closed = !market.isOpen();
      const waits = market.closedReason?.() ?? null;
      const note = $('chart-note');
      if (closed && app.chartSource === 'live') {
        setText(note, waits ?? `MARKET CLOSED · reopens in ${duration(nextFxChange(Date.now()) - Date.now())}`);
        note.classList.add('neg');
      } else if (note.classList.contains('neg')) {
        note.classList.remove('neg');
        setText(note, '');
      }
      if (bot) {
        const down = !remoteMarket!.connected;
        setText(feed, down ? 'BOT · NO CONNECTION' : waits ? 'BOT · TRADING WAITS' : `BOT · ${closed ? 'CLOSED' : market.seed.label}`);
        const fc = down || waits ? 'chip bad' : 'chip info';
        if (feed.className !== fc) feed.className = fc;
      } else setText(feed, `SIM · ${closed ? 'CLOSED' : market.seed.label}${market.respectHours ? '' : ' · WEEKEND PRACTICE'}`);
      const clk = $('clock');
      const html = `${clock(Date.now())}<small>UTC ${new Date().toISOString().slice(11, 16)}</small>`;
      if (clk.innerHTML !== html) clk.innerHTML = html;
      // Also while the status polls fail: a status older than STATUS_AGE turns the chip to unknown.
      renderMode();
      renderTape();
      analysis.renderSessions();
    }
    if (slow % 8 === 0) {
      analysis.renderTech();
      analysis.renderStrength();
      apPanel.tick();
    }
    if (slow % 20 === 0 && prefs.tab === 'scanner') analysis.renderScanner();
    if (slow % 40 === 0 && prefs.tab === 'correlation') analysis.renderCorrelation();
  }, TICK_MS);
}

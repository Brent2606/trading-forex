/**
 * The three views of the terminal and the 3D world behind them.
 *   Overview  the globe with the bot's state around it: how it is doing, what is open, where
 *             the market is awake, what the lab is doing;
 *   Terminal  the cockpit (chart, order ticket, tables);
 *   Lab       the research: what was tested and what came of it, what the bot's lab is trying
 *             right now, and the strategies on trial.
 * Written directly in both languages (the page translator skips these parts).
 */
import type { BotStatus } from '../core/botTypes';
import { EXTRA_CHECK, evidenceText } from '../core/evidence';
import { currentStatus, shownChecks, worst, type HealthItem, type HealthState } from '../core/health';
import { duration, escapeHtml, integer, money, moneySigned } from '../core/format';
import { displaySymbol } from '../core/instruments';
import { getLang, tr } from '../core/i18n';
import { isFxOpen, isSessionOpen, nextSessionChange, SESSIONS, zonedParts } from '../core/time';
import { $ } from './dom';
import { initWorld, type World, type WorldPick, type WorldView } from './world';

const L = (en: string, nl: string) => (getLang() === 'nl' ? nl : en);
const SESSION_ID: Record<string, string> = { SYDNEY: 'SYD', TOKYO: 'TYO', LONDON: 'LON', 'NEW YORK': 'NYC' };

type Text2 = { nl?: string; en?: string };
export interface ResearchEntry {
  id: string;
  date: string;
  verdict: 'none' | 'rejected' | 'small' | 'info' | 'pass' | 'running' | 'queued' | 'error';
  title: Text2;
  headline: Text2;
}
type LevelRow = { tested: number; s1: number; s2: number; s3: number; size?: number; luck1: number; luck2: number; luck3: number };
export interface SearchSummary {
  level: string;
  pos: number;
  size?: number;
  now?: Text2 | null;
  promising: number;
  levels: Record<string, LevelRow>;
  done: boolean;
}
type Refined = {
  date: string;
  from: Text2;
  to: Text2;
  tStart: number;
  tTrain: number;
  tF?: number | null;
  verdict: 'candidate' | 'held' | 'faded' | 'peak' | 'weak';
};
export interface DeepSummary {
  now?: Text2 | null;
  counts?: Record<string, number>;
  looked?: number;
  luck?: number;
  waiting?: number;
  results?: Refined[];
  candidates?: Refined[];
}
export interface ResearchDump {
  updated: number;
  runner?: { since: number; job: { id: string; title: Text2; started: number; line: string } | null; waiting: number };
  archive?: { feed: string; pairs: number; bars: number; from: number; to: number; at: number } | null;
  /** What the two lanes of the research lab run right now: the main search, and refining / single tests / the placebo yardstick. */
  lanes?: { search: { kind: string; since: number } | null; deep: { kind: 'job' | 'refine' | 'placebo'; since: number } | null };
  search?: SearchSummary | null;
  deep?: DeepSummary | null;
  placebo?: { search: SearchSummary | null; refine: DeepSummary | null };
  entries: ResearchEntry[];
}

export interface DeckQuote {
  symbol: string;
  bid: number;
  digits: number;
  /** Today's change in percent. */
  change: number;
  /** The spread right now, in pips. */
  spread: number;
}

export interface DeckSources {
  /** The bot's status, or what the browser's own account looks like in the same shape. */
  status(): Promise<BotStatus | null>;
  /** Prices of the pairs right now (the planets around the globe). */
  quotes?(): DeckQuote[];
  /** Opens a pair on the terminal's chart. */
  openSymbol?(symbol: string): void;
  /** The research journal (only the 24/7 bot has one). */
  research(): Promise<ResearchDump | null>;
  view: WorldView;
  fx: boolean;
  onView(v: WorldView): void;
}

export interface Deck {
  setView(v: WorldView): void;
  setFx(on: boolean): void;
  /** Re-renders in the current language. */
  render(): void;
}

const t2 = (t: Text2 | undefined) => escapeHtml((getLang() === 'nl' ? t?.nl : t?.en) ?? t?.en ?? t?.nl ?? '');
const signCls = (v: number) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
const R = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(2)}R`;
const shortStrategy = (s: string) => s.split(' · ')[0];

function when(ms: number): string {
  const d = new Date(ms);
  const days = getLang() === 'nl' ? ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'] : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return `${days[d.getDay()]} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function sparkline(points: [number, number][], start: number): string {
  if (points.length < 2) return `<p class="hud-empty">${L('The curve appears after the first hours.', 'De lijn verschijnt na de eerste uren.')}</p>`;
  const vs = points.map((p) => p[1]);
  const lo = Math.min(...vs, start);
  const hi = Math.max(...vs, start);
  const span = hi - lo || 1;
  const w = 320;
  const h = 64;
  const y = (v: number) => (h - 3 - ((v - lo) / span) * (h - 6)).toFixed(1);
  const path = vs.map((v, i) => `${((i / (vs.length - 1)) * w).toFixed(1)},${y(v)}`).join(' ');
  const up = vs[vs.length - 1] >= start;
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" class="spark ${up ? 'pos' : 'neg'}" role="img" aria-label="${L('Equity, hour by hour', 'Equity, per uur')}">
    <line x1="0" x2="${w}" y1="${y(start)}" y2="${y(start)}" class="base"/><polyline points="${path}"/></svg>`;
}

export function initDeck(src: DeckSources): Deck {
  const app = $('app');
  const nav = $('views');
  const ov = $('ov');
  const labv = $('labv');
  // The card that opens when something in the world is clicked.
  const card = document.createElement('aside');
  card.className = 'hud inspect';
  card.hidden = true;
  card.setAttribute('aria-live', 'polite');
  app.appendChild(card);
  let picked: WorldPick | null = null;
  const world: World | null = initWorld($<HTMLCanvasElement>('world'), $('world-labels'), (p) => {
    picked = p;
    renderCard();
  });
  document.documentElement.classList.toggle('no-webgl', !world);
  let view: WorldView = src.view;
  let fx = src.fx;
  let status: BotStatus | null = null;
  /** When the status came in. */
  let receivedAt = 0;
  let research: ResearchDump | null = null;
  let researchTried = false;

  function setView(v: WorldView, user = false): void {
    if (v !== view) closeCard();
    view = v;
    for (const k of ['overview', 'terminal', 'lab'] as const) app.classList.toggle(`v-${k}`, k === v);
    ov.hidden = v !== 'overview';
    labv.hidden = v !== 'lab';
    for (const b of nav.querySelectorAll<HTMLButtonElement>('button')) b.setAttribute('aria-selected', String(b.dataset.view === v));
    world?.setView(v);
    if (user) src.onView(v);
    render();
    // The chart sizes itself to its box: tell it the box is back.
    if (v === 'terminal') window.dispatchEvent(new Event('resize'));
  }

  nav.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-view]');
    if (b) setView(b.dataset.view as WorldView, true);
  });
  for (const root of [ov, labv]) {
    root.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-go]');
      if (b) setView(b.dataset.go as WorldView, true);
    });
  }
  card.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'close') closeCard();
    if (b.dataset.act === 'open' && b.dataset.sym) {
      src.openSymbol?.(b.dataset.sym);
      setView('terminal', true);
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && picked) closeCard();
  });

  // ---- cards lean towards the pointer, with a glint where the light would catch them
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let tilted: HTMLElement | null = null;
  let tilt: { root: HTMLElement; index: number; vars: [string, string][] } | null = null;
  function untilt(): void {
    tilted?.classList.remove('tilt');
    tilted = null;
    tilt = null;
  }
  for (const root of [ov, labv, card]) {
    root.addEventListener('pointermove', (e) => {
      if (!fx || calm || e.pointerType === 'touch') return;
      const el = (e.target as HTMLElement).closest<HTMLElement>('.hud');
      if (el !== tilted) {
        untilt();
        tilted = el;
        el?.classList.add('tilt');
      }
      if (!el) return;
      const r = el.getBoundingClientRect();
      const nx = (e.clientX - r.left) / r.width - 0.5;
      const ny = (e.clientY - r.top) / r.height - 0.5;
      const vars: [string, string][] = [
        ['--rx', `${(-ny * 7).toFixed(2)}deg`],
        ['--ry', `${(nx * 9).toFixed(2)}deg`],
        ['--gx', `${((nx + 0.5) * 100).toFixed(1)}%`],
        ['--gy', `${((ny + 0.5) * 100).toFixed(1)}%`],
      ];
      for (const [k, v] of vars) el.style.setProperty(k, v);
      tilt = { root, index: [...root.querySelectorAll('.hud')].indexOf(el), vars };
    });
    root.addEventListener('pointerout', (e) => {
      if (tilted && !tilted.contains(e.relatedTarget as Node | null)) untilt();
    });
  }
  /** The cards are drawn anew every few seconds: the one under the pointer keeps leaning. */
  function retilt(): void {
    if (!tilt) return;
    const el = tilt.root === card ? card : tilt.root.querySelectorAll<HTMLElement>('.hud')[tilt.index];
    if (!el) return;
    for (const [k, v] of tilt.vars) el.style.setProperty(k, v);
    el.classList.add('tilt');
    tilted = el;
  }

  // ---- the card of what was clicked in the world
  const CCYS: Record<string, string> = { SYD: 'AUD · NZD', TYO: 'JPY', LON: 'GBP · EUR · CHF', NYC: 'USD · CAD' };
  const SES: Record<string, string> = { SYD: 'SYDNEY', TYO: 'TOKYO', LON: 'LONDON', NYC: 'NEW YORK' };
  function closeCard(): void {
    if (!picked) return;
    picked = null;
    world?.release();
    renderCard();
  }
  function kv(items: [string, string, string?][]): string {
    return `<div class="kv">${items.map(([k, v, cls]) => `<div><small>${k}</small><b class="${cls ?? ''}">${v}</b></div>`).join('')}</div>`;
  }
  function renderCard(): void {
    const p = picked;
    card.hidden = !p || view === 'terminal';
    if (!p || card.hidden) return;
    const close = `<button type="button" class="x" data-act="close" aria-label="${L('Close', 'Sluiten')}">×</button>`;
    let html = '';
    if (p.kind === 'pair') {
      const q = src.quotes?.().find((x) => x.symbol === p.id);
      const mine = status?.positions.filter((x) => x.symbol === p.id) ?? [];
      const pl = mine.reduce((a, x) => a + x.pl, 0);
      html = `<small>${L('Currency pair', 'Valutapaar')}</small><h3>${displaySymbol(p.id)}</h3>
        ${kv([
          [L('Price', 'Koers'), q ? q.bid.toFixed(q.digits) : '—'],
          [L('Today', 'Vandaag'), q ? `${q.change >= 0 ? '+' : ''}${q.change.toFixed(2)}%` : '—', q ? signCls(q.change) : ''],
          [L('Spread', 'Spread'), q ? `${q.spread.toFixed(1)} pip` : '—'],
        ])}
        <p class="hud-say">${
          mine.length
            ? L(`The bot has ${mine.length} position${mine.length > 1 ? 's' : ''} open here: ${moneySigned(pl)}.`, `De bot heeft hier ${mine.length} positie${mine.length > 1 ? 's' : ''} open: ${moneySigned(pl)}.`)
            : L('The bigger and brighter a planet, the more its pair moved today.', 'Hoe groter en feller een planeet, hoe meer het paar vandaag bewoog.')
        }</p>
        <button type="button" class="hud-go" data-act="open" data-sym="${escapeHtml(p.id)}">${L('Open in the terminal', 'Open in de terminal')} →</button>`;
    } else if (p.kind === 'city') {
      const ses = SESSIONS.find((x) => x.name === SES[p.id]);
      const now = Date.now();
      if (ses) {
        const open = isSessionOpen(ses, now);
        const z = zonedParts(now, ses.tz);
        const city = getLang() === 'nl' ? ses.city.replace('Tokyo', 'Tokio').replace('London', 'Londen') : ses.city;
        html = `<small>${L('Trading session', 'Handelssessie')}</small><h3>${city}</h3>
          ${kv([
            [L('Now', 'Nu'), open ? L('open', 'open') : L('closed', 'dicht'), open ? 'pos' : ''],
            [open ? L('Closes in', 'Sluit over') : L('Opens in', 'Opent over'), duration(nextSessionChange(ses, now) - now)],
            [L('Local time', 'Lokale tijd'), `${String(z.hour).padStart(2, '0')}:${String(z.minute).padStart(2, '0')}`],
          ])}
          <p class="hud-say">${L(`Most traded here: ${CCYS[p.id]}. When two sessions overlap, the market is at its busiest and spreads are at their narrowest.`, `Hier wordt vooral ${CCYS[p.id]} verhandeld. Als twee sessies tegelijk open zijn, is de markt het drukst en zijn de spreads het kleinst.`)}</p>`;
      }
    } else if (p.kind === 'position') {
      const x = status?.positions[p.index];
      if (x && x.symbol === p.id) {
        html = `<small>${L('Open position', 'Open positie')}${x.autopilot ? L(' · the bot', ' · de bot') : ''}</small><h3>${displaySymbol(x.symbol)} <span class="dir ${x.side}">${x.side === 'buy' ? L('BUY', 'KOOP') : L('SELL', 'VERKOOP')}</span></h3>
          ${kv([
            [L('Result', 'Resultaat'), moneySigned(x.pl), signCls(x.pl)],
            [L('Size', 'Grootte'), `${x.lots.toFixed(2)} lot`],
            [L('In at', 'Ingestapt'), String(x.entry)],
          ])}
          <p class="hud-say">${L('The arc runs from the currency that was sold to the one that was bought.', 'De boog loopt van de munt die verkocht is naar de munt die gekocht is.')} ${
            x.sl !== null || x.tp !== null ? `${L('Stop', 'Stop')} ${x.sl ?? '—'} · ${L('target', 'doel')} ${x.tp ?? '—'}.` : ''
          }</p>
          <button type="button" class="hud-go" data-act="open" data-sym="${escapeHtml(x.symbol)}">${L('Open in the terminal', 'Open in de terminal')} →</button>`;
      }
    } else if (p.kind === 'strategy') {
      const d = status?.autopilot.deployments[p.index];
      if (d) {
        const st = d.status === 'probation' ? L('on trial', 'op proef') : d.status === 'active' ? L('active', 'actief') : d.status === 'benched' ? L('benched', 'op de bank') : escapeHtml(d.status);
        html = `<small>${L('Strategy', 'Strategie')} · ${st}</small><h3>${escapeHtml(shortStrategy(d.strategy))}</h3>
          ${kv([
            ['Trades', integer(d.liveTrades)],
            [L('Per trade', 'Per trade'), d.liveTrades ? R(d.avgR) : '—', signCls(d.avgR)],
            [L('Result', 'Resultaat'), d.liveTrades ? moneySigned(d.net) : '—', signCls(d.net)],
          ])}
          <p class="hud-say">${escapeHtml(d.note || L('Trades with a small stake until real trades show whether it works.', 'Handelt met een kleine inzet tot echte trades laten zien of hij werkt.'))}</p>`;
      }
    }
    if (!html) {
      card.hidden = true;
      return;
    }
    card.innerHTML = close + html;
    retilt();
  }
  document.addEventListener('keydown', (e) => {
    const el = e.target as HTMLElement | null;
    if (e.altKey && !e.ctrlKey && !e.metaKey && ['1', '2', '3'].includes(e.key) && !(el && /INPUT|TEXTAREA|SELECT/.test(el.tagName))) {
      e.preventDefault();
      setView((['overview', 'terminal', 'lab'] as const)[Number(e.key) - 1], true);
    }
  });

  // The terminal's cockpit leans a little with the pointer (the CSS reads --px and --py).
  let lean = 0;
  window.addEventListener(
    'pointermove',
    (e) => {
      if (view !== 'terminal' || lean) return;
      lean = requestAnimationFrame(() => {
        lean = 0;
        app.style.setProperty('--px', ((e.clientX / window.innerWidth) * 2 - 1).toFixed(3));
        app.style.setProperty('--py', ((e.clientY / window.innerHeight) * 2 - 1).toFixed(3));
      });
    },
    { passive: true },
  );

  function renderNav(): void {
    const items: [WorldView, string][] = [
      ['overview', L('Overview', 'Overzicht')],
      ['terminal', 'Terminal'],
      ['lab', 'Lab'],
    ];
    nav.setAttribute('aria-label', L('View', 'Weergave'));
    nav.innerHTML = items
      .map(([v, label], i) => `<button type="button" data-view="${v}" aria-selected="${v === view}" title="Alt+${i + 1}">${label}</button>`)
      .join('');
  }

  // ------------------------------------------------------------------ checks
  const LED: Record<HealthState, string> = { ok: 'on', warn: 'idle', fail: 'bad', unknown: '' };
  /** A light that is only green when all of these checks passed. Without checks (an older bot) nothing is known. */
  function led(s: BotStatus, ids?: HealthItem['id'][]): string {
    const items = shownChecks(s.health?.items, receivedAt, Date.now()).filter((i) => !ids || i.id === 'status' || ids.includes(i.id));
    const bad = items.filter((i) => i.state !== 'ok').map((i) => `${tr(i.label)}: ${tr(i.text)}`);
    const title = bad.join('\n') || (items.length ? L('All checks passed', 'Alle controles geslaagd') : L('Not known', 'Niet bekend'));
    return `<i class="led ${LED[worst(items)]}" title="${escapeHtml(title)}"></i>`;
  }

  // ------------------------------------------------------------------ overview
  function renderOverview(s: BotStatus | null): void {
    if (!s) {
      ov.innerHTML = `<div class="ov-wait">${L('Waiting for the bot…', 'Wachten op de bot…')}</div>`;
      return;
    }
    const a = s.account;
    const sum = s.summary;
    const start = sum?.startBalance ?? a.balance;
    const total = a.equity - start;
    const now = Date.now();
    const real = sum?.realPrices ?? false;
    const say: string[] = [];
    const stale = !currentStatus(receivedAt, now);
    if (stale) say.push(L('The bot only trades with practice money. The figures here are the last ones it sent.', 'De bot handelt alleen met oefengeld. De cijfers hier zijn de laatste die hij stuurde.'));
    else if (s.closedReason) say.push(L('The bot only trades with practice money.', 'De bot handelt alleen met oefengeld.'), `${tr(s.closedReason)}.`);
    else say.push(
      real
        ? L('The bot trades by itself, with practice money, on real prices.', 'De bot handelt zelf, met oefengeld, op echte koersen.')
        : L('The bot trades by itself, with practice money, on simulated prices.', 'De bot handelt zelf, met oefengeld, op gesimuleerde koersen.'),
    );
    if (stale || s.closedReason) {
      // Said above. When the market opens makes no difference now.
    } else if (!s.marketOpen && sum?.marketOpensAt)
      say.push(L(`The market is closed and opens ${when(sum.marketOpensAt)} (in ${duration(sum.marketOpensAt - now)}).`, `De markt is dicht en gaat ${when(sum.marketOpensAt)} weer open (over ${duration(sum.marketOpensAt - now)}).`));
    else if (sum?.dayLocked) say.push(L('Trading is paused for today: the daily loss limit was reached.', 'Handelen is voor vandaag gepauzeerd: de daglimiet voor verlies is bereikt.'));
    else if (sum?.nextDecision) say.push(L(`It looks at the market again in ${duration(Math.max(0, sum.nextDecision - now))}.`, `Hij kijkt over ${duration(Math.max(0, sum.nextDecision - now))} weer naar de markt.`));
    const count = (status: string) => s.autopilot.deployments.filter((d) => d.status === status).length;
    // At most three, the worst first: the Autopilot tab of the terminal shows them all.
    const alerts = [...shownChecks(s.health?.items, receivedAt, now)]
      .filter((i) => i.state === 'fail' || i.state === 'warn')
      .sort((x, y) => Number(y.state === 'fail') - Number(x.state === 'fail'))
      .slice(0, 3)
      .map((i) => `<p class="hud-say">${i.state === 'fail' ? '✕' : '!'} <b>${escapeHtml(tr(i.label))}</b>: ${escapeHtml(tr(i.text))}</p>`)
      .join('');

    const pos = s.positions.length
      ? s.positions
          .map(
            (p) =>
              `<li><span class="pair">${displaySymbol(p.symbol)}</span><span class="dir ${p.side}">${p.side === 'buy' ? L('BUY', 'KOOP') : L('SELL', 'VERKOOP')}</span><span class="lots">${p.lots.toFixed(2)}</span><b class="${signCls(p.pl)}">${moneySigned(p.pl)}</b></li>`,
          )
          .join('')
      : `<li class="hud-empty">${L('Nothing open right now.', 'Er staat nu niets open.')}</li>`;
    const trades = s.recentTrades.length
      ? s.recentTrades
          .slice(0, 5)
          .map(
            (t) =>
              `<li><span class="pair">${displaySymbol(t.symbol)}</span><span class="dir ${t.side}">${t.side === 'buy' ? L('BUY', 'KOOP') : L('SELL', 'VERKOOP')}</span><span class="lots">${when(t.closeTime)}</span><b class="${signCls(t.net)}">${moneySigned(t.net)}</b></li>`,
          )
          .join('')
      : `<li class="hud-empty">${L('No closed trades yet.', 'Nog geen gesloten trades.')}</li>`;
    const sessions = SESSIONS.map((ses) => {
      const open = isSessionOpen(ses, now);
      const next = nextSessionChange(ses, now);
      const city = getLang() === 'nl' ? ses.city.replace('Tokyo', 'Tokio').replace('London', 'Londen') : ses.city;
      return `<li class="${open ? 'open' : ''}"><i></i><span class="pair">${city}</span><span class="lots">${open ? L('open', 'open') : L('closed', 'dicht')}</span><b>${open ? L('closes', 'sluit') : L('opens', 'opent')} ${L('in', 'over')} ${duration(next - now)}</b></li>`;
    }).join('');
    const passed = research?.entries.filter((e) => e.verdict === 'pass').length ?? 0;
    const tested = research?.entries.filter((e) => !['running', 'queued', 'info'].includes(e.verdict)).length ?? 0;

    ov.innerHTML = `
      <div class="ov-col ov-left">
        <article class="hud hud-bot">
          <header class="hud-h">${led(s)}${L('Your bot', 'Je bot')}<span class="hud-note">${escapeHtml(s.feed)}</span></header>
          <div class="hud-eq">
            <small>Equity</small>
            <strong>${money(a.equity)}</strong>
            <span class="delta ${signCls(total)}">${moneySigned(total)} · ${total >= 0 ? '+' : ''}${((total / start) * 100).toFixed(2)}% ${L('since the start', 'sinds de start')}</span>
          </div>
          ${sparkline(s.equityHistory, start)}
          <div class="hud-row">
            <div><small>${L('Today', 'Vandaag')}</small><b class="${signCls(a.dayPnl)}">${moneySigned(a.dayPnl)}</b></div>
            <div><small>${L('Open result', 'Open resultaat')}</small><b class="${signCls(a.floating)}">${moneySigned(a.floating)}</b></div>
            <div><small>${L('Trades', 'Trades')}</small><b>${a.trades}${sum ? ` <em>${sum.wins} ${L('won', 'winst')} · ${sum.losses} ${L('lost', 'verlies')}</em>` : ''}</b></div>
          </div>
          <p class="hud-say">${say.join(' ')}</p>
          ${alerts}
        </article>
        <article class="hud">
          <header class="hud-h">${L('Open positions', 'Open posities')}<span class="hud-note">${s.positions.length}</span></header>
          <ul class="hud-list">${pos}</ul>
        </article>
      </div>
      <div class="ov-center"><span class="ov-hint">${L('drag to turn · scroll to zoom · click the planets, cities and arcs', 'sleep om te draaien · scroll om te zoomen · klik op planeten, steden en bogen')}</span></div>
      <div class="ov-col ov-right">
        <article class="hud">
          <header class="hud-h">${L('Markets right now', 'Markten nu')}<span class="hud-note">${isFxOpen(now) ? L('forex is open', 'forex is open') : L('forex is closed', 'forex is dicht')}</span></header>
          <ul class="hud-list sessions">${sessions}</ul>
        </article>
        <article class="hud hud-lab">
          <header class="hud-h">${led(s, ['lab', 'data'])}Lab<span class="hud-note">${s.lab.running ? L('searching day and night', 'zoekt dag en nacht') : L('paused', 'gepauzeerd')}</span></header>
          <div class="hud-row">
            <div><small>${L('Rules tried', 'Regels geprobeerd')}</small><b>${integer(s.lab.tested)} <em>${integer(s.lab.perMinute)} ${L('per minute', 'per minuut')}</em></b></div>
            <div><small>${L('Passed the check', 'Controle gehaald')}</small><b>${s.lab.validated === undefined ? '—' : integer(s.lab.validated)}</b></div>
            <div><small>${L('Trading', 'Handelen')}</small><b>${count('active')} <em>${L('active', 'actief')} · ${count('probation')} ${L('on trial', 'op proef')}</em></b></div>
          </div>
          <p class="hud-say">${
            research
              ? passed
                ? L(`${tested} lines of research tested, ${passed} reached the bar.`, `${tested} onderzoekslijnen getest, ${passed} haalde de lat.`)
                : L(`${tested} lines of research tested. None has a proven edge yet.`, `${tested} onderzoekslijnen getest. Nog geen enkele heeft een bewezen voordeel.`)
              : L('The lab tries new trading rules on price history, around the clock.', 'Het lab probeert dag en nacht nieuwe handelsregels uit op koershistorie.')
          }</p>
          <button type="button" class="hud-go" data-go="lab">${L('Open the lab', 'Open het lab')} →</button>
        </article>
        <article class="hud">
          <header class="hud-h">${L('Latest trades', 'Laatste trades')}</header>
          <ul class="hud-list">${trades}</ul>
          <button type="button" class="hud-go" data-go="terminal">${L('Open the terminal', 'Open de terminal')} →</button>
        </article>
      </div>`;
  }

  // ------------------------------------------------------------------ lab
  const VERDICT: Record<ResearchEntry['verdict'], [en: string, nl: string]> = {
    none: ['No edge', 'Geen voordeel'],
    rejected: ['Was luck', 'Bleek toeval'],
    small: ['Small edge', 'Klein voordeel'],
    info: ['Measurement', 'Meting'],
    pass: ['Bar reached', 'Lat gehaald'],
    running: ['Running now', 'Loopt nu'],
    queued: ['In the queue', 'In de wachtrij'],
    error: ['Stopped', 'Vastgelopen'],
  };

  function renderLab(s: BotStatus | null): void {
    const entries = research?.entries ?? [];
    const count = (v: ResearchEntry['verdict'][]) => entries.filter((e) => v.includes(e.verdict)).length;
    const tested = count(['none', 'rejected', 'small', 'pass']);
    const passed = count(['pass']);
    const job = research?.runner?.job ?? null;
    const waiting = research?.runner?.waiting ?? 0;
    const headline = !research
      ? L('The research journal lives on the 24/7 bot', 'Het onderzoekslogboek staat op de 24/7-bot')
      : passed
        ? L(`${passed} test reached the bar`, `${passed} test haalde de lat`)
        : L('No proven edge yet', 'Nog geen bewezen voordeel');
    const sub = !research
      ? L('Open the terminal from the bot to see what was tested.', 'Open de terminal vanaf de bot om te zien wat er getest is.')
      : passed
        ? L('Reaching the bar makes it a candidate. It still has to hold up on new prices before the bot may trade it.', 'De lat halen maakt het een kandidaat. Het moet daarna nog standhouden op nieuwe koersen voordat de bot ermee mag handelen.')
        : L(
            `${tested} lines of research have been tested against a bar fixed in advance. None earns enough after costs to rely on. The search goes on.`,
            `${tested} onderzoekslijnen zijn getest tegen een vooraf vastgelegde lat. Geen enkele verdient na kosten genoeg om op te vertrouwen. Het zoeken gaat door.`,
          );
    const chips = research
      ? [
          [tested, L('tested', 'getest'), ''],
          [passed, L('reached the bar', 'lat gehaald'), passed ? 'pos' : ''],
          [count(['small']), L('small edge', 'klein voordeel'), 'warn'],
          [count(['rejected']), L('was luck', 'bleek toeval'), 'neg'],
          [waiting + (job ? 1 : 0), L('in the queue', 'in de wachtrij'), 'cyan'],
        ]
          .map(([n, label, cls]) => `<span class="lchip ${cls}"><b>${n}</b>${label}</span>`)
          .join('')
      : '';
    const runner = !research
      ? ''
      : job
        ? `<i class="led on"></i>${L('single test', 'losse test')}: ${t2(job.title)}`
        : L('single tests: none waiting', 'losse tests: geen in de wachtrij');

    // ---- the two lanes of the research lab
    const sr = research?.search ?? null;
    const dp = research?.deep ?? null;
    const lanes = research?.lanes;
    const total = (k: keyof LevelRow) => Object.values(sr?.levels ?? {}).reduce((a, r) => a + (Number(r[k]) || 0), 0);
    const approx = (v: number) => (v < 0.05 ? '0' : v < 10 ? v.toFixed(1).replace('.', getLang() === 'nl' ? ',' : '.') : integer(Math.round(v)));
    const luckEm = (v: number) => `<em>${L('luck alone', 'toeval alleen')} ≈ ${approx(v)}</em>`;
    const VER: Record<Refined['verdict'], [string, string]> = {
      candidate: ['Candidate', 'Kandidaat'],
      held: ['Partly held', 'Hield deels stand'],
      faded: ['Fell away', 'Viel weg'],
      peak: ['Lone peak', 'Toevalspiek'],
      weak: ['Too weak', 'Te zwak'],
    };
    const tnum = (v: number | null | undefined) => (v === null || v === undefined ? '—' : v.toFixed(1).replace('.', getLang() === 'nl' ? ',' : '.'));
    const searchCard = research
      ? `<article class="hud">
          <header class="hud-h"><i class="led ${lanes?.search ? 'on' : 'idle'}"></i>${L('Main search', 'Hoofdonderzoek')}<span class="hud-note">${
            sr ? `${L('level', 'niveau')} ${escapeHtml(sr.level)} · ${integer(sr.pos)} / ${integer(sr.size ?? 0)} ${L('signals', 'signalen')}` : L('starting', 'start op')
          }</span></header>
          <div class="hud-row">
            <div><small>${L('Rules tested', 'Regels getest')}</small><b>${integer(total('tested'))}</b></div>
            <div><small>${L('Through sieve 1', 'Door zeef 1')}</small><b>${integer(total('s1'))}${luckEm(total('luck1'))}</b></div>
            <div><small>${L('Through all three', 'Door alle drie')}</small><b class="${total('s3') ? 'pos' : ''}">${integer(total('s3'))}${luckEm(total('luck3'))}</b></div>
          </div>
          <p class="hud-say">${
            lanes?.search && sr?.now
              ? `${L('Now', 'Nu')}: ${t2(sr.now)}`
              : L('Tries simple trading rules one after another, on 26 markets, and never stops.', 'Probeert eenvoudige handelsregels een voor een uit, op 26 markten, en stopt nooit.')
          }</p>
        </article>`
      : '';
    const deepKind = lanes?.deep?.kind;
    const counts = dp?.counts ?? {};
    const refinedN = Object.values(counts).reduce((a, b) => a + b, 0);
    const recent = (dp?.results ?? [])
      .slice(0, 4)
      .map(
        (r) =>
          `<li class="v-${r.verdict}"><span class="j-chip">${L(...VER[r.verdict])}</span>${t2(r.to)}<br><span class="dim">t ${tnum(r.tStart)} → ${tnum(r.tTrain)} ${L('on the years it was tuned on', 'op de jaren waarop bijgesteld')}${
            r.tF !== undefined && r.tF !== null ? ` · ${L('2023 to now', '2023 tot nu')}: t ${tnum(r.tF)}` : ''
          }</span></li>`,
      )
      .join('');
    const pl = research?.placebo?.search ?? null;
    const plTested = Object.values(pl?.levels ?? {}).reduce((a, r) => a + r.tested, 0);
    const plPassed = Object.values(pl?.levels ?? {}).reduce((a, r) => a + r.s1, 0);
    const plLuck = Object.values(pl?.levels ?? {}).reduce((a, r) => a + r.luck1, 0);
    const deepCard = research
      ? `<article class="hud">
          <header class="hud-h"><i class="led ${lanes?.deep ? 'on' : 'idle'}"></i>${L('Refining', 'Verdieping')}<span class="hud-note">${
            deepKind === 'refine'
              ? L('refining', 'verfijnt')
              : deepKind === 'placebo'
                ? L('measuring luck on placebo prices', 'meet toeval op nepkoersen')
                : deepKind === 'job'
                  ? L('single test', 'losse test')
                  : L('waiting for promising rules', 'wacht op beloftevolle regels')
          } · ${integer(dp?.waiting ?? 0)} ${L('waiting', 'wachten')}</span></header>
          <div class="hud-row">
            <div><small>${L('Promising found', 'Beloftevol gevonden')}</small><b>${integer(sr?.promising ?? 0)}</b></div>
            <div><small>${L('Refined', 'Verfijnd')}</small><b>${integer(refinedN)}</b></div>
            <div><small>${L('Candidates', 'Kandidaten')}</small><b class="${counts.candidate ? 'pos' : ''}">${integer(counts.candidate ?? 0)}${luckEm(dp?.luck ?? 0)}</b></div>
          </div>
          <p class="hud-say">${
            deepKind === 'refine' && dp?.now
              ? `${L('Now', 'Nu')}: ${t2(dp.now)}`
              : L(
                  'Rules that show some promise are adjusted step by step on the older years, then tested once on 2023 to now. What clears the bar there is a candidate: it does not trade until it has held on new prices.',
                  'Regels die wat belofte tonen worden stap voor stap bijgesteld op de oudere jaren en daarna één keer getoetst op 2023 tot nu. Wat daar de lat haalt is een kandidaat: die handelt pas als hij ook op nieuwe koersen standhoudt.',
                )
          }</p>
          ${recent ? `<ul class="refines">${recent}</ul>` : ''}
          ${
            plTested
              ? `<p class="hud-say foot">${L(
                  `Yardstick on placebo prices (direction scrambled): ${integer(plPassed)} of ${integer(plTested)} rules through sieve 1, luck alone says about ${approx(plLuck)}.`,
                  `IJking op nepkoersen (richting door elkaar gegooid): ${integer(plPassed)} van ${integer(plTested)} regels door zeef 1, toeval alleen zegt ongeveer ${approx(plLuck)}.`,
                )}</p>`
              : ''
          }
        </article>`
      : '';
    const journal = entries.length
      ? entries
          .map((e) => {
            const [en, nl] = VERDICT[e.verdict] ?? VERDICT.none;
            return `<li class="j-${e.verdict}"><div class="j-top"><span class="j-chip">${L(en, nl)}</span><strong>${t2(e.title)}</strong><time>${escapeHtml(e.date)}</time></div><p>${t2(e.headline)}</p></li>`;
          })
          .join('')
      : `<li class="hud-empty">${L('Nothing here yet.', 'Hier staat nog niets.')}</li>`;
    const arch = research?.archive;
    const archive = arch
      ? L(
          `Every night the newest real prices are filed for later tests: ${integer(arch.bars)} hourly bars of ${arch.pairs} pairs so far.`,
          `Elke nacht worden de nieuwste echte koersen bewaard voor latere tests: tot nu toe ${integer(arch.bars)} uurkoersen van ${arch.pairs} paren.`,
        )
      : '';

    const lab = s?.lab;
    const best = lab?.best.length
      ? `<thead><tr><th>${L('Rule', 'Regel')}</th><th class="r">${L('Practice', 'Oefendata')}</th><th class="r">${L('Check', 'Controle')}</th><th class="r" title="${escapeHtml(tr(EXTRA_CHECK))}">${L('Extra check', 'Extra controle')}</th></tr></thead><tbody>` +
        lab.best
          .slice(0, 6)
          .map(
            (b) =>
              `<tr><td title="${escapeHtml(b.strategy)}">${escapeHtml(shortStrategy(b.strategy))}${b.robust ? ' <span class="tagr">✓</span>' : ''}${b.why ? `<small>${escapeHtml(tr(b.why))}</small>` : ''}</td><td class="r ${signCls(b.trainR)}">${R(b.trainR)}</td><td class="r ${signCls(b.validR)}">${R(b.validR)}</td><td class="r ${signCls(b.holdoutR)}">${R(b.holdoutR)}</td></tr>`,
          )
          .join('') +
        '</tbody>'
      : `<tbody><tr><td class="hud-empty">${L('The lab has not found anything worth showing yet.', 'Het lab heeft nog niets gevonden dat het tonen waard is.')}</td></tr></tbody>`;
    const deps = s?.autopilot.deployments.length
      ? `<thead><tr><th>${L('Strategy', 'Strategie')}</th><th>${L('Status', 'Status')}</th><th class="r">Trades</th><th class="r">${L('Per trade', 'Per trade')}</th><th class="r">${L('Result', 'Resultaat')}</th></tr></thead><tbody>` +
        s.autopilot.deployments
          .map((d) => {
            const st =
              d.status === 'probation' ? L('on trial', 'op proef') : d.status === 'active' ? L('active', 'actief') : d.status === 'benched' ? L('benched', 'op de bank') : escapeHtml(d.status);
            return `<tr><td title="${escapeHtml(d.strategy)}">${escapeHtml(shortStrategy(d.strategy))}</td><td>${st}</td><td class="r">${d.liveTrades}</td><td class="r ${signCls(d.avgR)}">${d.liveTrades ? R(d.avgR) : '—'}</td><td class="r ${signCls(d.net)}">${d.liveTrades ? moneySigned(d.net) : '—'}</td></tr>`;
          })
          .join('') +
        '</tbody>'
      : `<tbody><tr><td class="hud-empty">${L('No strategy is on trial right now.', 'Er staat nu geen strategie op proef.')}</td></tr></tbody>`;

    labv.innerHTML = `
      <div class="lab-col lab-left">
        <article class="hud lab-head">
          <small>${L('State of the research', 'Stand van het onderzoek')}</small>
          <strong class="${passed ? 'pos' : ''}">${headline}</strong>
          <p>${sub}</p>
          <div class="lchips">${chips}</div>
        </article>
        ${searchCard}
        ${deepCard}
        <article class="hud grow">
          <header class="hud-h">${L('Research journal', 'Onderzoekslogboek')}<span class="hud-note">${runner}</span></header>
          <ul class="journal">${journal}</ul>
          ${archive ? `<p class="hud-say foot">${archive}</p>` : ''}
        </article>
      </div>
      <div class="lab-center"></div>
      <div class="lab-col lab-right">
        <article class="hud hud-lab">
          <header class="hud-h">${s ? led(s, ['lab', 'data']) : '<i class="led"></i>'}${L("The bot's lab", 'Het lab van de bot')}<span class="hud-note">${lab?.running ? L('searching day and night', 'zoekt dag en nacht') : L('paused', 'gepauzeerd')}</span></header>
          <div class="hud-row">
            <div><small>${L('Rules tried', 'Regels geprobeerd')}</small><b>${integer(lab?.tested ?? 0)}</b></div>
            <div><small>${L('Per minute', 'Per minuut')}</small><b>${integer(lab?.perMinute ?? 0)}</b></div>
            <div><small>${L('Round', 'Ronde')}</small><b>${integer(lab?.generation ?? 0)}</b></div>
          </div>
          <p class="hud-say">${L(
            'The lab keeps trying new trading rules on price history. Whatever looks good goes on trial with a small stake; only real trades prove anything. A rule that scores well on practice data and badly on the extra check was luck.',
            'Het lab probeert steeds nieuwe handelsregels uit op koershistorie. Wat er goed uitziet gaat op proef met een kleine inzet; pas echte trades bewijzen iets. Een regel die goed scoort op oefendata en slecht op de extra controle was toeval.',
          )}</p>
          ${lab?.data ? `<p class="hud-say foot">${L('Data', 'Data')}: ${escapeHtml(lab.data)}</p>` : ''}
        </article>
        <article class="hud grow">
          <header class="hud-h">${L('Best rules found', 'Beste gevonden regels')}<span class="hud-note">${L('result per trade', 'resultaat per trade')}</span></header>
          ${lab?.evidence ? `<p class="hud-say">${escapeHtml(tr(evidenceText(lab.evidence)))}. ${escapeHtml(tr(EXTRA_CHECK))}.</p>` : ''}
          <div class="hud-scroll"><table class="hud-tbl">${best}</table></div>
        </article>
        <article class="hud grow">
          <header class="hud-h">${L('On trial with the bot', 'Op proef bij de bot')}</header>
          <div class="hud-scroll"><table class="hud-tbl">${deps}</table></div>
        </article>
      </div>`;
  }

  function feedWorld(s: BotStatus | null): void {
    if (!world) return;
    const now = Date.now();
    world.update({
      now,
      sessions: SESSIONS.map((ses) => ({
        id: SESSION_ID[ses.name] ?? ses.name,
        label: getLang() === 'nl' ? ses.city.replace('Tokyo', 'Tokio').replace('London', 'Londen') : ses.city,
        open: isSessionOpen(ses, now),
      })),
      positions: s?.positions.map((p) => ({ symbol: p.symbol, side: p.side, pl: p.pl })) ?? [],
      lab: { running: s?.lab.running ?? false, perMinute: s?.lab.perMinute ?? 0, best: s?.lab.best.map((b) => ({ robust: b.robust, score: b.score })) ?? [] },
      strategies: s?.autopilot.deployments.map((d) => ({ label: shortStrategy(d.strategy), avgR: d.avgR, trades: d.liveTrades, benched: d.status === 'benched' })) ?? [],
      quotes: (src.quotes?.() ?? []).map((q) => ({ symbol: q.symbol, change: q.change })),
    });
  }

  function render(): void {
    renderNav();
    // A scrolled list keeps its place across the periodic refresh.
    const keep = view === 'lab' ? (labv.querySelector('.journal')?.scrollTop ?? 0) : 0;
    if (view === 'overview') renderOverview(status);
    if (view === 'lab') {
      renderLab(status);
      const j = labv.querySelector('.journal');
      if (j) j.scrollTop = keep;
    }
    if (tilt && tilt.root !== card) retilt();
    if (picked) renderCard();
    feedWorld(status);
  }

  async function poll(): Promise<void> {
    try {
      status = await src.status();
      receivedAt = Date.now();
    } catch {
      /* Keep the last one. Its checks are not shown any more once it is old (shownChecks). */
    }
    if (!researchTried || view === 'lab' || !research) {
      researchTried = true;
      try {
        research = (await src.research()) ?? research;
      } catch {
        /* older bots have no journal */
      }
    }
    if (document.visibilityState === 'visible') render();
  }

  renderNav();
  setView(view);
  world?.setEnabled(src.fx);
  void poll();
  setInterval(() => void poll(), 5000);

  return {
    setView: (v) => setView(v),
    setFx: (on) => {
      fx = on;
      if (!on) untilt();
      world?.setEnabled(on);
    },
    render,
  };
}

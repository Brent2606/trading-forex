import type { OpenRisk } from './account';
import { isFxOpen } from './time';

/** `unknown`: there is nothing to judge by. It is never shown as if the check had passed. */
export type HealthState = 'ok' | 'unknown' | 'warn' | 'fail';

export interface HealthItem {
  id: 'mode' | 'broker' | 'prices' | 'data' | 'lab' | 'autopilot' | 'account' | 'save' | 'status';
  label: string;
  state: HealthState;
  text: string;
}

export interface HealthInput {
  now: number;
  /** The broker that is set up, or null without one. `demo`: that was checked when it connected. */
  broker: { name: string; connected: boolean; demo: boolean; mirror: boolean; error: string; nextTry: number } | null;
  /** The prices come from the simulator. Without it and without a broker there are none. */
  simulator: boolean;
  /** The owner has to choose a saved account first: the one that is shown may be the wrong one. */
  hold: boolean;
  prices: { last: number; open: boolean; closedReason: string | null };
  lab: {
    running: boolean;
    perMinute: number;
    /** Null until the lab has reported. */
    data: { kind: 'sim' | 'real'; pairs: number; provisional: boolean; retest: number; lastBar: number } | null;
    /** Why the last load of the history failed ('' = it did not), and files that are not used, with the reason. */
    error: string;
    skipped: readonly string[];
  };
  /** `benched`: stopped for good on their own results. */
  autopilot: { enabled: boolean; active: number; probation: number; benched: number };
  account: { open: number; unpriced: readonly string[]; locked: string; risk: OpenRisk };
  /** Null where the state is not saved to a file. */
  save: { at: number; error: string; problem: string } | null;
}

const MIN = 60_000;
/** Trading also stops when the last price is older. */
const PRICE_AGE = 2 * MIN;
/** The state is saved every 30 seconds. */
const SAVE_AGE = 2 * MIN;
/** A weekend with holidays stays under this. */
const BAR_AGE = 5 * 24 * 60 * MIN;

const when = (t: number) => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
/** Recent enough, and not from the future: then one of the clocks is wrong. */
const fresh = (t: number, now: number, max: number) => t > 0 && now - t < max && t - now < MIN;
const ago = (ms: number) => (ms < 2 * MIN ? `${Math.max(0, Math.round(ms / 1000))} seconds` : `${Math.round(ms / MIN)} minutes`);

/**
 * What the bot can say about itself. A check is `ok` only when what it stands for has really
 * been seen: a number that is missing, not finite or too old never passes.
 */
export function healthChecks(x: HealthInput): HealthItem[] {
  const items: HealthItem[] = [];
  const add = (id: HealthItem['id'], label: string, [state, text]: [HealthState, string]) => void items.push({ id, label, state, text });
  add('mode', 'Paper mode', mode(x));
  add('broker', 'Broker connection', broker(x));
  add('prices', 'Prices', prices(x));
  add('data', 'History', data(x));
  add('lab', 'Lab', lab(x));
  add('autopilot', 'Autopilot', autopilot(x));
  add('account', 'Account and risk', account(x));
  add('save', 'Saved state', save(x));
  return items;
}

const ORDER: readonly HealthState[] = ['ok', 'unknown', 'warn', 'fail'];

/** The worst of all checks: `ok` only when every one of them is. Without any check there is nothing known. */
export function worst(items: readonly HealthItem[]): HealthState {
  return items.length ? ORDER[Math.max(...items.map((i) => ORDER.indexOf(i.state)))] : 'unknown';
}

/** The terminal asks for the status every five seconds. One older than this says nothing about now. */
export const STATUS_AGE = 20_000;

/** A status received at `received` still counts. */
export function currentStatus(received: number, now: number): boolean {
  return fresh(received, now, STATUS_AGE);
}

/**
 * The checks as they may be shown now. When the status is too old (the bot or the connection
 * with it is gone) they are not: what was fine then is not known to be fine now. An older bot
 * does not report any.
 */
export function shownChecks(items: readonly HealthItem[] | undefined, received: number, now: number): readonly HealthItem[] {
  if (currentStatus(received, now)) return items ?? [];
  return [{ id: 'status', label: 'Status of the bot', state: 'fail', text: received > 0 ? `No status from the bot since ${when(received)}: what is shown here is old` : 'There is no status from the bot yet' }];
}

function mode({ broker: b, simulator }: HealthInput): [HealthState, string] {
  if (!b) return ['ok', simulator ? 'Paper account on simulated prices, without a broker' : 'Paper account. No broker is set up, so no order can be sent'];
  if (!b.connected) return ['ok', 'Paper account. No broker is connected, so no order can be sent'];
  if (!b.demo) return ['fail', `It is not known that the ${b.name} account is a demo account`];
  return b.mirror ? ['warn', `Paper account. Trades are also copied to the ${b.name} demo account`] : ['ok', `Paper account. The ${b.name} demo account only gives prices: no orders are sent`];
}

function broker({ broker: b, simulator, now }: HealthInput): [HealthState, string] {
  if (!b) return simulator ? ['unknown', 'No broker is set up'] : ['fail', 'No broker is set up, and the simulator is off'];
  if (b.connected) return b.error ? ['warn', b.error] : ['ok', `Connected with ${b.name}`];
  const next = b.nextTry > now ? `. Next attempt in ${ago(b.nextTry - now)}` : '';
  return ['fail', `Not connected with ${b.name}${b.error ? `: ${b.error}` : ''}${next}`];
}

function prices({ prices: p, now, broker: b, simulator }: HealthInput): [HealthState, string] {
  const last = p.last > 0 ? `. Last price: ${when(p.last)}` : '. There was no price yet';
  if (!p.open) return isFxOpen(now) || p.closedReason ? ['fail', `${p.closedReason ?? 'The market is not open'}${last}`] : ['unknown', `The market is closed for the weekend${last}`];
  if (!fresh(p.last, now, PRICE_AGE)) return ['fail', `The market counts as open, but there are no current prices${last}`];
  if (simulator) return ['warn', 'Simulated prices: not a market feed'];
  return b ? ['ok', `Real prices, the last one ${ago(now - p.last)} ago`] : ['fail', 'Prices come in, but it is not known where from'];
}

function data({ lab: l, now }: HealthInput): [HealthState, string] {
  const d = l.data;
  if (!d) return ['unknown', 'The lab has not reported yet'];
  const failed = l.error ? `. The last load failed: ${l.error}` : '';
  if (d.provisional) return ['warn', `Temporary prices: no strategy is chosen or replaced on them${failed}`];
  if (!(d.pairs > 0 && d.lastBar > 0)) return ['fail', `There is no price history${failed}`];
  if (d.retest !== 0) return ['warn', `${d.retest} rules wait for a new score: until then no strategy is chosen or replaced`];
  const until = `The newest bar is of ${when(d.lastBar)}`;
  if (l.error) return ['warn', `${until}${failed}`];
  if (now - d.lastBar >= BAR_AGE) return ['warn', `${until}: that is old`];
  if (l.skipped.length) return ['warn', `${until}. Not used: ${l.skipped.join('; ')}`];
  return d.kind === 'real' ? ['ok', `Real history of ${d.pairs} pairs. ${until}`] : ['warn', 'Simulated history: what the lab finds says nothing about the real market'];
}

function lab({ lab: l }: HealthInput): [HealthState, string] {
  if (!l.running) return ['warn', 'The search is paused'];
  if (!l.data) return ['unknown', 'The lab has not reported yet'];
  return l.perMinute > 0 ? ['ok', `Searching: ${l.perMinute} rules per minute`] : ['warn', 'The search is on, but no rule was tested in the last minute'];
}

function autopilot({ autopilot: a, account: c, prices: p }: HealthInput): [HealthState, string] {
  const strategies = `${a.active} active, ${a.probation} on probation, ${a.benched} benched`;
  if (!a.enabled) return ['warn', `Auto-trading is off (${strategies})`];
  if (c.locked) return ['warn', `The risk guard has locked trading for today: ${c.locked}`];
  if (p.closedReason) return ['warn', `Auto-trading is on, but waits for prices (${strategies})`];
  return a.active + a.probation > 0 ? ['ok', `Auto-trading is on: ${strategies}`] : ['unknown', 'Auto-trading is on, but there is no strategy yet'];
}

function account({ account: a, hold }: HealthInput): [HealthState, string] {
  if (hold) return ['fail', 'It is not known which saved account is the right one'];
  if (a.unpriced.length) return ['fail', `No valid price for ${a.unpriced.join(', ')}: the account can't be valued, so no new orders`];
  if (!a.open) return ['ok', 'No open positions'];
  if (!Number.isFinite(a.risk.pct)) return ['fail', 'The risk of the open positions is not known'];
  if (a.risk.withoutStop) return ['warn', `${a.risk.withoutStop} of ${a.open} open positions have no stop loss`];
  return ['ok', `${a.open} open, together ${a.risk.pct.toFixed(2)}% of the equity at risk down to their stops`];
}

function save({ save: s, now }: HealthInput): [HealthState, string] {
  if (!s) return ['unknown', 'Kept in this browser'];
  if (s.error) return ['fail', `The state is not saved: ${s.error}`];
  // What happened to the saved state at the start is shown at once, and not after the first save.
  if (!(s.at > 0)) return s.problem ? ['warn', s.problem] : ['unknown', 'Nothing was saved yet'];
  if (!fresh(s.at, now, SAVE_AGE)) return ['fail', `The state was last saved on ${when(s.at)}`];
  return s.problem ? ['warn', s.problem] : ['ok', `Saved ${ago(now - s.at)} ago`];
}

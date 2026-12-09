/**
 * Closed trades of the whole paper account over a recent window, from the account history
 * (`AccountState.history`): every close, also by hand, of deployments that are gone, and each
 * part of a partial close. Pure: it only reads the list.
 */
import { HISTORY_CAP } from './account';

/** Closed trades of one group in the window. */
export interface RecentCloseGroup {
  trades: number;
  /** Net result, summed in whole cents. */
  net: number;
}

/** Closed trades of the paper account in a window, by who closed them. */
export interface RecentCloses {
  /** Closed by a stop, target, trailing stop, exit signal, stop-out or the risk guard. */
  auto: RecentCloseGroup;
  /** Closed or reversed by hand. */
  manual: RecentCloseGroup;
  /** auto and manual together. */
  total: RecentCloseGroup;
  /** False when trades in the window may be missing (an unusable entry, or older entries dropped at the cap). */
  complete: boolean;
}

const MAX_NET = 1e9;
const AUTO = new Set(['sl', 'tp', 'trail', 'signal', 'stopout', 'guard']);
const MANUAL = new Set(['manual', 'reverse']);

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** Cents back to an amount, without a negative zero. */
const amount = (cents: number) => cents / 100 + 0;

/**
 * Closes after `nowMs - windowMs` (no upper bound), split into automatic and by hand. An entry
 * without a usable closeTime, or one in the window without a usable net or a known reason, is
 * left out and makes the result incomplete. When the history is at its cap and its oldest close
 * is inside the window, earlier closes in the window may have been dropped, so the result is
 * incomplete as well. Never throws, also not on a value that is not a list.
 */
export function summarizeRecentCloses(history: unknown, nowMs: number, windowMs: number): RecentCloses {
  let autoN = 0;
  let autoC = 0;
  let manualN = 0;
  let manualC = 0;
  let complete = true;
  const done = () => ({
    auto: { trades: autoN, net: amount(autoC) },
    manual: { trades: manualN, net: amount(manualC) },
    total: { trades: autoN + manualN, net: amount(autoC + manualC) },
    complete,
  });
  if (!Array.isArray(history)) {
    complete = false;
    return done();
  }
  const cutoff = nowMs - windowMs;
  let oldest = Infinity;
  const n = history.length;
  for (let i = 0; i < n; i++) {
    const e: unknown = history[i];
    if (typeof e !== 'object' || e === null || Array.isArray(e)) {
      complete = false;
      continue;
    }
    const r = e as { readonly closeTime?: unknown; readonly net?: unknown; readonly reason?: unknown };
    const closeTime = r.closeTime;
    if (!finite(closeTime)) {
      complete = false;
      continue;
    }
    if (closeTime < oldest) oldest = closeTime;
    if (!(closeTime > cutoff)) continue;
    const net = r.net;
    const reason = r.reason;
    if (!finite(net) || Math.abs(net) > MAX_NET || typeof reason !== 'string') {
      complete = false;
      continue;
    }
    if (AUTO.has(reason)) {
      autoN++;
      autoC += Math.round(net * 100);
    } else if (MANUAL.has(reason)) {
      manualN++;
      manualC += Math.round(net * 100);
    } else complete = false;
  }
  if (n >= HISTORY_CAP && Number.isFinite(oldest) && oldest > cutoff) complete = false;
  return done();
}

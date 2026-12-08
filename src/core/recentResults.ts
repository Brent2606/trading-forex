/**
 * Paper results of one deployment over a recent window, from the autopilot journal. Pure: it
 * only reads the journal.
 */

/** Mirrors the private JOURNAL_CAP in Autopilot.onClose (src/core/autopilot.ts): the newest entries it keeps. */
export const JOURNAL_CAP = 600;

/** Closed paper trades of one deployment in a window. */
export interface RecentResults {
  trades: number;
  wins: number;
  /** Net result, rounded to cents. */
  net: number;
  /** False when trades in the window may be missing (an unusable entry, or older entries dropped at the cap). */
  complete: boolean;
}

/** Only the fields read here; saved entries are not trusted to have usable values. */
type Entry = { readonly dep?: unknown; readonly closeTime?: unknown; readonly net?: unknown };

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Trades of `deploymentId` that closed after `nowMs - windowMs` (no upper bound). A matching
 * entry without a usable closeTime or net is left out and makes the result incomplete. When the
 * journal is at its cap and its oldest close (over all deployments) is inside the window,
 * earlier trades in the window may have been dropped, so the result is incomplete as well.
 */
export function summarizeRecentResults(journal: readonly Entry[], deploymentId: string, nowMs: number, windowMs: number): RecentResults {
  const cutoff = nowMs - windowMs;
  let trades = 0;
  let wins = 0;
  let sum = 0;
  let complete = true;
  let oldest = Infinity;
  for (const e of journal) {
    const closeTime = e?.closeTime;
    if (finite(closeTime) && closeTime < oldest) oldest = closeTime;
    if (e?.dep !== deploymentId) continue;
    const net = e.net;
    if (!finite(closeTime) || !finite(net)) {
      complete = false;
      continue;
    }
    if (!(closeTime > cutoff)) continue;
    trades++;
    if (net > 0) wins++;
    sum += net;
  }
  if (journal.length >= JOURNAL_CAP && Number.isFinite(oldest) && oldest > cutoff) complete = false;
  return { trades, wins, net: Math.round(sum * 100) / 100, complete };
}

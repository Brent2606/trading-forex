import { parseState } from '../src/core/account';
import { parseAutopilotState } from '../src/core/autopilot';
import type { Evaluation, LabStats } from '../src/core/lab';
import { isRecord } from '../src/core/record';
import { accountSummary } from './accountOrder';

/**
 * What is left of copying trades to a practice account, which earlier versions could do. Nothing
 * is done with it any more. It is kept, because those practice trades may still be open.
 */
export interface PracticeLinks {
  /** paper position id -> practice trade id */
  trades: Record<string, string>;
  /** last stop / target sent per paper position */
  sent: Record<string, { sl: number | null; tp: number | null }>;
}

/** Everything the bot keeps. What else is in a saved state, by a newer version, is kept as it is. */
export interface Saved {
  version: 1;
  /** Filled in by StateFile. */
  savedAt?: number;
  account: unknown;
  autopilot: unknown;
  market: { t: number; rates: unknown };
  lab: { hof: Evaluation[]; stats: Partial<LabStats> };
  /** Hourly equity snapshots [time, equity]. */
  equity?: [number, number][];
  report?: { day: number; equity: number; trades: number };
  mirror?: PracticeLinks;
}

const ruleIsSound = (e: unknown) => isRecord(e) && typeof e.id === 'string' && isRecord(e.genome) && typeof e.genome.strategy === 'string';

/**
 * Why a saved state can't be trusted, or '' when it can. That goes for all of it, and not only
 * for the account: starting with an empty part in the place of one that is missing or damaged
 * would forget what is banned, learned or found, and the next save would make that final.
 */
export function stateProblem(d: Partial<Saved>): string {
  if (d.version !== 1) return 'it was not saved by this version of the bot';
  if (!parseState(d.account)) return 'the account in it is missing or not valid';
  if (!parseAutopilotState(d.autopilot)) return 'the strategies in it are not valid';
  if (!isRecord(d.lab) || !isRecord(d.lab.stats) || !Array.isArray(d.lab.hof) || !d.lab.hof.every(ruleIsSound)) return 'the leaderboard in it is not valid';
  if (d.equity !== undefined && !Array.isArray(d.equity)) return 'the equity history in it is not valid';
  if (d.report !== undefined && !isRecord(d.report)) return 'the daily report in it is not valid';
  if (d.mirror !== undefined && !(isRecord(d.mirror) && isRecord(d.mirror.trades) && isRecord(d.mirror.sent))) return 'the links to the practice trades in it are not valid';
  return '';
}

/** A state in a few figures, for its owner to choose by: two with the same account can still differ. */
export function stateSummary(d: Partial<Saved>): string {
  const [account, ap] = [parseState(d.account), parseAutopilotState(d.autopilot)];
  const parts = account ? [accountSummary(account)] : [];
  if (ap) parts.push(`${ap.deployments.length} strategies, ${ap.retired.length} earlier ones, ${ap.lessons.length} lessons, ${ap.blacklist.length} benched for good`);
  if (isRecord(d.lab) && Array.isArray(d.lab.hof) && isRecord(d.lab.stats)) parts.push(`${d.lab.hof.length} rules on the leaderboard, ${d.lab.stats.tested ?? 0} tested`);
  return parts.join(', ');
}

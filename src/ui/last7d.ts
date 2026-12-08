import { moneySigned } from '../core/format';

/** What the 24/7 Bot tab shows for a strategy's paper results of the last seven days, as separate plain-text parts (no HTML). */
export type Last7dView =
  /** Missing (an older bot) or not valid: `Last 7 days: unknown`. */
  | { kind: 'unknown'; prefix: 'Last 7 days:'; value: 'unknown' }
  | { kind: 'empty'; prefix: 'Last 7 days:'; text: 'no closed trades'; incomplete: 'incomplete' | null }
  | {
      kind: 'trades';
      prefix: 'Last 7 days:';
      /** '1 trade' or '3 trades'. */
      count: string;
      /** Signed money, such as '+$12.40'. */
      amount: string;
      /** '67% wins'. */
      wins: string;
      incomplete: 'incomplete' | null;
    };

const PREFIX = 'Last 7 days:';
const UNKNOWN: Last7dView = { kind: 'unknown', prefix: PREFIX, value: 'unknown' };
const MAX_TRADES = 100_000;
const MAX_NET = 1e9;

const count = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;

/**
 * Turns the `last7d` of a deployment in /api/status into display parts. Takes the raw value as
 * it came in from the bot: anything missing or not valid gives `Last 7 days: unknown`. Never throws.
 */
export function formatLast7d(value: unknown): Last7dView {
  let trades: unknown, wins: unknown, net: unknown, complete: unknown;
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return UNKNOWN;
    const r = value as Record<string, unknown>;
    trades = r.trades;
    wins = r.wins;
    net = r.net;
    complete = r.complete;
  } catch {
    return UNKNOWN;
  }
  if (!count(trades, MAX_TRADES) || !count(wins, trades)) return UNKNOWN;
  if (typeof net !== 'number' || !Number.isFinite(net) || Math.abs(net) > MAX_NET) return UNKNOWN;
  if (typeof complete !== 'boolean') return UNKNOWN;
  const incomplete = complete ? null : 'incomplete';
  if (trades === 0) return { kind: 'empty', prefix: PREFIX, text: 'no closed trades', incomplete };
  return {
    kind: 'trades',
    prefix: PREFIX,
    count: trades === 1 ? '1 trade' : `${trades} trades`,
    amount: moneySigned(net),
    wins: `${Math.round((100 * wins) / trades)}% wins`,
    incomplete,
  };
}

/** The parts in display order; they are shown with a space after the prefix and ' · ' between the rest. */
export function last7dParts(v: Last7dView): { prefix: string; rest: string[] } {
  if (v.kind === 'unknown') return { prefix: v.prefix, rest: [v.value] };
  const rest = v.kind === 'empty' ? [v.text] : [v.count, v.amount, v.wins];
  if (v.incomplete) rest.push(v.incomplete);
  return { prefix: v.prefix, rest };
}

/** The whole line as plain text, such as `Last 7 days: 3 trades · +$12.40 · 67% wins`. */
export function last7dText(v: Last7dView): string {
  const { prefix, rest } = last7dParts(v);
  return `${prefix} ${rest.join(' · ')}`;
}

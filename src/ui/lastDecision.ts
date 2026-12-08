import { dateTime } from '../core/format';
import { displaySymbol } from '../core/instruments';

/** What the 24/7 Bot tab shows for a strategy's last judged signal, as separate plain-text parts (no HTML). */
export type LastDecisionView =
  /** The bot did not send the field (an older bot): `Last signal: unknown`. */
  | { kind: 'absent'; prefix: 'Last signal:'; value: 'unknown' }
  /** The bot sent null: no signal was judged in this run. */
  | { kind: 'none'; text: 'No signal judged since the bot started' }
  | {
      kind: 'record';
      prefix: 'Last signal:';
      /** Pair as shown (EUR/USD), or 'unknown'. */
      pair: string;
      /** Left out when missing or not valid. */
      side: 'BUY' | 'SELL' | null;
      /** Date and time, or 'unknown'. */
      time: string;
      outcome: 'Trade opened' | 'No trade' | 'Order rejected' | 'unknown';
      /** ' #1023' for an opened trade with a valid position id, else null. */
      position: string | null;
      reason: string;
    };

const UNKNOWN = 'unknown';
const PAIR_MAX = 20;
const REASON_MAX = 300;
const FROM = Date.UTC(2000, 0, 1);
const UNTIL = Date.UTC(2100, 0, 1);
const OUTCOMES = { opened: 'Trade opened', skipped: 'No trade', rejected: 'Order rejected' } as const;

const unknownRecord = (): LastDecisionView => ({
  kind: 'record',
  prefix: 'Last signal:',
  pair: UNKNOWN,
  side: null,
  time: UNKNOWN,
  outcome: UNKNOWN,
  position: null,
  reason: UNKNOWN,
});

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

/** Reads one field; a field that throws when read counts as missing, so the other fields still show. */
const field = (r: object, key: string): unknown => {
  try {
    return (r as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
};

/**
 * Turns the `lastDecision` of a deployment in /api/status into display parts. Takes the raw
 * value as it came in: each part is checked on its own, and what is missing or not valid shows
 * as 'unknown'. Never throws.
 */
export function formatLastDecision(value: unknown): LastDecisionView {
  if (value === undefined) return { kind: 'absent', prefix: 'Last signal:', value: UNKNOWN };
  if (value === null) return { kind: 'none', text: 'No signal judged since the bot started' };
  try {
    // Array.isArray throws on a revoked proxy: inside the try.
    if (typeof value !== 'object' || Array.isArray(value)) return unknownRecord();
    const symbol = text(field(value, 'symbol'));
    // Lengths in Unicode code points, so a character outside the BMP counts once and is never cut in half
    // (displaySymbol slices code units, so a symbol with such a character is shown as it is).
    const n = symbol === null ? 0 : [...symbol].length;
    const pair = symbol === null || n > PAIR_MAX ? UNKNOWN : n === symbol.length ? displaySymbol(symbol) : symbol;
    const s = field(value, 'side');
    const side = s === 'buy' ? 'BUY' : s === 'sell' ? 'SELL' : null;
    const at = field(value, 'at');
    const time = typeof at === 'number' && Number.isFinite(at) && at >= FROM && at < UNTIL ? dateTime(at) : UNKNOWN;
    const o = field(value, 'outcome');
    const outcome = o === 'opened' || o === 'skipped' || o === 'rejected' ? OUTCOMES[o] : UNKNOWN;
    const id = o === 'opened' ? field(value, 'positionId') : undefined;
    const position = typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? ` #${id}` : null;
    const why = text(field(value, 'reason'));
    const chars = why === null ? [] : [...why];
    const reason = why === null ? UNKNOWN : chars.length > REASON_MAX ? `${chars.slice(0, REASON_MAX).join('')}…` : why;
    return { kind: 'record', prefix: 'Last signal:', pair, side, time, outcome, position, reason };
  } catch {
    return unknownRecord();
  }
}

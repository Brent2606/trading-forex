import { moneySigned } from '../core/format';

/**
 * One line of the paper account's seven-day overview in the 24/7 Bot tab, as plain-text parts
 * (no HTML): the label, then the other parts, shown with a space after the label and ' · '
 * between the rest.
 */
export interface Closes7dLine {
  label: string;
  rest: string[];
}

const HEADING = 'Last 7 days, paper account:';
const WARNING = 'History incomplete: trades of these seven days may be missing';
const MAX_TRADES = 100_000;
const MAX_NET = 1e9;

const unknown = (): Closes7dLine[] => [{ label: HEADING, rest: ['unknown'] }];

/** A group's count and its net in whole cents, which are used both to check the total and to display. */
type Group = { trades: number; cents: number };

/**
 * A group as it came in, or null when it is not valid (also when it has no trades but its net
 * rounds to a nonzero amount). Reads each property once; may throw (caught by the caller).
 */
function group(v: unknown): Group | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const trades = r.trades;
  const net = r.net;
  if (typeof trades !== 'number' || !Number.isSafeInteger(trades) || trades < 0 || trades > MAX_TRADES) return null;
  if (typeof net !== 'number' || !Number.isFinite(net) || Math.abs(net) > MAX_NET) return null;
  const cents = Math.round(net * 100) + 0; // + 0 turns -0 into 0
  if (trades === 0 && cents !== 0) return null;
  return { trades, cents };
}

const plain = (v: unknown): boolean => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const countText = (n: number) => (n === 1 ? '1 trade' : `${n} trades`);

/**
 * Turns the `closes7d` of /api/status into display lines. Takes the raw value as it came in
 * from the bot: anything missing, not valid or whose total does not add up gives the single
 * line `Last 7 days, paper account: unknown`. Never throws.
 */
export function formatCloses7d(value: unknown): Closes7dLine[] {
  let auto: Group | null, manual: Group | null, total: Group | null, complete: unknown;
  try {
    if (!plain(value)) return unknown();
    const r = value as Record<string, unknown>;
    auto = group(r.auto);
    manual = group(r.manual);
    total = group(r.total);
    complete = r.complete;
  } catch {
    return unknown();
  }
  if (!auto || !manual || !total || typeof complete !== 'boolean') return unknown();
  if (auto.trades + manual.trades !== total.trades) return unknown();
  if (auto.cents + manual.cents !== total.cents) return unknown();
  const lines: Closes7dLine[] =
    total.trades === 0
      ? [{ label: HEADING, rest: ['no closed trades'] }]
      : [
          { label: HEADING, rest: [] },
          { label: 'Closed automatically:', rest: [countText(auto.trades), moneySigned(auto.cents / 100)] },
          { label: 'Closed by hand:', rest: [countText(manual.trades), moneySigned(manual.cents / 100)] },
          { label: 'Total:', rest: [countText(total.trades), moneySigned(total.cents / 100)] },
        ];
  if (!complete) lines.push({ label: WARNING, rest: [] });
  return lines;
}

/** A line as plain text, such as `Closed by hand: 4 trades · +$6.46`. */
export function closes7dLineText(l: Closes7dLine): string {
  return l.rest.length ? `${l.label} ${l.rest.join(' · ')}` : l.label;
}

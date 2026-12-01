import { HISTORY_CAP, type AccountState, type ClosedTrade, type PendingOrder, type Position } from '../src/core/account';

/** What stays the same about a position, as long as it is open and in each of its trades. */
type Opened = Pick<Position, 'symbol' | 'side' | 'entry' | 'openTime'>;
const samePosition = (a: Opened, b: Opened) => a.symbol === b.symbol && a.side === b.side && a.entry === b.entry && a.openTime === b.openTime;

const sameTrade = (a: ClosedTrade, b: ClosedTrade) =>
  a.id === b.id && a.positionId === b.positionId && samePosition(a, b) && a.units === b.units && a.exit === b.exit && a.closeTime === b.closeTime && a.net === b.net;

const sameOrder = (a: PendingOrder, b: PendingOrder | undefined) =>
  !!b && a.symbol === b.symbol && a.side === b.side && a.type === b.type && a.price === b.price && a.units === b.units && a.createdAt === b.createdAt;

const sum = <T>(list: readonly T[], of: (x: T) => number) => list.reduce((total, x) => total + of(x), 0);

/**
 * Whether `later` is the account of `earlier` at the same or a later moment, so that nothing is
 * lost when `later` is used instead. No clock is needed for this: orders, positions and trades
 * all get their number from one counter that only goes up (nextId), and a trade never changes.
 * So in a later moment of the same account
 *
 *   - the trades of before are the same ones, apart from the oldest when there are too many;
 *   - every position that was open still is, or its size is back in the trades since then;
 *   - no position, order or trade of before turns up that was not there;
 *   - the balance has changed by exactly what the trades and commissions since then did.
 *
 * An account that went its own way after the same start fails at one of these. When too many
 * trades came in between to tell, the answer is no.
 */
export function continues(later: AccountState, earlier: AccountState): boolean {
  if (later.nextId < earlier.nextId || later.settings.startBalance !== earlier.settings.startBalance) return false;
  const before = (id: number) => id < earlier.nextId;

  const oldest = later.history.length < HISTORY_CAP ? -Infinity : later.history[0].id;
  const then = earlier.history.filter((t) => t.id >= oldest);
  const now = later.history.filter((t) => before(t.id));
  if (then.length !== now.length || !then.every((t, i) => sameTrade(t, now[i]))) return false;
  if (earlier.history.length && !now.length) return false;

  const since = later.history.filter((t) => !before(t.id));
  for (const p of earlier.positions) {
    const parts = [...later.positions.filter((x) => x.id === p.id), ...since.filter((t) => t.positionId === p.id)];
    if (!parts.every((x) => samePosition(x, p)) || sum(parts, (x) => x.units) !== p.units) return false;
  }
  const wasOpen = new Set(earlier.positions.map((p) => p.id));
  if (later.positions.some((p) => before(p.id) && !wasOpen.has(p.id))) return false;
  if (since.some((t) => before(t.positionId) && !wasOpen.has(t.positionId))) return false;

  const orders = new Map(earlier.orders.map((o) => [o.id, o]));
  if (later.orders.some((o) => before(o.id) && !sameOrder(o, orders.get(o.id)))) return false;
  if (later.positions.some((p) => !before(p.id) && typeof p.fromOrder === 'number' && before(p.fromOrder) && !orders.has(p.fromOrder))) return false;

  // A commission is paid at the start and is part of the net result, so it counts until then.
  const paid = (a: AccountState) => a.balance + sum(a.positions, (p) => p.openCommission ?? 0);
  return Math.abs(paid(later) - paid(earlier) - sum(since, (t) => t.net)) < 0.005;
}

/** An account in a few figures, for its owner to choose by. */
export function accountSummary(a: AccountState): string {
  return `balance ${a.balance.toFixed(2)}, ${a.history.length} closed trades, ${a.positions.length} open positions, ${a.orders.length} waiting orders, next number ${a.nextId}`;
}

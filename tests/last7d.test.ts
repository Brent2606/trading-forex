import { describe, expect, it } from 'vitest';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, TradingEngine, type ClosedTrade } from '../src/core/account';
import { Autopilot, freshAutopilotState } from '../src/core/autopilot';
import { JOURNAL_CAP, summarizeRecentResults } from '../src/core/recentResults';
import { DAY } from '../src/core/time';
import { last7dHtml } from '../src/ui/botPanel';
import { formatLast7d, last7dText } from '../src/ui/last7d';
import { FakeMarket } from './helpers';

/** A fixed now: Tuesday 8 Dec 2026, 12:00 UTC. Nothing here reads the host clock. */
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const WEEK = 7 * DAY;
const CUTOFF = NOW - WEEK;

type E = { dep?: unknown; closeTime?: unknown; net?: unknown };
const e = (dep: string, closeTime: unknown, net: unknown): E => ({ dep, closeTime, net });
const sum = (journal: readonly E[], dep = 'A') => summarizeRecentResults(journal, dep, NOW, WEEK);
/** `n` valid entries of deployment 'Z' that closed long before the window. */
const filler = (n: number, at = CUTOFF - 30 * DAY): E[] => Array.from({ length: n }, (_, i) => e('Z', at + i, 1));

describe('summarizeRecentResults', () => {
  it('counts trades, wins and cents-rounded net of the requested deployment only', () => {
    const journal: E[] = [
      e('A', NOW - 1 * DAY, 10.1),
      e('B', NOW - 1 * DAY, 500),
      e('A', NOW - 2 * DAY, -3.3),
      e('A', NOW - 3 * DAY, 0), // a trade, not a win
      e('AA', NOW - 1 * DAY, 7),
      e('a', NOW - 1 * DAY, 7),
      e('A', NOW - 6 * DAY, 0.11),
      e('B', NOW - 2 * DAY, -40),
    ];
    const before = structuredClone(journal);
    expect(sum(journal)).toEqual({ trades: 4, wins: 2, net: 6.91, complete: true });
    expect(sum(journal, 'B')).toEqual({ trades: 2, wins: 1, net: 460, complete: true });
    expect(journal).toEqual(before);
  });

  it('excludes a close at exactly now minus seven days and includes one a millisecond later and a future one', () => {
    expect(sum([e('A', CUTOFF, 5)])).toEqual({ trades: 0, wins: 0, net: 0, complete: true });
    expect(sum([e('A', CUTOFF + 1, 5)])).toEqual({ trades: 1, wins: 1, net: 5, complete: true });
    expect(sum([e('A', NOW + DAY, -2)])).toEqual({ trades: 1, wins: 0, net: -2, complete: true });
    expect(sum([e('A', CUTOFF - 1, 5), e('A', CUTOFF, 5), e('A', CUTOFF + 1, 5), e('A', NOW, 5), e('A', NOW + 1, 5)])).toEqual({ trades: 3, wins: 3, net: 15, complete: true });
  });

  it('rounds the sum once to cents', () => {
    // 0.1 + 0.2 = 0.30000000000000004; three times 0.004 rounds once (0.012 -> 0.01), not per trade (0 + 0 + 0).
    expect(sum([e('A', NOW - 1, 0.1), e('A', NOW - 2, 0.2)]).net).toBe(0.3);
    expect(sum([e('A', NOW - 1, 0.004), e('A', NOW - 2, 0.004), e('A', NOW - 3, 0.004)])).toEqual({ trades: 3, wins: 3, net: 0.01, complete: true });
    expect(sum([e('A', NOW - 1, 12.344), e('A', NOW - 2, -0.001)]).net).toBe(12.34);
  });

  it('gives an empty complete result for a deployment without entries', () => {
    expect(sum([])).toEqual({ trades: 0, wins: 0, net: 0, complete: true });
    expect(sum([e('B', NOW - 1, 3), e('A', CUTOFF - DAY, 3)])).toEqual({ trades: 0, wins: 0, net: 0, complete: true });
  });

  it('leaves out a matching entry with an unusable closeTime or net and marks the result incomplete', () => {
    const good = e('A', NOW - DAY, 4);
    const bad: unknown[] = [undefined, null, '1765000000000', NaN, Infinity, -Infinity, {}, [5], true];
    for (const v of bad) {
      expect(sum([good, e('A', v, 9)])).toEqual({ trades: 1, wins: 1, net: 4, complete: false });
      expect(sum([good, e('A', NOW - DAY, v)])).toEqual({ trades: 1, wins: 1, net: 4, complete: false });
      // Also when its time would have put it outside the window.
      expect(sum([good, e('A', CUTOFF - DAY, v)])).toEqual({ trades: 1, wins: 1, net: 4, complete: false });
      // An unusable entry of another deployment does not touch this one.
      expect(sum([good, e('B', v, 9), e('B', NOW - DAY, v)])).toEqual({ trades: 1, wins: 1, net: 4, complete: true });
    }
    expect(sum([good, { dep: 'A', net: 2 }, { dep: 'A', closeTime: NOW - 1 }])).toEqual({ trades: 1, wins: 1, net: 4, complete: false });
  });

  it('does not throw on malformed saved entries', () => {
    const odd = [null, undefined, 5, 'x', {}, { dep: 'A' }, e('A', '2026-12-07', '3')] as unknown as E[];
    expect(sum(odd)).toEqual({ trades: 0, wins: 0, net: 0, complete: false });
  });

  it('marks a full journal incomplete when its oldest close, of any deployment and anywhere in it, is inside the window', () => {
    const own = [e('A', NOW - DAY, 2), e('A', NOW - 2 * DAY, -1)];
    // Every entry inside the window; the oldest sits in the middle and belongs to 'B'.
    const inside = Array.from({ length: JOURNAL_CAP }, (_, i) => e('C', NOW - DAY + i, 1));
    inside.splice(300, 0, e('B', CUTOFF + 1, 1));
    expect(sum([...own, ...inside])).toEqual({ trades: 2, wins: 1, net: 1, complete: false });
    // The same with the oldest close outside the window, again out of order and on 'B': nothing can be missing.
    const outside = Array.from({ length: JOURNAL_CAP }, (_, i) => e('C', NOW - DAY + i, 1));
    outside.splice(300, 0, e('B', CUTOFF, 1));
    expect(sum([...own, ...outside])).toEqual({ trades: 2, wins: 1, net: 1, complete: true });
    const longBefore = [...filler(JOURNAL_CAP - 3).slice(0, 200), e('B', CUTOFF - DAY, 1), ...own, ...filler(JOURNAL_CAP - 203, NOW - DAY)];
    expect(longBefore.length).toBe(JOURNAL_CAP);
    expect(sum(longBefore)).toEqual({ trades: 2, wins: 1, net: 1, complete: true });
  });

  it('counts the closeTime of an entry with an unusable net in the oldest close', () => {
    const recent = Array.from({ length: JOURNAL_CAP - 2 }, (_, i) => e('C', NOW - DAY + i, 1));
    // The oldest close belongs to 'B' and has no usable net.
    expect(sum([e('A', NOW - DAY, 2), ...recent, e('B', CUTOFF - DAY, null)])).toEqual({ trades: 1, wins: 1, net: 2, complete: true });
    // Non-finite times do not count as the oldest.
    expect(sum([e('A', NOW - DAY, 2), ...recent, e('B', -Infinity, 1)])).toEqual({ trades: 1, wins: 1, net: 2, complete: false });
  });

  it('does not mark a journal below the cap incomplete only because its oldest close is recent', () => {
    const journal = [...Array.from({ length: JOURNAL_CAP - 2 }, (_, i) => e('C', NOW - DAY + i, 1)), e('A', NOW - 2 * DAY, 3)];
    expect(journal.length).toBe(JOURNAL_CAP - 1);
    expect(sum(journal)).toEqual({ trades: 1, wins: 1, net: 3, complete: true });
    expect(sum([...journal, e('C', NOW - DAY, 1)])).toEqual({ trades: 1, wins: 1, net: 3, complete: false });
  });

  it('JOURNAL_CAP is the number of entries Autopilot.onClose keeps', () => {
    const m = new FakeMarket();
    const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD), m);
    const ap = new Autopilot(freshAutopilotState({ enabled: true, universe: ['EURUSD'], tf: 'H1' }), {
      engine,
      series: () => [],
      quote: m.quote,
      mid: m.mid,
      now: m.now,
      validate: async () => ({ ok: true, detail: 'ok' }),
      log: () => {},
    });
    const SENT = 650;
    for (let id = 1; id <= SENT; id++) {
      ap.state.owned[String(id)] = { dep: 'dep-cap', ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
      const t: ClosedTrade = { id, positionId: id, symbol: 'EURUSD', side: 'buy', units: 1000, entry: 1.1, exit: 1.1, openTime: m.t - 2 * 3_600_000, closeTime: m.t - 3_600_000 + id, pips: 0, gross: 1, commission: 0, net: 1, reason: 'sl', r: 1, mfe: 0, mae: 0 };
      ap.onClose(t);
    }
    expect(SENT).toBeGreaterThan(JOURNAL_CAP);
    expect(ap.state.journal.length).toBe(JOURNAL_CAP);
    // The newest are kept.
    expect(ap.state.journal[0].positionId).toBe(SENT - JOURNAL_CAP + 1);
    expect(ap.state.journal[JOURNAL_CAP - 1].positionId).toBe(SENT);
  });
});

describe('formatLast7d', () => {
  const line = (v: unknown) => last7dText(formatLast7d(v));

  it('shows trades, signed money and rounded win percentage', () => {
    expect(line({ trades: 3, wins: 2, net: 12.4, complete: true })).toBe('Last 7 days: 3 trades · +$12.40 · 67% wins');
    expect(line({ trades: 1, wins: 0, net: -5, complete: true })).toBe('Last 7 days: 1 trade · -$5.00 · 0% wins');
    expect(line({ trades: 1, wins: 1, net: 0.5, complete: true })).toBe('Last 7 days: 1 trade · +$0.50 · 100% wins');
    expect(line({ trades: 3, wins: 1, net: 0, complete: true })).toBe('Last 7 days: 3 trades · $0.00 · 33% wins');
    expect(line({ trades: 8, wins: 1, net: 1234.5, complete: true })).toBe('Last 7 days: 8 trades · +$1,234.50 · 13% wins');
    expect(line({ trades: 200, wins: 1, net: 1, complete: true })).toBe('Last 7 days: 200 trades · +$1.00 · 1% wins');
  });

  it('shows an empty week without amount or percentage', () => {
    expect(line({ trades: 0, wins: 0, net: 0, complete: true })).toBe('Last 7 days: no closed trades');
  });

  it('ends in incomplete when complete is false', () => {
    expect(line({ trades: 3, wins: 2, net: 12.4, complete: false })).toBe('Last 7 days: 3 trades · +$12.40 · 67% wins · incomplete');
    expect(line({ trades: 0, wins: 0, net: 0, complete: false })).toBe('Last 7 days: no closed trades · incomplete');
  });

  it('shows unknown for an absent field or a value that is not valid', () => {
    const ok = { trades: 3, wins: 2, net: 12.4, complete: true };
    const bad: unknown[] = [
      undefined,
      null,
      3,
      'x',
      true,
      [3, 2, 12.4, true],
      {},
      { wins: 2, net: 12.4, complete: true },
      { trades: 3, net: 12.4, complete: true },
      { trades: 3, wins: 2, complete: true },
      { trades: 3, wins: 2, net: 12.4 },
      ...[-1, 1.5, 100_001, NaN, Infinity, '3', null, Number.MAX_SAFE_INTEGER + 1].map((trades) => ({ ...ok, trades })),
      ...[-1, 4, 2.5, NaN, '2', null, Number.MAX_SAFE_INTEGER + 1].map((wins) => ({ ...ok, wins })),
      ...[NaN, Infinity, -Infinity, 1e9 + 1, -1e9 - 1, '12.4', null].map((net) => ({ ...ok, net })),
      ...['false', 0, 1, null, undefined].map((complete) => ({ ...ok, complete })),
    ];
    for (const v of bad) expect([v, line(v)]).toEqual([v, 'Last 7 days: unknown']);
    // The edges themselves are valid.
    expect(line({ trades: 100_000, wins: 100_000, net: 1e9, complete: true })).toBe('Last 7 days: 100000 trades · +$1,000,000,000.00 · 100% wins');
    expect(line({ trades: 2, wins: 2, net: -1e9, complete: true })).toBe('Last 7 days: 2 trades · -$1,000,000,000.00 · 100% wins');
  });

  it('shows unknown, without throwing, when reading a property throws', () => {
    const throwing = Object.defineProperty({ trades: 3, wins: 2, complete: true }, 'net', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    expect(line(throwing)).toBe('Last 7 days: unknown');
    const proxy = new Proxy({}, { get: () => { throw new Error('boom'); } });
    expect(line(proxy)).toBe('Last 7 days: unknown');
  });

  it('puts every part in its own escaped span', () => {
    expect(last7dHtml({ trades: 3, wins: 2, net: 12.4, complete: false })).toBe(
      '<span>Last 7 days:</span> <span>3 trades</span> · <span>+$12.40</span> · <span>67% wins</span> · <span>incomplete</span>',
    );
    expect(last7dHtml({ trades: 0, wins: 0, net: 0, complete: true })).toBe('<span>Last 7 days:</span> <span>no closed trades</span>');
    expect(last7dHtml(undefined)).toBe('<span>Last 7 days:</span> <span>unknown</span>');
  });
});

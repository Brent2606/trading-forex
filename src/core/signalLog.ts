/**
 * The signal log: every signal the autopilot judged for an entry, kept per strategy over
 * restarts, and what came of it. It is only a record for the dashboard: no decision reads it.
 *
 * Pure: no imports of the autopilot, no clock, no I/O. Nothing here throws, and nothing here
 * changes what it is given (only recordSignal writes, and only `state.signalLog`).
 */

/** At most this many records are kept; the oldest go first. */
export const SIGNAL_LOG_CAP = 1000;
/** At most this many strategies that no longer trade get a row of their own in the summary. */
export const SIGNAL_ROWS_MAX = 30;

/** One judged signal of a deployment, and what came of it. */
export interface SignalRecord {
  /** When the outcome was reached. */
  at: number;
  /** The deployment (strategy) id. */
  dep: string;
  /** The strategy's description at that moment. */
  desc: string;
  /** Its strategy family. */
  strategy: string;
  symbol: string;
  side: 'buy' | 'sell';
  outcome: 'opened' | 'skipped' | 'rejected';
  reason: string;
  /** The position that was opened (only for 'opened'). */
  positionId?: number;
}

export interface SignalLog {
  /** In recording order, oldest first. */
  entries: SignalRecord[];
  /** How many records are missing: left out because they could not be read, or pushed out by the cap. */
  dropped: number;
}

export interface SignalReasonCount {
  group: string;
  n: number;
}

export interface SignalCounts {
  signals: number;
  opened: number;
  skipped: number;
  rejected: number;
  /** Why no trade, per group in the order of SIGNAL_REASON_GROUPS; only groups that occur. */
  reasons: SignalReasonCount[];
}

export interface SignalLogRow extends SignalCounts {
  dep: string;
  desc: string;
  /** Whether it is one of the strategies that are deployed now. */
  deployed: boolean;
  /** Its newest record (null: none). */
  last: number | null;
}

export interface SignalLogSummary {
  /** The oldest record kept (null: none). */
  since: number | null;
  /** False when records are missing. */
  complete: boolean;
  total: SignalCounts;
  rows: SignalLogRow[];
  /** The replaced strategies beyond SIGNAL_ROWS_MAX, together; `strategies`: how many. */
  rest: SignalCounts & { strategies: number };
}

const LIMITS = { dep: [1, 64], desc: [0, 300], strategy: [0, 40], symbol: [1, 20], reason: [0, 300] } as const;
type TextField = keyof typeof LIMITS;
const TEXT_FIELDS = Object.keys(LIMITS) as TextField[];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const goodId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const add = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);
/**
 * The length an array reports, when it is one a real array can have (an integer 0 to 2^32 - 1),
 * else -1. Read once; may throw on a throwing proxy (the callers catch that).
 */
const lengthOf = (a: unknown[]): number => {
  const n: unknown = a.length;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 2 ** 32 - 1 ? n : -1;
};

/**
 * The record rebuilt from only its named fields, or null when it is not valid. Reads each field
 * once; may throw on a throwing property (the callers catch that).
 */
function cleanRecord(v: unknown): SignalRecord | null {
  if (!isObj(v)) return null;
  const at = v.at;
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  const text = {} as Record<TextField, string>;
  for (const f of TEXT_FIELDS) {
    const s = v[f];
    if (typeof s !== 'string' || s.length < LIMITS[f][0] || s.length > LIMITS[f][1]) return null;
    text[f] = s;
  }
  const side = v.side;
  const outcome = v.outcome;
  const positionId = v.positionId;
  if (side !== 'buy' && side !== 'sell') return null;
  if (outcome !== 'opened' && outcome !== 'skipped' && outcome !== 'rejected') return null;
  if (positionId !== undefined && !goodId(positionId)) return null;
  return {
    at,
    dep: text.dep,
    desc: text.desc,
    strategy: text.strategy,
    symbol: text.symbol,
    side,
    outcome,
    reason: text.reason,
    ...(positionId === undefined ? {} : { positionId }),
  };
}

const lost = (): SignalLog => ({ entries: [], dropped: 1 });

/**
 * A saved signal log as it can be used: undefined when there is none, else the valid records in
 * their order (the newest SIGNAL_LOG_CAP of them), with `dropped` counting what was left out.
 * Something that can't be read at all gives an empty log that says one record or more is missing.
 * Never throws and never changes its input.
 */
export function readSignalLog(raw: unknown): SignalLog | undefined {
  if (raw === undefined) return undefined;
  try {
    if (!isObj(raw)) return lost();
    const entries = raw.entries;
    if (!Array.isArray(entries)) return lost();
    // A saved count that can't be read or isn't valid starts from 1; the records are still read.
    let dropped = 1;
    try {
      const saved = raw.dropped;
      if (typeof saved === 'number' && Number.isSafeInteger(saved) && saved >= 0) dropped = saved;
    } catch {
      dropped = 1;
    }
    const n = lengthOf(entries);
    if (n < 0) return lost();
    // From the newest back until the cap is full or the array is done: only the newest valid
    // records are kept, and all the others count as dropped.
    const kept: SignalRecord[] = [];
    for (let i = n - 1; i >= 0 && kept.length < SIGNAL_LOG_CAP; i--) {
      let r: SignalRecord | null = null;
      try {
        r = cleanRecord(entries[i]);
      } catch {
        r = null;
      }
      if (r) kept.push(r);
    }
    kept.reverse();
    dropped = add(dropped, n - kept.length);
    return { entries: kept, dropped };
  } catch {
    return lost();
  }
}

/**
 * Appends one record to `state.signalLog`, repairing what is there first. Texts that are too long
 * are cut to their limit and an invalid position id is left out; a record that is still not
 * valid counts as one dropped record. Writes only `state.signalLog`, once; never throws.
 */
export function recordSignal(state: { signalLog?: SignalLog }, rec: SignalRecord): void {
  try {
    let current: unknown;
    let unreadable = false;
    try {
      current = state.signalLog;
    } catch {
      unreadable = true;
    }
    const log = (unreadable ? lost() : readSignalLog(current)) ?? { entries: [], dropped: 0 };
    let cand: SignalRecord | null = null;
    try {
      if (isObj(rec)) {
        const c: Record<string, unknown> = {};
        for (const f of ['at', 'dep', 'symbol', 'side', 'outcome'] as const) c[f] = rec[f];
        for (const f of ['desc', 'strategy', 'reason'] as const) {
          const s: unknown = rec[f];
          c[f] = typeof s === 'string' ? s.slice(0, LIMITS[f][1]) : s;
        }
        const id: unknown = rec.positionId;
        if (goodId(id)) c.positionId = id;
        cand = cleanRecord(c);
      }
    } catch {
      cand = null;
    }
    if (!cand) log.dropped = add(log.dropped, 1);
    else {
      log.entries.push(cand);
      while (log.entries.length > SIGNAL_LOG_CAP) {
        log.entries.shift();
        log.dropped = add(log.dropped, 1);
      }
    }
    try {
      state.signalLog = log;
    } catch {
      // A frozen state keeps what it has.
    }
  } catch {
    // Never let the record keeping stop a trading decision.
  }
}

/** Why no trade was opened, grouped; in this order everywhere. */
export const SIGNAL_REASON_GROUPS = [
  'already in a trade on this pair',
  'another strategy holds the opposite side',
  'currency exposure limit',
  'maximum of open positions',
  'too late to enter',
  'lesson',
  'lesson, as a precaution',
  'position too small',
  'other reason',
] as const;

const LESSON = 'lesson "';
const PRECAUTION_END = '", as a precaution until it is checked on the prices and costs of now';

/** The group of a skip reason, by its whole text; `other reason` for anything else. */
export function signalReasonGroup(reason: unknown): string {
  if (typeof reason !== 'string') return 'other reason';
  const r = reason;
  if (r === 'already in a trade on this pair' || r === 'another strategy holds the opposite side') return r;
  if (/^\S+ exposure would exceed \d+ positions$/.test(r)) return 'currency exposure limit';
  if (/^max \d+ autopilot positions open$/.test(r)) return 'maximum of open positions';
  if (/^the moment to enter was \d+ minutes ago$/.test(r)) return 'too late to enter';
  if (r.startsWith(LESSON)) {
    if (r.length >= LESSON.length + PRECAUTION_END.length && r.endsWith(PRECAUTION_END)) return 'lesson, as a precaution';
    if (r.length > LESSON.length && r.endsWith('"')) return 'lesson';
  }
  if (/^\S+% risk is below 0\.01 lots with a \S+-pip stop$/.test(r)) return 'position too small';
  return 'other reason';
}

const GROUP_INDEX = new Map<string, number>(SIGNAL_REASON_GROUPS.map((g, i) => [g, i]));

interface Acc {
  signals: number;
  opened: number;
  skipped: number;
  rejected: number;
  reasons: number[];
}

const newAcc = (): Acc => ({ signals: 0, opened: 0, skipped: 0, rejected: 0, reasons: SIGNAL_REASON_GROUPS.map(() => 0) });

function count(a: Acc, r: SignalRecord, group: number): void {
  a.signals++;
  a[r.outcome]++;
  if (r.outcome === 'skipped') a.reasons[group]++;
}

function addInto(a: Acc, b: Acc): void {
  a.signals += b.signals;
  a.opened += b.opened;
  a.skipped += b.skipped;
  a.rejected += b.rejected;
  b.reasons.forEach((n, i) => (a.reasons[i] += n));
}

const counts = (a: Acc): SignalCounts => ({
  signals: a.signals,
  opened: a.opened,
  skipped: a.skipped,
  rejected: a.rejected,
  reasons: a.reasons.flatMap((n, i) => (n > 0 ? [{ group: SIGNAL_REASON_GROUPS[i], n }] : [])),
});

/**
 * The deployed strategies as given: first occurrence of each string id, in order, over the whole
 * list (an array with an impossible length counts as none). Never throws.
 */
function deployedList(deployed: unknown): { id: string; desc: string }[] {
  const out: { id: string; desc: string }[] = [];
  const seen = new Set<string>();
  try {
    if (!Array.isArray(deployed)) return out;
    const n = lengthOf(deployed);
    for (let i = 0; i < n; i++) {
      let d: Record<string, unknown>;
      let id: unknown;
      try {
        const v: unknown = deployed[i];
        if (!isObj(v)) continue;
        d = v;
        id = d.id;
      } catch {
        // An entry without a readable id is left out.
        continue;
      }
      if (typeof id !== 'string' || seen.has(id)) continue;
      seen.add(id);
      let desc: unknown;
      try {
        desc = d.desc;
      } catch {
        desc = undefined;
      }
      out.push({ id, desc: typeof desc === 'string' ? desc : '' });
    }
  } catch {
    // What was read so far counts.
  }
  return out;
}

/**
 * The signal log per strategy: first the deployed strategies in their order (also those without
 * records), then the newest SIGNAL_ROWS_MAX others, and the rest of those together. Never throws
 * and changes neither argument.
 */
export function summarizeSignalLog(log: unknown, deployed: unknown): SignalLogSummary {
  const clean = readSignalLog(log);
  const entries = clean?.entries ?? [];
  const total = newAcc();
  const per = new Map<string, { acc: Acc; last: number; idx: number; desc: string }>();
  let since: number | null = null;
  entries.forEach((r, idx) => {
    const g = GROUP_INDEX.get(signalReasonGroup(r.reason)) ?? SIGNAL_REASON_GROUPS.length - 1;
    count(total, r, g);
    if (since === null || r.at < since) since = r.at;
    let p = per.get(r.dep);
    if (!p) per.set(r.dep, (p = { acc: newAcc(), last: r.at, idx, desc: r.desc }));
    count(p.acc, r, g);
    // Equal times: the later record is the newer one.
    if (r.at >= p.last) {
      p.last = r.at;
      p.idx = idx;
      p.desc = r.desc;
    }
  });
  const deps = deployedList(deployed);
  const ids = new Set(deps.map((d) => d.id));
  const rows: SignalLogRow[] = deps.map((d) => {
    const p = per.get(d.id);
    return { dep: d.id, desc: d.desc, deployed: true, last: p ? p.last : null, ...counts(p?.acc ?? newAcc()) };
  });
  const others = [...per.entries()].filter(([id]) => !ids.has(id)).sort(([, a], [, b]) => b.last - a.last || b.idx - a.idx);
  for (const [id, p] of others.slice(0, SIGNAL_ROWS_MAX)) rows.push({ dep: id, desc: p.desc, deployed: false, last: p.last, ...counts(p.acc) });
  const rest = newAcc();
  const beyond = others.slice(SIGNAL_ROWS_MAX);
  for (const [, p] of beyond) addInto(rest, p.acc);
  return {
    since,
    complete: !clean || clean.dropped === 0,
    total: counts(total),
    rows,
    rest: { ...counts(rest), strategies: beyond.length },
  };
}

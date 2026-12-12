import type { RunTrade } from './paperRun';
import { PROTOCOL, type Protocol } from './protocol';

export interface CaseSwap {
  at: number;
  out: { id: string; desc: string };
  in: { id: string; desc: string };
}

export interface CaseRun {
  trades: readonly RunTrade[];
  complete: boolean;
  lastSeen: number;
}

export interface Metrics {
  trades: number;
  net: number;
  sumR: number;
  wins: number;
  maxDrawdown: number;
}

export interface Decision {
  kind: 'promote' | 'reject' | 'none';
  /** Scheduled, for 'none'. */
  at: number;
  count: number;
  candidateR: number;
  incumbentR: number;
  reason: string;
}

export type CaseStatus = 'ok' | 'thin' | 'incomplete';

export interface CaseResult {
  at: number;
  out: { id: string; desc: string };
  in: { id: string; desc: string };
  decision: Decision;
  current: Metrics;
  shadow: Metrics;
  diff: { net: number; sumR: number };
  status: CaseStatus;
  evidence: string[];
}

type Tagged = RunTrade & { from: 'out' | 'in' };

/** The trades each variant of a result counts, kept beside the result so its public shape and JSON stay as they are. */
const counted = new WeakMap<CaseResult, { readonly current: readonly Tagged[]; readonly shadow: readonly Tagged[] }>();

const byClose = (a: Tagged, b: Tagged) =>
  a.closeTime - b.closeTime || a.openTime - b.openTime || (a.from === b.from ? 0 : a.from === 'out' ? -1 : 1) || a.positionId - b.positionId;

/** Amounts as exact decimals on one common scale. */
function exact(values: readonly number[]): { units: bigint[]; toNumber: (u: bigint) => number } {
  const parts = values.map((v) => {
    if (!Number.isFinite(v)) throw new Error('An amount to compare must be a finite number');
    const [m, e = '0'] = String(v).split('e');
    const [i, f = ''] = m.split('.');
    return { d: BigInt(i + f), s: f.length - Number(e) };
  });
  const scale = parts.reduce((max, p) => Math.max(max, p.s), 0);
  return { units: parts.map((p) => p.d * 10n ** BigInt(scale - p.s)), toNumber: (u) => Number(`${u}e-${scale}`) };
}

/** The exact sum, rounded once: its sign is the sign of the exact sum. */
export function exactSum(values: readonly number[]): number {
  const x = exact(values);
  return x.toNumber(x.units.reduce((s, u) => s + u, 0n));
}

const minus = (values: readonly number[]) => values.map((v) => -v);

export function metrics(trades: readonly Tagged[]): Metrics {
  const sorted = [...trades].sort(byClose);
  const cash = exact(sorted.map((t) => t.net));
  let net = 0n;
  let peak = 0n;
  let dd = 0n;
  for (const u of cash.units) {
    net += u;
    if (net > peak) peak = net;
    if (peak - net > dd) dd = peak - net;
  }
  return {
    trades: sorted.length,
    net: cash.toNumber(net),
    sumR: exactSum(sorted.map((t) => t.r)),
    wins: sorted.filter((t) => t.net > 0).length,
    maxDrawdown: cash.toNumber(dd),
  };
}

export const REJECT = {
  few: 'too few shadow trades',
  notPositive: 'shadow result not above zero',
  notBetter: 'not better than the strategy in place',
} as const;

/** The shadow decision: at the candidate's fifth closed shadow trade, or at the timeout. */
export function decide(swap: CaseSwap, out: CaseRun, inn: CaseRun, protocol: Protocol = PROTOCOL): Decision {
  const shadow = inn.trades
    .filter((t) => !t.atEnd)
    .slice()
    .sort((a, b) => a.closeTime - b.closeTime || a.openTime - b.openTime || a.positionId - b.positionId);
  const timeout = swap.at + protocol.shadowMaxMs;
  const nth = shadow[protocol.shadowTrades - 1];
  const at = nth && nth.closeTime <= timeout ? nth.closeTime : timeout;
  const upTo = (ts: readonly RunTrade[]) => ts.filter((t) => !t.atEnd && t.closeTime <= at);
  const mine = upTo(shadow);
  const count = mine.length;
  const candidate = mine.map((t) => t.r);
  const incumbent = upTo(out.trades).map((t) => t.r);
  const candidateR = exactSum(candidate);
  const incumbentR = exactSum(incumbent);
  const base = { at, count, candidateR, incumbentR };
  if ((!out.complete && out.lastSeen < at) || (!inn.complete && inn.lastSeen < at)) return { kind: 'none', ...base, reason: 'the prices end before the decision' };
  if (count < protocol.shadowTrades) return { kind: 'reject', ...base, reason: REJECT.few };
  if (!(candidateR > 0)) return { kind: 'reject', ...base, reason: REJECT.notPositive };
  if (!(exactSum([...candidate, ...minus(incumbent)]) > 0)) return { kind: 'reject', ...base, reason: REJECT.notBetter };
  return { kind: 'promote', ...base, reason: 'promoted' };
}

export function caseResult(swap: CaseSwap, out: CaseRun, inn: CaseRun, protocol: Protocol = PROTOCOL): CaseResult {
  const tag = (ts: readonly RunTrade[], from: 'out' | 'in'): Tagged[] => ts.map((t) => ({ ...t, from }));
  const outT = tag(out.trades, 'out');
  const inT = tag(inn.trades, 'in');
  const decision = decide(swap, out, inn, protocol);
  const current = metrics(inT);
  const shadowTrades =
    decision.kind === 'promote' ? [...outT.filter((t) => t.openTime < decision.at), ...inT.filter((t) => t.openTime >= decision.at)] : outT;
  const shadow = metrics(shadowTrades);
  const complete = out.complete && inn.complete;
  const evidence: string[] = [];
  if (!complete) evidence.push('the prices end before the window does');
  else {
    const need = protocol.minCaseTrades;
    if (current.trades < need) evidence.push(`current has ${current.trades} trades, ${need} are needed`);
    if (shadow.trades < need) evidence.push(`shadow has ${shadow.trades} trades, ${need} are needed`);
  }
  const result: CaseResult = {
    at: swap.at,
    out: { id: swap.out.id, desc: swap.out.desc },
    in: { id: swap.in.id, desc: swap.in.desc },
    decision,
    current,
    shadow,
    diff: {
      net: exactSum([...shadowTrades.map((t) => t.net), ...minus(inT.map((t) => t.net))]),
      sumR: exactSum([...shadowTrades.map((t) => t.r), ...minus(inT.map((t) => t.r))]),
    },
    status: !complete ? 'incomplete' : evidence.length ? 'thin' : 'ok',
    evidence,
  };
  counted.set(result, { current: inT, shadow: shadowTrades });
  return result;
}

export type Verdict = 'insufficient' | 'shadow_better' | 'current_better' | 'no_difference';
export type Summary = ReturnType<typeof summarize>;

const WEEK = 7 * 86_400_000;
/** Weeks start on Monday 00:00 UTC. */
export const weekOf = (at: number) => Math.floor((at - Date.UTC(1970, 0, 5)) / WEEK);

function setSummary(cases: readonly CaseResult[]) {
  const side = (k: 'current' | 'shadow') => ({
    trades: cases.reduce((s, c) => s + c[k].trades, 0),
    net: exactSum(cases.map((c) => c[k].net)),
    sumR: exactSum(cases.map((c) => c[k].sumR)),
    worstDrawdown: cases.reduce((s, c) => Math.max(s, c[k].maxDrawdown), 0),
  });
  const n = cases.length;
  return {
    cases: n,
    current: side('current'),
    shadow: side('shadow'),
    shadowHigher: cases.filter((c) => c.diff.net > 0).length,
    currentHigher: cases.filter((c) => c.diff.net < 0).length,
    tied: cases.filter((c) => c.diff.net === 0).length,
    promotions: cases.filter((c) => c.decision.kind === 'promote').length,
    meanNetDiff: n ? exactSum(cases.map((c) => c.diff.net)) / n : 0,
    meanRDiff: n ? exactSum(cases.map((c) => c.diff.sumR)) / n : 0,
  };
}

/** Newey-West mean test of weekly values, as neweyWestT in research/holdout_power.ts. */
export function neweyWest(x: readonly number[], lag: number): { mean: number; se: number | null } {
  const n = x.length;
  if (!n) return { mean: 0, se: null };
  // A constant finite series has no spread: a rounded mean would leave a residual and a spurious t.
  // Non-finite values go on to exactSum, which refuses them.
  if (Number.isFinite(x[0]) && x.every((v) => v === x[0])) return { mean: x[0], se: null };
  const m = exactSum(x) / n;
  const d = x.map((v) => v - m);
  let v = 0;
  for (let k = 0; k <= lag; k++) {
    let c = 0;
    for (let i = k; i < n; i++) c += d[i] * d[i - k];
    v += ((k ? 2 * (1 - k / (lag + 1)) : 1) * c) / n;
  }
  return { mean: m, se: v > 0 && n > 1 ? Math.sqrt(v / (n - 1)) : null };
}

export function summarize(cases: readonly CaseResult[], protocol: Protocol = PROTOCOL) {
  const ok = cases.filter((c) => c.status === 'ok');
  const thin = cases.filter((c) => c.status === 'thin');
  // Each thin case by its cause; an incomplete case counts as incomplete only, whatever its trades.
  const short = (m: Metrics) => m.trades < protocol.minCaseTrades;
  const counts = {
    all: cases.length,
    ok: ok.length,
    thin: thin.length,
    incomplete: cases.filter((c) => c.status === 'incomplete').length,
    thinCurrent: thin.filter((c) => short(c.current) && !short(c.shadow)).length,
    thinShadow: thin.filter((c) => !short(c.current) && short(c.shadow)).length,
    thinBoth: thin.filter((c) => short(c.current) && short(c.shadow)).length,
  };
  // Weekly evidence by trade close: each counted trade's R in the week it closed (shadow +, current -), and one
  // observation per week in which at least one comparable window is active. Weeks without an active window are absent.
  const buckets = new Map<number, { active: number; r: number[] }>();
  const bucket = (week: number) => {
    let b = buckets.get(week);
    if (!b) buckets.set(week, (b = { active: 0, r: [] }));
    return b;
  };
  // Every input of the week numbers is checked here, once: a finite, non-negative follow-up time, and swap, close and
  // window end within the date range (so each week index is a safe integer and the loop below ends). A counted close
  // before its swap, which a replay never makes, is refused: it would add a week before the window.
  const inRange = (time: number) => Number.isFinite(time) && Math.abs(time) <= 8.64e15;
  if (!Number.isFinite(protocol.followMs) || protocol.followMs < 0) throw new Error('The follow-up time must be a finite number, not below zero');
  const windows = ok.map((c) => {
    const lists = counted.get(c);
    if (!lists) throw new Error('A comparable swap moment must be a result of caseResult');
    const closes: [number, number][] = [...lists.shadow.map((t): [number, number] => [t.closeTime, t.r]), ...lists.current.map((t): [number, number] => [t.closeTime, -t.r])];
    if (!inRange(c.at) || !closes.every(([time]) => inRange(time))) throw new Error('A swap or trade close time must be a finite number within the date range');
    if (closes.some(([time]) => time < c.at)) throw new Error('A counted trade cannot close before its swap');
    // A counted close after the nominal end extends the window through its week.
    const end = closes.reduce((e, [time]) => Math.max(e, time), c.at + protocol.followMs);
    if (!inRange(end)) throw new Error('A follow-up window must end within the date range');
    for (let w = weekOf(c.at); w <= weekOf(end); w++) bucket(w).active++;
    for (const [time, r] of closes) bucket(weekOf(time)).r.push(r);
    return { at: c.at, end };
  });
  const weeks = [...buckets]
    .sort((a, b) => a[0] - b[0])
    .map(([week, b]) => ({ week, start: Date.UTC(1970, 0, 5) + week * WEEK, active: b.active, sumR: exactSum(b.r) }));
  // A case overlaps when another one's window shares time with its own; windows that only touch do not.
  const overlap = {
    overlapping: windows.filter((a, i) => windows.some((b, j) => i !== j && a.at < b.end && b.at < a.end)).length,
    maxActive: weeks.reduce((m, w) => Math.max(m, w.active), 0),
    meanActive: weeks.length ? weeks.reduce((s, w) => s + w.active, 0) / weeks.length : 0,
  };
  const values = weeks.map((w) => w.sumR);
  const { mean, se } = neweyWest(values, protocol.nwLag);
  const t = se === null ? 0 : mean / se;
  const mde = se === null ? null : (protocol.tCrit + protocol.powerZ) * se;
  const reasons: string[] = [];
  if (ok.length < protocol.minCases) reasons.push(`${protocol.minCases} comparable swap moments are needed, ${ok.length} were found`);
  if (values.length < protocol.minWeeks) reasons.push(`${protocol.minWeeks} weeks are needed, ${values.length} were found`);
  const verdict: Verdict = reasons.length ? 'insufficient' : t >= protocol.tCrit ? 'shadow_better' : t <= -protocol.tCrit ? 'current_better' : 'no_difference';
  return {
    counts,
    comparable: setSummary(ok),
    complete: setSummary(cases.filter((c) => c.status !== 'incomplete')),
    weeks,
    overlap,
    weekly: { weeks: values.length, mean, se, t, mde },
    verdict,
    reasons,
  };
}

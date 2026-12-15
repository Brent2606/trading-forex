/**
 * R-12B: the fixed choices of the independent holdout test (docs/holdout-fase1.md). Calendar,
 * canonical encoding with SHA-256, the strict financing table and the Student-t thresholds.
 * Nothing here reads the clock, the disk or Git: callers pass those in.
 */
import { DEFAULT_LAB, LAB_STOP_SLIP_ATR } from '../../src/core/lab';
import { STANDARD_SCORE } from '../../src/core/scoreSettings';
import { DAY, HOUR, nyOffsetMs } from '../../src/core/time';

export const WEEK = 7 * DAY;
/** Trading weeks in the window. */
export const WEEKS = 50;
/** Weeks of rest between recording time T and the start of the window. */
export const REST_WEEKS = 2;
export const PLACES = 8;
export const CONTROLS = 200;
export const MAX_DRAWS = 100_000;
export const MIN_TRADES = 500;
export const MAX_ROUNDS = 4;
/** Share of the error budget per round and in total, in hundredths of a percent (exact). */
export const ROUND_BUDGET_BP = 125;
export const TOTAL_BUDGET_BP = 500;
/** One-sided significance per round as a decimal string, = 1.25%. */
export const ALPHA = '0.0125';
export const NW_LAG = 4;
/** Base group threshold before calibration (the exact quantile 2.31238 rounded up). */
export const BASE_GROUP_T = '2.313';
/** Calibration step of the group threshold. */
export const CALIBRATION_STEP = '0.010';
/** The group threshold frozen in every record: fixed by the owner; the measurement in R-12B4 confirms it. */
export const GROUP_T = '2.313';
export const ZERO_LINK = '0'.repeat(64);
export const MICRO_PER_R = 1_000_000;

/** Backtest settings that do not come from the lab's score settings. */
export const TEST_COSTS = Object.freeze({
  startBalance: STANDARD_SCORE.startBalance,
  riskPct: STANDARD_SCORE.riskPct,
  leverage: STANDARD_SCORE.leverage,
  fixedLots: STANDARD_SCORE.fixedLots,
  allowLong: true,
  allowShort: true,
  commissionPerLot: DEFAULT_LAB.commissionPerLot,
  stopSlipAtr: LAB_STOP_SLIP_ATR,
});

/** Every requirement of the decision, in words, frozen in each record. */
export const REQUIREMENTS: readonly string[] = Object.freeze([
  'per variant (vast, variabel): gewone weekelijkse t >= groepsdrempel',
  'per variant: Newey-West t (lag 4) >= groepsdrempel',
  'per variant: totaal van de acht > 0',
  'per variant: totaal van de acht bij dubbele spread > 0',
  'per variant: eerste ceil(W/2) weken > 0 en de rest > 0',
  'per variant: totaal > 0 zonder de grootste trade, zonder het grootste paar en zonder de grootste regel',
  'per variant: gemiddelde per trade van de acht strikt hoger dan van de controles (S8*nC > SC*n8)',
  'minstens 500 getelde trades voor de acht en voor de controles in beide varianten, en volledige koersen; anders niet te beoordelen',
  'Holm over de acht alleen na een geslaagde groep: beide t-toetsen in beide varianten per stap',
]);

/** Every executable decision constant, frozen in each record and compared again before a test. */
export function decisionRules() {
  return {
    requirements: [...REQUIREMENTS],
    weeks: WEEKS,
    alpha: ALPHA,
    microPerR: MICRO_PER_R,
    minTrades: MIN_TRADES,
    neweyWestLag: NW_LAG,
    baseGroupT: BASE_GROUP_T,
    groupT: GROUP_T,
    holmT: holmThresholds(),
  };
}

// ---------------------------------------------------------------- calendar

/** UTC ms of a New York wall-clock time (no ambiguity at 17:00). */
export function nyLocal(y: number, m: number, d: number, h: number): number {
  const wall = Date.UTC(y, m, d, h);
  let t = wall + 5 * HOUR;
  for (let k = 0; k < 3; k++) t = wall - nyOffsetMs(t);
  return t;
}

/** New York wall-clock calendar parts of t. */
function nyParts(t: number): { y: number; m: number; d: number; h: number; dow: number } {
  const l = new Date(t + nyOffsetMs(t));
  return { y: l.getUTCFullYear(), m: l.getUTCMonth(), d: l.getUTCDate(), h: l.getUTCHours(), dow: l.getUTCDay() };
}

/** The same New York wall-clock time `weeks` local calendar weeks later. */
export function shiftLocalWeeks(t: number, weeks: number): number {
  const p = nyParts(t);
  const l = new Date(t + nyOffsetMs(t));
  return nyLocal(p.y, p.m, p.d + 7 * weeks, p.h) + (l.getUTCMinutes() * 60_000);
}

export interface Calendar {
  weekShift: number;
  /** Development cutoff and earliest recording moment: Friday 17:00 New York. */
  T: number;
  /** Window start, Sunday 17:00 New York (inclusive). */
  start: number;
  /** Window end, Friday 17:00 New York (exclusive). */
  end: number;
  /** WEEKS + 1 boundaries: Sunday 17:00 New York each, the last one replaced by `end`. */
  weeks: number[];
  /** T's UTC date as YYYYMMDD, the seed of the controls. */
  seed: number;
  /** T's UTC date as YYYY-MM-DD, the date the financing table must have. */
  asOf: string;
}

export const DEFAULT_T = nyLocal(2027, 0, 15, 17);

export function calendar(weekShift = 0): Calendar {
  if (!Number.isSafeInteger(weekShift) || Math.abs(weekShift) > 5200) throw new RangeError('week shift must be a whole number of weeks');
  const T = shiftLocalWeeks(DEFAULT_T, weekShift);
  const p = nyParts(T);
  if (p.dow !== 5 || p.h !== 17) throw new Error('T is not a Friday 17:00 in New York');
  const sunday = (k: number) => nyLocal(p.y, p.m, p.d + 2 + 7 * (REST_WEEKS + k), 17);
  const weeks = Array.from({ length: WEEKS + 1 }, (_, k) => sunday(k));
  const end = nyLocal(p.y, p.m, p.d + 7 * (REST_WEEKS + WEEKS), 17);
  weeks[WEEKS] = end;
  const iso = new Date(T).toISOString().slice(0, 10);
  return { weekShift, T, start: weeks[0], end, weeks, seed: Number(iso.replaceAll('-', '')), asOf: iso };
}

/** Index of the week holding t, or -1 outside [start, end). */
export function weekOf(cal: Pick<Calendar, 'weeks'>, t: number): number {
  const w = cal.weeks;
  if (!(t >= w[0] && t < w[w.length - 1])) return -1;
  let lo = 0;
  let hi = w.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (t >= w[mid]) lo = mid;
    else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------- Student t

/** P(T <= t) for Student's t with df degrees of freedom, t >= 0 (finite recurrence, A&S 26.7.3). */
export function studentCdf(t: number, df: number): number {
  if (!(t >= 0) || !Number.isInteger(df) || df < 1) throw new RangeError('studentCdf needs t >= 0 and a whole df >= 1');
  const I = (theta: number): number => {
    const s = Math.sin(theta);
    const c = Math.cos(theta);
    let a = theta; // I0
    let b = s; // I1
    if (df - 1 === 0) return a;
    for (let n = 2; n <= df - 1; n++) {
      const next = (s * c ** (n - 1) + (n - 1) * a) / n;
      a = b;
      b = next;
    }
    return b;
  };
  const theta = Math.atan(t / Math.sqrt(df));
  return (1 + I(theta) / I(Math.PI / 2)) / 2;
}

/** One-sided upper quantile for significance `alpha`, rounded up to thousandths, as "d.ddd". */
export function tQuantile(alpha: number, df: number): string {
  let lo = 0;
  let hi = 20;
  while (hi - lo >= 1e-9) {
    const mid = (lo + hi) / 2;
    if (1 - studentCdf(mid, df) > alpha) lo = mid;
    else hi = mid;
  }
  const k = Math.ceil(hi * 1000);
  return `${Math.floor(k / 1000)}.${String(k % 1000).padStart(3, '0')}`;
}

/** Holm thresholds for steps 1..8 (alpha/8 down to alpha/1), df = W - 1. */
export function holmThresholds(W = WEEKS, alpha = 0.0125, m = PLACES): string[] {
  return Array.from({ length: m }, (_, i) => tQuantile(alpha / (m - i), W - 1));
}

/** "d.ddd" -> p with q = 1000. */
export function thresholdP(s: string): bigint {
  const m = /^(\d+)\.(\d{3})$/.exec(s);
  if (!m) throw new Error(`threshold ${s} is not a decimal with exactly three places`);
  return BigInt(m[1]) * 1000n + BigInt(m[2]);
}

export const pString = (p: bigint): string => `${p / 1000n}.${String(p % 1000n).padStart(3, '0')}`;

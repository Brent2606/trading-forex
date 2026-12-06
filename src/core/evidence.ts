import type { Evaluation, SegmentStats } from './lab';

/**
 * How much the results of the lab say, after all the rules it has tried.
 *
 * The last part of the data (the holdout) is an extra check and no independent evidence: it
 * decides which rules are called robust, and those rank above the others, are chosen first and
 * breed the next ones. Besides, the more rules are tried, the better the best one looks by luck
 * alone. Nothing here picks or ranks a rule; it only shows this.
 */

/** How many standard errors the average result lies above zero: 0 when there is nothing to say. */
export function tValue(s: Pick<SegmentStats, 'n' | 'meanR' | 'sdR'>): number {
  const t = (s.meanR / s.sdR) * Math.sqrt(s.n);
  return s.n >= 2 && s.sdR > 0 && Number.isFinite(t) ? t : 0;
}

/**
 * About the t-value that the best of `tries` rules reaches when none of them has any edge:
 * √(2·ln tries). Below it, a result is no different from luck. Above it, it is a hint and not a
 * proof: trades at the same time on pairs that move together count as separate ones here.
 */
export function luckBar(tries: number): number {
  return Math.sqrt(2 * Math.log(tries > 2 ? tries : 2));
}

export interface Evidence {
  tries: number;
  /** See luckBar. */
  bar: number;
  /** The highest t-value on the last part of the data (null without rules), and how many rules are above the bar. */
  best: number | null;
  above: number;
}

export function evidenceOf(board: readonly Evaluation[], tries: number): Evidence {
  const bar = luckBar(tries);
  const ts = board.map((e) => tValue(e.hold));
  return { tries, bar, best: ts.length ? Math.max(...ts) : null, above: ts.filter((t) => t > bar).length };
}

/** What the column of the extra check means. */
export const EXTRA_CHECK = 'Last 20% of the data. It helps to choose (the robust rules come first), so it is no independent evidence';

export function evidenceText(e: Evidence): string {
  const bar = `After ${e.tries} rules, luck alone gives the best one a t of about ${e.bar.toFixed(1)}`;
  if (e.best === null) return `${bar}. There is no rule to compare with that now`;
  return `${bar}. The highest here is ${e.best.toFixed(1)}: ${e.above ? `${e.above} above it, which is a hint and no proof` : 'no different from luck'}`;
}

import type { ForwardResult, ForwardRow } from './forward';

export interface RegimeReportMeta {
  /** Number of parsed candles. */
  candles: number;
  /** Rows the parser rejected or replaced as duplicates. */
  skipped: number;
  /** UTC millisecond time of the first parsed candle. */
  first: number;
  /** UTC millisecond time of the last parsed candle. */
  last: number;
  horizons: readonly number[];
}

/** Labels seen on fewer days than this get no interval and no t. */
const MIN_DAYS = 20;
const DASH = '–';

const fixed = (x: number | null, digits: number) => (x === null || !Number.isFinite(x) ? DASH : x.toFixed(digits));
const iso = (ms: number) => (Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : DASH);

function row(r: ForwardRow): string {
  const { mean, se, t, days } = r.move;
  const shown = days >= MIN_DAYS;
  const diff = r.persistence !== null && r.baseRate !== null ? r.persistence - r.baseRate : null;
  const interval = shown && mean !== null && se !== null ? `${fixed(mean - 1.96 * se, 4)} to ${fixed(mean + 1.96 * se, 4)}` : DASH;
  const cells = [
    r.label,
    String(r.n),
    String(days),
    fixed(r.baseRate, 3),
    fixed(r.persistence, 3),
    fixed(diff, 3),
    fixed(mean, 4),
    interval,
    shown ? fixed(t, 2) : DASH,
    fixed(r.size, 4),
    fixed(r.sizeRatio, 3),
  ];
  return `| ${cells.join(' | ')} |`;
}

/** Markdown report of a `regimeForward` result. Every number is rounded once, from the unrounded inputs. */
export function renderRegimeReport(result: ForwardResult, meta: RegimeReportMeta): string {
  const out: string[] = [
    '# Market regimes: what the label says about the next bars',
    '',
    `${meta.candles} candles (${meta.skipped} rows skipped), from ${iso(meta.first)} to ${iso(meta.last)}; horizons ${meta.horizons.join(', ')} bars.`,
    '',
    'Made-up and real prices are not told apart here; real prices are run only with the owner\'s approval.',
  ];
  for (const h of result.horizons) {
    out.push(
      '',
      `## After ${h} bars`,
      '',
      '| Label | n | Days | Base rate | Persistence | Persistence − base rate | Move mean | Move 95% interval | Move t | Size | Size ratio |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const r of result.rows) if (r.h === h) out.push(row(r));
  }
  out.push(
    '',
    `Intervals and t are shown only for labels seen on at least ${MIN_DAYS} days.`,
    'Persistence above the base rate and size ratios away from 1 also appear on a random walk, because the indicator windows overlap; they are no evidence by themselves.',
    'Overlapping horizons make neighbouring values dependent; day clusters cover that within one day only, so at 24 hourly bars the interval is about a fifth too narrow.',
  );
  return out.join('\n') + '\n';
}

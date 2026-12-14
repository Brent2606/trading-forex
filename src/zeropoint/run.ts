import type { ZeroPointConfig } from './config';
import { generatePath } from './generate';
import { classificationAtr, classSummary, measurePair, newMirrorTotals, recordPair, sampleSignalBars, type ClassSummary, type MirrorTotals } from './mirror';
import { perTradeInterval, type PathSummary, type PerTradeInterval } from './stats';

export interface MirrorRow {
  stepsPerHour: number;
  stopSlipAtr: number;
  k: number;
  pairs: number;
  /** Per-trade R: mean of the pair sums divided by two, clustered by path. */
  perTrade: PerTradeInterval;
  classes: { A: ClassSummary; B: ClassSummary; C: ClassSummary };
}

export interface ZeroPointResult {
  config: ZeroPointConfig;
  mirror: MirrorRow[];
  checks: { mirrorZeroViolations: number };
  report: string;
}

interface Group {
  stepsPerHour: number;
  X: number;
  k: number;
  /** One summary per path: the sum of its pair sums and two trades per pair. */
  perPath: PathSummary[];
  totals: MirrorTotals;
}

const fmt = (v: number | null, digits = 4): string => (v === null ? '–' : v.toFixed(digits));

function renderReport(cfg: ZeroPointConfig, rows: readonly MirrorRow[], violations: number): string {
  const lines = [
    '# Zero-point instrument (part 1)',
    '',
    'Synthetic prices only (PAPER/DEMO). Mirrored buy/sell pairs with symmetric stops and targets, no spread, no commission.',
    '',
    `- paths: ${cfg.paths}, hours: ${cfg.hours}, pairs per path: ${cfg.mirrorPerPath}`,
    `- steps per hour: ${cfg.stepsPerHour.join(', ')}; stop slippage X (ATR): ${cfg.stopSlipAtr.join(', ')}; k (ATR): ${cfg.mirrorK.join(', ')}`,
    `- sigma calm/busy per hour: ${cfg.sigmaCalm}/${cfg.sigmaBusy}; switch calm→busy ${cfg.pCalmToBusy}, busy→calm ${cfg.pBusyToCalm}; start ${cfg.startPrice}`,
    `- seeds: regime ${cfg.seeds.regime}, step ${cfg.seeds.step}, mirror ${cfg.seeds.mirror}`,
    `- mirror zero violations (X = 0, class A, nonzero pair sum): ${violations}`,
    '',
    '| steps/h | X | k | pairs | mean R/trade | 95% interval | half-width | status | A n | A mean | B n | B mean | C n | C mean |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of rows) {
    const t = r.perTrade;
    const interval = t.lower === null || t.upper === null ? '–' : `${fmt(t.lower)} … ${fmt(t.upper)}`;
    lines.push(
      `| ${r.stepsPerHour} | ${r.stopSlipAtr} | ${r.k} | ${r.pairs} | ${fmt(t.mean)} | ${interval} | ${fmt(t.halfWidth)} | ${t.status} | ` +
        `${r.classes.A.count} | ${fmt(r.classes.A.meanPairSum)} | ${r.classes.B.count} | ${fmt(r.classes.B.meanPairSum)} | ${r.classes.C.count} | ${fmt(r.classes.C.meanPairSum)} |`,
    );
  }
  return lines.join('\n') + '\n';
}

/**
 * Runs the whole measurement: one path at a time, one resolution of it at a time. Keeps only
 * per-path sums and counts and per-class totals, never the trades themselves.
 */
export function runZeroPoint(cfg: ZeroPointConfig): ZeroPointResult {
  // One group per unique (resolution, X, k): a repeated value must not measure the same paths twice.
  const resolutions = [...new Set(cfg.stepsPerHour)];
  const groups: Group[] = [];
  for (const stepsPerHour of resolutions)
    for (const X of new Set(cfg.stopSlipAtr)) for (const k of new Set(cfg.mirrorK)) groups.push({ stepsPerHour, X, k, perPath: [], totals: newMirrorTotals() });

  for (let p = 0; p < cfg.paths; p++) {
    const bars = sampleSignalBars(cfg, p);
    for (const stepsPerHour of resolutions) {
      const { dataset } = generatePath(cfg, stepsPerHour, p);
      const a = classificationAtr(dataset);
      for (const g of groups) {
        if (g.stepsPerHour !== stepsPerHour) continue;
        const path: PathSummary = { sum: 0, count: 0 };
        for (const m of bars) {
          const pair = measurePair(dataset, a, m, g.k, g.X);
          path.sum += pair.pairSum;
          path.count += 2;
          recordPair(g.totals, g.X, pair.cls, pair.pairSum);
        }
        g.perPath.push(path);
      }
    }
  }

  let violations = 0;
  const mirror: MirrorRow[] = groups.map((g) => {
    violations += g.totals.violations;
    return {
      stepsPerHour: g.stepsPerHour,
      stopSlipAtr: g.X,
      k: g.k,
      pairs: g.totals.A.count + g.totals.B.count + g.totals.C.count,
      perTrade: perTradeInterval(g.perPath),
      classes: { A: classSummary(g.totals.A), B: classSummary(g.totals.B), C: classSummary(g.totals.C) },
    };
  });
  return { config: cfg, mirror, checks: { mirrorZeroViolations: violations }, report: renderReport(cfg, mirror, violations) };
}

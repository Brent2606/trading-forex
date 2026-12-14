import { featuresFor } from '../core/lab';
import type { ZeroPointConfig } from './config';
import { generatePath } from './generate';
import { classificationAtr, classSummary, measurePair, newMirrorTotals, recordPair, sampleSignalBars, type ClassSummary, type MirrorTotals } from './mirror';
import { drawGenomes, measureRulesOnPath, poolRuleGroup, RULE_REASONS, ruleSettings, type RulePathSums, type RuleRow } from './rules';
import { perTradeInterval, type PathSummary, type PerTradeInterval } from './stats';
import { verdictU0, verdictU1, type Verdict, type ZeroPointChecks } from './verdicts';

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
  rules: RuleRow[];
  checks: ZeroPointChecks;
  verdicts: { U0: Verdict; U1: Verdict };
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

interface RuleGroup {
  stepsPerHour: number;
  X: number;
  /** One set of sums and counts per path. */
  perPath: RulePathSums[];
}

const fmt = (v: number | null, digits = 4): string => (v === null ? '–' : v.toFixed(digits));
const interval = (t: PerTradeInterval): string => (t.lower === null || t.upper === null ? '–' : `${fmt(t.lower)} … ${fmt(t.upper)}`);
const cells = (t: PerTradeInterval): string => `${fmt(t.mean)} | ${interval(t)} | ${fmt(t.halfWidth)} | ${t.status}`;

function renderReport(cfg: ZeroPointConfig, rows: readonly MirrorRow[], rules: readonly RuleRow[], checks: ZeroPointChecks, verdicts: { U0: Verdict; U1: Verdict }): string {
  const lines = [
    `U0: ${verdicts.U0}`,
    `U1: ${verdicts.U1}`,
    '# Zero-point instrument',
    '',
    'Synthetic prices only (PAPER/DEMO). Mirrored buy/sell pairs with symmetric stops and targets, no spread, no commission.',
    '',
    `- paths: ${cfg.paths}, hours: ${cfg.hours}, pairs per path: ${cfg.mirrorPerPath}`,
    `- steps per hour: ${cfg.stepsPerHour.join(', ')}; stop slippage X (ATR): ${cfg.stopSlipAtr.join(', ')}; k (ATR): ${cfg.mirrorK.join(', ')}`,
    `- sigma calm/busy per hour: ${cfg.sigmaCalm}/${cfg.sigmaBusy}; switch calm→busy ${cfg.pCalmToBusy}, busy→calm ${cfg.pBusyToCalm}; start ${cfg.startPrice}`,
    `- seeds: regime ${cfg.seeds.regime}, step ${cfg.seeds.step}, mirror ${cfg.seeds.mirror}`,
    `- mirror zero violations (X = 0, class A, nonzero pair sum): ${checks.mirrorZeroViolations}`,
    `- random lab rules: ${cfg.rules}, rule seed: ${cfg.ruleSeed}; reference bar mismatches: ${checks.referenceBarMismatches}`,
    '',
    '| steps/h | X | k | pairs | mean R/trade | 95% interval | half-width | status | A n | A pair sum | B n | B pair sum | C n | C pair sum |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of rows) {
    const t = r.perTrade;
    lines.push(
      `| ${r.stepsPerHour} | ${r.stopSlipAtr} | ${r.k} | ${r.pairs} | ${fmt(t.mean)} | ${interval(t)} | ${fmt(t.halfWidth)} | ${t.status} | ` +
        `${r.classes.A.count} | ${fmt(r.classes.A.meanPairSum)} | ${r.classes.B.count} | ${fmt(r.classes.B.meanPairSum)} | ${r.classes.C.count} | ${fmt(r.classes.C.meanPairSum)} |`,
    );
  }
  lines.push(
    '',
    'A: the exit bar touches at most one level, or both legs end at the end of the data. B: it touches both and opens between them. C: it touches both and opens at or beyond one. A pair sum is the R of two trades; mean R/trade is the sum of the pair sums divided by 2 × pairs.',
    '',
    '## Random lab rules against the step reference',
    '',
    'D = dir × (engine exit − reference exit) / stop distance, per trade; Rref = R − D. For engine sl and tp exits the reference exit is the first observed step price at or beyond the stop or target, from the entry bar through the engine exit bar; if no step there reaches a level, the trade counts as a reference bar mismatch and the reference exit is the engine exit. For signal and end exits the reference exit is the engine exit, so D = 0. The D split is by the engine exit reason.',
    '',
    `| steps/h | X | trades | D mean | D 95% interval | D half-width | D status | Rref mean | Rref 95% interval | Rref half-width | Rref status | R mean | R 95% interval | R half-width | R status | ${RULE_REASONS.map((x) => `${x} n | ${x} D mean | ${x} D 95% interval | ${x} D half-width | ${x} D status`).join(' | ')} |`,
    `|${'---|'.repeat(15 + 5 * RULE_REASONS.length)}`,
  );
  for (const r of rules) {
    lines.push(
      `| ${r.stepsPerHour} | ${r.stopSlipAtr} | ${r.D.trades} | ${cells(r.D)} | ${cells(r.Rref)} | ${cells(r.R)} | ` +
        `${RULE_REASONS.map((x) => `${r.byReason[x].trades} | ${cells(r.byReason[x].stats)}`).join(' | ')} |`,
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
  const slips = [...new Set(cfg.stopSlipAtr)];
  const groups: Group[] = [];
  for (const stepsPerHour of resolutions)
    for (const X of slips) for (const k of new Set(cfg.mirrorK)) groups.push({ stepsPerHour, X, k, perPath: [], totals: newMirrorTotals() });
  const ruleGroups: RuleGroup[] = [];
  for (const stepsPerHour of resolutions) for (const X of slips) ruleGroups.push({ stepsPerHour, X, perPath: [] });
  const genomes = drawGenomes(cfg);
  const settings = new Map(slips.map((X) => [X, ruleSettings(X)]));
  let mismatches = 0;

  for (let p = 0; p < cfg.paths; p++) {
    const bars = sampleSignalBars(cfg, p);
    for (const stepsPerHour of resolutions) {
      const { steps, dataset } = generatePath(cfg, stepsPerHour, p);
      const a = classificationAtr(dataset);
      const f = featuresFor(dataset.candles);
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
      for (const rg of ruleGroups) {
        if (rg.stepsPerHour !== stepsPerHour) continue;
        const m = measureRulesOnPath(dataset, a, f, steps, stepsPerHour, genomes, settings.get(rg.X)!);
        mismatches += m.mismatches;
        rg.perPath.push(m.sums);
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
  const rules = ruleGroups.map((g) => poolRuleGroup(g.stepsPerHour, g.X, g.perPath));
  const checks: ZeroPointChecks = { mirrorZeroViolations: violations, referenceBarMismatches: mismatches };
  const verdicts = { U0: verdictU0(rules, checks), U1: verdictU1(rules) };
  return { config: cfg, mirror, rules, checks, verdicts, report: renderReport(cfg, mirror, rules, checks, verdicts) };
}

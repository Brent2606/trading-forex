/**
 * Descriptive tables. Fixed-order doubles; nothing here decides anything.
 */
import { combine, drawdown, RUNS, type Costs, type PopulationRuns, type RuleRun, type RunKind } from './backtest';
import type { Decision, Variant } from './decision';
import { VARIANTS, weeklySums } from './decision';

export interface Row {
  trades: number;
  sumR: number;
  meanR: number;
  usd: number;
  ddPct: number;
  ddR: number;
  /** Trades of this variant without a trade with the same pair, signal bar and side in the other one. */
  unmatched: number;
}

export interface Tables {
  rules: { rule: number; id: string; group: 'acht' | 'controle'; vast: Row; variabel: Row; verschil: Row }[];
  eight: Record<Variant | 'verschil', Row>;
  controls: Record<Variant | 'verschil', Record<keyof Row, { median: number; q1: number; q3: number; min: number; max: number }>>;
  stress: Record<Variant, { eightSumR: number; eightTrades: number }>;
  /** Weekly sums of financed r of the eight, as doubles in fixed order (descriptive). */
  weekly: Record<Variant, number[]>;
  /** The same for the 200 controls together, and the paired difference variabel minus vast. */
  weeklyControls: Record<Variant, number[]>;
  weeklyDifference: { eight: number[]; controls: number[] };
  /** The decision's own weekly sums of the eight, whole micro-R as text: these decide, the doubles above do not. */
  weeklyExactMicroR: Record<Variant, string[]>;
  financing: Record<RunKind, Record<'eight' | 'controls', RuleRun['financing']>>;
  decision?: Decision;
}

/** Weekly sums of the doubles r, in the population's fixed order (rules, then their trades). */
function weeklyR(rs: readonly RuleRun[], W: number): number[] {
  const x = Array.from({ length: W }, () => 0);
  for (const r of rs) for (const t of r.trades) x[t.week] += t.r;
  return x;
}

function financingOf(rs: readonly RuleRun[]): RuleRun['financing'] {
  return {
    costUsd: rs.reduce((a, r) => a + r.financing.costUsd, 0),
    creditUsd: rs.reduce((a, r) => a + r.financing.creditUsd, 0),
    wednesdayTrades: rs.reduce((a, r) => a + r.financing.wednesdayTrades, 0),
  };
}

const key = (t: { pair: string; signalT: number; side: string }) => `${t.pair}|${t.signalT}|${t.side}`;

function row(r: RuleRun, other: RuleRun, costs: Costs): Row {
  const sumR = r.trades.reduce((a, t) => a + t.r, 0);
  const dd = drawdown(r.equity.dev, costs);
  const there = new Set(other.trades.map(key));
  return { trades: r.trades.length, sumR, meanR: r.trades.length ? sumR / r.trades.length : 0, usd: r.usd, ddPct: dd.pct, ddR: dd.r, unmatched: r.trades.filter((t) => !there.has(key(t))).length };
}

const minus = (a: Row, b: Row): Row => {
  const o = {} as Row;
  for (const k of Object.keys(a) as (keyof Row)[]) o[k] = a[k] - b[k];
  return o;
};

function pooled(rs: readonly RuleRun[], others: readonly RuleRun[], costs: Costs): Row {
  const trades = rs.flatMap((r) => r.trades);
  const sumR = trades.reduce((a, t) => a + t.r, 0);
  const dd = drawdown(combine(rs.map((r) => r.equity)).dev, costs);
  const unmatched = rs.reduce((a, r, k) => a + row(r, others[k], costs).unmatched, 0);
  return { trades: trades.length, sumR, meanR: trades.length ? sumR / trades.length : 0, usd: rs.reduce((a, r) => a + r.usd, 0), ddPct: dd.pct, ddR: dd.r, unmatched };
}

/** Nearest-rank quantile over all values (median = mean of the two middle ones for an even count). */
function spread(xs: readonly number[]) {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (!n) return { median: 0, q1: 0, q3: 0, min: 0, max: 0 };
  const rank = (p: number) => s[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))];
  return { median: n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2, q1: rank(0.25), q3: rank(0.75), min: s[0], max: s[n - 1] };
}

/** All tables; `eight` and `controls` hold the runs of each population, in frozen order. */
export function buildTables(eight: PopulationRuns, controls: PopulationRuns, costs: Costs, W: number, decision?: Decision): Tables {
  const rules: Tables['rules'] = [];
  for (const [group, pop] of [['acht', eight], ['controle', controls]] as const) {
    pop.vast.forEach((r, k) => {
      const vast = row(r, pop.variabel[k], costs);
      const variabel = row(pop.variabel[k], r, costs);
      rules.push({ rule: r.rule, id: r.id, group, vast, variabel, verschil: minus(variabel, vast) });
    });
  }
  const e = { vast: pooled(eight.vast, eight.variabel, costs), variabel: pooled(eight.variabel, eight.vast, costs) };
  const cRows = rules.filter((r) => r.group === 'controle');
  const dist = (pick: (r: (typeof rules)[number]) => Row) => {
    const out = {} as Record<keyof Row, ReturnType<typeof spread>>;
    for (const k of ['trades', 'sumR', 'meanR', 'usd', 'ddPct', 'ddR', 'unmatched'] as (keyof Row)[]) out[k] = spread(cRows.map((r) => pick(r)[k]));
    return out;
  };
  const weekly = {} as Tables['weekly'];
  const weeklyControls = {} as Tables['weeklyControls'];
  const weeklyExactMicroR = {} as Tables['weeklyExactMicroR'];
  const stress = {} as Tables['stress'];
  for (const v of VARIANTS) {
    weekly[v] = weeklyR(eight[v], W);
    weeklyControls[v] = weeklyR(controls[v], W);
    weeklyExactMicroR[v] = weeklySums(eight[v].flatMap((r) => r.trades), W).map((u) => u.toString());
    const d = eight[v === 'vast' ? 'vast-dubbel' : 'variabel-dubbel'].flatMap((r) => r.trades);
    stress[v] = { eightSumR: d.reduce((a, t) => a + t.r, 0), eightTrades: d.length };
  }
  return {
    rules,
    eight: { ...e, verschil: minus(e.variabel, e.vast) },
    controls: { vast: dist((r) => r.vast), variabel: dist((r) => r.variabel), verschil: dist((r) => r.verschil) },
    stress,
    weekly,
    weeklyControls,
    weeklyDifference: { eight: weekly.variabel.map((x, k) => x - weekly.vast[k]), controls: weeklyControls.variabel.map((x, k) => x - weeklyControls.vast[k]) },
    weeklyExactMicroR,
    financing: Object.fromEntries(RUNS.map((k) => [k, { eight: financingOf(eight[k]), controls: financingOf(controls[k]) }])) as Tables['financing'],
    decision,
  };
}

/** JSON-safe form (BigInt as decimal text). */
export const jsonSafe = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

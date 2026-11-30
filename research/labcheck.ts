/**
 * Runs frozen rules of the bot's lab with the bot's own backtester and writes down every trade.
 * Plan and bar: research/README.md, "The bot's own lab: do its best rules hold on older years?".
 * The costs the lab leaves out, and the verdict, are in labcheck.py.
 *
 *   node labcheck.mjs check <rules.json> <folder with the lab's former price files>
 *   node labcheck.mjs run <rules.json> <folder with IC Markets' hourly files> <output folder>
 *
 * Bundle it first: npx vite build --ssr research/labcheck.ts --outDir <folder> (see the README).
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBacktest } from '../src/core/backtest';
import { parseCsv } from '../src/core/csv';
import { csvDataset } from '../src/core/datasets';
import { entryAllowed, randomGenome, strategyById, type Genome } from '../src/core/genome';
import { convFn, DEFAULT_LAB, featuresFor, genomeR, LAB_STOP_SLIP_ATR, segmentStats, type Dataset } from '../src/core/lab';
import { Rng } from '../src/core/rng';

/** Nothing from this moment on is used in `run`: the lab's own history starts in late December 2023. */
const CUTOFF = Date.UTC(2023, 9, 1);
const MIN_YEARS = 6;
const RANDOM_RULES = 300;
const RANDOM_SEED = 2026;

interface Frozen {
  id: string;
  desc: string;
  genome: Genome;
  robust: boolean;
  shown: boolean;
  lab: Record<'train' | 'val' | 'hold', { n: number; meanR: number }>;
}

interface Row {
  symbol: string;
  side: 'buy' | 'sell';
  entryT: number;
  exitT: number;
  entry: number;
  units: number;
  /** One unit of the quote currency in dollars, at the entry. */
  q2u: number;
  risk: number;
  r: number;
  /** Signal bar as a share of the pair's history (the lab splits at 0.6 and 0.8). */
  segment: 0 | 1 | 2;
}

/** Price files as the lab reads them, optionally cut off before `until` and without short histories. */
function load(folder: string, until: number | null): Dataset[] {
  const raw = readdirSync(folder)
    .filter((f) => f.endsWith('_H1_real.csv'))
    .sort()
    .map((f) => {
      const csv = parseCsv(readFileSync(join(folder, f), 'utf8'), f);
      // FX is closed from Friday evening to Sunday evening: drop stray weekend bars (as common.py does).
      const open = (t: number) => {
        const d = new Date(t);
        return !(d.getUTCDay() === 6 || (d.getUTCDay() === 0 && d.getUTCHours() < 21));
      };
      const before = csv.candles.length;
      const candles = csv.candles.filter((c) => open(c.t) && (until === null || c.t < until));
      return { csv: { ...csv, candles }, before, skipped: csv.skipped };
    })
    .filter(({ csv }) => {
      const c = csv.candles;
      return c.length > 1000 && (until === null || c[c.length - 1].t - c[0].t >= MIN_YEARS * 365.25 * 86_400_000);
    });
  const last = new Map(raw.map(({ csv }) => [csv.symbol ?? '', csv.candles[csv.candles.length - 1].c]));
  const mid = (s: string) => last.get(s);
  return raw.map(({ csv, before, skipped }) => {
    const c = csv.candles;
    const day = (t: number) => new Date(t).toISOString().slice(0, 10);
    console.log(`  ${csv.symbol}: ${c.length} bars, ${day(c[0].t)} to ${day(c[c.length - 1].t)} (${before - c.length} left out, ${skipped} unreadable)`);
    return csvDataset(csv, mid);
  });
}

/** The same call as the lab's genomeR, but keeping the trades. */
function trades(g: Genome, datasets: readonly Dataset[]): Row[] {
  const strategy = strategyById(g.strategy);
  if (!strategy) throw new Error(`unknown strategy ${g.strategy}`);
  const rows: Row[] = [];
  for (const ds of datasets) {
    const c = ds.candles;
    const n = c.length;
    const f = featuresFor(c);
    const b1 = Math.floor(n * 0.6);
    const b2 = Math.floor(n * 0.8);
    const toUsd = convFn(ds.conv);
    const result = runBacktest({
      candles: c,
      strategy,
      params: g.params,
      pip: ds.pip,
      spreadPips: ds.spreadPips,
      commissionPerLot: DEFAULT_LAB.commissionPerLot,
      startBalance: 100_000,
      riskPct: 0.5,
      fixedLots: 0.1,
      slAtr: g.slAtr,
      tpAtr: g.tpAtr,
      exitOnOpposite: g.exitOnOpposite,
      allowLong: true,
      allowShort: true,
      trendFilter: g.trend,
      leverage: 500,
      quoteToUsd: toUsd,
      stopSlipAtr: LAB_STOP_SLIP_ATR,
      allowEntry: (i) => entryAllowed(g, f, i),
    });
    for (const t of result.trades) {
      const r = t.net / t.risk;
      if (!(t.risk > 0) || !Number.isFinite(r)) continue;
      const i = t.entryIdx - 1;
      rows.push({
        symbol: ds.symbol,
        side: t.side,
        entryT: c[t.entryIdx].t,
        exitT: c[t.exitIdx].t,
        entry: t.entry,
        units: t.units,
        q2u: toUsd(t.entry),
        risk: t.risk,
        r,
        segment: i < b1 ? 0 : i < b2 ? 1 : 2,
      });
    }
  }
  return rows;
}

/** Throws unless the trades give exactly the results of the lab's own function. */
function sameAsLab(g: Genome, datasets: readonly Dataset[], rows: readonly Row[]): void {
  const lab = genomeR(g, datasets, DEFAULT_LAB.commissionPerLot);
  const mine: number[][] = [[], [], []];
  for (const x of rows) mine[x.segment].push(x.r);
  [lab.train, lab.val, lab.hold].forEach((a, k) => {
    if (a.length !== mine[k].length || a.some((v, i) => v !== mine[k][i])) throw new Error(`not the lab's result: ${JSON.stringify(g)}`);
  });
}

/** Every rule with one number 10% (at least one step) down or up. */
function neighbours(g: Genome): Genome[] {
  const out: Genome[] = [];
  const shift = (v: number, step: number, sign: number) => {
    const moved = Math.round((v + sign * Math.max(step, Math.abs(v) * 0.1)) / step) * step;
    return Math.round(moved * 1e6) / 1e6;
  };
  for (const sign of [-1, 1]) {
    for (const [k, v] of Object.entries(g.params)) out.push({ ...g, params: { ...g.params, [k]: shift(v, k === 'mult' || k === 'thr' ? 0.1 : 1, sign) } });
    out.push({ ...g, slAtr: shift(g.slAtr, 0.1, sign) });
    if (g.tpAtr > 0) out.push({ ...g, tpAtr: shift(g.tpAtr, 0.1, sign) });
  }
  return out;
}

const mean = (a: readonly number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const fmt = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(3)}R`;

const [mode, rulesPath, folder, outDir] = process.argv.slice(2);
const rules = JSON.parse(readFileSync(rulesPath, 'utf8')) as Frozen[];

if (mode === 'check') {
  console.log('The lab\'s former price files (2024-2026, not test data):');
  const data = load(folder, null);
  for (const rule of rules) {
    const rows = trades(rule.genome, data);
    sameAsLab(rule.genome, data, rows);
    if (!rule.shown) continue;
    const seg = [0, 1, 2].map((k) => segmentStats(rows.filter((x) => x.segment === k).map((x) => x.r)));
    const was = [rule.lab.train, rule.lab.val, rule.lab.hold];
    console.log(`${rule.desc.split(' · ')[0].padEnd(26)} ` + seg.map((s, k) => `${['practice', 'check', 'unseen'][k]} ${s.n} trades ${fmt(s.meanR)} (lab: ${was[k].n}, ${fmt(was[k].meanR)})`).join(' · '));
  }
  for (const g of neighbours(rules[0].genome)) if (JSON.stringify(g) === JSON.stringify(rules[0].genome)) throw new Error('a neighbour is the rule itself');
  console.log(`trade for trade the lab's own results: all ${rules.length} rules`);
  console.log(`neighbours of the first rule: ${neighbours(rules[0].genome).length}, e.g. ${JSON.stringify(neighbours(rules[0].genome)[0].params)}`);
} else if (mode === 'run') {
  console.log(`IC Markets' history, only bars before ${new Date(CUTOFF).toISOString().slice(0, 10)}:`);
  const data = load(folder, CUTOFF);
  if (data.some((ds) => ds.candles.some((c) => c.t >= CUTOFF))) throw new Error('a bar after the cut-off');
  mkdirSync(outDir, { recursive: true });
  const lines = ['rule,kind,symbol,side,entry_t,exit_t,entry,units,q2u,risk,r'];
  const add = (key: string, kind: string, rows: readonly Row[]) => {
    for (const x of rows) lines.push([key, kind, x.symbol, x.side, x.entryT / 1000, x.exitT / 1000, x.entry, x.units, x.q2u, x.risk, x.r].join(','));
  };
  for (const rule of rules) {
    const rows = trades(rule.genome, data);
    sameAsLab(rule.genome, data, rows);
    add(rule.id, 'rule', rows);
    if (rule.shown) neighbours(rule.genome).forEach((g, k) => add(`${rule.id}~${k}`, 'neighbour', trades(g, data)));
  }
  writeFileSync(join(outDir, 'trades.csv'), lines.join('\n') + '\n');
  const rng = new Rng(RANDOM_SEED);
  const random = Array.from({ length: RANDOM_RULES }, () => {
    const g = randomGenome(rng);
    const rs = trades(g, data).map((x) => x.r);
    return { strategy: g.strategy, n: rs.length, meanR: mean(rs) };
  });
  writeFileSync(join(outDir, 'random.json'), JSON.stringify(random));
  console.log(`${lines.length - 1} trades written; ${random.length} random rules run`);
} else {
  throw new Error('say "check" or "run"');
}

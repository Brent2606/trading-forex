/**
 * The numbers behind docs/holdout-voorstel.md: how long an independent test of the lab's choice
 * has to take, how often the planned test is wrong, and what the present holdout is worth on
 * prices without any edge. It only measures. Nothing in the bot or the lab uses it.
 *
 *   node holdout_power.mjs power <rules.json> <folder with price files>
 *   node holdout_power.mjs noedge [seeds] [rules per seed]
 *
 * The rules are the 24 of labcheck_rules.json, frozen on 30 November 2026. The price files are
 * the lab's own (2024-2026). The lab has used all of them, so `power` takes only the number of
 * trades and their spread from them, never their average: that says nothing about an edge.
 *
 * Bundle it first: npx vite build --ssr research/holdout_power.ts --outDir <folder> (see the README).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TradingEngine } from '../src/core/account';
import { Autopilot, freshAutopilotState } from '../src/core/autopilot';
import { runBacktest } from '../src/core/backtest';
import type { Candle } from '../src/core/candles';
import { parseCsv } from '../src/core/csv';
import { csvDataset, ratesFromData } from '../src/core/datasets';
import { entryAllowed, strategyById, type Genome } from '../src/core/genome';
import { convFn, DEFAULT_LAB, evaluateGenome, featuresFor, genomeR, Lab, scoreSettings, type Dataset, type Evaluation } from '../src/core/lab';
import { Rng } from '../src/core/rng';
import { isFxOpen } from '../src/core/time';

const H = 3_600_000;
const WEEK = 168 * H;
const MONTH = 30.4375 * 24 * H;
/** Strategies that the bot trades at once (docker-compose.yml). */
const PLACES = 8;
/** The planned test: one-sided at 1.25%, on weeks. Critical values of Student's t with n-1 degrees of freedom. */
const CRITICAL: Record<number, number> = { 50: 2.312, 102: 2.275 };
/** Of the normal distribution, for the rough table of months: 1.25%, 1.25% shared by eight rules, and 80% power. */
const Z = { one: 2.2414, eight: 2.9552, power: 0.8416 };

interface Trade {
  /** Start of the signal bar, its place in the series, and the place of the bar the trade ends in. */
  t: number;
  signal: number;
  exit: number;
  bars: number;
  hours: number;
  r: number;
}

const mean = (x: readonly number[]) => x.reduce((a, b) => a + b, 0) / x.length;
const sd = (x: readonly number[]) => Math.sqrt(x.reduce((a, b) => a + (b - mean(x)) ** 2, 0) / (x.length - 1));
const quantile = (x: readonly number[], p: number) => [...x].sort((a, b) => a - b)[Math.min(x.length - 1, Math.floor(p * x.length))];
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

/** The trades of a rule, exactly as genomeR() makes them, with their times. */
function tradesOf(g: Genome, data: readonly Dataset[]): Trade[] {
  const s = scoreSettings(DEFAULT_LAB);
  return data.flatMap((d) => {
    const c = d.candles;
    const f = featuresFor(c);
    const { trades } = runBacktest({
      candles: c,
      strategy: strategyById(g.strategy)!,
      params: g.params,
      pip: d.pip,
      spreadPips: d.spreadPips,
      commissionPerLot: s.commissionPerLot,
      startBalance: s.startBalance,
      riskPct: s.riskPct,
      fixedLots: s.fixedLots,
      slAtr: g.slAtr,
      tpAtr: g.tpAtr,
      exitOnOpposite: g.exitOnOpposite,
      allowLong: s.allowLong,
      allowShort: s.allowShort,
      trendFilter: g.trend,
      leverage: s.leverage,
      quoteToUsd: convFn(d.conv),
      stopSlipAtr: s.stopSlipAtr,
      allowEntry: (i) => entryAllowed(g, f, i),
    });
    return trades
      .filter((t) => t.risk > 0 && Number.isFinite(t.net / t.risk))
      .map((t) => ({ t: c[t.entryIdx - 1].t, signal: t.entryIdx - 1, exit: t.exitIdx, bars: t.exitIdx - t.entryIdx, hours: (c[t.exitIdx].t - c[t.entryIdx].t) / H, r: t.net / t.risk }));
  });
}

/** How much more uncertain an average is than with independent trades: trades of one week move together. */
function clustering(trades: readonly Trade[]): number {
  const m = mean(trades.map((t) => t.r));
  const week = new Map<number, number>();
  for (const t of trades) week.set(Math.floor(t.t / WEEK), (week.get(Math.floor(t.t / WEEK)) ?? 0) + t.r - m);
  return [...week.values()].reduce((a, x) => a + x * x, 0) / trades.reduce((a, t) => a + (t.r - m) ** 2, 0);
}

/** t-value of the average week. Every week counts, also one without trades. */
const weeklyT = (x: readonly number[]) => (mean(x) / sd(x)) * Math.sqrt(x.length);

/** The same with Newey-West errors (lag 4), which allow for weeks that depend on the ones before. */
function neweyWestT(x: readonly number[]): number {
  const n = x.length;
  const m = mean(x);
  let v = 0;
  for (let k = 0; k <= 4; k++) {
    let c = 0;
    for (let i = k; i < n; i++) c += (x[i] - m) * (x[i - k] - m);
    v += ((k ? 2 * (1 - k / 5) : 1) * c) / n;
  }
  return v > 0 ? m / Math.sqrt(v / (n - 1)) : 0;
}

/** The strategies that the autopilot itself picks from this leaderboard when all its places are free. */
function choice(board: Evaluation[]): Genome[] {
  const state = freshAutopilotState({ enabled: true, maxDeployments: PLACES, mode: 'explore' });
  const nothing = () => undefined;
  const pilot = new Autopilot(state, {
    engine: { state: { positions: [] } } as unknown as TradingEngine,
    series: () => [],
    quote: nothing,
    mid: nothing,
    now: () => 0,
    validate: async () => ({ ok: false, detail: '' }),
    log: () => {},
  });
  pilot.sync(board);
  return state.deployments.map((d) => d.genome);
}

function power(rulesFile: string, folder: string): void {
  const files = readdirSync(folder)
    .filter((f) => /\.csv$/i.test(f))
    .sort()
    .map((f) => parseCsv(readFileSync(join(folder, f), 'utf8'), f));
  const rate = ratesFromData(files.map((c) => [c.symbol, c.candles] as const), () => undefined);
  const data = files.map((c) => csvDataset(c, rate));
  const first = Math.min(...data.map((d) => d.candles[0].t));
  const last = Math.max(...data.map((d) => d.candles[d.candles.length - 1].t));
  const months = (last - first) / MONTH;
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  console.log(`${data.length} pairs, ${day(first)} to ${day(last)}, ${months.toFixed(1)} months`);
  const c0 = data[0].candles;
  console.log(`${data[0].symbol}: validation from ${day(c0[Math.floor(c0.length * 0.6)].t)}, holdout from ${day(c0[Math.floor(c0.length * 0.8)].t)}`);

  type Frozen = { desc: string; genome: Genome; robust: boolean };
  const rules = JSON.parse(readFileSync(rulesFile, 'utf8')) as Frozen[];
  const trades = rules.map((r) => tradesOf(r.genome, data));
  rules.forEach((r, k) => {
    const lab = genomeR(r.genome, data, scoreSettings(DEFAULT_LAB));
    const all = [...lab.train, ...lab.val, ...lab.hold];
    const same = all.length === trades[k].length && Math.abs(all.reduce((a, b) => a + b, 0) - trades[k].reduce((a, t) => a + t.r, 0)) < 1e-9;
    if (!same) throw new Error(`Other trades than the lab's: ${r.desc}`);
  });
  console.log(`${rules.length} rules, all with exactly the lab's trades`);

  const per = { months: trades.map((t) => t.length / months), sd: trades.map((t) => sd(t.map((x) => x.r))), clustering: trades.map(clustering) };
  for (const [name, x] of Object.entries(per)) console.log(`  one rule, ${name === 'months' ? 'trades a month' : name}: ${quantile(x, 0).toFixed(2)} to ${quantile(x, 1).toFixed(2)}, median ${quantile(x, 0.5).toFixed(2)}`);
  const all = trades.flat();
  console.log(`  duration in bars: median ${quantile(all.map((t) => t.bars), 0.5)}, 99% within ${quantile(all.map((t) => t.bars), 0.99)}, longest ${Math.max(...all.map((t) => t.bars))} (${Math.round(Math.max(...all.map((t) => t.hours)) / 24)} days)`);
  for (const [name, from, to] of [['training', 0, 0.6], ['validation', 0.6, 0.8]] as const) {
    let part = 0;
    let across = 0;
    for (const r of rules) {
      for (const d of data) {
        const n = d.candles.length;
        for (const t of tradesOf(r.genome, [d])) {
          if (t.signal < Math.floor(n * from) || t.signal >= Math.floor(n * to)) continue;
          part++;
          if (t.exit >= Math.floor(n * to)) across++;
        }
      }
    }
    console.log(`  ${across} of ${part} ${name} trades end in the part after it`);
  }

  const board = rules.map((r, k): Evaluation => ({ ...evaluateGenome(r.genome, data, DEFAULT_LAB), robust: r.robust, validated: true, score: rules.length - k }));
  const cohort = choice(board).map((g) => trades[rules.findIndex((r) => r.genome === g)]);
  const pile = cohort.flat();
  const s = sd(pile.map((t) => t.r));
  const cluster = clustering(pile);
  const perMonth = pile.length / months;
  console.log(`the autopilot's own ${cohort.length}: ${pile.length} trades, ${perMonth.toFixed(0)} a month, sd ${s.toFixed(2)}R, clustering ${cluster.toFixed(2)}`);

  console.log('months for 80% power, by the true edge per trade:');
  const need = (z: number, edge: number, dev: number, clus: number, rateOf: number) => ((((z + Z.power) * dev) / edge) ** 2 * clus) / rateOf;
  for (const edge of [0.05, 0.1, 0.15, 0.2]) {
    const group = need(Z.one, edge, s, cluster, perMonth);
    const single = need(Z.eight, edge, quantile(per.sd, 0.5), quantile(per.clustering, 0.5), quantile(per.months, 0.5));
    console.log(`  ${edge.toFixed(2)}R: the group ${group.toFixed(0)}, one of its eight rules by itself ${single.toFixed(0)}`);
  }

  // The weeks as they were, with their own number of trades and the average taken out.
  const weeks = Math.floor((Math.max(...pile.map((t) => t.t)) - first) / WEEK);
  const sum = new Array<number>(weeks).fill(0);
  const count = new Array<number>(weeks).fill(0);
  for (const t of pile) {
    const k = Math.floor((t.t - first) / WEEK);
    if (k >= weeks) continue;
    sum[k] += t.r;
    count[k]++;
  }
  const m = sum.reduce((a, b) => a + b) / count.reduce((a, b) => a + b);
  const flat = sum.map((x, k) => x - m * count[k]);
  const lag = (k: number) => flat.slice(k).reduce((a, x, i) => a + x * flat[i], 0) / flat.reduce((a, x) => a + x * x, 0);
  console.log(`weeks: ${weeks}, correlation with 1 to 4 weeks before: ${[1, 2, 3, 4].map((k) => lag(k).toFixed(2)).join(', ')}`);

  const rng = new Rng(7);
  const RUNS = 20_000;
  /** A made-up period with a known edge, from blocks of four real weeks. */
  const period = (length: number, edge: number): number[] => {
    const x: number[] = [];
    while (x.length < length) {
      const at = Math.floor(rng.next() * (weeks - 3));
      for (let k = 0; k < 4 && x.length < length; k++) x.push(flat[at + k] + edge * count[at + k]);
    }
    return x;
  };
  const share = (runs: number, test: () => boolean) => {
    let hits = 0;
    for (let k = 0; k < runs; k++) if (test()) hits++;
    return pct(hits / runs);
  };
  console.log(`the planned test, ${RUNS} made-up periods each (one-sided 1.25%):`);
  for (const length of [50, 102]) {
    for (const edge of [0, 0.05, 0.1, 0.15, 0.2]) {
      const periods = Array.from({ length: RUNS }, () => period(length, edge));
      const passes = (t: (x: number[]) => number) => pct(periods.filter((x) => t(x) > CRITICAL[length]).length / RUNS);
      console.log(`  ${length} weeks, true edge ${edge.toFixed(2)}R: passes ${passes(weeklyT)} (Newey-West ${passes(neweyWestT)})`);
    }
  }
  const peek = share(RUNS, () => {
    const x = period(50, 0);
    for (let w = 10; w <= 50; w++) if (weeklyT(x.slice(0, w)) > CRITICAL[50]) return true;
    return false;
  });
  console.log(`  without any edge, looking every week from week 10 and stopping at the first pass: ${peek}`);
  for (const tries of [5, 20, 100]) {
    const any = share(3000, () => Array.from({ length: tries }).some(() => weeklyT(period(50, 0)) > CRITICAL[50]));
    console.log(`  without any edge, ${tries} independent attempts: at least one passes in ${any}`);
  }
}

/**
 * The lab searches the first 80% of pure random walks, on which every rule only loses its costs.
 * How do the rules that it calls robust do on its own holdout, and on the 20% nobody has seen?
 */
function noEdge(seeds: number, steps: number): void {
  const BARS = 10_000;
  const SEEN = 8000;
  const total = { rules: 0, train: 0, val: 0, hold: 0, unseen: 0, holdUp: 0, unseenUp: 0, trades: 0 };
  for (let seed = 1; seed <= seeds; seed++) {
    const rng = new Rng(1000 + seed);
    const normal = () => Math.sqrt(-2 * Math.log(1 - rng.next())) * Math.cos(2 * Math.PI * rng.next());
    const full = Array.from({ length: 16 }, (_, k): Dataset => {
      const candles: Candle[] = [];
      let p = 1 + k * 0.05;
      for (let t = Date.UTC(2023, 0, 2); candles.length < BARS; t += H) {
        if (!isFxOpen(t)) continue;
        const o = p;
        let h = p;
        let l = p;
        for (let q = 0; q < 6; q++) {
          p *= Math.exp((normal() * 0.0011) / Math.sqrt(6));
          h = Math.max(h, p);
          l = Math.min(l, p);
        }
        candles.push({ t, o, h, l, c: p, v: 1 });
      }
      return { symbol: `P${k}`, candles, pip: 0.0001, spreadPips: 1, conv: { kind: 'one' } };
    });
    const lab = new Lab(seed, { ...DEFAULT_LAB, hofSize: PLACES * 3 });
    lab.setData(full.map((d) => ({ ...d, candles: d.candles.slice(0, SEEN) })), 'real', 'random walk');
    for (let k = 0; k < steps; k++) lab.step();
    const robust = lab.hof().filter((e) => e.robust);
    for (const e of robust) {
      const fresh = tradesOf(e.genome, full).filter((t) => t.signal >= SEEN).map((t) => t.r);
      const unseen = fresh.length ? mean(fresh) : 0;
      total.rules++;
      total.train += e.train.meanR;
      total.val += e.val.meanR;
      total.hold += e.hold.meanR;
      total.unseen += unseen;
      total.holdUp += e.hold.meanR > 0 ? 1 : 0;
      total.unseenUp += unseen > 0 ? 1 : 0;
      total.trades += fresh.length;
    }
    console.log(`seed ${seed}: ${lab.stats.tested} rules tried, ${robust.length} called robust`);
  }
  const r = (x: number) => (x / total.rules).toFixed(3);
  console.log(`${total.rules} robust rules, average R a trade: training ${r(total.train)}, validation ${r(total.val)}, holdout ${r(total.hold)}; on data nobody saw ${r(total.unseen)} (${total.trades} trades)`);
  console.log(`above zero: holdout ${total.holdUp} of ${total.rules}, unseen ${total.unseenUp} of ${total.rules}`);
}

const [command, ...args] = process.argv.slice(2);
if (command === 'power' && args.length === 2) power(args[0], args[1]);
else if (command === 'noedge') noEdge(Number(args[0] ?? 6), Number(args[1] ?? 3000));
else {
  console.error('node holdout_power.mjs power <rules.json> <folder with price files> | noedge [seeds] [rules per seed]');
  process.exit(1);
}

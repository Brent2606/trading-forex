import { aggregate, TF_MS, type Candle, type Timeframe } from '../src/core/candles';
import type { CsvImport } from '../src/core/csv';
import { MAX_HOLE, MAX_MISSING, seriesProblem } from '../src/core/dataQuality';
import { csvDataset, marketDatasets, ratesFromData } from '../src/core/datasets';
import type { Dataset } from '../src/core/lab';
import type { MidLookup } from '../src/core/rates';

/** The price data the lab should work on now. */
export interface LabData {
  datasets: Dataset[];
  kind: 'sim' | 'real';
  /** Shown in the terminal. */
  label: string;
  /** Where the prices come from: part of the data's identity (see dataIdentity). */
  source: string;
  /** Only stands in until the broker's long history is loaded. */
  provisional: boolean;
  /** What the autopilot's settings show. */
  labData: 'sim' | 'csv';
}

export interface LabSources {
  tf: Timeframe;
  universe: readonly string[];
  mid: MidLookup;
  market: { label: string; real: boolean; series(symbol: string, tf: Timeframe): readonly Candle[] };
  ctrader: { label: string; researchReady: boolean; research: Readonly<Record<string, Candle[]>> } | null;
  /** The bot has no prices: its broker is not connected or not set up. Nothing here comes from the prices it will trade on. */
  waiting?: boolean;
  /** Reads the price files in the history folder (slow, so only called when needed). */
  files: () => { datasets: Dataset[]; names: string[] };
}

/**
 * Best source first: years of the broker's own hourly bars (the prices the bot trades on), then
 * the price files, then the broker's shorter live series, then the simulator. With cTrader
 * connected, everything but its own long history is provisional. While the bot has no prices,
 * everything is.
 */
export function chooseLabData(s: LabSources): LabData {
  const { tf, universe, mid, market, ctrader } = s;
  if (ctrader?.researchReady) {
    const datasets = marketDatasets((x) => (tf === 'H1' ? ctrader.research[x] : aggregate(ctrader.research[x], tf)), tf, universe, mid);
    return {
      datasets,
      kind: 'real',
      label: `${ctrader.label} history ${tf}, ${datasets.length} pairs, ${datasets[0]?.candles.length ?? 0} bars each (real prices)`,
      source: `history ${tf} · ${ctrader.label}`,
      provisional: false,
      labData: 'sim',
    };
  }
  const waiting = !!s.waiting;
  const provisional = ctrader !== null || waiting;
  const prefix = waiting ? 'temporary until the broker is connected: ' : provisional ? 'temporary until the cTrader history is loaded: ' : '';
  const files = s.files();
  if (files.datasets.length) {
    return { datasets: files.datasets, kind: 'real', label: `${prefix}real data: ${files.names.join(', ')}`, source: 'files', provisional, labData: 'csv' };
  }
  if (waiting) return { datasets: [], kind: 'real', label: `${prefix}no prices`, source: 'none', provisional, labData: 'sim' };
  const datasets = marketDatasets((x, t) => market.series(x, t), tf, universe, mid);
  return market.real
    ? { datasets, kind: 'real', label: `${prefix}${market.label} ${tf}, ${datasets.length} pairs (real prices)`, source: `live ${tf} · ${market.label}`, provisional, labData: 'sim' }
    : { datasets, kind: 'sim', label: `simulated ${tf}, ${datasets.length} pairs`, source: `simulated ${tf}`, provisional, labData: 'sim' };
}

/**
 * The price files as data for the lab: one file per pair, in the lab's timeframe. A file that
 * would give scores that mean nothing is left out, with the reason: bars that are longer than
 * the lab's, a second file of the same pair, or bars that can't be right (see seriesProblem).
 */
export function fileDatasets(
  files: readonly { name: string; csv: CsvImport }[],
  tf: Timeframe,
  mid: MidLookup,
  now: number,
): { datasets: Dataset[]; names: string[]; skipped: { name: string; why: string }[] } {
  const skipped: { name: string; why: string }[] = [];
  const usable: { name: string; csv: CsvImport }[] = [];
  for (const { name, csv } of files) {
    const skip = (why: string) => void skipped.push({ name, why });
    // Only bars that fit a whole number of times in one of the lab's: longer ones never do.
    if (!(csv.barMs > 0) || TF_MS[tf] % csv.barMs !== 0) {
      skip(`its bars of ${Math.round(csv.barMs / 60_000)} minutes can't be used for ${tf}`);
      continue;
    }
    const candles = csv.barMs === TF_MS[tf] ? csv.candles : aggregate(csv.candles, tf);
    const problem = seriesProblem(candles, tf, { maxHole: MAX_HOLE, maxMissing: MAX_MISSING, now, maxAhead: 24 * 3_600_000 });
    if (problem) {
      skip(problem);
      continue;
    }
    const last = (c: CsvImport) => c.candles[c.candles.length - 1].t;
    const twin = csv.symbol ? usable.findIndex((x) => x.csv.symbol === csv.symbol) : -1;
    const next = { name, csv: { ...csv, candles } };
    if (twin < 0) usable.push(next);
    else if (last(csv) > last(usable[twin].csv)) {
      skipped.push({ name: usable[twin].name, why: `${name} has newer bars of ${csv.symbol}` });
      usable[twin] = next;
    } else skip(`${usable[twin].name} already has bars of ${csv.symbol}`);
  }
  // Conversion rates from the files themselves, so the same files always give the same scores.
  const rate = ratesFromData(
    usable.map(({ csv }) => [csv.symbol, csv.candles] as const),
    mid,
  );
  const datasets: Dataset[] = [];
  const names: string[] = [];
  for (const { name, csv } of usable) {
    try {
      datasets.push(csvDataset(csv, rate));
      names.push(`${name} (${csv.candles.length} bars)`);
    } catch (e) {
      skipped.push({ name, why: e instanceof Error ? e.message : String(e) });
    }
  }
  return { datasets, names, skipped };
}

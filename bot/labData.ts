import { aggregate, type Candle, type Timeframe } from '../src/core/candles';
import { marketDatasets } from '../src/core/datasets';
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
  /** Reads the price files in the history folder (slow, so only called when needed). */
  files: () => { datasets: Dataset[]; names: string[] };
}

/**
 * Best source first: years of the broker's own hourly bars (the prices the bot trades on), then
 * the price files, then the broker's shorter live series, then the simulator. With cTrader
 * connected, everything but its own long history is provisional.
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
  const provisional = ctrader !== null;
  const prefix = provisional ? 'temporary until the cTrader history is loaded: ' : '';
  const files = s.files();
  if (files.datasets.length) {
    return { datasets: files.datasets, kind: 'real', label: `${prefix}real data: ${files.names.join(', ')}`, source: 'files', provisional, labData: 'csv' };
  }
  const datasets = marketDatasets((x, t) => market.series(x, t), tf, universe, mid);
  return market.real
    ? { datasets, kind: 'real', label: `${prefix}${market.label} ${tf}, ${datasets.length} pairs (real prices)`, source: `live ${tf} · ${market.label}`, provisional, labData: 'sim' }
    : { datasets, kind: 'sim', label: `simulated ${tf}, ${datasets.length} pairs`, source: `simulated ${tf}`, provisional, labData: 'sim' };
}

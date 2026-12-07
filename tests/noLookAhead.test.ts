import { describe, expect, it } from 'vitest';
import { defaultParams, runBacktest, STRATEGIES, type BacktestConfig, type BtTrade, type Strategy } from '../src/core/backtest';
import type { Candle } from '../src/core/candles';
import { computeFeatures, randomGenome, signalAt, type Features, type Genome } from '../src/core/genome';
import { Rng } from '../src/core/rng';
import { bar } from './helpers';

/**
 * No look-ahead guard: a decision at bar i may only depend on bars 0..i. For every strategy,
 * random genome and the backtester, the outputs on a truncated series (prefix of length k)
 * must equal the outputs on the full series at every index i < k.
 */

const H = 3_600_000;
const START = Date.UTC(2026, 0, 5);
const BARS = 720;
const SEEDS = [17, 109, 2027] as const;
const PREFIXES = [16, 49, 62, 100, 199, 200, 201, 250, 263, 301, 433, 577, 719] as const;
const GENOME_SEED = 90210;
const GENOME_COUNT = 8;

function series(seed: number): Candle[] {
  const rng = new Rng(seed);
  const out: Candle[] = [];
  let price = 1.1;
  for (let i = 0; i < BARS; i++) {
    const o = price;
    const c = o + 0.001 * rng.normal();
    const up = 0.00015 + 0.00025 * rng.next();
    const down = 0.00015 + 0.00025 * rng.next();
    out.push(bar(START + i * H, o, Math.max(o, c) + up, Math.min(o, c) - down, c));
    price = c;
  }
  return out;
}

const SERIES = new Map<number, Candle[]>(SEEDS.map((s) => [s, series(s)]));

/**
 * The one comparison helper: the full-series output must have `fullLen` entries, the prefix
 * output exactly `k`, and both must agree exactly at every index 0 <= i < k.
 */
function assertPrefixAgrees<T>(ctx: string, full: ArrayLike<T>, fullLen: number, prefix: ArrayLike<T>, k: number): void {
  if (full.length !== fullLen || prefix.length !== k) {
    throw new Error(`look-ahead check: ${ctx} k=${k}: length mismatch full=${full.length} (want ${fullLen}) prefix=${prefix.length} (want ${k})`);
  }
  for (let i = 0; i < k; i++) {
    if (full[i] !== prefix[i]) {
      throw new Error(`look-ahead detected: ${ctx} k=${k} bar=${i}: full=${String(full[i])} prefix=${String(prefix[i])}`);
    }
  }
}

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;

function validParams(p: Record<string, number>): boolean {
  if ('fast' in p && 'slow' in p && !(p.fast < p.slow)) return false;
  if ('lower' in p && 'upper' in p && !(p.lower < p.upper)) return false;
  return true;
}

/** Two distinct valid alternatives: one default changed at a time by a few steps, within bounds. */
function alternativeParams(s: Strategy): Record<string, number>[] {
  const base = defaultParams(s);
  const seen = new Set([JSON.stringify(base)]);
  const out: Record<string, number>[] = [];
  for (const steps of [-5, 5, -1, 1, -2, 2]) {
    for (const def of s.params) {
      if (out.length >= 2) return out;
      const v = round6(def.def + steps * def.step);
      if (v < def.min || v > def.max) continue;
      const p = { ...base, [def.key]: v };
      const key = JSON.stringify(p);
      if (seen.has(key) || !validParams(p)) continue;
      seen.add(key);
      out.push(p);
    }
  }
  return out;
}

function config(strategy: Strategy, params: Record<string, number>, candles: readonly Candle[]): BacktestConfig {
  return {
    candles,
    strategy,
    params,
    pip: 0.0001,
    spreadPips: 0.6,
    commissionPerLot: 3.5,
    startBalance: 10_000,
    riskPct: 1,
    fixedLots: 0.1,
    slAtr: 2,
    tpAtr: 3,
    stopSlipAtr: 0.2,
    exitOnOpposite: true,
    allowLong: true,
    allowShort: true,
    trendFilter: 0,
    leverage: 30,
    quoteToUsd: () => 1,
  };
}

const TRADE_KEYS: readonly (keyof BtTrade)[] = ['side', 'entryIdx', 'exitIdx', 'entry', 'exit', 'units', 'pips', 'net', 'risk', 'reason'];

/** Compares the closed trades with exitIdx < k - 1 of both runs; returns how many were compared. */
function assertTradesAgree(ctx: string, full: BtTrade[], prefix: BtTrade[], k: number): number {
  const a = full.filter((t) => t.exitIdx < k - 1);
  const b = prefix.filter((t) => t.exitIdx < k - 1);
  const n = Math.max(a.length, b.length);
  for (let j = 0; j < n; j++) {
    const x = a[j];
    const y = b[j];
    const same = x !== undefined && y !== undefined && Object.keys(x).length === Object.keys(y).length && TRADE_KEYS.every((key) => x[key] === y[key]);
    if (!same) {
      const exitBar = Math.min(x?.exitIdx ?? Infinity, y?.exitIdx ?? Infinity);
      throw new Error(
        `look-ahead in backtest: ${ctx} k=${k} trade #${j} first differing exit bar=${exitBar}: full=${JSON.stringify(x)} prefix=${JSON.stringify(y)}`,
      );
    }
  }
  return a.length;
}

describe('no look-ahead: strategy signals and backtest trades', () => {
  for (const strategy of STRATEGIES) {
    it(`${strategy.name} (${strategy.id}) gives the same signals and closed trades on every prefix`, () => {
      const alts = alternativeParams(strategy);
      expect(alts).toHaveLength(2);
      expect(new Set(alts.map((p) => JSON.stringify(p))).size).toBe(2);
      const paramSets = [defaultParams(strategy), ...alts];
      let comparedTrades = 0;
      for (const params of paramSets) {
        for (const seed of SEEDS) {
          const candles = SERIES.get(seed)!;
          const ctxBase = `strategy=${strategy.name} (${strategy.id}) seed=${seed} params=${JSON.stringify(params)}`;
          const fullSig = strategy.signals(candles, params);
          const fullBt = runBacktest(config(strategy, params, candles));
          for (const k of PREFIXES) {
            const part = candles.slice(0, k);
            assertPrefixAgrees(ctxBase, fullSig, candles.length, strategy.signals(part, params), k);
            comparedTrades += assertTradesAgree(ctxBase, fullBt.trades, runBacktest(config(strategy, params, part)).trades, k);
          }
        }
      }
      expect(comparedTrades).toBeGreaterThan(0);
    });
  }
});

describe('no look-ahead: genome entry decisions', () => {
  it(`${GENOME_COUNT} random genomes (seed ${GENOME_SEED}) give the same signalAt on every prefix`, () => {
    const rng = new Rng(GENOME_SEED);
    const genomes: Genome[] = Array.from({ length: GENOME_COUNT }, () => randomGenome(rng));
    let nonNull = 0;
    for (const seed of SEEDS) {
      const candles = SERIES.get(seed)!;
      const inputs: { k: number; input: Candle[]; features: Features }[] = PREFIXES.map((k) => {
        const input = candles.slice(0, k);
        return { k, input, features: computeFeatures(input) };
      });
      const fullFeatures = computeFeatures(candles);
      genomes.forEach((g, idx) => {
        const ctx = `genome seed=${GENOME_SEED} sample=${idx} strategy=${g.strategy} genome=${JSON.stringify(g)} price seed=${seed}`;
        const full: ('buy' | 'sell' | null)[] = [];
        for (let i = 0; i < candles.length; i++) {
          const s = signalAt(g, candles, fullFeatures, i);
          if (s !== null) nonNull++;
          full.push(s);
        }
        for (const { k, input, features } of inputs) {
          const part: ('buy' | 'sell' | null)[] = [];
          for (let i = 0; i < k; i++) part.push(signalAt(g, input, features, i));
          assertPrefixAgrees(ctx, full, candles.length, part, k);
        }
      });
    }
    expect(nonNull).toBeGreaterThan(0);
  });
});

describe('no look-ahead: negative control', () => {
  it('the comparison helper catches a strategy that peeks at the next bar', () => {
    const peeker: Strategy = {
      id: 'peek-next',
      name: 'Peeks Next Bar',
      blurb: '',
      params: [],
      signals(c) {
        const out = new Int8Array(c.length);
        for (let i = 0; i < c.length - 1; i++) out[i] = c[i + 1].c > c[i].c ? 1 : -1;
        return out; // last bar stays 0: there is no next bar to peek at
      },
    };
    const candles = [1.1, 1.101, 1.102].map((c, i) => bar(START + i * H, c, c + 0.0005, c - 0.0005, c));
    const k = 2;
    const ctx = `strategy=${peeker.name} (${peeker.id})`;
    expect(() => assertPrefixAgrees(ctx, peeker.signals(candles, {}), candles.length, peeker.signals(candles.slice(0, k), {}), k)).toThrow(
      /look-ahead detected: strategy=Peeks Next Bar \(peek-next\) k=2 bar=1: full=1 prefix=0/,
    );
  });
});

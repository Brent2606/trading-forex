import type { Dataset } from './lab';

/** What identifies the price data the lab works on: the same id means the same prices. */
export interface DataIdentity {
  /** source | pairs | bars | newest closed bar | hash */
  id: string;
  source: string;
  pairs: number;
  /** Closed bars of all pairs together. */
  bars: number;
  /** Start of the newest closed bar of any pair (UTC ms), 0 without bars. */
  lastBar: number;
  /** 64 bits over every bar and the costs per pair. */
  hash: string;
}

const rotl = (x: number, k: number) => (x << k) | (x >>> (32 - k));
const mix = (x: number) => {
  let h = x;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
};

/**
 * Identifies a set of closed bars by where they come from, how many there are, the newest one
 * and a hash of all of them. The number of bars alone is not enough: a refresh that always
 * asks for the last 18,000 bars returns new prices with the same count.
 *
 * Left out on purpose: the volume (the lab does not use it) and the conversion rate to dollars
 * (it follows today's price, so every check would look like new data).
 */
export function dataIdentity(source: string, datasets: readonly Dataset[]): DataIdentity {
  let a = 0x9747b28c;
  let b = 0x1b873593;
  const word = (w: number) => {
    const k = Math.imul(rotl(Math.imul(w, 0xcc9e2d51), 15), 0x1b873593);
    a = (Math.imul(rotl(a ^ k, 13), 5) + 0xe6546b64) | 0;
    b = (Math.imul(rotl(b ^ w, 17), 0x9e3779b1) + 0x52dce729) | 0;
  };
  const f = new Float64Array(1);
  const u = new Uint32Array(f.buffer);
  const num = (x: number) => {
    f[0] = x;
    word(u[0]);
    word(u[1]);
  };
  let bars = 0;
  let lastBar = 0;
  for (const ds of datasets) {
    for (let i = 0; i < ds.symbol.length; i++) word(ds.symbol.charCodeAt(i));
    num(ds.pip);
    num(ds.spreadPips);
    num(ds.candles.length);
    for (const c of ds.candles) {
      num(c.t);
      num(c.o);
      num(c.h);
      num(c.l);
      num(c.c);
    }
    bars += ds.candles.length;
    const last = ds.candles[ds.candles.length - 1];
    if (last && last.t > lastBar) lastBar = last.t;
  }
  const hash = [mix(a), mix(b)].map((x) => x.toString(16).padStart(8, '0')).join('');
  const until = lastBar ? new Date(lastBar).toISOString() : '-';
  return { id: [source, datasets.length, bars, until, hash].join(' | '), source, pairs: datasets.length, bars, lastBar, hash };
}

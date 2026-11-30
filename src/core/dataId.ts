import type { Dataset } from './lab';
import { Sha256 } from './sha256';

/**
 * Name of the byte layout that is hashed (see dataIdentity). A change of the layout gets a new
 * name, so identities made with two layouts can never look equal.
 */
export const DATA_LAYOUT = 'neonfx-data-1';

/** What identifies the price data the lab works on: the same id means the same data. */
export interface DataIdentity {
  /** source | pairs | bars | newest closed bar | hash */
  id: string;
  source: string;
  pairs: number;
  /** Closed bars of all pairs together. */
  bars: number;
  /** Start of the newest closed bar of any pair (UTC ms), 0 without bars. */
  lastBar: number;
  /** SHA-256 over everything the backtest reads from the data, as 64 hex characters. */
  hash: string;
}

const utf8 = new TextEncoder();
/** Bytes gathered before they go to the hash; a multiple of the 64-byte block of SHA-256. */
const CHUNK = 1 << 16;

/**
 * Identifies a set of closed bars by where they come from, how many there are, the newest one
 * and a hash of all of them. The number of bars alone is not enough: a refresh that always
 * asks for the last 18,000 bars returns new prices with the same count.
 *
 * The hash is SHA-256 over these bytes, where a number is an IEEE-754 double in little-endian
 * order and a text is the number of its UTF-8 bytes followed by those bytes:
 *
 *   the layout name, the number of pairs, and then per pair, in the order given:
 *     symbol, pip, spread in pips,
 *     conversion to dollars: its kind (0 = the quote currency is the dollar, 1 = one over the
 *       price, 2 = a fixed rate) and the fixed rate (0 unless the kind is 2),
 *     the number of bars, and per bar: t, o, h, l, c, v
 *
 * That is everything the backtest reads from a dataset: the prices, the costs per pair and the
 * rate that turns a result into dollars. So for one rule and one set of lab settings the same
 * id means the same score, and anything that can change a score changes the id. The volume is
 * in it although no signal uses it today, so that the id stays right when one does.
 */
export function dataIdentity(source: string, datasets: readonly Dataset[]): DataIdentity {
  const sha = new Sha256();
  const bytes = new Uint8Array(CHUNK);
  const view = new DataView(bytes.buffer);
  let n = 0;
  const number = (x: number) => {
    if (n + 8 > CHUNK) {
      sha.update(bytes.subarray(0, n));
      n = 0;
    }
    view.setFloat64(n, x, true);
    n += 8;
  };
  const text = (s: string) => {
    const b = utf8.encode(s);
    number(b.length);
    sha.update(bytes.subarray(0, n));
    n = 0;
    sha.update(b);
  };

  let bars = 0;
  let lastBar = 0;
  text(DATA_LAYOUT);
  number(datasets.length);
  for (const ds of datasets) {
    text(ds.symbol);
    number(ds.pip);
    number(ds.spreadPips);
    number(ds.conv.kind === 'one' ? 0 : ds.conv.kind === 'inverse' ? 1 : 2);
    number(ds.conv.kind === 'const' ? ds.conv.k : 0);
    number(ds.candles.length);
    for (const c of ds.candles) {
      number(c.t);
      number(c.o);
      number(c.h);
      number(c.l);
      number(c.c);
      number(c.v);
    }
    bars += ds.candles.length;
    const last = ds.candles[ds.candles.length - 1];
    if (last && last.t > lastBar) lastBar = last.t;
  }
  sha.update(bytes.subarray(0, n));
  const hash = sha.hex();
  const until = lastBar ? new Date(lastBar).toISOString() : '-';
  return { id: [source, datasets.length, bars, until, hash].join(' | '), source, pairs: datasets.length, bars, lastBar, hash };
}

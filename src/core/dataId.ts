import type { Dataset } from './lab';
import { SCORE_RULES, settingNames, type ScoreSettings } from './scoreSettings';
import { Sha256 } from './sha256';

/**
 * Names of the byte layouts that are hashed (see dataIdentity and scoreIdentity). A change of a
 * layout gets a new name, so identities made with two layouts can never look equal.
 */
export const DATA_LAYOUT = 'neonfx-data-1';
export const SCORE_LAYOUT = 'neonfx-score-1';
export const SETTINGS_LAYOUT = 'neonfx-settings-1';

/**
 * What identifies price data (dataIdentity), or price data together with the settings a rule is
 * scored with (scoreIdentity). The lab goes by the second: the same id means the same scores.
 */
export interface DataIdentity {
  /** source | pairs | bars | newest closed bar | hash */
  id: string;
  source: string;
  pairs: number;
  /** Closed bars of all pairs together. */
  bars: number;
  /** Start of the newest closed bar of any pair (UTC ms), 0 without bars. */
  lastBar: number;
  /** SHA-256 as 64 hex characters. */
  hash: string;
}

const utf8 = new TextEncoder();
/** Bytes gathered before they go to the hash; a multiple of the 64-byte block of SHA-256. */
const CHUNK = 1 << 16;

/**
 * Feeds SHA-256: a number as an IEEE-754 double in little-endian order, and a text as the number
 * of its UTF-8 bytes followed by those bytes.
 */
class HashInput {
  private readonly sha = new Sha256();
  private readonly bytes = new Uint8Array(CHUNK);
  private readonly view = new DataView(this.bytes.buffer);
  private n = 0;

  number(x: number): void {
    if (this.n + 8 > CHUNK) this.flush();
    this.view.setFloat64(this.n, x, true);
    this.n += 8;
  }

  text(s: string): void {
    const b = utf8.encode(s);
    this.number(b.length);
    this.flush();
    this.sha.update(b);
  }

  hex(): string {
    this.flush();
    return this.sha.hex();
  }

  private flush(): void {
    this.sha.update(this.bytes.subarray(0, this.n));
    this.n = 0;
  }
}

const idOf = (d: Omit<DataIdentity, 'id'>): string =>
  [d.source, d.pairs, d.bars, d.lastBar ? new Date(d.lastBar).toISOString() : '-', d.hash].join(' | ');

/**
 * Identifies a set of closed bars by where they come from, how many there are, the newest one
 * and a hash of all of them. The number of bars alone is not enough: a refresh that always
 * asks for the last 18,000 bars returns new prices with the same count.
 *
 * The hash is SHA-256 over these numbers and texts (see HashInput):
 *
 *   the layout name, the number of pairs, and then per pair, in the order given:
 *     symbol, pip, spread in pips,
 *     conversion to dollars: its kind (0 = the quote currency is the dollar, 1 = one over the
 *       price, 2 = a fixed rate) and the fixed rate (0 unless the kind is 2),
 *     the number of bars, and per bar: t, o, h, l, c, v
 *
 * That is everything the backtest reads from a dataset: the prices, the costs per pair and the
 * rate that turns a result into dollars. The volume is in it although no signal uses it today,
 * so that the id stays right when one does.
 *
 * This says nothing about the settings a rule is scored with. Never judge by it whether two
 * scores compare: that takes scoreIdentity.
 */
export function dataIdentity(source: string, datasets: readonly Dataset[]): DataIdentity {
  const h = new HashInput();
  let bars = 0;
  let lastBar = 0;
  h.text(DATA_LAYOUT);
  h.number(datasets.length);
  for (const ds of datasets) {
    h.text(ds.symbol);
    h.number(ds.pip);
    h.number(ds.spreadPips);
    h.number(ds.conv.kind === 'one' ? 0 : ds.conv.kind === 'inverse' ? 1 : 2);
    h.number(ds.conv.kind === 'const' ? ds.conv.k : 0);
    h.number(ds.candles.length);
    for (const c of ds.candles) {
      h.number(c.t);
      h.number(c.o);
      h.number(c.h);
      h.number(c.l);
      h.number(c.c);
      h.number(c.v);
    }
    bars += ds.candles.length;
    const last = ds.candles[ds.candles.length - 1];
    if (last && last.t > lastBar) lastBar = last.t;
  }
  const d = { source, pairs: datasets.length, bars, lastBar, hash: h.hex() };
  return { id: idOf(d), ...d };
}

/**
 * Identifies everything a score is made of, apart from the rule: the price data, every score
 * setting and the calculation. Anything that can change a score changes this id, so two scores
 * of one rule with the same id are the same, and only scores with the same id compare.
 *
 * The hash is SHA-256 over these numbers and texts (see HashInput):
 *
 *   the layout name, the name of the calculation (SCORE_RULES), the hash of the data (the 64
 *   hex characters of dataIdentity), the number of settings, and then per setting, sorted by
 *   name: its name and its value (true = 1, false = 0)
 *
 * The names are part of it, so adding, removing or renaming a setting gives another id too.
 */
export function scoreIdentity(data: DataIdentity, settings: ScoreSettings): DataIdentity {
  const h = new HashInput();
  h.text(SCORE_LAYOUT);
  h.text(SCORE_RULES);
  h.text(data.hash);
  putSettings(h, settings);
  const d = { source: data.source, pairs: data.pairs, bars: data.bars, lastBar: data.lastBar, hash: h.hex() };
  return { id: idOf(d), ...d };
}

/**
 * Identifies how a rule is scored, whatever the data: the calculation and every score setting.
 * The data is another one every day, so scoreIdentity can't tell whether the costs or the other
 * settings have changed. The hash is SHA-256 over the layout name, the name of the calculation
 * and the settings, written as in scoreIdentity.
 */
export function settingsIdentity(settings: ScoreSettings): string {
  const h = new HashInput();
  h.text(SETTINGS_LAYOUT);
  h.text(SCORE_RULES);
  putSettings(h, settings);
  return h.hex();
}

function putSettings(h: HashInput, settings: ScoreSettings): void {
  const names = settingNames(settings);
  h.number(names.length);
  for (const name of names) {
    // Only numbers and booleans have a place in this layout: another type doesn't compile here.
    const value: number | boolean = settings[name];
    h.text(name);
    h.number(Number(value));
  }
}

/**
 * R-12C: the lab's development data frozen at the cutoff T (docs/holdout-afsluiting.md).
 *
 * Pure and import-safe: no I/O, no clock, no timers of its own. The broker's H1 history is cut
 * at the last bar that closed by T, checked, and written as one canonical JSON text. Reading it
 * back checks every byte. Conversion rates come from the cut closes only, never from live prices.
 */
import type { Candle } from './candles';
import { seriesProblem } from './dataQuality';
import { quoteConv, ratesFromData } from './datasets';
import { findInstrument, getInstrument } from './instruments';
import type { Dataset, QuoteConv } from './lab';
import { sha256Hex } from './sha256';
import { HOUR, isFxOpen } from './time';

/** Friday 15 January 2027 17:00 New York: the end of the development data. */
export const LAB_CUTOFF_T = Date.UTC(2027, 0, 15, 22, 0, 0);
/** Sunday 31 January 2027 17:00 New York: from here the lab is on its ordinary data again. */
export const LAB_CUTOFF_S = Date.UTC(2027, 0, 31, 22, 0, 0);
/** Largest export, in UTF-8 bytes. */
export const MAX_EXPORT_BYTES = 268_435_456;
export const MAX_EXPORT_PAIRS = 64;
export const MIN_EXPORT_BARS = 3000;
/** Longest delay one timer may have in Node (2^31 - 1 ms). */
export const MAX_TIMER_MS = 2_147_483_647;

/** Start of the last H1 bar in market hours that has closed by T. */
export function finalBarStart(T: number): number {
  let t = Math.floor(T / HOUR) * HOUR - HOUR;
  while (!isFxOpen(t)) t -= HOUR;
  return t;
}

/** The bars that start at or before `finalBar`, in their order and with their values. */
export function cutAtT(candles: readonly Candle[], finalBar: number): Candle[] {
  return candles.filter((c) => c.t <= finalBar);
}

/** A checked export: what the lab gets, the exact bytes and their SHA-256 (not the lab's score identity). */
export interface LabExport {
  source: string;
  datasets: Dataset[];
  bytes: Uint8Array;
  sha256: string;
  pairs: number;
  bars: number;
}

export type ExportResult = { ok: true; value: LabExport } | { ok: false; reason: string; foreign?: true };

export interface ExportOptions {
  /** Tests only: a smaller ceiling. Never above MAX_EXPORT_BYTES. */
  maxBytes?: number;
  /** SHA-256 as 64 hex characters of the given bytes. */
  sha256?: (bytes: Uint8Array) => string;
}

const SOURCE_PREFIX = 'history H1 · ';
export const exportSource = (label: string): string => SOURCE_PREFIX + label;

/** A label that can stand in the source: not empty and on one line. */
export const validLabel = (label: unknown): label is string => typeof label === 'string' && label.length > 0 && !hasLineBreak(label);
/** CR, LF, LINE SEPARATOR and PARAGRAPH SEPARATOR, by code. */
const LINE_BREAKS = new Set([0x0a, 0x0d, 0x2028, 0x2029]);
function hasLineBreak(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (LINE_BREAKS.has(s.charCodeAt(i))) return true;
  return false;
}

/** Why a universe can't be exported, or ''. Names no pair: it is not checked yet. */
function universeProblem(universe: readonly unknown[]): string {
  if (!Array.isArray(universe) || universe.length < 1 || universe.length > MAX_EXPORT_PAIRS) return 'het aantal paren past niet';
  if (!universe.every((s) => typeof s === 'string' && findInstrument(s))) return 'een paar is onbekend';
  if (new Set(universe).size !== universe.length) return 'een paar staat er twee keer in';
  return '';
}

const fine = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && !Object.is(x, -0);

/** Why the bars of one pair can't be in the export, or ''. */
function seriesWhy(symbol: string, candles: readonly Candle[], finalBar: number): string {
  for (const c of candles) {
    if (!fine(c.t) || !fine(c.o) || !fine(c.h) || !fine(c.l) || !fine(c.c) || !fine(c.v) || !(c.v >= 0)) return `${symbol}: een bar heeft een ongeldige waarde`;
    if (c.t > finalBar) return `${symbol}: een bar ligt na de afsluiting`;
  }
  if (candles.length < MIN_EXPORT_BARS) return `${symbol}: te weinig bars tot de afsluiting`;
  if (candles[candles.length - 1].t !== finalBar) return `${symbol}: de laatste bar voor de afsluiting ontbreekt`;
  if (seriesProblem(candles, 'H1') !== '') return `${symbol}: de koersreeks is ongeldig`;
  return '';
}

/**
 * Shared by writing and reading: checks the bars of every pair and recomputes pip, spread and
 * conversion from the instruments and from these closes alone. Copies every bar.
 */
function rebuild(series: readonly { symbol: string; candles: readonly Candle[] }[]): Dataset[] | string {
  const finalBar = finalBarStart(LAB_CUTOFF_T);
  for (const { symbol, candles } of series) {
    const why = seriesWhy(symbol, candles, finalBar);
    if (why) return why;
  }
  const rate = ratesFromData(
    series.map((s) => [s.symbol, s.candles] as const),
    () => undefined,
  );
  const out: Dataset[] = [];
  for (const { symbol, candles } of series) {
    const inst = getInstrument(symbol);
    let conv: QuoteConv;
    try {
      conv = quoteConv(inst, rate);
    } catch {
      return `${symbol}: geen omrekening naar dollars in de data`;
    }
    if (conv.kind === 'const' && !(Number.isFinite(conv.k) && conv.k > 0)) return `${symbol}: de omrekening naar dollars is ongeldig`;
    out.push({ symbol, pip: inst.pip, spreadPips: inst.spread, conv, candles: candles.map((c) => ({ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v })) });
  }
  return out;
}

/** The canonical text: exactly these keys in this order, numbers as JavaScript writes them. */
export function exportText(source: string, datasets: readonly Dataset[]): string {
  return JSON.stringify({
    source,
    datasets: datasets.map((d) => ({
      symbol: d.symbol,
      pip: d.pip,
      spreadPips: d.spreadPips,
      conv: d.conv.kind === 'const' ? { kind: 'const', k: d.conv.k } : { kind: d.conv.kind },
      candles: d.candles.map((c) => ({ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v })),
    })),
  });
}

const encoder = new TextEncoder();
const limitOf = (o: ExportOptions) => Math.min(MAX_EXPORT_BYTES, o.maxBytes ?? MAX_EXPORT_BYTES);
const total = (ds: readonly Dataset[]) => ds.reduce((a, d) => a + d.candles.length, 0);

function finish(source: string, datasets: Dataset[], bytes: Uint8Array, o: ExportOptions): ExportResult {
  const sha256 = (o.sha256 ?? sha256Hex)(bytes);
  return { ok: true, value: { source, datasets, bytes, sha256, pairs: datasets.length, bars: total(datasets) } };
}

/**
 * The export from the broker's research history of the installed market: every pair of the
 * universe, in its order, cut at T. Creates nothing; a failure can be tried again later.
 */
export function buildCandidate(research: Readonly<Record<string, readonly Candle[] | undefined>>, universe: readonly string[], label: string, o: ExportOptions = {}): ExportResult {
  const bad = universeProblem(universe);
  if (bad) return { ok: false, reason: bad };
  if (!validLabel(label)) return { ok: false, reason: 'het bronlabel is ongeldig' };
  const finalBar = finalBarStart(LAB_CUTOFF_T);
  const series: { symbol: string; candles: Candle[] }[] = [];
  for (const symbol of universe) {
    const all = Object.prototype.hasOwnProperty.call(research, symbol) ? research[symbol] : undefined;
    if (!Array.isArray(all)) return { ok: false, reason: `${symbol}: geen koersgeschiedenis` };
    // A bar without a valid time would otherwise fall out of the cut unseen.
    if (!all.every((c) => c && fine(c.t))) return { ok: false, reason: `${symbol}: een bar heeft een ongeldige waarde` };
    series.push({ symbol, candles: cutAtT(all, finalBar) });
  }
  const datasets = rebuild(series);
  if (typeof datasets === 'string') return { ok: false, reason: datasets };
  const source = exportSource(label);
  const text = exportText(source, datasets);
  // A cheap lower bound first: every UTF-16 unit is at least one UTF-8 byte.
  if (text.length > limitOf(o)) return { ok: false, reason: 'de export is te groot' };
  const bytes = encoder.encode(text);
  if (bytes.length > limitOf(o)) return { ok: false, reason: 'de export is te groot' };
  return finish(source, datasets, bytes, o);
}

const plain = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const keysAre = (v: unknown, keys: readonly string[]): v is Record<string, unknown> => {
  if (!plain(v)) return false;
  return Object.keys(v).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(v, k));
};
const BAR_KEYS = ['t', 'o', 'h', 'l', 'c', 'v'] as const;

/**
 * Reads an export as it is on disk: the bytes themselves, strictly. Bars after T are refused and
 * never cut away. The text must be exactly what exportText makes of what it holds.
 * Right after the structural check the source is compared first, before the universe and the
 * label: a readable export of another source is always foreign, also under an invalid label or universe.
 */
export function readExport(bytes: Uint8Array, universe: readonly string[], label: string, o: ExportOptions = {}): ExportResult {
  if (!(bytes.length <= limitOf(o))) return { ok: false, reason: 'de export is te groot' };
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return { ok: false, reason: 'de export begint met een BOM' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: false, reason: 'de export is geen geldige UTF-8' };
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'de export is geen geldige JSON' };
  }
  const shape = 'de export heeft niet de vaste opbouw';
  if (!keysAre(v, ['source', 'datasets']) || typeof v.source !== 'string' || !Array.isArray(v.datasets)) return { ok: false, reason: shape };
  const source = exportSource(label);
  if (v.source !== source) return { ok: false, reason: 'export hoort bij een andere bron', foreign: true };
  const bad = universeProblem(universe);
  if (bad) return { ok: false, reason: bad };
  if (!validLabel(label)) return { ok: false, reason: 'het bronlabel is ongeldig' };
  if (v.datasets.length !== universe.length) return { ok: false, reason: 'de export heeft andere paren' };
  const series: { symbol: string; candles: Candle[] }[] = [];
  for (let k = 0; k < universe.length; k++) {
    const d: unknown = v.datasets[k];
    if (!keysAre(d, ['symbol', 'pip', 'spreadPips', 'conv', 'candles'])) return { ok: false, reason: shape };
    if (d.symbol !== universe[k]) return { ok: false, reason: 'de export heeft andere paren' };
    const symbol = universe[k];
    const barsShape = `${symbol}: de bars hebben niet de vaste opbouw`;
    if (!Array.isArray(d.candles)) return { ok: false, reason: barsShape };
    for (const c of d.candles as unknown[]) if (!keysAre(c, BAR_KEYS) || !BAR_KEYS.every((x) => typeof c[x] === 'number')) return { ok: false, reason: barsShape };
    series.push({ symbol, candles: d.candles as Candle[] });
  }
  const datasets = rebuild(series);
  if (typeof datasets === 'string') return { ok: false, reason: datasets };
  // Metadata, conversions, key order, spelling and whitespace: only the canonical bytes pass.
  const again = encoder.encode(exportText(source, datasets));
  if (again.length !== bytes.length || again.some((b, i) => b !== bytes[i])) return { ok: false, reason: 'de export is niet canoniek' };
  return finish(source, datasets, bytes, o);
}

export interface Scheduler {
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
}

/**
 * Runs `run` once, at the first timer callback at or after `target`. Delays are capped at what
 * a timer can hold; a callback that comes early waits again. Already at or past the target at
 * registration: nothing is done (the caller handles that moment itself). Returns whether it waits.
 */
export function scheduleAt(target: number, run: () => void, s: Scheduler): boolean {
  const start = s.now();
  if (!Number.isFinite(target) || !(start < target)) return false;
  const arm = (left: number) => void s.setTimer(tick, Math.min(MAX_TIMER_MS, Math.max(1, Math.ceil(left))));
  const tick = () => {
    const left = target - s.now();
    if (left > 0) arm(left);
    else run();
  };
  arm(target - start);
  return true;
}

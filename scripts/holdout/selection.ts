/**
 * The choice of the eight (the autopilot's own sync on an empty explore pilot with eight places)
 * and of the 200 random controls, both checked against the lab's own scoring on the development data.
 */
import type { TradingEngine } from '../../src/core/account';
import { Autopilot, freshAutopilotState, parseAutopilotState } from '../../src/core/autopilot';
import type { Candle } from '../../src/core/candles';
import { dataIdentity, scoreIdentity, settingsIdentity } from '../../src/core/dataId';
import { genomeId, normalize, randomGenome, similarSignal, strategyById, type Genome } from '../../src/core/genome';
import { DEFAULT_LAB, leaderboardOrder, scoreGenome, scoreSettings, usableBoard, type Dataset, type Evaluation, type LabStats } from '../../src/core/lab';
import { Rng } from '../../src/core/rng';
import { MAX_HOLE, MAX_MISSING, seriesProblem, type SeriesRules } from '../../src/core/dataQuality';
import type { ScoreSettings } from '../../src/core/scoreSettings';
import {
  boardLimits,
  calendar,
  canonical,
  CONTROLS,
  exactKeys,
  finalBarAt,
  isPlain,
  MAX_DRAWS,
  MAX_LAB_STATUS_BYTES,
  MAX_PAIRS,
  MAX_PRICE_FILE_BYTES,
  pairMeta,
  parseFinancing,
  parseJson,
  PLACES,
  Refusal,
  sourceKind,
  type Calendar,
  type FinancingTable,
  type SourceKind,
} from './protocol';

export interface Snapshot {
  hof: Evaluation[];
  stats: LabStats;
  blacklist: string[];
  /** The saved autopilot.config.maxDeployments: the bot's leaderboard size follows from it. */
  maxDeployments: number;
}

export interface DevData {
  source: string;
  kind: SourceKind;
  /** Every dataset as given, also empty and short ones. */
  datasets: Dataset[];
  /** The datasets the lab uses (at least minBars bars, as Lab.load), in the given order. */
  usable: Dataset[];
}

/** Start of the last bar any holdout round can use: the largest week shift calendar() accepts. */
const LATEST_BAR = finalBarAt(calendar(5200).T);

const num = (o: Record<string, unknown>, k: string): number => {
  const v = o[k];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Refusal(`lab status: stats.${k} must be a finite number`);
  return v;
};

/** Reads only what the choice needs from a copy of the bot's saved state (bot/savedState.ts Saved). */
export function parseSnapshot(text: string, maxBytes = MAX_LAB_STATUS_BYTES): Snapshot {
  const v = parseJson(text, 'lab status', maxBytes);
  if (!isPlain(v) || !isPlain(v.lab) || !Array.isArray(v.lab.hof) || !isPlain(v.lab.stats)) throw new Refusal('lab status: lab.hof and lab.stats are required');
  // Only the version this bot writes (bot/savedState.ts stateProblem).
  if (v.version !== 1) throw new Refusal('lab status: version must be 1');
  const s = v.lab.stats;
  for (const k of ['dataId', 'settingsId']) if (typeof s[k] !== 'string' || !s[k]) throw new Refusal(`lab status: stats.${k} is required`);
  if (typeof s.provisional !== 'boolean') throw new Refusal('lab status: stats.provisional is required');
  if (s.provisional) throw new Refusal('lab status: the scores are on stand-in (provisional) data');
  // Real prices only: never scores made on simulated ones.
  if (s.dataKind !== 'real') throw new Refusal('lab status: stats.dataKind must be real');
  const retest = num(s, 'retest');
  if (retest !== 0) throw new Refusal('lab status: rules are still waiting for a re-test');
  const tested = num(s, 'tested');
  if (!Number.isSafeInteger(tested) || tested < 0) throw new Refusal('lab status: stats.tested must be a whole number');
  // The lab counts versions up from 1 on real data; -1 marks void scores and is never a valid version.
  const dataVersion = num(s, 'dataVersion');
  if (!Number.isSafeInteger(dataVersion) || dataVersion < 1) throw new Refusal('lab status: stats.dataVersion must be a positive whole number');
  const stats = {
    tested,
    dataVersion,
    dataId: s.dataId as string,
    settingsId: s.settingsId as string,
    bars: num(s, 'bars'),
    lastBar: num(s, 'lastBar'),
    provisional: false,
    retest: 0,
  } as LabStats;
  // The saved autopilot state as the bot itself accepts it, with its blacklist: never a silent empty list.
  const ap = parseAutopilotState(v.autopilot);
  if (!ap) throw new Refusal('lab status: autopilot is missing or damaged');
  // The parser fills a missing list with an empty one; the saved list itself has to be there.
  const raw = v.autopilot as Record<string, unknown>;
  const blacklist: unknown = raw.blacklist;
  if (!Array.isArray(blacklist) || !blacklist.every((x) => typeof x === 'string')) throw new Refusal('lab status: autopilot.blacklist must be a list of ids');
  // The parser also fills missing settings with defaults: the saved ones themselves are read here.
  const config: unknown = raw.config;
  if (!isPlain(config)) throw new Refusal('lab status: autopilot.config is required');
  if (config.tf !== 'H1') throw new Refusal('lab status: autopilot.config.tf must be H1');
  // A whole number from 1 to 12, as bot/main.ts reads its number of strategies.
  const places: unknown = config.maxDeployments;
  if (typeof places !== 'number' || !Number.isSafeInteger(places) || places < 1 || places > 12) throw new Refusal('lab status: autopilot.config.maxDeployments must be a whole number from 1 to 12');
  const hof = v.lab.hof.map((e, k): Evaluation => {
    // Ids appear in messages, so only short plain ones are accepted (the lab's are hex hashes).
    if (!isPlain(e) || typeof e.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(e.id) || !isPlain(e.genome)) throw new Refusal(`lab status: leaderboard entry ${k} is not a rule`);
    return e as unknown as Evaluation;
  });
  return { hof, stats, blacklist: [...blacklist] as string[], maxDeployments: places };
}

export function parseDevData(text: string, maxBytes = MAX_PRICE_FILE_BYTES): DevData {
  const v = parseJson(text, 'development data', maxBytes);
  const o = exactKeys(v, ['source', 'datasets'], 'development data');
  if (typeof o.source !== 'string' || !Array.isArray(o.datasets)) throw new Refusal('development data: needs source and datasets');
  const kind = sourceKind(o.source);
  if (o.datasets.length > MAX_PAIRS) throw new Refusal(`development data: more than ${MAX_PAIRS} datasets`);
  const metas = o.datasets.map((d, k) => pairMeta(d, `development data dataset ${k}`, ['candles']));
  // Every bar of every dataset, also of the short ones the lab leaves out, has the bot's form.
  const datasets = metas.map((meta, k): Dataset => ({ ...meta, candles: barShapes((o.datasets as Record<string, unknown>[])[k].candles, `development data: ${meta.symbol}`) }));
  if (new Set(datasets.map((d) => d.symbol)).size !== datasets.length) throw new Refusal('development data: a pair appears twice');
  // No bar after the last one of any round: such a bar fails the cutoff of T anyway, and refusing it
  // first keeps the hour-by-hour count of the files gate finite and small.
  for (const d of datasets) {
    const i = d.candles.findIndex((c) => !(c.t <= LATEST_BAR));
    if (i >= 0) throw new Refusal(`development data: ${d.symbol} has a bar later than any holdout round allows (bar ${i})`);
  }
  // As Lab.load: only series with enough bars are used, and only those are checked as series.
  const { minBars } = scoreSettings(DEFAULT_LAB);
  const usable = datasets.filter((d) => d.candles.length >= minBars);
  for (const d of usable) seriesCheck(d.candles, `development data: ${d.symbol}`);
  // The bot's own check of price files (bot/labData.ts fileDatasets); the cutoff comes from the calendar.
  if (kind === 'files') for (const d of usable) seriesCheck(d.candles, `development data: ${d.symbol} (price files)`, { maxHole: MAX_HOLE, maxMissing: MAX_MISSING });
  return { source: o.source, kind, datasets, usable };
}

const BAR_FIELDS = ['t', 'o', 'h', 'l', 'c', 'v'] as const;

/** A list of bars with exactly t, o, h, l, c, v as finite numbers and v at least 0; may be empty. */
function barShapes(v: unknown, what: string): Candle[] {
  if (!Array.isArray(v)) throw new Refusal(`${what}: bars must be a list`);
  return v.map((c, i): Candle => {
    const b = exactKeys(c, BAR_FIELDS, `${what} bar ${i}`);
    for (const x of BAR_FIELDS) if (typeof b[x] !== 'number' || !Number.isFinite(b[x])) throw new Refusal(`${what} bar ${i}: ${x} must be a finite number`);
    if (!((b.v as number) >= 0)) throw new Refusal(`${what} bar ${i}: v must be at least 0`);
    return b as unknown as Candle;
  });
}

/**
 * One fixed description per kind of seriesProblem text (src/core/dataQuality.ts): its own text
 * holds prices, times and shares of missing bars, and is never shown.
 */
const SERIES_KINDS: readonly [RegExp, string][] = [
  [/^no bars$/, 'no bars'],
  [/^a bar without a valid time/, 'a bar without a valid time'],
  [/^impossible prices in the bar of /, 'impossible prices'],
  [/ does not start on the \w+ grid$/, 'a bar off the H1 grid'],
  [/ is there twice$/, 'a bar that is there twice'],
  [/ comes after a later one$/, 'a bar that comes after a later one'],
  [/^no bars between /, 'a gap longer than the bot allows'],
  [/^the price jumps from /, 'a price jump'],
  [/% of the bars in market hours are missing$/, 'too many missing market hours'],
];
export const seriesKind = (problem: string): string => SERIES_KINDS.find(([re]) => re.test(problem))?.[1] ?? 'a series problem';

/** Refuses a series that seriesProblem refuses, naming the kind and the first bar it fails at. */
function seriesCheck(bars: readonly Candle[], what: string, rules: SeriesRules = {}): void {
  const why = seriesProblem(bars, 'H1', rules);
  if (!why) return;
  const desc = seriesKind(why);
  if (!bars.length || desc === 'too many missing market hours') throw new Refusal(`${what}: ${desc}`);
  // The checks per bar stop at the first bad bar: the shortest prefix with a problem ends with it.
  const perBar: SeriesRules = { maxHole: rules.maxHole };
  if (!seriesProblem(bars, 'H1', perBar)) throw new Refusal(`${what}: ${desc}`);
  let lo = 1;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (seriesProblem(bars.slice(0, mid), 'H1', perBar)) hi = mid;
    else lo = mid + 1;
  }
  throw new Refusal(`${what}: ${desc} at bar ${lo - 1}`);
}

/** Bars with exactly t, o, h, l, c, v as numbers, in strict H1 order on the hour grid with possible prices. */
export function parseBars(v: unknown, what: string): Candle[] {
  const bars = barShapes(v, what);
  seriesCheck(bars, what);
  return bars;
}

/** Evaluation fields that the choice depends on (no wall clock, no data version). */
// Compared as saved: JSON turns NaN and infinities into null, as the bot's state file does.
const decisive = (e: Evaluation) => canonical(JSON.parse(JSON.stringify({ train: e.train, val: e.val, hold: e.hold, fitness: e.fitness, score: e.score, breadth: e.breadth, breadthN: e.breadthN, validated: e.validated, robust: e.robust })));

export interface Checked {
  settings: ScoreSettings;
  settingsId: string;
  usable: Dataset[];
  /** Kind of source and the score identity without the source text: the only parts published. */
  sourceKind: SourceKind;
  data: { pairs: number; bars: number; lastBar: number; hash: string };
  board: Evaluation[];
  /** How many rules of unknown strategies were set aside: their unverified ids are never published. */
  excluded: number;
}

/** A rule of a known strategy on the saved board, with its place there. */
export interface KnownEntry {
  k: number;
  e: Evaluation;
}

/**
 * The bot's leaderboard rules for its known strategies (Lab.addToHof, bot/main.ts): at most
 * `size` rules, at most `perFamily` of one strategy and no two that are the same bet. Pure, scores nothing.
 */
export function checkBoard(known: readonly KnownEntry[], maxDeployments: number): void {
  const { size, perFamily } = boardLimits(maxDeployments);
  if (known.length > size) throw new Refusal(`lab status: leaderboard entry ${known[size].k} is beyond the ${size} places of the leaderboard`);
  const count = new Map<string, number>();
  for (const { k, e } of known) {
    const n = (count.get(e.genome.strategy) ?? 0) + 1;
    count.set(e.genome.strategy, n);
    if (n > perFamily) throw new Refusal(`lab status: leaderboard entry ${k} is beyond the ${perFamily} places of its strategy family`);
  }
  for (let i = 1; i < known.length; i++)
    for (let j = 0; j < i; j++)
      if (similarSignal(known[j].e.genome, known[i].e.genome)) throw new Refusal(`lab status: leaderboard entry ${known[j].k} and leaderboard entry ${known[i].k} are the same signal rule`);
}

/** Checks the copied lab status against the development data and the lab's own scoring. */
export function checkSnapshot(snap: Snapshot, dev: DevData, T: number): Checked {
  const settings = scoreSettings(DEFAULT_LAB);
  const settingsId = settingsIdentity(settings);
  if (snap.stats.settingsId !== settingsId) throw new Refusal('lab status: other score settings than the lab standard');
  // Every bar closed by T, and every series the lab uses runs up to the last bar that closed by T.
  const last = finalBarAt(T);
  for (const d of dev.datasets)
    d.candles.forEach((c, i) => {
      if (!(c.t <= last)) throw new Refusal(`development data: ${d.symbol} has bars after T (bar ${i})`);
    });
  const usable = dev.usable;
  for (const d of usable) if (d.candles.at(-1)?.t !== last) throw new Refusal(`development data: ${d.symbol} does not run up to the last bar before T (stale)`);
  // The full identity holds the source text (possibly an account label): compared here, never published.
  const id = scoreIdentity(dataIdentity(dev.source, usable), settings);
  if (id.id !== snap.stats.dataId || id.bars !== snap.stats.bars || id.lastBar !== snap.stats.lastBar) throw new Refusal('lab status: was not made on these development data');
  // Pass A, in the given order: ids, strategies, data versions and genomes. Errors name the
  // entry's place on the board, never its unverified id.
  let excluded = 0;
  const known: KnownEntry[] = [];
  const ids = new Set<string>();
  snap.hof.forEach((e, k) => {
    const what = `lab status: leaderboard entry ${k}`;
    if (ids.has(e.id)) throw new Refusal(`${what} repeats an earlier id`);
    ids.add(e.id);
    // As the bot does: rules of unknown strategies stay aside, whatever their score's age; but only
    // when the entry names a strategy the way the lab does.
    const strategy: unknown = e.genome.strategy;
    if (typeof strategy !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(strategy)) throw new Refusal(`${what} has no well-formed strategy`);
    if (!strategyById(strategy)) {
      excluded++;
      return;
    }
    if (e.dataVersion !== snap.stats.dataVersion || (e.dataId !== undefined && e.dataId !== snap.stats.dataId)) throw new Refusal(`${what} has a stale score`);
    let fits = false;
    try {
      fits = genomeId(e.genome) === e.id && canonical(normalize(e.genome)) === canonical(e.genome);
    } catch {
      fits = false;
    }
    if (!fits) throw new Refusal(`${what} does not match its genome`);
    known.push({ k, e });
  });
  // Pass B: a board the bot could never save is refused before any rule is scored.
  checkBoard(known, snap.maxDeployments);
  // Pass C: the lab's own scores, in the lab's order.
  let prev: Evaluation | undefined;
  for (const { k, e } of known) {
    const what = `lab status: leaderboard entry ${k}`;
    if (decisive(scoreGenome(e.genome, usable, settings)) !== decisive(e)) throw new Refusal(`${what} does not have the score the lab gives it on these data`);
    // Lab.addToHof lists only rules with a positive score and train mean, kept in leaderboardOrder
    // (ties may stand in any order). The board is checked, never re-sorted.
    if (!(e.score > 0) || !(e.train.meanR > 0)) throw new Refusal(`${what} could never be on the leaderboard`);
    if (prev && leaderboardOrder(prev, e) > 0) throw new Refusal(`${what} is out of the lab's leaderboard order`);
    prev = e;
  }
  const rules = known.map((x) => x.e);
  const board = usableBoard(rules, snap.stats);
  if (board.length !== rules.length) throw new Refusal('lab status: the leaderboard is not usable');
  return { settings, settingsId, usable, sourceKind: dev.kind, data: { pairs: id.pairs, bars: id.bars, lastBar: id.lastBar, hash: id.hash }, board, excluded };
}

/** The autopilot's own choice: an isolated explore pilot with eight empty places, inert dependencies. */
export function selectEight(board: readonly Evaluation[], tested: number, blacklist: readonly string[]): { id: string; genome: Genome }[] {
  const state = freshAutopilotState({ enabled: true, maxDeployments: PLACES, mode: 'explore' });
  state.blacklist = [...blacklist];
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
  pilot.sync(board, tested);
  const chosen = state.deployments.map((d) => ({ id: d.id, genome: d.genome }));
  if (chosen.length !== PLACES) throw new Refusal(`the autopilot chooses ${chosen.length} rules, not ${PLACES}`);
  return chosen;
}

export interface Controls {
  seed: number;
  draws: number;
  rules: { id: string; genome: Genome }[];
}

export type Scorer = (g: Genome) => Pick<Evaluation, 'score' | 'validated'>;

/** The first 200 random genomes that the lab's own scoring validates, drawn from one seeded Rng. */
export function drawControls(seed: number, score: Scorer, maxDraws = MAX_DRAWS, count = CONTROLS): Controls {
  const rng = new Rng(seed);
  const rules: Controls['rules'] = [];
  let draws = 0;
  while (rules.length < count) {
    if (draws >= maxDraws) throw new Refusal(`only ${rules.length} of ${count} controls after ${maxDraws} draws`);
    const g = randomGenome(rng);
    draws++;
    const e = score(g);
    if (Number.isFinite(e.score) && e.validated) rules.push({ id: genomeId(g), genome: g });
  }
  return { seed, draws, rules };
}

export const labScorer = (usable: readonly Dataset[], settings: ScoreSettings): Scorer => (g) => scoreGenome(g, usable, settings);

export interface ChooseInput {
  snapshotText: string;
  devText: string;
  financingText: string;
  cal: Calendar;
  /** Tests only: a smaller draw limit or another scorer for the controls. */
  maxDraws?: number;
  scorer?: (usable: readonly Dataset[]) => Scorer;
}

export interface Choice {
  snap: Snapshot;
  checked: Checked;
  eight: { id: string; genome: Genome }[];
  financing: FinancingTable;
  controls: Controls;
}

/** Checks the three inputs and makes the choice of a round, with the production limits. Writes nothing. */
export function chooseRound(input: ChooseInput): Choice {
  const snap = parseSnapshot(input.snapshotText);
  const dev = parseDevData(input.devText);
  const checked = checkSnapshot(snap, dev, input.cal.T);
  const eight = selectEight(checked.board, snap.stats.tested, snap.blacklist);
  const symbols = checked.usable.map((d) => d.symbol);
  const financing = parseFinancing(input.financingText, input.cal.asOf, symbols);
  const scorer = input.scorer ? input.scorer(checked.usable) : labScorer(checked.usable, checked.settings);
  const controls = drawControls(input.cal.seed, scorer, input.maxDraws);
  return { snap, checked, eight, financing, controls };
}

/**
 * The choice of the eight (the autopilot's own sync on an empty explore pilot with eight places)
 * and of the 200 random controls, both checked against the lab's own scoring on the development data.
 */
import type { TradingEngine } from '../../src/core/account';
import { Autopilot, freshAutopilotState, parseAutopilotState } from '../../src/core/autopilot';
import type { Candle } from '../../src/core/candles';
import { dataIdentity, scoreIdentity, settingsIdentity } from '../../src/core/dataId';
import { genomeId, normalize, randomGenome, strategyById, type Genome } from '../../src/core/genome';
import { DEFAULT_LAB, leaderboardOrder, scoreGenome, scoreSettings, usableBoard, type Dataset, type Evaluation, type LabStats } from '../../src/core/lab';
import { Rng } from '../../src/core/rng';
import { seriesProblem } from '../../src/core/dataQuality';
import type { ScoreSettings } from '../../src/core/scoreSettings';
import { canonical, CONTROLS, exactKeys, finalBarAt, isPlain, MAX_DRAWS, pairMeta, parseJson, PLACES, sourceKind, type SourceKind } from './protocol';

export interface Snapshot {
  hof: Evaluation[];
  stats: LabStats;
  blacklist: string[];
}

export interface DevData {
  source: string;
  datasets: Dataset[];
}

const num = (o: Record<string, unknown>, k: string): number => {
  const v = o[k];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`lab status: stats.${k} must be a finite number`);
  return v;
};

/** Reads only what the choice needs from a copy of the bot's saved state (bot/savedState.ts Saved). */
export function parseSnapshot(text: string): Snapshot {
  const v = parseJson(text, 'lab status');
  if (!isPlain(v) || !isPlain(v.lab) || !Array.isArray(v.lab.hof) || !isPlain(v.lab.stats)) throw new Error('lab status: lab.hof and lab.stats are required');
  const s = v.lab.stats;
  for (const k of ['dataId', 'settingsId']) if (typeof s[k] !== 'string' || !s[k]) throw new Error(`lab status: stats.${k} is required`);
  if (typeof s.provisional !== 'boolean') throw new Error('lab status: stats.provisional is required');
  if (s.provisional) throw new Error('lab status: the scores are on stand-in (provisional) data');
  const retest = num(s, 'retest');
  if (retest !== 0) throw new Error('lab status: rules are still waiting for a re-test');
  const tested = num(s, 'tested');
  if (!Number.isSafeInteger(tested) || tested < 0) throw new Error('lab status: stats.tested must be a whole number');
  // The lab counts versions up from 1 on real data; -1 marks void scores and is never a valid version.
  const dataVersion = num(s, 'dataVersion');
  if (!Number.isSafeInteger(dataVersion) || dataVersion < 1) throw new Error('lab status: stats.dataVersion must be a positive whole number');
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
  if (!ap) throw new Error('lab status: autopilot is missing or damaged');
  // The parser fills a missing list with an empty one; the saved list itself has to be there.
  const blacklist: unknown = (v.autopilot as Record<string, unknown>).blacklist;
  if (!Array.isArray(blacklist) || !blacklist.every((x) => typeof x === 'string')) throw new Error('lab status: autopilot.blacklist must be a list of ids');
  const hof = v.lab.hof.map((e, k): Evaluation => {
    // Ids appear in messages, so only short plain ones are accepted (the lab's are hex hashes).
    if (!isPlain(e) || typeof e.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(e.id) || !isPlain(e.genome)) throw new Error(`lab status: leaderboard entry ${k} is not a rule`);
    return e as unknown as Evaluation;
  });
  return { hof, stats, blacklist: [...blacklist] as string[] };
}

export function parseDevData(text: string): DevData {
  const v = parseJson(text, 'development data');
  const o = exactKeys(v, ['source', 'datasets'], 'development data');
  if (typeof o.source !== 'string' || !Array.isArray(o.datasets)) throw new Error('development data: needs source and datasets');
  const datasets = o.datasets.map((d, k): Dataset => {
    const meta = pairMeta(d, `development data dataset ${k}`, ['candles']);
    return { ...meta, candles: parseBars((d as Record<string, unknown>).candles, `development data: ${meta.symbol}`) };
  });
  if (new Set(datasets.map((d) => d.symbol)).size !== datasets.length) throw new Error('development data: a pair appears twice');
  return { source: o.source, datasets };
}

/** Bars with exactly t, o, h, l, c, v as numbers, in strict H1 order on the hour grid with possible prices. */
export function parseBars(v: unknown, what: string): Candle[] {
  if (!Array.isArray(v)) throw new Error(`${what}: bars must be a list`);
  const bars = v.map((c): Candle => {
    const b = exactKeys(c, ['t', 'o', 'h', 'l', 'c', 'v'], `${what} bar`);
    if (!['t', 'o', 'h', 'l', 'c', 'v'].every((x) => typeof b[x] === 'number' && Number.isFinite(b[x])) || !((b.v as number) >= 0)) throw new Error(`${what}: a bar with a value that is not a finite number`);
    return b as unknown as Candle;
  });
  const why = seriesProblem(bars, 'H1');
  if (why) throw new Error(`${what}: ${why}`);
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

/** Checks the copied lab status against the development data and the lab's own scoring. */
export function checkSnapshot(snap: Snapshot, dev: DevData, T: number): Checked {
  const kind = sourceKind(dev.source);
  const settings = scoreSettings(DEFAULT_LAB);
  const settingsId = settingsIdentity(settings);
  if (snap.stats.settingsId !== settingsId) throw new Error('lab status: other score settings than the lab standard');
  // Every bar closed by T, and every series the lab uses runs up to the last bar that closed by T.
  const last = finalBarAt(T);
  for (const d of dev.datasets) if (!(d.candles[d.candles.length - 1].t <= last)) throw new Error(`development data: ${d.symbol} has bars after T`);
  const usable = dev.datasets.filter((d) => d.candles.length >= settings.minBars);
  for (const d of usable) if (d.candles[d.candles.length - 1].t !== last) throw new Error(`development data: ${d.symbol} does not run up to the last bar before T (stale)`);
  // The full identity holds the source text (possibly an account label): compared here, never published.
  const id = scoreIdentity(dataIdentity(dev.source, usable), settings);
  if (id.id !== snap.stats.dataId || id.bars !== snap.stats.bars || id.lastBar !== snap.stats.lastBar) throw new Error('lab status: was not made on these development data');
  let excluded = 0;
  const known: Evaluation[] = [];
  const ids = new Set<string>();
  // Errors name the entry's place on the board, never its unverified id.
  snap.hof.forEach((e, k) => {
    const what = `lab status: leaderboard entry ${k}`;
    if (ids.has(e.id)) throw new Error(`${what} repeats an earlier id`);
    ids.add(e.id);
    // As the bot does: rules of unknown strategies stay aside, whatever their score's age; but only
    // when the entry names a strategy the way the lab does.
    const strategy: unknown = e.genome.strategy;
    if (typeof strategy !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(strategy)) throw new Error(`${what} has no well-formed strategy`);
    if (!strategyById(strategy)) {
      excluded++;
      return;
    }
    if (e.dataVersion !== snap.stats.dataVersion || (e.dataId !== undefined && e.dataId !== snap.stats.dataId)) throw new Error(`${what} has a stale score`);
    if (genomeId(e.genome) !== e.id || canonical(normalize(e.genome)) !== canonical(e.genome)) throw new Error(`${what} does not match its genome`);
    if (decisive(scoreGenome(e.genome, usable, settings)) !== decisive(e)) throw new Error(`${what} does not have the score the lab gives it on these data`);
    // Lab.addToHof lists only rules with a positive score and train mean, kept in leaderboardOrder
    // (ties may stand in any order). The board is checked, never re-sorted.
    if (!(e.score > 0) || !(e.train.meanR > 0)) throw new Error(`${what} could never be on the leaderboard`);
    const prev = known.at(-1);
    if (prev && leaderboardOrder(prev, e) > 0) throw new Error(`${what} is out of the lab's leaderboard order`);
    known.push(e);
  });
  const board = usableBoard(known, snap.stats);
  if (board.length !== known.length) throw new Error('lab status: the leaderboard is not usable');
  return { settings, settingsId, usable, sourceKind: kind, data: { pairs: id.pairs, bars: id.bars, lastBar: id.lastBar, hash: id.hash }, board, excluded };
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
  if (chosen.length !== PLACES) throw new Error(`the autopilot chooses ${chosen.length} rules, not ${PLACES}`);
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
    if (draws >= maxDraws) throw new Error(`only ${rules.length} of ${count} controls after ${maxDraws} draws`);
    const g = randomGenome(rng);
    draws++;
    const e = score(g);
    if (Number.isFinite(e.score) && e.validated) rules.push({ id: genomeId(g), genome: g });
  }
  return { seed, draws, rules };
}

export const labScorer = (usable: readonly Dataset[], settings: ScoreSettings): Scorer => (g) => scoreGenome(g, usable, settings);

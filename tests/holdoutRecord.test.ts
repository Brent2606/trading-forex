import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SCORE_RULES } from '../src/core/scoreSettings';
import { dataCommitment, decisionRules, holmThresholds, sha256, TEST_COSTS, unseal, ZERO_LINK } from '../scripts/holdout/protocol';
import { recordRound, type RecordDeps } from '../scripts/holdout/record';
import { recordCommand } from '../scripts/holdout/record-cli';
import type { TradingEngine } from '../src/core/account';
import { Autopilot, DEFAULT_AUTOPILOT, freshAutopilotState, MIN_TESTED_BEFORE_DEPLOY } from '../src/core/autopilot';
import { dataIdentity, scoreIdentity, settingsIdentity } from '../src/core/dataId';
import { genomeId, normalize, randomGenome, similarSignal, type Genome } from '../src/core/genome';
import { DEFAULT_LAB, leaderboardOrder, scoreGenome, scoreSettings, usableBoard, type Dataset, type Evaluation } from '../src/core/lab';
import { Rng } from '../src/core/rng';
import { DAY, HOUR } from '../src/core/time';
import { boardLimits, calendar, finalBarAt, MAX_DRAWS, MAX_FINANCING_BYTES, MAX_JSON_DEPTH, MAX_LAB_STATUS_BYTES, MAX_PAIRS, MAX_PRICE_FILE_BYTES, parseFinancing, parseJson, Refusal } from '../scripts/holdout/protocol';
import { inventedSeries, inventedSnapshot, REHEARSAL_PAIRS, REHEARSAL_SOURCE } from '../scripts/holdout/invented';
import { checkBoard, checkSnapshot, chooseRound, drawControls, labScorer, parseBars, parseDevData, parseSnapshot, seriesKind, type ChooseInput, type Choice, type KnownEntry } from '../scripts/holdout/selection';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any; // invented JSON, edited freely in the tests

const cal = calendar();
const series = (c = cal): Dataset[] => REHEARSAL_PAIRS.map((p, k) => ({ ...p, candles: inventedSeries(9, k, c.T - 3408 * HOUR, c.T) }));
const datasets = series();
/** A source as the bot writes it, with an account number in the broker label that must never be shown. */
const SOURCE = 'live H1 · cTrader demo · ICM 98765432';
const { snapshot, dev } = inventedSnapshot(9, datasets, SOURCE);
const settings0 = scoreSettings(DEFAULT_LAB);
const usable0 = datasets.filter((x) => x.candles.length >= settings0.minBars);
/** Independent expectation: one seeded Rng, randomGenome, and the lab's own scoreGenome eligibility. */
let expected: { draws: number; rules: { id: string; genome: Genome }[] } | null = null;
const expectedControls = () => {
  if (expected) return expected;
  const rng = new Rng(20270115);
  const rules: { id: string; genome: Genome }[] = [];
  let draws = 0;
  while (rules.length < 200) {
    const g = randomGenome(rng);
    draws++;
    const e = scoreGenome(g, usable0, settings0);
    if (Number.isFinite(e.score) && e.validated) rules.push({ id: genomeId(g), genome: g });
  }
  return (expected = { draws, rules });
};
const RATES = { NEOUSD: { longPipsPerNight: 0.6, shortPipsPerNight: -0.3 }, FOXUSD: { longPipsPerNight: -0.4, shortPipsPerNight: 0.7 }, USDZED: { longPipsPerNight: 1.2, shortPipsPerNight: -2.5 }, KAPLUM: { longPipsPerNight: 0.2, shortPipsPerNight: 0.2 } };
const financing = (over: Record<string, unknown> = {}) => JSON.stringify({ source: 'central-bank', asOf: cal.asOf, note: 'n', pairs: RATES, ...over });
const SYMBOLS = REHEARSAL_PAIRS.map((p) => p.symbol);

/** A fast stand-in scorer for cases that are not about the controls. */
const quick: ChooseInput['scorer'] = () => () => ({ score: 1, validated: true });
const input = (over: Partial<ChooseInput> = {}): ChooseInput => ({ snapshotText: snapshot, devText: dev, financingText: financing(), cal, scorer: quick, ...over });
const edit = (text: string, f: (v: J) => void): string => {
  const v = JSON.parse(text);
  f(v);
  return JSON.stringify(v);
};
const snapWith = (f: (s: J) => void) => edit(snapshot, f);
const devWith = (f: (v: J) => void) => edit(dev, f);
const refusal = (f: () => unknown): Refusal => {
  try {
    f();
  } catch (e) {
    if (e instanceof Refusal) return e;
    throw e;
  }
  throw new Error('nothing was refused');
};
let base: Choice | null = null;
const baseChoice = () => (base ??= chooseRound(input()));
let real: Choice | null = null;
const realChoice = () => (real ??= chooseRound(input({ scorer: undefined })));

// ---- invented boards and rules for the board rules (bot/main.ts, Lab.addToHof)
const HOF: J[] = JSON.parse(snapshot).lab.hof;
const inFamily = (list: J[], s: string) => list.filter((e) => e.genome.strategy === s).length;
const notTwin = (g: Genome, list: J[] = HOF) => !list.some((e) => similarSignal(e.genome, g));
const drawGenome = (ok: (g: Genome) => boolean, seed = 5): Genome => {
  const rng = new Rng(seed);
  for (;;) {
    const g = randomGenome(rng);
    if (ok(g)) return g;
  }
};
/** An entry with another rule, keeping the saved scores of `e`: a wrong score for that rule. */
const withGenome = (e: J, g: Genome) => ({ ...e, id: genomeId(g), genome: g });
const ONE = HOF.findIndex((e) => inFamily(HOF, e.genome.strategy) === 1);
const FULL = HOF.find((e) => inFamily(HOF, e.genome.strategy) === 4).genome.strategy as string;
/** A twin (same signal, another stop) of the only rule of its family, in place of another entry. */
const TWIN_AT = ONE === HOF.length - 1 ? HOF.length - 2 : HOF.length - 1;
const twinBoard = HOF.map((e, k) => (k === TWIN_AT ? withGenome(e, normalize({ ...HOF[ONE].genome, slAtr: HOF[ONE].genome.slAtr <= 3 ? HOF[ONE].genome.slAtr + 0.5 : HOF[ONE].genome.slAtr - 0.5 })) : e));
/** One rule more of a full family, in place of the last entry of another family. */
const CAP_AT = HOF.length - 1 - [...HOF].reverse().findIndex((e) => e.genome.strategy !== FULL);
const capBoard = HOF.map((e, k) => (k === CAP_AT ? withGenome(e, drawGenome((g) => g.strategy === FULL && notTwin(g))) : e));
const CAP_K = capBoard.map((e, k) => [e.genome.strategy, k] as const).filter(([s]) => s === FULL)[4][1];
/** One rule more than the board holds, of a family with room and not a twin. */
const sizeBoard = [...HOF, withGenome(HOF[0], drawGenome((g) => inFamily(HOF, g.strategy) < 3 && notTwin(g)))];
/** A rule the lab really scores, but never lists, in place of the last entry. */
const LOW = (() => {
  const rest = HOF.slice(0, -1);
  const rng = new Rng(3);
  for (;;) {
    const e = scoreGenome(randomGenome(rng), usable0, settings0, 1);
    if (!(e.score > 0 && e.train.meanR > 0) && notTwin(e.genome, rest) && inFamily(rest, e.genome.strategy) < 4) return { ...e, at: 0, dataId: JSON.parse(snapshot).lab.stats.dataId };
  }
})();
const ORDER_K = HOF.findIndex((e, k) => k > 0 && leaderboardOrder(HOF[k - 1], e) < 0);
const known = (list: J[]): KnownEntry[] => list.map((e, k) => ({ k, e: e as Evaluation }));

// ---- development data variants
const LAST = finalBarAt(cal.T);
const meta = (symbol: string) => ({ symbol, pip: 0.0001, spreadPips: 1, conv: { kind: 'one' } });
const EMPTY = { ...meta('ZEROUSD'), candles: [] as unknown[] };
const SHORT = { ...meta('SHRUSD'), candles: datasets[1].candles.slice(0, 50) };
const mixedDev = (extra: (v: J) => void = () => {}) => devWith((v) => (v.datasets.splice(1, 0, EMPTY), v.datasets.splice(3, 0, JSON.parse(JSON.stringify(SHORT))), extra(v)));
const empties = (n: number) => devWith((v) => v.datasets.push(...Array.from({ length: n - 4 }, (_, k) => ({ ...meta(`EMPTY${String(k).padStart(2, '0')}`), candles: [] }))));
/** Four-hourly bars on the hourly grid, ending at the last bar before T: a lab can score them, the files gate refuses them. */
const fourHourly = datasets.map((d) => ({ ...d, candles: d.candles.filter((c) => (LAST - c.t) % (4 * HOUR) === 0) }));
const fourFiles = inventedSnapshot(9, fourHourly, 'files');
const fourHistory = inventedSnapshot(9, fourHourly, REHEARSAL_SOURCE);
/** A pause of six days in the first pair, longer than the bot's MAX_HOLE for price files. */
const GAP_FROM = datasets[0].candles[1000].t;
const gapped = datasets.map((d, k) => (k ? d : { ...d, candles: d.candles.filter((c) => c.t < GAP_FROM || c.t >= GAP_FROM + 6 * DAY) }));
const OTHER = 'live H1 · cTrader demo · ICM 11223344';
const cal3 = calendar(3);
const fix3 = inventedSnapshot(9, series(cal3), SOURCE);
const unknownRule = (k: number) => ({ ...HOF[0], id: `old${k}`, dataVersion: 0, dataId: 'an older data set', genome: { ...HOF[0].genome, strategy: 'retired-strategy' } });
const SENT = 'ACC98765432';
// Increasing whole times so large that adding an hour leaves them unchanged.
const FAR = (source: string) => devWith((v) => ((v.source = source), (v.datasets[0].candles = v.datasets[0].candles.slice(0, 300).map((c: J, k: number) => ({ ...c, t: 2 ** 80 + k * 2 ** 62 })))));
const LATEST = finalBarAt(calendar(5200).T);
let drawn = 0;

/** Every refusal of chooseRound in this build: a change to genuine input and the message it gives. */
export const INPUT_REFUSALS: { name: string; change: Partial<ChooseInput>; message: string | RegExp }[] = [
  // lab status
  { name: 'damaged lab status', change: { snapshotText: '{"lab": SENTINEL-SNAP 98765432' }, message: 'lab status: not valid JSON' },
  { name: 'lab status not an object', change: { snapshotText: '[]' }, message: 'lab status: lab.hof and lab.stats are required' },
  { name: 'stats.dataId twice', change: { snapshotText: snapshot.replace('"stats":{', '"stats":{"dataId":"other",') }, message: 'lab status: a key appears twice in one object' },
  { name: 'version 2', change: { snapshotText: snapWith((s) => (s.version = 2)) }, message: 'lab status: version must be 1' },
  { name: 'no version', change: { snapshotText: snapWith((s) => delete s.version) }, message: 'lab status: version must be 1' },
  { name: 'config.tf H4', change: { snapshotText: snapWith((s) => (s.autopilot.config.tf = 'H4')) }, message: 'lab status: autopilot.config.tf must be H1' },
  { name: 'config without tf', change: { snapshotText: snapWith((s) => delete s.autopilot.config.tf) }, message: 'lab status: autopilot.config.tf must be H1' },
  { name: 'no config', change: { snapshotText: snapWith((s) => delete s.autopilot.config) }, message: 'lab status: autopilot.config is required' },
  ...[0, 13, 2.5, '3', undefined].map((n) => ({ name: `maxDeployments ${String(n)}`, change: { snapshotText: snapWith((s) => (s.autopilot.config.maxDeployments = n)) }, message: 'lab status: autopilot.config.maxDeployments must be a whole number from 1 to 12' })),
  { name: 'dataKind sim', change: { snapshotText: snapWith((s) => (s.lab.stats.dataKind = 'sim')) }, message: 'lab status: stats.dataKind must be real' },
  { name: 'no dataKind', change: { snapshotText: snapWith((s) => delete s.lab.stats.dataKind) }, message: 'lab status: stats.dataKind must be real' },
  { name: 'other dataId', change: { snapshotText: snapWith((s) => (s.lab.stats.dataId = 'other')) }, message: 'lab status: was not made on these development data' },
  { name: 'other bars', change: { snapshotText: snapWith((s) => (s.lab.stats.bars += 1)) }, message: 'lab status: was not made on these development data' },
  { name: 'other settings', change: { snapshotText: snapWith((s) => (s.lab.stats.settingsId = 'other')) }, message: 'lab status: other score settings than the lab standard' },
  { name: 'provisional', change: { snapshotText: snapWith((s) => (s.lab.stats.provisional = true)) }, message: 'lab status: the scores are on stand-in (provisional) data' },
  { name: 'no provisional', change: { snapshotText: snapWith((s) => delete s.lab.stats.provisional) }, message: 'lab status: stats.provisional is required' },
  { name: 'pending re-test', change: { snapshotText: snapWith((s) => (s.lab.stats.retest = 2)) }, message: 'lab status: rules are still waiting for a re-test' },
  { name: 'no tested', change: { snapshotText: snapWith((s) => delete s.lab.stats.tested) }, message: 'lab status: stats.tested must be a finite number' },
  { name: 'tested 1.5', change: { snapshotText: snapWith((s) => (s.lab.stats.tested = 1.5)) }, message: 'lab status: stats.tested must be a whole number' },
  { name: 'tested 149', change: { snapshotText: snapWith((s) => (s.lab.stats.tested = 149)) }, message: 'the autopilot chooses 0 rules, not 8' },
  ...[-1, 0, 1.5].map((n) => ({ name: `void or malformed version ${n}`, change: { snapshotText: snapWith((s) => ((s.lab.stats.dataVersion = n), s.lab.hof.forEach((e: J) => (e.dataVersion = n)))) }, message: 'lab status: stats.dataVersion must be a positive whole number' })),
  { name: 'version as text', change: { snapshotText: snapWith((s) => (s.lab.stats.dataVersion = '1')) }, message: 'lab status: stats.dataVersion must be a finite number' },
  { name: 'no autopilot', change: { snapshotText: snapWith((s) => delete s.autopilot) }, message: 'lab status: autopilot is missing or damaged' },
  { name: 'null autopilot', change: { snapshotText: snapWith((s) => (s.autopilot = null)) }, message: 'lab status: autopilot is missing or damaged' },
  { name: 'null blacklist', change: { snapshotText: snapWith((s) => (s.autopilot.blacklist = null)) }, message: 'lab status: autopilot is missing or damaged' },
  { name: 'no blacklist', change: { snapshotText: snapWith((s) => delete s.autopilot.blacklist) }, message: 'lab status: autopilot.blacklist must be a list of ids' },
  { name: 'entry not a rule', change: { snapshotText: snapWith((s) => (s.lab.hof[3] = 5)) }, message: 'lab status: leaderboard entry 3 is not a rule' },
  { name: 'unverified id in the wrong form', change: { snapshotText: snapWith((s) => (s.lab.hof[2].id = `${SENT}.x`)) }, message: 'lab status: leaderboard entry 2 is not a rule' },
  { name: 'too few rules', change: { snapshotText: snapWith((s) => (s.lab.hof = s.lab.hof.slice(0, 3))) }, message: /^the autopilot chooses [0-7] rules, not 8$/ },
  { name: 'reversed board', change: { snapshotText: snapWith((s) => s.lab.hof.reverse()) }, message: /^lab status: leaderboard entry \d+ is out of the lab's leaderboard order$/ },
  { name: 'swapped entries', change: { snapshotText: snapWith((s) => ([s.lab.hof[ORDER_K - 1], s.lab.hof[ORDER_K]] = [s.lab.hof[ORDER_K], s.lab.hof[ORDER_K - 1]])) }, message: `lab status: leaderboard entry ${ORDER_K} is out of the lab's leaderboard order` },
  { name: 'repeated id', change: { snapshotText: snapWith((s) => s.lab.hof.push(s.lab.hof[0])) }, message: 'lab status: leaderboard entry 12 repeats an earlier id' },
  { name: 'impossible entry', change: { snapshotText: snapWith((s) => (s.lab.hof[11] = LOW)) }, message: 'lab status: leaderboard entry 11 could never be on the leaderboard' },
  { name: 'stale entry version', change: { snapshotText: snapWith((s) => (s.lab.hof[2].dataVersion = 0)) }, message: 'lab status: leaderboard entry 2 has a stale score' },
  { name: 'stale entry data', change: { snapshotText: snapWith((s) => (s.lab.hof[5].dataId = 'other')) }, message: 'lab status: leaderboard entry 5 has a stale score' },
  { name: 'stale entry with unverified id', change: { snapshotText: snapWith((s) => (s.lab.hof[2] = { ...s.lab.hof[2], id: SENT, dataVersion: 0 })) }, message: 'lab status: leaderboard entry 2 has a stale score' },
  { name: 'changed val score', change: { snapshotText: snapWith((s) => (s.lab.hof[1].val.meanR += 0.01)) }, message: 'lab status: leaderboard entry 1 does not have the score the lab gives it on these data' },
  { name: 'changed score', change: { snapshotText: snapWith((s) => (s.lab.hof[1].score = 9)) }, message: 'lab status: leaderboard entry 1 does not have the score the lab gives it on these data' },
  { name: 'changed holdout', change: { snapshotText: snapWith((s) => (s.lab.hof[6].robust = !s.lab.hof[6].robust)) }, message: 'lab status: leaderboard entry 6 does not have the score the lab gives it on these data' },
  { name: 'other id', change: { snapshotText: snapWith((s) => (s.lab.hof[0].id = 'x')) }, message: 'lab status: leaderboard entry 0 does not match its genome' },
  { name: 'unverified id', change: { snapshotText: snapWith((s) => (s.lab.hof[4].id = SENT)) }, message: 'lab status: leaderboard entry 4 does not match its genome' },
  { name: 'genome without params', change: { snapshotText: snapWith((s) => (s.lab.hof[3].genome.params = null)) }, message: 'lab status: leaderboard entry 3 does not match its genome' },
  { name: 'genome with an object param', change: { snapshotText: snapWith((s) => (s.lab.hof[7].genome.params = { [Object.keys(s.lab.hof[7].genome.params)[0]]: { x: SENT } })) }, message: 'lab status: leaderboard entry 7 does not match its genome' },
  { name: 'genome not normal', change: { snapshotText: snapWith((s) => (s.lab.hof[8].genome.slAtr += 0.01)) }, message: 'lab status: leaderboard entry 8 does not match its genome' },
  { name: 'no strategy', change: { snapshotText: snapWith((s) => s.lab.hof.push({ ...s.lab.hof[0], id: SENT, genome: {} })) }, message: 'lab status: leaderboard entry 12 has no well-formed strategy' },
  { name: 'strategy in the wrong form', change: { snapshotText: snapWith((s) => s.lab.hof.push({ ...s.lab.hof[0], id: SENT, genome: { ...s.lab.hof[0].genome, strategy: SENT } })) }, message: 'lab status: leaderboard entry 12 has no well-formed strategy' },
  { name: 'twins with a wrong score', change: { snapshotText: snapWith((s) => (s.lab.hof = twinBoard)) }, message: `lab status: leaderboard entry ${Math.min(ONE, TWIN_AT)} and leaderboard entry ${Math.max(ONE, TWIN_AT)} are the same signal rule` },
  { name: 'family over its cap with a wrong score', change: { snapshotText: snapWith((s) => (s.lab.hof = capBoard)) }, message: `lab status: leaderboard entry ${CAP_K} is beyond the 4 places of its strategy family` },
  { name: 'board over its size with a wrong score', change: { snapshotText: snapWith((s) => (s.lab.hof = sizeBoard)) }, message: 'lab status: leaderboard entry 12 is beyond the 12 places of the leaderboard' },
  // development data
  { name: 'damaged development data', change: { devText: '{"source": "SENTINEL-DEV 98765432", ' }, message: 'development data: not valid JSON' },
  { name: 'dataset symbol twice', change: { devText: dev.replace('"symbol":"NEOUSD"', '"symbol":"ZZZUSD","symbol":"NEOUSD"') }, message: 'development data: a key appears twice in one object' },
  { name: 'bar field twice', change: { devText: dev.replace('{"t":', '{"t":1,"t":') }, message: 'development data: a key appears twice in one object' },
  { name: 'extra top field', change: { devText: devWith((v) => (v.account = 'SENTINEL-TOP')) }, message: 'development data must have exactly the keys datasets, source' },
  { name: 'extra conv field', change: { devText: devWith((v) => (v.datasets[1].conv = { kind: 'one', secret: 'SENTINEL-CONV' })) }, message: 'development data dataset 1 FOXUSD conv must have exactly the keys kind' },
  { name: 'extra dataset field', change: { devText: devWith((v) => (v.datasets[0].account = 'SENTINEL-ACC')) }, message: 'development data dataset 0 must have exactly the keys candles, conv, pip, spreadPips, symbol' },
  { name: 'extra const field', change: { devText: devWith((v) => (v.datasets[3].conv = { kind: 'const', k: 1.25, note: 'SENTINEL-K' })) }, message: 'development data dataset 3 KAPLUM conv must have exactly the keys k, kind' },
  { name: 'other conv kind', change: { devText: devWith((v) => (v.datasets[2].conv = { kind: 'SENTINEL' })) }, message: 'development data dataset 2 USDZED: conv.kind must be one, inverse or const' },
  { name: 'conv.k 0', change: { devText: devWith((v) => (v.datasets[3].conv.k = 0)) }, message: 'development data dataset 3 KAPLUM: conv.k must be a finite number above 0' },
  { name: 'pip 0', change: { devText: devWith((v) => (v.datasets[0].pip = 0)) }, message: 'development data dataset 0 NEOUSD: pip must be a finite number above 0' },
  { name: 'negative spread', change: { devText: devWith((v) => (v.datasets[1].spreadPips = -1)) }, message: 'development data dataset 1 FOXUSD: spreadPips must be a finite number of at least 0' },
  { name: 'unverified symbol', change: { devText: devWith((v) => (v.datasets[0].symbol = SENT.toLowerCase())) }, message: 'development data dataset 0: symbol must be 3 to 12 capitals or digits' },
  { name: 'no candles list', change: { devText: devWith((v) => (v.datasets[2].candles = { t: 1 })) }, message: 'development data: USDZED: bars must be a list' },
  { name: 'pair twice', change: { devText: devWith((v) => (v.datasets[1].symbol = 'NEOUSD')) }, message: 'development data: a pair appears twice' },
  { name: '65 datasets', change: { devText: empties(65) }, message: 'development data: more than 64 datasets' },
  { name: 'bar with an extra field', change: { devText: devWith((v) => (v.datasets[0].candles[4].note = 'SENTINEL-BAR')) }, message: 'development data: NEOUSD bar 4 must have exactly the keys c, h, l, o, t, v' },
  { name: 'bar with text', change: { devText: devWith((v) => (v.datasets[1].candles[7].c = '1.1')) }, message: 'development data: FOXUSD bar 7: c must be a finite number' },
  { name: 'negative volume', change: { devText: devWith((v) => (v.datasets[1].candles[8].v = -1)) }, message: 'development data: FOXUSD bar 8: v must be at least 0' },
  { name: 'malformed bar in a short dataset', change: { devText: mixedDev((v) => (v.datasets[3].candles[3].v = -1)) }, message: 'development data: SHRUSD bar 3: v must be at least 0' },
  { name: 'future middle bar in a short dataset', change: { devText: mixedDev((v) => (v.datasets[3].candles[1].t = cal.T + HOUR)) }, message: 'development data: SHRUSD has bars after T (bar 1)' },
  { name: 'stale', change: { devText: devWith((v) => v.datasets.forEach((d: J) => d.candles.pop())) }, message: 'development data: NEOUSD does not run up to the last bar before T (stale)' },
  { name: 'one stale pair among fresh ones', change: { devText: devWith((v) => v.datasets[2].candles.pop()) }, message: 'development data: USDZED does not run up to the last bar before T (stale)' },
  { name: 'times beyond every round in price files', change: { devText: FAR('files') }, message: 'development data: NEOUSD has a bar later than any holdout round allows (bar 0)' },
  { name: 'a time beyond every round mid-series', change: { devText: devWith((v) => (v.datasets[1].candles[5].t = Number.MAX_SAFE_INTEGER)) }, message: 'development data: FOXUSD has a bar later than any holdout round allows (bar 5)' },
  { name: 'future last bar', change: { devText: devWith((v) => v.datasets[2].candles.push({ ...v.datasets[2].candles.at(-1), t: cal.T })) }, message: `development data: USDZED has bars after T (bar ${datasets[2].candles.length})` },
  { name: 'unordered', change: { devText: devWith((v) => ([v.datasets[1].candles[5], v.datasets[1].candles[6]] = [v.datasets[1].candles[6], v.datasets[1].candles[5]])) }, message: 'development data: FOXUSD: a bar that comes after a later one at bar 6' },
  { name: 'off the grid', change: { devText: devWith((v) => (v.datasets[0].candles[10].t += 60_000)) }, message: 'development data: NEOUSD: a bar off the H1 grid at bar 10' },
  { name: 'impossible price', change: { devText: devWith((v) => (v.datasets[0].candles[3].h = -1)) }, message: 'development data: NEOUSD: impossible prices at bar 3' },
  { name: 'other timeframe', change: { devText: devWith((v) => (v.source = 'history M15 · ICM 98765432')) }, message: 'development data: the source must be the H1 history, the H1 live prices or files' },
  { name: 'simulated prices', change: { devText: devWith((v) => (v.source = 'simulated H1')) }, message: 'development data: the source must be the H1 history, the H1 live prices or files' },
  { name: 'other source label with the first lab status', change: { devText: devWith((v) => (v.source = OTHER)) }, message: 'lab status: was not made on these development data' },
  { name: 'four-hourly bars as price files', change: { snapshotText: fourFiles.snapshot, devText: fourFiles.dev }, message: 'development data: NEOUSD (price files): too many missing market hours' },
  { name: 'a long pause in price files', change: { devText: JSON.stringify({ source: 'files', datasets: gapped }) }, message: 'development data: NEOUSD (price files): a gap longer than the bot allows at bar 1000' },
  { name: 'shifted round with unshifted data', change: { cal: cal3, financingText: financing({ asOf: cal3.asOf }) }, message: 'development data: NEOUSD does not run up to the last bar before T (stale)' },
  // financing
  { name: 'damaged financing', change: { financingText: '{"note": "SENTINEL-FIN 98765432" x' }, message: 'financing: not valid JSON' },
  { name: 'financing not JSON', change: { financingText: 'x' }, message: 'financing: not valid JSON' },
  { name: 'financing list', change: { financingText: '[]' }, message: 'financing must be an object' },
  { name: 'source twice', change: { financingText: financing().replace('{"source":', '{"source":"bank","source":') }, message: 'financing: a key appears twice in one object' },
  { name: 'asOf twice', change: { financingText: financing().replace('"asOf":', '"asOf":"2027-01-14","asOf":') }, message: 'financing: a key appears twice in one object' },
  { name: 'pair twice in pairs', change: { financingText: financing().replace('"pairs":{', '"pairs":{"NEOUSD":{"longPipsPerNight":0,"shortPipsPerNight":0},') }, message: 'financing: a key appears twice in one object' },
  { name: 'rate 101 then -1', change: { financingText: financing().replace('"longPipsPerNight":0.6', '"longPipsPerNight":101,"longPipsPerNight":-1') }, message: 'financing: a key appears twice in one object' },
  { name: 'rate with an escaped name', change: { financingText: financing().replace('"longPipsPerNight":0.6', '"long\\u0050ipsPerNight":101,"longPipsPerNight":0.6') }, message: 'financing: a key appears twice in one object' },
  { name: 'other source', change: { financingText: financing({ source: 'bank' }) }, message: "financing: source must be 'broker' or 'central-bank'" },
  { name: 'other date', change: { financingText: financing({ asOf: '2027-01-14' }) }, message: 'financing: asOf must be 2027-01-15, the UTC date of T' },
  { name: 'date in another form', change: { financingText: financing({ asOf: '2027-1-15' }) }, message: 'financing: asOf must be YYYY-MM-DD' },
  { name: 'note not text', change: { financingText: financing({ note: 3 }) }, message: 'financing: note must be text' },
  { name: 'extra field', change: { financingText: financing({ extra: 'SENTINEL-EXTRA' }) }, message: 'financing must have exactly the keys asOf, note, pairs, source' },
  { name: 'no note', change: { financingText: JSON.stringify({ source: 'broker', asOf: cal.asOf, pairs: RATES }) }, message: 'financing must have exactly the keys asOf, note, pairs, source' },
  { name: 'extra pair', change: { financingText: financing({ pairs: { ...RATES, EXTRA: { longPipsPerNight: 0, shortPipsPerNight: 0 } } }) }, message: 'financing pairs must have exactly the keys FOXUSD, KAPLUM, NEOUSD, USDZED' },
  { name: 'missing pair', change: { financingText: financing({ pairs: { NEOUSD: RATES.NEOUSD, FOXUSD: RATES.FOXUSD, USDZED: RATES.USDZED } }) }, message: 'financing pairs must have exactly the keys FOXUSD, KAPLUM, NEOUSD, USDZED' },
  { name: '65 pairs', change: { financingText: financing({ pairs: { ...RATES, ...Object.fromEntries(Array.from({ length: 61 }, (_, k) => [`X${String(k).padStart(3, '0')}`, RATES.NEOUSD])) } }) }, message: 'financing pairs: more than 64 pairs' },
  { name: 'missing rate', change: { financingText: financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 0.1 } } }) }, message: 'financing NEOUSD must have exactly the keys longPipsPerNight, shortPipsPerNight' },
  { name: 'extra rate', change: { financingText: financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 0.1, shortPipsPerNight: 0, x: 1 } } }) }, message: 'financing NEOUSD must have exactly the keys longPipsPerNight, shortPipsPerNight' },
  { name: 'rate as text', change: { financingText: financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: '0.1', shortPipsPerNight: 0 } } }) }, message: 'financing NEOUSD.longPipsPerNight must be a finite number with absolute value at most 100' },
  { name: 'null rate', change: { financingText: financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: null, shortPipsPerNight: 0 } } }) }, message: 'financing NEOUSD.longPipsPerNight must be a finite number with absolute value at most 100' },
  { name: 'rates as a list', change: { financingText: financing({ pairs: { ...RATES, NEOUSD: [0.1, 0] } }) }, message: 'financing NEOUSD must be an object' },
  { name: 'rate above 100', change: { financingText: financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 100.0001, shortPipsPerNight: 0 } } }) }, message: 'financing NEOUSD.longPipsPerNight must be a finite number with absolute value at most 100' },
  { name: 'rate below -100', change: { financingText: financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 0, shortPipsPerNight: -101 } } }) }, message: 'financing NEOUSD.shortPipsPerNight must be a finite number with absolute value at most 100' },
  { name: 'infinite rate', change: { financingText: financing().replace('0.6', '1e400') }, message: 'financing NEOUSD.longPipsPerNight must be a finite number with absolute value at most 100' },
  { name: 'a pair the lab does not use', change: { devText: mixedDev(), financingText: financing({ pairs: { ...RATES, ZEROUSD: RATES.NEOUSD } }) }, message: 'financing pairs must have exactly the keys FOXUSD, KAPLUM, NEOUSD, USDZED' },
  // controls
  { name: 'too few draws', change: { scorer: undefined, maxDraws: 40 }, message: /^only \d+ of 200 controls after 40 draws$/ },
  { name: 'no control in 100000 draws', change: { scorer: () => () => (drawn++, { score: -Infinity, validated: false }) }, message: 'only 0 of 200 controls after 100000 draws' },
  { name: 'no valid control', change: { scorer: () => () => ({ score: Number.NaN, validated: true }) }, message: 'only 0 of 200 controls after 100000 draws' },
];

const quotesNothing = (msg: string) => {
  expect(msg).not.toMatch(/98765432|11223344|cTrader|ICM|SENTINEL|retired-strategy/);
  expect(msg).not.toContain(SOURCE);
};

describe('choosing a round', () => {
  it('chooses the autopilot eight and the first 200 lab-validated controls, on genuine bot-shaped input', () => {
    const c = realChoice();
    const snap = parseSnapshot(snapshot);
    expect(Object.keys(c)).toEqual(['snap', 'checked', 'eight', 'financing', 'controls']);
    expect(c.snap).toEqual(snap);
    expect(snap.maxDeployments).toBe(DEFAULT_AUTOPILOT.maxDeployments);
    // The identity is checked privately; only the source kind and the source-free score hash are kept.
    const full = scoreIdentity(dataIdentity(SOURCE, usable0), settings0);
    expect(JSON.parse(snapshot).lab.stats.dataId).toBe(full.id);
    expect(c.checked).toMatchObject({ settingsId: settingsIdentity(settings0), sourceKind: 'live H1', excluded: 0, data: { pairs: 4, bars: full.bars, lastBar: full.lastBar, hash: full.hash } });
    expect(c.checked.settings).toEqual(settings0);
    expect(c.checked.usable.map((d) => d.symbol)).toEqual(SYMBOLS);
    expect(c.checked.data.lastBar).toBe(cal.T - HOUR);
    // Real sync parity: an isolated explore pilot with eight empty places picks exactly these.
    const state = freshAutopilotState({ enabled: true, maxDeployments: 8, mode: 'explore' });
    const pilot = new Autopilot(state, { engine: { state: { positions: [] } } as unknown as TradingEngine, series: () => [], quote: () => undefined, mid: () => undefined, now: () => 0, validate: async () => ({ ok: false, detail: '' }), log: () => {} });
    pilot.sync(usableBoard(snap.hof, snap.stats), snap.stats.tested);
    expect(c.eight).toEqual(state.deployments.map((x) => ({ id: x.id, genome: x.genome })));
    expect(new Set(c.eight.map((e) => e.id)).size).toBe(8);
    // Exactly the first 200 eligible genomes of one seeded sequence, with the number of draws.
    expect(c.controls).toEqual({ seed: 20270115, ...expectedControls() });
    expect(c.controls.rules).toHaveLength(200);
    expect(c.financing).toEqual(JSON.parse(financing()));
    expect(c.checked.board).toEqual(usableBoard(snap.hof, snap.stats));
  });

  it('draws the same controls for the same seed, other ones for another seed, whatever the financing table', () => {
    const a = realChoice();
    const usable = datasets.filter((x) => x.candles.length >= settings0.minBars);
    expect(drawControls(cal.seed, labScorer(usable, settings0))).toEqual(a.controls);
    const other = drawControls(cal.seed + 1, labScorer(usable, settings0), MAX_DRAWS, 5);
    expect(other.rules.map((r) => r.id)).not.toEqual(a.controls.rules.slice(0, 5).map((r) => r.id));
    // With the lab's real scoring: other rates, the same 200 controls and eight.
    const b = chooseRound(input({ scorer: undefined, financingText: financing({ pairs: { ...RATES, KAPLUM: { longPipsPerNight: -50, shortPipsPerNight: 50 } } }) }));
    expect(b.controls).toEqual(a.controls);
    expect(b.eight).toEqual(a.eight);
    // And with the quick scorer.
    const q1 = baseChoice();
    const q2 = chooseRound(input({ financingText: financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 99, shortPipsPerNight: -99 } } }) }));
    expect(q2.controls).toEqual(q1.controls);
    expect(q2.eight).toEqual(a.eight);
    expect(q2.financing.pairs.NEOUSD.longPipsPerNight).toBe(99);
  });

  it('refuses every input of INPUT_REFUSALS with a fixed, private message', () => {
    expect(() => baseChoice()).not.toThrow();
    for (const { name, change, message } of INPUT_REFUSALS) {
      const r = refusal(() => chooseRound(input(change)));
      expect(r, name).toBeInstanceOf(Refusal);
      expect(r.name).toBe('Refusal');
      if (typeof message === 'string') expect(r.message, name).toBe(message);
      else expect(r.message, name).toMatch(message);
      quotesNothing(r.message);
    }
  });

  it("uses the saved tested count at the autopilot's minimum, not below it", () => {
    expect(MIN_TESTED_BEFORE_DEPLOY).toBe(150);
    expect(INPUT_REFUSALS.find((x) => x.name === 'tested 149')?.message).toBe('the autopilot chooses 0 rules, not 8');
    const c = chooseRound(input({ snapshotText: snapWith((s) => (s.lab.stats.tested = 150)) }));
    expect(c.snap.stats.tested).toBe(150);
    expect(c.eight).toEqual(baseChoice().eight);
  });

  it('respects the saved blacklist, and sets aside and only counts unknown rules of any age', () => {
    const first = baseChoice().eight[0].id;
    const c = chooseRound(input({ snapshotText: snapWith((s) => ((s.autopilot.blacklist = [first]), s.lab.hof.push(unknownRule(0)))) }));
    expect(c.checked.excluded).toBe(1);
    expect(c.eight).toHaveLength(8);
    expect(c.eight.map((e) => e.id)).not.toContain(first);
    // A full board of known rules followed by more unknown ones than a family may hold: the bot saves them so.
    const { size, perFamily } = boardLimits(DEFAULT_AUTOPILOT.maxDeployments);
    expect(HOF).toHaveLength(size);
    const many = chooseRound(input({ snapshotText: snapWith((s) => s.lab.hof.push(...Array.from({ length: perFamily + 2 }, (_, k) => ({ ...unknownRule(k), id: k ? `old${k}` : SENT, dataVersion: 1 })))) }));
    expect(many.checked.excluded).toBe(perFamily + 2);
    expect(many.checked.board).toHaveLength(size);
    expect(many.eight).toEqual(baseChoice().eight);
    expect(JSON.stringify(many.checked)).not.toMatch(/ACC98765432|retired-strategy/);
  });

  it('accepts the genuine hourly data from price files, the H1 history and live H1 prices', () => {
    for (const [source, kind] of [['files', 'files'], [REHEARSAL_SOURCE, 'history H1'], [SOURCE, 'live H1']]) {
      const f = inventedSnapshot(9, datasets, source);
      const c = chooseRound(input({ snapshotText: f.snapshot, devText: f.dev }));
      expect(c.checked.sourceKind).toBe(kind);
      expect(c.eight).toEqual(baseChoice().eight);
    }
  });

  it('applies the bot files gate only to price files, after identities and scores that match', () => {
    // Four-hourly bars: the lab scores them and the history source is accepted with the same scores.
    expect(() => checkSnapshot(parseSnapshot(fourHistory.snapshot), parseDevData(fourHistory.dev), cal.T)).not.toThrow();
    const files = JSON.parse(fourFiles.snapshot);
    expect(files.lab.stats.dataId).toBe(scoreIdentity(dataIdentity('files', fourHourly), settings0).id);
    const strip = (hof: J[]) => hof.map(({ dataId, ...rest }: J) => (void dataId, rest));
    expect(strip(files.lab.hof)).toEqual(strip(JSON.parse(fourHistory.snapshot).lab.hof));
    // A pause longer than MAX_HOLE: accepted from the history, refused from price files.
    expect(parseDevData(JSON.stringify({ source: REHEARSAL_SOURCE, datasets: gapped })).usable).toHaveLength(4);
    expect(refusal(() => parseDevData(JSON.stringify({ source: 'files', datasets: gapped }))).message).toBe('development data: NEOUSD (price files): a gap longer than the bot allows at bar 1000');
    expect(refusal(() => parseDevData(fourFiles.dev)).message).toMatch(/^development data: [A-Z]+ \(price files\): too many missing market hours$/);
  });

  it('refuses bar times beyond the last round before counting market hours, for every source', () => {
    // An hour added to these times leaves them unchanged: the hour-by-hour count would never end.
    expect(2 ** 80 + HOUR).toBe(2 ** 80);
    for (const source of ['files', REHEARSAL_SOURCE, SOURCE]) expect(refusal(() => parseDevData(FAR(source))).message).toBe('development data: NEOUSD has a bar later than any holdout round allows (bar 0)');
    // The bound is the last bar of the latest calendar, in any dataset, also a short unused one.
    expect(parseDevData(mixedDev((v) => (v.datasets[3].candles[49].t = LATEST))).usable).toHaveLength(4);
    expect(refusal(() => parseDevData(mixedDev((v) => (v.datasets[3].candles[49].t = LATEST + HOUR)))).message).toBe('development data: SHRUSD has a bar later than any holdout round allows (bar 49)');
  });

  it('ignores empty and short datasets as Lab.load does, but checks every bar of them', () => {
    const c = chooseRound(input({ devText: mixedDev(), scorer: undefined }));
    const a = realChoice();
    expect(parseDevData(mixedDev()).datasets.map((d) => d.symbol)).toEqual(['NEOUSD', 'ZEROUSD', 'FOXUSD', 'SHRUSD', 'USDZED', 'KAPLUM']);
    expect(c.checked.usable).toEqual(a.checked.usable);
    expect(c.checked.data).toEqual(a.checked.data);
    expect(c.eight).toEqual(a.eight);
    expect(c.controls).toEqual(a.controls);
    // The series checks are for the series the lab uses: a short one in another order is left out.
    expect(parseDevData(mixedDev((v) => v.datasets[3].candles.reverse())).usable.map((d) => d.symbol)).toEqual(SYMBOLS);
    // 64 datasets, most of them empty, are accepted.
    expect(chooseRound(input({ devText: empties(MAX_PAIRS) })).checked.usable.map((d) => d.symbol)).toEqual(SYMBOLS);
  });

  it('refuses a board the bot could never save, by its rules alone and before any score', () => {
    const { size, perFamily } = boardLimits(DEFAULT_AUTOPILOT.maxDeployments);
    expect([size, perFamily]).toEqual([12, 4]);
    expect(boardLimits(5)).toEqual({ size: 15, perFamily: 5 });
    expect(boardLimits(12)).toEqual({ size: 36, perFamily: 12 });
    expect(boardLimits(1)).toEqual({ size: 12, perFamily: 4 });
    // The invented board meets the three rules, checked here without checkBoard.
    const families = new Map<string, number>();
    for (const e of HOF) families.set(e.genome.strategy, (families.get(e.genome.strategy) ?? 0) + 1);
    expect(HOF.length).toBeLessThanOrEqual(size);
    expect(Math.max(...families.values())).toBe(perFamily);
    for (let i = 0; i < HOF.length; i++) {
      expect(HOF[i].score > 0 && HOF[i].train.meanR > 0).toBe(true);
      if (i) expect(leaderboardOrder(HOF[i - 1], HOF[i])).toBeLessThanOrEqual(0);
      for (let j = 0; j < i; j++) expect(similarSignal(HOF[j].genome, HOF[i].genome)).toBe(false);
    }
    // Exactly at the family cap and the size: accepted.
    expect(() => checkBoard(known(HOF), 3)).not.toThrow();
    expect(refusal(() => checkBoard(known(capBoard), 3)).message).toBe(`lab status: leaderboard entry ${CAP_K} is beyond the 4 places of its strategy family`);
    expect(refusal(() => checkBoard(known(sizeBoard), 3)).message).toBe('lab status: leaderboard entry 12 is beyond the 12 places of the leaderboard');
    expect(() => checkBoard(known(sizeBoard), 5)).not.toThrow();
    expect(refusal(() => checkBoard(known(twinBoard), 5)).message).toBe(`lab status: leaderboard entry ${Math.min(ONE, TWIN_AT)} and leaderboard entry ${Math.max(ONE, TWIN_AT)} are the same signal rule`);
    // Positions are the original ones: unknown rules between known ones keep their places.
    const spaced = known(twinBoard).map((x) => ({ ...x, k: 2 * x.k }));
    expect(refusal(() => checkBoard(spaced, 3)).message).toBe(`lab status: leaderboard entry ${2 * Math.min(ONE, TWIN_AT)} and leaderboard entry ${2 * Math.max(ONE, TWIN_AT)} are the same signal rule`);
  });

  it('reads the saved maxDeployments from 1 to 12', () => {
    for (const n of [1, 12]) expect(parseSnapshot(snapWith((s) => (s.autopilot.config.maxDeployments = n))).maxDeployments).toBe(n);
    const twelve = chooseRound(input({ snapshotText: snapWith((s) => ((s.autopilot.config.maxDeployments = 12), (s.lab.hof = sizeBoard.slice(0, 12)))) }));
    expect(twelve.eight).toEqual(baseChoice().eight);
  });

  it('pins the bot rules the board limits come from, reading the files as text', () => {
    const main = readFileSync(join(__dirname, '..', 'bot', 'main.ts'), 'utf8');
    expect(main).toContain('hofSize: Math.max(12, apState.config.maxDeployments * 3)');
  });
  it('pins how the bot reads its number of strategies', () => {
    const main = readFileSync(join(__dirname, '..', 'bot', 'main.ts'), 'utf8');
    expect(main).toContain('intEnv(env.NEONFX_MAX_STRATEGIES, 1, 12, DEFAULT_AUTOPILOT.maxDeployments)');
  });
  it('pins the family cap of the lab and its own board size', () => {
    const lab = readFileSync(join(__dirname, '..', 'src', 'core', 'lab.ts'), 'utf8');
    expect(lab).toContain('Math.max(2, Math.ceil(this.cfg.hofSize / 3))');
    expect(DEFAULT_LAB.hofSize).toBe(12);
  });

  it('needs development data up to its own T in a shifted round', () => {
    const c = chooseRound(input({ cal: cal3, snapshotText: fix3.snapshot, devText: fix3.dev, financingText: financing({ asOf: '2027-02-05' }) }));
    expect(c.checked.data.lastBar).toBe(cal3.T - HOUR);
    expect(c.controls.seed).toBe(20270205);
    expect(refusal(() => checkSnapshot(parseSnapshot(snapshot), parseDevData(dev), datasets[0].candles.at(-1)!.t)).message).toMatch(/has bars after T/);
  });

  it('keeps the financing table exactly as given, rates of +100 and -100 included', () => {
    const edge = financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 100, shortPipsPerNight: -100 } } });
    expect(chooseRound(input({ financingText: edge })).financing).toEqual(JSON.parse(edge));
    expect(parseFinancing(edge, cal.asOf, SYMBOLS)).toEqual(JSON.parse(edge));
    expect(parseFinancing(financing({ source: 'broker', note: '' }), cal.asOf, SYMBOLS)).toEqual(JSON.parse(financing({ source: 'broker', note: '' })));
  });

  it('runs out of draws as a refusal, with 100000 as the production limit', () => {
    drawn = 0;
    const exhausted = INPUT_REFUSALS.find((x) => x.name === 'no control in 100000 draws')!;
    expect(refusal(() => chooseRound(input(exhausted.change))).message).toBe('only 0 of 200 controls after 100000 draws');
    expect(drawn).toBe(100_000);
    expect(MAX_DRAWS).toBe(100_000);
    let m = 0;
    expect(refusal(() => drawControls(1, () => (m++, { score: Number.NaN, validated: true }), 10)).message).toBe('only 0 of 200 controls after 10 draws');
    expect(m).toBe(10);
  });

  it('pins the input limits', () => {
    expect([MAX_LAB_STATUS_BYTES, MAX_PRICE_FILE_BYTES, MAX_FINANCING_BYTES, MAX_PAIRS, MAX_JSON_DEPTH]).toEqual([67108864, 268435456, 1048576, 64, 64]);
  });

  it('counts UTF-8 bytes: exactly the limit is accepted, one byte more is refused', () => {
    const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
    const cases: [string, string, (t: string, n: number) => unknown][] = [
      ['lab status', snapWith((s) => (s.lab.stats.dataLabel = 'history H1 · demo')), (t, n) => parseSnapshot(t, n)],
      ['development data', dev, (t, n) => parseDevData(t, n)],
      ['financing', financing({ note: 'rente · demo' }), (t, n) => parseFinancing(t, cal.asOf, SYMBOLS, n)],
    ];
    for (const [what, text, parse] of cases) {
      expect(text.length).toBeLessThan(bytes(text));
      expect(() => parse(text, bytes(text))).not.toThrow();
      expect(refusal(() => parse(text, bytes(text) - 1)).message).toBe(`${what}: more than ${bytes(text) - 1} bytes`);
      // The number of characters would fit; the bytes do not.
      expect(refusal(() => parse(text, text.length)).message).toBe(`${what}: more than ${text.length} bytes`);
    }
  });

  it('parses JSON strictly: no repeated key at any level, in any spelling, and a bounded depth', () => {
    const p = (t: string) => parseJson(t, 'x', 1e9);
    for (const t of [snapshot, dev, financing(), '{"a\\"b":"c\\"d","e\\\\":["f\\\\\\"",{"a\\"b":1}],"\\u00e9":{"\\u00e9":"\\u00e9"}}', '[{"a":1},{"a":2}]', '{"a":{"a":"a"},"b":"a"}', '["a","a"]', '{}', '"x"', '1']) expect(p(t)).toEqual(JSON.parse(t));
    for (const t of ['{"a":1,"a":1}', '{"a":1,"b":{"c":1,"c":2}}', '[{"x":[{"y":1,"y":2}]}]', '{"\\u0061":1,"a":2}', '{"a\\"":1,"a\\u0022":2}', '{"a":{},"a":[]}'])
      expect(refusal(() => p(t)).message).toBe('x: a key appears twice in one object');
    const nest = (n: number) => '['.repeat(n) + ']'.repeat(n);
    const objects = (n: number) => '{"a":'.repeat(n) + '1' + '}'.repeat(n);
    expect(p(nest(MAX_JSON_DEPTH))).toBeDefined();
    expect(p(objects(64))).toBeDefined();
    expect(refusal(() => p(nest(65))).message).toBe('x: nested more than 64 levels deep');
    expect(refusal(() => p(objects(65))).message).toBe('x: nested more than 64 levels deep');
    expect(refusal(() => p('{"a": SENTINEL')).message).toBe('x: not valid JSON');
    // A flat object of a million members is scanned in one linear pass.
    const members = Array.from({ length: 1_000_000 }, (_, k) => `"k${k}":${k}`);
    const flat = `{${members.join(',')}}`;
    const v = p(flat) as Record<string, number>;
    expect(Object.keys(v)).toHaveLength(1_000_000);
    expect(refusal(() => p(`{${members.join(',')},"k999999":0}`)).message).toBe('x: a key appears twice in one object');
  });

  it('names a bad bar by its position and kind, never by its price or time', () => {
    const bars = (): J[] => datasets[0].candles.slice(0, 20).map((c) => ({ ...c }));
    const P = 98765432;
    const cases: [string, (b: J[]) => void, string][] = [
      ['jump', (b) => Object.assign(b[5], { o: P, h: P, l: P, c: P }), 'a price jump at bar 5'],
      ['impossible', (b) => (b[3].l = P), 'impossible prices at bar 3'],
      ['off grid', (b) => (b[7].t += P), 'a bar off the H1 grid at bar 7'],
      ['twice', (b) => (b[8].t = b[7].t), 'a bar that is there twice at bar 8'],
      ['out of order', (b) => ([b[9], b[10]] = [b[10], b[9]]), 'a bar that comes after a later one at bar 10'],
      ['no time', (b) => (b[2].t = P + 0.5), 'a bar without a valid time at bar 2'],
      ['none', (b) => b.splice(0), 'no bars'],
    ];
    for (const [name, f, kind] of cases) {
      const b = bars();
      f(b);
      const msg = refusal(() => parseBars(b, 'future test prices NEOUSD')).message;
      expect(msg, name).toBe(`future test prices NEOUSD: ${kind}`);
      expect(msg).not.toContain(String(P));
      for (const c of b) for (const x of [String(c.t), new Date(c.t).toISOString().slice(0, 10)]) expect(msg).not.toContain(x);
    }
    expect(parseBars(bars(), 'x')).toEqual(bars());
    expect(seriesKind('no bars between 2027-01-01 00:00 and 2027-01-09 00:00')).toBe('a gap longer than the bot allows');
    expect(seriesKind('12% of the bars in market hours are missing')).toBe('too many missing market hours');
    expect(seriesKind('the newest bar is old (2027-01-01 00:00)')).toBe('a series problem');
    // The same for the files gate.
    for (const text of [fourFiles.dev, JSON.stringify({ source: 'files', datasets: gapped })]) {
      const msg = refusal(() => parseDevData(text)).message;
      expect(msg).toMatch(/^development data: [A-Z]+ \(price files\): [a-z ]+( at bar \d+)?$/);
    }
  });

  it('the scripts of this build write, read and print nothing and parse input only strictly', () => {
    for (const [file, parses] of [['protocol.ts', 2], ['selection.ts', 1], ['invented.ts', 0]] as const) {
      const src = readFileSync(join(__dirname, '..', 'scripts', 'holdout', file), 'utf8');
      expect(src, file).not.toMatch(/node:(fs|child_process|path)|Date\.now|new Date\(\)|process\.|console\.|git /);
      expect(src.match(/JSON\.parse\(/g)?.length ?? 0, file).toBe(parses);
    }
    expect(readFileSync(join(__dirname, '..', 'scripts', 'holdout', 'selection.ts'), 'utf8')).toContain('JSON.parse(JSON.stringify(');
  });
});

describe('recording a round', () => {
  const tmp: string[] = [];
  const folder = () => {
    const d = mkdtempSync(join(tmpdir(), 'holdout-rec-98765432-'));
    tmp.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const COMMIT = 'a'.repeat(40);
  const deps = (over: Partial<RecordDeps> = {}): RecordDeps => ({ now: () => cal.T, git: () => ({ commit: COMMIT, clean: true }), registerDir: join(folder(), 'register'), mode: 'echt', head: { round: 0 }, snapshotText: snapshot, devText: dev, financingText: financing(), scorer: quick, ...over });
  const nothingWritten = (d: RecordDeps) => expect(existsSync(d.registerDir) ? readdirSync(d.registerDir) : []).toEqual([]);
  const hour = (s: string) => Date.parse(s);
  const HOURS_2027 = { rule: 'FX-NY-1700-v1', closures: [[hour('2027-12-24T17:00:00.000Z'), hour('2027-12-25T22:00:00.000Z')], [hour('2027-12-31T17:00:00.000Z'), hour('2028-01-01T22:00:00.000Z')]], expected: 5990 };

  it('freezes the autopilot choice, real controls and every rule, as a sealed first link', () => {
    const snap = parseSnapshot(snapshot);
    const d = deps({ scorer: undefined });
    const { record, text, path } = recordRound(d);
    expect(path.endsWith('ronde-1.json')).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(unseal(text).sha256).toBe(record.sha256);
    expect(record).toMatchObject({ round: 1, mode: 'echt', selection: 'selectie-1', explore: true, previousSha256: ZERO_LINK, gitCommit: COMMIT, scoreRules: SCORE_RULES, settingsId: settingsIdentity(settings0), tested: 5000, timeframe: 'H1', sourceKind: 'live H1', excluded: 0 });
    const full = scoreIdentity(dataIdentity(SOURCE, usable0), settings0);
    expect(record.data).toEqual({ pairs: 4, bars: full.bars, lastBar: full.lastBar, hash: full.hash, commitment: dataCommitment(snapshot, full.id) });
    expect(text).not.toMatch(/98765432|cTrader|ICM/);
    expect(record.decision).toEqual(decisionRules());
    expect(record.decision).toMatchObject({ weeks: 50, alpha: '0.0125', groupT: '2.313', baseGroupT: '2.313', minTrades: 500, neweyWestLag: 4, holmT: holmThresholds() });
    expect(record.dates).toEqual({ weekShift: 0, T: cal.T, start: cal.start, end: cal.end, TIso: '2027-01-15T22:00:00.000Z', startIso: '2027-01-31T22:00:00.000Z', endIso: '2028-01-14T22:00:00.000Z', weeks: cal.weeks });
    expect(record.controls).toEqual({ seed: 20270115, ...expectedControls() });
    expect(record.settings).toEqual({ ...settings0 });
    expect(record.costs).toEqual({ ...TEST_COSTS });
    const c = record.costs;
    expect([c.startBalance, c.riskPct, c.leverage, c.fixedLots, c.allowLong, c.allowShort, c.commissionPerLot, c.stopSlipAtr]).toEqual([100000, 0.5, 500, 0.1, true, true, 3.5, 0.2]);
    expect(record.pairs.map((p) => p.symbol)).toEqual(SYMBOLS);
    expect(record.pairs[3].conv).toEqual({ kind: 'const', k: 1.25 });
    // Choice A, per pair in the order of pairs: the two closures of December 2027 and 5990 hours.
    expect(record.marketHours).toEqual(SYMBOLS.map((symbol) => ({ symbol, ...HOURS_2027 })));
    expect(record.budget).toEqual({ roundBp: 125, totalBp: 500, usedBeforeBp: 0 });
    expect(record.financing).toEqual(JSON.parse(financing()));
    // Real sync parity: an isolated explore pilot with eight empty places picks exactly these.
    const state = freshAutopilotState({ enabled: true, maxDeployments: 8, mode: 'explore' });
    const pilot = new Autopilot(state, { engine: { state: { positions: [] } } as unknown as TradingEngine, series: () => [], quote: () => undefined, mid: () => undefined, now: () => 0, validate: async () => ({ ok: false, detail: '' }), log: () => {} });
    pilot.sync(usableBoard(snap.hof, snap.stats), snap.stats.tested);
    expect(record.eight).toEqual(state.deployments.map((x) => ({ id: x.id, genome: x.genome })));
    expect(new Set(record.eight.map((e) => e.id)).size).toBe(8);
    // No overwrite: a second recording in the same register is refused while round 1 is open.
    expect(refusal(() => recordRound({ ...d, scorer: quick, head: { round: 1, sha256: sha256(text) } })).message).toBe('round 1 is still going on');
    expect(readdirSync(d.registerDir)).toEqual(['ronde-1.json']);
  }, 30_000);

  it('refuses every input of INPUT_REFUSALS through recordRound as well, writing nothing', () => {
    for (const { name, change, message } of INPUT_REFUSALS) {
      const i = input(change);
      const c = i.cal;
      const d = deps({ snapshotText: i.snapshotText, devText: i.devText, financingText: i.financingText, weekShift: c.weekShift, now: () => c.T, scorer: i.scorer, maxDraws: i.maxDraws });
      const r = refusal(() => recordRound(d));
      if (typeof message === 'string') expect(r.message, name).toBe(message);
      else expect(r.message, name).toMatch(message);
      quotesNothing(r.message);
      nothingWritten(d);
    }
  });

  it('binds the full development dataId: another source label gives another record without showing it', () => {
    const full = scoreIdentity(dataIdentity(OTHER, usable0), settings0);
    const s = JSON.parse(snapshot);
    s.lab.stats.dataId = full.id;
    for (const e of s.lab.hof) e.dataId = full.id;
    const otherSnap = JSON.stringify(s);
    const otherDev = JSON.stringify({ ...JSON.parse(dev), source: OTHER });
    const a = recordRound(deps());
    const b = recordRound(deps({ snapshotText: otherSnap, devText: otherDev }));
    expect(b.record.data.hash).toBe(a.record.data.hash);
    expect(b.record.data.commitment).not.toBe(a.record.data.commitment);
    expect(b.record.data.commitment).toBe(dataCommitment(otherSnap, full.id));
    expect(b.text).not.toMatch(/11223344|98765432|cTrader|ICM/);
    const mixed = deps({ devText: otherDev });
    expect(() => recordRound(mixed)).toThrow(/not made on these development data/);
    nothingWritten(mixed);
    // The accepted financing table is sealed exactly as supplied, the +100 and -100 edge included.
    const edge = financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 100, shortPipsPerNight: -100 } } });
    expect(recordRound(deps({ financingText: edge })).record.financing).toEqual(JSON.parse(edge));
  });

  it('records only from T until the window starts, with one clock read for both bounds and one before the write', () => {
    for (const [k, fix, asOf] of [[0, { snapshot, dev }, cal.asOf], [3, fix3, cal3.asOf]] as const) {
      const c = calendar(k);
      const at = (now: () => number, over: Partial<RecordDeps> = {}) => deps({ weekShift: k, now, snapshotText: fix.snapshot, devText: fix.dev, financingText: financing({ asOf }), ...over });
      // Refused on the clock alone: before Git, the register (a regular file here) or any input.
      for (const [now, why] of [[c.T - 1, 'too early: the development data must be complete through T'], [c.start, 'too late: the window has started']] as const) {
        const reads: string[] = [];
        const file = join(folder(), 'file');
        writeFileSync(file, 'x');
        const d = at(() => (reads.push('now'), now), { registerDir: file, snapshotText: '', git: () => (reads.push('git'), { commit: COMMIT, clean: true }) });
        expect(refusal(() => recordRound(d)).message).toBe(why);
        expect(reads).toEqual(['now']);
        const e = at(() => now);
        expect(refusal(() => recordRound(e)).message).toBe(why);
        nothingWritten(e);
      }
      const reads: string[] = [];
      const ok = recordRound(at(() => (reads.push('now'), c.T), { git: () => (reads.push('git'), { commit: COMMIT, clean: true }) })).record;
      expect(reads).toEqual(['now', 'git', 'now']);
      expect(ok.data.lastBar).toBe(c.T - HOUR);
      expect(ok.dates.start).toBe(c.start);
      expect(ok.controls.seed).toBe(k ? 20270205 : 20270115);
      let calls = 0;
      const slow = at(() => (calls++ === 0 ? c.start - 1 : c.start));
      expect(refusal(() => recordRound(slow)).message).toBe('too late: the window started while recording');
      nothingWritten(slow);
    }
    const dirty = deps({ git: () => ({ commit: COMMIT, clean: false }) });
    expect(refusal(() => recordRound(dirty)).message).toBe('git: the code checkout has uncommitted changes');
    nothingWritten(dirty);
    // A shifted round needs development data up to its own T: the unshifted data are stale there.
    const stale = deps({ weekShift: 3, now: () => cal3.T, financingText: financing({ asOf: cal3.asOf }) });
    expect(refusal(() => recordRound(stale)).message).toMatch(/stale/);
    nothingWritten(stale);
    const half = deps({ weekShift: 0.5 });
    expect(refusal(() => recordRound(half)).message).toBe('week shift must be a whole number of weeks');
    nothingWritten(half);
  });

  it('writes nothing when the controls run out of draws', () => {
    const d = deps({ scorer: undefined, maxDraws: 40 });
    expect(refusal(() => recordRound(d)).message).toMatch(/^only \d+ of 200 controls after 40 draws$/);
    nothingWritten(d);
  });

  it('cannot create a register below a regular file, and names no path', () => {
    const file = join(folder(), 'x98765432');
    writeFileSync(file, 'x');
    const d = deps({ registerDir: join(file, 'register') });
    expect(refusal(() => recordRound(d)).message).toBe('register: cannot create the register folder (ENOTDIR)');
  });

  it('the record command reads its inputs by role and prints only the file name and its digest', () => {
    const base = join(folder(), 'in98765432');
    mkdirSync(base);
    const paths = ['lab98765432.json', 'dev98765432.json', 'fin98765432.json'].map((f, k) => (writeFileSync(join(base, f), [snapshot, dev, financing()][k]), join(base, f)));
    const reg = join(base, 'reg98765432');
    const out = recordCommand([...paths, reg, 'eerste'], { now: () => cal.T, git: () => ({ commit: COMMIT, clean: true }) });
    expect(readdirSync(reg)).toEqual(['ronde-1.json']);
    expect(out).toBe(`recorded ronde-1.json\nSHA-256 of the file (publish before 2027-01-31T22:00:00.000Z): ${sha256(readFileSync(join(reg, 'ronde-1.json')))}`);
  }, 30_000);
});

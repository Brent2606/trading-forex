import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_GUARD } from '../src/core/account';
import { DEFAULT_AUTOPILOT } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { parseCsv } from '../src/core/csv';
import { Rng } from '../src/core/rng';
import { sha256Hex } from '../src/core/sha256';
import { isEntryPoint, main, parseArgs, readPrices, type CliIo } from '../src/replay/cli';
import { caseResult, summarize } from '../src/replay/compare';
import { PROTOCOL, resolveSettings } from '../src/replay/protocol';
import type { RunTrade } from '../src/replay/paperRun';
import { replaySeriesProblem, runReplay, type FollowRun, type ReplayResult, type StrategySwap } from '../src/replay/replay';
import { buildPayload, renderReport } from '../src/replay/report';

/** Lets a test make a write of the command fail, as a full disk would, or act just before it or a folder creation; `seen` lists the paths read. */
const failing = vi.hoisted(() => ({ write: (_path: string): boolean => false, mkdir: (_path: string): void => undefined, seen: [] as string[], code: 'ENOSPC' }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const fail = (path: unknown) => Object.assign(new Error(`${failing.code}: no space left on device, '${String(path)}'`), { code: failing.code });
  return {
    ...fs,
    mkdirSync: ((...a: Parameters<typeof fs.mkdirSync>) => (failing.mkdir(String(a[0])), fs.mkdirSync(...a))) as typeof fs.mkdirSync,
    writeFileSync: (...a: Parameters<typeof fs.writeFileSync>) => {
      if (failing.write(String(a[0]))) throw fail(a[0]);
      return fs.writeFileSync(...a);
    },
    readdirSync: ((p: string, ...rest: []) => (failing.seen.push(String(p)), fs.readdirSync(p, ...rest))) as typeof fs.readdirSync,
    readFileSync: ((p: string, ...rest: []) => (failing.seen.push(String(p)), fs.readFileSync(p, ...rest))) as typeof fs.readFileSync,
    statSync: ((p: string, ...rest: []) => (failing.seen.push(String(p)), fs.statSync(p, ...rest))) as typeof fs.statSync,
  };
});

const H = 3_600_000;
/** U+202E, the right-to-left override, written as a code so that the source holds no invisible character. */
const RLO = String.fromCharCode(0x202e);
const START = Date.UTC(2025, 0, 6);
const root = mkdtempSync(join(tmpdir(), 'swap-replay-cli-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Seeded bars as CSV text, moving in long runs. `step`: bar length, or the offset of bar i. */
function csv(symbol: string, bars: number, seed: number, step: number | ((i: number) => number) = H): string {
  const rng = new Rng(seed);
  const d = symbol.endsWith('JPY') ? 3 : 5;
  let p = symbol.endsWith('JPY') ? 150 : 1.2;
  let drift = 0;
  const rows = ['time,open,high,low,close,volume'];
  for (let i = 0; i < bars; i++) {
    if (i % 120 === 0) drift = rng.next() < 0.5 ? -0.0004 : 0.0004;
    const o = p;
    p = o * Math.exp(drift + (rng.next() - 0.5) * 0.004);
    const w = o * rng.next() * 0.0008;
    const t = new Date(START + (typeof step === 'number' ? i * step : step(i))).toISOString().slice(0, 16).replace('T', ' ');
    rows.push([t, o.toFixed(d), (Math.max(o, p) + w).toFixed(d), (Math.min(o, p) - w).toFixed(d), p.toFixed(d), 1].join(','));
  }
  return rows.join('\n') + '\n';
}

/** EURUSD, GBPUSD and USDJPY files. */
const three = (bars: number, seed: number) => Object.fromEntries(['EURUSD', 'GBPUSD', 'USDJPY'].map((s, i) => [`${s}.csv`, csv(s, bars, seed + i)]));

/** The generator of the real-lab fixture in swapReplay.test.ts, unchanged. */
function gen(pairs: string[], bars: number, seed: number): Record<string, Candle[]> {
  const out: Record<string, Candle[]> = {};
  pairs.forEach((symbol, k) => {
    const rng = new Rng(seed * 100 + k);
    let p = symbol.endsWith('JPY') ? 150 : symbol.startsWith('GBP') ? 1.3 : 1.1;
    let drift = 0;
    const list: Candle[] = [];
    for (let i = 0; i < bars; i++) {
      if (i % 120 === 0) drift = rng.next() < 0.5 ? -0.0004 : 0.0004;
      const o = p;
      p = o * Math.exp(drift + (rng.next() - 0.5) * 0.004);
      const wick = () => o * rng.next() * 0.0008;
      list.push({ t: START + i * H, o, h: Math.max(o, p) + wick(), l: Math.min(o, p) - wick(), c: p, v: 1 });
    }
    out[symbol] = list;
  });
  return out;
}

/** Bars as CSV text without rounding: String() of a number reads back as the same number. */
const exactCsv = (list: readonly Candle[]) =>
  ['time,open,high,low,close,volume', ...list.map((c) => [new Date(c.t).toISOString().slice(0, 16).replace('T', ' '), c.o, c.h, c.l, c.c, c.v].join(','))].join('\n') + '\n';

function folder(name: string, files: Record<string, string>): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  return dir;
}

/** Everything at a path, links not followed: text of files, targets of links, folders in full. */
function tree(p: string): unknown {
  const s = lstatSync(p, { throwIfNoEntry: false });
  if (!s) return null;
  if (s.isSymbolicLink()) return { link: readlinkSync(p) };
  if (s.isDirectory()) return Object.fromEntries(readdirSync(p).sort().map((f) => [f, tree(join(p, f))]));
  return readFileSync(p, 'utf8');
}

const hash = (text: string) => createHash('sha256').update(Buffer.from(text)).digest('hex');
const prefix = (text: string) => hash(text).slice(0, 12);

/** A small real-lab budget. */
const LAB_ARGS = ['--lab-bars', '300', '--steps-per-bar', '1', '--warmup-steps', '20', '--refresh-bars', '24', '--seed', '3'];
const OUTPUT_USED = 'The output folder must be new or an empty folder that is not a link; existing files are never overwritten';

/** Runs the command: its exit code and what it wrote to stdout and stderr. */
async function run(args: string[], replay?: CliIo['replay']) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s), replay });
  return { code, err: err.join(''), out: out.join('') };
}

/** Runs the command: its exit code and what it wrote to stderr. */
async function cmd(args: string[]) {
  const { code, err } = await run(args);
  return { code, err };
}

describe('the replay command', () => {
  it('does nothing when it is only imported', async () => {
    vi.resetModules();
    const write = vi.spyOn(process.stdout, 'write');
    const ewrite = vi.spyOn(process.stderr, 'write');
    const before = process.exitCode;
    const mod = await import('../src/replay/cli');
    expect(typeof mod.main).toBe('function');
    expect(write).not.toHaveBeenCalled();
    expect(ewrite).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(before);
    write.mockRestore();
    ewrite.mockRestore();
  });

  it('replays local files, names what it skipped and writes only the two files', async () => {
    const pre1970 = csv('EURUSD', 340, 7, (i) => Date.UTC(1969, 11, 1) - START + i * H);
    const offGrid = ['time,open,high,low,close,volume', ...Array.from({ length: 40 }, (_, i) => `${new Date(START + i * H).toISOString().slice(0, 16).replace('T', ' ')},0.000001,0.000001,0.000001,0.000001,1`)].join('\n') + '\n';
    const dir = folder('ok', {
      'EURUSD_H1.csv': csv('EURUSD', 340, 1),
      'GBPUSD_H1.csv': csv('GBPUSD', 340, 2),
      'USDJPY_H1.csv': csv('USDJPY', 340, 3),
      'XAUXAG_H1.csv': csv('EURUSD', 340, 4),
      'EURJPY_M15.csv': csv('EURJPY', 340, 5, 15 * 60_000),
      // Hourly in its first 500 bars only: the median over the whole file is 15 minutes.
      'GBPJPY_H1.csv': csv('GBPJPY', 1100, 6, (i) => Math.min(i, 500) * H + Math.max(0, i - 500) * 15 * 60_000),
      // Hourly bars of a usable pair that the replay refuses: before 1970, and off the quote grid.
      'EURUSD_pre1970.csv': pre1970,
      'GBPUSD_tiny.csv': offGrid,
    });
    symlinkSync(join(dir, 'missing.csv'), join(dir, 'AUDUSD_H1.csv'));
    const outDir = join(root, 'ok-out', 'nested');
    const c = await cmd([dir, outDir, ...LAB_ARGS]);
    expect(c.code).toBe(0);
    expect(readdirSync(outDir).sort()).toEqual(['report.md', 'result.json']);
    const json = JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'));
    const text = (f: string) => readFileSync(join(dir, f), 'utf8');
    expect(json.data.files.map((f: { file: number; pair: string; bars: number; sha256: string; sha256Prefix: string }) => [f.file, f.pair, f.bars, f.sha256, f.sha256Prefix])).toEqual(
      ([[3, 'EURUSD_H1.csv'], [6, 'GBPUSD_H1.csv'], [8, 'USDJPY_H1.csv']] as const).map(([n, f]) => [n, f.slice(0, 6), 340, sha256Hex(new Uint8Array(readFileSync(join(dir, f)))), prefix(text(f))]),
    );
    expect(json.data.files[0]).toMatchObject({ first: new Date(START).toISOString(), last: new Date(START + 339 * H).toISOString() });
    const preReason = `EURUSD: bars before 1970-01-01 UTC cannot be replayed (bar at ${Date.UTC(1969, 11, 1)})`;
    const gridReason = `GBPUSD: bar at ${START} has a price the quote grid cannot hold`;
    expect([replaySeriesProblem('EURUSD', parseCsv(pre1970).candles), replaySeriesProblem('GBPUSD', parseCsv(offGrid).candles)]).toEqual([preReason, gridReason]);
    expect(json.data.skipped).toEqual([
      { file: 1, pair: 'AUDUSD', sha256Prefix: 'hash unavailable', reason: 'a file could not be read or written (ENOENT)' },
      { file: 2, pair: 'EURJPY', sha256Prefix: prefix(text('EURJPY_M15.csv')), reason: 'bars are not hourly (median 15 minutes)' },
      { file: 4, pair: 'EURUSD', sha256Prefix: prefix(pre1970), reason: preReason },
      { file: 5, pair: 'GBPJPY', sha256Prefix: prefix(text('GBPJPY_H1.csv')), reason: 'bars are not hourly (median 15 minutes)' },
      { file: 7, pair: 'GBPUSD', sha256Prefix: prefix(offGrid), reason: gridReason },
      { file: 9, pair: null, sha256Prefix: prefix(text('XAUXAG_H1.csv')), reason: 'no known pair in the file name' },
    ]);
    expect(c.err).toContain(`Skipped file 9 (sha256 ${prefix(text('XAUXAG_H1.csv'))}): no known pair in the file name`);
    expect(c.err).toContain(`Skipped file 4 (EURUSD, sha256 ${prefix(pre1970)}): ${preReason}\n`);
    expect(c.err).toContain('progress 100%');
    expect(json.protocol).toEqual({ ...PROTOCOL });
    expect(json.settings.lab).toEqual({ seed: 3, labBars: 300, refreshBars: 24, stepsPerBar: 1, warmupSteps: 20 });
    expect(json.period).toEqual({ from: new Date(START + 300 * H).toISOString(), to: new Date(START + 339 * H).toISOString(), clocks: 40 });
    const read = readPrices(dir);
    const direct = await runReplay(read.series, { lab: { seed: 3, labBars: 300, stepsPerBar: 1, warmupSteps: 20, refreshBars: 24 } });
    expect(JSON.parse(JSON.stringify(buildPayload(direct, read.data)))).toEqual(json);
    expect(json.labTested).toBeGreaterThanOrEqual(20);
    expect(json.summary.verdict).toBe('insufficient');
  });

  it('fails with exit code 1 on two files of one pair, on no usable file and on bad options', async () => {
    // Skipped files before and after the second EURUSD file are all named.
    const eur = csv('EURUSD', 40, 1);
    // The second usable file has other prices, so keeping it instead of the first would show.
    const eur2 = csv('EURUSD', 40, 2);
    expect(eur2).not.toBe(eur);
    const dup = folder('dup', { 'EURUSD_H1.csv': eur, 'XAUXAG.csv': eur, 'eurusd-account_number=DUMMY1.csv': eur2, 'zz-empty.csv': '', 'zzz.txt': 'x' });
    expect(await cmd([dup, join(root, 'dup-out')])).toEqual({
      code: 1,
      err: [
        `Skipped file 2 (sha256 ${prefix(eur)}): no known pair in the file name`,
        `Skipped file 4 (sha256 ${prefix('')}): The file is empty`,
        `Skipped file 5 (sha256 ${prefix('x')}): not a regular .csv file`,
        `Error: Two usable files for EURUSD: file 1 (EURUSD, sha256 ${prefix(eur)}) and file 3 (EURUSD, sha256 ${prefix(eur2)})`,
        '',
      ].join('\n'),
    });
    // The first accepted file stays the one the loader holds.
    const dupRead = readPrices(dup);
    expect(dupRead.data.files.map((f) => f.file)).toEqual([1]);
    expect(dupRead.series.EURUSD).toEqual(parseCsv(eur).candles);
    const none = folder('none', { 'notes.txt': 'hello', 'XAUXAG.csv': eur });
    expect(await cmd([none, join(root, 'none-out')])).toEqual({
      code: 1,
      err: `Skipped file 1 (sha256 ${prefix(eur)}): no known pair in the file name\nSkipped file 2 (sha256 ${prefix('hello')}): not a regular .csv file\nError: No usable hourly price files in the price folder\n`,
    });
    const SECRET = 'sk-ant-api03-DUMMY0123456789abcdef';
    for (const bad of [['--seed', 'x'], ['--from', '2025-02-30'], ['--warmup-steps', '-1'], ['--lab-bars'], ['--seed', SECRET], ['--to', `2025-01-01\n${SECRET}`], [`--${SECRET}`, '1'], ['--settings', join(root, SECRET, 'settings.json')]]) {
      const { code, err } = await cmd([none, join(root, 'bad-out'), ...bad]);
      expect(code).toBe(1);
      expect(err).toMatch(/^Error: [^\n]*\n$/);
      expect(err).not.toContain('DUMMY');
      expect(err).not.toContain(root);
    }
    expect(await cmd([join(root, SECRET), join(root, 'bad-out')])).toEqual({ code: 1, err: 'Error: The price folder: a file could not be read or written (ENOENT)\n' });
    // An unexpected exception without a code gets a fixed text.
    const boom = await run([folder('boom', three(310, 40)), join(root, 'boom-out'), ...LAB_ARGS], async () => {
      throw new Error(`boom DUMMY ${root}`);
    });
    expect([boom.code, boom.err]).toEqual([1, 'Error: an unexpected problem stopped the replay\n']);
    // A no-code exception that looks like a settings or replay message but holds other names or values gets the same fixed text.
    const boomDir = join(root, 'boom');
    for (const look of [
      'Replay settings: guard.DUMMYtoken must be a number above 0',
      'Replay settings: account holds a setting the replay does not accept (allowed: DUMMY, secret)',
      'Replay settings: account.leverage must be DUMMY 99887766',
      'Replay setting labBars must be a whole number of at least 99887766',
      'Replay lab settings: only DUMMYsecret are accepted',
      'EURUSD cannot convert GBP to USD for its margin from the available closed history',
      'ABCDEF cannot convert its result to USD from the available closed history',
    ]) {
      const r = await run([boomDir, join(root, 'boom-out'), ...LAB_ARGS], async () => {
        throw new Error(look);
      });
      expect([r.code, r.err]).toEqual([1, 'Error: an unexpected problem stopped the replay\n']);
    }
    // The replay's own messages, with a known pair and its own base currency, stay actionable.
    const own = 'GBPUSD cannot convert GBP to USD for its margin from the available closed history';
    expect(
      await run([boomDir, join(root, 'boom-out'), ...LAB_ARGS], async () => {
        throw new Error(own);
      }),
    ).toMatchObject({ code: 1, err: `Error: ${own}\n` });
    expect(readdirSync(root).filter((f) => ['dup-out', 'none-out', 'bad-out', 'boom-out'].includes(f))).toEqual([]);
  });

  it('replays both given UTC days inclusively when they lie inside the prices', async () => {
    // 360 bars from 2025-01-06: the lab is ready at 2025-01-18 12:00 and the last bar opens at 2025-01-20 23:00.
    const dir = folder('bounds', three(360, 50));
    const outDir = join(root, 'bounds-out');
    const c = await cmd([dir, outDir, '--from', '2025-01-19', '--to', '2025-01-20', ...LAB_ARGS]);
    expect(c.code).toBe(0);
    const json = JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'));
    expect(json.period).toEqual({ from: '2025-01-19T00:00:00.000Z', to: '2025-01-20T00:00:00.000Z', clocks: 25 });
  });

  it('reads each entry by its own name bytes, also when names are not valid UTF-8 and decode alike', () => {
    const dir = folder('bytes', {});
    // 'qq', then 0xff or 0xfe, then '.csv': both names decode to 'qq', U+FFFD, '.csv'.
    const name = (b: number) => Buffer.concat([Buffer.from(`${dir}/qq`), Buffer.from([b]), Buffer.from('.csv')]);
    writeFileSync(name(0xff), 'second bytes');
    writeFileSync(name(0xfe), 'first bytes');
    const decoded = `qq${String.fromCharCode(0xfffd)}.csv`;
    expect(readdirSync(dir)).toEqual([decoded, decoded]);
    const got = readPrices(dir).data.skipped.map((s) => [s.file, s.pair, s.sha256Prefix]);
    expect(got).toEqual([
      [1, null, prefix('first bytes')],
      [2, null, prefix('second bytes')],
    ]);
  });

  it('accepts only known settings, forces the replay fields and never repeats a refused value', async () => {
    const dir = folder('settings', {});
    const file = (name: string, x: unknown) => (writeFileSync(join(dir, name), typeof x === 'string' ? x : JSON.stringify(x)), join(dir, name));
    const SECRET = 'sk-live-0123456789abcdef';
    const defaults = structuredClone({ ap: DEFAULT_AUTOPILOT, guard: DEFAULT_GUARD });
    // A whole valid autopilot config: the fields the replay forces are replaced; a zero risk check is allowed.
    const given = { ...DEFAULT_AUTOPILOT, enabled: false, lab: false, tf: 'M5', labData: 'sim', universe: [SECRET], maxDeployments: 2, mode: 'strict' };
    const full = file('full.json', { account: { commissionPerLot: 2 }, autopilot: given, guard: { ...DEFAULT_GUARD, maxRiskPct: 0, autoFlatten: true } });
    const r = resolveSettings(['EURUSD', 'GBPUSD'], parseArgs(['p', 'o', '--settings', full]).overrides);
    expect(r.account.commissionPerLot).toBe(2);
    expect(r.autopilot).toEqual({ ...DEFAULT_AUTOPILOT, maxDeployments: 2, mode: 'strict', enabled: true, lab: true, tf: 'H1', labData: 'csv', universe: ['EURUSD', 'GBPUSD'] });
    expect(r.guard).toEqual({ ...DEFAULT_GUARD, maxRiskPct: 0, autoFlatten: true });
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect({ ap: DEFAULT_AUTOPILOT, guard: DEFAULT_GUARD }).toEqual(defaults);

    const bad = [{ account: { apiToken: SECRET } }, { [SECRET]: {} }, { autopilot: { mode: SECRET } }, { guard: { autoFlatten: 1 } }, { account: { startBalance: -5 } }, { autopilot: { maxOpen: 1.5 } }, { account: [SECRET] }];
    for (const [i, x] of [...bad, `{"account": {"token": "${SECRET}" oops`].entries()) {
      const { code, err } = await cmd(['p', join(root, 'settings-out'), '--settings', file(`bad${i}.json`, x)]);
      expect(code).toBe(1);
      expect(err).toMatch(i < bad.length ? /^Error: [^\n]*\n$/ : /^Error: The settings file is not valid JSON\n$/);
      expect(err).not.toContain(SECRET);
      expect(err).not.toContain('apiToken');
    }
    // The settings check's own messages stay actionable.
    expect(await cmd(['p', join(root, 'settings-out'), '--settings', file('mode.json', { autopilot: { mode: SECRET } })])).toEqual({ code: 1, err: "Error: Replay settings: autopilot.mode must be 'strict' or 'explore'\n" });
    expect(await cmd(['p', join(root, 'settings-out'), '--settings', file('token.json', { account: { apiToken: SECRET } })])).toEqual({
      code: 1,
      err: 'Error: Replay settings: account holds a setting the replay does not accept (allowed: startBalance, leverage, commissionPerLot, stopOutLevel, marginCallLevel)\n',
    });
    expect(await cmd(['p', join(root, 'settings-out'), '--settings', file('array.json', { guard: [SECRET] })])).toEqual({ code: 1, err: 'Error: Replay settings: guard must be an object\n' });
    expect(await cmd(['p', join(root, 'settings-out'), '--lab-bars', '5'])).toEqual({ code: 1, err: 'Error: Replay setting labBars must be a whole number of at least 300\n' });
    expect(await cmd(['p', join(root, 'settings-out'), '--from', '2025-02-02', '--to', '2025-02-01'])).toEqual({ code: 1, err: 'Error: Replay bound from lies after to\n' });
    expect(readdirSync(root)).not.toContain('settings-out');
  });

  it('writes only into a new or empty real folder: result.json first, report.md last, nothing overwritten', async () => {
    const dir = folder('pub', three(310, 40));
    const sentinel = join(folder('pub-outside', { 'sentinel.txt': 'outside bytes' }), 'sentinel.txt');
    const touched = () => failing.seen.filter((p) => p === dir || p.startsWith(dir + sep));
    // An existing empty folder receives exactly the two outputs.
    const empty = folder('pub-empty', {});
    failing.seen.length = 0;
    expect((await cmd([dir, empty, ...LAB_ARGS])).code).toBe(0);
    expect(touched().length).toBeGreaterThan(0);
    expect(readdirSync(empty).sort()).toEqual(['report.md', 'result.json']);

    // Each refused before the prices are listed or read; entries and bytes, inside and outside, stay.
    const fileLink = folder('pub-file-link', {});
    symlinkSync(sentinel, join(fileLink, 'result.json'));
    const target = folder('pub-link-target', {});
    const dirLink = join(root, 'pub-dir-link');
    symlinkSync(target, dirLink);
    const plain = join(root, 'pub-plain-file');
    writeFileSync(plain, 'inside bytes');
    const refused = [
      folder('pub-hidden', { '.unrelated': 'inside bytes' }),
      folder('pub-json', { 'result.json': 'inside bytes' }),
      folder('pub-report', { 'report.md': 'inside bytes' }),
      fileLink,
      dirLink,
      `${dirLink}/`,
      `${dirLink}/.`,
      `${dirLink}${'/'.repeat(40)}${'/.'.repeat(40)}/`,
      plain,
    ];
    const before = refused.map(tree);
    for (const out of refused) {
      failing.seen.length = 0;
      expect(await run([dir, out, ...LAB_ARGS])).toEqual({ code: 1, err: `Error: ${OUTPUT_USED}\n`, out: '' });
      expect(touched()).toEqual([]);
    }
    expect(refused.map(tree)).toEqual(before);
    expect(before.slice(0, 4)).toEqual([{ '.unrelated': 'inside bytes' }, { 'result.json': 'inside bytes' }, { 'report.md': 'inside bytes' }, { 'result.json': { link: sentinel } }]);
    expect([tree(dirLink), tree(target), tree(plain), tree(sentinel)]).toEqual([{ link: target }, {}, 'inside bytes', 'outside bytes']);

    // A link followed by '..' is resolved by the filesystem, for the prices and for the output: here to pub-deep/a.
    const upLink = join(root, 'pub-up-link');
    symlinkSync(folder('pub-deep/a/b', {}), upLink);
    folder('pub-deep/a/prices', three(310, 40));
    folder('pub-deep/a/used', { '.unrelated': 'inside bytes' });
    failing.seen.length = 0;
    expect(await run([dir, `${upLink}/../used`, ...LAB_ARGS])).toEqual({ code: 1, err: `Error: ${OUTPUT_USED}\n`, out: '' });
    expect(touched()).toEqual([]);
    expect(tree(join(root, 'pub-deep', 'a', 'used'))).toEqual({ '.unrelated': 'inside bytes' });
    expect((await cmd([`${upLink}/../prices`, `${upLink}/../fresh/new`, ...LAB_ARGS])).code).toBe(0);
    expect(readdirSync(join(root, 'pub-deep', 'a', 'fresh', 'new')).sort()).toEqual(['report.md', 'result.json']);
    expect([tree(join(root, 'used')), tree(join(root, 'fresh')), tree(join(root, 'prices'))]).toEqual([null, null, null]);

    // Many slashes inside the path are left to the filesystem; the final ones are dropped in one quick scan
    // (a slow scan would stall here for far longer than the test may run).
    const slashes = `${root}${'/'.repeat(64)}pub-slashes${'/'.repeat(64)}new`;
    expect((await cmd([dir, slashes, ...LAB_ARGS])).code).toBe(0);
    expect(readdirSync(join(root, 'pub-slashes', 'new')).sort()).toEqual(['report.md', 'result.json']);
    failing.seen.length = 0;
    expect(await run([dir, `${slashes}${'/'.repeat(64)}`, ...LAB_ARGS])).toEqual({ code: 1, err: `Error: ${OUTPUT_USED}\n`, out: '' });
    expect(touched()).toEqual([]);

    try {
      // A filled folder that appears at the output path while it is being made is refused like one found at the start.
      const race = join(root, 'pub-race', 'new');
      failing.mkdir = (p) => {
        if (p !== race) return;
        failing.mkdir = () => undefined;
        folder('pub-race/new', { 'unrelated.txt': 'inside bytes' });
      };
      const r = await cmd([dir, race, ...LAB_ARGS]);
      expect(r.code).toBe(1);
      expect(r.err.endsWith(`\nError: ${OUTPUT_USED}\n`)).toBe(true);
      expect(tree(race)).toEqual({ 'unrelated.txt': 'inside bytes' });

      // A link put at report.md after the checks: exclusive creation refuses it and leaves it and its target.
      const late = join(root, 'pub-late', 'new');
      failing.write = (p) => {
        if (p === join(late, 'report.md')) symlinkSync(sentinel, p);
        return false;
      };
      const c = await cmd([dir, late, ...LAB_ARGS]);
      expect(c.code).toBe(1);
      expect(c.err).toMatch(/\nError: report\.md is missing from this run: it could not be created as a new file \(EEXIST\); result\.json was written and stays\n$/);
      expect(tree(late)).toMatchObject({ 'report.md': { link: sentinel } });
      expect(Object.keys(tree(late) as object)).toEqual(['report.md', 'result.json']);
      expect(JSON.parse(readFileSync(join(late, 'result.json'), 'utf8')).kind).toBe('PAPER research replay of strategy swaps');
      expect(tree(sentinel)).toBe('outside bytes');

      // The second write fails before creating report.md: result.json stays, valid, and nothing else is there.
      const fullDisk = join(root, 'pub-full', 'new');
      failing.write = (p) => p === join(fullDisk, 'report.md');
      const f = await run([dir, fullDisk, ...LAB_ARGS]);
      expect(f.code).toBe(1);
      expect(f.err).toMatch(/\nError: report\.md is missing from this run: it could not be created as a new file \(ENOSPC\); result\.json was written and stays\n$/);
      for (const text of [f.err, f.out]) for (const raw of ['no space left', root, "'"]) expect(text).not.toContain(raw);
      expect(readdirSync(fullDisk)).toEqual(['result.json']);
      expect(JSON.parse(readFileSync(join(fullDisk, 'result.json'), 'utf8')).settings.lab.seed).toBe(3);

      // A system code Node knows beyond the common ones is named too; the raw message and path still stay out.
      const unsupported = join(root, 'pub-unsupported', 'new');
      failing.code = 'ENOTSUP';
      failing.write = (p) => p === join(unsupported, 'result.json');
      const u = await run([dir, unsupported, ...LAB_ARGS]);
      expect(u.code).toBe(1);
      expect(u.err).toMatch(/\nError: result\.json is missing from this run: it could not be created as a new file \(ENOTSUP\)\n$/);
      for (const text of [u.err, u.out]) for (const raw of ['no space left', root, "'"]) expect(text).not.toContain(raw);
      expect(readdirSync(unsupported)).toEqual([]);

      // A code Node does not know gets the fixed text.
      const odd = join(root, 'pub-odd', 'new');
      failing.code = 'EDUMMYCODE';
      failing.write = (p) => p === join(odd, 'result.json');
      const o = await run([dir, odd, ...LAB_ARGS]);
      expect(o.code).toBe(1);
      expect(o.err).toMatch(/\nError: result\.json is missing from this run: it could not be created as a new file \(unrecognized system error\)\n$/);
      expect(o.err).not.toContain('EDUMMYCODE');
    } finally {
      failing.code = 'ENOSPC';
      failing.write = () => false;
      failing.mkdir = () => undefined;
    }
  });

  it('reports protocol, settings, limits and verdict, and names files only by number, pair and hash', async () => {
    const { 'EURUSD.csv': eur, 'GBPUSD.csv': gbp, 'USDJPY.csv': jpy } = three(320, 10);
    const small = (seed: number) => csv('EURUSD', 40, seed);
    // In sorted order; every name holds the fragment "qz", which no hexadecimal hash or fixed text has.
    const entries: [string, string | null][] = [
      ['<b>qzhtml<i><img src=x onerror=qzjs>.csv', small(21)],
      ['AUDUSD qzbroken.csv', 'not,a,price\n'],
      ['Account-No 99887766 qzacct.csv', small(22)],
      ['EURGBP qzdangling.csv', null],
      ['EURUSD_Authorization: Bearer qzBearerVal7.csv', eur],
      ['GBPUSD token=qzTokVal42.csv', gbp],
      ['USDJPY access_token%3DqzAccVal9.csv', jpy],
      ['ctl\u0007\u001bqzbell.csv', small(23)],
      ['md # [qzmdlink](http:x) **qzbold** |p|.csv', small(24)],
      ['qzdir.csv', null],
      ['qznotes.txt', 'x'],
      [`qz${RLO}qzevil.csv`, small(25)],
    ];
    const dir = folder('swaps', Object.fromEntries(entries.filter(([n, t]) => t !== null && n !== 'qzdir.csv') as [string, string][]));
    symlinkSync(join(root, 'swaps-missing', 'qzgone.csv'), join(dir, 'EURGBP qzdangling.csv'));
    mkdirSync(join(dir, 'qzdir.csv'));
    expect(readdirSync(dir).sort()).toEqual(entries.map(([n]) => n));
    const outDir = join(root, 'swaps-out');
    const c = await run([dir, outDir, '--from', '2025-01-01', '--to', '2025-03-31', ...LAB_ARGS]);
    expect(JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8')).period.clocks).toBe(20);
    expect(c.code).toBe(0);
    const json = readFileSync(join(outDir, 'result.json'), 'utf8');
    const md = readFileSync(join(outDir, 'report.md'), 'utf8');
    const p = (n: number) => prefix(entries[n - 1][1]!);
    const NOT_CSV = 'not a regular .csv file';
    const NO_PAIR = 'no known pair in the file name';
    const skipped = [
      { file: 1, pair: null, sha256Prefix: p(1), reason: NO_PAIR },
      { file: 2, pair: 'AUDUSD', sha256Prefix: p(2), reason: 'no OHLC price bars could be read from the file' },
      { file: 3, pair: null, sha256Prefix: p(3), reason: NO_PAIR },
      { file: 4, pair: 'EURGBP', sha256Prefix: 'hash unavailable', reason: 'a file could not be read or written (ENOENT)' },
      { file: 8, pair: null, sha256Prefix: p(8), reason: NO_PAIR },
      { file: 9, pair: null, sha256Prefix: p(9), reason: NO_PAIR },
      { file: 10, pair: null, sha256Prefix: 'hash unavailable', reason: NOT_CSV },
      { file: 11, pair: null, sha256Prefix: p(11), reason: NOT_CSV },
      { file: 12, pair: null, sha256Prefix: p(12), reason: NO_PAIR },
    ];
    const payload = JSON.parse(json);
    expect(payload.data.skipped).toEqual(skipped);
    expect(payload.data.files.map((f: { file: number; pair: string; sha256Prefix: string; sha256: string }) => [f.file, f.pair, f.sha256Prefix, f.sha256])).toEqual([
      [5, 'EURUSD', p(5), hash(eur)],
      [6, 'GBPUSD', p(6), hash(gbp)],
      [7, 'USDJPY', p(7), hash(jpy)],
    ]);
    for (const s of skipped) {
      const line = `Skipped file ${s.file} (${s.pair ? `${s.pair}, ` : ''}${s.sha256Prefix === 'hash unavailable' ? 'hash unavailable' : `sha256 ${s.sha256Prefix}`}): ${s.reason}`;
      expect(c.err).toContain(`${line}\n`);
      expect(md).toContain(`\n${line}\n`);
    }
    expect(c.err.split('\n').filter((l) => l.startsWith('Skipped'))).toHaveLength(skipped.length);
    expect(md).toContain(`| 5 | EURUSD | 320 | ${new Date(START).toISOString()} | ${new Date(START + 319 * H).toISOString()} | ${p(5)} |`);
    expect(c.out).toBe('PAPER replay of strategy swaps: EURUSD (320 bars), GBPUSD (320 bars), USDJPY (320 bars)\n0 swaps, verdict insufficient. Wrote result.json and report.md to the output folder\n');
    // No name, fragment, path or raw system message on the terminal or in either file.
    const markers = ['qz', 'Authorization', 'Bearer', 'token=', 'access_token', '%3D', 'Account-No', '99887766', '\u0007', '\u001b', RLO, '[qzmdlink]', '**', '|p|', 'http:x', '<b>', '<img', 'onerror', 'html', 'no such file', 'ENOENT:', 'lstat', root, dir, tmpdir()];
    for (const text of [c.out, c.err, json, md]) {
      for (const m of markers) expect(text).not.toContain(m);
      // No control character but the line feed, and no direction override or isolate.
      const odd = [...text].map((ch) => ch.codePointAt(0)!).filter((n) => (n < 0x20 && n !== 0x0a) || n === 0x7f || (n >= 0x202a && n <= 0x202e) || (n >= 0x2066 && n <= 0x2069));
      expect(odd).toEqual([]);
    }
    for (const s of [
      '## Protocol version 2',
      'Follow window: 28 days',
      'at the 5th closed shadow trade, at most 14 days after the swap',
      'Trades per variant for a comparable swap: 5',
      '30 comparable swaps over 26 weeks',
      'Critical t: 2.06; Newey-West lag: 4 weeks; power z: 0.84',
      'Seed 3, 300 hourly bars per pair, refresh every 24 hours, 1 lab steps per hour, 20 warm-up steps',
      'Verdict: too little evidence (30 comparable swap moments are needed, 0 were found; 26 weeks are needed, 0 were found).',
    ]) {
      expect(md).toContain(s);
    }
    // Every required limitation, written out here on its own, as a bullet of the Limitations section.
    const limits = md.slice(md.indexOf('## Limitations'), md.indexOf('## Swaps')).split('\n').filter((l) => l.startsWith('- '));
    for (const need of [
      /PAPER research only.*no broker/,
      /reduced budget.*swaps differ/,
      /Hourly candles with a fixed spread/,
      /gaps through a stop at the open.*touched stop.*before a touched target, filled at the target/,
      /does not alter later swaps/,
      /single-strategy paper account: no shared portfolio/,
      /promotion, the candidate's fills come from its own shadow account/,
      /assigned by trade close: each trade counts in the calendar week in which it closed \(weeks start Monday 00:00 UTC\)/,
      /fixed critical value of 2\.06/,
      /Lessons are checked against history at once/,
      /without a bar is closed at its last published quote/,
    ]) {
      expect(limits.filter((l) => need.test(l))).toHaveLength(1);
    }
  });

  it('writes a real swap to disk: its dated row, the incomplete status and both follow-up trade lists', async () => {
    // The real-lab fixture of swapReplay.test.ts ('the real lab on generated prices'): the prices end inside the window.
    const series = gen(['EURUSD', 'GBPUSD', 'USDJPY'], 900 + 120, 1);
    const dir = folder('real', Object.fromEntries(Object.entries(series).map(([s, list]) => [`${s}.csv`, exactCsv(list)])));
    expect(readPrices(dir).series).toEqual(series);
    const outDir = join(root, 'real-out', 'new');
    const got: { r?: ReplayResult } = {};
    const c = await run([dir, outDir, '--lab-bars', '900', '--refresh-bars', '24', '--steps-per-bar', '60', '--warmup-steps', '150'], async (s, o, h) => (got.r = await runReplay(s, o, h)));
    expect(c.code).toBe(0);
    const result = got.r!;
    expect(result.main.swaps.length).toBeGreaterThan(0);
    expect(result.followUps.flatMap((f) => [...f.out.trades, ...f.in.trades]).length).toBeGreaterThan(0);
    const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
    const cases = result.followUps.map((f, i) => caseResult(result.main.swaps[i], f.out, f.in));

    // From disk.
    const json = JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'));
    const md = readFileSync(join(outDir, 'report.md'), 'utf8');
    expect(json.swaps).toBe(result.main.swaps.length);
    expect(json.cases.map((x: { result: unknown }) => x.result)).toEqual(clone(cases));
    expect(json.summary).toEqual(clone(summarize(cases)));
    result.followUps.forEach((f, i) => expect([json.cases[i].outTrades, json.cases[i].inTrades]).toEqual(clone([f.out.trades, f.in.trades])));
    const diskRows = md.split('\n').filter((l) => /^\| 2025-/.test(l));
    expect(diskRows).toHaveLength(result.main.swaps.length);
    result.main.swaps.forEach((w, i) => {
      const cell = (s: string) => s.replace(/\|/g, '\\|');
      expect(diskRows[i].startsWith(`| ${new Date(w.at).toISOString().slice(0, 16)} | ${cell(w.out.desc)} | ${cell(w.in.desc)} |`)).toBe(true);
      expect(diskRows[i]).toContain('| incomplete: too little evidence (the prices end before the window does) |');
    });

    // The helpers on the same replay (from 'makes no trades up when the prices end inside a window').
    for (const x of result.followUps.flatMap((f) => [f.out, f.in])) {
      expect(x).toMatchObject({ complete: false, deadline: null, lastSeen: result.period.to + 59 * 60_000 });
      expect(x.trades.some((t) => t.atEnd)).toBe(false);
    }
    expect(cases[0].status).toBe('incomplete');
    // One report row per swap with its reason; both trade lists in the payload.
    const payload = buildPayload(result, { files: [], skipped: [] });
    expect(payload.cases[0]).toMatchObject({ outTrades: result.followUps[0].out.trades, inTrades: result.followUps[0].in.trades });
    const rows = renderReport(payload).split('\n').filter((l) => /^\| 2025-/.test(l));
    expect(rows).toHaveLength(result.main.swaps.length);
    const first = result.main.swaps[0];
    expect(rows[0]).toContain(`| ${first.out.desc} | ${first.in.desc} |`);
    for (const row of rows) expect(row).toContain('| incomplete: too little evidence (the prices end before the window does) |');
  }, 300_000);

  it('publishes the trade-close weeks, the overlap and the dropouts by cause in both files, with the counts before the summary', async () => {
    const D = 24 * H;
    const dir = folder('weeks', three(40, 60));
    const genome = {} as StrategySwap['out']['genome'];
    let ids = 0;
    /** `k` trades opened at the swap and closed hourly from it, each with R `r`. */
    const hourly = (at: number, k: number, r: number): RunTrade[] =>
      Array.from({ length: k }, (_, i) => ({ positionId: ++ids, symbol: 'EURUSD', side: 'buy', openTime: at, closeTime: at + (i + 1) * H, net: r * 10, r, reason: 'sl', atEnd: false }));
    const follow = (role: 'out' | 'in', at: number, trades: RunTrade[], complete: boolean): FollowRun => ({
      role,
      id: `${role}-${at}`,
      desc: `${role} rule`,
      deadline: complete ? at + PROTOCOL.followMs : null,
      complete,
      lastSeen: at + (complete ? 28 : 20) * D,
      trades,
    });
    /** [swap time, incumbent trades and R, candidate trades and R, prices complete]. */
    const replayOf = (spec: [number, number, number, number, number, boolean][]): ReplayResult => {
      const swaps: StrategySwap[] = spec.map(([at], i) => ({ at, out: { id: `o${i}`, desc: `Old ${i}`, genome, trades: 3 }, in: { id: `n${i}`, desc: `New ${i}`, genome }, outScore: null, inScore: null, note: '' }));
      const followUps = spec.map(([at, ok, oR, ik, iR, complete]) => ({ out: follow('out', at, hourly(at, ok, oR), complete), in: follow('in', at, hourly(at, ik, iR), complete) }));
      const last = Math.max(...spec.map(([at]) => at)) + 28 * D;
      return {
        protocolVersion: PROTOCOL.version,
        settings: resolveSettings(['EURUSD', 'GBPUSD', 'USDJPY']),
        pairs: ['EURUSD', 'GBPUSD', 'USDJPY'],
        period: { from: spec[0][0] - D, to: last, clocks: Math.round((last - spec[0][0] + D) / H) + 1 },
        main: { trades: [], swaps, tested: 7, lastSeen: last },
        followUps,
      };
    };
    const SENTENCE = 'Results are counted in the calendar week in which each trade closed, so overlapping follow-up windows do not count twice.';
    const OLD_LIMIT = '- Weeks are assigned by swap date (Monday 00:00 UTC), not by trade dates.';
    const NEW_LIMIT = '- Weeks are assigned by trade close: each trade counts in the calendar week in which it closed (weeks start Monday 00:00 UTC).';
    const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
    /** Runs main on a controlled replay; checks both files against summarize and the base report, and returns them. */
    const publishOf = async (name: string, replay: ReplayResult) => {
      const outDir = join(root, name);
      const c = await run([dir, outDir], async () => replay);
      expect(c.code).toBe(0);
      expect(c.out).toBe(`PAPER replay of strategy swaps: EURUSD (40 bars), GBPUSD (40 bars), USDJPY (40 bars)\n${replay.main.swaps.length} swaps, verdict ${summarize(replay.followUps.map((f, i) => caseResult(replay.main.swaps[i], f.out, f.in))).verdict}. Wrote result.json and report.md to the output folder\n`);
      expect(readdirSync(outDir).sort()).toEqual(['report.md', 'result.json']);
      const json = JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'));
      const md = readFileSync(join(outDir, 'report.md'), 'utf8');
      const s = summarize(replay.followUps.map((f, i) => caseResult(replay.main.swaps[i], f.out, f.in)));
      expect(json.summary.weeks).toEqual(clone(s.weeks));
      expect(json.summary.overlap).toEqual(clone(s.overlap));
      expect([json.summary.counts.thinCurrent, json.summary.counts.thinShadow, json.summary.counts.thinBoth]).toEqual([s.counts.thinCurrent, s.counts.thinShadow, s.counts.thinBoth]);
      expect(json.summary).toEqual(clone(s));
      expect(json.protocol).toEqual({ ...PROTOCOL });
      expect(json.protocol).toMatchObject({ version: 2, evidenceWeek: 'trade close' });
      // Everything else is the base report as it was: only the limitation, the added block and the verdict's week count differ.
      const base = renderReport(buildPayload(replay, json.data));
      const verdict = base.split('\n').find((l) => l.startsWith('Verdict: '))!;
      expect(md.split('\n').filter((l) => l.startsWith('Verdict: '))).toEqual([`${verdict} Weeks in the series: ${s.weekly.weeks}.`]);
      const added = md.slice(md.indexOf(SENTENCE), md.indexOf('## Summary\n'));
      expect(md).toBe(base.replace(`\n${OLD_LIMIT}\n`, `\n${NEW_LIMIT}\n`).replace('\n## Summary\n', `\n${added}## Summary\n`).replace(`\n${verdict}\n`, `\n${verdict} Weeks in the series: ${s.weekly.weeks}.\n`));
      expect(md).not.toContain('swap date');
      const limits = md.slice(md.indexOf('## Limitations'), md.indexOf('## Swaps')).split('\n');
      expect(limits.filter((l) => l === NEW_LIMIT)).toHaveLength(1);
      expect(md).toContain(`## Protocol version 2\n`);
      // The block sits after the last swap row and right before the Summary heading.
      expect(md.indexOf(SENTENCE)).toBeGreaterThan(md.lastIndexOf('\n| '));
      expect(md.indexOf(SENTENCE)).toBeLessThan(md.indexOf('## Summary'));
      return { md, s, added };
    };

    // Mixed: two overlapping comparable swaps and an isolated one; one thin by current, two thin by both, one incomplete.
    const S = Date.UTC(2025, 1, 3, 10); // Monday 3 February 2025
    const mixed = await publishOf('weeks-mixed', replayOf([
      [S, 5, 1, 5, 0.5, true],
      [S + 3 * D, 6, -0.5, 5, 1, true],
      [S + 70 * D, 5, 0.25, 7, 0.75, true],
      [S + 100 * D, 5, 1, 4, 1, true],
      [S + 110 * D, 3, 1, 2, 1, true],
      [S + 120 * D, 0, 1, 0, 1, true],
      [S + 130 * D, 6, 1, 6, 1, false],
    ]));
    expect(mixed.s.counts).toEqual({ all: 7, ok: 3, thin: 3, incomplete: 1, thinCurrent: 1, thinShadow: 0, thinBoth: 2 });
    expect(mixed.s.overlap).toMatchObject({ overlapping: 2, maxActive: 2 });
    expect(mixed.added).toBe(
      [
        SENTENCE,
        '',
        'Overlap: 2 of 3 comparable swap moments overlap another one; at most 2 are active in one week.',
        '',
        'Dropped for too little evidence:',
        '',
        '- the current variant has fewer than 5 trades: 1',
        '- the shadow variant has fewer than 5 trades: 0',
        '- both variants have fewer than 5 trades: 2',
        '- the prices end before the window does: 1',
        '',
        'comparable: 3 of 7 swap moments',
        '',
        '',
      ].join('\n'),
    );
    expect(mixed.s.weekly.weeks).toBe(mixed.s.weeks.length);
    expect(mixed.md).toContain(
      `\nVerdict: too little evidence (30 comparable swap moments are needed, 3 were found; 26 weeks are needed, ${mixed.s.weekly.weeks} were found). Weeks in the series: ${mixed.s.weekly.weeks}.\n`,
    );

    // 30 comparable swaps over 26 active weeks: a verdict with its t, and every dropout count zero.
    const MON = Date.UTC(2025, 0, 6);
    const full = await publishOf('weeks-full', replayOf(Array.from({ length: 30 }, (_, i) => [MON + (i % 22) * 7 * D + (i >= 22 ? D : 0) + H, 5, Math.round((Math.sin(i * 1.7) + 0.6) * 100) / 100, 5, 0.2, true] as [number, number, number, number, number, boolean])));
    expect(full.s.counts).toEqual({ all: 30, ok: 30, thin: 0, incomplete: 0, thinCurrent: 0, thinShadow: 0, thinBoth: 0 });
    expect(full.s.weekly.weeks).toBe(26);
    expect(full.s.verdict).not.toBe('insufficient');
    for (const line of [
      `Overlap: 30 of 30 comparable swap moments overlap another one; at most ${full.s.overlap.maxActive} are active in one week.`,
      '- the current variant has fewer than 5 trades: 0',
      '- the shadow variant has fewer than 5 trades: 0',
      '- both variants have fewer than 5 trades: 0',
      '- the prices end before the window does: 0',
      'comparable: 30 of 30 swap moments',
    ]) {
      expect(full.added.split('\n')).toContain(line);
    }
    const said = ({ shadow_better: 'shadow first did better', current_better: 'the current rule did better', no_difference: 'no clear difference' } as Record<string, string>)[full.s.verdict];
    expect(full.md).toContain(`\nVerdict: ${said} (t = ${full.s.weekly.t.toFixed(2)}). Weeks in the series: 26.\n`);
  });

  it('runs the replay when the built cli.js is started through a link to its folder, a link to itself or its real path', () => {
    const build = join(root, 'build');
    const built = spawnSync(process.execPath, [join(process.cwd(), 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--ssr', 'src/replay/cli.ts', '--outDir', build], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 180_000,
    });
    expect(built.status, built.stderr).toBe(0);
    symlinkSync(build, join(root, 'build-link'));
    mkdirSync(join(root, 'file-link'));
    symlinkSync(join(build, 'cli.js'), join(root, 'file-link', 'replay.js'));
    const prices = folder('built-prices', three(310, 40));
    const starts = { folderLink: join(root, 'build-link', 'cli.js'), fileLink: join(root, 'file-link', 'replay.js'), realPath: join(build, 'cli.js') };
    for (const [name, script] of Object.entries(starts)) {
      const out = join(root, `built-out-${name}`);
      const r = spawnSync(process.execPath, [script, prices, out, ...LAB_ARGS], { encoding: 'utf8', timeout: 120_000 });
      expect(r.status, name).toBe(0);
      expect(r.stdout, name).toMatch(/^\d+ swaps, verdict \w+\. Wrote result\.json and report\.md to the output folder$/m);
      expect(r.stderr, name).not.toMatch(/^Error:/m);
      expect(readdirSync(out).sort(), name).toEqual(['report.md', 'result.json']);
      const json = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));
      expect(json.period.clocks, name).toBeGreaterThan(0);
      expect(Date.parse(json.period.to) - Date.parse(json.period.from), name).toBeGreaterThan(0);
      expect(readFileSync(join(out, 'report.md'), 'utf8'), name).toContain(`## Protocol version ${PROTOCOL.version}`);
    }
  }, 600_000);

  it('knows its own module behind links and with the .js left off, and never throws', () => {
    const dir = join(root, 'entry');
    mkdirSync(dir);
    writeFileSync(join(dir, 'mod.js'), '');
    writeFileSync(join(dir, 'other.js'), '');
    symlinkSync(dir, join(root, 'entry-link'));
    symlinkSync(join(dir, 'mod.js'), join(root, 'mod-link.js'));
    const url = pathToFileURL(join(dir, 'mod.js')).href;
    expect(isEntryPoint(undefined, url, join(root, 'entry-link', 'mod.js'))).toBe(true);
    expect(isEntryPoint(undefined, url, join(root, 'mod-link.js'))).toBe(true);
    expect(isEntryPoint(undefined, url, join(dir, 'mod'))).toBe(true);
    expect(isEntryPoint(undefined, url, join(dir, 'other.js'))).toBe(false);
    expect(isEntryPoint(undefined, url, join(dir, 'missing.js'))).toBe(false);
    expect(isEntryPoint(undefined, url, undefined)).toBe(false);
    expect(isEntryPoint(undefined, 'not a url', join(dir, 'mod.js'))).toBe(false);
    expect(isEntryPoint(true, url, join(dir, 'missing.js'))).toBe(true);
    expect(isEntryPoint(false, url, join(dir, 'mod.js'))).toBe(false);
  });
});

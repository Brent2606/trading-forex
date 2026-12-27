import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LAB_CUTOFF_T } from '../src/core/labCutoff';

/**
 * The date lock on research (research/README.md, "The final test's prices"): from T on nothing brings prices into the
 * research folder, and no experiment has a network. The real Python and shell files run here in a temporary folder at a
 * chosen time, with invented prices, an invented bot, and a docker that only writes down how it was called.
 */
const HOUR = 3_600_000;
const T = LAB_CUTOFF_T;
const RESEARCH = resolve('research');
const OLD = `time,open,high,low,close\n${(T - 48 * HOUR) / 1000},1.1,1.1,1.1,1.1\n`;

let dir: string;
let server: Server;
let asked: string[];
let real: boolean;

const file = (path: string, text: string) => {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return full;
};
const read = (path: string) => readFileSync(join(dir, path), 'utf8');

function run(cmd: string, args: string[], cwd = dir): Promise<{ code: number | null; out: string }> {
  const env = {
    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
    RESEARCH_DIR: join(dir, 'work'),
    BOT_DATA: join(dir, 'data'),
    BOT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    DOCKER_LOG: join(dir, 'docker.log'),
    PYTHONDONTWRITEBYTECODE: '1',
  };
  return new Promise((done, fail) => {
    const p = spawn(cmd, args, { env, cwd });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', fail);
    p.on('close', (code) => done({ code, out }));
  });
}
/**
 * Python at the time `at` (ms) with the real research files importable. The libraries of the research image are not
 * needed for anything tested here: empty stand-ins, which fail at their first real use.
 */
const python = (at: number, code: string) =>
  run('python3', ['-c', `import sys, json, time, types\ntime.time = lambda: ${at / 1000}\nfor m in ('numpy', 'pandas'): sys.modules[m] = types.ModuleType(m)\nsys.path.insert(0, ${JSON.stringify(RESEARCH)})\n${code}`]);
const ok = async (at: number, code: string) => {
  const r = await python(at, code);
  expect(r).toMatchObject({ code: 0 });
  return r.out.trim();
};

/** Every `docker run` so far: the options before the image name, and the command after it. */
const started = () =>
  (existsSync(join(dir, 'docker.log')) ? read('docker.log').split('\n---\n') : [])
    .map((c) => c.split('\n'))
    .filter((c) => c[0] === 'run')
    .map((c) => ({ options: c.slice(1, c.indexOf('neonfx-research')), command: c.slice(c.indexOf('neonfx-research') + 1).join(' ') }));
const expectShut = ({ options }: { options: string[] }) => {
  expect(options.filter((o) => /^--net/.test(o))).toEqual(['--network']);
  expect(options[options.indexOf('--network') + 1]).toBe('none');
  expect(options.filter((o) => /^(-v|--volume|--mount)/.test(o))).toEqual(['-v']);
  expect(options[options.indexOf('-v') + 1]).toBe(`${join(dir, 'work')}:/work`);
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'neonfx-cutoff-'));
  mkdirSync(join(dir, 'work', 'queue'), { recursive: true });
  file('data/neonfx-token.txt', 'invented\n');
  // One write per call: the two lanes call it at the same moment.
  chmodSync(file('bin/docker', '#!/bin/sh\ncall=$(printf \'%s\\n\' "$@" ---)\nprintf \'%s\\n\' "$call" >> "$DOCKER_LOG"\n'), 0o755);
  file('work/live/hourly/EURUSD_H1.csv', OLD);
  asked = [];
  real = true;
  const bars = [-3, -2, -1].map((h) => [T + h * HOUR, 1.2, 1.3, 1.1, 1.25, 1]);
  await new Promise<void>((done) => {
    server = createServer((q, res) => {
      asked.push(q.url!);
      res.end(JSON.stringify({ real, label: 'invented', candles: { EURUSD: { H1: bars } } }));
    }).listen(0, '127.0.0.1', done);
  });
});
afterEach(async () => {
  await new Promise((done) => server.close(done));
  rmSync(dir, { recursive: true, force: true });
});

describe('research date lock: nothing brings in prices from T on', () => {
  it('closes at the T of the lab, to the second', async () => {
    expect(Number(await ok(T, 'import cutoff; print(cutoff.CUTOFF_T)')) * 1000).toBe(T);
    expect(await ok(T - 1000, 'import cutoff; print(cutoff.prices_closed())')).toBe('False');
    expect(await ok(T, 'import cutoff; print(cutoff.prices_closed())')).toBe('True');
    expect(await ok(T + 9000 * HOUR, 'import cutoff; print(cutoff.prices_closed())')).toBe('True');
  });

  it('files the newest hours of the bot until T, as before', async () => {
    const s = JSON.parse(await ok(T - 1000, 'import runner; print(json.dumps(runner.archive_bars()))'));
    expect(s).toMatchObject({ pairs: 1, bars: 3, to: (T - 2 * HOUR) / 1000 });
    expect(asked).toEqual(['/api/market']);
    expect(read('work/live/hourly/EURUSD_H1.csv').trim().split(/\r?\n/)).toEqual([...OLD.trim().split('\n').slice(0, 1), `${(T - 48 * HOUR) / 1000},1.1,1.1,1.1,1.1`, ...[3, 2].map((h) => `${(T - h * HOUR) / 1000},1.2,1.3,1.1,1.25`)]);
  });

  it('files no simulated prices, as before', async () => {
    real = false;
    expect(await ok(T - 1000, 'import runner; print(runner.archive_bars())')).toBe('None');
    expect([asked, read('work/live/hourly/EURUSD_H1.csv')]).toEqual([['/api/market'], OLD]);
  });

  it('stops asking at T while it keeps running: both lanes go on, the filed hours and their summary stay', async () => {
    // One process, as on the server: a round the day before T, at T, and on the two days after the market has opened again.
    const at = [T - 24 * HOUR, T, T + 72 * HOUR, T + 96 * HOUR];
    const seen = JSON.parse(await ok(at[0], `
import datetime, pathlib, runner
at, rounds = ${JSON.stringify(at.map((ms) => ms / 1000))}, []
class Clock:
    now = staticmethod(lambda tz: datetime.datetime.fromtimestamp(time.time(), tz))
class Stop(Exception): pass
def sleep(_):
    for lane in runner.LANES.values():
        if lane: lane['proc'].wait()
    rounds.append([sum(c.startswith('run\\n') for c in open('docker.log').read().split('---\\n')), {str(p): p.read_bytes().hex() for p in pathlib.Path('work/live').rglob('*') if p.is_file()}, json.load(open('data/research.json'))['archive']])
    if len(rounds) == len(at): raise Stop()
    time.time = lambda: at[len(rounds)]
runner.datetime, runner.time.sleep = Clock, sleep
try: runner.main()
except Stop: print(json.dumps(rounds))`)) as [number, Record<string, string>, { bars: number }][];
    expect(asked).toEqual(['/api/market']);
    expect(seen[0][2].bars).toBe(3);
    expect(Object.keys(seen[0][1])).toEqual(['work/live/hourly/EURUSD_H1.csv']);
    for (const [, hours, summary] of seen) expect([hours, summary]).toEqual([seen[0][1], seen[0][2]]);
    const late = started().slice(seen[0][0]);
    late.forEach(expectShut);
    expect(late.map((c) => c.options[c.options.indexOf('--name') + 1]).sort()).toEqual([...Array(3).fill('neonfx-research-deep'), ...Array(3).fill('neonfx-research-search')]);
  });

  it('files nothing from an answer that comes in from T on', async () => {
    const out = await ok(T - 1000, `
import runner
load = json.load
def late(f):
    time.time = lambda: ${T / 1000}
    return load(f)
runner.json.load = late
print(runner.archive_bars())`);
    expect([out, asked, read('work/live/hourly/EURUSD_H1.csv')]).toEqual(['None', ['/api/market'], OLD]);
  });

  it('downloads no daily prices from T on, and does until then', async () => {
    // An answer with one bar for every request, or no network at all.
    const fetch = (at: number, pairs: string[], network: boolean, more = '') => python(at, `
import common, io
asked = []
def urlopen(rq, timeout):
    asked.append(rq.full_url)
    if not ${network ? 'True' : 'False'}: raise OSError('no network')
    return io.StringIO(json.dumps({'chart': {'result': [{'timestamp': [1], 'indicators': {'quote': [dict.fromkeys(('open', 'high', 'low', 'close'), [9])]}}]}}))
common.urllib.request.urlopen = urlopen
common.time.sleep = lambda _: None
common.pd.Timestamp = lambda **k: types.SimpleNamespace(timestamp=lambda: (k['year'] - 1970) * 31556952)
common.pd.DataFrame = dict
${more}
try: common.fetch_daily('work/daily', ${JSON.stringify(pairs)})
finally: print(len(asked), *asked[:1])`);
    const kept = (pair: string) => `${pair}: nothing downloaded, the existing file is used\n`;
    for (const pair of ['EURUSD', 'GBPUSD']) file(`work/daily/${pair}_D1.csv`, OLD);
    expect(await fetch(T, ['EURUSD', 'GBPUSD'], true)).toEqual({ code: 0, out: `${kept('EURUSD')}${kept('GBPUSD')}0\n` });
    // A download that is under way at T asks nothing more and drops what it has of that pair.
    const during = await fetch(T - 1000, ['EURUSD', 'GBPUSD'], true, `common.time.sleep = lambda _: setattr(time, 'time', lambda: ${T / 1000})`);
    expect(during).toMatchObject({ code: 0, out: expect.stringMatching(/^EURUSD: nothing .*\nGBPUSD: nothing .*\n1 https:/) });
    // Until T it asks for every piece and writes the pair; without a network it goes on with the file it has.
    const whole = await fetch(T - 1000, ['EURUSD'], true, `
class Bars:
    iloc = [0, 1]
    def __init__(self, n): self.n = n
    def __getattr__(self, _): return lambda *a, **k: self
    def __getitem__(self, _): return self
    def __gt__(self, _): return self
    def __len__(self): return self.n
    def to_csv(self, path, index): print('writes', path, self.n); sys.exit(0)
common.pd.concat = lambda parts: Bars(len(parts))`);
    expect(whole).toMatchObject({ code: 0, out: expect.stringMatching(/^writes work\/daily\/EURUSD_D1\.csv 7\n7 https:/) });
    const before = await fetch(T - 1000, ['EURUSD'], false);
    expect(before).toMatchObject({ code: 0, out: expect.stringContaining(`${kept('EURUSD')}7 https://query1.finance.yahoo.com/v8/finance/chart/EURUSD=X`) });
    // A pair without a file stops the script: never a result over fewer pairs than it names.
    for (const at of [T - 1000, T]) {
      const missing = await fetch(at, ['EURUSD', 'USDJPY'], false);
      expect(missing).toMatchObject({ code: 1, out: expect.stringContaining('USDJPY: no daily prices in work/daily and nothing downloaded: stopping') });
    }
    expect(readdirSync(join(dir, 'work/daily')).sort()).toEqual(['EURUSD_D1.csv', 'GBPUSD_D1.csv']);
    for (const pair of ['EURUSD', 'GBPUSD']) expect(read(`work/daily/${pair}_D1.csv`)).toBe(OLD);
  });

  it.each([
    ['carry_daily', "m.fetch_rates('work/rates')", 'policy_rates.csv', 'policy rates'],
    ['fx_styles', "m.load_cpi('work/rates')", 'consumer_prices.csv', 'consumer prices'],
  ])('%s uses its old file when there is no network, and fails without one', async (name, call, csv, label) => {
    const code = `
import ${name} as m
def urlopen(rq, timeout): raise OSError('no network')
m.urllib.request.urlopen = urlopen
def used(path, **k): print('reads', path); sys.exit(0)
m.pd.read_csv = used
${call}`;
    mkdirSync(join(dir, 'work/rates'), { recursive: true });
    for (const at of [T - 1000, T]) expect((await python(at, code)).code).toBe(1);
    file(`work/rates/${csv}`, 'old');
    for (const at of [T - 1000, T]) expect(await ok(at, code)).toContain(`${label}: no network; the existing file is used`);
    expect(read(`work/rates/${csv}`)).toBe('old');
  });

  it.each(['icm_import', 'icm_import_markets'])('%s takes in no broker export from T on, and does until then', async (name) => {
    const code = `import ${name} as m\ndef seen(_): sys.exit('reads the export')\nm.read_meta = seen\nm.main('raw', 'out')`;
    expect(await python(T - 1000, code)).toEqual({ code: 1, out: 'reads the export\n' });
    const late = await python(T, code);
    expect(late.code).toBe(1);
    expect(late.out).toBe("The lab's final test is running: no new prices in this folder until its outcome is on record (README.md).\n");
    expect(existsSync(join(dir, 'out'))).toBe(false);
  });
});

describe('research date lock: no experiment has a network', () => {
  const candidate = JSON.stringify({ core: [['x']], scope: 'EURUSD', dir: 1, side: 'both' }) + '\n';

  it('holds for everything the runner starts, in either lane', async () => {
    const deep = () => ok(T - HOUR, 'import runner; runner.next_deep()["proc"].wait()');
    await ok(T - HOUR, 'import runner; runner.next_search()["proc"].wait()');
    file('work/queue/010.json', JSON.stringify({ id: 'job', script: 'x.py', args: 'icm', env: { A: '1' } }));
    await deep();
    rmSync(join(dir, 'work/queue/010.json'));
    file('work/search-state-candidates.jsonl', candidate);
    await deep();
    rmSync(join(dir, 'work/search-state-candidates.jsonl'));
    await deep();
    file('work/calib/placebo-1.json', '{"done": true}');
    file('work/calib/placebo-1-candidates.jsonl', candidate);
    await deep();
    const calls = started();
    expect(calls.map((c) => [/\S+\.py/.exec(c.command)?.[0], c.command.includes('--refine'), c.command.includes('--placebo')])).toEqual([
      ['search.py', false, false],
      ['x.py', false, false],
      ['search.py', true, false],
      ['search.py', false, true],
      ['search.py', true, true],
    ]);
    calls.forEach(expectShut);
  });

  it('holds for a run by hand', async () => {
    const script = readFileSync(join(RESEARCH, 'run.sh'), 'utf8').replaceAll('/opt/neonfx-research', join(dir, 'work'));
    expect((await run('sh', [file('run.sh', script), 'test', 'x.py', 'daily'])).code).toBe(0);
    const calls = started();
    expect(calls).toHaveLength(1);
    expectShut(calls[0]);
    expect(calls[0].command).toBe('sh -c python -u x.py daily && echo ==DONE');
  });

  it('holds for every docker run in the scripts and the README of this folder', () => {
    const runs = readdirSync(RESEARCH, { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.(sh|md)$/.test(f))
      .flatMap((f) => readFileSync(join(RESEARCH, f), 'utf8').replaceAll('\\\n', ' ').split('docker run ').slice(1).map((c) => [f, c.split(' neonfx-research ')[0]]));
    expect(new Set(runs.map(([f]) => f))).toEqual(new Set(['README.md', 'cheap_icm.sh', 'markets_icm.sh', 'run.sh']));
    for (const [f, options] of runs) expect(`${f}: ${options}`).toMatch(/ --network none( |$)/);
    // A log that ends with ==DONE belongs to a script that succeeded.
    for (const f of ['run.sh', 'markets_icm.sh']) expect(readFileSync(join(RESEARCH, f), 'utf8').match(/.{3}echo ==DONE/g)).toEqual(['&& echo ==DONE']);
  });

  it('knows every program here that downloads something, so that a new one is noticed', () => {
    const programs = readdirSync(RESEARCH, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(py|sh|ts|mjs|js)$/.test(f));
    const loads = programs.filter((f) => /urllib|requests|http|socket|curl |wget |fetch\(/.test(readFileSync(join(RESEARCH, f), 'utf8')));
    // carry_daily and fx_styles download interest rates and inflation (stats.bis.org), no prices.
    expect(loads.sort()).toEqual(['carry_daily.py', 'common.py', 'fx_styles.py', 'runner.py']);
    for (const f of ['carry_daily.py', 'fx_styles.py']) expect(readFileSync(join(RESEARCH, f), 'utf8').match(/https?:\/\/[^/']+/g)).toEqual(['https://stats.bis.org']);
  });
});

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isEntryPoint, main } from '../scripts/cycle/cli';
import { renderCycle } from '../scripts/cycle/report';
import { resultRecord, runCycle } from '../scripts/cycle/run';
import { parseMemory, serializeRecord } from '../src/memory/store';
import type { Memory } from '../src/memory/types';
import { main as memoryMain } from '../src/memory/cli';
import { candles, donchian, hashOf, marketHours, pair, planMemory, prices, utc } from './cycleFixtures';

/** The command of one learning-cycle round: invented prices from fixed seeds, in a temporary folder of this test. */

const dir = mkdtempSync(join(tmpdir(), 'nfx-cycle-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const at = (name: string) => join(dir, name);

const HOURS = marketHours(utc('2010-01-01'), utc('2012-01-01'));
const bars = candles(HOURS, { seed: 11, start: 1.3 });
const bytes = prices([pair('EURUSD', bars)]);
const genomes = [donchian(5), donchian(20)];
const memory = planMemory(genomes, { sha: hashOf(bytes) });
const textOf = (m: Memory) => m.records.map((r) => `${serializeRecord(r)}\n`).join('');

beforeAll(() => {
  writeFileSync(at('memory.jsonl'), textOf(memory));
  writeFileSync(at('prices.json'), bytes);
});

function run(...argv: string[]) {
  let out = '';
  let err = '';
  const code = main(argv, { stdout: (s) => (out += s), stderr: (s) => (err += s) });
  return { code, out, err };
}
const refused = (err: string) => ({ code: 1, out: '', err: `${err}\n` });

describe('learning cycle command', () => {
  it('show prints exactly the report of the run', () => {
    const result = runCycle(memory, 't-cycle', bytes);
    if (!result.ok) throw new Error(result.code);
    expect(run('show', at('memory.jsonl'), 't-cycle', at('prices.json'))).toEqual({ code: 0, out: `${renderCycle(result)}\n`, err: '' });
    expect(renderCycle(result)).toContain('- prices: invented; this result says nothing about a real market');
  });

  it('record prints one line that the memory command accepts, after which the test has its result', async () => {
    const result = runCycle(memory, 't-cycle', bytes);
    if (!result.ok) throw new Error(result.code);
    const made = resultRecord(memory, result, 'r-cycle', '2020-01-10');
    if (!made.ok) throw new Error(made.code);
    const r = run('record', at('memory.jsonl'), 't-cycle', at('prices.json'), 'r-cycle', '2020-01-10');
    expect(r).toEqual({ code: 0, out: `${serializeRecord(made.record)}\n`, err: '' });
    writeFileSync(at('copy.jsonl'), textOf(memory));
    writeFileSync(at('record.json'), r.out);
    expect(await memoryMain(['add', at('copy.jsonl'), at('record.json')], { stdout: () => undefined, stderr: () => undefined })).toBe(0);
    const again = parseMemory(readFileSync(at('copy.jsonl'), 'utf8'));
    expect(again.ok && again.memory.resultByTest.has('t-cycle')).toBe(true);
    expect(run('show', at('copy.jsonl'), 't-cycle', at('prices.json'))).toEqual(refused('refused: test-has-result'));
  });

  it('refuses a plan on real prices before it opens the price file', () => {
    writeFileSync(at('real.jsonl'), textOf(planMemory(genomes, { sha: hashOf(bytes), synthetic: false })));
    const locked = refused('refused: real prices are locked, this command runs invented prices only');
    expect(run('show', at('real.jsonl'), 't-cycle', at('no-such-file'))).toEqual(locked);
    expect(run('record', at('real.jsonl'), 't-cycle', at('no-such-file'), 'r-cycle', '2020-01-10')).toEqual(locked);
  });

  it('refuses an invented plan on a price file that says it is real', () => {
    const real = prices([pair('EURUSD', bars)], false);
    writeFileSync(at('real.json'), real);
    writeFileSync(at('mixed.jsonl'), textOf(planMemory(genomes, { sha: hashOf(real) })));
    expect(run('show', at('mixed.jsonl'), 't-cycle', at('real.json'))).toEqual(refused('refused: input-kind'));
  });

  it('passes on the refusals of the run and of the result record as fixed codes', () => {
    writeFileSync(at('other.json'), prices([pair('EURUSD', bars, { spreadPips: 2 })]));
    expect(run('show', at('memory.jsonl'), 't-cycle', at('other.json'))).toEqual(refused('refused: input-hash'));
    expect(run('show', at('memory.jsonl'), 't-nothing', at('prices.json'))).toEqual(refused('refused: test-unknown'));
    expect(run('show', at('memory.jsonl'), memory.records[0].id, at('prices.json'))).toEqual(refused('refused: test-unknown'));
    for (const [id, date] of [['t-cycle', '2020-01-10'], ['r-cycle', '2019-01-01'], ['r-cycle', 'today']]) {
      expect(run('record', at('memory.jsonl'), 't-cycle', at('prices.json'), id, date)).toEqual(refused('refused: result-invalid'));
    }
  });

  it('reads only regular files within their limit, and never prints a path or content', () => {
    mkdirSync(at('folder'));
    symlinkSync(at('memory.jsonl'), at('link.jsonl'));
    symlinkSync(at('prices.json'), at('link.json'));
    writeFileSync(at('huge.jsonl'), '');
    truncateSync(at('huge.jsonl'), 32 * 1024 * 1024 + 1);
    writeFileSync(at('latin.jsonl'), Buffer.from([0x7b, 0xff, 0x7d]));
    // A named pipe without a writer: opened without waiting, then refused because it is no regular file.
    execFileSync('mkfifo', [at('pipe')]);
    for (const f of ['none', 'folder', 'pipe', 'link.jsonl', 'huge.jsonl', 'latin.jsonl']) expect(run('show', at(f), 't-cycle', at('prices.json'))).toEqual(refused('cannot read the memory file'));
    for (const f of ['none', 'folder', 'pipe', 'link.json']) expect(run('show', at('memory.jsonl'), 't-cycle', at(f))).toEqual(refused('cannot read the price file'));
    writeFileSync(at('broken.jsonl'), `${textOf(memory)}{"secret-marker":1\n`);
    const broken = run('show', at('broken.jsonl'), 't-cycle', at('prices.json'));
    expect([broken.code, broken.out, broken.err]).toEqual([1, '', `line ${memory.records.length + 1}: not-json\n`]);
  });

  it('writes no file and changes neither input', () => {
    const before = readdirSync(dir).sort();
    const stamp = () => ['memory.jsonl', 'prices.json'].map((f) => [hashOf(readFileSync(at(f))), statSync(at(f)).mtimeMs]);
    const was = stamp();
    run('show', at('memory.jsonl'), 't-cycle', at('prices.json'));
    run('record', at('memory.jsonl'), 't-cycle', at('prices.json'), 'r-cycle', '2020-01-10');
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(stamp()).toEqual(was);
  });

  it('prints its usage with exit code 2 for anything else', () => {
    for (const argv of [[], ['help'], ['constructor', 'a', 'b', 'c'], ['show', 'a', 'b'], ['record', 'a', 'b', 'c', 'd'], ['show', 'a', 'b', 'c', 'd']]) {
      const r = run(...argv);
      expect([r.code, r.out, r.err.startsWith('Usage:\n')]).toEqual([2, '', true]);
    }
  });

  it('starts itself only as the program Node was started with', () => {
    writeFileSync(at('cli.js'), '');
    const url = pathToFileURL(at('cli.js')).href;
    expect([isEntryPoint(true, url, undefined), isEntryPoint(false, url, at('cli.js'))]).toEqual([true, false]);
    expect([isEntryPoint(undefined, url, at('cli.js')), isEntryPoint(undefined, url, at('cli')), isEntryPoint(undefined, url, at('prices.json')), isEntryPoint(undefined, url, undefined)]).toEqual([true, true, false, false]);
  });
});

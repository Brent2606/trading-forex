import { execFileSync, spawnSync } from 'node:child_process';
import { constants, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isEntryPoint, main } from '../scripts/cycle/cli';
import { renderCycle } from '../scripts/cycle/report';
import { resultRecord, runCycle, type CycleResult } from '../scripts/cycle/run';
import { MAX_PRICE_FILE_BYTES } from '../scripts/holdout/protocol';
import type { Candle } from '../src/core/candles';
import { genomeFingerprint } from '../src/memory/fingerprint';
import { main as memoryMain } from '../src/memory/cli';
import { parseMemory, serializeRecord } from '../src/memory/store';
import type { MemoryError, MemoryRecord } from '../src/memory/types';
import { candles, donchian, hashOf, marketHours, pair, planMemory, prices, testRecord, utc } from './cycleFixtures';

/**
 * W-19B: the learning-cycle command, on invented prices only. Every price here is invented from a fixed seed over
 * fixed UTC hours; nothing reads the host clock, the network or real data.
 *
 * The fs spy records every path opened or read whole, refuses to open a named pipe without O_NONBLOCK (a blocking
 * open would hang the suite), and, when enabled, takes over the writes to descriptors 1 and 2 following a plan.
 */
type WriteStep = number | 'zero' | 'throw';
const spy = vi.hoisted(() => ({
  opens: [] as string[],
  flags: [] as unknown[],
  reads: [] as string[],
  blockingFifo: false,
  intercept: false,
  plan: { 1: [] as (number | 'zero' | 'throw')[], 2: [] as (number | 'zero' | 'throw')[] } as Record<number, (number | 'zero' | 'throw')[]>,
  /** The step used once the plan is used up: 'all' writes everything asked. */
  rest: { 1: 'all', 2: 'all' } as Record<number, number | 'all' | 'zero' | 'throw'>,
  written: { 1: [] as Buffer[], 2: [] as Buffer[] } as Record<number, Buffer[]>,
  calls: 0,
  zeroWrites: 0,
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const openSync = ((...a: Parameters<typeof fs.openSync>) => {
    spy.opens.push(String(a[0]));
    spy.flags.push(a[1]);
    const flags = a[1];
    const blocking = typeof flags !== 'number' || (flags & fs.constants.O_NONBLOCK) === 0;
    if (blocking && fs.lstatSync(a[0], { throwIfNoEntry: false })?.isFIFO()) {
      spy.blockingFifo = true;
      throw Object.assign(new Error('blocking open of a named pipe refused by the test'), { code: 'EAGAIN' });
    }
    return fs.openSync(...a);
  }) as typeof fs.openSync;
  const readFileSync = ((...a: Parameters<typeof fs.readFileSync>) => {
    spy.reads.push(String(a[0]));
    return (fs.readFileSync as (...b: unknown[]) => unknown)(...a);
  }) as typeof fs.readFileSync;
  const writeSync = ((...a: unknown[]) => {
    const fd = a[0];
    if (!spy.intercept || (fd !== 1 && fd !== 2)) return (fs.writeSync as (...b: unknown[]) => number)(...a);
    spy.calls++;
    // The command writes a Buffer with offset and length.
    const buf = a[1] as Uint8Array;
    const offset = typeof a[2] === 'number' ? a[2] : 0;
    const length = typeof a[3] === 'number' ? a[3] : buf.length - offset;
    const step = spy.plan[fd].length > 0 ? spy.plan[fd].shift()! : spy.rest[fd];
    if (step === 'throw') throw Object.assign(new Error(`EIO: i/o error, write ${'qx9secret'}`), { code: 'EIO' });
    if (step === 'zero') {
      // Bounded, so a command that keeps retrying a write without progress fails instead of hanging.
      if (++spy.zeroWrites > 100) throw new Error('retried a zero-byte write too often');
      return 0;
    }
    const n = step === 'all' ? length : Math.min(step, length);
    spy.written[fd].push(Buffer.from(buf.subarray(offset, offset + n)));
    return n;
  }) as typeof fs.writeSync;
  const mocked = { ...fs, openSync, readFileSync, writeSync };
  return { ...mocked, default: mocked };
});

/** A marker that must never reach stdout or stderr: it is in the folder and file names and in rejected input. */
const MARKER = 'qx7marker';
const SECRET = 'qx9secret';
const MAX = 32 * 1024 * 1024;
const root = mkdtempSync(join(tmpdir(), `cycle-cli-${MARKER}-`));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let fileCount = 0;
const path = (name: string) => join(root, `${MARKER}-${++fileCount}-${name}`);
const put = (name: string, data: string | Uint8Array) => {
  const p = path(name);
  writeFileSync(p, data);
  return p;
};

function resetSpy() {
  spy.opens.length = 0;
  spy.flags.length = 0;
  spy.reads.length = 0;
  spy.blockingFifo = false;
  spy.intercept = false;
  spy.plan = { 1: [], 2: [] };
  spy.rest = { 1: 'all', 2: 'all' };
  spy.written = { 1: [], 2: [] };
  spy.calls = 0;
  spy.zeroWrites = 0;
}
beforeEach(resetSpy);
afterEach(() => {
  resetSpy();
  vi.restoreAllMocks();
});

function expectPrivate(text: string) {
  expect(text).not.toContain(MARKER);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain(root);
  expect(text).not.toContain(tmpdir());
  expect(text).not.toMatch(/EIO|ENOENT|ELOOP|Error:|\n\s+at /);
}

/** Runs the command with capturing callbacks: its exit code and both streams, checked for private data. */
function run(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(args, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) });
  expectPrivate(err.join(''));
  expect(out.join('')).not.toContain(root);
  return { code, out: out.join(''), err: err.join('') };
}

/** Runs the command with its default output, the writes to descriptors 1 and 2 taken over by the spy. */
function runDefault(args: string[], plan: { 1?: WriteStep[]; 2?: WriteStep[] } = {}, rest: { 1?: number | 'all' | 'zero' | 'throw'; 2?: number | 'all' | 'zero' | 'throw' } = {}) {
  spy.intercept = true;
  spy.plan = { 1: [...(plan[1] ?? [])], 2: [...(plan[2] ?? [])] };
  spy.rest = { 1: rest[1] ?? 'all', 2: rest[2] ?? 'all' };
  spy.written = { 1: [], 2: [] };
  spy.calls = 0;
  spy.zeroWrites = 0;
  let code: number;
  try {
    code = main(args);
  } finally {
    spy.intercept = false;
  }
  const out = Buffer.concat(spy.written[1]);
  const err = Buffer.concat(spy.written[2]);
  expectPrivate(err.toString('utf8'));
  return { code, out, err };
}

const memoryText = (records: readonly MemoryRecord[]) => records.map((r) => serializeRecord(r) + '\n').join('');
const errorLine = (e: MemoryError) => `line ${e.line}: ${e.code}${e.field === undefined ? '' : ` (${e.field})`}\n`;
const ok = (r: ReturnType<typeof runCycle>): CycleResult => {
  if (!r.ok) throw new Error(`refused: ${r.code}`);
  return r;
};
const LOCKED = 'refused: real prices are locked, this command runs invented prices only\n';

// Invented prices: every market hour of 2010 and 2011, split 2011-01-01.
const HOURS = marketHours(utc('2010-01-01'), utc('2012-01-01'));
const EUR = candles(HOURS, { seed: 11, start: 1.3 });
const G = [donchian(5), donchian(20)];
const BYTES = prices([pair('EURUSD', EUR)]);
const MEMORY = planMemory(G, { sha: hashOf(BYTES) });
const TEXT = memoryText(MEMORY.records);
const RESULT = ok(runCycle(MEMORY, 't-cycle', BYTES));
const SHOW = renderCycle(RESULT);
const made = resultRecord(MEMORY, RESULT, 'r-cycle', '2020-01-10');
if (!made.ok) throw new Error('fixture: no result record');
const RECORD = serializeRecord(made.record) + '\n';

// Flat invented prices under a market label with € and ¥: no trades, so the note of the result holds dashes too.
const FLAT: Candle[] = HOURS.map((t) => ({ t, o: 1.2, h: 1.2, l: 1.2, c: 1.2, v: 1 }));
const FLAT_BYTES = prices([pair('EURUSD', FLAT)]);
const MB_MEMORY = planMemory(G, { sha: hashOf(FLAT_BYTES), market: 'fx invented € ¥' });
const MB_TEXT = memoryText(MB_MEMORY.records);
const MB_RESULT = ok(runCycle(MB_MEMORY, 't-cycle', FLAT_BYTES));
const MB_SHOW = renderCycle(MB_RESULT);
const mbMade = resultRecord(MB_MEMORY, MB_RESULT, 'r-cycle', '2020-01-10');
if (!mbMade.ok) throw new Error('fixture: no result record');
const MB_RECORD = serializeRecord(mbMade.record) + '\n';

/** A folder of its own with the memory and the price file. */
function inputs(text: string | Uint8Array = TEXT, bytes: Uint8Array = BYTES) {
  const dir = path('inputs');
  mkdirSync(dir);
  const memory = join(dir, 'memory.jsonl');
  const priceFile = join(dir, 'prices.json');
  writeFileSync(memory, text);
  writeFileSync(priceFile, bytes);
  return { dir, memory, priceFile };
}

describe('cycle command: success', () => {
  it('show prints exactly the report of runCycle, its final newline included, and nothing else', () => {
    const f = inputs();
    expect(SHOW).toContain('- prices: invented; this result says nothing about a real market');
    expect(SHOW.endsWith('\n')).toBe(true);
    expect(run('show', f.memory, 't-cycle', f.priceFile)).toEqual({ code: 0, out: SHOW, err: '' });
  });

  it('record prints the one result line, the memory add command accepts it, and then the test has a result', async () => {
    const f = inputs();
    expect(RECORD.split('\n')).toHaveLength(2);
    expect(run('record', f.memory, 't-cycle', f.priceFile, 'r-cycle', '2020-01-10')).toEqual({ code: 0, out: RECORD, err: '' });
    const copy = path('copy.jsonl');
    copyFileSync(f.memory, copy);
    const recordFile = put('record.json', RECORD);
    const out: string[] = [];
    const err: string[] = [];
    expect(await memoryMain(['add', copy, recordFile], { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) })).toBe(0);
    expect([out.join(''), err.join('')]).toEqual(['added r-cycle\n', '']);
    const after = readFileSync(copy, 'utf8');
    expect(after).toBe(TEXT + RECORD);
    const parsed = parseMemory(after);
    expect(parsed.ok && parsed.memory.resultByTest.get('t-cycle')).toBe('r-cycle');
    for (const args of [['show', copy, 't-cycle', f.priceFile], ['record', copy, 't-cycle', f.priceFile, 'r-other', '2020-01-11']]) {
      expect(run(...args)).toEqual({ code: 1, out: '', err: 'refused: test-has-result\n' });
    }
    // A missing price file is the answer before the plan checks of runCycle.
    const missing = path('missing.json');
    expect(run('show', copy, 't-cycle', missing)).toEqual({ code: 1, out: '', err: 'cannot read the price file\n' });
    expect(run('record', copy, 't-cycle', missing, 'r-other', '2020-01-11')).toEqual({ code: 1, out: '', err: 'cannot read the price file\n' });
  });
});

describe('cycle command: the lock on real prices', () => {
  it('refuses a plan on real data in both commands before any price file is opened, also when it is absent', () => {
    const real = prices([pair('EURUSD', EUR)], false);
    const memory = planMemory(G, { sha: hashOf(real), synthetic: false });
    // Without the lock this plan and file would run: the refusal below comes from the command alone.
    expect(runCycle(memory, 't-cycle', real).ok).toBe(true);
    const f = inputs(memoryText(memory.records), real);
    const missing = path('missing.json');
    for (const priceFile of [f.priceFile, missing]) {
      for (const args of [['show', f.memory, 't-cycle', priceFile], ['record', f.memory, 't-cycle', priceFile, 'r-cycle', '2020-01-10']]) {
        spy.opens.length = 0;
        spy.reads.length = 0;
        expect(run(...args)).toEqual({ code: 1, out: '', err: LOCKED });
        expect(spy.opens).toEqual([f.memory]);
        expect(spy.reads).toEqual([]);
      }
    }
  });
});

describe('cycle command: canonical memory only', () => {
  it('refuses a parseable memory that differs from the lines add writes, before the price file is opened', () => {
    const plain = '"synthetic":true';
    expect(TEXT.split(plain)).toHaveLength(2);
    const variants = [
      TEXT.replace(plain, '"synthetic":false,"synthetic":true'),
      TEXT.replace(plain, '"synthetic":false,"synth\\u0065tic":true'),
      TEXT.replace('"data":', '"data":{"synthetic":false,"source":"real","from":"2010-01-01","to":"2011-12-31","unseen":false},"data":'),
      TEXT.replace('{"kind":"test"', '{ "kind": "test"'),
    ];
    for (const text of variants) {
      expect(text).not.toBe(TEXT);
      const parsed = parseMemory(text);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(memoryText(parsed.memory.records)).toBe(TEXT);
      const f = inputs(text);
      for (const args of [['show', f.memory, 't-cycle', f.priceFile], ['record', f.memory, 't-cycle', f.priceFile, 'r-cycle', '2020-01-10']]) {
        spy.opens.length = 0;
        expect(run(...args)).toEqual({ code: 1, out: '', err: 'refused: memory-not-canonical\n' });
        expect(spy.opens).toEqual([f.memory]);
      }
    }
  });
});

describe('cycle command: output', () => {
  const both = () => {
    const f = inputs(MB_TEXT, FLAT_BYTES);
    return [
      { args: ['show', f.memory, 't-cycle', f.priceFile], text: MB_SHOW },
      { args: ['record', f.memory, 't-cycle', f.priceFile, 'r-cycle', '2020-01-10'], text: MB_RECORD },
    ];
  };

  it('writes everything through repeated short writes, multibyte characters split included', () => {
    expect(MB_SHOW).toContain('€ ¥');
    for (const c of both()) {
      expect(Buffer.byteLength(c.text, 'utf8')).toBeGreaterThan(c.text.length);
      const r = runDefault(c.args, {}, { 1: 3 });
      expect(r.code).toBe(0);
      expect(r.out.equals(Buffer.from(c.text, 'utf8'))).toBe(true);
      expect(r.err.length).toBe(0);
      expect(spy.calls).toBeGreaterThan(3);
    }
    const usage = runDefault([], {}, { 2: 7 });
    expect(usage.code).toBe(2);
    expect(usage.out.length).toBe(0);
    expect(usage.err.toString('utf8')).toBe(run().err);
    const refusal = runDefault(['show', path('missing.jsonl'), 't-cycle', path('missing.json')], {}, { 2: 1 });
    expect(refusal.code).toBe(1);
    expect(refusal.err.toString('utf8')).toBe('cannot read the memory file\n');
  });

  it('gives exit code 1 and a fixed message after a failing write or a write without progress', () => {
    for (const c of both()) {
      const expected = Buffer.from(c.text, 'utf8');
      const failing = runDefault(c.args, { 1: [10, 'throw'] });
      expect(failing.code).toBe(1);
      expect(failing.out.equals(expected.subarray(0, 10))).toBe(true);
      expect(failing.err.toString('utf8')).toBe('cannot write the output\n');

      const stuck = runDefault(c.args, { 1: [10] }, { 1: 'zero' });
      expect(stuck.code).toBe(1);
      expect(spy.zeroWrites).toBe(1);
      expect(stuck.out.equals(expected.subarray(0, 10))).toBe(true);
      expect(stuck.err.toString('utf8')).toBe('cannot write the output\n');

      // Both streams failing: no exception, and the exit code stays.
      expect(runDefault(c.args, {}, { 1: 'throw', 2: 'throw' }).code).toBe(1);
      expect(runDefault(c.args, {}, { 1: 'zero', 2: 'zero' }).code).toBe(1);
      expect(runDefault(c.args, { 1: [5] }, { 1: 'throw', 2: 'throw' }).code).toBe(1);
    }
    expect(runDefault([], {}, { 2: 'throw' }).code).toBe(2);
    expect(runDefault(['show', path('missing.jsonl'), 't-cycle', path('missing.json')], {}, { 2: 'throw' }).code).toBe(1);
    expect(runDefault(['show', path('missing.jsonl'), 't-cycle', path('missing.json')], {}, { 2: 'zero' }).code).toBe(1);
  });

  it('treats a failing stdout callback as a failed write, without its text', () => {
    const [c] = both();
    const err: string[] = [];
    const code = main(c.args, {
      stdout: () => {
        throw new Error(`broken ${SECRET}`);
      },
      stderr: (s) => void err.push(s),
    });
    expect(code).toBe(1);
    expect(err.join('')).toBe('cannot write the output\n');
    const failingErr = main(c.args, {
      stdout: () => {
        throw new Error(SECRET);
      },
      stderr: () => {
        throw new Error(SECRET);
      },
    });
    expect(failingErr).toBe(1);
  });
});

describe('cycle command: the 32 MiB memory limit of the add command', () => {
  it('prints the record exactly when add accepts it, up to exactly 32 MiB, and refuses one byte more', async () => {
    const bytes = FLAT_BYTES;
    const baseText = MB_TEXT;
    expect(baseText).toContain('€ ¥');
    expect(Buffer.byteLength(baseText, 'utf8')).toBeGreaterThan(baseText.length);
    const line = MB_RECORD;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    expect(lineBytes).toBeGreaterThan(line.length);

    const filler = (i: number, planLength: number) =>
      serializeRecord({ ...testRecord({ id: `t-${String(i).padStart(6, '0')}`, market: 'fx filler', tries: 1, strategies: [] }), plan: 'p'.repeat(planLength) }) + '\n';
    const minLine = filler(0, 1).length;
    const maxLine = filler(0, 4000).length;
    /** Canonical memory text of `size` bytes in total: the base, then filler tests. */
    const fill = (size: number) => {
      const parts = [baseText];
      let have = Buffer.byteLength(baseText, 'utf8');
      let i = 0;
      while (size - have > 2 * maxLine) {
        parts.push(filler(i++, 4000));
        have += maxLine;
      }
      const rest = size - have;
      const first = Math.ceil(rest / 2);
      for (const length of [first, rest - first]) {
        expect(length).toBeGreaterThanOrEqual(minLine);
        parts.push(filler(i++, length - minLine + 1));
        have += length;
      }
      expect(have).toBe(size);
      return parts.join('');
    };
    const priceFile = put('flat.json', bytes);
    const recordFile = put('record.json', line);
    const add = async (file: string) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await memoryMain(['add', file, recordFile], { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) });
      return { code, out: out.join(''), err: err.join('') };
    };

    const exact = put('exact.jsonl', fill(MAX - lineBytes));
    expect(statSync(exact).size).toBe(MAX - lineBytes);
    expect(run('record', exact, 't-cycle', priceFile, 'r-cycle', '2020-01-10')).toEqual({ code: 0, out: line, err: '' });
    expect(await add(exact)).toEqual({ code: 0, out: 'added r-cycle\n', err: '' });
    expect(statSync(exact).size).toBe(MAX);
    // A memory of exactly 32 MiB is still read: the plan checks answer.
    expect(run('show', exact, 't-cycle', priceFile)).toEqual({ code: 1, out: '', err: 'refused: test-has-result\n' });
    rmSync(exact);

    const over = put('over.jsonl', fill(MAX - lineBytes + 1));
    expect(statSync(over).size).toBe(MAX - lineBytes + 1);
    expect(run('record', over, 't-cycle', priceFile, 'r-cycle', '2020-01-10')).toEqual({ code: 1, out: '', err: 'refused: memory-full\n' });
    expect(await add(over)).toEqual({ code: 1, out: '', err: 'line 0: file-too-large\n' });
    expect(statSync(over).size).toBe(MAX - lineBytes + 1);
    rmSync(over);
  }, 120_000);
});

describe('cycle command: what the price file says about itself', () => {
  it('refuses real prices under an invented plan as input-kind, and another hash as input-hash', () => {
    const labelled = prices([pair('EURUSD', EUR)], false);
    const memory = planMemory(G, { sha: hashOf(labelled) });
    const f = inputs(memoryText(memory.records), labelled);
    const other = put('other.json', BYTES);
    for (const [priceFile, code] of [[f.priceFile, 'input-kind'], [other, 'input-hash']]) {
      expect(run('show', f.memory, 't-cycle', priceFile)).toEqual({ code: 1, out: '', err: `refused: ${code}\n` });
      expect(run('record', f.memory, 't-cycle', priceFile, 'r-cycle', '2020-01-10')).toEqual({ code: 1, out: '', err: `refused: ${code}\n` });
    }
    // Under the plan of the invented file, the real-labelled file has another hash.
    const g = inputs(TEXT, labelled);
    expect(run('show', g.memory, 't-cycle', g.priceFile)).toEqual({ code: 1, out: '', err: 'refused: input-hash\n' });
    expect(run('record', g.memory, 't-cycle', g.priceFile, 'r-cycle', '2020-01-10')).toEqual({ code: 1, out: '', err: 'refused: input-hash\n' });
  });
});

describe('cycle command: fixed refusals', () => {
  it('refuses changed prices, unknown and non-test IDs, a used result ID and a wrong date', () => {
    const changed = EUR.map((c, i) => (i === 100 ? { ...c, c: c.c + 0.00001, h: Math.max(c.h, c.c + 0.00001) } : c));
    const f = inputs();
    const changedFile = put('changed.json', prices([pair('EURUSD', changed)]));
    expect(run('show', f.memory, 't-cycle', changedFile)).toEqual({ code: 1, out: '', err: 'refused: input-hash\n' });
    expect(run('record', f.memory, 't-cycle', changedFile, 'r-cycle', '2020-01-10')).toEqual({ code: 1, out: '', err: 'refused: input-hash\n' });
    for (const id of ['t-absent', genomeFingerprint(G[0]), 'constructor', '']) {
      expect(run('show', f.memory, id, f.priceFile)).toEqual({ code: 1, out: '', err: 'refused: test-unknown\n' });
      expect(run('record', f.memory, id, f.priceFile, 'r-cycle', '2020-01-10')).toEqual({ code: 1, out: '', err: 'refused: test-unknown\n' });
    }
    for (const [id, date] of [[genomeFingerprint(G[1]), '2020-01-10'], ['t-cycle', '2020-01-10'], ['r-cycle', '2020-01-01'], ['r-cycle', '2020-1-10'], ['r-cycle', '2020-02-30'], ['r-cycle', '']]) {
      expect(run('record', f.memory, 't-cycle', f.priceFile, id, date)).toEqual({ code: 1, out: '', err: 'refused: result-invalid\n' });
    }
  });
});

describe('cycle command: inputs', () => {
  const both = (memory: string, priceFile: string) => [
    ['show', memory, 't-cycle', priceFile],
    ['record', memory, 't-cycle', priceFile, 'r-cycle', '2020-01-10'],
  ];
  const expectBoth = (memory: string, priceFile: string, err: string) => {
    for (const args of both(memory, priceFile)) expect(run(...args)).toEqual({ code: 1, out: '', err });
  };

  it('refuses missing inputs, folders and links as the last part of the path', () => {
    const f = inputs();
    expectBoth(path('missing.jsonl'), f.priceFile, 'cannot read the memory file\n');
    expectBoth(f.memory, path('missing.json'), 'cannot read the price file\n');
    expectBoth(f.dir, f.priceFile, 'cannot read the memory file\n');
    expectBoth(f.memory, f.dir, 'cannot read the price file\n');
    const memoryLink = path('memory-link');
    const priceLink = path('price-link');
    symlinkSync(f.memory, memoryLink);
    symlinkSync(f.priceFile, priceLink);
    expectBoth(memoryLink, f.priceFile, 'cannot read the memory file\n');
    expectBoth(f.memory, priceLink, 'cannot read the price file\n');
    for (const flags of spy.flags) {
      expect(typeof flags).toBe('number');
      const n = flags as number;
      expect([n & constants.O_NOFOLLOW, n & constants.O_NONBLOCK, n & (constants.O_WRONLY | constants.O_RDWR)]).toEqual([constants.O_NOFOLLOW, constants.O_NONBLOCK, 0]);
    }
  });

  it('does not wait on a named pipe', () => {
    const f = inputs();
    const fifo = path('fifo');
    execFileSync('mkfifo', [fifo]);
    expectBoth(fifo, f.priceFile, 'cannot read the memory file\n');
    expectBoth(f.memory, fifo, 'cannot read the price file\n');
    // A blocking open would have waited for a writer forever; the spy refused it instead.
    expect(spy.blockingFifo).toBe(false);
    expect(spy.opens.filter((p) => p === fifo)).toHaveLength(4);
  });

  it('refuses invalid UTF-8, a malformed memory and a memory over 32 MiB with fixed text', () => {
    const f = inputs();
    expectBoth(put('bad-utf8.jsonl', Buffer.from([0x7b, 0xff, 0x7d, 0x0a])), f.priceFile, 'cannot read the memory file\n');
    // A byte order mark is kept, so the first line is no JSON and the test after it misses its strategy.
    const bom = parseMemory(String.fromCharCode(0xfeff) + TEXT);
    const bomErrors = bom.ok ? '' : bom.errors.map(errorLine).join('');
    expect(bomErrors.startsWith('line 1: not-json\n')).toBe(true);
    expectBoth(put('bom.jsonl', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(TEXT)])), f.priceFile, bomErrors);
    expectBoth(put('not-json.jsonl', `{"note":"${MARKER}"\n`), f.priceFile, 'line 1: not-json\n');
    const malformed = TEXT + JSON.stringify({ kind: 'strategy', id: 'rule-x', at: '2020-01-05', name: 'x', family: 'hand', genome: null, [MARKER]: SECRET }) + '\n';
    const parsed = parseMemory(malformed);
    expect(parsed.ok).toBe(false);
    const errors = parsed.ok ? '' : parsed.errors.map(errorLine).join('');
    expect(errors).toBe(`line ${MEMORY.records.length + 1}: unknown-field\n`);
    expectBoth(put('malformed.jsonl', malformed), f.priceFile, errors);
    expectBoth(put('no-newline.jsonl', TEXT.slice(0, -1)), f.priceFile, `line ${MEMORY.records.length}: no-final-newline\n`);
    const big = put('big.jsonl', '');
    truncateSync(big, MAX + 1);
    expectBoth(big, f.priceFile, 'cannot read the memory file\n');
  });

  it('follows a link in a parent folder', () => {
    const f = inputs();
    const linked = path('linked');
    symlinkSync(f.dir, linked);
    expect(run('show', join(linked, 'memory.jsonl'), 't-cycle', join(linked, 'prices.json'))).toEqual({ code: 0, out: SHOW, err: '' });
  });

  it('reads a price file up to MAX_PRICE_FILE_BYTES and no further', () => {
    expect(MAX_PRICE_FILE_BYTES).toBeGreaterThan(MAX + 1);
    const f = inputs();
    for (const [size, err] of [
      [MAX + 1, 'refused: input-hash\n'],
      [MAX_PRICE_FILE_BYTES, 'refused: input-hash\n'],
      [MAX_PRICE_FILE_BYTES + 1, 'cannot read the price file\n'],
    ] as const) {
      const big = put('big.json', '');
      truncateSync(big, size);
      expect(statSync(big).size).toBe(size);
      expect(run('show', f.memory, 't-cycle', big)).toEqual({ code: 1, out: '', err });
      rmSync(big);
    }
  }, 60_000);
});

describe('cycle command: writes nothing', () => {
  it('leaves the folder and both inputs as they were after both commands', () => {
    const f = inputs();
    const state = () => ({
      list: readdirSync(f.dir).sort(),
      root: readdirSync(root).sort(),
      files: [f.memory, f.priceFile].map((p) => ({ hash: hashOf(readFileSync(p)), mtime: statSync(p).mtimeMs, size: statSync(p).size })),
    });
    const before = state();
    expect(runDefault(['show', f.memory, 't-cycle', f.priceFile]).code).toBe(0);
    expect(run('record', f.memory, 't-cycle', f.priceFile, 'r-cycle', '2020-01-10').code).toBe(0);
    expect(state()).toEqual(before);
  });
});

describe('cycle command: usage', () => {
  it('prints the usage on stderr with exit code 2 for a missing, unknown, inherited or wrongly used command', () => {
    const usage = run().err;
    for (const part of [
      'show MEMORY_FILE TEST_ID PRICE_FILE',
      'record MEMORY_FILE TEST_ID PRICE_FILE RESULT_ID DATE',
      'YYYY-MM-DD',
      'Invented prices only',
      'add command of src/memory/cli.ts',
      'npx vite build --ssr scripts/cycle/cli.ts --outDir <folder outside the checkout>',
      'node <folder>/cli.js',
    ]) {
      expect(usage).toContain(part);
    }
    expect(usage.endsWith('\n')).toBe(true);
    const cases = [
      [],
      ['bogus', 'a', 'b', 'c'],
      ['constructor', 'a', 'b', 'c'],
      ['toString', 'a', 'b', 'c'],
      ['__proto__', 'a', 'b', 'c'],
      ['hasOwnProperty', 'a', 'b', 'c', 'd', 'e'],
      ['SHOW', 'a', 'b', 'c'],
      ['show'],
      ['show', 'a', 'b'],
      ['show', 'a', 'b', 'c', 'd'],
      ['record', 'a', 'b', 'c', 'd'],
      ['record', 'a', 'b', 'c', 'd', 'e', 'f'],
    ];
    for (const args of cases) expect(run(...args)).toEqual({ code: 2, out: '', err: usage });
    expect(spy.opens).toEqual([]);
  });
});

describe('cycle command: as a program', () => {
  it('does nothing when it is only imported', async () => {
    vi.resetModules();
    const write = vi.spyOn(process.stdout, 'write');
    const ewrite = vi.spyOn(process.stderr, 'write');
    const before = process.exitCode;
    spy.intercept = true;
    try {
      const mod = await import('../scripts/cycle/cli');
      expect(typeof mod.main).toBe('function');
      expect(write).not.toHaveBeenCalled();
      expect(ewrite).not.toHaveBeenCalled();
      expect(spy.calls).toBe(0);
      expect(process.exitCode).toBe(before);
    } finally {
      spy.intercept = false;
    }
    const f = inputs();
    expect(run('show', f.memory, 't-absent', f.priceFile).code).toBe(1);
    expect(run().code).toBe(2);
    expect(process.exitCode).toBe(before);
  });

  it('knows its own module and never throws', () => {
    const dir = path('entry');
    mkdirSync(dir);
    writeFileSync(join(dir, 'mod.js'), '');
    writeFileSync(join(dir, 'other.js'), '');
    const url = pathToFileURL(join(dir, 'mod.js')).href;
    expect(isEntryPoint(undefined, url, join(dir, 'mod.js'))).toBe(true);
    expect(isEntryPoint(undefined, url, join(dir, 'mod'))).toBe(true);
    expect(isEntryPoint(undefined, url, join(dir, 'other.js'))).toBe(false);
    expect(isEntryPoint(undefined, url, join(dir, 'absent'))).toBe(false);
    expect(isEntryPoint(undefined, url, undefined)).toBe(false);
    expect(isEntryPoint(undefined, url, '')).toBe(false);
    expect(isEntryPoint(undefined, 'not a url', join(dir, 'mod.js'))).toBe(false);
    expect(isEntryPoint('yes', url, join(dir, 'other.js'))).toBe(false);
    expect(isEntryPoint(true, url, undefined)).toBe(true);
    expect(isEntryPoint(false, url, join(dir, 'mod.js'))).toBe(false);
  });

  it('runs as a built program with the same output and exit codes', () => {
    const build = path('build');
    const built = spawnSync(process.execPath, [join(process.cwd(), 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--ssr', 'scripts/cycle/cli.ts', '--outDir', build, '--configLoader', 'runner'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(built.status).toBe(0);
    const program = join(build, 'cli.js');
    const f = inputs();
    const node = (...args: string[]) => spawnSync(process.execPath, [program, ...args], { encoding: 'utf8', timeout: 30_000 });
    const show = node('show', f.memory, 't-cycle', f.priceFile);
    expect([show.status, show.stdout, show.stderr]).toEqual([0, SHOW, '']);
    const record = node('record', f.memory, 't-cycle', f.priceFile, 'r-cycle', '2020-01-10');
    expect([record.status, record.stdout, record.stderr]).toEqual([0, RECORD, '']);
    const missing = node('show', path('missing.jsonl'), 't-cycle', f.priceFile);
    expect([missing.status, missing.stdout, missing.stderr]).toEqual([1, '', 'cannot read the memory file\n']);
    const usage = node('constructor', 'a', 'b', 'c');
    expect([usage.status, usage.stdout, usage.stderr]).toEqual([2, '', run().err]);
  }, 120_000);
});

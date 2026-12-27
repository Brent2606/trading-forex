import { constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { describeGenome, type Genome } from '../src/core/genome';
import { ignoreStreamErrors, isEntryPoint, main } from '../src/generate/cli';
import { generate } from '../src/generate/plans';
import { renderPlans } from '../src/generate/report';
import { genomeFingerprint } from '../src/memory/fingerprint';
import { parseMemory, serializeRecord } from '../src/memory/store';
import type { MemoryRecord, ResultRecord, StrategyRecord, TestRecord } from '../src/memory/types';

/**
 * Records the flags of every open, lets a test act just before a path is opened (as another process could), and
 * lets a test make writes short, zero, failing, or failing after some progress, and count truncations.
 */
const fsSpy = vi.hoisted(() => ({
  onOpen: undefined as ((p: string, flags: unknown) => void) | undefined,
  write: 'normal' as 'normal' | 'fail' | 'zero' | 'short' | 'partial-fail',
  writes: 0,
  truncates: [] as number[],
  failTruncate: false,
  failClose: false,
  /** Runs just before the append descriptor is closed (a test can lose the appended bytes there). */
  onClose: undefined as (() => void) | undefined,
  failFsync: false,
  writeFd: -1,
  /** Every open and close in order, with the path of each open, so a test can see which descriptor stayed open. */
  events: [] as string[],
  /** The most bytes one read returns; 0 means no limit. */
  readMax: 0,
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: ((...a: Parameters<typeof fs.openSync>) => {
      fsSpy.onOpen?.(String(a[0]), a[1]);
      const fd = fs.openSync(...a);
      if (typeof a[1] === 'number' && (a[1] & fs.constants.O_WRONLY) !== 0) fsSpy.writeFd = fd;
      fsSpy.events.push(`open ${fd} ${String(a[0])}`);
      return fd;
    }) as typeof fs.openSync,
    readSync: ((fd: number, buffer: Uint8Array, offset: number, length: number, position: null) => {
      const real = fs.readSync as (fd: number, b: Uint8Array, o: number, l: number, p: null) => number;
      return real(fd, buffer, offset, fsSpy.readMax > 0 ? Math.min(length, fsSpy.readMax) : length, position);
    }) as typeof fs.readSync,
    closeSync: ((fd: number) => {
      fsSpy.events.push(`close ${fd}`);
      if (fd === fsSpy.writeFd) fsSpy.onClose?.();
      fs.closeSync(fd);
      if (fsSpy.failClose && fd === fsSpy.writeFd) throw new Error(`EIO ${MARKER}`);
    }) as typeof fs.closeSync,
    writeSync: ((fd: number, buffer: Uint8Array, offset: number, length: number) => {
      fsSpy.writes++;
      const real = fs.writeSync as (fd: number, b: Uint8Array, o: number, l: number) => number;
      // The exception text holds the marker: the command must not pass it on.
      const enospc = () => Object.assign(new Error(`ENOSPC: no space left on device, write ${MARKER}`), { code: 'ENOSPC' });
      if (fsSpy.write === 'fail') throw enospc();
      if (fsSpy.write === 'zero') {
        if (fsSpy.writes > 100) throw new Error('retried a zero-byte write too often');
        return 0;
      }
      if (fsSpy.write === 'short') return real(fd, buffer, offset, Math.min(length, 7));
      if (fsSpy.write === 'partial-fail') {
        if (fsSpy.writes === 1) return real(fd, buffer, offset, Math.min(length, 10));
        throw enospc();
      }
      return real(fd, buffer, offset, length);
    }) as typeof fs.writeSync,
    ftruncateSync: ((fd: number, len?: number) => {
      fsSpy.truncates.push(len ?? 0);
      if (fsSpy.failTruncate) throw new Error(`EIO ${MARKER}`);
      return fs.ftruncateSync(fd, len);
    }) as typeof fs.ftruncateSync,
    fsyncSync: ((fd: number) => {
      if (fsSpy.failFsync) throw new Error(`EIO ${MARKER}`);
      return fs.fsyncSync(fd);
    }) as typeof fs.fsyncSync,
  };
});

/** A marker that must never reach stdout or stderr: it is in the folder, file names, records and data. */
const MARKER = 'qz9marker';
const MAX = 32 * 1024 * 1024;
/** A byte order mark, built from its code so the source holds no invisible character. */
const BOM = String.fromCharCode(0xfeff);
const root = mkdtempSync(join(tmpdir(), `generate-cli-${MARKER}-`));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  fsSpy.onOpen = undefined;
  fsSpy.write = 'normal';
  fsSpy.writes = 0;
  fsSpy.truncates = [];
  fsSpy.failTruncate = false;
  fsSpy.failClose = false;
  fsSpy.onClose = undefined;
  fsSpy.failFsync = false;
  fsSpy.writeFd = -1;
  fsSpy.events = [];
  fsSpy.readMax = 0;
});

/** Makes a named pipe at `p`; false only when this platform has no mkfifo program. Any other failure is thrown. */
function mkfifo(p: string): boolean {
  const { execFileSync } = process.getBuiltinModule('node:child_process');
  try {
    execFileSync('mkfifo', [p]);
    return true;
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === 'ENOENT') return false;
    throw e;
  }
}

let fileCount = 0;
const path = (name: string) => join(root, `${MARKER}-${++fileCount}-${name}`);
const put = (name: string, text: string | Buffer) => {
  const p = path(name);
  writeFileSync(p, text);
  return p;
};

function expectPrivate(text: string) {
  expect(text).not.toContain(MARKER);
  expect(text).not.toContain(root);
  expect(text).not.toContain(tmpdir());
  expect(text).not.toMatch(/ENOSPC|EIO|Error:|\n\s+at /);
}

/** Runs one command, capturing and checking both streams. */
async function run(args: string[], beforeAppend?: () => void) {
  let out = '';
  let err = '';
  const code = await main(args, { stdout: (s) => void (out += s), stderr: (s) => void (err += s), ...(beforeAppend === undefined ? {} : { beforeAppend }) });
  expectPrivate(out);
  expectPrivate(err);
  return { code, out, err };
}

const g1: Genome = { strategy: 'ema-cross', params: { fast: 10, slow: 50 }, slAtr: 2, tpAtr: 3, trend: 0, exitOnOpposite: true, sessions: 31, vol: 0 };
const g1Wide: Genome = { ...g1, params: { fast: 10, slow: 50 }, slAtr: 3, tpAtr: 4.5 };
const ID1 = genomeFingerprint(g1);
const ID1_WIDE = genomeFingerprint(g1Wide);
const WIDER_ID = 'plan-d19a57b892f21e3f';
const LONGER_ID = 'plan-cc1a97a97fbaed12';

const strategy: StrategyRecord = { kind: 'strategy', id: ID1, at: '2020-01-01', name: `EMA rule ${MARKER}`, family: 'ema-cross', genome: g1 };
const source = (o: Partial<TestRecord['data']> = {}): TestRecord => ({
  kind: 'test',
  id: 't-ema-hour',
  at: '2020-01-01',
  question: `Does the EMA cross work ${MARKER}?`,
  retrospective: true,
  plan: null,
  direction: { info: 'ema-cross', timescale: 'hour', market: 'fx-12' },
  data: { synthetic: false, source: `fixture ${MARKER}`, from: '2010-01-01', to: '2015-12-31', unseen: false, ...o },
  tries: 1,
  strategies: [ID1],
  code: null,
});
const result = (reason: ResultRecord['reasons'][number] = 'signal-below-costs'): ResultRecord => ({
  kind: 'result',
  id: 'r-ema-hour',
  at: '2020-01-02',
  test: 't-ema-hour',
  outcome: 'failed',
  reasons: [reason],
  border: false,
  metrics: { trades: 40, beforeCosts: { meanR: null, t: null }, afterCosts: { meanR: null, t: -1.5 }, minDetectableR: null },
  note: `A note ${MARKER}`,
});
const text = (records: MemoryRecord[]) => records.map((r) => serializeRecord(r) + '\n').join('');
const VALID = text([strategy, source(), result()]);
const JUDGE = { targetMilliR: 100, testFrom: '2017-07-01', inputSha256: 'a'.repeat(64) };
const DATA = JSON.stringify({ source: `vendor ${MARKER}`, from: '2016-01-01', to: '2018-12-31', judge: JUDGE });
const DATE = '2021-01-01';

const showOutput = (memoryText: string) => {
  const parsed = parseMemory(memoryText);
  if (!parsed.ok) throw new Error('fixture');
  return renderPlans(generate(parsed.memory));
};

describe('generate command: usage', () => {
  it('prints usage with exit code 2 for a wrong command or arity', async () => {
    for (const args of [[], ['help'], ['show'], ['show', 'a', 'b'], ['write', 'a', 'b', 'c'], ['write', 'a', 'b', 'c', 'd', 'e'], ['constructor', 'a'], ['toString']]) {
      const r = await run(args);
      expect([r.code, r.out]).toEqual([2, '']);
      expect(r.err).toMatch(/^Usage:\n/);
    }
    const { err } = await run([]);
    expect(err).toContain('show MEMORY_FILE');
    expect(err).toContain('write MEMORY_FILE PLAN_ID DATA_FILE DATE');
    expect(err).toContain('Writing a plan counts its tries at once');
    expect(err).toContain('One writer at a time is assumed');
    expect(err).toContain('npx vite build --ssr src/generate/cli.ts --outDir <folder outside the checkout>');
    expect(err).toContain('node <folder>/cli.js');
    expect(err.endsWith('\n')).toBe(true);
  });
});

describe('generate command: show', () => {
  it('prints the plans of the worked example', async () => {
    const r = await run(['show', put('memory.jsonl', VALID)]);
    expect(r).toEqual({ code: 0, out: showOutput(VALID), err: '' });
    expect(r.out).toContain(`| 1 | ${WIDER_ID} |`);
    expect(r.out).toContain(`| 2 | ${LONGER_ID} |`);
    expect(r.out.endsWith('\n')).toBe(true);
  });

  it('prints every memory error by line, without the line content', async () => {
    const bad = VALID + `{"kind":"strategy","id":"bad","${MARKER}":1}\nnot json ${MARKER}\n{"kind":"result","id":"r-x","at":"2020-01-01","test":"t-none","outcome":"passed","reasons":[],"border":false,"metrics":{"trades":null,"beforeCosts":{"meanR":null,"t":null},"afterCosts":{"meanR":null,"t":null},"minDetectableR":null},"note":"${MARKER}"}\n`;
    expect(await run(['show', put('memory.jsonl', bad)])).toEqual({ code: 1, out: '', err: 'line 4: unknown-field\nline 5: not-json\nline 6: unknown-reference (test)\n' });
  });

  it('refuses a missing, symlinked, non-regular, invalid UTF-8 or oversized memory', async () => {
    expect(await run(['show', path('absent.jsonl')])).toEqual({ code: 1, out: '', err: 'cannot read the memory file\n' });
    const real = put('memory.jsonl', VALID);
    const link = path('link.jsonl');
    symlinkSync(real, link);
    expect(await run(['show', link])).toEqual({ code: 1, out: '', err: 'the memory file is not a regular file\n' });
    const dir = path('dir');
    mkdirSync(dir);
    expect(await run(['show', dir])).toEqual({ code: 1, out: '', err: 'the memory file is not a regular file\n' });
    expect(await run(['show', put('bad-utf8.jsonl', Buffer.from([0x7b, 0xff, 0x0a]))])).toEqual({ code: 1, out: '', err: 'cannot read the memory file\n' });
    const big = put('big.jsonl', '');
    truncateSync(big, MAX + 1);
    expect(await run(['show', big])).toEqual({ code: 1, out: '', err: 'line 0: file-too-large\n' });
    expect(statSync(big).size).toBe(MAX + 1);
  });

  it('names a non-regular memory that cannot even be opened (as a socket) and keeps other open failures generic', async () => {
    // A socket refuses the open itself (ENXIO): a directory whose open fails the same way stands in for it.
    const dir = path('socket-like');
    mkdirSync(dir);
    const file = put('memory.jsonl', VALID);
    const enxio = () => Object.assign(new Error(`ENXIO ${MARKER}`), { code: 'ENXIO' });
    fsSpy.onOpen = (p) => {
      if (p === dir || p === file) throw enxio();
    };
    const notRegular = { code: 1, out: '', err: 'the memory file is not a regular file\n' };
    expect(await run(['show', dir])).toEqual(notRegular);
    expect(await run(['write', dir, WIDER_ID, put('data.json', DATA), DATE])).toEqual(notRegular);
    // A regular file whose open fails stays an ordinary read failure, and the data file keeps its generic message.
    expect(await run(['show', file])).toEqual({ code: 1, out: '', err: 'cannot read the memory file\n' });
    fsSpy.onOpen = (p) => {
      if (p === dir) throw enxio();
    };
    const memory = put('memory.jsonl', VALID);
    expect(await run(['write', memory, WIDER_ID, dir, DATE])).toEqual({ code: 1, out: '', err: 'cannot read the data file\n' });
    expect(readFileSync(memory, 'utf8')).toBe(VALID);
  });

  it('reads a memory in many short reads correctly, filling each buffer before allocating another', async () => {
    fsSpy.readMax = 16;
    const alloc = vi.spyOn(Buffer, 'alloc');
    try {
      expect(await run(['show', put('memory.jsonl', VALID)])).toEqual({ code: 0, out: showOutput(VALID), err: '' });
      // One read buffer for the whole memory, not one per short read.
      expect(alloc.mock.calls.filter(([n]) => n >= 1024 * 1024).length).toBe(1);
    } finally {
      alloc.mockRestore();
    }
  });

  it('accepts an empty memory and refuses a byte order mark', async () => {
    expect(await run(['show', put('empty.jsonl', '')])).toEqual({ code: 0, out: showOutput(''), err: '' });
    expect(await run(['show', put('bom.jsonl', BOM + VALID)])).toEqual({ code: 1, out: '', err: 'line 1: not-json\nline 2: unknown-reference (strategies)\nline 3: unknown-reference (test)\n' });
  });

  it('does not hang on a named pipe', { timeout: 1000 }, async (ctx) => {
    // Skipped only when this platform has no mkfifo program; any other failure to make the pipe fails the test.
    if (!mkfifo(path('probe.fifo'))) ctx.skip();
    const fifo = path('memory.fifo');
    let flags: unknown;
    fsSpy.onOpen = (p, f) => {
      if (p !== fifo) return;
      flags = f;
      // Only a non-blocking open may meet the pipe: a blocking one would wait for a writer forever, so the path stays
      // absent instead and the flag check below fails without hanging.
      if (typeof f === 'number' && (f & constants.O_NONBLOCK) !== 0) mkfifo(fifo);
    };
    expect(await run(['show', fifo])).toEqual({ code: 1, out: '', err: 'the memory file is not a regular file\n' });
    expect(typeof flags === 'number' && (flags & constants.O_NONBLOCK) !== 0 && (flags & constants.O_NOFOLLOW) !== 0).toBe(true);
    expect(lstatSync(fifo).isFIFO()).toBe(true);
  });
});

describe('generate command: write', () => {
  const strategyLine = serializeRecord({ kind: 'strategy', id: ID1_WIDE, at: DATE, name: describeGenome(g1Wide).slice(0, 200), family: 'ema-cross', genome: g1Wide });
  const hypothesis = 'With stop and target 1.5 times wider, the costs are a smaller share of R, so a signal smaller than the costs may clear them.';
  const testRecord: TestRecord = {
    kind: 'test',
    id: WIDER_ID,
    at: DATE,
    question: 'Do these ema-cross rules, with stop and target 1.5 times wider, pass after costs on hour data of fx-12?',
    retrospective: false,
    plan:
      `Plan ${WIDER_ID} (targeted generation v1). Action: wider. Lesson: Signal smaller than the costs in test t-ema-hour (ema-cross / hour / fx-12). ` +
      `Hypothesis: ${hypothesis} Variants fixed before the run (1): ${ID1_WIDE}. Region: fast 10, slow 50, slAtr 3, tpAtr 4.5. ` +
      'Data: real prices, not unseen, not overlapping 2010-01-01 to 2015-12-31. Judge with tries = 2 (luck bar 1.18).',
    direction: { info: 'ema-cross', timescale: 'hour', market: 'fx-12' },
    data: { synthetic: false, source: `vendor ${MARKER}`, from: '2016-01-01', to: '2018-12-31', unseen: false },
    tries: 1,
    strategies: [ID1_WIDE],
    code: null,
    judge: JUDGE,
  };

  it('appends exactly the new strategy and the test, then leaves the direction waiting', async () => {
    const file = put('memory.jsonl', VALID);
    const r = await run(['write', file, WIDER_ID, put('data.json', DATA), DATE]);
    expect(r).toEqual({ code: 0, out: `added ${WIDER_ID} (records: 2)\n`, err: '' });
    const expected = Buffer.from(VALID + strategyLine + '\n' + serializeRecord(testRecord) + '\n', 'utf8');
    expect(readFileSync(file).equals(expected)).toBe(true);
    const show = await run(['show', file]);
    expect(show.code).toBe(0);
    expect(show.out).toContain('- plans: 0\n');
    expect(show.out).toContain('| ema-cross | hour | fx-12 | 2 | 2 | 1.18 | waiting for a result | Signal smaller than the costs | t-ema-hour | – |');
    expect(show.out).not.toContain(WIDER_ID);
    expect(show.out).not.toContain(LONGER_ID);
    // Written once, the plan is gone: writing it again finds no such plan.
    expect(await run(['write', file, WIDER_ID, put('data.json', DATA), DATE])).toEqual({ code: 1, out: '', err: 'no such plan\n' });
  });

  it('writes a reused strategy plan as one record', async () => {
    // An hourly other-period plan reuses the strategy: the 4-hour longer plan can no longer be written (W-16B).
    const memoryText = text([strategy, source(), result('not-persistent')]);
    const parsed = parseMemory(memoryText);
    if (!parsed.ok) throw new Error('fixture');
    const plan = generate(parsed.memory).plans[0];
    expect(plan.action).toBe('other-period');
    const file = put('memory.jsonl', memoryText);
    expect(await run(['write', file, plan.id, put('data.json', DATA), DATE])).toEqual({ code: 0, out: `added ${plan.id} (records: 1)\n`, err: '' });
  });

  /** Runs a write that must be refused, and checks that the memory bytes stayed the same. */
  async function refused(args: { plan?: string; data?: string | Buffer; dataPath?: string; date?: string; memory?: string }, err: string) {
    const file = put('memory.jsonl', args.memory ?? VALID);
    const before = readFileSync(file);
    const dataPath = args.dataPath ?? put('data.json', args.data ?? DATA);
    expect(await run(['write', file, args.plan ?? WIDER_ID, dataPath, args.date ?? DATE])).toEqual({ code: 1, out: '', err });
    expect(readFileSync(file).equals(before)).toBe(true);
  }

  it('refuses an unknown plan before reading the data', async () => {
    await refused({ plan: `plan-${MARKER}`, data: 'not json' }, 'no such plan\n');
    await refused({ plan: 'plan-0000000000000000', dataPath: path('absent.json') }, 'no such plan\n');
  });

  it('refuses bad data files in order', async () => {
    await refused({ data: `not json ${MARKER}` }, 'data file: not-json\n');
    await refused({ data: BOM + DATA }, 'data file: not-json\n');
    await refused({ data: `["${MARKER}"]` }, 'data file: not-object\n');
    await refused({ data: 'null' }, 'data file: not-object\n');
    await refused({ data: JSON.stringify({ [MARKER]: 1 }) }, 'data file: unknown-field\n');
    await refused({ data: JSON.stringify({ source: 'x', from: '2016-01-01', to: '2016-12-31', extra: MARKER }) }, 'data file: unknown-field\n');
    await refused({ data: '{}' }, 'data file: missing-field (source)\n');
    await refused({ data: JSON.stringify({ source: 'x', to: '2016-12-31' }) }, 'data file: missing-field (from)\n');
    await refused({ data: JSON.stringify({ source: 'x', from: '2016-01-01' }) }, 'data file: missing-field (to)\n');
    await refused({ data: JSON.stringify({ source: 'x', from: '2016-01-01', to: '2018-12-31' }) }, 'data file: missing-field (judge)\n');
    await refused({ data: JSON.stringify({ source: 'x', from: '2016-01-01', to: '2018-12-31', judge: JUDGE, extra: MARKER }) }, 'data file: unknown-field\n');
    await refused({ data: Buffer.from([0x7b, 0xc3, 0x28, 0x7d]) }, 'cannot read the data file\n');
    await refused({ dataPath: path('absent.json') }, 'cannot read the data file\n');
    const dir = path('data-dir');
    mkdirSync(dir);
    await refused({ dataPath: dir }, 'cannot read the data file\n');
    const link = path('data-link.json');
    symlinkSync(put('data.json', DATA), link);
    await refused({ dataPath: link }, 'cannot read the data file\n');
    const big = put('big.json', '');
    truncateSync(big, 1024 * 1024 + 1);
    await refused({ dataPath: big }, 'data file: file-too-large\n');
  });

  it('refuses record errors in the memory format', async () => {
    await refused({ date: '2021-13-01' }, 'line 4: bad-value (at)\n');
    await refused({ date: MARKER }, 'line 4: bad-value (at)\n');
    await refused({ data: JSON.stringify({ source: 7, from: '2016-01-01', to: '2016-12-31', judge: JUDGE }) }, 'line 5: bad-type (data.source)\n');
    await refused({ data: JSON.stringify({ source: `${MARKER}\u0000`, from: '2016-01-01', to: '2016-12-31', judge: JUDGE }) }, 'line 5: bad-value (data.source)\n');
    await refused({ data: JSON.stringify({ source: 'x', from: '2017-01-01', to: '2016-12-31', judge: JUDGE }) }, 'line 5: bad-value (data.to)\n');
    await refused({ plan: LONGER_ID, date: '2019-12-31' }, 'line 4: bad-value (at)\n');
  });

  it('refuses a missing or invalid judge, a non-hour plan and data after 2018-12-31, in order', async () => {
    const judged = (judge: unknown, o: Record<string, string> = {}) => JSON.stringify({ source: 'x', from: '2016-01-01', to: '2018-12-31', ...o, judge });
    await refused({ data: judged(null) }, 'line 5: bad-type (judge)\n');
    await refused({ data: judged({ ...JUDGE, targetMilliR: 501 }) }, 'line 5: bad-value (judge.targetMilliR)\n');
    await refused({ data: judged({ ...JUDGE, inputSha256: 'A'.repeat(64) }) }, 'line 5: bad-value (judge.inputSha256)\n');
    await refused({ data: judged({ targetMilliR: 100, testFrom: '2017-07-01' }) }, 'line 5: missing-field (judge.inputSha256)\n');
    await refused({ data: judged({ ...JUDGE, testFrom: '2018-01-02' }) }, 'line 5: bad-value (judge.testFrom)\n');
    const notHour = 'only a plan on the hour timescale can be written\n';
    const afterLimit = 'the data period ends after the last day of the learning cycle\n';
    await refused({ plan: LONGER_ID }, notHour);
    await refused({ plan: LONGER_ID, data: judged(JUDGE, { to: '2019-01-01' }) }, notHour);
    await refused({ plan: LONGER_ID, data: judged(null) }, 'line 4: bad-type (judge)\n');
    await refused({ data: judged(JUDGE, { to: '2019-01-01' }) }, afterLimit);
    await refused({ data: judged(JUDGE, { from: '2015-12-31', to: '2019-01-01' }) }, 'the data overlaps the data of an earlier test of this strategy and market\n');
    expect(notHour).not.toBe(afterLimit);
    const file = put('memory.jsonl', VALID);
    expect(await run(['write', file, WIDER_ID, put('data.json', judged(JUDGE, { to: '2018-12-31' })), DATE])).toMatchObject({ code: 0 });
  });

  it('refuses overlapping and too short periods', async () => {
    await refused({ data: JSON.stringify({ source: 'x', from: '2015-12-31', to: '2018-12-31', judge: JUDGE }) }, 'the data overlaps the data of an earlier test of this strategy and market\n');
    // Two-year periods since W-16B: both parts of a judged test hold at least 365 days.
    const shortSource = text([strategy, source({ from: '2010-01-01', to: '2011-12-31' }), result('too-little-evidence')]);
    const plan = (() => {
      const parsed = parseMemory(shortSource);
      if (!parsed.ok) throw new Error('fixture');
      return generate(parsed.memory).plans[0].id;
    })();
    await refused({ memory: shortSource, plan, data: JSON.stringify({ source: 'x', from: '2012-01-01', to: '2013-12-30', judge: { ...JUDGE, testFrom: '2012-12-31' } }) }, 'the data period is not longer than that of the source test\n');
    const file = put('memory.jsonl', shortSource);
    expect(await run(['write', file, plan, put('data.json', JSON.stringify({ source: 'x', from: '2012-01-01', to: '2013-12-31', judge: { ...JUDGE, testFrom: '2013-01-01' } })), DATE])).toEqual({ code: 0, out: `added ${plan} (records: 1)\n`, err: '' });
  });

  it('refuses a missing, invalid, symlinked, oversized or piped memory without creating or changing it', async () => {
    const absent = path('absent.jsonl');
    expect(await run(['write', absent, WIDER_ID, put('data.json', DATA), DATE])).toEqual({ code: 1, out: '', err: 'cannot read the memory file\n' });
    expect(existsSync(absent)).toBe(false);
    await refused({ memory: VALID + `not json ${MARKER}\n` }, 'line 4: not-json\n');
    const real = put('memory.jsonl', VALID);
    const link = path('link.jsonl');
    symlinkSync(real, link);
    expect(await run(['write', link, WIDER_ID, put('data.json', DATA), DATE])).toEqual({ code: 1, out: '', err: 'the memory file is not a regular file\n' });
    expect(readFileSync(real, 'utf8')).toBe(VALID);
    const big = put('big.jsonl', '');
    truncateSync(big, MAX + 1);
    expect(await run(['write', big, WIDER_ID, put('data.json', DATA), DATE])).toEqual({ code: 1, out: '', err: 'line 0: file-too-large\n' });
    expect(statSync(big).size).toBe(MAX + 1);
  });

  it('refuses to grow the memory past 32 MiB', async () => {
    // A valid memory just under the limit: the worked records, then strategy records without a genome as padding.
    const filler = (i: number) => serializeRecord({ kind: 'strategy', id: `pad-${i}`, at: '2020-01-01', name: 'n'.repeat(200), family: 'f'.repeat(80), genome: null }) + '\n';
    const line = Buffer.byteLength(filler(100000));
    const pad: string[] = [];
    let size = Buffer.byteLength(VALID);
    for (let i = 100000; size + line < MAX - 600; i++) {
      pad.push(i === 100000 ? filler(i) : pad[0].replace('pad-100000', `pad-${i}`));
      size += line;
    }
    const memoryText = VALID + pad.join('');
    expect(Buffer.byteLength(memoryText)).toBeGreaterThan(MAX - 600 - line);
    expect(Buffer.byteLength(memoryText)).toBeLessThanOrEqual(MAX);
    await refused({ memory: memoryText }, 'line 0: file-too-large\n');
  });

  it('checks before the append that the memory is still the file it read', async () => {
    const file = put('memory.jsonl', VALID);
    const other = VALID.replace('fx-12', 'fx-13');
    expect(other.length).toBe(VALID.length);
    const r = await run(['write', file, WIDER_ID, put('data.json', DATA), DATE], () => renameSync(put('other.jsonl', other), file));
    expect(r).toEqual({ code: 1, out: '', err: 'cannot write the memory file\n' });
    expect(readFileSync(file, 'utf8')).toBe(other);
    expect(fsSpy.truncates).toEqual([]);
  });

  it('refuses a memory unlinked and recreated at the same size, keeping the original open through the check', async () => {
    const file = put('memory.jsonl', VALID);
    const other = VALID.replace('fx-12', 'fx-13');
    const r = await run(['write', file, WIDER_ID, put('data.json', DATA), DATE], () => {
      rmSync(file);
      writeFileSync(file, other);
    });
    expect(r).toEqual({ code: 1, out: '', err: 'cannot write the memory file\n' });
    expect(readFileSync(file, 'utf8')).toBe(other);
    expect(fsSpy.truncates).toEqual([]);
    // The read descriptor of the memory is closed only after the append descriptor: so it was open during the identity
    // check, and its inode number could not have been given to the recreated file, on any file system.
    const opens = fsSpy.events.filter((e) => e.startsWith('open ') && e.endsWith(` ${file}`)).map((e) => e.split(' ')[1]);
    expect(opens.length).toBe(2);
    const [readFd, writeFd] = opens;
    expect(String(fsSpy.writeFd)).toBe(writeFd);
    // Descriptor numbers are reused (the data file had the append's number before), so look at the last events.
    const lastClose = (fd: string) => fsSpy.events.lastIndexOf(`close ${fd}`);
    expect(lastClose(writeFd)).toBeGreaterThan(fsSpy.events.lastIndexOf(`open ${writeFd} ${file}`));
    expect(lastClose(readFd)).toBeGreaterThan(lastClose(writeFd));
    expect(fsSpy.events.slice(fsSpy.events.indexOf(`open ${readFd} ${file}`) + 1, lastClose(readFd))).not.toContain(`close ${readFd}`);
  });

  it('closes every descriptor it opened, also on refusals', async () => {
    const balance = () => {
      const open = new Set<string>();
      for (const e of fsSpy.events) {
        const [what, fd] = e.split(' ');
        if (what === 'open') open.add(fd);
        else open.delete(fd);
      }
      return [...open];
    };
    await run(['write', put('memory.jsonl', VALID), WIDER_ID, put('data.json', DATA), DATE]);
    expect(balance()).toEqual([]);
    await refused({ data: 'not json' }, 'data file: not-json\n');
    expect(balance()).toEqual([]);
    await refused({ plan: 'plan-0000000000000000' }, 'no such plan\n');
    expect(balance()).toEqual([]);
    await refused({ memory: VALID + 'x\n' }, 'line 4: not-json\n');
    expect(balance()).toEqual([]);
  });

  it('reads memory and data in many short reads correctly, filling each buffer before allocating another', async () => {
    const file = put('memory.jsonl', VALID);
    const expected = put('expected.jsonl', VALID);
    expect(await run(['write', expected, WIDER_ID, put('data.json', DATA), DATE])).toMatchObject({ code: 0 });
    fsSpy.readMax = 16;
    const alloc = vi.spyOn(Buffer, 'alloc');
    try {
      expect(await run(['write', file, WIDER_ID, put('data.json', DATA), DATE])).toEqual({ code: 0, out: `added ${WIDER_ID} (records: 2)\n`, err: '' });
      // One read buffer for the memory and one for the data, however short the reads.
      expect(alloc.mock.calls.filter(([n]) => n >= 1024 * 1024).length).toBe(2);
    } finally {
      alloc.mockRestore();
    }
    expect(readFileSync(file).equals(readFileSync(expected))).toBe(true);
  });

  it('refuses a memory that grew meanwhile and does not cut it back', async () => {
    const file = put('memory.jsonl', VALID);
    const late = text([{ kind: 'correction', id: 'c-late', at: '2020-02-01', corrects: 'r-ema-hour', note: 'late' }]);
    const r = await run(['write', file, WIDER_ID, put('data.json', DATA), DATE], () => writeFileSync(file, late, { flag: 'a' }));
    expect(r).toEqual({ code: 1, out: '', err: 'cannot write the memory file\n' });
    expect(readFileSync(file, 'utf8')).toBe(VALID + late);
    expect(fsSpy.truncates).toEqual([]);
  });

  it('opens the append without blocking and refuses a pipe put there', { timeout: 1000 }, async (ctx) => {
    if (!mkfifo(path('probe.fifo'))) ctx.skip();
    const file = put('memory.jsonl', VALID);
    let flags: unknown;
    fsSpy.onOpen = (p, f) => {
      if (p !== file || typeof f !== 'number' || (f & constants.O_WRONLY) === 0) return;
      flags = f;
      rmSync(file);
      if ((f & constants.O_NONBLOCK) !== 0) mkfifo(file);
    };
    expect(await run(['write', file, WIDER_ID, put('data.json', DATA), DATE])).toEqual({ code: 1, out: '', err: 'cannot write the memory file\n' });
    expect(typeof flags === 'number' && (flags & constants.O_NONBLOCK) !== 0 && (flags & constants.O_APPEND) !== 0 && (flags & constants.O_NOFOLLOW) !== 0).toBe(true);
    expect(lstatSync(file).isFIFO()).toBe(true);
  });

  it('completes short writes', async () => {
    const file = put('memory.jsonl', VALID);
    const expected = put('expected.jsonl', VALID);
    expect(await run(['write', expected, WIDER_ID, put('data.json', DATA), DATE])).toMatchObject({ code: 0 });
    fsSpy.write = 'short';
    fsSpy.writes = 0;
    expect(await run(['write', file, WIDER_ID, put('data.json', DATA), DATE])).toEqual({ code: 0, out: `added ${WIDER_ID} (records: 2)\n`, err: '' });
    expect(fsSpy.writes).toBeGreaterThan(10);
    expect(readFileSync(file).equals(readFileSync(expected))).toBe(true);
  });

  it('fails a write that makes no progress or fails at once, without changing the memory', async () => {
    fsSpy.write = 'zero';
    await refused({}, 'cannot write the memory file\n');
    expect(fsSpy.writes).toBe(1);
    fsSpy.write = 'fail';
    await refused({}, 'cannot write the memory file\n');
    expect(fsSpy.truncates).toEqual([]);
  });

  it('cuts a partial append back to the validated length', async () => {
    fsSpy.write = 'partial-fail';
    await refused({}, 'cannot write the memory file\n');
    expect(fsSpy.writes).toBe(2);
    expect(fsSpy.truncates).toEqual([Buffer.byteLength(VALID)]);
  });

  /** The memory after a plain successful write of the wider plan. */
  const writtenWider = async () => {
    const expected = put('expected.jsonl', VALID);
    expect(await run(['write', expected, WIDER_ID, put('data.json', DATA), DATE])).toMatchObject({ code: 0 });
    fsSpy.writeFd = -1;
    return readFileSync(expected);
  };

  it('reports a complete append as done when only closing the appended file fails', async () => {
    const expected = await writtenWider();
    fsSpy.failClose = true;
    const file = put('memory.jsonl', VALID);
    expect(await run(['write', file, WIDER_ID, put('data.json', DATA), DATE])).toEqual({ code: 0, out: `added ${WIDER_ID} (records: 2)\n`, err: '' });
    expect(fsSpy.writeFd).toBeGreaterThanOrEqual(0);
    expect(readFileSync(file).equals(expected)).toBe(true);
    expect(fsSpy.truncates).toEqual([]);
    fsSpy.failClose = false;
    const show = await run(['show', file]);
    expect(show.out).toContain('| ema-cross | hour | fx-12 | 2 | 2 | 1.18 | waiting for a result |');
    expect(show.out).not.toContain(WIDER_ID);
  });

  it('reports a failed write when closing fails and the file does not hold the append', async () => {
    fsSpy.failClose = true;
    const file = put('memory.jsonl', VALID);
    fsSpy.onClose = () => truncateSync(file, Buffer.byteLength(VALID));
    expect(await run(['write', file, WIDER_ID, put('data.json', DATA), DATE])).toEqual({ code: 1, out: '', err: 'cannot write the memory file\n' });
    expect(readFileSync(file, 'utf8')).toBe(VALID);
    // Nothing was written, so the plan is still on offer.
    fsSpy.failClose = false;
    fsSpy.onClose = undefined;
    expect((await run(['show', file])).out).toContain(WIDER_ID);
  });

  it('cuts a complete append back when flushing it fails', async () => {
    fsSpy.failFsync = true;
    await refused({}, 'cannot write the memory file\n');
    expect(fsSpy.truncates).toEqual([Buffer.byteLength(VALID)]);
  });

  it('keeps a complete append and exit code 0 when printing the success line fails', async () => {
    const expected = await writtenWider();
    const file = put('memory.jsonl', VALID);
    let err = '';
    const code = await main(['write', file, WIDER_ID, put('data.json', DATA), DATE], {
      stdout: () => {
        throw new Error(`EPIPE ${MARKER}`);
      },
      stderr: (s) => void (err += s),
    });
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(readFileSync(file).equals(expected)).toBe(true);
    const show = await run(['show', file]);
    expect(show.out).toContain('| ema-cross | hour | fx-12 | 2 | 2 | 1.18 | waiting for a result |');
    expect(show.out).not.toContain(WIDER_ID);
  });

  it('still reports a failed write when cutting back fails too', async () => {
    fsSpy.write = 'partial-fail';
    fsSpy.failTruncate = true;
    const file = put('memory.jsonl', VALID);
    expect(await run(['write', file, WIDER_ID, put('data.json', DATA), DATE])).toEqual({ code: 1, out: '', err: 'cannot write the memory file\n' });
    expect(fsSpy.truncates).toEqual([Buffer.byteLength(VALID)]);
    // The cut failed, so the partial bytes stay: exactly the first 10 bytes of the append.
    const after = readFileSync(file);
    expect(after.length).toBe(Buffer.byteLength(VALID) + 10);
    expect(after.subarray(Buffer.byteLength(VALID)).toString('utf8')).toBe(strategyLine.slice(0, 10));
  });
});

describe('generate command: module', () => {
  it('importing the command writes nothing and leaves the exit code alone', async () => {
    const out = vi.spyOn(process.stdout, 'write');
    const err = vi.spyOn(process.stderr, 'write');
    const exitCode = process.exitCode;
    try {
      vi.resetModules();
      const fresh = await import('../src/generate/cli');
      expect(typeof fresh.main).toBe('function');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(out).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(exitCode);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  it('knows when it is the entry point', () => {
    const real = put('cli.js', '');
    const url = pathToFileURL(real).href;
    expect(isEntryPoint(true, 'file:///nowhere.js', undefined)).toBe(true);
    expect(isEntryPoint(false, url, real)).toBe(false);
    expect(isEntryPoint(undefined, url, real)).toBe(true);
    expect(isEntryPoint(undefined, url, real.slice(0, -3))).toBe(true);
    expect(isEntryPoint(undefined, url, path('other.js'))).toBe(false);
    expect(isEntryPoint(undefined, url, '')).toBe(false);
    expect(isEntryPoint(undefined, url, 7)).toBe(false);
    expect(isEntryPoint(undefined, 'not a url', real)).toBe(false);
  });

  it('drops stream errors such as EPIPE once ignoreStreamErrors is attached', async () => {
    const { PassThrough } = process.getBuiltinModule('node:stream');
    const a = new PassThrough();
    const b = new PassThrough();
    ignoreStreamErrors(a, b);
    const epipe = () => Object.assign(new Error(`write EPIPE ${MARKER}`), { code: 'EPIPE' });
    // Nothing may reach the process streams: no message, no marker, no stack.
    const processOut = vi.spyOn(process.stdout, 'write');
    const processErr = vi.spyOn(process.stderr, 'write');
    const out: string[] = [];
    const err: string[] = [];
    const io = (i: number) => ({
      stdout: (s: string) => {
        out[i] = (out[i] ?? '') + s;
        a.write(s);
      },
      stderr: (s: string) => {
        err[i] = (err[i] ?? '') + s;
        b.write(s);
      },
    });
    let codes: number[] = [];
    try {
      expect(() => a.emit('error', epipe())).not.toThrow();
      expect(() => b.emit('error', epipe())).not.toThrow();
      a.destroy();
      b.destroy();
      // Writing to the destroyed streams makes them fail again, later: that too must stay silent.
      codes = [await main(['show', put('memory.jsonl', VALID)], io(0)), await main([], io(1))];
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(processOut).not.toHaveBeenCalled();
      expect(processErr).not.toHaveBeenCalled();
    } finally {
      processOut.mockRestore();
      processErr.mockRestore();
    }
    expect(codes).toEqual([0, 2]);
    expect([out[0], err[0]]).toEqual([showOutput(VALID), undefined]);
    expect(out[1]).toBeUndefined();
    expect(err[1]).toMatch(/^Usage:\n/);
    for (const s of [...out, ...err]) expectPrivate(s ?? '');
    expect(a.listenerCount('error')).toBe(1);
    expect(b.listenerCount('error')).toBe(1);
  });
});

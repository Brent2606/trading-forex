import { execFileSync } from 'node:child_process';
import { constants, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { analyse, parseInput, toResultRecord } from '../src/diagnosis/analyse';
import { ignoreStreamErrors, main } from '../src/diagnosis/cli';
import { renderDiagnosis } from '../src/diagnosis/report';
import { validateRecord } from '../src/memory/validate';

/**
 * Records every open, descriptor stat, read and close of the command. A test can make reads short or failing, make
 * them pretend to fill the buffer without touching the disk, report another size from fstat, and name a FIFO whose
 * blocking open fails at once instead of hanging the test.
 */
const fsSpy = vi.hoisted(() => ({
  opens: [] as { path: string; flags: unknown }[],
  fds: [] as number[],
  fstats: [] as unknown[],
  reads: [] as { fd: unknown; length: number }[],
  closes: [] as unknown[],
  maxRead: undefined as number | undefined,
  failRead: false,
  fakeRead: false,
  statSize: undefined as number | undefined,
  fifo: undefined as string | undefined,
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: ((...a: Parameters<typeof fs.openSync>) => {
      const path = String(a[0]);
      fsSpy.opens.push({ path, flags: a[1] });
      if (path === fsSpy.fifo && (typeof a[1] !== 'number' || (a[1] & fs.constants.O_NONBLOCK) === 0)) throw new Error('a blocking open of the FIFO would hang');
      const fd = fs.openSync(...a);
      fsSpy.fds.push(fd);
      return fd;
    }) as typeof fs.openSync,
    fstatSync: ((...a: Parameters<typeof fs.fstatSync>) => {
      fsSpy.fstats.push(a[0]);
      const s = fs.fstatSync(...a);
      if (fsSpy.statSize !== undefined && s) (s as { size: number }).size = fsSpy.statSize;
      return s;
    }) as typeof fs.fstatSync,
    readSync: ((fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null) => {
      fsSpy.reads.push({ fd, length });
      if (fsSpy.failRead) throw Object.assign(new Error(`EIO: i/o error, read ${MARKER}`), { code: 'EIO' });
      if (fsSpy.fakeRead) return length;
      const n = fsSpy.maxRead === undefined ? length : Math.min(length, fsSpy.maxRead);
      return fs.readSync(fd, buffer, offset, n, position);
    }) as typeof fs.readSync,
    closeSync: ((fd: number) => {
      fsSpy.closes.push(fd);
      return fs.closeSync(fd);
    }) as typeof fs.closeSync,
  };
});

/** A marker that must never reach stdout or stderr: it is in the folder and file names, rejected values and keys. */
const MARKER = 'qx7marker';
const MAX = 256 * 1024 * 1024;
const root = mkdtempSync(join(tmpdir(), `diagnosis-cli-${MARKER}-`));
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  fsSpy.opens.length = 0;
  fsSpy.fds.length = 0;
  fsSpy.fstats.length = 0;
  fsSpy.reads.length = 0;
  fsSpy.closes.length = 0;
  fsSpy.maxRead = undefined;
  fsSpy.failRead = false;
  fsSpy.fakeRead = false;
  fsSpy.statSize = undefined;
  fsSpy.fifo = undefined;
});

let fileCount = 0;
const path = (name: string) => join(root, `${MARKER}-${++fileCount}-${name}`);
const put = (name: string, text: string | Buffer) => {
  const p = path(name);
  writeFileSync(p, text);
  return p;
};

function expectPrivate(text: string) {
  expect(text.toLowerCase()).not.toContain(MARKER);
  expect(text).not.toContain(root);
  expect(text).not.toContain(tmpdir());
  expect(text).not.toMatch(/EIO|Error|\n\s+at /);
}

async function run(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) });
  expectPrivate(out.join(''));
  expectPrivate(err.join(''));
  return { code, out: out.join(''), err: err.join('') };
}

/** One open of `file`, read-only and non-blocking, its descriptor inspected and closed. */
function expectOneOpen(file: string) {
  expect(fsSpy.opens).toEqual([{ path: file, flags: constants.O_RDONLY | constants.O_NONBLOCK }]);
  expect(fsSpy.fds).toHaveLength(1);
  expect(fsSpy.fstats).toEqual(fsSpy.fds);
  expect(fsSpy.closes).toEqual(fsSpy.fds);
  for (const r of fsSpy.reads) expect(r.fd).toBe(fsSpy.fds[0]);
}

const DAY = 86_400_000;
/** Monday 2025-01-06 10:00 UTC. */
const BASE = Date.UTC(2025, 0, 6, 10);
/** 15 trades of 3 R on one UTC day and 15 of 1 R on the next: a pass at target 2. */
const TRADES = Array.from({ length: 30 }, (_, i) => ({
  time: BASE + (i < 15 ? 0 : DAY) + (i % 15) * 60_000,
  symbol: i % 2 ? 'GBPUSD' : 'EURUSD',
  segment: 'test',
  rBefore: i < 15 ? 3 : 1,
  rAfter: i < 15 ? 3 : 1,
  regime: i % 3 ? 'trend-up' : null,
}));
const INPUT = { tries: 1, targetR: 2, checksFailed: false, trades: TRADES };
const VALID = JSON.stringify(INPUT);
const expectedAnalysis = () => {
  const p = parseInput(INPUT);
  if (!p.ok) throw new Error('fixture');
  return analyse(p.input);
};

const USAGE_LINES = ['analyse TRADES_FILE', 'record TRADES_FILE RESULT_ID TEST_ID DATE', 'npx vite build --ssr src/diagnosis/cli.ts --outDir <folder outside the checkout>', 'node <folder>/cli.js'];

describe('diagnosis command: usage', () => {
  it('prints the usage, returns 2 and opens nothing for an unknown command or a wrong number of operands', async () => {
    const f = put('trades.json', VALID);
    const cases = [[], ['help'], ['analyse'], ['analyse', f, f], ['record', f, 'result-1', 'test-1'], ['record', f, 'result-1', 'test-1', '2026-01-12', 'x'], ['ANALYSE', f], ['constructor', f], ['__proto__', f], [f]];
    for (const args of cases) {
      const r = await run(...args);
      expect(r.code, String(args.length)).toBe(2);
      expect(r.out).toBe('');
      for (const l of USAGE_LINES) expect(r.err).toContain(l);
    }
    expect(fsSpy.opens).toEqual([]);
  });
});

describe('diagnosis command: success', () => {
  it('writes the report for analyse', async () => {
    const f = put('trades.json', VALID);
    const r = await run('analyse', f);
    expect(r).toEqual({ code: 0, out: renderDiagnosis(expectedAnalysis()), err: '' });
    expect(r.out.startsWith('# Failure analysis\n')).toBe(true);
    expect(r.out).toContain('| EURUSD |');
    expectOneOpen(f);
  });

  it('writes the validated result record as one JSON line', async () => {
    const f = put('trades.json', VALID);
    const r = await run('record', f, 'result-1', 'test-1', '2026-01-12');
    const checked = validateRecord(toResultRecord(expectedAnalysis(), { id: 'result-1', test: 'test-1', at: '2026-01-12' }), 1);
    if (!checked.ok) throw new Error('fixture');
    expect(r).toEqual({ code: 0, out: `${JSON.stringify(checked.record)}\n`, err: '' });
    expect(r.out.startsWith('{"kind":"result","id":"result-1","at":"2026-01-12","test":"test-1","outcome":"passed","reasons":[],"border":false,"metrics":{"trades":30,"beforeCosts":{"meanR":2,"t":')).toBe(true);
    expect(r.out.endsWith(',"note":null}\n')).toBe(true);
    expect(r.out.split('\n')).toHaveLength(2);
    expectOneOpen(f);
  });
});

describe('diagnosis command: errors', () => {
  it('writes exactly one error line and returns 1', async () => {
    const bad = (name: string, text: string) => run('analyse', put(name, text));
    expect(await bad('array.json', '[]')).toEqual({ code: 1, out: '', err: 'not-object\n' });
    expect(await bad('tries.json', JSON.stringify({ ...INPUT, tries: 0 }))).toEqual({ code: 1, out: '', err: 'bad-value (tries)\n' });
    const symbol = JSON.stringify({ ...INPUT, trades: [TRADES[0], { ...TRADES[1], symbol: MARKER }] });
    expect(await bad('symbol.json', symbol)).toEqual({ code: 1, out: '', err: 'bad-value (trades.symbol, trade 1)\n' });
    expect(await bad('key.json', JSON.stringify({ ...INPUT, [MARKER]: MARKER }))).toEqual({ code: 1, out: '', err: 'unknown-field\n' });
    expect(await bad('text.txt', `not json ${MARKER}`)).toEqual({ code: 1, out: '', err: 'not-json\n' });
    expect(await bad('empty.json', '')).toEqual({ code: 1, out: '', err: 'not-json\n' });
    expect(await bad('bom.json', `\u{feff}${VALID}`)).toEqual({ code: 1, out: '', err: 'not-json\n' });
    expect(await run('analyse', put('latin1.json', Buffer.from([0x7b, 0xff, 0x7d])))).toEqual({ code: 1, out: '', err: 'not-json\n' });
    expect(await run('record', put('symbol.json', symbol), 'result-1', 'test-1', '2026-01-12')).toEqual({ code: 1, out: '', err: 'bad-value (trades.symbol, trade 1)\n' });
  });

  it('cannot read a missing file or a directory', async () => {
    const missing = path('missing.json');
    expect(await run('analyse', missing)).toEqual({ code: 1, out: '', err: 'cannot read the trades file\n' });
    expect(fsSpy.opens).toHaveLength(1);
    expect(fsSpy.closes).toEqual([]);
    const dir = path('folder');
    mkdirSync(dir);
    fsSpy.opens.length = 0;
    expect(await run('analyse', dir)).toEqual({ code: 1, out: '', err: 'cannot read the trades file\n' });
    expectOneOpen(dir);
    expect(fsSpy.reads).toEqual([]);
  });

  it('reports a memory validation error after the trades, without the given ID', async () => {
    const f = put('trades.json', VALID);
    expect(await run('record', f, `Bad_${MARKER}`, 'test-1', '2026-01-12')).toEqual({ code: 1, out: '', err: 'bad-value (id)\n' });
    expect(await run('record', f, 'result-1', `x${MARKER}!`, '2026-01-12')).toEqual({ code: 1, out: '', err: 'bad-value (test)\n' });
    expect(await run('record', f, 'result-1', 'test-1', '2026-13-01')).toEqual({ code: 1, out: '', err: 'bad-value (at)\n' });
    // Bad trades win over a bad ID.
    expect(await run('record', put('tries.json', JSON.stringify({ ...INPUT, tries: 0 })), 'Bad_ID', 'test-1', '2026-01-12')).toEqual({ code: 1, out: '', err: 'bad-value (tries)\n' });
    expect(await run('record', path('missing.json'), 'Bad_ID', 'test-1', '2026-01-12')).toEqual({ code: 1, out: '', err: 'cannot read the trades file\n' });
  });
});

describe('diagnosis command: reading the file', () => {
  it('rejects an oversized file from its size before any read', async () => {
    const big = put('big.json', '');
    truncateSync(big, MAX + 1);
    expect(await run('analyse', big)).toEqual({ code: 1, out: '', err: 'file-too-large\n' });
    expectOneOpen(big);
    expect(fsSpy.reads).toEqual([]);
  });

  it('stops at 256 MiB plus one byte when the file grows past its reported size', async () => {
    const f = put('grows.json', VALID);
    fsSpy.fakeRead = true;
    fsSpy.statSize = 10;
    expect(await run('analyse', f)).toEqual({ code: 1, out: '', err: 'file-too-large\n' });
    expect(fsSpy.reads.reduce((s, r) => s + r.length, 0)).toBe(MAX + 1);
    expect(fsSpy.reads[fsSpy.reads.length - 1].length).toBe(1);
    expectOneOpen(f);
  });

  it('reads through EOF with short reads and a reported size that differs from the bytes', async () => {
    const f = put('trades.json', VALID);
    const want = { code: 0, out: renderDiagnosis(expectedAnalysis()), err: '' };
    fsSpy.maxRead = 7;
    expect(await run('analyse', f)).toEqual(want);
    expect(fsSpy.reads.length).toBe(Math.ceil(VALID.length / 7) + 1);
    expectOneOpen(f);
    for (const size of [0, 3, VALID.length - 1, VALID.length + 1, 10_000_000]) {
      fsSpy.opens.length = fsSpy.fds.length = fsSpy.fstats.length = fsSpy.reads.length = fsSpy.closes.length = 0;
      fsSpy.statSize = size;
      expect(await run('analyse', f)).toEqual(want);
      expectOneOpen(f);
    }
  });

  it('decodes UTF-8 after the last read, so a character split across reads stays whole', async () => {
    const text = JSON.stringify({ ...INPUT, ['é€\u{1f600}']: 1 });
    const f = put('utf8.json', text);
    fsSpy.maxRead = 1;
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(await run('analyse', f)).toEqual({ code: 1, out: '', err: 'unknown-field\n' });
      expect(parse.mock.calls.map((c) => c[0])).toEqual([text]);
    } finally {
      parse.mockRestore();
    }
    expect(fsSpy.reads.length).toBe(Buffer.byteLength(text) + 1);
    expectOneOpen(f);
  });

  it('closes the descriptor after a failed read', async () => {
    const f = put('trades.json', VALID);
    fsSpy.failRead = true;
    expect(await run('analyse', f)).toEqual({ code: 1, out: '', err: 'cannot read the trades file\n' });
    expectOneOpen(f);
    expect(fsSpy.reads).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('refuses a FIFO at once', async () => {
    const fifo = path('pipe.json');
    execFileSync('mkfifo', [fifo]);
    fsSpy.fifo = fifo;
    const started = performance.now();
    expect(await run('analyse', fifo)).toEqual({ code: 1, out: '', err: 'cannot read the trades file\n' });
    expect(performance.now() - started).toBeLessThan(1000);
    expectOneOpen(fifo);
    expect(fsSpy.reads).toEqual([]);
  });
});

describe('diagnosis command: as a program', () => {
  it('does nothing when it is only imported', async () => {
    vi.resetModules();
    const write = vi.spyOn(process.stdout, 'write');
    const ewrite = vi.spyOn(process.stderr, 'write');
    const before = process.exitCode;
    const listeners = [process.stdout.listenerCount('error'), process.stderr.listenerCount('error')];
    try {
      const mod = await import('../src/diagnosis/cli');
      expect(typeof mod.main).toBe('function');
      expect(write).not.toHaveBeenCalled();
      expect(ewrite).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(before);
      expect([process.stdout.listenerCount('error'), process.stderr.listenerCount('error')]).toEqual(listeners);
      expect(fsSpy.opens).toEqual([]);
    } finally {
      write.mockRestore();
      ewrite.mockRestore();
    }
  });

  it('leaves process.exitCode alone when main returns an error', async () => {
    const before = process.exitCode;
    expect((await run('analyse', path('missing.json'))).code).toBe(1);
    expect((await run('nope')).code).toBe(2);
    expect(process.exitCode).toBe(before);
  });

  it('ignores stream errors such as EPIPE quietly', () => {
    const a = new PassThrough();
    const b = new PassThrough();
    expect(() => a.emit('error', new Error('unhandled'))).toThrow();
    ignoreStreamErrors(a, b);
    const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(() => a.emit('error', epipe())).not.toThrow();
    expect(() => b.emit('error', epipe())).not.toThrow();
    expect(a.read()).toBeNull();
    expect(b.read()).toBeNull();
    expect(b.listenerCount('error')).toBe(1);
  });
});

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { isEntryPoint, main } from '../src/memory/cli';

/**
 * Records the paths the command opens, lets a test run `onOpen` just before a path is opened (to swap the file
 * there, as another process could) and lets a test make its next write fail, as a full disk would.
 */
const fsSpy = vi.hoisted(() => ({ reads: [] as string[], failWrite: false, zeroWrites: 0, onOpen: undefined as ((p: string, flags: unknown) => void) | undefined }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: ((...a: Parameters<typeof fs.openSync>) => {
      fsSpy.reads.push(String(a[0]));
      fsSpy.onOpen?.(String(a[0]), a[1]);
      return fs.openSync(...a);
    }) as typeof fs.openSync,
    writeSync: ((...a: Parameters<typeof fs.writeSync>) => {
      // The exception text holds the marker: the command must not pass it on.
      if (fsSpy.failWrite) throw Object.assign(new Error(`ENOSPC: no space left on device, write ${MARKER}`), { code: 'ENOSPC' });
      // A write that makes no progress, counted so a command that keeps retrying is seen; bounded so it cannot hang.
      if (fsSpy.zeroWrites > 0) {
        if (++fsSpy.zeroWrites > 100) throw new Error('retried a zero-byte write too often');
        return 0;
      }
      return (fs.writeSync as (...b: unknown[]) => number)(...a);
    }) as typeof fs.writeSync,
  };
});

/** A marker that must never reach stdout or stderr: it is in notes, rejected keys, the folder and the file names. */
const MARKER = 'qx7marker';
const MAX = 32 * 1024 * 1024;
const root = mkdtempSync(join(tmpdir(), `memory-cli-${MARKER}-`));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let fileCount = 0;
/** A new path in the temporary folder, with the marker in its name. */
const path = (name: string) => join(root, `${MARKER}-${++fileCount}-${name}`);
const put = (name: string, text: string | Buffer) => {
  const p = path(name);
  writeFileSync(p, text);
  return p;
};

/** Checks that a command's output holds no marker, path, note or exception text. */
function expectPrivate(text: string) {
  expect(text).not.toContain(MARKER);
  expect(text).not.toContain(root);
  expect(text).not.toContain(tmpdir());
  expect(text).not.toMatch(/ENOSPC|Error:|\n\s+at /);
}

/** Runs one command and checks both of its streams for private data before returning them. */
async function run(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) });
  expectPrivate(out.join(''));
  expectPrivate(err.join(''));
  return { code, out: out.join(''), err: err.join('') };
}

const strategy = (id: string) => ({ kind: 'strategy', id, at: '2026-01-05', name: `Rule ${id}`, family: 'breakout', genome: null });
const test = (id: string, strategies: string[], plan = 'Plan made before the run.') => ({
  kind: 'test',
  id,
  at: '2026-01-10',
  question: 'Is there an edge?',
  retrospective: false,
  plan,
  direction: { info: 'price', timescale: 'day', market: 'EURUSD' },
  data: { synthetic: true, source: 'generated', from: '2025-01-01', to: '2025-12-31', unseen: true },
  tries: 3,
  strategies,
  code: null,
});
const result = (id: string, testId: string) => ({
  kind: 'result',
  id,
  at: '2026-01-12',
  test: testId,
  outcome: 'failed',
  reasons: ['too-little-evidence'],
  border: false,
  metrics: { trades: 10, beforeCosts: { meanR: 0.05, t: 0.4 }, afterCosts: { meanR: -0.01, t: -0.1 }, minDetectableR: 0.3 },
  note: `Result note ${MARKER}`,
});
const correction = (id: string, corrects: string) => ({ kind: 'correction', id, at: '2026-01-15', corrects, note: `Correction note ${MARKER}` });
const lines = (...values: unknown[]) => values.map((v) => JSON.stringify(v) + '\n').join('');
const GENOME = { strategy: 'ema-cross', params: { fast: 7, slow: 23 }, slAtr: 1.25, tpAtr: 2.5, trend: 50, exitOnOpposite: true, sessions: 31, vol: 2 };

/** A valid memory of four records, the two notes holding the marker. */
const VALID = lines(strategy('rule-a'), test('test-1', ['rule-a']), result('result-1', 'test-1'), correction('fix-1', 'result-1'));

describe('memory command: usage', () => {
  it('prints the usage and returns 2 for an unknown command or the wrong number of operands', async () => {
    const file = put('memory.jsonl', VALID);
    for (const args of [[], ['help'], ['check'], ['check', file, file], ['report'], ['add', file], ['add', file, file, file], ['fingerprint'], ['constructor', file], ['__proto__', file], ['CHECK', file]]) {
      const r = await run(...args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.out).toBe('');
      expect(r.err).toContain('check FILE');
      expect(r.err).toContain('report FILE');
      expect(r.err).toContain('add FILE RECORD_FILE');
      expect(r.err).toContain('fingerprint GENOME_FILE');
      expect(r.err).toContain('One writer at a time is assumed');
      expect(r.err).toContain('npx vite build --ssr src/memory/cli.ts --outDir <folder outside the checkout>\n  node <folder>/cli.js');
    }
  });
});

describe('memory command: check and report', () => {
  it('acknowledges a valid memory and an empty file', async () => {
    expect(await run('check', put('memory.jsonl', VALID))).toEqual({ code: 0, out: 'ok: 4 records\n', err: '' });
    expect(await run('check', put('empty.jsonl', ''))).toEqual({ code: 0, out: 'ok: 0 records\n', err: '' });
  });

  it('lists structured errors for an invalid memory, never the text of the bad line', async () => {
    const bad = put('bad.jsonl', lines(strategy('rule-a')) + `{"note":"${MARKER}"\n` + lines({ ...strategy('rule-b'), [MARKER]: 1 }, result('result-1', 'test-9')) + `"${MARKER}"`);
    const want = 'line 2: not-json\nline 3: unknown-field\nline 4: unknown-reference (test)\nline 5: not-object\nline 5: no-final-newline\n';
    expect(await run('check', bad)).toEqual({ code: 1, out: '', err: want });
    expect(await run('report', bad)).toEqual({ code: 1, out: '', err: want });
  });

  it('reports a valid memory as Markdown', async () => {
    const r = await run('report', put('memory.jsonl', VALID));
    expect(r.code).toBe(0);
    expect(r.err).toBe('');
    expect(r.out.split('\n').filter((l) => l.startsWith('#'))).toEqual(['# Research memory', '## Failure reasons', '## Directions', '## Strategies', '## Evidence']);
    expect(r.out).toContain('| rule-a | Rule rule-a | breakout | 1 | – |');
  });

  it('cannot read a missing file, a folder or a file that is not valid UTF-8', async () => {
    const dir = path('folder');
    mkdirSync(dir);
    for (const p of [dir, path('missing.jsonl'), put('latin1.jsonl', Buffer.from([0x7b, 0xe9, 0x7d, 0x0a]))]) {
      expect(await run('check', p)).toEqual({ code: 1, out: '', err: 'cannot read the memory file\n' });
      expect(await run('report', p)).toEqual({ code: 1, out: '', err: 'cannot read the memory file\n' });
    }
  });

  it('refuses a file over 32 MiB before reading it', async () => {
    const big = put('big.jsonl', '');
    truncateSync(big, MAX + 1);
    fsSpy.reads.length = 0;
    expect(await run('check', big)).toEqual({ code: 1, out: '', err: 'line 0: file-too-large\n' });
    expect(await run('report', big)).toEqual({ code: 1, out: '', err: 'line 0: file-too-large\n' });
    expect(fsSpy.reads).not.toContain(big);
  });
});

describe('memory command: add', () => {
  it('creates a missing memory file and appends to it, one canonical line at a time', async () => {
    const file = path('memory.jsonl');
    const records = [strategy('rule-a'), test('test-1', ['rule-a']), result('result-1', 'test-1'), correction('fix-1', 'result-1')];
    let expected = '';
    for (const [i, record] of records.entries()) {
      // Keys in another order and whitespace around the value: the line is still canonical.
      const reversed = Object.fromEntries(Object.entries(record).reverse());
      const r = await run('add', file, put(`record-${i}.json`, `\n  ${JSON.stringify(reversed, null, 2)}\n\t`));
      expect(r).toEqual({ code: 0, out: `added ${record.id}\n`, err: '' });
      expected += JSON.stringify(record) + '\n';
      expect(readFileSync(file, 'utf8')).toBe(expected);
    }
    expect(expected).toBe(VALID);
    expect(await run('check', file)).toEqual({ code: 0, out: 'ok: 4 records\n', err: '' });
  });

  it('refuses an invalid candidate with the next line number and keeps the file byte for byte', async () => {
    const file = put('memory.jsonl', VALID);
    const before = readFileSync(file);
    const cases: [string, string][] = [
      ['{"kind":', 'line 5: not-json\n'],
      ['{} {}', 'line 5: not-json\n'],
      ['', 'line 5: not-json\n'],
      ['[1]', 'line 5: not-object\n'],
      [`"${MARKER}"`, 'line 5: not-object\n'],
      [JSON.stringify({ ...strategy('rule-b'), [MARKER]: true }), 'line 5: unknown-field\n'],
      [JSON.stringify(strategy('rule-a')), 'line 5: duplicate-id\n'],
      [JSON.stringify(result('result-2', 'test-9')), 'line 5: unknown-reference (test)\n'],
      [JSON.stringify(correction('fix-2', 'result-1')), 'line 5: withdrawn-reference (corrects)\n'],
      [JSON.stringify(correction('fix-2', 'fix-1')), 'line 5: unknown-reference (corrects)\n'],
      [JSON.stringify({ ...correction('fix-2', 'test-1'), note: `${MARKER}\u{0007}` }), 'line 5: bad-value (note)\n'],
    ];
    for (const [text, err] of cases) {
      expect(await run('add', file, put('record.json', text)), text).toEqual({ code: 1, out: '', err });
      expect(readFileSync(file).equals(before)).toBe(true);
    }
  });

  it('numbers candidate errors from 1 for a missing memory and leaves it missing', async () => {
    const file = path('absent.jsonl');
    expect(await run('add', file, put('record.json', '{"kind"'))).toEqual({ code: 1, out: '', err: 'line 1: not-json\n' });
    expect(await run('add', file, put('record.json', 'null'))).toEqual({ code: 1, out: '', err: 'line 1: not-object\n' });
    expect(await run('add', file, put('record.json', JSON.stringify(test('test-1', ['rule-a']))))).toEqual({ code: 1, out: '', err: 'line 1: unknown-reference (strategies)\n' });
    expect(await run('add', file, path('missing-record.json'))).toEqual({ code: 1, out: '', err: 'cannot read the record file\n' });
    expect(existsSync(file)).toBe(false);
  });

  it('refuses to add to an invalid memory file and keeps it byte for byte', async () => {
    const text = VALID + `{"note":"${MARKER}"\n`;
    const file = put('bad.jsonl', text);
    expect(await run('add', file, put('record.json', JSON.stringify(strategy('rule-b'))))).toEqual({ code: 1, out: '', err: 'line 5: not-json\n' });
    const unterminated = put('unterminated.jsonl', VALID.slice(0, -1));
    expect(await run('add', unterminated, put('record.json', JSON.stringify(strategy('rule-b'))))).toEqual({ code: 1, out: '', err: 'line 4: no-final-newline\n' });
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(readFileSync(unterminated, 'utf8')).toBe(VALID.slice(0, -1));
  });

  it('refuses a link, also a dangling one, and anything else that is not a regular file', async () => {
    const target = put('target.jsonl', VALID);
    const link = path('link.jsonl');
    symlinkSync(target, link);
    const dangling = path('dangling.jsonl');
    const nowhere = path('nowhere.jsonl');
    symlinkSync(nowhere, dangling);
    const dir = path('folder');
    mkdirSync(dir);
    const record = put('record.json', JSON.stringify(strategy('rule-b')));
    for (const dest of [link, dangling, dir]) {
      expect(await run('add', dest, record)).toEqual({ code: 1, out: '', err: 'the memory file is not a regular file\n' });
    }
    expect(readFileSync(target, 'utf8')).toBe(VALID);
    expect(existsSync(nowhere)).toBe(false);
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    // Reading through a link is fine for check.
    expect(await run('check', link)).toEqual({ code: 0, out: 'ok: 4 records\n', err: '' });
  });

  it('cannot read a record file that is a folder, missing or too large, and never reads the large one', async () => {
    const file = put('memory.jsonl', VALID);
    const dir = path('folder');
    mkdirSync(dir);
    expect(await run('add', file, dir)).toEqual({ code: 1, out: '', err: 'cannot read the record file\n' });
    expect(await run('add', file, path('missing.json'))).toEqual({ code: 1, out: '', err: 'cannot read the record file\n' });
    const big = put('big.json', '');
    truncateSync(big, MAX + 1);
    fsSpy.reads.length = 0;
    expect(await run('add', file, big)).toEqual({ code: 1, out: '', err: 'line 0: file-too-large\n' });
    expect(fsSpy.reads).not.toContain(big);
    expect(readFileSync(file, 'utf8')).toBe(VALID);
  });

  it('refuses a memory file over 32 MiB before reading it and keeps its size', async () => {
    const big = put('big.jsonl', '');
    truncateSync(big, MAX + 1);
    fsSpy.reads.length = 0;
    expect(await run('add', big, put('record.json', JSON.stringify(strategy('rule-b'))))).toEqual({ code: 1, out: '', err: 'line 0: file-too-large\n' });
    expect(fsSpy.reads).not.toContain(big);
    expect(statSync(big).size).toBe(MAX + 1);
  });

  it('appends up to exactly 32 MiB and refuses one byte more', async () => {
    const record = strategy('rule-z');
    const next = JSON.stringify(record) + '\n';
    // Fill the file with valid tests so that exactly the next line still fits.
    const lineOf = (i: number, planLength: number) => JSON.stringify(test(`t-${String(i).padStart(6, '0')}`, [], 'p'.repeat(planLength))) + '\n';
    const minLine = lineOf(0, 1).length;
    const maxLine = lineOf(0, 4000).length;
    const parts: string[] = [];
    let size = 0;
    let i = 0;
    while (MAX - next.length - size > 2 * maxLine) {
      parts.push(lineOf(i++, 4000));
      size += maxLine;
    }
    const rest = MAX - next.length - size;
    const first = Math.ceil(rest / 2);
    for (const length of [first, rest - first]) {
      expect(length).toBeGreaterThanOrEqual(minLine);
      parts.push(lineOf(i++, length - minLine + 1));
      size += length;
    }
    expect(size + next.length).toBe(MAX);
    const file = put('full.jsonl', parts.join(''));
    parts.length = 0;
    expect(statSync(file).size).toBe(MAX - next.length);
    expect(await run('add', file, put('record.json', JSON.stringify(record)))).toEqual({ code: 0, out: 'added rule-z\n', err: '' });
    expect(statSync(file).size).toBe(MAX);
    expect(await run('check', file)).toEqual({ code: 0, out: `ok: ${i + 1} records\n`, err: '' });
    expect(await run('add', file, put('record.json', JSON.stringify(strategy('rule-y'))))).toEqual({ code: 1, out: '', err: 'line 0: file-too-large\n' });
    expect(statSync(file).size).toBe(MAX);
    rmSync(file);
  });

  it('reports a failed write with a fixed message', async () => {
    const file = put('memory.jsonl', VALID);
    fsSpy.failWrite = true;
    try {
      expect(await run('add', file, put('record.json', JSON.stringify(strategy('rule-b'))))).toEqual({ code: 1, out: '', err: 'cannot write the memory file\n' });
    } finally {
      fsSpy.failWrite = false;
    }
    expect(readFileSync(file, 'utf8')).toBe(VALID);
  });

  it('reports a write that makes no progress instead of retrying it, for an append and a creation', async () => {
    const file = put('memory.jsonl', VALID);
    const created = path('created.jsonl');
    const record = put('record.json', JSON.stringify(strategy('rule-b')));
    for (const dest of [file, created]) {
      fsSpy.zeroWrites = 1;
      try {
        expect(await run('add', dest, record)).toEqual({ code: 1, out: '', err: 'cannot write the memory file\n' });
        // One write that returned 0, then no retry.
        expect(fsSpy.zeroWrites).toBe(2);
      } finally {
        fsSpy.zeroWrites = 0;
      }
    }
    expect(readFileSync(file, 'utf8')).toBe(VALID);
    expect(readFileSync(created, 'utf8')).toBe('');
  });

  it('refuses a memory file swapped for a link just before it is read, and never reads the linked file', async () => {
    const file = put('memory.jsonl', VALID);
    // Holds rule-b already: read through the link, it would give a duplicate-id error instead.
    const other = lines(strategy('rule-b'));
    const target = put('target.jsonl', other);
    const record = put('record.json', JSON.stringify(strategy('rule-b')));
    fsSpy.onOpen = (p) => {
      if (p !== file) return;
      rmSync(file);
      symlinkSync(target, file);
    };
    try {
      expect(await run('add', file, record)).toEqual({ code: 1, out: '', err: 'the memory file is not a regular file\n' });
    } finally {
      fsSpy.onOpen = undefined;
    }
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(other);
  });

  it('refuses to read a memory file replaced by another regular file after it was checked', async () => {
    const file = put('memory.jsonl', VALID);
    const spare = put('spare.jsonl', VALID);
    const record = put('record.json', JSON.stringify(strategy('rule-b')));
    fsSpy.onOpen = (p) => {
      if (p === file && existsSync(spare)) renameSync(spare, file);
    };
    try {
      expect(await run('add', file, record)).toEqual({ code: 1, out: '', err: 'cannot read the memory file\n' });
    } finally {
      fsSpy.onOpen = undefined;
    }
    expect(readFileSync(file, 'utf8')).toBe(VALID);
  });

  it('refuses to append when the memory file was replaced by another of the same size after it was checked', async () => {
    const file = put('memory.jsonl', VALID);
    // Same size, but it holds rule-b already: appending rule-b there would make the memory invalid.
    const other = lines(strategy('rule-b'), test('test-1', ['rule-b']), result('result-1', 'test-1'), correction('fix-1', 'result-1'));
    expect(other.length).toBe(VALID.length);
    const spare = put('spare.jsonl', other);
    let opens = 0;
    fsSpy.onOpen = (p) => {
      // The first open reads the memory file, the second reads the record, the third appends.
      if (p === file && ++opens === 2) renameSync(spare, file);
    };
    try {
      expect(await run('add', file, put('record.json', JSON.stringify(strategy('rule-b'))))).toEqual({ code: 1, out: '', err: 'cannot write the memory file\n' });
    } finally {
      fsSpy.onOpen = undefined;
    }
    expect(opens).toBe(2);
    expect(readFileSync(file, 'utf8')).toBe(other);
  });

  it('does not hang when the memory file is replaced by a named pipe just before the append', async () => {
    const file = put('memory.jsonl', VALID);
    const record = put('record.json', JSON.stringify(strategy('rule-b')));
    let appendFlags: unknown;
    fsSpy.onOpen = (p, flags) => {
      if (p !== file || typeof flags !== 'number' || (flags & constants.O_WRONLY) === 0) return;
      appendFlags = flags;
      rmSync(file);
      // Only a non-blocking open may meet the pipe: a blocking one would wait for a reader forever, so the test
      // leaves the path absent instead and the flag check below fails without hanging.
      if ((flags & constants.O_NONBLOCK) !== 0) execFileSync('mkfifo', [file]);
    };
    try {
      expect(await run('add', file, record)).toEqual({ code: 1, out: '', err: 'cannot write the memory file\n' });
    } finally {
      fsSpy.onOpen = undefined;
    }
    expect(typeof appendFlags === 'number' && (appendFlags & constants.O_NONBLOCK) !== 0).toBe(true);
    expect(lstatSync(file).isFIFO()).toBe(true);
  });

  it('checks the file it opened, not only the path checked before', async () => {
    const file = put('memory.jsonl', VALID);
    const record = put('record.json', JSON.stringify(strategy('rule-b')));
    fsSpy.onOpen = (p) => {
      if (p === record) {
        rmSync(record);
        mkdirSync(record);
      }
    };
    try {
      expect(await run('add', file, record)).toEqual({ code: 1, out: '', err: 'cannot read the record file\n' });
    } finally {
      fsSpy.onOpen = undefined;
    }
    expect(readFileSync(file, 'utf8')).toBe(VALID);
  });
});

describe('memory command: fingerprint', () => {
  it('prints the fingerprint of a valid genome', async () => {
    expect(await run('fingerprint', put('genome.json', ` ${JSON.stringify(GENOME)}\n`))).toEqual({ code: 0, out: 'genome-684767677458d1e3\n', err: '' });
  });

  it('gives structured errors on line 1 for bad JSON or an invalid genome', async () => {
    expect(await run('fingerprint', put('genome.json', '{"strategy":'))).toEqual({ code: 1, out: '', err: 'line 1: not-json\n' });
    expect(await run('fingerprint', put('genome.json', '[]'))).toEqual({ code: 1, out: '', err: 'line 1: not-object\n' });
    expect(await run('fingerprint', put('genome.json', JSON.stringify({ ...GENOME, vol: 7 })))).toEqual({ code: 1, out: '', err: 'line 1: bad-value (vol)\n' });
    expect(await run('fingerprint', put('genome.json', JSON.stringify({ ...GENOME, [MARKER]: 1 })))).toEqual({ code: 1, out: '', err: 'line 1: unknown-field\n' });
    expect(await run('fingerprint', put('genome.json', JSON.stringify({ ...GENOME, params: { [MARKER + '_']: 1 } })))).toEqual({ code: 1, out: '', err: 'line 1: bad-value (params)\n' });
  });

  it('cannot read a folder, a missing file or a file over 32 MiB', async () => {
    const dir = path('folder');
    mkdirSync(dir);
    expect(await run('fingerprint', dir)).toEqual({ code: 1, out: '', err: 'cannot read the genome file\n' });
    expect(await run('fingerprint', path('missing.json'))).toEqual({ code: 1, out: '', err: 'cannot read the genome file\n' });
    const big = put('big.json', '');
    truncateSync(big, MAX + 1);
    fsSpy.reads.length = 0;
    expect(await run('fingerprint', big)).toEqual({ code: 1, out: '', err: 'line 0: file-too-large\n' });
    expect(fsSpy.reads).not.toContain(big);
  });
});

describe('memory command: as a program', () => {
  it('does nothing when it is only imported', async () => {
    vi.resetModules();
    const write = vi.spyOn(process.stdout, 'write');
    const ewrite = vi.spyOn(process.stderr, 'write');
    const before = process.exitCode;
    try {
      const mod = await import('../src/memory/cli');
      expect(typeof mod.main).toBe('function');
      expect(write).not.toHaveBeenCalled();
      expect(ewrite).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(before);
    } finally {
      write.mockRestore();
      ewrite.mockRestore();
    }
  });

  it('leaves process.exitCode alone when main returns an error', async () => {
    const before = process.exitCode;
    expect((await run('check', path('missing.jsonl'))).code).toBe(1);
    expect((await run('nope')).code).toBe(2);
    expect(process.exitCode).toBe(before);
  });

  it('knows its own module and never throws', () => {
    const dir = path('entry');
    mkdirSync(dir);
    writeFileSync(join(dir, 'mod.js'), '');
    const url = pathToFileURL(join(dir, 'mod.js')).href;
    expect(isEntryPoint(undefined, url, join(dir, 'mod.js'))).toBe(true);
    expect(isEntryPoint(undefined, url, join(dir, 'mod'))).toBe(true);
    expect(isEntryPoint(undefined, url, join(dir, 'other.js'))).toBe(false);
    expect(isEntryPoint(undefined, url, undefined)).toBe(false);
    expect(isEntryPoint(undefined, 'not a url', join(dir, 'mod.js'))).toBe(false);
    expect(isEntryPoint(true, url, undefined)).toBe(true);
    expect(isEntryPoint(false, url, join(dir, 'mod.js'))).toBe(false);
  });

  it('runs once as a built program and prints only the memory acknowledgement, also quietly to a closed reader', async () => {
    const build = path('build');
    const built = spawnSync(process.execPath, [join(process.cwd(), 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--configLoader', 'runner', '--ssr', 'src/memory/cli.ts', '--outDir', build], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(built.status).toBe(0);
    const empty = put('empty.jsonl', '');
    const r = spawnSync(process.execPath, [join(build, 'cli.js'), 'check', empty], { encoding: 'utf8', timeout: 30_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('ok: 0 records\n');
    expect(r.stderr).toBe('');

    /** Runs the built program with the reader of one stream closed at once; resolves with the exit and the other stream. */
    const closed = (stream: 'stdout' | 'stderr', args: string[]) =>
      new Promise<{ code: number | null; other: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [join(build, 'cli.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('the built program did not exit'));
        }, 20_000);
        child[stream].destroy();
        let other = '';
        child[stream === 'stdout' ? 'stderr' : 'stdout'].on('data', (d: Buffer) => void (other += d.toString()));
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ code, other });
        });
      });
    const report = put('memory.jsonl', VALID);
    // An uncaught EPIPE would print a stack on stderr and exit 1 instead of the command's own code.
    expect(await closed('stdout', ['report', report])).toEqual({ code: 0, other: '' });
    expect(await closed('stderr', [])).toEqual({ code: 2, other: '' });
  }, 60_000);
});

describe('memory command: privacy', () => {
  it('never writes the marker, a path or a note to stdout or stderr, whatever the order of the tests', async () => {
    // run() checks both streams of every command in this file; this test runs a few on its own as well.
    const file = put('memory.jsonl', VALID);
    expect((await run('check', file)).code).toBe(0);
    expect((await run('report', file)).code).toBe(0);
    expect((await run('add', file, put('record.json', JSON.stringify({ ...strategy('rule-b'), [MARKER]: 1 })))).code).toBe(1);
    expect((await run('check', put('bad.jsonl', `{"note":"${MARKER}"\n`))).code).toBe(1);
    expect((await run('fingerprint', path('missing.json'))).code).toBe(1);
    expect(() => expectPrivate(`note ${MARKER}`)).toThrow();
  });
});

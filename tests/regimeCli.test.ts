import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { constants, existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { isEntryPoint, main } from '../src/regime/cli';

/**
 * Records every stat, open and close the command makes and lets a test run `onOpen` just before a path is opened
 * (to swap the file there, as another process could).
 */
const fsSpy = vi.hoisted(() => ({
  stats: [] as string[],
  opens: [] as { path: string; flags: unknown; fd: number }[],
  closes: [] as number[],
  onOpen: undefined as ((p: string, flags: unknown) => void) | undefined,
  /** When set, every read returns at most this many bytes and is recorded. */
  shortRead: 0,
  reads: [] as { buffer: unknown; offset: number; got: number }[],
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    statSync: ((...a: Parameters<typeof fs.statSync>) => {
      fsSpy.stats.push(String(a[0]));
      return fs.statSync(...a);
    }) as typeof fs.statSync,
    openSync: ((...a: Parameters<typeof fs.openSync>) => {
      fsSpy.onOpen?.(String(a[0]), a[1]);
      const fd = fs.openSync(...a);
      fsSpy.opens.push({ path: String(a[0]), flags: a[1], fd });
      return fd;
    }) as typeof fs.openSync,
    readSync: ((fd: number, buffer: Buffer, offset: number, length: number, position: null) => {
      if (!fsSpy.shortRead) return fs.readSync(fd, buffer, offset, length, position);
      const got = fs.readSync(fd, buffer, offset, Math.min(length, fsSpy.shortRead), position);
      fsSpy.reads.push({ buffer, offset, got });
      return got;
    }) as typeof fs.readSync,
    closeSync: ((fd: number) => {
      fsSpy.closes.push(fd);
      return fs.closeSync(fd);
    }) as typeof fs.closeSync,
  };
});

/** A marker that must never reach stdout or stderr: it is in the folder, the file names and a line of one file. */
const MARKER = 'rq4marker';
const root = mkdtempSync(join(tmpdir(), `regime-cli-${MARKER}-`));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const HOUR = 3_600_000;
/** Monday 5 January 2026, 00:00 UTC. */
const T0 = Date.UTC(2026, 0, 5);
const USAGE_BUILD = 'npx vite build --ssr src/regime/cli.ts --outDir <folder outside the checkout>';
const USAGE_RUN = 'node <folder>/cli.js forward PRICE_FILE [H ...]';
const MAX = 256 * 1024 * 1024;

let fileCount = 0;
/** A new path in the temporary folder, with the marker in its name. */
const path = (name: string) => join(root, `${MARKER}-${++fileCount}-${name}`);
const put = (name: string, text: string) => {
  const p = path(name);
  writeFileSync(p, text);
  return p;
};

interface Bar {
  o: number;
  h: number;
  l: number;
  c: number;
}

/** `count` synthetic bars `stepMs` apart from T0, as a CSV with a header; `edit` may change a bar before it is written. */
function csv(count: number, stepMs = HOUR, edit?: (i: number, b: Bar) => Bar, afterHeader = ''): string {
  const rows = ['date,open,high,low,close', ...(afterHeader ? [afterHeader] : [])];
  let prev = 1.1;
  for (let i = 0; i < count; i++) {
    const c = 1.1 + 0.01 * Math.sin(i / 7) + 0.004 * Math.sin(i / 2.3) + 0.002 * Math.cos(i * 1.7);
    let b: Bar = { o: prev, h: Math.max(prev, c) + 0.0006, l: Math.min(prev, c) - 0.0006, c };
    prev = c;
    if (edit) b = edit(i, b);
    const stamp = new Date(T0 + i * stepMs).toISOString().slice(0, 16).replace('T', ' ');
    rows.push(`${stamp},${b.o},${b.h},${b.l},${b.c}`);
  }
  return rows.join('\n') + '\n';
}

/** Checks that a command's output holds no marker or path. */
function expectPrivate(text: string) {
  expect(text).not.toContain(MARKER);
  expect(text).not.toContain(root);
  expect(text).not.toContain(tmpdir());
  expect(text).not.toMatch(/Error|\n\s+at /);
}

/** Runs one command with captured streams and checks both for private data. */
async function run(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) });
  expectPrivate(out.join(''));
  expectPrivate(err.join(''));
  return { code, out: out.join(''), err: err.join('') };
}

const fail = (err: string) => ({ code: 1, out: '', err: `${err}\n` });
const headings = (md: string) => md.split('\n').filter((l) => l.startsWith('#'));
/** Opens of `p`, and whether each obtained descriptor was closed exactly once. */
function descriptorsOf(p: string) {
  const opens = fsSpy.opens.filter((o) => o.path === p);
  return { opens, closedOnce: opens.every((o) => fsSpy.closes.filter((fd) => fd === o.fd).length === 1) };
}

describe('regime command: success', () => {
  it('reports the default horizons for a valid hourly file, opening it once without blocking', async () => {
    const file = put('prices.csv', csv(700));
    fsSpy.opens.length = 0;
    fsSpy.closes.length = 0;
    const r = await run('forward', file);
    expect(r.code).toBe(0);
    expect(r.err).toBe('');
    expect(headings(r.out)).toEqual(['# Market regimes: what the label says about the next bars', '## After 1 bars', '## After 4 bars', '## After 24 bars']);
    expect(r.out).toContain('700 candles (0 rows skipped), from 2026-01-05T00:00:00.000Z to 2026-02-03T03:00:00.000Z; horizons 1, 4, 24 bars.');
    expect(r.out).toContain("Made-up and real prices are not told apart here; real prices are run only with the owner's approval.");
    // Labels exist from index 512 on, so some rows are populated.
    expect(r.out).toMatch(/\| [a-z]+-[a-z]+ \| [1-9][0-9]* \|/);
    const d = descriptorsOf(file);
    expect(d.opens).toHaveLength(1);
    expect(d.opens[0].flags).toBe(constants.O_RDONLY | constants.O_NONBLOCK);
    expect(d.closedOnce).toBe(true);
  });

  it('fills one buffer across short reads and still gives the same report', async () => {
    const file = put('prices.csv', csv(700));
    const whole = await run('forward', file);
    fsSpy.reads.length = 0;
    fsSpy.shortRead = 1000;
    let short: Awaited<ReturnType<typeof run>>;
    try {
      short = await run('forward', file);
    } finally {
      fsSpy.shortRead = 0;
    }
    expect(whole.code).toBe(0);
    expect(short).toEqual(whole);
    // The file is far below 1 MiB: every read, the last one at EOF included, goes into the same chunk, each
    // continuing where the previous read stopped.
    const reads = fsSpy.reads;
    expect(reads.length).toBeGreaterThan(10);
    expect(reads[reads.length - 1].got).toBe(0);
    for (let i = 1; i < reads.length; i++) {
      expect(reads[i].buffer).toBe(reads[0].buffer);
      expect(reads[i].offset).toBe(reads[i - 1].offset + reads[i - 1].got);
    }
  });

  it('keeps a supplied horizon order', async () => {
    const r = await run('forward', put('prices.csv', csv(650)), '24', '1', '7');
    expect(r.code).toBe(0);
    expect(headings(r.out).slice(1)).toEqual(['## After 24 bars', '## After 1 bars', '## After 7 bars']);
    expect(r.out).toContain('horizons 24, 1, 7 bars.');
  });
});

describe('regime command: usage', () => {
  it('returns 2 with the usage on stderr before touching the file system', async () => {
    const file = put('prices.csv', csv(700));
    const missing = path('missing.csv');
    const cases = [[], ['other'], ['other', file], ['forward'], ['FORWARD', file], ...['0', '25', '04', '1e1', '-1', '1.0', ' 1', ''].map((h) => ['forward', file, h]), ['forward', file, '4', '4'], ['forward', missing, '1', '1']];
    for (const args of cases) {
      fsSpy.stats.length = 0;
      fsSpy.opens.length = 0;
      const r = await run(...args);
      expect(r.code, JSON.stringify(args)).toBe(2);
      expect(r.out).toBe('');
      expect(r.err).toContain(USAGE_BUILD);
      expect(r.err).toContain(USAGE_RUN);
      expect(fsSpy.stats).toEqual([]);
      expect(fsSpy.opens).toEqual([]);
    }
  });
});

describe('regime command: validation', () => {
  it('gives fixed diagnostics in order: read, parse, bar length, count, price range', async () => {
    const dir = path('folder');
    mkdirSync(dir);
    expect(await run('forward', path('missing.csv'))).toEqual(fail('cannot read the price file'));
    expect(await run('forward', dir)).toEqual(fail('cannot read the price file'));
    expect(await run('forward', put('bad.csv', 'hello\nworld\n'))).toEqual(fail('the price file could not be read as prices'));
    expect(await run('forward', put('empty.csv', ''))).toEqual(fail('the price file could not be read as prices'));
    expect(await run('forward', put('h4.csv', csv(700, 4 * HOUR)))).toEqual(fail('only bars of one hour or shorter are supported'));
    expect(await run('forward', put('short.csv', csv(100)))).toEqual(fail('too few candles: 100'));
    // Mixed: few 4-hour bars fail on the bar length; few hourly bars with a bad price fail on the count.
    expect(await run('forward', put('h4-short.csv', csv(100, 4 * HOUR)))).toEqual(fail('only bars of one hour or shorter are supported'));
    const highShort = csv(100, HOUR, (i, b) => (i === 50 ? { ...b, h: 2e9, c: 2e9 } : b));
    expect(await run('forward', put('high-short.csv', highShort))).toEqual(fail('too few candles: 100'));
    // A folder with bad arguments is a usage error, not a read error.
    expect((await run('forward', dir, '0')).code).toBe(2);
  });

  it('counts each candle with a price outside [1e-6, 1e9] once, after the other checks pass', async () => {
    const high = csv(700, HOUR, (i, b) => (i === 300 ? { ...b, h: 2e9, c: 2e9 } : b));
    expect(await run('forward', put('high.csv', high))).toEqual(fail('prices outside the supported range: 1 candles'));
    const low = csv(700, HOUR, (i, b) => (i === 400 ? { ...b, l: 1e-7 } : b));
    expect(await run('forward', put('low.csv', low))).toEqual(fail('prices outside the supported range: 1 candles'));
    const both = csv(700, HOUR, (i, b) => (i === 300 ? { ...b, h: 2e9, c: 2e9 } : i === 400 ? { ...b, l: 1e-7 } : b));
    expect(await run('forward', put('both.csv', both))).toEqual(fail('prices outside the supported range: 2 candles'));
    // Prices exactly on the bounds are accepted.
    const edges = csv(700, HOUR, (i, b) => (i === 300 ? { ...b, h: 1e9 } : i === 400 ? { ...b, l: 1e-6 } : b));
    expect((await run('forward', put('edges.csv', edges))).code).toBe(0);
  });

  it('refuses a file over 256 MiB without opening it', async () => {
    const big = put('big.csv', '');
    truncateSync(big, MAX + 1);
    fsSpy.opens.length = 0;
    expect(await run('forward', big)).toEqual(fail('cannot read the price file'));
    expect(descriptorsOf(big).opens).toEqual([]);
    rmSync(big);
  });

  it('does not hang on a named pipe swapped in just before the open, and closes the descriptor it got', async () => {
    const file = put('prices.csv', csv(700));
    let flags: unknown;
    fsSpy.opens.length = 0;
    fsSpy.closes.length = 0;
    fsSpy.onOpen = (p, f) => {
      if (p !== file) return;
      flags = f;
      rmSync(file);
      // Only a non-blocking open may meet the pipe: a blocking one would wait for a writer forever, so the test
      // leaves the path absent instead and the flag check below fails without hanging.
      if (typeof f === 'number' && (f & constants.O_NONBLOCK) !== 0) execFileSync('mkfifo', [file], { timeout: 5_000 });
    };
    try {
      expect(await run('forward', file)).toEqual(fail('cannot read the price file'));
    } finally {
      fsSpy.onOpen = undefined;
    }
    expect(flags).toBe(constants.O_RDONLY | constants.O_NONBLOCK);
    const d = descriptorsOf(file);
    expect(d.opens).toHaveLength(1);
    expect(d.closedOnce).toBe(true);
    rmSync(file);
  });
});

describe('regime command: privacy', () => {
  it('never prints the folder, the file name or a line of the file', async () => {
    const dir = path(`dir-${MARKER}`);
    mkdirSync(dir);
    const file = join(dir, `prices-${MARKER}.csv`);
    writeFileSync(file, csv(700, HOUR, undefined, `# ${MARKER}`));
    // run() checks both streams for the marker and the paths.
    const r = await run('forward', file);
    expect(r.code).toBe(0);
    expect(r.err).toBe('');
    expect(r.out).toContain('700 candles (1 rows skipped)');
    expect(await run('forward', join(dir, `missing-${MARKER}.csv`))).toEqual(fail('cannot read the price file'));
  });
});

describe('regime command: default streams', () => {
  type Write = typeof process.stdout.write;
  const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

  /** Replaces `stream.write` for the duration of `body`, then restores it. */
  async function withWrite<T>(stream: NodeJS.WriteStream, write: (chunk: unknown, cb?: (err?: Error | null) => void) => boolean, body: () => Promise<T>): Promise<T> {
    const original = stream.write;
    stream.write = write as unknown as Write;
    try {
      return await body();
    } finally {
      stream.write = original;
    }
  }

  /** A write that fails as a closed pipe does: the error event first, then the callback with the error. */
  function failing(stream: NodeJS.WriteStream, counts: number[]) {
    return (_chunk: unknown, cb?: (err?: Error | null) => void) => {
      counts.push(stream.listenerCount('error'));
      const err = epipe();
      stream.emit('error', err);
      cb?.(err);
      return false;
    };
  }

  it('returns 1 without other output when stdout fails, also repeated and overlapping, and restores the listeners', async () => {
    const file = put('prices.csv', csv(650));
    const before = process.stdout.listenerCount('error');
    const counts: number[] = [];
    const err: string[] = [];
    const io = { stderr: (s: string) => void err.push(s) };
    await withWrite(process.stdout, failing(process.stdout, counts), async () => {
      expect(await main(['forward', file], io)).toBe(1);
      expect(process.stdout.listenerCount('error')).toBe(before);
      for (let i = 0; i < 3; i++) expect(await main(['forward', file], io)).toBe(1);
      expect(process.stdout.listenerCount('error')).toBe(before);
      expect(await Promise.all([main(['forward', file], io), main(['forward', file], io), main(['forward', file], io)])).toEqual([1, 1, 1]);
    });
    expect(err).toEqual([]);
    expect(counts).toEqual(Array<number>(7).fill(before + 1));
    expect(process.stdout.listenerCount('error')).toBe(before);
  });

  it('returns 1 instead of 2 when the usage cannot be written to stderr', async () => {
    const before = process.stderr.listenerCount('error');
    const counts: number[] = [];
    const out: string[] = [];
    await withWrite(process.stderr, failing(process.stderr, counts), async () => {
      expect(await main([], { stdout: (s) => void out.push(s) })).toBe(1);
      expect(await main(['forward', 'x', '0'], { stdout: (s) => void out.push(s) })).toBe(1);
    });
    expect(out).toEqual([]);
    expect(counts).toEqual([before + 1, before + 1]);
    expect(process.stderr.listenerCount('error')).toBe(before);
  });

  it('returns 1 when the write throws', async () => {
    const before = process.stdout.listenerCount('error');
    const err: string[] = [];
    await withWrite(
      process.stdout,
      () => {
        throw epipe();
      },
      async () => {
        expect(await main(['forward', put('prices.csv', csv(650))], { stderr: (s) => void err.push(s) })).toBe(1);
      },
    );
    expect(err).toEqual([]);
    expect(process.stdout.listenerCount('error')).toBe(before);
  });

  it('returns 1 when the write reports success to its callback and then throws', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const succeedThenThrow = (_chunk: unknown, cb?: (err?: Error | null) => void) => {
      cb?.(null);
      throw epipe();
    };
    const outBefore = process.stdout.listenerCount('error');
    await withWrite(process.stdout, succeedThenThrow, async () => {
      expect(await main(['forward', put('prices.csv', csv(650))], { stderr: (s) => void err.push(s) })).toBe(1);
    });
    const errBefore = process.stderr.listenerCount('error');
    await withWrite(process.stderr, succeedThenThrow, async () => {
      expect(await main([], { stdout: (s) => void out.push(s) })).toBe(1);
    });
    expect(out).toEqual([]);
    expect(err).toEqual([]);
    expect(process.stdout.listenerCount('error')).toBe(outBefore);
    expect(process.stderr.listenerCount('error')).toBe(errBefore);
  });

  it('waits for the write callback before it resolves, with success or failure', async () => {
    const file = put('prices.csv', csv(650));
    const before = process.stdout.listenerCount('error');
    for (const failure of [null, epipe()]) {
      let held: ((err?: Error | null) => void) | undefined;
      let text = '';
      await withWrite(
        process.stdout,
        (chunk, cb) => {
          text += String(chunk);
          held = cb;
          return true;
        },
        async () => {
          let done: number | undefined;
          const p = main(['forward', file], { stderr: () => undefined }).then((code) => (done = code));
          for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
          expect(held).toBeDefined();
          expect(done).toBeUndefined();
          expect(process.stdout.listenerCount('error')).toBe(before + 1);
          held?.(failure);
          await p;
          expect(done).toBe(failure ? 1 : 0);
        },
      );
      expect(text.startsWith('# Market regimes')).toBe(true);
      expect(process.stdout.listenerCount('error')).toBe(before);
    }
  });
});

describe('regime command: as a program', () => {
  it('does nothing when it is only imported, and main leaves process.exitCode alone', async () => {
    vi.resetModules();
    const write = vi.spyOn(process.stdout, 'write');
    const ewrite = vi.spyOn(process.stderr, 'write');
    const before = process.exitCode;
    try {
      const mod = await import('../src/regime/cli');
      expect(typeof mod.main).toBe('function');
      expect(typeof mod.isEntryPoint).toBe('function');
      expect(write).not.toHaveBeenCalled();
      expect(ewrite).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(before);
    } finally {
      write.mockRestore();
      ewrite.mockRestore();
    }
    expect((await run('forward', path('missing.csv'))).code).toBe(1);
    expect((await run()).code).toBe(2);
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

  it('runs once as a built program:a report, the usage, and a quiet exit 1 for a closed stdout reader', async () => {
    // One deadline for the build and all three runs, inside the case's 60-second timeout.
    const deadline = performance.now() + 55_000;
    const left = () => Math.max(1, Math.floor(deadline - performance.now()));
    const build = path('build');
    const built = spawnSync('npx', ['--offline', 'vite', 'build', '--ssr', 'src/regime/cli.ts', '--outDir', build], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: left(),
      env: { ...process.env, npm_config_offline: 'true' },
    });
    expect(built.status).toBe(0);
    expect(existsSync(join(build, 'cli.js'))).toBe(true);
    const file = put('prices.csv', csv(700));
    const ok = spawnSync(process.execPath, [join(build, 'cli.js'), 'forward', file], { encoding: 'utf8', timeout: left() });
    expect(ok.status).toBe(0);
    expect(ok.stderr).toBe('');
    expect(headings(ok.stdout)).toEqual(['# Market regimes: what the label says about the next bars', '## After 1 bars', '## After 4 bars', '## After 24 bars']);
    const usage = spawnSync(process.execPath, [join(build, 'cli.js')], { encoding: 'utf8', timeout: left() });
    expect(usage.status).toBe(2);
    expect(usage.stdout).toBe('');
    expect(usage.stderr).toContain(USAGE_BUILD);
    expect(usage.stderr).toContain(USAGE_RUN);

    const closed = await new Promise<{ code: number | null; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [join(build, 'cli.js'), 'forward', file], { stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('the built program did not exit'));
      }, left());
      child.stdout.destroy();
      let err = '';
      child.stderr.on('data', (d: Buffer) => void (err += d.toString()));
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, err });
      });
    });
    // An uncaught EPIPE would print a stack on stderr.
    expect(closed).toEqual({ code: 1, err: '' });
  }, 60_000);
});

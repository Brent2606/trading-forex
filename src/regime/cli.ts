import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { regimes } from '../core/analytics';
import { parseCsv } from '../core/csv';
import { regimeForward } from './forward';
import { renderRegimeReport } from './report';

/**
 * Read-only command: `forward PRICE_FILE [H ...]` prints a Markdown report of what each market regime label says
 * about the next H bars. It never prints the path, the file text or exception details.
 */

export interface RegimeIo {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

const USAGE = [
  'usage: forward PRICE_FILE [H ...]',
  '  PRICE_FILE  OHLC prices in CSV, bars of one hour or shorter, at least 600 candles',
  '  H           horizons in bars, whole numbers from 1 to 24, each at most once (default 1 4 24)',
  'Build from the repository root, then run the built file:',
  '  npx vite build --ssr src/regime/cli.ts --outDir <folder outside the checkout>',
  '  node <folder>/cli.js forward PRICE_FILE [H ...]',
  '',
].join('\n');

const MAX_BYTES = 256 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const MAX_BAR_MS = 3_600_000;
const MIN_CANDLES = 600;
const PRICE_MIN = 1e-6;
const PRICE_MAX = 1e9;

/** The horizons, or null when the arguments are not `forward PRICE_FILE [H ...]`. */
function parseArgs(argv: readonly string[]): { path: string; horizons: number[] } | null {
  if (argv.length < 2 || argv[0] !== 'forward' || typeof argv[1] !== 'string') return null;
  const rest = argv.slice(2);
  if (rest.length === 0) return { path: argv[1], horizons: [1, 4, 24] };
  const horizons: number[] = [];
  for (const arg of rest) {
    if (typeof arg !== 'string' || !/^[1-9][0-9]*$/.test(arg)) return null;
    const h = Number(arg);
    if (h > 24 || horizons.includes(h)) return null;
    horizons.push(h);
  }
  return { path: argv[1], horizons };
}

/** The file text, or null when the path is not a regular file of at most 256 MiB that can be read. */
function readPriceFile(path: string): string | null {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
  } catch {
    return null;
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    // Each chunk is filled across successive reads before the next is allocated, so short reads keep no spare memory.
    const parts: Buffer[] = [];
    let total = 0;
    let buf = Buffer.allocUnsafe(Math.min(CHUNK, MAX_BYTES + 1));
    let used = 0;
    for (;;) {
      if (used === buf.length) {
        parts.push(buf);
        // The file grew past the limit after it was checked.
        if (total > MAX_BYTES) return null;
        buf = Buffer.allocUnsafe(Math.min(CHUNK, MAX_BYTES + 1 - total));
        used = 0;
      }
      const got = readSync(fd, buf, used, buf.length - used, null);
      if (got === 0) break;
      used += got;
      total += got;
    }
    parts.push(buf.subarray(0, used));
    return Buffer.concat(parts, total).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Nothing more to do: the text, if any, was read completely.
      }
    }
  }
}

const inRange = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= PRICE_MIN && x <= PRICE_MAX;

/** Runs the command; the result says what to print where and the exit code. Never throws. */
function run(path: string, horizons: number[]): { code: number; out: 'stdout' | 'stderr'; text: string } {
  const fail = (text: string) => ({ code: 1, out: 'stderr' as const, text: `${text}\n` });
  try {
    const text = readPriceFile(path);
    if (text === null) return fail('cannot read the price file');
    let parsed: ReturnType<typeof parseCsv>;
    try {
      parsed = parseCsv(text);
    } catch {
      return fail('the price file could not be read as prices');
    }
    const { candles, skipped, barMs } = parsed;
    if (barMs > MAX_BAR_MS) return fail('only bars of one hour or shorter are supported');
    if (candles.length < MIN_CANDLES) return fail(`too few candles: ${candles.length}`);
    const outside = candles.filter((c) => ![c.o, c.h, c.l, c.c].every(inRange)).length;
    if (outside > 0) return fail(`prices outside the supported range: ${outside} candles`);
    const result = regimeForward(candles, regimes(candles), horizons);
    const report = renderRegimeReport(result, { candles: candles.length, skipped, first: candles[0].t, last: candles[candles.length - 1].t, horizons });
    return { code: 0, out: 'stdout', text: report };
  } catch {
    return fail('an unexpected problem stopped the run');
  }
}

/** One shared no-op error listener per process stream while writes from `main` are active. */
const holds = new Map<NodeJS.WriteStream, { count: number; listener: () => void }>();

function acquire(stream: NodeJS.WriteStream): void {
  const hold = holds.get(stream);
  if (hold) {
    hold.count++;
    return;
  }
  const listener = () => undefined;
  holds.set(stream, { count: 1, listener });
  stream.on('error', listener);
}

function release(stream: NodeJS.WriteStream): void {
  const hold = holds.get(stream);
  if (!hold) return;
  if (--hold.count > 0) return;
  holds.delete(stream);
  stream.removeListener('error', hold.listener);
}

/** Writes to a process stream and waits for its callback; false when the write failed. */
function writeStream(stream: NodeJS.WriteStream, text: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    acquire(stream);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (ok) {
        release(stream);
        resolve(true);
      } else {
        // Node may emit the error event after the callback: keep the listener until then.
        setImmediate(() => {
          release(stream);
          resolve(false);
        });
      }
    };
    // A callback that runs before `write` returns is held until then, so a throw after it still counts as failure.
    let returned = false;
    let early: boolean | undefined;
    try {
      stream.write(text, (err) => {
        if (returned) finish(!err);
        else early = early !== false && !err;
      });
    } catch {
      finish(false);
      return;
    }
    returned = true;
    if (early !== undefined) finish(early);
  });
}

/** Prints to the injected function, or to the process stream; false when that failed. */
async function emit(io: RegimeIo, which: 'stdout' | 'stderr', text: string): Promise<boolean> {
  const injected = io[which];
  if (injected) {
    try {
      injected(text);
      return true;
    } catch {
      return false;
    }
  }
  return writeStream(which === 'stdout' ? process.stdout : process.stderr, text);
}

export async function main(argv: readonly string[], io: { stdout?: (s: string) => void; stderr?: (s: string) => void } = {}): Promise<number> {
  const args = parseArgs(argv);
  if (!args) return (await emit(io, 'stderr', USAGE)) ? 2 : 1;
  const outcome = run(args.path, args.horizons);
  return (await emit(io, outcome.out, outcome.text)) ? outcome.code : 1;
}

/**
 * Whether the module at `url` is the program Node started. A boolean `main` (import.meta.main, Node 22.18+) is the
 * answer by itself; otherwise the real path of the file `argv1` names (as given, or with `.js` when that does not
 * exist) must equal the real path of the module file, every link resolved. Never throws; any failure means no.
 */
export function isEntryPoint(main: unknown, url: string, argv1: unknown): boolean {
  if (typeof main === 'boolean') return main;
  if (typeof argv1 !== 'string' || argv1 === '') return false;
  try {
    const started = existsSync(argv1) ? argv1 : `${argv1}.js`;
    return realpathSync(started) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

if (isEntryPoint((import.meta as { main?: unknown }).main, import.meta.url, process.argv[1])) {
  void main(process.argv.slice(2)).then((code) => (process.exitCode = code));
}

import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateRecord } from '../memory/validate';
import { analyse, parseInput, toResultRecord, type Input, type InputError } from './analyse';
import { renderDiagnosis } from './report';

/**
 * The failure analysis command (PAPER research only). It reads the one trades file named on its command line and
 * writes nothing to disk. Diagnostics come from fixed strings and structured errors only: never a path, a raw value,
 * a rejected key or an exception text.
 */

export interface CliIo {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

/** The largest trades file read, in bytes. */
const MAX_BYTES = 256 * 1024 * 1024;
const CHUNK = 1024 * 1024;

const USAGE = `Usage:
  analyse TRADES_FILE                          print a Markdown failure analysis of the trades file
  record TRADES_FILE RESULT_ID TEST_ID DATE    print the research-memory result record of the analysis as one JSON line
DATE is YYYY-MM-DD. Nothing is written to a memory file.
Build and run it with:
  npx vite build --ssr src/diagnosis/cli.ts --outDir <folder outside the checkout>
  node <folder>/cli.js <command> ...
`;

const CANNOT_READ = 'cannot read the trades file\n';
const TOO_LARGE = 'file-too-large\n';
const NOT_JSON = 'not-json\n';

type Loaded = { ok: true; input: Input } | { ok: false; message: string };

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function inputErrorLine(e: InputError): string {
  if (e.field === undefined) return `${e.code}\n`;
  return e.index === undefined ? `${e.code} (${e.field})\n` : `${e.code} (${e.field}, trade ${e.index})\n`;
}

/**
 * Opens the path once (non-blocking, so a FIFO cannot hang the open), requires a regular file on that descriptor and
 * reads it through EOF, at most MAX_BYTES + 1 bytes. The bytes actually read count, not the size first reported.
 */
function readTrades(path: string): { ok: true; text: string } | { ok: false; message: string } {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    if (!s.isFile()) return { ok: false, message: CANNOT_READ };
    if (s.size > MAX_BYTES) return { ok: false, message: TOO_LARGE };
    const chunks: Buffer[] = [];
    const scratch = Buffer.alloc(CHUNK);
    let total = 0;
    // At most MAX_BYTES + 1 bytes: the last read asks only for what is left of that allowance.
    while (total <= MAX_BYTES) {
      const want = Math.min(CHUNK, MAX_BYTES + 1 - total);
      const got = readSync(fd, scratch, 0, want, null);
      if (got <= 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, got)));
      total += got;
    }
    if (total > MAX_BYTES) return { ok: false, message: TOO_LARGE };
    let text: string;
    try {
      text = decoder.decode(Buffer.concat(chunks, total));
    } catch {
      return { ok: false, message: NOT_JSON };
    }
    return { ok: true, text };
  } catch {
    return { ok: false, message: CANNOT_READ };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Only read from: nothing is lost.
      }
    }
  }
}

function load(path: string): Loaded {
  const read = readTrades(path);
  if (!read.ok) return read;
  let value: unknown;
  try {
    value = JSON.parse(read.text);
  } catch {
    return { ok: false, message: NOT_JSON };
  }
  const parsed = parseInput(value);
  return parsed.ok ? { ok: true, input: parsed.input } : { ok: false, message: inputErrorLine(parsed.error) };
}

export async function main(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => void process.stdout.write(s));
  const stderr = io.stderr ?? ((s: string) => void process.stderr.write(s));
  const [command, ...rest] = argv;
  const analyseCall = command === 'analyse' && rest.length === 1;
  const recordCall = command === 'record' && rest.length === 4;
  if (!analyseCall && !recordCall) {
    stderr(USAGE);
    return 2;
  }
  const loaded = load(rest[0]);
  if (!loaded.ok) {
    stderr(loaded.message);
    return 1;
  }
  const analysis = analyse(loaded.input);
  if (analyseCall) {
    stdout(renderDiagnosis(analysis));
    return 0;
  }
  const checked = validateRecord(toResultRecord(analysis, { id: rest[1], test: rest[2], at: rest[3] }), 1);
  if (!checked.ok) {
    const e = checked.errors[0];
    stderr(`${e.code}${e.field === undefined ? '' : ` (${e.field})`}\n`);
    return 1;
  }
  stdout(`${JSON.stringify(checked.record)}\n`);
  return 0;
}

/** Adds a no-op `error` listener to each stream, so a reader that went away (EPIPE) cannot crash the program. */
export function ignoreStreamErrors(...streams: { on(event: 'error', listener: (e: unknown) => void): unknown }[]): void {
  for (const s of streams) s.on('error', () => undefined);
}

/**
 * Whether the module at `url` is the program Node started. A boolean `main` (import.meta.main, Node 22.18+) is the
 * answer by itself; otherwise the real path of the file `argv1` names (as given, or with `.js` when that does not
 * exist) must equal the real path of the module file, every link resolved. Never throws; any failure means no.
 * A local copy of the helper in src/replay/cli.ts: importing that entry module would bundle its start guard too.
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
  ignoreStreamErrors(process.stdout, process.stderr);
  void main(process.argv.slice(2)).then((code) => (process.exitCode = code));
}

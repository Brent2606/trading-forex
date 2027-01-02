/**
 * W-19B: one learning-cycle round from the command line, on invented prices only (PAPER research only). `preview`
 * (W-21) says from the selection part alone whether the test part is long enough for its target; `show`
 * prints the report of the round, `record` prints its result record as one JSON line; adding that line to the
 * memory stays a separate step with the memory command. It reads each named input once and writes no file.
 * Diagnostics come from fixed strings, line numbers, schema fields and codes only: never a path, raw input, a
 * price, a rejected key or an exception text.
 */
import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseMemory, serializeRecord } from '../../src/memory/store';
import type { MemoryError } from '../../src/memory/types';
import { MAX_PRICE_FILE_BYTES } from '../holdout/protocol';
import { renderCycle, renderPreview } from './report';
import { previewCycle, resultRecord, runCycle } from './run';

export interface CliIo {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

/** The largest memory file read, and the largest the memory add command lets it grow, in bytes. */
const MAX_MEMORY_BYTES = 32 * 1024 * 1024;

const USAGE = `Usage:
  preview MEMORY_FILE TEST_ID PRICE_FILE
      print whether the test part of test TEST_ID is long enough for its target, from the variant show would choose;
      no variant runs on a bar of the test part
  show MEMORY_FILE TEST_ID PRICE_FILE
      print the report of one learning-cycle round of test TEST_ID on the prices in PRICE_FILE
  record MEMORY_FILE TEST_ID PRICE_FILE RESULT_ID DATE
      print the result record of that round as one JSON line, with ID RESULT_ID and DATE as YYYY-MM-DD
Invented prices only: a test whose data is not synthetic is refused, real prices are locked.
Nothing is written: add the printed line to the memory as a separate step, with the add command of src/memory/cli.ts.
Build and run it with:
  npx vite build --ssr scripts/cycle/cli.ts --outDir <folder outside the checkout>
  node <folder>/cli.js <command> ...
`;

const ARITY: Record<string, number> = { preview: 3, show: 3, record: 5 };

type Outcome = { ok: true; text: string } | { ok: false; message: string };

const errorLine = (e: MemoryError) => `line ${e.line}: ${e.code}${e.field === undefined ? '' : ` (${e.field})`}\n`;
const refused = (code: string): Outcome => ({ ok: false, message: `refused: ${code}\n` });
const cannotRead = (what: 'memory' | 'price'): Outcome => ({ ok: false, message: `cannot read the ${what} file\n` });
/** Strict UTF-8 that keeps a byte order mark, so such a file fails instead of passing unseen. */
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * The bytes of a regular file of at most `limit` bytes, or null. The path itself must not be a link (links in its
 * parent folders are followed); it is opened non-blocking, so a named pipe cannot hang the open, and the opened
 * descriptor is checked. At most its checked size plus one byte is read, and a file that changed size is refused.
 */
function readBytes(path: string, limit: number): Uint8Array | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    if (!s.isFile() || !Number.isSafeInteger(s.size) || s.size < 0 || s.size > limit) return null;
    const size = s.size;
    const data = Buffer.alloc(size + 1);
    let n = 0;
    while (n < data.length) {
      const got = readSync(fd, data, n, data.length - n, null);
      if (got <= 0) break;
      n += got;
    }
    if (n !== size) return null;
    return data.subarray(0, n);
  } catch {
    return null;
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

/** Writes all of `text` as UTF-8 to `fd`, however many calls that takes; a call without progress fails. */
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, 'utf8');
  let done = 0;
  while (done < bytes.length) {
    const n = writeSync(fd, bytes, done, bytes.length - done);
    if (!Number.isInteger(n) || n <= 0 || n > bytes.length - done) throw new Error('no progress');
    done += n;
  }
}

/** The text to print, or the fixed message of the first failing check. */
function run(command: string, args: readonly string[]): Outcome {
  const [memoryFile, testId, priceFile] = args;
  const memoryBytes = readBytes(memoryFile, MAX_MEMORY_BYTES);
  if (memoryBytes === null) return cannotRead('memory');
  let text: string;
  try {
    text = decoder.decode(memoryBytes);
  } catch {
    return cannotRead('memory');
  }
  const parsed = parseMemory(text);
  if (!parsed.ok) return { ok: false, message: parsed.errors.map(errorLine).join('') };
  const memory = parsed.memory;
  // Only the very lines the add command writes are accepted: a field named twice, also with an escape, or another
  // spelling of the same records would let this text say something else than the parsed memory.
  if (memory.records.map((r) => serializeRecord(r) + '\n').join('') !== text) return refused('memory-not-canonical');

  const test = memory.byId.get(testId);
  if (test === undefined || test.kind !== 'test') return refused('test-unknown');
  // Before the price file is touched: real prices stay locked here, whatever the file says about itself.
  if (test.data.synthetic !== true) return refused('real prices are locked, this command runs invented prices only');

  const priceBytes = readBytes(priceFile, MAX_PRICE_FILE_BYTES);
  if (priceBytes === null) return cannotRead('price');
  if (command === 'preview') {
    const preview = previewCycle(memory, testId, priceBytes);
    if (!preview.ok) return refused(preview.code);
    return { ok: true, text: renderPreview(preview) };
  }
  const result = runCycle(memory, testId, priceBytes);
  if (!result.ok) return refused(result.code);
  if (command === 'show') return { ok: true, text: renderCycle(result) };

  const made = resultRecord(memory, result, args[3], args[4]);
  if (!made.ok) return refused(made.code);
  const line = serializeRecord(made.record) + '\n';
  // The add command refuses a line that would grow the memory file beyond 32 MiB; exactly 32 MiB is allowed.
  if (memoryBytes.length + Buffer.byteLength(line, 'utf8') > MAX_MEMORY_BYTES) return refused('memory-full');
  return { ok: true, text: line };
}

export function main(argv: readonly string[], io: CliIo = {}): number {
  const stdout = io.stdout ?? ((s: string) => writeAll(1, s));
  const stderr = io.stderr ?? ((s: string) => writeAll(2, s));
  /** Reports on stderr where that can still be done; a failing stderr never changes the exit code. */
  const fail = (message: string, code: number): number => {
    try {
      stderr(message);
    } catch {
      // Nowhere left to report to.
    }
    return code;
  };
  const [command, ...args] = argv;
  if (command === undefined || !Object.prototype.hasOwnProperty.call(ARITY, command) || ARITY[command] !== args.length) return fail(USAGE, 2);
  let outcome: Outcome;
  try {
    outcome = run(command, args);
  } catch {
    return fail('the command failed\n', 1);
  }
  if (!outcome.ok) return fail(outcome.message, 1);
  try {
    stdout(outcome.text);
  } catch {
    return fail('cannot write the output\n', 1);
  }
  return 0;
}

/**
 * Whether the module at `url` is the program Node started. A boolean `main` (import.meta.main, Node 22.18+) is the
 * answer by itself; otherwise the real path of the file `argv1` names (as given, or with `.js` when that does not
 * exist) must equal the real path of the module file, every link resolved. Never throws; any failure means no.
 * A local copy of the helper in src/memory/cli.ts: importing that entry module would bundle its start guard too.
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
  process.exitCode = main(process.argv.slice(2));
}

import { closeSync, constants, existsSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseMemory, serializeRecord } from '../../src/memory/store';
import { MAX_PRICE_FILE_BYTES } from '../holdout/protocol';
import { renderCycle } from './report';
import { resultRecord, runCycle } from './run';

/**
 * One round of the learning cycle from the command line, on invented prices only (PAPER research). It reads the two
 * files named on its command line and writes none: `record` prints the result, and adding it to the memory stays a
 * separate step (src/memory/cli.ts add). Diagnostics come from fixed strings, line numbers, schema fields and codes
 * only: never a path, a price, raw input or an exception text.
 */

export interface CliIo {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

/** The largest research memory file, in bytes, as in src/memory/cli.ts. */
const MAX_MEMORY = 32 * 1024 * 1024;

const USAGE = `Usage:
  show MEMORY_FILE TEST_ID PRICE_FILE
      run the plan of test TEST_ID on PRICE_FILE and print the Markdown report
  record MEMORY_FILE TEST_ID PRICE_FILE RESULT_ID DATE
      run it in the same way and print the result record as one JSON line, with ID RESULT_ID and DATE (YYYY-MM-DD)
Only a plan on invented prices runs here: a plan on real prices is refused before its price file is opened.
Nothing is written. Add a record to the memory with the add command of src/memory/cli.ts.
Build and run it with:
  npx vite build --ssr scripts/cycle/cli.ts --outDir <folder outside the checkout>
  node <folder>/cli.js <command> ...
`;

const ARITY: Record<string, number> = { show: 3, record: 5 };

/** Strict UTF-8 that keeps a byte order mark, so such a file fails as not-json instead of passing unseen. */
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The bytes of a regular file of at most `limit` bytes, opened once without following a link or blocking; else null. */
function readBytes(path: string, limit: number): Uint8Array | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > limit) return null;
    // One byte more than its size, so a file that grew meanwhile is noticed.
    const data = Buffer.alloc(s.size + 1);
    let n = 0;
    while (n < data.length) {
      const got = readSync(fd, data, n, data.length - n, null);
      if (got === 0) break;
      n += got;
    }
    return n === s.size ? data.subarray(0, n) : null;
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

export function main(argv: readonly string[], io: CliIo = {}): number {
  const stdout = io.stdout ?? ((s: string) => void process.stdout.write(s));
  const stderr = io.stderr ?? ((s: string) => void process.stderr.write(s));
  const fail = (message: string) => {
    stderr(`${message}\n`);
    return 1;
  };
  const [command, ...args] = argv;
  if (command === undefined || !Object.prototype.hasOwnProperty.call(ARITY, command) || ARITY[command] !== args.length) {
    stderr(USAGE);
    return 2;
  }
  const [memoryFile, testId, priceFile, resultId, date] = args;
  try {
    const memoryBytes = readBytes(memoryFile, MAX_MEMORY);
    if (memoryBytes === null) return fail('cannot read the memory file');
    let text: string;
    try {
      text = decoder.decode(memoryBytes);
    } catch {
      return fail('cannot read the memory file');
    }
    const parsed = parseMemory(text);
    if (!parsed.ok) return fail(parsed.errors.map((e) => `line ${e.line}: ${e.code}${e.field === undefined ? '' : ` (${e.field})`}`).join('\n'));
    const memory = parsed.memory;
    const test = memory.byId.get(testId);
    if (test === undefined || test.kind !== 'test') return fail('refused: test-unknown');
    // The lock on real prices: decided from the plan alone, before the price file is opened.
    if (!test.data.synthetic) return fail('refused: real prices are locked, this command runs invented prices only');
    const prices = readBytes(priceFile, MAX_PRICE_FILE_BYTES);
    if (prices === null) return fail('cannot read the price file');
    const result = runCycle(memory, testId, prices);
    if (!result.ok) return fail(`refused: ${result.code}`);
    if (command === 'show') {
      stdout(`${renderCycle(result)}\n`);
      return 0;
    }
    const made = resultRecord(memory, result, resultId, date);
    if (!made.ok) return fail(`refused: ${made.code}`);
    stdout(`${serializeRecord(made.record)}\n`);
    return 0;
  } catch {
    return fail('the command failed');
  }
}

/**
 * Whether the module at `url` is the program Node started. A local copy of the helper in src/replay/cli.ts: importing
 * that entry module would bundle its start guard too.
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
  // A reader that went away (EPIPE) must not become an unhandled error with a stack trace: that output is dropped.
  process.stdout.on('error', () => undefined);
  process.stderr.on('error', () => undefined);
  process.exitCode = main(process.argv.slice(2));
}

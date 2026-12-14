import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync, writeSync, type BigIntStats } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { genomeFingerprint } from './fingerprint';
import { checkNext, parseMemory, serializeRecord } from './store';
import { renderReport, summarize } from './summary';
import type { Memory, MemoryError } from './types';
import { validateGenome } from './validate';

/**
 * The research memory command. It reads and writes only the files named on its command line. Diagnostics come from
 * fixed strings and structured errors only: never a path, raw input, a rejected key, a note or an exception text.
 */

export interface CliIo {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

/** The largest file the command reads or lets `add` grow, in bytes. */
const MAX_BYTES = 32 * 1024 * 1024;

const USAGE = `Usage:
  check FILE               check a research memory file
  report FILE              print a Markdown report of a valid research memory file
  add FILE RECORD_FILE     append the one record in RECORD_FILE to the memory file, creating it when absent
  fingerprint GENOME_FILE  print the strategy ID of the one genome in GENOME_FILE
One writer at a time is assumed: never run two add commands on the same memory file at once.
Build and run it with:
  npx vite build --ssr src/memory/cli.ts --outDir <folder outside the checkout>
  node <folder>/cli.js <command> ...
`;

const ARITY: Record<string, number> = { check: 1, report: 1, add: 2, fingerprint: 1 };

type What = 'memory' | 'record' | 'genome';
type Read = { ok: true; text: string; bytes: number; dev: bigint; ino: bigint } | { ok: false; message: string };

const errorLine = (e: MemoryError) => `line ${e.line}: ${e.code}${e.field === undefined ? '' : ` (${e.field})`}\n`;
const cannotRead = (what: What): Read => ({ ok: false, message: `cannot read the ${what} file\n` });
const notRegular = (): Read => ({ ok: false, message: 'the memory file is not a regular file\n' });
const tooLarge = (): Read => ({ ok: false, message: errorLine({ line: 0, code: 'file-too-large' }) });
/** Strict UTF-8 that keeps a byte order mark, so such a file fails as not-json instead of passing unseen. */
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * A regular input file of at most MAX_BYTES. Type and size are checked on the path before it is opened and again on
 * the opened descriptor, which is the file actually read; at most its checked size plus one byte is read, and a file
 * that changed size meanwhile cannot be read. With `expect` (the add destination, as lstat saw it) no link is followed
 * and the opened file must be that very file: a link put there meanwhile is refused as not a regular file.
 */
function readInput(path: string, what: What, expect?: { dev: bigint; ino: bigint }): Read {
  let fd: number | undefined;
  try {
    const before = expect === undefined ? statSync(path) : lstatSync(path);
    if (!before.isFile()) return expect === undefined ? cannotRead(what) : notRegular();
    if (before.size > MAX_BYTES) return tooLarge();
    // Non-blocking, so a path swapped for a FIFO cannot hang the open; fstat then refuses it.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (expect === undefined ? 0 : constants.O_NOFOLLOW));
    const s = fstatSync(fd, { bigint: true });
    if (!s.isFile()) return cannotRead(what);
    if (expect !== undefined && (s.dev !== expect.dev || s.ino !== expect.ino)) return cannotRead(what);
    if (s.size > BigInt(MAX_BYTES)) return tooLarge();
    const size = Number(s.size);
    const data = Buffer.alloc(size + 1);
    let n = 0;
    while (n < data.length) {
      const got = readSync(fd, data, n, data.length - n, null);
      if (got === 0) break;
      n += got;
    }
    if (n !== size) return cannotRead(what);
    return { ok: true, text: decoder.decode(data.subarray(0, n)), bytes: n, dev: s.dev, ino: s.ino };
  } catch (e) {
    // O_NOFOLLOW meeting a link fails with ELOOP.
    return expect !== undefined && (e as { code?: unknown }).code === 'ELOOP' ? notRegular() : cannotRead(what);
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

/** Exactly one JSON value, with whitespace around it allowed. */
function parseOne(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** Writes all of `bytes` to `fd`, however many calls that takes. */
function writeAll(fd: number, bytes: Uint8Array): void {
  let done = 0;
  while (done < bytes.length) {
    const n = writeSync(fd, bytes, done, bytes.length - done);
    // A write that makes no progress would be retried forever: fail instead.
    if (n <= 0) throw new Error('no progress');
    done += n;
  }
}

export async function main(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => void process.stdout.write(s));
  const stderr = io.stderr ?? ((s: string) => void process.stderr.write(s));
  const errors = (list: readonly MemoryError[]) => {
    stderr(list.map(errorLine).join(''));
    return 1;
  };
  const [command, ...args] = argv;
  if (command === undefined || !Object.prototype.hasOwnProperty.call(ARITY, command) || ARITY[command] !== args.length) {
    stderr(USAGE);
    return 2;
  }
  try {
    if (command === 'fingerprint') {
      const input = readInput(args[0], 'genome');
      if (!input.ok) return stderr(input.message), 1;
      const parsed = parseOne(input.text);
      if (!parsed.ok) return errors([{ line: 1, code: 'not-json' }]);
      const genome = validateGenome(parsed.value, 1, '');
      if (!genome.ok) return errors(genome.errors);
      stdout(`${genomeFingerprint(genome.genome)}\n`);
      return 0;
    }

    if (command === 'check' || command === 'report') {
      const input = readInput(args[0], 'memory');
      if (!input.ok) return stderr(input.message), 1;
      const parsed = parseMemory(input.text);
      if (!parsed.ok) return errors(parsed.errors);
      stdout(command === 'check' ? `ok: ${parsed.memory.records.length} records\n` : renderReport(summarize(parsed.memory)));
      return 0;
    }

    // add FILE RECORD_FILE
    const [file, recordFile] = args;
    let existing: BigIntStats | undefined;
    try {
      existing = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    } catch {
      return stderr('cannot read the memory file\n'), 1;
    }
    if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) return stderr('the memory file is not a regular file\n'), 1;
    let memory: Memory;
    let size = 0;
    /** Device and inode of the memory file that was read and validated. */
    let validated: { dev: bigint; ino: bigint } | undefined;
    if (existing !== undefined) {
      const input = readInput(file, 'memory', { dev: existing.dev, ino: existing.ino });
      if (!input.ok) return stderr(input.message), 1;
      const parsed = parseMemory(input.text);
      if (!parsed.ok) return errors(parsed.errors);
      memory = parsed.memory;
      size = input.bytes;
      validated = { dev: input.dev, ino: input.ino };
    } else {
      const parsed = parseMemory('');
      if (!parsed.ok) return errors(parsed.errors);
      memory = parsed.memory;
    }
    const next = memory.records.length + 1;
    const input = readInput(recordFile, 'record');
    if (!input.ok) return stderr(input.message), 1;
    const parsed = parseOne(input.text);
    if (!parsed.ok) return errors([{ line: next, code: 'not-json' }]);
    const checked = checkNext(memory, parsed.value, next);
    if (!checked.ok) return errors(checked.errors);
    const bytes = new TextEncoder().encode(serializeRecord(checked.record) + '\n');
    if (size + bytes.length > MAX_BYTES) return errors([{ line: 0, code: 'file-too-large' }]);
    try {
      const fd = validated === undefined ? openSync(file, 'wx') : openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        // Opened non-blocking, so a path swapped for a FIFO cannot hang the open; fstat then refuses it.
        // Appending to anything but the very file just validated, at the size it had, would break the checks above.
        if (validated !== undefined) {
          const s = fstatSync(fd, { bigint: true });
          if (!s.isFile() || s.dev !== validated.dev || s.ino !== validated.ino || s.size !== BigInt(size)) return stderr('cannot write the memory file\n'), 1;
        }
        writeAll(fd, bytes);
      } finally {
        closeSync(fd);
      }
    } catch {
      return stderr('cannot write the memory file\n'), 1;
    }
    stdout(`added ${checked.record.id}\n`);
    return 0;
  } catch {
    stderr('the command failed\n');
    return 1;
  }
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
  // A reader that went away (EPIPE) must not become an unhandled error with a stack trace: that output is dropped.
  process.stdout.on('error', () => undefined);
  process.stderr.on('error', () => undefined);
  void main(process.argv.slice(2)).then((code) => (process.exitCode = code));
}

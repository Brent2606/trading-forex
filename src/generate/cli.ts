import { closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readSync, realpathSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isRecord } from '../core/record';
import { parseMemory, serializeRecord } from '../memory/store';
import type { MemoryError } from '../memory/types';
import { generate, planRecords } from './plans';
import { renderPlans } from './report';
import { practiceOnly, type Mode } from './rules';

/**
 * The targeted generation command. `show` prints the ranked next test plans; `write` appends the records of one plan
 * to the memory before its run. It reads and writes only the files named on its command line. Diagnostics come from
 * fixed strings, counts, line numbers, schema fields, error codes and the validated plan ID only: never a path, raw
 * input, a rejected key or an exception text.
 */

export interface CliIo {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  /** Called just before the memory file is opened for the append (tests use it to change the file meanwhile). */
  beforeAppend?: () => void;
}

/** The largest memory file the command reads or lets `write` grow, in bytes. */
const MAX_MEMORY = 32 * 1024 * 1024;
/** The largest data file, in bytes. */
const MAX_DATA = 1024 * 1024;
/** The most bytes one readSync call asks for. */
const CHUNK = 1024 * 1024;

const USAGE = `Usage:
  show MEMORY_FILE
      print the ranked next test plans of a valid research memory file as Markdown
  write MEMORY_FILE PLAN_ID DATA_FILE DATE
      append the records of plan PLAN_ID (its new strategies, then its test) to the memory file; DATA_FILE holds one
      JSON object {"source", "from", "to", "judge"} with the data the test will use and its judge
      {"targetMilliR", "testFrom", "inputSha256"}, DATE (YYYY-MM-DD) is the date of the records
  practice MEMORY_FILE
      print the ranked next practice plans of a memory file that holds tests on invented prices only, none on unseen
      data, spelled exactly as the add command of src/memory/cli.ts writes it
  practice-write MEMORY_FILE PLAN_ID DATA_FILE DATE
      append the records of practice plan PLAN_ID to such a memory file, as write does; its test is on invented prices
Only an hourly plan whose data ends on or before 2018-12-31 can be written.
Writing a plan counts its tries at once: they count from the moment write appends the plan records, also if the
test never runs. Running the test remains a separate decision.
One writer at a time is assumed: never run two write commands, or any other writer, on the same memory file at once.
Build and run it with:
  npx vite build --ssr src/generate/cli.ts --outDir <folder outside the checkout>
  node <folder>/cli.js <command> ...
`;

const ARITY: Record<string, number> = { show: 1, write: 4, practice: 1, 'practice-write': 4 };
const NOT_CANONICAL = 'practice needs a memory file as the add command writes it\n';
const NOT_PRACTICE = 'practice needs a memory file with tests on invented prices only, and none on unseen data\n';
const DATA_KEYS = ['source', 'from', 'to', 'judge'] as const;
const DATA_RULES = {
  'overlaps-source': 'the data overlaps the data of an earlier test of this strategy and market\n',
  'not-longer': 'the data period is not longer than that of the source test\n',
  'not-hour': 'only a plan on the hour timescale can be written\n',
  'after-limit': 'the data period ends after the last day of the learning cycle\n',
} as const;

type Read =
  | { ok: true; text: string; fd: number; dev: bigint; ino: bigint; size: bigint }
  | { ok: false; why: 'not-regular' | 'too-large' | 'cannot-read' };

const errorLine = (e: MemoryError) => `line ${e.line}: ${e.code}${e.field === undefined ? '' : ` (${e.field})`}\n`;
/** Strict UTF-8 that keeps a byte order mark, so such a file fails JSON validation instead of passing unseen. */
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * A regular file of at most `limit` bytes, opened once without following a link and without blocking (a named pipe
 * cannot hang the open). Type and size are checked on that descriptor, at most limit + 1 bytes are read, and a file
 * whose size changed while it was read is refused. Each chunk is filled before the next one is allocated, so short
 * reads cannot pile up buffers. On success the descriptor stays open for the caller to close; otherwise it is closed.
 */
function readInput(path: string, limit: number): Read {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    // O_NOFOLLOW meeting a link fails with ELOOP; some kinds of file (a socket) cannot be opened at all.
    return { ok: false, why: (e as { code?: unknown } | null)?.code === 'ELOOP' || notAFile(path) ? 'not-regular' : 'cannot-read' };
  }
  let keep = false;
  try {
    const s = fstatSync(fd, { bigint: true });
    if (!s.isFile()) return { ok: false, why: 'not-regular' };
    if (s.size > BigInt(limit)) return { ok: false, why: 'too-large' };
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= limit) {
      const chunk = Buffer.alloc(Math.min(CHUNK, limit + 1 - total));
      let used = 0;
      while (used < chunk.length) {
        const got = readSync(fd, chunk, used, chunk.length - used, null);
        if (got === 0) break;
        used += got;
      }
      chunks.push(chunk.subarray(0, used));
      total += used;
      if (used < chunk.length) break;
    }
    if (total > limit) return { ok: false, why: 'too-large' };
    if (BigInt(total) !== s.size) return { ok: false, why: 'cannot-read' };
    const text = decoder.decode(Buffer.concat(chunks, total));
    keep = true;
    return { ok: true, text, fd, dev: s.dev, ino: s.ino, size: s.size };
  } catch {
    return { ok: false, why: 'cannot-read' };
  } finally {
    if (!keep) closeQuietly(fd);
  }
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Only read from: nothing is lost.
  }
}

/** For the diagnostic only, after an open failed: whether the path names something other than a regular file. */
function notAFile(path: string): boolean {
  try {
    return !lstatSync(path).isFile();
  } catch {
    return false;
  }
}

const memoryMessage = (why: 'not-regular' | 'too-large' | 'cannot-read') =>
  why === 'not-regular' ? 'the memory file is not a regular file\n' : why === 'too-large' ? errorLine({ line: 0, code: 'file-too-large' }) : 'cannot read the memory file\n';

/** Thrown by appendAll; carries nothing from the failure itself. */
class WriteFailed {}

/**
 * Appends all of `bytes` to the memory file, which must still be the very regular file that was validated, at the
 * size it had (`expect.fd` is the read descriptor of that file, still open). The append is complete once every byte
 * is written and flushed; a write or flush that fails before that cuts the file back to that size on the same
 * descriptor (one writer is assumed). A file that fails the identity check is never written or cut. A close that
 * fails after a complete append is checked against the validated file through `expect.fd`: the append counts as done
 * only when that file is exactly its original size plus `bytes` and ends in `bytes`.
 */
function appendAll(path: string, bytes: Uint8Array, expect: { fd: number; dev: bigint; ino: bigint; size: bigint }): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let complete = false;
  try {
    const s = fstatSync(fd, { bigint: true });
    if (!s.isFile() || s.dev !== expect.dev || s.ino !== expect.ino || s.size !== expect.size) throw new WriteFailed();
    let done = 0;
    try {
      while (done < bytes.length) {
        const n = writeSync(fd, bytes, done, bytes.length - done);
        // A write that makes no progress would be retried forever: fail instead.
        if (!(n > 0)) throw new WriteFailed();
        done += n;
      }
      fsyncSync(fd);
    } catch (e) {
      if (done > 0) {
        try {
          ftruncateSync(fd, Number(expect.size));
        } catch {
          // Nothing more can be done here; the command still reports the failure.
        }
      }
      throw e;
    }
    complete = true;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // The descriptor is gone either way: it is never closed again. After a complete append, the command fails only
      // when the validated file does not hold it.
      if (complete && !holdsAppend(expect, bytes)) throw new WriteFailed();
    }
  }
}

/** Whether the validated file, read through its still open descriptor, is its original size plus `bytes`, ending in them. */
function holdsAppend(expect: { fd: number; size: bigint }, bytes: Uint8Array): boolean {
  try {
    if (fstatSync(expect.fd, { bigint: true }).size !== expect.size + BigInt(bytes.length)) return false;
    const back = Buffer.alloc(bytes.length);
    let used = 0;
    while (used < back.length) {
      const got = readSync(expect.fd, back, used, back.length - used, Number(expect.size) + used);
      if (got === 0) return false;
      used += got;
    }
    return back.equals(bytes);
  } catch {
    return false;
  }
}

export async function main(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => void process.stdout.write(s));
  const stderr = io.stderr ?? ((s: string) => void process.stderr.write(s));
  const fail = (message: string) => {
    stderr(message);
    return 1;
  };
  const [command, ...args] = argv;
  if (command === undefined || !Object.prototype.hasOwnProperty.call(ARITY, command) || ARITY[command] !== args.length) {
    stderr(USAGE);
    return 2;
  }
  const [memoryFile, planIdArg, dataFile, date] = args;
  const input = readInput(memoryFile, MAX_MEMORY);
  if (!input.ok) return fail(memoryMessage(input.why));
  // The memory descriptor stays open until the append has passed its identity check: while it is open, the file
  // system cannot give its inode number to a file that replaced it.
  try {
    const parsed = parseMemory(input.text);
    if (!parsed.ok) return fail(parsed.errors.map(errorLine).join(''));
    const memory = parsed.memory;
    const mode: Mode = command === 'practice' || command === 'practice-write' ? 'practice' : 'real';
    if (mode === 'practice') {
      // Only the very lines the add command writes: the cycle command refuses any other spelling, so a plan from it
      // could never run. Then only tests on invented prices, withdrawn ones included, and none on unseen data.
      if (memory.records.map((r) => serializeRecord(r) + '\n').join('') !== input.text) return fail(NOT_CANONICAL);
      if (!practiceOnly(memory)) return fail(NOT_PRACTICE);
    }
    const generation = generate(memory, mode);
    if (command === 'show' || command === 'practice') {
      stdout(renderPlans(generation, mode));
      return 0;
    }

    // write or practice-write MEMORY_FILE PLAN_ID DATA_FILE DATE
    const plan = generation.plans.find((p) => p.id === planIdArg);
    if (plan === undefined) return fail('no such plan\n');
    const dataInput = readInput(dataFile, MAX_DATA);
    if (!dataInput.ok) return fail(dataInput.why === 'too-large' ? 'data file: file-too-large\n' : 'cannot read the data file\n');
    closeQuietly(dataInput.fd);
    let value: unknown;
    try {
      value = JSON.parse(dataInput.text);
    } catch {
      return fail('data file: not-json\n');
    }
    if (!isRecord(value)) return fail('data file: not-object\n');
    if (Reflect.ownKeys(value).some((k) => typeof k !== 'string' || !(DATA_KEYS as readonly string[]).includes(k))) return fail('data file: unknown-field\n');
    for (const key of DATA_KEYS) if (!Object.prototype.hasOwnProperty.call(value, key)) return fail(`data file: missing-field (${key})\n`);
    const made = planRecords(memory, plan, { source: value.source, from: value.from, to: value.to, judge: value.judge }, date);
    if (!made.ok) {
      if (made.kind === 'record') return fail(errorLine(made.error));
      return fail(DATA_RULES[made.rule]);
    }
    const bytes = new TextEncoder().encode(made.records.map((r) => serializeRecord(r) + '\n').join(''));
    if (input.size + BigInt(bytes.length) > BigInt(MAX_MEMORY)) return fail(errorLine({ line: 0, code: 'file-too-large' }));
    io.beforeAppend?.();
    try {
      appendAll(memoryFile, bytes, { fd: input.fd, dev: input.dev, ino: input.ino, size: input.size });
    } catch {
      return fail('cannot write the memory file\n');
    }
    // The plan is written and its tries count: a report of that which fails cannot change the outcome.
    try {
      stdout(`added ${plan.id} (records: ${made.records.length})\n`);
    } catch {
      // Nothing to undo: the records are in the memory.
    }
    return 0;
  } catch {
    return fail('the command failed\n');
  } finally {
    closeQuietly(input.fd);
  }
}

/** Lets a stream that fails (a reader that went away: EPIPE) drop its output instead of crashing with a stack trace. */
export function ignoreStreamErrors(...streams: readonly NodeJS.EventEmitter[]): void {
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

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseState, type AccountState } from '../src/core/account';
import { isRecord } from '../src/core/record';
import { accountSummary, continues } from './accountOrder';

/**
 * Where the state that the bot starts with came from: its file, a copy of it, or nowhere. It is
 * `unclear` when only the owner can say which one is right: `data` is then only there to be
 * shown, nothing may be done with the account, and nothing is saved.
 */
export type StateSource = 'file' | 'copy' | 'new' | 'unclear';

/** What every saved state has. All but the account is filled in when it is saved. */
export interface Stored {
  account?: unknown;
  /** Never goes back. It is there to be shown: it never proves which state is newer. */
  savedAt?: number;
  /** See Line. Missing in a state from before saves were numbered. */
  line?: Line;
  /** The checksum of everything before it, so always the last field. */
  sum?: string;
}

/**
 * The saves that a state was made from: each run of the bot that saved it and went on with it,
 * and how many times that run had saved by then. The last one is the save itself. A run has a
 * name that is never used again, and it only ever goes on with one state. So a state that names
 * the save of another state was made from that state, whatever the clock said, and two states
 * that went their own way never name each other.
 */
export type Line = readonly (readonly [run: string, saves: number])[];

export interface LoadedState<T> {
  data: Partial<T>;
  from: StateSource;
  /** What went wrong, in a sentence for the log and the status ('' when nothing did). */
  problem: string;
}

type Usable<T> = { kind: 'state'; source: string; bytes: Buffer; text: string; data: Partial<T>; account: AccountState | null; line: Line };
/** `account` and `line`: those in a damaged file, when they at least can be read. They prove nothing for it. */
type Damaged = { kind: 'damaged'; source: string; bytes: Buffer; why: string; account: AccountState | null; line: Line | null };
type Content<T> = Usable<T> | Damaged | { kind: 'missing'; source: string } | { kind: 'unreadable'; source: string; why: string };

/** In the name of what a bot had not saved yet when something else had written the state file. */
const UNSAVED = 'unsaved';
/** How many runs a state remembers. Only files of the last few are ever compared. */
const LINE_CAP = 200;

/** The end of the name of a write that is not finished, or only missed its name. It names the run, except in older versions. */
const UNFINISHED = /(\.[0-9a-f]{16})?\.tmp$/;

/** After so many looks in a row (see changed) at which a file can't be read, it is no longer a moment without an answer. */
const BLIND_LOOKS = 10;

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sha256 = (content: string | Buffer) => createHash('sha256').update(content).digest('hex');

const same = (a: Buffer | null, b: Buffer | null) => a === b || (!!a && !!b && a.equals(b));

/** Adds the checksum to a saved state, as its last field. */
const seal = (json: string) => `${json.slice(0, -1)},"sum":"${sha256(json)}"}`;
const SEAL = seal('{}').length - 1;

const isSave = (x: unknown) => Array.isArray(x) && x.length === 2 && typeof x[0] === 'string' && Number.isInteger(x[1]) && x[1] > 0;
const asLine = (x: unknown) => (Array.isArray(x) && x.length > 0 && x.every(isSave) ? (x as unknown as Line) : null);

/**
 * The saves behind a state, or null when it is not as the bot saved it. One from before saves
 * were numbered has no past, and gets a name of its own from its content.
 */
function lineOf(text: string, { line, sum }: Stored): Line | null {
  if (line === undefined && sum === undefined) return [[`text:${sha256(text).slice(0, 16)}`, 1]];
  return text === seal(`${text.slice(0, -SEAL)}}`) ? asLine(line) : null;
}

/** Whether the state with line `a` was made from the one with line `b`. */
function madeFrom(a: Line, b: Line): boolean {
  const [run, saves] = b[b.length - 1];
  // Two different states with the number of the same save prove nothing.
  return a.some(([r, n], k) => r === run && (k === a.length - 1 ? n > saves : n >= saves));
}

/**
 * When a state was saved, by what it says itself. The time of its file can be anything, for
 * instance after a backup was put back. NaN without a time, or with one that no date can have.
 */
const savedAt = ({ savedAt: t }: Stored) => (typeof t === 'number' && Number.isInteger(t) && t > 0 && t < 8e15 ? t : NaN);

/** Everything in a state but the account and what is filled in when it is saved. */
const rest = ({ account: _account, savedAt: _savedAt, line: _line, sum: _sum, ...others }: Stored) => others;

/**
 * Whether nothing at all of `b` is lost when `a` is used: not of the account, and not of the
 * strategies, the lessons, the leaderboard or anything else. Two things can prove that:
 *
 *   - `a` was made from `b`: the numbers of their saves say so, and the accounts agree;
 *   - they are the same. Only when their saves have no numbers to go by, the account of `a` may
 *     also be a later moment of the same account, with everything else still the same.
 *
 * A time proves nothing. One that contradicts the content does make it unclear.
 */
function replaces<T extends Stored>(a: Usable<T>, b: Usable<T>): boolean {
  if (a.text === b.text) return true;
  if (!a.account || !b.account || !continues(a.account, b.account)) return false;
  if (madeFrom(a.line, b.line)) return true;
  if (madeFrom(b.line, a.line) || savedAt(a.data) < savedAt(b.data) || !isDeepStrictEqual(rest(a.data), rest(b.data))) return false;
  return isDeepStrictEqual(a.data.account, b.data.account) || (!(a.data.line && b.data.line) && !continues(b.account, a.account));
}

/**
 * The same for any file. A damaged one can't be used, and is kept. When the account in it is
 * still valid, the one that is used has to be a later moment of that account, because the file
 * may have held more than can still be read. Numbers in it that say otherwise make it unclear.
 */
function covers<T extends Stored>(a: Usable<T>, b: Content<T>): boolean {
  if (b.kind === 'state') return replaces(a, b);
  if (b.kind !== 'damaged' || !b.account) return b.kind !== 'unreadable';
  return !!a.account && continues(a.account, b.account) && !continues(b.account, a.account) && (!b.line || madeFrom(a.line, b.line));
}

/**
 * The bot's state on disk: the account, the strategies and the leaderboard. There is the state
 * file, a good copy of an earlier moment, after a power cut maybe writes that were finished and
 * only missed their name, and after a conflict (see there) what a bot had not saved yet.
 *
 * The bot only goes on with one of them when that one provably holds everything of the others
 * (see covers). Usually that is the state file. When it is another one, because the file is
 * gone, damaged or older, `problem` says so. In every other case it is `unclear`, and nothing
 * is written over until the owner has chosen. It starts anew only when there is nothing that
 * can be used and no valid account in anything damaged, and says so unless nothing was ever
 * kept here.
 *
 * Before a restore, everything that is there is first kept as it was, under a name of its own,
 * and so is anything damaged before it is written over. After a restore the copy stays as it is
 * until the restored state is in the state file itself. The state is also looked at before it is
 * written: one that the bot could not load again never replaces a good file.
 *
 * While it runs, it knows what each of those files holds, byte by byte. Every write first gets a
 * name that only this run uses, so it never goes over a write of something else. It only takes
 * the place of a file that still holds what is known. When something else has added or changed
 * one of those files, that is never written over, and it becomes unclear as well, unless all of
 * it is provably in the state of this run (see foreign).
 */
export class StateFile<T extends Stored> {
  /** When the state was last written (0 = not yet), and why the last attempt failed ('' = it did not). */
  savedAt = 0;
  error = '';
  /** Why the copy could not be renewed ('' = it could, or there was no need to). */
  copyError = '';
  /** It is unclear which state is right: nothing may be traded, and none is written. */
  held = false;
  readonly copy: string;
  private copiedAt = 0;
  /** The newest time in a state, read or saved. */
  private newest = 0;
  /** What each file that may hold a state is known to hold: what this run has read or written. One that is not here is not there. */
  private readonly known = new Map<string, Buffer>();
  /** What this run went on with, or has saved last. */
  private mine: Usable<T> | null = null;
  /** These were compared at the start, and are in the state that was used. They get the name under which they are kept. */
  private compared: { source: string; what: string }[] = [];
  /** What this run went on with, its own name, and how many times it has tried to save. */
  private line: Line = [];
  private readonly run = randomBytes(8).toString('hex');
  private saves = 0;
  /** At how many looks in a row a file could not be read, and which one that was. */
  private blind = 0;
  private blindTo = '';
  /** On hold because of this file, and this state of the bot itself still has to be kept. */
  private pending: { source: string; mine: Buffer; what: string } | null = null;

  constructor(
    readonly file: string,
    /** Why this content can't be trusted, or '' when it can. */
    private readonly check: (data: Partial<T>) => string,
    /** A good copy is kept at most this often, and after a restore it stays as it is for this long. */
    private readonly copyEvery = 3_600_000,
    private readonly now: () => number = Date.now,
    /** A state in a few figures, for its owner to choose by. */
    private readonly summary: (data: Partial<T>) => string = ({ account }) => ((a) => (a ? accountSummary(a) : ''))(parseState(account)),
  ) {
    this.copy = file.replace(/(\.json)?$/, '.good.json');
  }

  load(): LoadedState<T> {
    const found = this.look();
    const [main, ...others] = found;
    for (const f of found) if ('bytes' in f) this.known.set(f.source, f.bytes);
    const states = found.filter((f): f is Usable<T> => f.kind === 'state');
    this.newest = Math.max(0, ...states.map((f) => savedAt(f.data)).filter((t) => t > 0));
    const best = states.find((a) => found.every((b) => covers(a, b)));
    // What can't be read may be fine, and newer. What is damaged may be all that is left of an account.
    if (!best && found.some((f) => f.kind === 'unreadable' || f.kind === 'state' || (f.kind === 'damaged' && f.account))) return this.hold(found);

    const damaged = (list: readonly Content<T>[]) => list.flatMap((f) => (f.kind === 'damaged' ? [`${basename(f.source)} can't be used (${f.why}); it is kept as ${this.setAside(f.source)}`] : []));
    // What it goes on with, and before that what only has the same content: that is in it as well.
    if (best) this.mine = best;
    this.compared = found.slice(2).flatMap((f) => (f === best || !('bytes' in f) ? [] : [{ source: f.source, what: f.kind === 'state' ? 'original' : 'unreadable' }]));
    if (best) this.line = [...states.filter((f) => f !== best && !madeFrom(best.line, f.line)).map((f) => f.line[f.line.length - 1]), ...best.line].slice(-LINE_CAP);
    if (best === main) {
      const problem = damaged(others).join('. ');
      this.keepCopy(best);
      return this.held ? { data: best.data, from: 'unclear', problem: this.error } : { data: best.data, from: 'file', problem };
    }
    const problems = [
      main.kind === 'damaged'
        ? `The saved state can't be used (${main.why}); it is kept as ${this.setAside(this.file)}`
        : main.kind === 'state' && best
          ? `The saved state of ${this.when(main)} is older than ${basename(best.source)} of ${this.when(best)}; it is kept as ${this.setAside(this.file, 'original')}`
          : 'The saved state is missing',
      ...damaged(others),
    ];
    if (best) {
      problems.push(`Restored from ${basename(best.source)} of ${this.when(best)}, kept as ${this.setAside(best.source, 'original')}: what happened after that is not in it`);
      for (const f of others) if (f.kind === 'state' && f !== best) problems.push(`${basename(f.source)} is not used; it is kept as ${this.setAside(f.source, 'original')}`);
      if (best.source !== this.copy && !this.replace(best.source, this.copy, best.bytes)) {
        this.conflict(this.copy, best.bytes);
        return { data: best.data, from: 'unclear', problem: this.error };
      }
      this.copiedAt = this.now();
      return { data: best.data, from: 'copy', problem: problems.join('. ') };
    }
    // Without anything that was kept this is simply the first start.
    const kept = this.kept();
    if (!kept.length) return { data: {}, from: 'new', problem: '' };
    return { data: {}, from: 'new', problem: `${problems.join('. ')}. There is no good copy, so this is a new start. Kept here: ${kept.join(', ')}` };
  }

  /**
   * Whether something else has added or changed a file that may hold a state, such as its owner
   * with a backup or a second bot. Then nothing may be traded: the next save() keeps everything
   * and waits for the owner. A file that is gone holds no state: when needed it is written again.
   *
   * One that can't be read is never written over. For a moment that can be a problem of the
   * disk, and a save then says why it fails. When it lasts, it is not known what is there.
   */
  changed(): boolean {
    try {
      const found = this.foreign(true) !== '';
      this.blind = 0;
      return found;
    } catch {
      return ++this.blind >= BLIND_LOOKS;
    }
  }

  /**
   * The first file with something that this run has not read or written and that is not provably
   * in its own state, or ''. An earlier moment of that state is, and is kept as it is before it
   * counts as known. Anything else may be a state that is needed, also when it can't be used
   * (yet): it may still be being written. For the state file itself, any change counts.
   *
   * Throws when there is none, but a file can't be read and so can't be compared. Then nothing
   * may be written over. Next to a copy that can't be read (and not `withCopy`), the state itself
   * can still be saved.
   */
  private foreign(withCopy = false): string {
    let failed: unknown = null;
    // The state file last: it is the one that is written over next.
    for (const source of this.sources().reverse()) {
      if (source.endsWith(`.${this.run}.tmp`)) continue; // only this run writes there
      try {
        const bytes = this.bytesOf(source);
        if (same(bytes, this.known.get(source) ?? null)) continue;
        if (bytes) {
          const f = this.read(source, bytes);
          if (source === this.file || f.kind !== 'state' || !this.mine || !replaces(this.mine, f)) return source;
          if (!same(bytes, this.mine.bytes)) this.keep(source, 'original', bytes);
          this.known.set(source, bytes);
        } else this.known.delete(source);
      } catch (e) {
        if (!withCopy && source.startsWith(this.copy)) continue;
        failed ??= e;
        this.blindTo = source;
      }
    }
    if (failed) throw failed;
    return '';
  }

  /** Writes over nothing, and says what there is and what the owner can do. */
  private hold(found: readonly Content<T>[], why = 'It is not clear which saved account is the right one'): LoadedState<T> {
    this.held = true;
    const states = found.filter((f): f is Usable<T> => f.kind === 'state');
    const items: string[] = [];
    const kept: string[] = [];
    for (const f of found) {
      const name = basename(f.source);
      if (f.kind === 'unreadable') items.push(`${name} can't be read (${f.why})`);
      if (f.kind === 'damaged') {
        items.push(`${name} can't be used (${f.why})${f.account ? `, but the account in it is valid: ${accountSummary(f.account)}` : ''}`);
        kept.push(basename(this.setAside(f.source)));
      }
      if (f.kind === 'state') {
        const figures = this.summary(f.data);
        items.push(`${name}: saved ${this.when(f)}${figures ? `, ${figures}` : ''}`);
        kept.push(basename(this.setAside(f.source, 'original')));
      }
    }
    // Two states with the same account look the same, so it says what is not.
    const parts = states.map(({ data }) => ({ ...rest(data), account: data.account }) as Record<string, unknown>);
    const other = [...new Set(parts.flatMap(Object.keys))].filter((k) => parts.some((p) => !isDeepStrictEqual(p[k], parts[0][k])));
    this.error = [
      `${why}, so nothing is traded or saved`,
      items.join('; '),
      ...(other.some((k) => k !== 'account') ? [`Not the same in each: ${other.sort().join(', ')}`] : []),
      ...(kept.length ? [`Kept as ${kept.join(', ')}`] : []),
      'Stop the bot, move each file that should not be used to another folder, and start it again',
    ].join('. ');
    return { data: states[0]?.data ?? {}, from: 'unclear', problem: this.error };
  }

  /**
   * Something else has added or changed this file while the bot ran. It stays as it is, and so
   * does everything else. The state of this bot gets a name of its own when it is nowhere else,
   * and the next start compares it with the other files. When that fails it is tried again with
   * the next save.
   */
  private conflict(source: string, mine: Buffer, what = 'was changed by something else while the bot was running'): void {
    const why = `${basename(source)} ${what}`;
    this.held = true;
    this.pending = { source, mine, what };
    const holds = (f: Content<T>) => 'bytes' in f && same(f.bytes, mine);
    try {
      if (![this.file, this.copy].some((f) => holds(this.read(f)))) this.keep(this.file, UNSAVED, mine);
      // These hold nothing but what is kept now, or an earlier moment of it.
      for (const f of [this.file, this.copy]) rmSync(this.unnamed(f), { force: true });
      this.hold(this.look(), why);
      this.pending = null;
    } catch (e) {
      this.error = `${why}, so nothing is traded or saved. What this bot had not saved yet could not be kept either: ${reason(e)}`;
    }
  }

  /** Gives what was compared at the start the name under which it is kept, once the state that holds it is saved. */
  private settle(): void {
    this.compared = this.compared.filter(({ source, what }) => {
      try {
        const bytes = this.bytesOf(source);
        if (!bytes) return false;
        renameSync(source, this.keep(source, what, bytes));
        this.known.delete(source);
        return false;
      } catch {
        return true; // it stays as it is, and is tried again with the next save
      }
    });
  }

  /** The time to show for a state: the one it was saved at, or else the one of its file. */
  private when(f: Usable<T>): string {
    return new Date(savedAt(f.data) || statSync(f.source).mtimeMs).toISOString();
  }

  /** On hold, and what this bot had not saved yet is kept nowhere so far. */
  get lost(): boolean {
    return this.pending !== null;
  }

  /** Writes the state. Returns false, with the reason in `error`, when it was not written. */
  save(data: T): boolean {
    if (this.held) {
      if (this.pending) this.conflict(this.pending.source, this.pending.mine, this.pending.what);
      return false;
    }
    try {
      this.newest = Math.max(this.now(), this.newest + 1);
      // Also an attempt that fails has a number: what it wrote may be found later.
      const line: Line = [...this.line, [this.run, ++this.saves]];
      const text = seal(JSON.stringify({ ...data, savedAt: this.newest, line, sum: undefined }));
      const bytes = Buffer.from(text);
      const stop = () => {
        const source = this.foreign();
        if (source) this.conflict(source, bytes);
        return source !== '';
      };
      // First of all: whatever this bot has to save, something else comes before it.
      if (this.blind >= BLIND_LOOKS) this.conflict(this.blindTo, bytes, "can't be read any more");
      if (this.held || stop()) return false;
      // As it will be read back: in JSON a number that went wrong has become null.
      const why = this.check(JSON.parse(text) as T);
      if (why) throw new Error(`not saved, because it could not be loaded again: ${why}`);
      const unnamed = this.unnamed(this.file);
      this.put(unnamed, bytes);
      // Again, now that the slow part is done.
      if (stop()) return false;
      if (!this.replace(unnamed, this.file, bytes)) {
        this.conflict(this.file, bytes);
        return false;
      }
      // Before anything takes the place of the copy: the state file really holds it.
      const back = this.bytesOf(this.file);
      if (!back) throw new Error('the file does not hold what was written to it');
      if (!same(back, bytes)) {
        // The disk, or something that wrote at the same moment: there is no way to tell.
        this.conflict(this.file, bytes, 'does not hold what was written to it');
        return false;
      }
      const saved = this.read(this.file, back);
      if (saved.kind === 'state') this.mine = saved;
      this.settle();
      this.savedAt = this.now();
      this.error = '';
      if (this.mine && this.savedAt - this.copiedAt >= this.copyEvery) this.keepCopy(this.mine);
      return !this.held;
    } catch (e) {
      this.error = reason(e);
      return false;
    }
  }

  /** Everything that may hold a state, as it is now. */
  private look(): Content<T>[] {
    return this.sources().map((source) => this.read(source));
  }

  /**
   * All files that may hold a state: the state file, its copy, and then those that are there of
   * the writes that were not finished or only missed their name, also of other runs, and of
   * what a bot had not saved yet (see conflict).
   */
  private sources(): string[] {
    const dir = dirname(this.file);
    const [main, copy] = [basename(this.file), basename(this.copy)];
    const start = `${basename(this.file, '.json')}.${UNSAVED}-`;
    // What was kept of these files has a longer name.
    const unsaved = (n: string) => n.startsWith(start) && n.length === start.length + 17 && /[0-9a-f]{12}\.json$/.test(n);
    const of = (n: string) => n.replace(UNFINISHED, '');
    const order = (n: string) => (of(n) === main ? 0 : of(n) === copy ? 1 : 2);
    const more = readdirSync(dir).filter((n) => n !== main && n !== copy && (of(n) === main || of(n) === copy || unsaved(of(n))));
    return [this.file, this.copy, ...more.sort((a, b) => order(a) - order(b) || (a < b ? -1 : 1)).map((n) => join(dir, n))];
  }

  /** The names of all files that were kept here, now or before. */
  private kept(): string[] {
    return readdirSync(dirname(this.file)).filter((n) => n.startsWith(basename(this.file, 'json')) && /-[0-9a-f]{12}\.json$/.test(n)).sort();
  }

  /** The name under which a content of a file is kept. It is made from that content. */
  private named(file: string, what: string, content: string | Buffer): string {
    return file.replace(/(\.json)?$/, `.${what}-${sha256(content).slice(0, 12)}.json`);
  }

  /** The content of a file, or null when there is none. */
  private bytesOf(source: string): Buffer | null {
    try {
      return readFileSync(source);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  private read(source: string, content?: Buffer): Content<T> {
    let found: Buffer | null;
    try {
      found = content ?? this.bytesOf(source);
    } catch (e) {
      return { kind: 'unreadable', source, why: reason(e) };
    }
    if (!found) return { kind: 'missing', source };
    const bytes = found;
    const text = bytes.toString('utf8');
    let account: AccountState | null = null;
    let readable: Line | null = null;
    const damaged = (why: string): Damaged => ({ kind: 'damaged', source, bytes, why, account, line: readable });
    try {
      const data: unknown = JSON.parse(text);
      if (!isRecord(data)) return damaged('it is not a saved state');
      account = parseState(data.account);
      readable = asLine(data.line);
      const line = lineOf(text, data as Stored);
      if (!line) return damaged('it was changed after the bot saved it');
      const why = this.check(data as Partial<T>);
      return why ? damaged(why) : { kind: 'state', source, bytes, text, data: data as Partial<T>, account, line };
    } catch (e) {
      return damaged(text.trim() ? reason(e) : 'the file is empty');
    }
  }

  /**
   * Keeps the content of a file under its own name (see named), so the same content is kept
   * once, however often the bot restarts. Throws when that is not possible: then the
   * bot must not start, because its first save would overwrite the only copy.
   */
  private setAside(file: string, what = 'unreadable'): string {
    return this.keep(file, what, readFileSync(file));
  }

  private keep(file: string, what: string, bytes: Buffer): string {
    const kept = this.named(file, what, bytes);
    // Not only when there is such a name: what it holds can be damaged.
    if (!same(this.bytesOf(kept), bytes)) this.write(kept, bytes);
    return kept;
  }

  /** Renews the copy, unless something else has changed one of the files meanwhile. */
  private keepCopy(state: Usable<T>): void {
    try {
      const unnamed = this.unnamed(this.copy);
      this.put(unnamed, state.bytes);
      const source = this.foreign(true);
      if (source || !this.replace(unnamed, this.copy, state.bytes)) return this.conflict(source || this.copy, state.bytes);
      this.copiedAt = this.now();
      this.copyError = '';
    } catch (e) {
      // The state itself is written; the copy is tried again with the next save.
      this.copyError = `The good copy can't be renewed: ${reason(e)}`;
    }
  }

  /**
   * Gives `from`, which holds these bytes, the name `to`. Only when `to` still holds what is
   * known: otherwise nothing happens. This is the last look, right before it would be lost.
   */
  private replace(from: string, to: string, bytes: Buffer): boolean {
    if (!same(this.bytesOf(to), this.known.get(to) ?? null)) return false;
    renameSync(from, to);
    this.known.delete(from);
    this.known.set(to, bytes);
    return true;
  }

  /** The name of a write that is not finished. Only this run uses it, so it can't go over a write of something else. */
  private unnamed(file: string): string {
    return `${file}.${this.run}.tmp`;
  }

  /** Writes to another file first, so a power cut leaves the old or the new one. Only for a name that is made from its content. */
  private write(file: string, content: Buffer): void {
    const unnamed = this.unnamed(file);
    this.put(unnamed, content);
    renameSync(unnamed, file);
  }

  /** Writes a file all the way to the disk. */
  private put(file: string, content: Buffer): void {
    writeFileSync(file, content);
    const fd = openSync(file, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

/**
 * Runs `fn` once, right after the current code has finished, however often it is asked for.
 * For saving after a trade: the event of a fill comes before the autopilot has noted that the
 * position is its own, so a save inside the event would store a position without an owner.
 */
export function soon(fn: () => void): () => void {
  let waiting = false;
  return () => {
    if (waiting) return;
    waiting = true;
    setImmediate(() => {
      waiting = false;
      fn();
    });
  };
}

import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { parseState } from '../src/core/account';
import { accountSummary, continues } from './accountOrder';

/**
 * Where the state that the bot starts with came from: its file, a copy of it, or nowhere. It is
 * `unclear` when only the owner can say which one is right: `data` is then only there to be
 * shown, nothing may be done with the account, and nothing is saved.
 */
export type StateSource = 'file' | 'copy' | 'new' | 'unclear';

/** What every saved state has. `savedAt` is filled in when it is saved, and never goes back. */
export interface Stored {
  account?: unknown;
  savedAt?: number;
}

export interface LoadedState<T> {
  data: Partial<T>;
  from: StateSource;
  /** What went wrong, in a sentence for the log and the status ('' when nothing did). */
  problem: string;
}

type Usable<T> = { kind: 'state'; source: string; data: Partial<T>; text: string };
type Content<T> = Usable<T> | { kind: 'missing'; source: string } | { kind: 'damaged' | 'unreadable'; source: string; why: string };

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** When a state was saved, by its own account (NaN when it does not say). The time of a file can be anything. */
const savedAt = (data: Stored) => (Number.isSafeInteger(data.savedAt) && data.savedAt! > 0 ? data.savedAt! : NaN);

/** Whether nothing of `b` is lost when `a` is used: it holds its whole account, and no time says that `b` is newer. */
function replaces<T extends Stored>(a: Usable<T>, b: Usable<T>): boolean {
  if (a.text === b.text) return true;
  const [x, y] = [parseState(a.data.account), parseState(b.data.account)];
  if (!x || !y || !continues(x, y)) return false;
  const [at, then] = [savedAt(a.data), savedAt(b.data)];
  if (at > then) return true;
  if (at < then) return false;
  // Without two times that differ, the account itself has to tell.
  return !continues(y, x) || JSON.stringify(x) === JSON.stringify(y);
}

/**
 * The bot's state on disk: the account, the strategies and the leaderboard. There is the state
 * file, a good copy of an earlier moment, and after a power cut maybe a write that was finished
 * and only missed its name.
 *
 * The bot only goes on with one of them when that one provably holds everything of the others
 * and is the newest (see continues). Usually that is the state file. When it is another one,
 * because the file is gone, damaged or older, `problem` says so. In every other case it is
 * `unclear`, and nothing is written at all until the owner has chosen. It starts anew only when
 * there is nothing that can be used, and says so unless nothing was ever kept here.
 *
 * Before a restore, everything that is there is first kept as it was, under a name of its own,
 * and so is anything damaged before it is written over. After a restore the copy stays as it is
 * until the restored state is in the state file itself. The state is also looked at before it is
 * written: one that the bot could not load again never replaces a good file.
 */
export class StateFile<T extends Stored> {
  /** When the state was last written (0 = not yet), and why the last attempt failed ('' = it did not). */
  savedAt = 0;
  error = '';
  readonly copy: string;
  private copiedAt = 0;
  /** The newest time in a state, read or saved. */
  private newest = 0;
  /** It is unclear which state is right, so none is written. */
  private held = false;

  constructor(
    readonly file: string,
    /** Why this content can't be trusted, or '' when it can. */
    private readonly check: (data: Partial<T>) => string,
    /** A good copy is kept at most this often, and after a restore it stays as it is for this long. */
    private readonly copyEvery = 3_600_000,
    private readonly now: () => number = Date.now,
  ) {
    this.copy = file.replace(/(\.json)?$/, '.good.json');
  }

  load(): LoadedState<T> {
    const found = [this.file, this.copy, `${this.file}.tmp`, `${this.copy}.tmp`].map((source) => this.read(source));
    const states = found.filter((f): f is Usable<T> => f.kind === 'state');
    this.newest = Math.max(0, ...states.map((f) => savedAt(f.data)).filter((t) => t > 0));
    const best = states.find((a) => states.every((b) => replaces(a, b)));
    // What can't be read may be fine, and newer. Only an unfinished write next to a state does not matter.
    const locked = found.some((f, k) => f.kind === 'unreadable' && (k < 2 || !states.length));
    if (locked || (states.length && !best)) return this.hold(found, states);

    const [main, ...others] = found;
    const damaged = (list: readonly Content<T>[]) => list.flatMap((f) => (f.kind === 'damaged' ? [`${basename(f.source)} can't be used (${f.why}); it is kept as ${this.setAside(f.source)}`] : []));
    if (best === main) {
      const problem = damaged(others).join('. ');
      this.keepCopy(best.text);
      return { data: best.data, from: 'file', problem };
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
      // Under its own name the next write would go over it.
      if (best.source !== this.copy) renameSync(best.source, this.copy);
      this.copiedAt = this.now();
      return { data: best.data, from: 'copy', problem: problems.join('. ') };
    }
    // What was set aside, now or before: without any of it this is simply the first start.
    const kept = readdirSync(dirname(this.file)).filter((n) => n.startsWith(basename(this.file, 'json')) && /-[0-9a-f]{12}\.json$/.test(n));
    if (!kept.length) return { data: {}, from: 'new', problem: '' };
    return { data: {}, from: 'new', problem: `${problems.join('. ')}. There is no good copy, so this is a new start. Kept here: ${kept.sort().join(', ')}` };
  }

  /** Leaves everything as it is, and says what there is and what the owner can do. */
  private hold(found: readonly Content<T>[], states: readonly Usable<T>[]): LoadedState<T> {
    const items: string[] = [];
    const kept: string[] = [];
    for (const f of found) {
      const name = basename(f.source);
      if (f.kind === 'unreadable') items.push(`${name} can't be read (${f.why})`);
      if (f.kind === 'damaged') {
        items.push(`${name} can't be used (${f.why})`);
        kept.push(basename(this.setAside(f.source)));
      }
      if (f.kind === 'state') {
        const account = parseState(f.data.account);
        items.push(`${name}: saved ${this.when(f)}${account ? `, ${accountSummary(account)}` : ''}`);
        kept.push(basename(this.setAside(f.source, 'original')));
      }
    }
    this.held = true;
    this.error = [
      'It is not clear which saved account is the right one, so nothing is traded or saved',
      items.join('; '),
      ...(kept.length ? [`Kept as ${kept.join(', ')}`] : []),
      'Stop the bot, move each file that should not be used to another folder, and start it again',
    ].join('. ');
    return { data: states[0]?.data ?? {}, from: 'unclear', problem: this.error };
  }

  /** The time to show for a state: the one it was saved at, or else the one of its file. */
  private when(f: Usable<T>): string {
    return new Date(savedAt(f.data) || statSync(f.source).mtimeMs).toISOString();
  }

  /** Writes the state. Returns false, with the reason in `error`, when it was not written. */
  save(data: T): boolean {
    if (this.held) return false;
    try {
      // Later than every state before it, also when the clock was set back: the order tells which one is newest.
      this.newest = Math.max(this.now(), this.newest + 1);
      const text = JSON.stringify({ ...data, savedAt: this.newest });
      // As it will be read back: in JSON a number that went wrong has become null.
      const why = this.check(JSON.parse(text) as T);
      if (why) throw new Error(`not saved, because it could not be loaded again: ${why}`);
      this.write(this.file, text);
      // Before anything takes the place of the copy: the state file really holds it.
      if (readFileSync(this.file, 'utf8') !== text) throw new Error('the file does not hold what was written to it');
      this.savedAt = this.now();
      this.error = '';
      if (this.savedAt - this.copiedAt >= this.copyEvery) this.keepCopy(text);
      return true;
    } catch (e) {
      this.error = reason(e);
      return false;
    }
  }

  private read(source: string): Content<T> {
    let text: string;
    try {
      text = readFileSync(source, 'utf8');
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing', source } : { kind: 'unreadable', source, why: reason(e) };
    }
    const damaged = (why: string): Content<T> => ({ kind: 'damaged', source, why });
    try {
      const data = JSON.parse(text) as Partial<T> | null;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return damaged('it is not a saved state');
      const why = this.check(data);
      return why ? damaged(why) : { kind: 'state', source, data, text };
    } catch (e) {
      return damaged(text.trim() ? reason(e) : 'the file is empty');
    }
  }

  /**
   * Keeps the content of a file under a name that is made from that content, so the same file
   * is kept once, however often the bot restarts. Throws when that is not possible: then the
   * bot must not start, because its first save would overwrite the only copy.
   */
  private setAside(file: string, what = 'unreadable'): string {
    const bytes = readFileSync(file);
    const kept = file.replace(/(\.json)?$/, `.${what}-${createHash('sha256').update(bytes).digest('hex').slice(0, 12)}.json`);
    if (!existsSync(kept)) this.write(kept, bytes);
    return kept;
  }

  private keepCopy(text: string): void {
    try {
      this.write(this.copy, text);
      this.copiedAt = this.now();
    } catch {
      /* The state itself is written; the copy is tried again with the next save. */
    }
  }

  /** Writes to another file first, and all the way to the disk, so a power cut leaves the old or the new one. */
  private write(file: string, content: string | Buffer): void {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, content);
    const fd = openSync(tmp, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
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

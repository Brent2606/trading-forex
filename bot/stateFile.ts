import { createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

/** Where the state that the bot starts with came from: its file, a copy of an earlier one, or nowhere. */
export type StateSource = 'file' | 'copy' | 'new';

export interface LoadedState<T> {
  data: Partial<T>;
  from: StateSource;
  /** What went wrong, in a sentence for the log and the status ('' when nothing did). */
  problem: string;
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The bot's state on disk: the account, the strategies and the leaderboard.
 *
 * Nothing that can't be read is ever overwritten. A state file that is damaged, or that holds
 * something the bot can't trust, is first set aside under a name of its own. Then, and also when
 * the file is gone, the bot goes on with the last good copy, and `problem` says so. Without one
 * it uses a write that was finished and only missed its name. It starts anew only when there is
 * none of these, and says so unless nothing was ever kept here. The copy stays as it is until the
 * restored state is in the state file itself. The state is also looked at before it is written:
 * one that the bot could not load again never replaces a good file.
 */
export class StateFile<T extends object> {
  /** When the state was last written (0 = not yet), and why the last attempt failed ('' = it did not). */
  savedAt = 0;
  error = '';
  readonly copy: string;
  private copiedAt = 0;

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

  /** Throws when a file is there and can't be read: it may be fine, so the bot must not start without it. */
  load(): LoadedState<T> {
    const main = this.read(this.file);
    if (main.ok) {
      this.keepCopy(main.text);
      return { data: main.data, from: 'file', problem: '' };
    }
    const problems = [main.missing ? 'The saved state is missing' : `The saved state can't be used (${main.why}); it is kept as ${this.setAside(this.file)}`];
    // The good copy, or else a write that was finished and only missed its name.
    const writes = [`${this.file}.tmp`, `${this.copy}.tmp`];
    for (const source of [this.copy, ...writes]) {
      const other = this.read(source);
      if (other.ok) {
        const at = new Date(statSync(source).mtimeMs).toISOString();
        // Under its own name the next write would go over it.
        if (source !== this.copy) renameSync(source, this.copy);
        this.copiedAt = this.now();
        problems.push(`Restored from ${basename(source)} of ${at}: what happened after that is not in it`);
        // Another finished write can be newer, and the next one would go over it as well.
        for (const left of writes) if (this.holdsState(left)) problems.push(`${basename(left)} is not used; it is kept as ${this.setAside(left, 'unused')}`);
        return { data: other.data, from: 'copy', problem: problems.join('. ') };
      }
      if (!other.missing) problems.push(`${basename(source)} can't be used (${other.why}); it is kept as ${this.setAside(source)}`);
    }
    // What was set aside, now or before: without any of it this is simply the first start.
    const kept = readdirSync(dirname(this.file)).filter((n) => n.startsWith(basename(this.file, 'json')) && /-[0-9a-f]{12}\.json$/.test(n));
    if (!kept.length) return { data: {}, from: 'new', problem: '' };
    return { data: {}, from: 'new', problem: `${problems.join('. ')}. There is no good copy, so this is a new start. Kept here: ${kept.sort().join(', ')}` };
  }

  /** Writes the state. Returns false, with the reason in `error`, when it was not written. */
  save(data: T): boolean {
    try {
      const text = JSON.stringify(data);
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

  private read(file: string): { ok: true; data: Partial<T>; text: string } | { ok: false; missing: boolean; why: string } {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, missing: true, why: '' };
      throw new Error(`${file} can't be read: ${reason(e)}`);
    }
    try {
      const data = JSON.parse(text) as Partial<T> | null;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, missing: false, why: 'it is not a saved state' };
      const why = this.check(data);
      return why ? { ok: false, missing: false, why } : { ok: true, data, text };
    } catch (e) {
      return { ok: false, missing: false, why: text.trim() ? reason(e) : 'the file is empty' };
    }
  }

  /** Whether a file holds a state that can be used. One that can't be read does not count: the good copy is in use. */
  private holdsState(file: string): boolean {
    try {
      return this.read(file).ok;
    } catch {
      return false;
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

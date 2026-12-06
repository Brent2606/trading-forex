import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, ftruncateSync, futimesSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync, type Stats } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseState, type AccountState } from '../src/core/account';
import { isRecord } from '../src/core/record';
import { accountSummary, continues } from './accountOrder';
import { makeHistory } from './history';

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

/**
 * Who may use the files: at most one run of the bot at a time (see StateFile.own). `wait` is how
 * long (ms) the lock of another run has to stay the same before it counts as left behind, `beat`
 * how often (ms) a run shows that it is alive. `wait` has to be many times `beat`: a run that
 * shows nothing for that long is taken for stopped. The bot uses 20 s and 1 s.
 */
export interface Ownership {
  wait: number;
  beat: number;
  /**
   * Folders in the data folder that a run makes in its claim, right after its lock and only when
   * they are not there yet (see own). Nothing else makes them, so no run that may have lost the folder
   * can make them later on.
   */
  folders?: readonly string[];
}

/** The highest number of a lock: one more would not be read back as a lock. */
const MAX_LOCK = 999_999_999_999_999;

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
  /** The lock of this run (see own), '' when it has none, and whether it has given the files back. */
  private lock = '';
  /** Which file that lock is: its device and inode, taken from the file this run made (see own). */
  private lockId = '';
  private given = false;
  private beating: ReturnType<typeof setInterval> | null = null;
  /** The time its lock shows: one second more at each beat, so it changes without a clock (see beat). */
  private beatAt = 0;
  /** Why this run may not use the files any more ('' = it may). */
  private ousted = '';
  /** Another run uses the files: this one never did, and never looks at them again. */
  private refusedBy = false;
  /** Why a folder of the claim is not there ('' = each is, see Ownership.folders). */
  private unmadeWhy = '';
  get unmade(): string {
    return this.unmadeWhy;
  }
  get refused(): boolean {
    return this.refusedBy;
  }
  /** This run gave the files back (see release): after that it writes nothing into the folder. */
  get released(): boolean {
    return this.given;
  }
  /** Another run has taken the files over from this one (see owner): it never uses them again. */
  get displaced(): boolean {
    return this.ousted !== '';
  }
  /** Why it can't be checked now that this run still owns the files ('' = it was checked, see ownership). */
  private unsure = '';
  /**
   * Not '' while it is not known whether this run still owns the files, because the folder does
   * not answer: then nothing may be traded or saved. It is '' again once a look gets an answer;
   * when that lasts ten looks, the bot waits for its owner (see changed).
   */
  get doubt(): string {
    return this.unsure;
  }
  /**
   * A save is still to be made, and it can be made now: the last look showed that this run owns
   * the files. The bot then saves at once, and not with its next round of saves (see due). Until
   * that save goes through its message stands, so the bot never says that a state is saved which
   * is on no disk.
   */
  get owed(): boolean {
    return this.due && !this.held && !this.given && this.unsure === '';
  }
  /**
   * Whether this run may write a file of its own next to the state, such as the tokens of its
   * broker: only while it provably still owns the folder. 'unknown' (the folder does not answer,
   * with the reason in `doubt`) is never a yes. A run that gave the files back, never had them or
   * lost them gets 'no'.
   */
  mayWrite(): 'yes' | 'no' | 'unknown' {
    if (this.given || this.refusedBy || this.ousted) return 'no';
    return this.owns();
  }
  /** Said once when this run took over from one that stopped without giving the files back. */
  private tookOver = '';
  /** On hold because of this file, and this state of the bot itself still has to be kept. */
  private pending: { source: string; mine: Buffer; what: string } | null = null;
  /**
   * A state this run wrote over the state file right before the folder stopped answering (see
   * save): when it was written, and which save of this run it was. It counts as saved only once a look
   * shows that this run still owns the files and that the state file holds exactly these bytes
   * (see confirm). Null when there is no such write.
   */
  private unconfirmed: { bytes: Buffer; at: number; save: number } | null = null;
  /**
   * The state is on no disk, and nothing went over the state file since: a save failed only
   * because ownership could not be checked, or the state file is gone. Its message stands until
   * a save goes through; the bot makes that save as soon as it knows that this run owns the
   * files (see owed).
   */
  private due = false;

  constructor(
    readonly file: string,
    /** Why this content can't be trusted, or '' when it can. */
    private readonly check: (data: Partial<T>) => string,
    /** A good copy is kept at most this often, and after a restore it stays as it is for this long. */
    private readonly copyEvery = 3_600_000,
    private readonly now: () => number = Date.now,
    /** A state in a few figures, for its owner to choose by. */
    private readonly summary: (data: Partial<T>) => string = ({ account }) => ((a) => (a ? accountSummary(a) : ''))(parseState(account)),
    /**
     * Null: no lock, as in the tests of what is in the files. The bot always has one, so a second
     * bot on the same files does nothing (see own).
     */
    private readonly ownership: Ownership | null = null,
  ) {
    this.copy = file.replace(/(\.json)?$/, '.good.json');
  }

  load(): LoadedState<T> {
    // Before anything is read for good or written: is this run the only one?
    const refused = this.ownership ? this.own(this.ownership) : '';
    if (refused) {
      this.held = true;
      this.refusedBy = true;
      this.error = refused;
      const shown = this.read(this.file);
      return { data: shown.kind === 'state' ? shown.data : {}, from: 'unclear', problem: refused };
    }
    const found = this.look();
    const [main, ...others] = found;
    for (const f of found) if ('bytes' in f) this.known.set(f.source, f.bytes);
    const states = found.filter((f): f is Usable<T> => f.kind === 'state');
    this.newest = Math.max(0, ...states.map((f) => savedAt(f.data)).filter((t) => t > 0));
    const best = states.find((a) => found.every((b) => covers(a, b)));
    // What can't be read may be fine, and newer. What is damaged may be all that is left of an account.
    if (!best && found.some((f) => f.kind === 'unreadable' || f.kind === 'state' || (f.kind === 'damaged' && f.account))) return this.hold(found);
    // Without anything usable, a damaged state file, copy or kept state may still have held an
    // account: it is not known which, so there is no new start. Only a write that was cut off
    // before it ever had the name of a state says nothing about one.
    if (!best && found.some((f) => f.kind === 'damaged' && !UNFINISHED.test(basename(f.source)))) {
      return this.hold(found, "The account can't be known: no saved state can be used, and a file that may hold one is damaged");
    }

    const damaged = (list: readonly Content<T>[]) => list.flatMap((f) => (f.kind === 'damaged' ? [`${basename(f.source)} can't be used (${f.why}); it is kept as ${this.setAside(f)}`] : []));
    // What it goes on with, and before that what only has the same content: that is in it as well.
    if (best) this.mine = best;
    this.compared = found.slice(2).flatMap((f) => (f === best || !('bytes' in f) ? [] : [{ source: f.source, what: f.kind === 'state' ? 'original' : 'unreadable' }]));
    if (best) this.line = [...states.filter((f) => f !== best && !madeFrom(best.line, f.line)).map((f) => f.line[f.line.length - 1]), ...best.line].slice(-LINE_CAP);
    if (best === main) {
      const problem = [this.tookOver, ...damaged(others)].filter(Boolean).join('. ');
      this.keepCopy(best);
      return this.held ? { data: best.data, from: 'unclear', problem: this.error } : { data: best.data, from: 'file', problem };
    }
    const problems = [
      main.kind === 'damaged'
        ? `The saved state can't be used (${main.why}); it is kept as ${this.setAside(main)}`
        : main.kind === 'state' && best
          ? `The saved state of ${this.when(main)} is older than ${basename(best.source)} of ${this.when(best)}; it is kept as ${this.setAside(main, 'original')}`
          : 'The saved state is missing',
      ...damaged(others),
    ];
    if (best) {
      problems.push(`Restored from ${basename(best.source)} of ${this.when(best)}, kept as ${this.setAside(best, 'original')}: what happened after that is not in it`);
      for (const f of others) if (f.kind === 'state' && f !== best) problems.push(`${basename(f.source)} is not used; it is kept as ${this.setAside(f, 'original')}`);
      if (best.source !== this.copy && !this.replace(best.source, this.copy, best.bytes)) {
        this.conflict(this.copy, best.bytes);
        return { data: best.data, from: 'unclear', problem: this.error };
      }
      this.copiedAt = this.now();
      return { data: best.data, from: 'copy', problem: [this.tookOver, ...problems].filter(Boolean).join('. ') };
    }
    // Without anything that was kept this is simply the first start.
    const kept = this.kept();
    if (!kept.length) return { data: {}, from: 'new', problem: this.tookOver };
    return { data: {}, from: 'new', problem: [this.tookOver, `${problems.join('. ')}. There is no good copy, so this is a new start. Kept here: ${kept.join(', ')}`].filter(Boolean).join('. ') };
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
    if (this.given || this.refusedBy) return false;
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
    // First of all: this run still is the one that may use the files. Not knowing is no yes.
    const own = this.owns();
    if (own === 'no') return this.lock;
    if (own === 'unknown') {
      this.blindTo = dirname(this.file); // the folder itself can't be listed
      throw new Error(this.unsure);
    }
    // The state file last: it is the one that is written over next.
    for (const source of this.sources().reverse()) {
      if (source.endsWith(`.${this.run}.tmp`)) continue; // only this run writes there
      try {
        const bytes = this.bytesOf(source);
        if (same(bytes, this.known.get(source) ?? null)) {
          // This run owns the files (see above), and the state file holds exactly what it wrote last.
          if (source === this.file && bytes && this.unconfirmed?.bytes.equals(bytes) && !this.held) this.confirm(bytes);
          continue;
        }
        if (source === this.file) this.unconfirmed = null; // what it wrote is not there any more
        if (bytes) {
          const f = this.read(source, bytes);
          if (source === this.file || f.kind !== 'state' || !this.mine || !replaces(this.mine, f)) return source;
          if (!same(bytes, this.mine.bytes)) this.keep(source, 'original', bytes);
          this.known.set(source, bytes);
        } else {
          this.known.delete(source);
          // Nothing on disk holds the state any more: it is saved again at once (see owed).
          if (source === this.file && !this.held) {
            this.due = true;
            this.error = `${basename(this.file)} is gone, so the state is written again`;
          }
        }
      } catch (e) {
        if (!withCopy && source.startsWith(this.copy)) continue;
        failed ??= e;
        this.blindTo = source;
      }
    }
    if (failed) throw failed;
    return '';
  }

  /**
   * Makes this run the one that may use the files, or says why it can't be.
   *
   * Each run that uses them has a lock of its own: a file with a number, which is made only when
   * there is none with that number yet. So of two runs that start at the same moment, one gets
   * it. A run that uses the files touches its lock all the time. When the newest lock is not
   * given back and keeps changing, another run uses the files: then this one does nothing at
   * all. When it stays the same for `wait`, that run has stopped without giving it back (after a
   * crash or a power cut), and this one takes the next number. A lock is never taken away or
   * written over for this: what is left of it is only removed once this run has its own.
   *
   * Nothing here goes by a process number or a clock: in a container each bot can have the same
   * number, and clocks can be set. A run that was only frozen, and wakes up after its lock was
   * taken over, sees a newer number before it writes anything (see owner).
   */
  private own({ wait, beat, folders = [] }: Ownership): string {
    for (let attempt = 0; attempt < 5; attempt++) {
      this.tookOver = '';
      let newest: ReturnType<StateFile<T>['locks']>[number] | undefined;
      try {
        newest = this.locks().at(-1);
      } catch (e) {
        // A folder that can't be listed hides any lock in it: that is no answer, and no claim follows.
        return `This bot can't check whether another bot uses this data folder (${reason(e)}), so it does nothing: it does not trade, it does not save and it writes over nothing. Start it again once the folder can be read`;
      }
      if (newest && !newest.given) {
        // Only a lock that is not there is gone: one that can't be looked at may be of a bot that runs.
        try {
          // One that says itself that it was given back (see release) is not waited for.
          const was = this.givenBack(newest.name) ? null : this.markOf(newest.name);
          if (was && this.alive(newest.name, was, wait)) {
            return `Another NEONFX bot uses this data folder (${this.lockInfo(newest.name)}), so this one does nothing: it does not trade, it does not save and it writes over nothing. Stop one of them. Start this one again only after the other one has stopped`;
          }
          // Only when it stood still all that time: one that was given back meanwhile is no takeover.
          if (was && this.markOf(newest.name) === was) this.tookOver = `A bot that used this data folder stopped without giving it back (${this.lockInfo(newest.name)}). This bot uses it now, and compares the files as after a power cut`;
        } catch (e) {
          return `This bot can't check whether another bot uses this data folder (${newest.name}: ${reason(e)}), so it does nothing: it does not trade, it does not save and it writes over nothing. Start it again once the folder can be read`;
        }
      }
      const number = (newest?.number ?? 0) + 1;
      if (number > MAX_LOCK) return `The bot can't claim this data folder, so it does nothing (${newest?.name} is the last lock there can be: remove the locks of runs that have stopped)`;
      const name = this.lockName(number);
      let fd: number;
      try {
        fd = openSync(name, 'wx');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue; // another run was just faster
        return `The bot can't claim this data folder, so it does nothing (${reason(e)})`;
      }
      try {
        try {
          writeFileSync(fd, JSON.stringify({ run: this.run, process: process.pid, host: hostname(), started: new Date().toISOString() }));
          fsyncSync(fd);
          this.lockId = fileId(fstatSync(fd));
        } finally {
          closeSync(fd);
        }
      } catch (e) {
        // Only this run made it, a moment ago: the next run need not wait for it.
        rmSync(name, { force: true });
        return `The bot can't claim this data folder, so it does nothing (${reason(e)})`;
      }
      this.lock = name;
      this.beatAt = Math.floor(Date.now() / 1000);
      // The folders it needs, made here, in the claim, and nowhere else. A lock that was just made can't
      // be taken over before it has stood still for `wait`, so no other run can own the folder now (but
      // for a run that stands still for that long at this very spot, or a lock removed by hand). One
      // more look comes right before each folder is made (see makeHistory), and one right after. A run
      // that takes the folder over makes them in its own claim, so a run that made one too late finds
      // it there.
      for (const folder of folders) {
        const why = makeHistory(join(dirname(this.file), folder), () => this.owns());
        if (why) this.unmadeWhy ||= why;
      }
      // The look right after: only 'yes' lets the claim go on. A newer lock is a lost claim, and a folder
      // that can't be looked at proves nothing. Either way the run stops here, for good: it removes no
      // old lock, starts no beat, gives nothing back (see beat and release), and removes nothing that it
      // made, as the run that owns the folder now may use that name already.
      if (folders.length) {
        const now = this.owns();
        if (now === 'no') return this.ousted;
        if (now === 'unknown') return `This bot made its lock, but can't check right after that it still owns this data folder (${this.unsure}), so it does nothing: it does not trade, it does not save and it writes over nothing. Start it again once the folder can be read`;
      }
      // What is left of earlier runs. Without effect on what is decided: only the newest counts.
      for (const old of this.locks()) {
        try {
          if (old.number < number) rmSync(old.path, { force: true });
        } catch {
          /* Stays: it counts for nothing any more. */
        }
      }
      if (beat > 0) {
        this.beating = setInterval(() => this.beat(), beat);
        this.beating.unref();
      }
      return '';
    }
    return 'Other NEONFX bots keep starting on this data folder, so this one does nothing';
  }

  /**
   * Shows that this run is alive, by touching its lock (see own). Also on hold: the run is still
   * there, and still keeps what it had not saved. Its time goes one second further at each beat,
   * whatever the clock says, so a clock that is set back or stands still can't hide it.
   */
  beat(): void {
    // A lock that is not its own any more is never touched, nor one of a claim that did not go through.
    if (!this.lock || this.given || this.ousted || this.refusedBy) return;
    try {
      // Only while this run provably still owns the folder: no beat when it does not, and none
      // when that can't be checked now (a folder that does not answer proves nothing).
      if (!this.owner()) return;
    } catch {
      return;
    }
    let fd: number | null = null;
    try {
      // Touched through the file it was just opened as, and only when that is the very file this
      // run made, with its run in it. A file that gets the name in between is never touched: what
      // happens to the name after the check changes nothing about which file is touched.
      fd = openSync(this.lock, 'r');
      if (!this.isOwnLock(fstatSync(fd), readFileSync(fd, 'utf8'))) return;
      this.beatAt++;
      futimesSync(fd, this.beatAt, this.beatAt);
    } catch {
      /* Gone or not readable: no beat. The next look at the files says why (see owner). */
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  /**
   * Gives the files back, when this run stops: the next one can then start at once. After this
   * nothing is saved.
   *
   * The lock keeps its name: what says that it was given back is written into the lock itself
   * (`given`). That is done through the file it was opened as, and only when that is the very
   * file this run made, with its run in it (see isOwnLock). So no name is made, moved or removed,
   * and a lock that another run made under the same name, whenever that happens, is never touched.
   * When it can't be checked that this run still owns the folder, nothing is given back: the next
   * run then waits until the lock stands still, as after a power cut.
   */
  release(): void {
    this.given = true;
    if (this.beating) clearInterval(this.beating);
    this.beating = null;
    try {
      // A run whose claim did not go through never had the folder: it gives nothing back, also not its own lock.
      if (!this.lock || this.refusedBy || !this.owner()) return;
    } catch {
      return;
    }
    let fd: number | null = null;
    try {
      fd = openSync(this.lock, 'r+');
      const content = readFileSync(fd, 'utf8');
      if (!this.isOwnLock(fstatSync(fd), content)) return;
      const text = JSON.stringify({ ...(JSON.parse(content) as Record<string, unknown>), given: new Date().toISOString() });
      writeSync(fd, text, 0, 'utf8');
      ftruncateSync(fd, Buffer.byteLength(text));
      fsyncSync(fd);
    } catch {
      /* Not given back: the next run then waits until it sees that nothing touches it any more. */
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  /**
   * Whether a lock says that it was given back by what is in it (see release); `.given` in its name
   * is seen in locks(). A lock that is gone or a folder says nothing; one that can't be read
   * throws, as it may be of a bot that runs.
   */
  private givenBack(name: string): boolean {
    let content: string;
    try {
      content = readFileSync(join(dirname(this.file), name), 'utf8');
    } catch (e) {
      // Gone, or a folder: it holds no mark. It then counts only by whether it changes (see alive).
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EISDIR') return false;
      throw e;
    }
    try {
      return Boolean((JSON.parse(content) as { given?: unknown }).given);
    } catch {
      return false; // being written, or not a lock of this version: it is not taken for given back
    }
  }

  /**
   * Whether this run still is the one that may use the files: its lock is there, and none is
   * newer. Once it is not, it stays so, with the reason in `ousted`.
   */
  private owner(): boolean {
    if (this.ousted) return false;
    const all = this.locks();
    const newest = all.at(-1);
    const mine = basename(this.lock);
    if (newest && newest.path === this.lock) {
      // Its name says nothing by itself: a lock that was removed by hand can be made again with the
      // same number, or put back as a copy. It has to be the very file this run made, with its run in it.
      if (this.isOwnLock(statSync(this.lock), readFileSync(this.lock, 'utf8'))) return true;
      this.ousted = `The lock of this bot (${mine}) was made again by another run: another bot uses this data folder`;
      return false;
    }
    const number = Number(mine.slice(mine.lastIndexOf('-') + 1));
    this.ousted = newest && newest.number > number
      ? `Another bot has taken over this data folder (${newest.name} is newer than ${mine} of this bot)`
      : `The lock of this bot (${mine}) is gone or was given back: another bot may use this data folder`;
    return false;
  }

  /**
   * As owner(), but a folder that can't be listed gives 'unknown', with the reason in `doubt`. Only
   * 'yes' lets this run go on: 'unknown' is never taken for 'yes'. Without a lock it is 'yes'.
   */
  private owns(): 'yes' | 'no' | 'unknown' {
    if (!this.lock) return 'yes';
    try {
      const yes = this.owner();
      this.unsure = '';
      return yes ? 'yes' : 'no';
    } catch (e) {
      // owner() only reads the folder when this run was not ousted yet.
      this.unsure = reason(e);
      return 'unknown';
    }
  }

  /** All locks there are, oldest first. */
  private locks(): { name: string; path: string; number: number; given: boolean }[] {
    const dir = dirname(this.file);
    const start = `${basename(this.file, '.json')}.lock-`;
    return readdirSync(dir)
      .flatMap((n) => {
        const m = n.startsWith(start) ? /^([1-9]\d{0,14})(\.given)?$/.exec(n.slice(start.length)) : null;
        return m ? [{ name: `${start}${m[1]}`, path: join(dir, n), number: Number(m[1]), given: !!m[2] }] : [];
      })
      .sort((a, b) => a.number - b.number);
  }

  private lockName(n: number): string {
    return join(dirname(this.file), `${basename(this.file, '.json')}.lock-${n}`);
  }

  /**
   * What changes when a lock is touched, made again or given back. Null when it is not there; any
   * other error is thrown, as it says nothing about the run of that lock.
   */
  private markOf(name: string): string | null {
    try {
      const s = statSync(join(dirname(this.file), name));
      return `${s.ino} ${s.size} ${s.mtimeMs}`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  /**
   * Whether the run of this lock shows within `wait` ms that it is alive. A lock that is gone is
   * not. Counted in steps, not by the clock.
   */
  private alive(name: string, was: string, wait: number): boolean {
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    for (let waited = 0; waited < wait; waited += 100) {
      Atomics.wait(sleep, 0, 0, 100);
      const now = this.markOf(name);
      // It changes when it is touched, and also when it is given back.
      if (now !== was) return now !== null && !this.givenBack(name);
    }
    return false;
  }

  /** Whether this file, with this content, is the lock this run made: the same file, with its run in it. */
  private isOwnLock(file: Stats, content: string): boolean {
    if (!this.lockId || fileId(file) !== this.lockId) return false;
    try {
      return (JSON.parse(content) as { run?: unknown }).run === this.run;
    } catch {
      return false;
    }
  }

  /** What a lock says about the run that made it, for its owner. */
  private lockInfo(name: string): string {
    try {
      const l = JSON.parse(readFileSync(join(dirname(this.file), name), 'utf8')) as { process?: number; host?: string; started?: string };
      return `${name}, started ${l.started ?? 'at an unknown time'} by process ${l.process ?? '?'} on ${l.host ?? '?'}`;
    } catch {
      return name;
    }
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
        kept.push(basename(this.setAside(f)));
      }
      if (f.kind === 'state') {
        const figures = this.summary(f.data);
        items.push(`${name}: saved ${this.when(f)}${figures ? `, ${figures}` : ''}`);
        kept.push(basename(this.setAside(f, 'original')));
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
    // When another bot has taken over, that is why, whatever file it showed first.
    const name = source === dirname(this.file) ? 'The data folder' : basename(source);
    const why = this.owns() === 'no' ? this.ousted : `${name} ${what}`;
    this.held = true;
    this.pending = { source, mine, what };
    const holds = (f: Content<T>) => 'bytes' in f && same(f.bytes, mine);
    let kept = false;
    try {
      if (![this.file, this.copy].some((f) => holds(this.read(f)))) this.keep(this.file, UNSAVED, mine);
      kept = true;
      // These hold nothing but what is kept now, or an earlier moment of it.
      for (const f of [this.file, this.copy]) rmSync(this.unnamed(f), { force: true });
      this.hold(this.look(), why);
      this.pending = null;
    } catch (e) {
      // It says only what it knows: its own state may be kept, while the rest could not be looked at.
      this.error = kept
        ? `${why}, so nothing is traded or saved. What this bot had not saved yet is kept, but not everything else could be looked at and kept: ${reason(e)}`
        : `${why}, so nothing is traded or saved. What this bot had not saved yet could not be kept either: ${reason(e)}`;
    }
  }

  /**
   * Makes a write that went through while ownership could not be checked count as saved, now that
   * it can (see unconfirmed): only for these exact bytes, only for the owner, and not on hold. The
   * bot then knows what it saved, as after any save. What a save does after that (settle, the copy)
   * comes with the next one.
   */
  private confirm(bytes: Buffer): void {
    const u = this.unconfirmed!;
    this.unconfirmed = null;
    const saved = this.read(this.file, bytes);
    if (saved.kind === 'state') this.mine = saved;
    this.savedAt = u.at;
    // Only the message of that save itself: when a later save failed, the message is of that one,
    // also when it says the very same, and it stands until a save goes through.
    if (this.saves === u.save) this.error = '';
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
    const at = savedAt(f.data) || ((): number => {
      try {
        return statSync(f.source).mtimeMs;
      } catch {
        return 0; // gone since it was read
      }
    })();
    return at ? new Date(at).toISOString() : 'an unknown time';
  }

  /** On hold, and what this bot had not saved yet is kept nowhere so far. */
  get lost(): boolean {
    return this.pending !== null;
  }

  /** Writes the state. Returns false, with the reason in `error`, when it was not written. */
  save(data: T): boolean {
    if (this.given) return false;
    if (this.held) {
      if (this.pending) this.conflict(this.pending.source, this.pending.mine, this.pending.what);
      return false;
    }
    /** What this attempt writes, once it is made, and when it went over the state file (null = it did not). */
    let attempt: Buffer | null = null;
    let written: number | null = null;
    try {
      this.newest = Math.max(this.now(), this.newest + 1);
      // Also an attempt that fails has a number: what it wrote may be found later.
      const line: Line = [...this.line, [this.run, ++this.saves]];
      const text = seal(JSON.stringify({ ...data, savedAt: this.newest, line, sum: undefined }));
      const bytes = Buffer.from(text);
      attempt = bytes;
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
      written = this.now();
      this.due = false; // this write holds a later state than a save that was still to be made
      // The rename is the one step that no look can come right before. Another bot that took over
      // in that moment finds this write before it saves anything itself (see sources), or it is
      // here now: then this bot stops at once, and does not say that it saved.
      const own = this.owns();
      if (own === 'no') {
        this.conflict(this.file, bytes);
        return false;
      }
      if (own === 'unknown') {
        // It is written, but it may be over the state of another bot: so it does not count. The next
        // look decides: owner again, taken over (then this bot waits), or ten looks without an answer.
        this.error = `The state is written, but this bot can't check that it still owns the data folder, so it does not count as saved: ${this.unsure}`;
        this.unconfirmed = { bytes, at: written, save: this.saves };
        return false;
      }
      this.unconfirmed = null;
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
      // When another bot has taken over meanwhile, that is why: then this bot stops at once.
      const own = this.owns();
      if (own === 'no' && attempt) this.conflict(this.file, attempt);
      if (own === 'unknown') {
        this.error = written === null
          ? `This bot can't check that it still owns the data folder, so nothing is saved now: ${this.unsure}`
          : `The state is written, but this bot can't check that it still owns the data folder, so it does not count as saved: ${this.unsure}`;
      }
      // Nothing went over the state file. While ownership can't be checked, that is the reason it
      // gives, whatever else went wrong: this save is made again as soon as it can be checked (see
      // owed), and then says what else is wrong. Any other failure waits for the next round of saves.
      if (written === null) this.due = own === 'unknown';
      // The rename went through, and only what came after it failed, such as reading it back: the
      // write counts once a look shows that this run owns the files and they hold exactly it.
      if (own !== 'no' && written !== null && attempt) this.unconfirmed = { bytes: attempt, at: written, save: this.saves };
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
   *
   * It is the content that was looked at and judged, not what is there now: another bot can
   * have changed or renamed the file since.
   */
  private setAside(f: { source: string; bytes: Buffer }, what = 'unreadable'): string {
    return this.keep(f.source, what, f.bytes);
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
    // And this run still is the one that may use the files: the last look before the rename.
    const own = this.owns();
    if (own === 'unknown') throw new Error(this.unsure);
    if (own === 'no') return false;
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
/** Which file this is, whatever its name: a file made again under the same name is another one. */
const fileId = (f: Stats) => `${f.dev}:${f.ino}`;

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

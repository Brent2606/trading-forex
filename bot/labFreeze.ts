/**
 * R-12C: keeps the lab on the H1 history as it stood at T, from the first export after T until S
 * (docs/holdout-afsluiting.md). Paper only: this reads and writes one private file and never
 * touches trading, the broker or the saved state.
 *
 * Import-safe: nothing is read, timed or started on import. The clock, the ownership of the data
 * folder, the log, the user id and the file operations are handed in (bot/main.ts wires them).
 */
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle, Timeframe } from '../src/core/candles';
import { buildCandidate, exportSource, finalBarStart, LAB_CUTOFF_S, LAB_CUTOFF_T, MAX_EXPORT_BYTES, readExport, type ExportOptions, type LabExport } from '../src/core/labCutoff';
import type { LabData } from './labData';

export const EXPORT_FOLDER = 'holdout';
export const EXPORT_NAME = 'lab-afsluiting-2027-01-15.json';
export const FROZEN_LABEL = 'koersgeschiedenis H1 tot de afsluiting';

export type CutoffState = 'wacht' | 'zoekt' | 'vast' | 'ongeldig' | 'uit' | 'voorbij';

/** What /status shows under lab.cutoff: fixed words, times and the hash of the file, never its source. */
export interface CutoffStatus {
  state: CutoffState;
  decidedAt: string;
  t: string;
  resume: string;
  finalBar: string;
  export: { file: string; sha256: string; pairs: number; bars: number } | null;
  reason: string;
}

// ---------------------------------------------------------------- where the research came from

export interface Provenance {
  /** When the load began (injected clock), read just before it was asked for. */
  researchStart: number;
  /** The market's label at that moment, still the same when the load finished. */
  researchLabel: string;
}

export interface ResearchSource {
  label: string;
  loadResearch(): Promise<number>;
}

/**
 * Remembers per market instance when its research history now in use was fetched. Only a load
 * that returns bars and kept its label counts; one that fails, returns nothing or is still
 * running leaves the previous entry as it is.
 */
export class ResearchTracker {
  private readonly seen = new WeakMap<object, Provenance>();

  constructor(private readonly now: () => number) {}

  /** Calls market.loadResearch() and passes its result or rejection on unchanged. */
  load(market: ResearchSource): Promise<number> {
    const label = market.label;
    const start = this.now();
    return market.loadResearch().then((bars) => {
      if (typeof bars === 'number' && bars > 0) {
        // The research was replaced: under another label it is no proof for the current one.
        if (market.label === label) this.seen.set(market, { researchStart: start, researchLabel: label });
        else this.seen.delete(market);
      }
      return bars;
    });
  }

  provenance(market: object): Provenance | undefined {
    const p = this.seen.get(market);
    return p && { ...p };
  }
}

// ---------------------------------------------------------------- files

export interface FileMeta {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  uid: number;
  mode: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** The synchronous file operations used here. lstat gives null when nothing is there. */
export interface FreezeFs {
  lstat(path: string): FileMeta | null;
  mkdir(path: string, mode: number): void;
  open(path: string, flags: number, mode?: number): number;
  fstat(fd: number): FileMeta;
  read(fd: number, buf: Uint8Array, offset: number, length: number, position: number): number;
  write(fd: number, buf: Uint8Array, offset: number, length: number, position: number): number;
  fsync(fd: number): void;
  close(fd: number): void;
  flags: { O_RDONLY: number; O_WRONLY: number; O_CREAT: number; O_EXCL: number; O_NOFOLLOW: number; O_NONBLOCK: number; O_DIRECTORY: number };
}

const codeOf = (e: unknown): unknown => (typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined);

/** The real file system (node:fs). Nothing is done until a method is called. */
export function nodeFreezeFs(): FreezeFs {
  return {
    lstat: (p) => {
      try {
        return lstatSync(p);
      } catch (e) {
        if (codeOf(e) === 'ENOENT') return null;
        throw e;
      }
    },
    mkdir: (p, mode) => void mkdirSync(p, { mode }),
    open: (p, flags, mode) => openSync(p, flags, mode),
    fstat: (fd) => fstatSync(fd),
    read: (fd, buf, offset, length, position) => readSync(fd, buf, offset, length, position),
    write: (fd, buf, offset, length, position) => writeSync(fd, buf, offset, length, position),
    fsync: (fd) => fsyncSync(fd),
    close: (fd) => closeSync(fd),
    flags: {
      O_RDONLY: constants.O_RDONLY,
      O_WRONLY: constants.O_WRONLY,
      O_CREAT: constants.O_CREAT,
      O_EXCL: constants.O_EXCL,
      O_NOFOLLOW: constants.O_NOFOLLOW ?? 0,
      O_NONBLOCK: constants.O_NONBLOCK ?? 0,
      O_DIRECTORY: constants.O_DIRECTORY ?? 0,
    },
  };
}

// ---------------------------------------------------------------- the coordinator

export interface CutoffMarket {
  label: string;
  research: Readonly<Record<string, readonly Candle[]>>;
}

export interface FreezeInputs {
  tf: Timeframe;
  universe: readonly string[];
  /** The installed cTrader market, or null. */
  ctrader: CutoffMarket | null;
}

export interface FreezeDeps {
  /** The bot's data folder (trusted). */
  dataDir: string;
  now: () => number;
  /** Live: the bot owns its data folder right now and is not on hold. */
  mayWrite: () => boolean;
  log: (msg: string, kind: 'info' | 'ok' | 'warn' | 'err') => void;
  uid: number;
  fs: FreezeFs;
  tracker: ResearchTracker;
  /** Tests only: a smaller byte limit or another hash. */
  limits?: ExportOptions;
}

interface Pin {
  data: LabExport;
  meta: Pick<FileMeta, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'uid' | 'mode'>;
}

type Read = { ok: true; pin: Pin } | { ok: false; reason: string; foreign?: true };

const FOREIGN = 'export hoort bij een andere bron';
/** What the research log line calls the data a lab gets when it leaves the export (at S or on a failure): fixed words, never the source. */
export const RESUMED_LABEL = 'gewone koersgeschiedenis na de vastgelegde export';
const WAIT_RESEARCH = 'wacht op koersgeschiedenis die na T is opgehaald';
const iso = (t: number) => (Number.isFinite(t) && Math.abs(t) < 8.64e15 ? new Date(t).toISOString() : '');

/** Thrown inside the write transaction; never shown. */
class Abort extends Error {}

/**
 * Decides per refresh what the lab works on, in this order: wacht before T, voorbij from S, uit
 * without cTrader or H1, ongeldig after a failure (until a restart), vast on a checked export,
 * zoekt otherwise. Only vast changes what the lab gets.
 */
export class LabFreeze {
  private last: { state: CutoffState; reason: string; at: number } | null = null;
  private latched = '';
  private pin: Pin | null = null;
  private summary: CutoffStatus['export'] = null;
  /** The last select() left a selection that was vast. */
  private leftVast = false;
  private readonly dir: string;
  private readonly file: string;

  constructor(private readonly d: FreezeDeps) {
    this.dir = join(d.dataDir, EXPORT_FOLDER);
    this.file = join(this.dir, EXPORT_NAME);
  }

  /** The ordinary choice of chooseLabData, or the frozen export while it is vast. */
  select(ordinary: LabData, s: FreezeInputs): LabData {
    const wasVast = this.last?.state === 'vast';
    const out = this.choose(ordinary, s);
    this.leftVast = wasVast && this.last?.state !== 'vast';
    return out;
  }

  /** The label for bot/main.ts's research log line: fixed words when the last select() left the export, whatever triggered it. */
  logLabel(d: LabData): string {
    return this.leftVast ? RESUMED_LABEL : d.label;
  }

  private choose(ordinary: LabData, s: FreezeInputs): LabData {
    const now = this.d.now();
    // Decided and timestamped with this one reading: no wacht is ever recorded at or after T.
    if (!(now >= LAB_CUTOFF_T)) return this.record('wacht', '', now), ordinary;
    if (now >= LAB_CUTOFF_S) return this.record('voorbij', '', now), ordinary;
    if (!s.ctrader || s.tf !== 'H1') return this.decide('uit', '', ordinary);
    if (this.latched) return this.decide('ongeldig', this.latched, ordinary);
    try {
      if (this.pin) {
        const why = this.pinProblem(s);
        return why ? this.fail(why, ordinary) : this.decide('vast', '', ordinary, this.frozen());
      }
      return this.findOrCreate(ordinary, s, s.ctrader);
    } catch {
      return this.fail('onverwachte fout bij de afsluiting', ordinary);
    }
  }

  /** At S: only a lab that is on the export gets its ordinary data again, at once (see logLabel). */
  boundary(refresh: () => void): void {
    if (this.last?.state === 'vast') refresh();
    else this.record('voorbij', '', this.d.now());
  }

  status(): CutoffStatus {
    const last = this.last ?? { state: 'wacht' as CutoffState, reason: '', at: this.d.now() };
    return {
      state: last.state,
      decidedAt: iso(last.at),
      t: iso(LAB_CUTOFF_T),
      resume: iso(LAB_CUTOFF_S),
      finalBar: iso(finalBarStart(LAB_CUTOFF_T)),
      export: this.summary && { ...this.summary },
      reason: last.reason,
    };
  }

  /**
   * Every outcome ends here, with a fresh clock read after the work: before T it is wacht and from
   * S voorbij with the ordinary data, whatever was found or failed meanwhile (a latch stays set).
   */
  private decide(state: CutoffState, reason: string, ordinary: LabData, result: LabData = ordinary): LabData {
    const at = this.d.now();
    if (!(at >= LAB_CUTOFF_T)) return this.record('wacht', '', at), ordinary;
    if (at >= LAB_CUTOFF_S) return this.record('voorbij', '', at), ordinary;
    this.record(state, reason, at);
    return result;
  }

  private record(state: CutoffState, reason: string, at: number): void {
    const before = this.last?.state;
    this.last = { state, reason, at };
    if (state !== before) this.d.log(`LAB afsluiting: ${state}${reason ? ` (${reason})` : ''}`, state === 'ongeldig' ? 'err' : state === 'vast' ? 'ok' : 'info');
  }

  private fail(reason: string, ordinary: LabData): LabData {
    this.latched = reason;
    return this.decide('ongeldig', reason, ordinary);
  }

  private frozen(): LabData {
    const x = this.pin!.data;
    return { datasets: x.datasets, kind: 'real', label: FROZEN_LABEL, source: x.source, provisional: false, labData: 'sim' };
  }

  private privateDir(m: FileMeta): boolean {
    return m.isDirectory() && !m.isSymbolicLink() && m.uid === this.d.uid && (m.mode & 0o077) === 0;
  }

  /** What is wrong with the pinned export now, by its metadata only, or ''. */
  private pinProblem(s: FreezeInputs): string {
    const pin = this.pin!;
    const dm = this.d.fs.lstat(this.dir);
    if (!dm) return 'de export is verdwenen';
    // The folder first: nothing is looked up through a folder that is no longer the private one.
    if (!this.privateDir(dm)) return 'de map van de export is niet privé';
    const fm = this.d.fs.lstat(this.file);
    if (!fm) return 'de export is verdwenen';
    if (!fm.isFile() || fm.isSymbolicLink() || fm.uid !== this.d.uid) return 'de export is gewijzigd';
    if (fm.mode & 0o077) return 'de export is niet privé';
    const m = pin.meta;
    if (fm.dev !== m.dev || fm.ino !== m.ino || fm.size !== m.size || fm.mtimeMs !== m.mtimeMs) return 'de export is gewijzigd';
    if (exportSource(s.ctrader!.label) !== pin.data.source) return FOREIGN;
    if (pin.data.datasets.length !== s.universe.length || pin.data.datasets.some((x, k) => x.symbol !== s.universe[k])) return 'de export heeft andere paren';
    return '';
  }

  /** Reads an export through the normal checks: no link, no device, private, of this user, the advertised size. */
  private readFile(s: FreezeInputs, label: string): Read {
    const { fs } = this.d;
    const st = fs.lstat(this.file);
    if (!st) return { ok: false, reason: 'de export is verdwenen' };
    if (!st.isFile() || st.isSymbolicLink()) return { ok: false, reason: 'de export is geen gewoon bestand' };
    let fd: number;
    try {
      fd = fs.open(this.file, fs.flags.O_RDONLY | fs.flags.O_NOFOLLOW | fs.flags.O_NONBLOCK);
    } catch {
      return { ok: false, reason: 'de export kon niet worden gelezen' };
    }
    const check = (): Read => {
      const f = fs.fstat(fd);
      if (!f.isFile()) return { ok: false, reason: 'de export is geen gewoon bestand' };
      if (f.uid !== this.d.uid) return { ok: false, reason: 'de export is niet van deze gebruiker' };
      if (f.mode & 0o077) return { ok: false, reason: 'de export is niet privé' };
      const limit = Math.min(this.d.limits?.maxBytes ?? MAX_EXPORT_BYTES, MAX_EXPORT_BYTES);
      if (!(Number.isSafeInteger(f.size) && f.size >= 0 && f.size <= limit)) return { ok: false, reason: 'de export is te groot' };
      const buf = new Uint8Array(f.size);
      for (let n = 0; n < f.size; ) {
        const k = fs.read(fd, buf, n, f.size - n, n);
        if (!(k > 0) || k > f.size - n) return { ok: false, reason: 'de export is korter dan verwacht' };
        n += k;
      }
      const r = readExport(buf, s.universe, label, this.d.limits);
      if (!r.ok) return r;
      return { ok: true, pin: { data: r.value, meta: { dev: f.dev, ino: f.ino, size: f.size, mtimeMs: f.mtimeMs, uid: f.uid, mode: f.mode } } };
    };
    let r: Read;
    try {
      r = check();
    } catch {
      r = { ok: false, reason: 'de export kon niet worden gelezen' };
    }
    // A close that reports an error makes what was read unusable.
    return closeAll(fs, [fd]) ? r : { ok: false, reason: 'de export kon niet worden gesloten' };
  }

  /** Pins a checked export and applies it, unless S has come meanwhile. Any failure is final in this process. */
  private adopt(r: Read, ordinary: LabData): LabData {
    if (!r.ok) return this.fail(r.foreign ? FOREIGN : r.reason, ordinary);
    // Frozen once, before anyone sees it: the lab shares these objects (bytes cannot be frozen).
    for (const x of r.pin.data.datasets) {
      for (const c of x.candles) Object.freeze(c);
      Object.freeze(x.candles);
      Object.freeze(x.conv);
      Object.freeze(x);
    }
    Object.freeze(r.pin.data.datasets);
    this.pin = r.pin;
    const x = r.pin.data;
    this.summary = { file: EXPORT_NAME, sha256: x.sha256, pairs: x.pairs, bars: x.bars };
    return this.decide('vast', '', ordinary, this.frozen());
  }

  /** Ownership first, then a fresh clock: S wins over a refusal. */
  private gate(): 'ok' | 'nee' | 'voorbij' {
    let may = false;
    try {
      may = this.d.mayWrite();
    } catch {
      may = false;
    }
    const now = this.d.now();
    if (now >= LAB_CUTOFF_S) return 'voorbij';
    return may === true ? 'ok' : 'nee';
  }

  private findOrCreate(ordinary: LabData, s: FreezeInputs, market: CutoffMarket): LabData {
    const { fs } = this.d;
    const label = market.label;
    let dm: FileMeta | null;
    try {
      dm = fs.lstat(this.dir);
      if (dm && !this.privateDir(dm)) return this.fail('de map van de export is niet privé', ordinary);
      // An export that is there is read before anything else, whatever the research.
      if (dm && fs.lstat(this.file)) return this.adopt(this.readFile(s, label), ordinary);
    } catch {
      return this.fail('de map van de export is niet te controleren', ordinary);
    }
    const p = this.d.tracker.provenance(market);
    if (!p || !(p.researchStart >= LAB_CUTOFF_T && p.researchStart < LAB_CUTOFF_S) || p.researchLabel !== label) return this.decide('zoekt', WAIT_RESEARCH, ordinary);
    let cand: ReturnType<typeof buildCandidate>;
    try {
      cand = buildCandidate(market.research, s.universe, label, this.d.limits);
    } catch {
      // Nothing was created yet: a later refresh tries again.
      return this.decide('zoekt', 'de export kon niet worden voorbereid', ordinary);
    }
    if (!cand.ok) return this.decide('zoekt', cand.reason, ordinary);
    const passed = (): LabData | null => {
      const g = this.gate();
      if (g === 'ok') return null;
      return g === 'voorbij' ? this.decide('voorbij', '', ordinary) : this.decide('zoekt', 'de bot mag nu niet schrijven', ordinary);
    };
    if (!dm) {
      const stop = passed();
      if (stop) return stop;
      try {
        fs.mkdir(this.dir, 0o700);
      } catch (e) {
        if (codeOf(e) !== 'EEXIST') return this.decide('zoekt', 'de map van de export kon niet worden gemaakt', ordinary);
      }
      try {
        const again = fs.lstat(this.dir);
        if (!again || !this.privateDir(again)) return this.fail('de map van de export is niet privé', ordinary);
      } catch {
        return this.fail('de map van de export is niet te controleren', ordinary);
      }
    }
    const stop = passed();
    if (stop) return stop;
    const f = fs.flags;
    let fd: number;
    try {
      fd = fs.open(this.file, f.O_CREAT | f.O_EXCL | f.O_WRONLY | f.O_NOFOLLOW, 0o600);
    } catch (e) {
      if (codeOf(e) === 'EEXIST') return this.adopt(this.readFile(s, label), ordinary);
      return this.decide('zoekt', 'de export kon niet worden aangemaakt', ordinary);
    }
    // From here the file exists: it is finished or left as it stands, never removed or replaced.
    const bytes = cand.value.bytes;
    const fds = [fd];
    let written = false;
    try {
      const own = () => {
        if (this.d.mayWrite() !== true) throw new Abort();
      };
      for (let at = 0; at < bytes.length; ) {
        own();
        const n = fs.write(fd, bytes, at, bytes.length - at, at);
        if (!(Number.isSafeInteger(n) && n > 0 && n <= bytes.length - at)) throw new Abort();
        at += n;
      }
      own();
      fs.fsync(fd);
      const dirFd = fs.open(this.dir, f.O_RDONLY | f.O_DIRECTORY | f.O_NOFOLLOW);
      fds.push(dirFd);
      own();
      fs.fsync(dirFd);
      const dataFd = fs.open(this.d.dataDir, f.O_RDONLY | f.O_DIRECTORY);
      fds.push(dataFd);
      own();
      fs.fsync(dataFd);
      written = true;
    } catch {
      /* fails below, after every descriptor got its close */
    }
    // A close can report a late storage error: then the file is not adopted either.
    if (!closeAll(fs, fds) || !written) return this.fail('de export kon niet volledig worden geschreven', ordinary);
    const r = this.readFile(s, label);
    if (!r.ok || !sameBytes(r.pin.data.bytes, bytes)) return this.fail(!r.ok && r.foreign ? FOREIGN : 'de teruggelezen export klopt niet', ordinary);
    return this.adopt(r, ordinary);
  }
}

/** Closes every descriptor, also after one failed; false when any close reported an error. */
function closeAll(fs: FreezeFs, fds: number[]): boolean {
  let ok = true;
  for (const fd of fds) {
    try {
      fs.close(fd);
    } catch {
      ok = false;
    }
  }
  return ok;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The callback for S (see scheduleAt): registered once, before the first refresh. */
export const boundaryHandler = (freeze: LabFreeze, refresh: () => void) => (): void => freeze.boundary(refresh);

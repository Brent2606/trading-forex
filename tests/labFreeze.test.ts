import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundaryHandler, EXPORT_NAME, FROZEN_LABEL, LabFreeze, nodeFreezeFs, ResearchTracker, RESUMED_LABEL, type CutoffStatus, type FreezeDeps, type FreezeFs } from '../bot/labFreeze';
import { chooseLabData, type LabData, type LabSources } from '../bot/labData';
import type { Candle, Timeframe } from '../src/core/candles';
import { DEFAULT_LAB, Lab, type Dataset } from '../src/core/lab';
import { buildCandidate, LAB_CUTOFF_S, LAB_CUTOFF_T, readExport, scheduleAt, type LabExport } from '../src/core/labCutoff';
import { Rng } from '../src/core/rng';
import { sha256Hex } from '../src/core/sha256';
import { HOUR, isFxOpen, MIN } from '../src/core/time';

/**
 * R-12C, the bot part: where the research came from, the six states, the private export file,
 * its pin, S and the status. Invented prices, fake markets, injected clocks and temporary folders.
 */

const T = LAB_CUTOFF_T;
const S = LAB_CUTOFF_S;
const FINAL = Date.UTC(2027, 0, 15, 21);
const SAT = Date.UTC(2027, 0, 16, 14);
const MON = Date.UTC(2027, 0, 18, 14);
const UNI = ['EURUSD', 'USDJPY'];
const A = 'cTrader demo · SENTINEL-ACCOUNT-123';
const B = 'cTrader demo · ICM 456';
const UID = process.getuid!();
const FOREIGN = 'export hoort bij een andere bron';
const WAIT = 'wacht op koersgeschiedenis die na T is opgehaald';

/** `count` invented bars in market hours up to the final bar, then the later ones before `to`. */
function series(symbol: string, to: number, count = 3100): Candle[] {
  const hours: number[] = [];
  for (let t = FINAL; hours.length < count; t -= HOUR) if (isFxOpen(t)) hours.push(t);
  hours.reverse();
  for (let t = FINAL + HOUR; t < to; t += HOUR) if (isFxOpen(t)) hours.push(t);
  const rng = new Rng(50 + UNI.indexOf(symbol));
  let p = symbol.endsWith('JPY') ? 150 : 1.1;
  return hours.map((t) => {
    const o = p;
    p = o * Math.exp((rng.next() - 0.5) * 0.004);
    return { t, o, h: Math.max(o, p) * 1.0002, l: Math.min(o, p) * 0.9998, c: p, v: 1 };
  });
}
const researchAt = (to: number, count?: number) => Object.fromEntries(UNI.map((s) => [s, series(s, to, count)]));

interface Deferred {
  resolve: (n: number) => void;
  reject: (e: unknown) => void;
}
class FakeMarket {
  research: Record<string, Candle[]> = {};
  researchReady = false;
  /** Connected to the broker; as in CTraderMarket, losing the connection leaves research and label as they are. */
  online = true;
  calls: Deferred[] = [];
  constructor(public label = A) {}
  loadResearch(): Promise<number> {
    return new Promise((resolve, reject) => void this.calls.push({ resolve, reject }));
  }
  /** Finishes the oldest pending load as loadResearch does: the arrays change only on success. */
  finish(research?: Record<string, Candle[]>): void {
    const d = this.calls.shift()!;
    if (research) {
      Object.assign(this.research, research);
      this.researchReady = true;
      d.resolve(Math.min(...Object.values(research).map((c) => c.length)));
    } else d.resolve(0);
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const live = Object.fromEntries(UNI.map((s) => [s, series(s, MON, 400)]));

/** One bot: its clock, ownership, log, lab sink and coordinator over a temporary data folder. */
function bot(over: Partial<FreezeDeps> & { data?: string } = {}) {
  const data = over.data ?? mkdtempSync(join(tmpdir(), 'r12c-'));
  if (!over.data) dirs.push(data);
  const env = {
    clock: T + HOUR,
    owner: 'yes' as 'yes' | 'no' | 'unknown',
    hold: false,
    logs: [] as [string, string][],
    events: [] as string[],
    data,
    dir: join(data, 'holdout'),
    file: join(data, 'holdout', EXPORT_NAME),
  };
  const tracker = new ResearchTracker(() => env.clock);
  const freeze = new LabFreeze({
    dataDir: data,
    now: () => (env.events.push('clock'), env.clock),
    mayWrite: () => (env.events.push('owner'), env.owner === 'yes' && !env.hold),
    log: (m, k) => void env.logs.push([m, k]),
    uid: UID,
    fs: nodeFreezeFs(),
    tracker,
    ...over,
  });
  const sources = (m: FakeMarket | null, tf: Timeframe = 'H1', o: Partial<LabSources> = {}): LabSources => ({
    tf,
    universe: UNI,
    mid: () => undefined,
    market: { label: 'cTrader live', real: true, series: (s) => live[s] },
    ctrader: m,
    files: () => ({ datasets: [], names: [] }),
    ...o,
  });
  const sent: LabData[] = [];
  /** What bot/main.ts refreshData does: the ordinary choice through the coordinator to the lab. */
  const refresh = (m: FakeMarket | null, tf: Timeframe = 'H1', o: Partial<LabSources> = {}) => {
    const src = sources(m, tf, o);
    const ordinary = chooseLabData(src);
    const got = freeze.select(ordinary, { tf, universe: src.universe, ctrader: m });
    sent.push(got);
    return { ordinary, got, src };
  };
  const qualify = async (m: FakeMarket, at = T, research = researchAt(SAT)) => {
    const before = env.clock;
    env.clock = at;
    const p = tracker.load(m);
    env.clock = before;
    m.finish(research);
    return p;
  };
  return { env, tracker, freeze, refresh, sent, qualify, state: () => freeze.status().state, reason: () => freeze.status().reason };
}

const expected = (label = A, count = 3100) => {
  const r = buildCandidate(researchAt(SAT, count), UNI, label);
  if (!r.ok) throw new Error(r.reason);
  return r.value;
};
const EXP = expected();
const writeExport = (data: string, e: LabExport = EXP, mode = 0o600) => {
  mkdirSync(join(data, 'holdout'), { mode: 0o700, recursive: true });
  writeFileSync(join(data, 'holdout', EXPORT_NAME), e.bytes, { mode });
  chmodSync(join(data, 'holdout', EXPORT_NAME), mode);
};
const isFrozen = (d: LabData, e: LabExport = EXP) => {
  expect(d).toEqual({ datasets: e.datasets, kind: 'real', label: FROZEN_LABEL, source: e.source, provisional: false, labData: 'sim' });
};
const fileBytes = (f: string) => new Uint8Array(readFileSync(f));
type Bot = ReturnType<typeof bot>;
/** Not vast: exactly what chooseLabData gives on the same inputs. */
const isOrdinary = (r: ReturnType<Bot['refresh']>) => {
  expect(r.got).toBe(r.ordinary);
  expect(r.got).toEqual(chooseLabData(r.src));
};
const nothingMade = (b: Bot) => expect([existsSync(b.env.dir), existsSync(b.env.file)]).toEqual([false, false]);
/** A seeded Lab on a fixed Date.now (restored after each test), stepped by hand within a bound. */
const seededLab = () => {
  vi.spyOn(Date, 'now').mockReturnValue(SAT);
  const lab = new Lab(21, DEFAULT_LAB);
  const feed = (d: LabData) => {
    const changed = lab.setData(d.datasets, d.kind, d.label, d.source, d.provisional);
    for (let k = 0; k < 10; k++) lab.step();
    expect(Array.isArray(lab.saved())).toBe(true);
    return changed;
  };
  return { lab, feed };
};
afterEach(() => vi.restoreAllMocks());

describe('where the research came from', () => {
  it('captures label and start just before loading, per instance, and passes results and rejections on', async () => {
    const b = bot();
    const m1 = new FakeMarket();
    const m2 = new FakeMarket();
    b.env.clock = T - 1;
    const p = b.tracker.load(m1);
    b.env.clock = T + 5 * HOUR;
    m1.finish(researchAt(SAT));
    await expect(p).resolves.toBe(3100);
    // Started a millisecond before T: its Friday bars could still be forming. It never qualifies.
    expect(b.tracker.provenance(m1)).toEqual({ researchStart: T - 1, researchLabel: A });
    expect(b.tracker.provenance(m2)).toBeUndefined();
    b.refresh(m1);
    expect(b.state()).toBe('zoekt');
    expect(existsSync(b.env.dir)).toBe(false);
    // A rejected, an empty and a pending load keep the entry.
    const err = new Error('nope');
    const rej = b.tracker.load(m1);
    m1.calls.shift()!.reject(err);
    await expect(rej).rejects.toBe(err);
    const zero = b.tracker.load(m1);
    m1.finish();
    await expect(zero).resolves.toBe(0);
    b.env.clock = T;
    const pending = b.tracker.load(m1);
    expect(b.tracker.provenance(m1)).toEqual({ researchStart: T - 1, researchLabel: A });
    m1.finish(researchAt(SAT));
    await expect(pending).resolves.toBe(3100);
    expect(b.tracker.provenance(m1)).toEqual({ researchStart: T, researchLabel: A });
    // A positive load whose label changed meanwhile: the old pair goes.
    const changed = b.tracker.load(m1);
    m1.label = B;
    m1.finish(researchAt(SAT));
    await expect(changed).resolves.toBe(3100);
    expect(b.tracker.provenance(m1)).toBeUndefined();
  });

  it('a start exactly at T qualifies, a start at S does not', async () => {
    const at = bot();
    const m = new FakeMarket();
    await at.qualify(m, T);
    isFrozen(at.refresh(m).got);
    const late = bot();
    const n = new FakeMarket();
    await late.qualify(n, S);
    late.env.clock = S - 1;
    expect(late.refresh(n).got.source).toBe(`history H1 · ${A}`);
    expect(late.state()).toBe('zoekt');
    expect(late.reason()).toBe('wacht op koersgeschiedenis die na T is opgehaald');
  });

  it("A's bars are never exported under B after a refusal and a reconnect; a new load under B is", async () => {
    const b = bot();
    const m = new FakeMarket(A);
    await b.qualify(m, T + HOUR);
    b.env.owner = 'no';
    b.refresh(m);
    expect(b.state()).toBe('zoekt');
    m.label = B;
    b.env.owner = 'yes';
    b.refresh(m);
    expect(b.state()).toBe('zoekt');
    expect(existsSync(b.env.file)).toBe(false);
    const other = new FakeMarket(B);
    other.research = m.research;
    b.refresh(other);
    expect(b.state()).toBe('zoekt');
    await b.qualify(m, T + 2 * HOUR);
    isFrozen(b.refresh(m).got, expected(B));
    expect(readExport(fileBytes(b.env.file), UNI, B).ok).toBe(true);
  });

  const waits = (b: Bot, m: FakeMarket) => {
    for (let k = 0; k < 2; k++) {
      isOrdinary(b.refresh(m));
      expect([b.state(), b.reason()]).toEqual(['zoekt', WAIT]);
    }
    nothingMade(b);
  };

  it('a refresh during a pending load uses the previous pair: a qualifying one exports, a T - 1 ms one with a partial Friday bar does not', async () => {
    const b = bot();
    const m = new FakeMarket();
    await b.qualify(m);
    b.env.clock = T + 2 * HOUR;
    const running = b.tracker.load(m);
    isFrozen(b.refresh(m).got);
    expect(fileBytes(b.env.file)).toEqual(EXP.bytes);
    m.finish();
    await expect(running).resolves.toBe(0);
    // Loaded a millisecond before T, its final bar still forming: complete as a candidate, never eligible.
    const early = bot();
    const n = new FakeMarket();
    const partial = Object.fromEntries(UNI.map((s) => [s, series(s, T).map((c) => (c.t === FINAL ? { ...c, h: c.o, l: c.o, c: c.o } : c))]));
    expect(buildCandidate(partial, UNI, A).ok).toBe(true);
    await early.qualify(n, T - 1, partial);
    const next = early.tracker.load(n);
    waits(early, n);
    n.calls.shift()!.reject(new Error('weg'));
    await expect(next).rejects.toThrow('weg');
    waits(early, n);
  });

  it('a label change during a load from a qualifying pair blocks the export, also after the label returns, until a matching load succeeds', async () => {
    const b = bot();
    const m = new FakeMarket();
    await b.qualify(m);
    b.env.clock = T + 2 * HOUR;
    const load = b.tracker.load(m);
    m.label = B;
    m.finish(researchAt(SAT));
    await expect(load).resolves.toBe(3100);
    expect(b.tracker.provenance(m)).toBeUndefined();
    waits(b, m);
    m.label = A;
    waits(b, m);
    // A rejected and an empty load, and a positive one on another instance, change nothing.
    const rej = b.tracker.load(m);
    m.calls.shift()!.reject(new Error('weg'));
    await expect(rej).rejects.toThrow('weg');
    const zero = b.tracker.load(m);
    m.finish();
    await expect(zero).resolves.toBe(0);
    await b.qualify(new FakeMarket(A));
    waits(b, m);
    await b.qualify(m, T + 3 * HOUR);
    isFrozen(b.refresh(m).got);
  });
});

describe('the six states', () => {
  it('in order of precedence, with the latch kept below the higher states until a new coordinator', async () => {
    const b = bot();
    const m = new FakeMarket();
    b.env.clock = T - 1;
    const early = b.refresh(m);
    expect(early.got).toBe(early.ordinary);
    expect(b.state()).toBe('wacht');
    b.env.clock = T + HOUR;
    b.refresh(null);
    expect(b.state()).toBe('uit');
    b.refresh(m, 'H4');
    expect(b.state()).toBe('uit');
    b.refresh(m);
    expect(b.state()).toBe('zoekt');
    writeExport(b.env.data, expected(B));
    b.refresh(m);
    expect([b.state(), b.reason()]).toEqual(['ongeldig', 'export hoort bij een andere bron']);
    for (const [clock, ct, state] of [[T - 1, m, 'wacht'], [S, m, 'voorbij'], [T + HOUR, null, 'uit'], [T + HOUR, m, 'ongeldig']] as const) {
      b.env.clock = clock;
      const { got, ordinary } = b.refresh(ct);
      expect(got).toBe(ordinary);
      expect(b.state()).toBe(state);
    }
    rmSync(b.env.dir, { recursive: true });
    await b.qualify(m);
    b.refresh(m);
    expect(b.state()).toBe('ongeldig');
    expect(existsSync(b.env.dir)).toBe(false);
    // A new process starts without the latch.
    const again = bot({ data: b.env.data });
    await again.qualify(m);
    isFrozen(again.refresh(m).got);
  });

  it('every selection but vast is the ordinary one for history, files, live, simulator, no cTrader and an unready feed', async () => {
    const b = bot();
    const ready = new FakeMarket();
    ready.research = researchAt(SAT);
    ready.researchReady = true;
    const file = { datasets: [{ symbol: 'EURUSD', pip: 0.0001, spreadPips: 1, conv: { kind: 'one' as const }, candles: live.EURUSD }], names: ['eurusd.csv'] };
    const cases: [FakeMarket | null, Timeframe, Partial<LabSources>][] = [
      [ready, 'H1', {}],
      [ready, 'H4', {}],
      [null, 'H1', { files: () => file }],
      [null, 'H1', {}],
      [null, 'H1', { market: { label: 'SIM', real: false, series: (s) => live[s] } }],
      [new FakeMarket(), 'H1', {}],
      [null, 'H1', { waiting: true }],
    ];
    for (const clock of [T - HOUR, T + HOUR, S + HOUR])
      for (const [m, tf, o] of cases) {
        b.env.clock = clock;
        const { got, ordinary, src } = b.refresh(m, tf, o);
        expect(got).toBe(ordinary);
        expect(got).toEqual(chooseLabData(src));
        expect(b.state()).not.toBe('vast');
      }
    expect(new Set(b.sent.map((d) => d.source)).size).toBeGreaterThan(3);
  });

  it('an existing export applies at once, without research, on hold and with ownership no or unknown', () => {
    for (const [owner, hold] of [['no', false], ['unknown', false], ['yes', true]] as const) {
      const b = bot();
      writeExport(b.env.data);
      b.env.owner = owner;
      b.env.hold = hold;
      const m = new FakeMarket();
      isFrozen(b.refresh(m).got);
      expect(m.calls).toEqual([]);
      expect(fileBytes(b.env.file)).toEqual(EXP.bytes);
    }
  });

  it('missing storage, an incomplete candidate and a refused owner stay retryable', async () => {
    const b = bot();
    const m = new FakeMarket();
    // A partial Friday: the final bar is missing.
    await b.qualify(m, T, Object.fromEntries(UNI.map((s) => [s, series(s, SAT).slice(0, -1)])));
    b.refresh(m);
    expect([b.state(), b.reason()]).toEqual(['zoekt', 'EURUSD: de laatste bar voor de afsluiting ontbreekt']);
    nothingMade(b);
    await b.qualify(m, T + HOUR);
    for (const owner of ['no', 'unknown'] as const) {
      b.env.owner = owner;
      b.refresh(m);
      expect([b.state(), b.reason()]).toEqual(['zoekt', 'de bot mag nu niet schrijven']);
    }
    b.env.owner = 'yes';
    isFrozen(b.refresh(m).got);
  });

  it('an exception while the candidate is prepared: zoekt, nothing made, changed or latched, then the next refresh writes; voorbij when S came meanwhile', async () => {
    for (const k of ['no folder', 'empty folder', 'S'] as const) {
      let throws = 1;
      const h: { b?: Bot } = {};
      const b = (h.b = bot({ limits: { sha256: (x) => { if (throws-- > 0) { if (k === 'S') h.b!.env.clock = S; throw new Error('hash'); } return sha256Hex(x); } } }));
      if (k === 'empty folder') mkdirSync(b.env.dir, { mode: 0o700 });
      const look = () => (existsSync(b.env.dir) ? (({ ino, mode, mtimeMs }) => [ino, mode, mtimeMs, readdirSync(b.env.dir)])(lstatSync(b.env.dir)) : null);
      const folder = look();
      const m = new FakeMarket();
      await b.qualify(m);
      isOrdinary(b.refresh(m));
      expect([b.state(), b.reason()]).toEqual(k === 'S' ? ['voorbij', ''] : ['zoekt', 'de export kon niet worden voorbereid']);
      expect(b.env.logs.filter((l) => l[1] === 'err')).toEqual([]);
      expect([look(), existsSync(b.env.file)]).toEqual([folder, false]);
      if (k === 'S') continue;
      isFrozen(b.refresh(m).got);
      expect([b.state(), fileBytes(b.env.file)]).toEqual(['vast', EXP.bytes]);
    }
  });

  it('a foreign export, also under an empty or broken label, on the first read, on pinned reuse and on EEXIST: ongeldig and the ordinary data', async () => {
    const rejected = (b: Bot, r: ReturnType<Bot['refresh']>) => {
      isOrdinary(r);
      expect([b.state(), b.reason()]).toEqual(['ongeldig', FOREIGN]);
      expect(JSON.stringify([r.got.source, r.got.label, b.freeze.status(), b.env.logs])).not.toContain('SENTINEL');
      expect(fileBytes(b.env.file)).toEqual(EXP.bytes);
    };
    for (const label of ['', 'cTrader\ndemo', 'cTrader\u2028demo']) {
      const first = bot();
      writeExport(first.env.data);
      rejected(first, first.refresh(new FakeMarket(label)));
      const pinned = bot();
      writeExport(pinned.env.data);
      const m = new FakeMarket();
      isFrozen(pinned.refresh(m).got);
      m.label = label;
      rejected(pinned, pinned.refresh(m));
    }
    // EEXIST: the initial look misses the file, the exclusive open meets it.
    let hide = true;
    const base = nodeFreezeFs();
    const b = bot({ fs: { ...base, lstat: (p) => (p.endsWith(EXPORT_NAME) && hide ? ((hide = false), null) : base.lstat(p)) } });
    writeExport(b.env.data);
    const m = new FakeMarket(B);
    await b.qualify(m);
    rejected(b, b.refresh(m));
    expect(hide).toBe(false);
  });

  it('one pinned coordinator through uit, wacht and back to vast, then a label change: a Lab keeps the old source until the next refresh', async () => {
    const b = bot();
    const m = new FakeMarket();
    await b.qualify(m);
    const { lab, feed } = seededLab();
    const vast = [b.refresh(m).got];
    feed(vast[0]);
    for (const [ct, tf, clock, state] of [[null, 'H1', T + HOUR, 'uit'], [m, 'H4', T + HOUR, 'uit'], [m, 'H1', T - HOUR, 'wacht']] as const) {
      b.env.clock = clock;
      const r = b.refresh(ct, tf);
      isOrdinary(r);
      expect(b.state()).toBe(state);
      feed(r.got);
      b.env.clock = T + HOUR;
      vast.push(b.refresh(m).got);
      feed(vast.at(-1)!);
      expect(b.state()).toBe('vast');
    }
    for (const v of vast) {
      isFrozen(v);
      expect(v.datasets).toBe(vast[0].datasets);
      expect(v).toEqual(vast[0]);
    }
    expect(readdirSync(b.env.dir)).toEqual([EXPORT_NAME]);
    const summary = b.freeze.status().export;
    m.label = B;
    expect(lab.stats.dataId).toContain(`history H1 · ${A}`);
    const r = b.refresh(m);
    isOrdinary(r);
    expect([b.state(), b.reason(), b.freeze.status().export]).toEqual(['ongeldig', FOREIGN, summary]);
    expect(feed(r.got)).toBe(true);
    expect(lab.stats.dataId).toContain(`history H1 · ${B}`);
    expect(lab.stats.dataId).not.toContain(A);
  });
});

/** A file system that records what is asked of it and can be told to fail. */
function spyFs(base = nodeFreezeFs()) {
  const log: string[] = [];
  const paths = new Map<number, string>();
  let open = 0;
  const fs: FreezeFs = {
    ...base,
    lstat: (p) => base.lstat(p),
    mkdir: (p, mode) => (log.push(`mkdir ${p} ${mode.toString(8)}`), base.mkdir(p, mode)),
    open: (p, flags, mode) => {
      const fd = base.open(p, flags, mode);
      open++;
      paths.set(fd, p);
      log.push(`open ${p} ${flags} ${mode === undefined ? '-' : mode.toString(8)}`);
      return fd;
    },
    close: (fd) => (open--, base.close(fd)),
    fsync: (fd) => (log.push(`fsync ${paths.get(fd)}`), base.fsync(fd)),
  };
  return { fs, log, paths, open: () => open };
}

describe('creating the export', () => {
  it('in <data>/holdout, folder 0700, file 0600, exclusive and without following links', async () => {
    const spy = spyFs();
    const b = bot({ fs: spy.fs });
    const m = new FakeMarket();
    await b.qualify(m);
    isFrozen(b.refresh(m).got);
    const f = spy.fs.flags;
    expect(spy.log).toContain(`mkdir ${b.env.dir} 700`);
    expect(spy.log).toContain(`open ${b.env.file} ${f.O_CREAT | f.O_EXCL | f.O_WRONLY | f.O_NOFOLLOW} 600`);
    expect(spy.log).toContain(`open ${b.env.file} ${f.O_RDONLY | f.O_NOFOLLOW | f.O_NONBLOCK} -`);
    expect(spy.log.filter((x) => x.startsWith('fsync'))).toEqual([`fsync ${b.env.file}`, `fsync ${b.env.dir}`, `fsync ${b.env.data}`]);
    expect(statSync(b.env.dir).mode & 0o777).toBe(0o700);
    expect(statSync(b.env.file).mode & 0o777).toBe(0o600);
    expect(fileBytes(b.env.file)).toEqual(EXP.bytes);
    expect(readdirSync(b.env.dir)).toEqual([EXPORT_NAME]);
    expect(spy.open()).toBe(0);
  });

  it('asks the owner before the fresh clock at both gates; no, unknown and hold refuse at each gate separately', async () => {
    for (const gate of [1, 2])
      for (const deny of ['no', 'unknown', 'hold'] as const) {
        // As bot/main.ts: stateFile.mayWrite() === 'yes' && !feed.hold, refused only at the one ask.
        let asked = 0;
        const holder: { b?: ReturnType<typeof bot> } = {};
        const spy = spyFs();
        const b = bot({
          fs: { ...spy.fs, write: (fd, buf, off, len, pos) => (spy.log.push('write'), spy.fs.write(fd, buf, off, len, pos)) },
          mayWrite: () => {
            holder.b!.env.events.push('owner');
            const refused = ++asked === gate;
            const may = refused && deny !== 'hold' ? deny : 'yes';
            const hold = refused && deny === 'hold';
            return may === 'yes' && !hold;
          },
        });
        holder.b = b;
        const m = new FakeMarket();
        await b.qualify(m);
        const r = b.refresh(m);
        expect(r.got).toBe(r.ordinary);
        expect([b.state(), b.reason()]).toEqual(['zoekt', 'de bot mag nu niet schrijven']);
        expect(existsSync(b.env.dir)).toBe(gate === 2);
        expect(existsSync(b.env.file)).toBe(false);
        const ev = b.env.events;
        const afterOwner = ev.flatMap((e, i) => (e === 'owner' ? [ev[i + 1]] : []));
        expect(afterOwner).toEqual(Array(gate).fill('clock'));
        // The retry reuses the empty folder.
        spy.log.length = 0;
        isFrozen(b.refresh(m).got);
        expect(fileBytes(b.env.file)).toEqual(EXP.bytes);
        const f = spy.fs.flags;
        const { data, dir, file } = b.env;
        expect(spy.log.filter((x, i) => x !== 'write' || spy.log[i - 1] !== 'write')).toEqual([
          ...(gate === 1 ? [`mkdir ${dir} 700`] : []),
          `open ${file} ${f.O_CREAT | f.O_EXCL | f.O_WRONLY | f.O_NOFOLLOW} 600`,
          'write',
          `fsync ${file}`,
          `open ${dir} ${f.O_RDONLY | f.O_DIRECTORY | f.O_NOFOLLOW} -`,
          `fsync ${dir}`,
          `open ${data} ${f.O_RDONLY | f.O_DIRECTORY} -`,
          `fsync ${data}`,
          `open ${file} ${f.O_RDONLY | f.O_NOFOLLOW | f.O_NONBLOCK} -`,
        ]);
      }
  });

  it('S before mkdir, between mkdir and open, or while asking the owner: no file, the ordinary data and voorbij', async () => {
    for (const when of ['mkdir', 'open', 'owner'] as const) {
      // Clock reads: 1 at the start of the refresh, 2 at the mkdir gate, 3 at the open gate.
      let reads = 0;
      let asked = false;
      const sAt = when === 'mkdir' ? 2 : 3;
      const b = bot({
        now: () => (++reads >= sAt && when !== 'owner') || (when === 'owner' && asked) ? S : S - 1,
        mayWrite: () => {
          // S arrives while the ownership is checked.
          asked = true;
          return true;
        },
      });
      const m = new FakeMarket();
      await b.qualify(m);
      const r = b.refresh(m);
      expect(r.got).toBe(r.ordinary);
      expect(b.state()).toBe('voorbij');
      expect(existsSync(b.env.file)).toBe(false);
      expect(existsSync(b.env.dir)).toBe(when === 'open');
    }
  });

  const failing = async (fsOver: (base: FreezeFs, b: ReturnType<typeof bot>) => Partial<FreezeFs>, mayWrite?: (n: number) => boolean) => {
    const spy = spyFs();
    let asks = 0;
    const fs: FreezeFs = { ...spy.fs };
    const b = bot({ fs, ...(mayWrite ? { mayWrite: () => mayWrite(++asks) } : {}) });
    Object.assign(fs, fsOver(spy.fs, b));
    const m = new FakeMarket();
    await b.qualify(m);
    const { got, ordinary } = b.refresh(m);
    return { b, m, got, ordinary, spy };
  };
  const latched = async (r: Awaited<ReturnType<typeof failing>>) => {
    expect(r.got).toBe(r.ordinary);
    expect(r.b.state()).toBe('ongeldig');
    expect(existsSync(r.b.env.file)).toBe(true);
    expect(r.spy.open()).toBe(0);
    const before = fileBytes(r.b.env.file);
    await r.b.qualify(r.m, T + 2 * HOUR);
    expect(r.b.refresh(r.m).got).not.toHaveProperty('label', FROZEN_LABEL);
    expect(r.b.state()).toBe('ongeldig');
    expect(fileBytes(r.b.env.file)).toEqual(before);
  };

  it('partial writes go on until complete; no progress and a thrown write fail', async () => {
    const r = await failing((base) => ({ write: (fd, buf, off, len, pos) => base.write(fd, buf, off, Math.min(len, 4096), pos) }));
    isFrozen(r.got);
    expect(fileBytes(r.b.env.file)).toEqual(EXP.bytes);
    await latched(await failing(() => ({ write: () => 0 })));
    await latched(await failing(() => ({ write: () => { throw new Error('disk'); } })));
  });

  it('each fsync failure, a lost owner after open, between writes and before each fsync, and a bad read-back latch ongeldig', async () => {
    for (const k of [0, 1, 2]) {
      let n = 0;
      await latched(await failing((base) => ({ fsync: (fd) => { if (n++ === k) throw new Error('io'); base.fsync(fd); } })));
    }
    // Asked at mkdir, at open, then before each write and each fsync.
    for (const lost of [3, 4, 5, 6, 7]) await latched(await failing((base) => ({ write: (fd, buf, off, len, pos) => base.write(fd, buf, off, Math.min(len, EXP.bytes.length - 100), pos) }), (n) => n < lost));
    // The read-back gives another valid canonical export of the same source and size: refused only for its bytes.
    const other = new TextEncoder().encode(new TextDecoder().decode(EXP.bytes).replace('"v":1}', '"v":2}'));
    expect(other.length).toBe(EXP.bytes.length);
    expect(readExport(other, UNI, A).ok).toBe(true);
    const r = await failing(() => ({ read: (_fd, buf, off, len, pos) => (buf.set(other.subarray(pos, pos + len), off), len) }));
    expect(r.b.reason()).toBe('de teruggelezen export klopt niet');
    await latched(r);
    // A read-back that belongs to another source (same size) gives the foreign reason, never its account.
    const foreign = expected(A.replace('123', '999')).bytes;
    expect(foreign.length).toBe(EXP.bytes.length);
    const f = await failing(() => ({ read: (_fd, buf, off, len, pos) => (buf.set(foreign.subarray(pos, pos + len), off), len) }));
    expect([f.b.reason(), f.b.env.logs.filter((l) => l[1] === 'err')]).toEqual([FOREIGN, [[`LAB afsluiting: ongeldig (${FOREIGN})`, 'err']]]);
    expect(JSON.stringify([f.b.freeze.status(), f.b.env.logs])).not.toContain('ACCOUNT');
    await latched(f);
    expect(f.b.reason()).toBe(FOREIGN);
  });

  it('a close that reports an error, of any descriptor, is not adopted; every other descriptor is still closed', async () => {
    // Descriptors in order: the export, its folder, the data folder, then the read-back.
    for (const k of [0, 1, 2, 3]) {
      let n = 0;
      const r = await failing((base) => ({ close: (fd) => { base.close(fd); if (n++ === k) throw new Error('io'); } }));
      expect(n).toBe(k === 3 ? 4 : 3);
      expect(r.b.reason()).toBe(k === 3 ? 'de teruggelezen export klopt niet' : 'de export kon niet volledig worden geschreven');
      expect(fileBytes(r.b.env.file)).toEqual(EXP.bytes);
      await latched(r);
    }
    // The same for an export that is already there, and for one found by EEXIST.
    for (const hideOnce of [false, true]) {
      let hide = hideOnce;
      const spy = spyFs();
      const b = bot({ fs: { ...spy.fs, lstat: (p) => (p.endsWith(EXPORT_NAME) && hide ? ((hide = false), null) : spy.fs.lstat(p)), close: (fd) => { spy.fs.close(fd); throw new Error('io'); } } });
      writeExport(b.env.data);
      const m = new FakeMarket();
      await b.qualify(m);
      const { got, ordinary } = b.refresh(m);
      expect(got).toBe(ordinary);
      expect([b.state(), b.reason()]).toEqual(['ongeldig', 'de export kon niet worden gesloten']);
      expect(spy.open()).toBe(0);
      expect(fileBytes(b.env.file)).toEqual(EXP.bytes);
    }
  });

  it('crossing S during the work gives voorbij and the ordinary data, also when it fails or the owner refuses then', async () => {
    const base = nodeFreezeFs();
    type Bot = ReturnType<typeof bot>;
    let armed = false;
    const cases: { over: (b: () => Bot) => Partial<FreezeDeps>; before?: (b: Bot, m: FakeMarket) => void; file: boolean }[] = [
      // A failed fsync at S.
      { over: (b) => ({ fs: { ...base, fsync: () => { b().env.clock = S; throw new Error('io'); } } }), file: true },
      // The owner is lost between writes while S comes.
      { over: (b) => ({ fs: { ...base, write: (fd, buf, off, len, pos) => ((b().env.clock = S), base.write(fd, buf, off, Math.min(len, 100), pos)) }, mayWrite: () => b().env.clock < S }), file: true },
      // The owner refuses at the gate just as S comes.
      { over: (b) => ({ mayWrite: () => ((b().env.clock = S), false) }), file: false },
      // S comes while a pinned export's metadata is checked.
      { over: (b) => ({ fs: { ...base, lstat: (p) => (armed && (b().env.clock = S), base.lstat(p)) } }), before: (b, m) => (isFrozen(b.refresh(m).got), (armed = true)), file: true },
      // S comes while a foreign export fails its check.
      { over: (b) => ({ fs: { ...base, read: (fd, buf, off, len, pos) => ((b().env.clock = S), base.read(fd, buf, off, len, pos)) } }), before: (b) => writeExport(b.env.data, expected(B)), file: true },
    ];
    for (const c of cases) {
      armed = false;
      let b: Bot | undefined;
      b = bot(c.over(() => b!));
      const m = new FakeMarket();
      await b.qualify(m);
      b.env.clock = S - 1;
      c.before?.(b, m);
      b.env.clock = S - 1;
      const { got, ordinary } = b.refresh(m);
      expect(got).toBe(ordinary);
      expect([b.state(), b.reason(), b.freeze.status().decidedAt]).toEqual(['voorbij', '', new Date(S).toISOString()]);
      expect(b.env.logs.filter((l) => l[1] === 'err')).toEqual([]);
      expect(existsSync(b.env.file)).toBe(c.file);
    }
  });

  it('a transaction that crosses S finishes and checks the file, and gives the ordinary data with voorbij', async () => {
    const r = await failing((base, own) => ({
      write: (fd, buf, off, len, pos) => {
        own.env.clock = S;
        return base.write(fd, buf, off, len, pos);
      },
    }));
    const b = r.b;
    expect(r.got).toBe(r.ordinary);
    expect(b.state()).toBe('voorbij');
    expect(readExport(fileBytes(b.env.file), UNI, A).ok).toBe(true);
    expect(b.freeze.status().export).toEqual({ file: EXPORT_NAME, sha256: EXP.sha256, pairs: 2, bars: EXP.bars });
  });

  it('the bot code has no way to overwrite, truncate, rename or remove the export', () => {
    const src = readFileSync(join(__dirname, '..', 'bot', 'labFreeze.ts'), 'utf8');
    expect(src).not.toMatch(/O_TRUNC|O_APPEND|renameSync|unlinkSync|rmSync|rmdirSync|truncate|writeFileSync|copyFile/);
  });
});

describe('an export that is already there', () => {
  const refused = (prepare: (b: ReturnType<typeof bot>) => void, fs?: (base: FreezeFs) => Partial<FreezeFs>) => {
    const b = bot(fs ? { fs: { ...nodeFreezeFs(), ...fs(nodeFreezeFs()) } } : {});
    prepare(b);
    const m = new FakeMarket();
    const { got, ordinary } = b.refresh(m);
    expect(got).toBe(ordinary);
    expect(b.state()).toBe('ongeldig');
    return b;
  };

  it('refuses links, folders, devices, open permissions, other owners and bad content, and leaves them as they are', () => {
    const dirLink = refused((b) => {
      const real = join(b.env.data, 'elders');
      writeExport(real);
      symlinkSync(join(real, 'holdout'), b.env.dir);
    });
    expect(dirLink.reason()).toBe('de map van de export is niet privé');
    refused((b) => (writeExport(b.env.data), chmodSync(b.env.dir, 0o750)));
    const linked = refused((b) => {
      writeExport(join(b.env.data, 'x'));
      mkdirSync(b.env.dir, { mode: 0o700 });
      symlinkSync(join(b.env.data, 'x', 'holdout', EXPORT_NAME), b.env.file);
    });
    expect(linked.reason()).toBe('de export is geen gewoon bestand');
    refused((b) => mkdirSync(b.env.file, { recursive: true, mode: 0o700 }));
    const open = refused((b) => writeExport(b.env.data, EXP, 0o640));
    expect(open.reason()).toBe('de export is niet privé');
    expect(statSync(open.env.file).mode & 0o777).toBe(0o640);
    const other = refused((b) => writeExport(b.env.data), (base) => ({ fstat: (fd) => ({ ...base.fstat(fd), uid: UID + 1, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false }) }));
    expect(other.reason()).toBe('de export is niet van deze gebruiker');
    // A FIFO disguised as a file is caught by its descriptor.
    const fifoLike = refused((b) => writeExport(b.env.data), (base) => ({ fstat: (fd) => ({ ...base.fstat(fd), isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false }) }));
    expect(fifoLike.reason()).toBe('de export is geen gewoon bestand');
    const bad = refused((b) => {
      writeExport(b.env.data);
      writeFileSync(b.env.file, `${new TextDecoder().decode(EXP.bytes)}\n`);
    });
    expect(bad.reason()).toBe('de export is niet canoniek');
    expect(readFileSync(bad.env.file, 'utf8').endsWith('\n')).toBe(true);
  });

  it('refuses a real FIFO without blocking', () => {
    const b = bot();
    mkdirSync(b.env.dir, { mode: 0o700 });
    expect(spawnSync('mkfifo', ['-m', '600', b.env.file]).status).toBe(0);
    expect(lstatSync(b.env.file).isFIFO()).toBe(true);
    b.refresh(new FakeMarket());
    expect([b.state(), b.reason()]).toEqual(['ongeldig', 'de export is geen gewoon bestand']);
    expect(lstatSync(b.env.file).isFIFO()).toBe(true);
  });

  it('a canonical export with mode 0644 is not private and stays as it is', () => {
    const b = bot();
    writeExport(b.env.data, EXP, 0o644);
    const before = [fileBytes(b.env.file), statSync(b.env.file).mtimeMs, 0o644];
    isOrdinary(b.refresh(new FakeMarket()));
    expect([b.state(), b.reason()]).toEqual(['ongeldig', 'de export is niet privé']);
    expect([fileBytes(b.env.file), statSync(b.env.file).mtimeMs, statSync(b.env.file).mode & 0o777]).toEqual(before);
  });

  it('reads the advertised size exactly: within the (smaller) limit, through partial reads, never short', async () => {
    const read = async (over: Partial<FreezeDeps>, readOver?: (base: FreezeFs) => Partial<FreezeFs>) => {
      const spy = spyFs();
      const b = bot({ ...over, fs: { ...spy.fs, ...readOver?.(spy.fs) } });
      writeExport(b.env.data);
      const m = new FakeMarket();
      const r = b.refresh(m);
      expect(spy.open()).toBe(0);
      expect(fileBytes(b.env.file)).toEqual(EXP.bytes);
      return { b, ...r };
    };
    const big = await read({ limits: { maxBytes: EXP.bytes.length - 1 } });
    expect(big.got).toBe(big.ordinary);
    expect([big.b.state(), big.b.reason()]).toEqual(['ongeldig', 'de export is te groot']);
    isFrozen((await read({ limits: { maxBytes: EXP.bytes.length } })).got);
    isFrozen((await read({}, (base) => ({ read: (fd, buf, off, len, pos) => base.read(fd, buf, off, Math.min(len, 1000), pos) }))).got);
    let n = 0;
    const short = await read({}, (base) => ({ read: (fd, buf, off, len, pos) => (n++ ? 0 : base.read(fd, buf, off, Math.min(len, 1000), pos)) }));
    expect(short.got).toBe(short.ordinary);
    expect([short.b.state(), short.b.reason()]).toEqual(['ongeldig', 'de export is korter dan verwacht']);
  });

  it('EEXIST after a missed look: a matching file is used, a foreign one latches', async () => {
    for (const label of [A, B]) {
      let hide = true;
      const base = nodeFreezeFs();
      const b = bot({ fs: { ...base, lstat: (p) => (p.endsWith(EXPORT_NAME) && hide ? ((hide = false), null) : base.lstat(p)) } });
      writeExport(b.env.data, expected(label));
      const m = new FakeMarket();
      await b.qualify(m);
      const { got, ordinary } = b.refresh(m);
      if (label === A) isFrozen(got);
      else {
        expect(got).toBe(ordinary);
        expect([b.state(), b.reason()]).toEqual(['ongeldig', 'export hoort bij een andere bron']);
      }
      expect(fileBytes(b.env.file)).toEqual(expected(label).bytes);
    }
  });
});

describe('the pin', () => {
  const pinned = async () => {
    const b = bot();
    const m = new FakeMarket();
    await b.qualify(m);
    isFrozen(b.refresh(m).got);
    return { b, m };
  };

  it('a replaced, deleted or opened-up export, or a deleted folder, latches and is never made again', async () => {
    const changes: ((b: ReturnType<typeof bot>) => void)[] = [
      (b) => {
        const tmp = join(b.env.dir, 'tmp');
        writeFileSync(tmp, expected(A, 3050).bytes, { mode: 0o600 });
        renameSync(tmp, b.env.file);
      },
      (b) => rmSync(b.env.file),
      (b) => rmSync(b.env.dir, { recursive: true }),
      (b) => chmodSync(b.env.file, 0o640),
    ];
    for (const change of changes) {
      const { b, m } = await pinned();
      change(b);
      const before = existsSync(b.env.file) ? fileBytes(b.env.file) : null;
      const { got, ordinary } = b.refresh(m);
      expect(got).toBe(ordinary);
      expect(b.state()).toBe('ongeldig');
      await b.qualify(m, T + 3 * HOUR);
      b.refresh(m);
      expect(existsSync(b.env.file) ? fileBytes(b.env.file) : null).toEqual(before);
    }
  });

  it('a pinned folder that became a link or opened up is refused before anything inside it is looked up', async () => {
    for (const change of ['link', 'chmod'] as const) {
      const base = nodeFreezeFs();
      const looked: string[] = [];
      const b = bot({ fs: { ...base, lstat: (p) => (looked.push(p), base.lstat(p)) } });
      const m = new FakeMarket();
      await b.qualify(m);
      isFrozen(b.refresh(m).got);
      if (change === 'link') {
        const elsewhere = join(b.env.data, 'elders');
        renameSync(b.env.dir, elsewhere);
        symlinkSync(elsewhere, b.env.dir);
      } else chmodSync(b.env.dir, 0o750);
      looked.length = 0;
      const { got, ordinary } = b.refresh(m);
      expect(got).toBe(ordinary);
      expect([b.state(), b.reason()]).toEqual(['ongeldig', 'de map van de export is niet privé']);
      expect(looked).toEqual([b.env.dir]);
    }
  });

  it('the known limit: a rewrite in place with the same size and mtime goes unseen, the selection stays; a new coordinator reads anew', async () => {
    const { b, m } = await pinned();
    utimesSync(b.env.file, 1_800_000_000, 1_800_000_000);
    const c = bot({ data: b.env.data });
    const first = c.refresh(m).got;
    isFrozen(first);
    const text = readFileSync(b.env.file, 'utf8');
    const fd = openSync(b.env.file, 'r+');
    writeSync(fd, text.replace('"pip":0.0001', '"pip":0.0002'), 0, 'utf8');
    closeSync(fd);
    utimesSync(b.env.file, 1_800_000_000, 1_800_000_000);
    const again = c.refresh(m).got;
    expect(c.state()).toBe('vast');
    expect(again.datasets).toBe(first.datasets);
    isFrozen(again);
    const fresh = bot({ data: b.env.data });
    fresh.refresh(m);
    expect([fresh.state(), fresh.reason()]).toEqual(['ongeldig', 'de export is niet canoniek']);
  });

  it('the pinned graph is frozen once: writes through the selection or a Lab throw and change nothing', async () => {
    const { b, m } = await pinned();
    const first = b.refresh(m).got;
    const ds = first.datasets;
    expect([ds, ...ds.flatMap((d) => [d, d.conv, d.candles, ...d.candles])].every((x) => Object.isFrozen(x))).toBe(true);
    const { lab, feed } = seededLab();
    expect(feed(first)).toBe(true);
    const shared = lab.data();
    expect(shared[0]).toBe(ds[0]);
    const snap = { text: JSON.stringify(ds), second: ds[1], c: ds[0].candles[0].c, n: ds[0].candles.length };
    const kept = () => ({ bytes: fileBytes(b.env.file), dataId: lab.stats.dataId, dataVersion: lab.stats.dataVersion, summary: b.freeze.status().export });
    const before = kept();
    expect(before.summary).toEqual({ file: EXPORT_NAME, sha256: EXP.sha256, pairs: 2, bars: EXP.bars });
    const c0 = { ...ds[0].candles[0] };
    const writes: (() => void)[] = [
      () => void (ds[0].candles[0].c = 2),
      () => void ds[0].candles.push(c0),
      () => void ((ds[0].conv as { kind: string }).kind = 'x'),
      () => void (ds[1] = ds[0]),
      () => void ((shared[1].candles[5] as Candle).o = 2),
      () => void (shared[1].candles as Candle[]).push(c0),
      () => void ((shared[1].conv as { kind: string }).kind = 'x'),
      () => void ((shared[0] as Dataset).candles = []),
    ];
    for (const w of writes) expect(w).toThrow(TypeError);
    expect({ text: JSON.stringify(ds), second: ds[1], c: ds[0].candles[0].c, n: ds[0].candles.length }).toEqual(snap);
    const again = b.refresh(m).got;
    expect(again.datasets).toBe(ds);
    expect(again).toEqual(first);
    expect(feed(again)).toBe(false);
    expect(kept()).toEqual(before);
  });
});

describe('moving windows, restarts and reconnects', () => {
  it('Saturday and Monday 18,000-bar windows are different candidates; the applied export stays the one file', async () => {
    const one = ['EURUSD'];
    // The broker always returns its newest 18,000 bars: on Monday the window has moved on.
    const sat = { EURUSD: series('EURUSD', SAT, 18_000) };
    const mon = { EURUSD: series('EURUSD', MON, 18_000).slice(-18_000) };
    expect([sat.EURUSD.length, mon.EURUSD.length]).toEqual([18_000, 18_000]);
    const c1 = buildCandidate(sat, one, A);
    const c2 = buildCandidate(mon, one, A);
    expect(c1.ok && c2.ok).toBe(true);
    if (!c1.ok || !c2.ok) return;
    expect(c1.value.sha256).not.toBe(c2.value.sha256);
    expect(c1.value.datasets[0].candles[0].t).not.toBe(c2.value.datasets[0].candles[0].t);
    const b = bot();
    const m = new FakeMarket();
    const src = (): LabSources => ({ tf: 'H1', universe: one, mid: () => undefined, market: { label: 'x', real: true, series: (s) => live[s] }, ctrader: m, files: () => ({ datasets: [], names: [] }) });
    await b.qualify(m, T + HOUR, sat);
    const got1 = b.freeze.select(chooseLabData(src()), { tf: 'H1', universe: one, ctrader: m });
    expect(got1.label).toBe(FROZEN_LABEL);
    m.research = {};
    b.env.clock = MON;
    await b.qualify(m, MON, mon);
    const ordinary = chooseLabData(src());
    const got2 = b.freeze.select(ordinary, { tf: 'H1', universe: one, ctrader: m });
    expect(got2.datasets).toBe(got1.datasets);
    expect(ordinary.datasets[0].candles.at(-1)!.t).toBeGreaterThan(FINAL);
    expect(fileBytes(b.env.file)).toEqual(c1.value.bytes);
    expect(readdirSync(b.env.dir)).toEqual([EXPORT_NAME]);
  });

  it('restart before and after the cTrader install, a delayed first connection, and an offline market that reconnects', async () => {
    const { b, m } = await (async () => {
      const b0 = bot();
      const m0 = new FakeMarket();
      await b0.qualify(m0);
      isFrozen(b0.refresh(m0).got);
      return { b: b0, m: m0 };
    })();
    // bot/main.ts in small: research() refreshes only after a positive load; an install refreshes, then starts research.
    const research = (x: Bot, c: FakeMarket) => x.tracker.load(c).then((bars) => (bars && x.refresh(c), bars));
    const install = (x: Bot, c: FakeMarket) => ({ got: x.refresh(c).got, load: research(x, c) });
    // Before the install, and after a first connection that failed (nothing installed yet): uit, the ordinary waiting data.
    const r = bot({ data: b.env.data });
    for (let k = 0; k < 2; k++) {
      const waiting = r.refresh(null, 'H1', { waiting: true });
      expect(waiting.got).toBe(waiting.ordinary);
      expect(r.state()).toBe('uit');
    }
    // The delayed install: the export applies in that same refresh, research still pending.
    const fresh = new FakeMarket();
    const first = install(r, fresh);
    isFrozen(first.got);
    expect(fresh.calls.length).toBe(1);
    fresh.finish(researchAt(SAT));
    await expect(first.load).resolves.toBe(3100);
    expect(r.sent.length).toBe(4);
    isFrozen(r.sent[3]);
    // A restart after the install.
    const r2 = bot({ data: b.env.data });
    const pinned = r2.refresh(m).got;
    isFrozen(pinned);
    // The same installed market goes offline (its research and label stay): its research fails
    // meanwhile and it reconnects. Neither sends anything; the next normal refresh reuses the pin.
    expect([m.online, m.researchReady]).toEqual([true, true]);
    m.online = false;
    isFrozen(r2.refresh(m, 'H1', { waiting: true }).got);
    const sent = r2.sent.length;
    const lost = research(r2, m);
    expect(m.calls.length).toBe(1);
    m.calls.shift()!.reject(new Error('offline'));
    await expect(lost).rejects.toThrow('offline');
    m.online = true;
    expect(r2.sent.length).toBe(sent);
    const next = r2.refresh(m).got;
    isFrozen(next);
    expect(next.datasets).toBe(pinned.datasets);
    expect([readdirSync(r2.env.dir), fileBytes(r2.env.file)]).toEqual([[EXPORT_NAME], EXP.bytes]);
    expect([m.label, m.researchReady, m.calls.length]).toEqual([A, true, 0]);
    // Separately: installed and online, but the feed is unready and on hold, ownership unknown.
    r2.env.hold = true;
    r2.env.owner = 'unknown';
    isFrozen(r2.refresh(m, 'H1', { waiting: true }).got);
    expect(r2.env.logs.length).toBe(1);
  });

  it('main.ts keeps its triggers, labData assignment and payload, and loads research only through the tracker', () => {
    const src = readFileSync(join(__dirname, '..', 'bot', 'main.ts'), 'utf8');
    expect(src).toContain('const d = freeze.select(chooseLabData({ tf, universe, mid: feed.mid, market: feed, ctrader, waiting: !feed.ready, files: () => realDatasets(tf, feed.mid) }), { tf, universe, ctrader });');
    expect(src).toContain('    apState.config.labData = d.labData;\n    dataLabel = d.label;\n    labPairs = d.datasets.length;\n    labIn({ type: \'data\', datasets: d.datasets, kind: d.kind, label: d.label, source: d.source, provisional: d.provisional });');
    expect(src).toContain('setInterval(refreshData, 30 * 60_000);');
    expect(src.match(/loadResearch/g)).toBeNull();
    expect(src).toContain('void researchTracker\n      .load(c)');
    const schedule = src.indexOf('scheduleAt(LAB_CUTOFF_S, boundaryHandler(freeze, refreshData)');
    expect(src.match(/scheduleAt\(/g)!.length).toBe(1);
    expect(schedule).toBeGreaterThan(src.indexOf('const refreshData = () =>'));
    // The log line of a refresh names fixed words when it leaves the export, whatever triggered it, else the label as before.
    expect(src).toContain('log(`LAB researching ${freeze.logLabel(d)} · newest closed bar');
    expect(src.match(/refreshData\([^)]/g)).toBeNull();
    expect(schedule).toBeLessThan(src.indexOf('  refreshData();\n'));
    expect(src).toContain('cutoff: freeze.status(),');
  });
});

describe('S', () => {
  const timers = (b: ReturnType<typeof bot>) => {
    const list: (() => void)[] = [];
    return { list, deps: { now: () => b.env.clock, setTimer: (run: () => void) => void list.push(run) } };
  };

  it('vast until S-1, then the ordinary data at once from the callback', async () => {
    const b = bot();
    const m = new FakeMarket();
    await b.qualify(m);
    const t = timers(b);
    // As refreshData in bot/main.ts: the research log line names freeze.logLabel.
    const mainLog: string[] = [];
    const refresh = () => {
      const r = b.refresh(m);
      mainLog.push(`LAB researching ${b.freeze.logLabel(r.got)}`);
      return r;
    };
    b.env.clock = S - 2 * HOUR;
    scheduleAt(S, boundaryHandler(b.freeze, refresh), t.deps);
    refresh();
    b.env.clock = S - 1;
    isFrozen(refresh().got);
    b.env.clock = S;
    t.list.shift()!();
    expect(b.sent[2].source).toContain('SENTINEL-ACCOUNT-123');
    expect(mainLog.at(-1)).toBe(`LAB researching ${RESUMED_LABEL}`);
    expect(JSON.stringify([mainLog, b.env.logs])).not.toContain('SENTINEL-ACCOUNT-123');
    expect(b.sent.length).toBe(3);
    expect(b.sent[2]).toEqual(chooseLabData({ tf: 'H1', universe: UNI, mid: () => undefined, market: { label: 'cTrader live', real: true, series: (s) => live[s] }, ctrader: m, files: () => ({ datasets: [], names: [] }) }));
    expect(b.state()).toBe('voorbij');
    expect(b.freeze.status().export).not.toBeNull();
  });

  it('leaving the export by a failure or by an ordinary refresh at S logs fixed words, then the label as before', async () => {
    for (const leave of ['chmod', 'S'] as const) {
      const b = bot();
      const m = new FakeMarket();
      await b.qualify(m);
      const t = timers(b);
      scheduleAt(S, boundaryHandler(b.freeze, () => b.refresh(m)), t.deps);
      const label = () => b.freeze.logLabel(b.sent.at(-1)!);
      isFrozen(b.refresh(m).got);
      expect(label()).toBe(FROZEN_LABEL);
      if (leave === 'chmod') chmodSync(b.env.file, 0o640);
      else b.env.clock = S;
      const { got, ordinary } = b.refresh(m);
      expect(got).toBe(ordinary);
      expect(got.label).toContain('SENTINEL-ACCOUNT-123');
      expect(b.state()).toBe(leave === 'chmod' ? 'ongeldig' : 'voorbij');
      expect(label()).toBe(RESUMED_LABEL);
      // The timer comes late: nothing is sent again.
      b.env.clock = S;
      t.list.shift()!();
      expect(b.sent.length).toBe(2);
      // A later ordinary refresh logs as it did before the freeze.
      b.refresh(m);
      expect(label()).toBe(b.sent.at(-1)!.label);
      expect(JSON.stringify(b.env.logs)).not.toContain('SENTINEL-ACCOUNT-123');
    }
  });

  it('from wacht, zoekt, uit and ongeldig the callback only reports voorbij, also when the ordinary data moved on', async () => {
    for (const before of ['wacht', 'zoekt', 'uit', 'ongeldig'] as const) {
      const b = bot();
      const m = new FakeMarket();
      const t = timers(b);
      b.env.clock = before === 'wacht' ? T - HOUR : S - HOUR;
      scheduleAt(S, boundaryHandler(b.freeze, () => b.refresh(m)), t.deps);
      if (before === 'ongeldig') writeExport(b.env.data, expected(B));
      b.refresh(before === 'uit' ? null : m);
      expect(b.state()).toBe(before);
      live.EURUSD.push({ ...live.EURUSD.at(-1)!, t: live.EURUSD.at(-1)!.t + HOUR });
      b.env.clock = S + MIN;
      t.list.shift()!();
      expect(b.sent.length).toBe(1);
      expect(b.state()).toBe('voorbij');
      live.EURUSD.pop();
    }
  });

  it('registered at S-1 and first refreshed at S: one lab message', () => {
    const b = bot();
    const m = new FakeMarket();
    writeExport(b.env.data);
    const t = timers(b);
    b.env.clock = S - 1;
    scheduleAt(S, boundaryHandler(b.freeze, () => b.refresh(m)), t.deps);
    b.env.clock = S;
    const r = b.refresh(m);
    isOrdinary(r);
    expect(b.sent).toEqual([chooseLabData(r.src)]);
    t.list.shift()!();
    expect(b.sent.length).toBe(1);
    expect(b.state()).toBe('voorbij');
  });

  it('a fresh coordinator after S with an export on disk: no timer, voorbij, no export, one log and one ordinary message', () => {
    const b = bot();
    writeExport(b.env.data);
    const t = timers(b);
    const m = new FakeMarket();
    b.env.clock = S + HOUR;
    scheduleAt(S, boundaryHandler(b.freeze, () => b.refresh(m)), t.deps);
    const r = b.refresh(m);
    isOrdinary(r);
    expect([t.list.length, b.state(), b.freeze.status().export, b.env.logs]).toEqual([0, 'voorbij', null, [['LAB afsluiting: voorbij', 'info']]]);
    expect(b.sent).toEqual([chooseLabData(r.src)]);
  });
});

describe('the status', () => {
  it('has exactly its fields, fixed times, the export summary once verified, one log per change and one err', async () => {
    const b = bot();
    const m = new FakeMarket();
    b.env.clock = T - HOUR;
    b.refresh(m);
    const s0 = b.freeze.status();
    expect(Object.keys(s0).sort()).toEqual(['decidedAt', 'export', 'finalBar', 'reason', 'resume', 'state', 't']);
    expect(s0).toEqual({ state: 'wacht', decidedAt: new Date(T - HOUR).toISOString(), t: '2027-01-15T22:00:00.000Z', resume: '2027-01-31T22:00:00.000Z', finalBar: '2027-01-15T21:00:00.000Z', export: null, reason: '' });
    b.env.clock = T + HOUR;
    b.refresh(m);
    b.refresh(m);
    await b.qualify(m);
    b.env.clock = T + 2 * HOUR;
    b.refresh(m);
    const s1: CutoffStatus = b.freeze.status();
    expect(s1.decidedAt).toBe(new Date(T + 2 * HOUR).toISOString());
    expect(s1.export).toEqual({ file: EXPORT_NAME, sha256: EXP.sha256, pairs: 2, bars: EXP.bars });
    // The installed label changes: the lab keeps what it has until the next refresh, which refuses the old pin.
    const pinnedSel = b.sent.at(-1)!;
    m.label = B;
    expect(b.sent.at(-1)).toBe(pinnedSel);
    expect(pinnedSel.source).toBe(`history H1 · ${A}`);
    b.refresh(m);
    b.refresh(m);
    expect([b.state(), b.reason()]).toEqual(['ongeldig', 'export hoort bij een andere bron']);
    expect(b.freeze.status().export).toEqual(s1.export);
    b.env.clock = S;
    b.refresh(m);
    expect(b.freeze.status().export).toEqual(s1.export);
    expect(b.env.logs.map((l) => l[0].split(' ')[2].replace(':', ''))).toEqual(['wacht', 'zoekt', 'vast', 'ongeldig', 'voorbij']);
    expect(b.env.logs.filter((l) => l[1] === 'err')).toEqual([['LAB afsluiting: ongeldig (export hoort bij een andere bron)', 'err']]);
  });

  it('a refresh that starts at T-1 and ends at T is wacht at T-1; wacht is never timestamped at or after T', () => {
    const readings: number[] = [];
    let clock = T - 1;
    const b = bot({ now: () => (readings.push(clock), clock++) });
    writeExport(b.env.data);
    const m = new FakeMarket();
    const { got, ordinary } = b.refresh(m);
    expect(got).toBe(ordinary);
    expect([b.state(), b.freeze.status().decidedAt]).toEqual(['wacht', new Date(T - 1).toISOString()]);
    expect(readings).toEqual([T - 1]);
    // The next refresh, at T, applies the export already on disk.
    isFrozen(b.refresh(m).got);
    expect(b.state()).toBe('vast');
    expect(Date.parse(b.freeze.status().decidedAt)).toBeGreaterThanOrEqual(T);
  });

  it('a foreign export never shows its account: not in the status, the selection or a log', () => {
    const b = bot();
    writeExport(b.env.data, expected(A));
    const m = new FakeMarket(B);
    const { got } = b.refresh(m);
    expect(b.reason()).toBe('export hoort bij een andere bron');
    const seen = JSON.stringify([b.freeze.status(), got.source, got.label, b.env.logs]);
    expect(seen).not.toContain('SENTINEL-ACCOUNT-123');
    expect(seen).not.toContain(b.env.data);
  });
});

describe('the account label stays in the private export only', () => {
  // Invented labels: a login, an account id as the fallback, and a third market for a foreign export.
  const CASES = [['cTrader demo · Testbroker 90000017', '90000017'], ['cTrader demo · Testbroker 80000023', '80000023']] as const;
  const OTHER = 'cTrader demo · Testbroker 90000029';
  const NUMS = ['90000017', '80000023', '90000029'];
  /** The new outputs of the coordinator, read now: its logs so far, its status and its reason. */
  const clean = (b: Bot) => {
    const logs = JSON.stringify(b.env.logs);
    const status = JSON.stringify(b.freeze.status());
    const reason = b.reason();
    for (const n of NUMS) {
      expect(logs).not.toContain(n);
      expect(status).not.toContain(n);
      expect(reason).not.toContain(n);
    }
  };
  /** The one permitted place: the export's own bytes hold the number in the source of its label. */
  const holds = (bytes: Uint8Array, label: string, num: string) => {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    expect(text).toContain(num);
    expect(JSON.parse(text).source).toBe(`history H1 · ${label}`);
  };
  const refused = (b: Bot, r: ReturnType<Bot['refresh']>, reason: string) => {
    isOrdinary(r);
    expect([b.state(), b.reason()]).toEqual(['ongeldig', reason]);
    expect(b.env.logs.filter((l) => l[1] === 'err')).toEqual([[`LAB afsluiting: ongeldig (${reason})`, 'err']]);
    clean(b);
  };

  CASES.forEach(([label, num], k) => {
    it(`case ${k}: vast, pinned reuse, S and an ordinary refresh after S show the number only in the export`, async () => {
      const b = bot();
      const m = new FakeMarket(label);
      const q: (() => void)[] = [];
      const atS: ReturnType<Bot['refresh']>[] = [];
      scheduleAt(S, boundaryHandler(b.freeze, () => void atS.push(b.refresh(m))), { now: () => b.env.clock, setTimer: (run) => void q.push(run) });
      clean(b);
      await expect(b.qualify(m)).resolves.toBe(3100);
      clean(b);
      const first = b.refresh(m);
      isFrozen(first.got, expected(label));
      expect(b.state()).toBe('vast');
      expect(b.env.logs.some((l) => l[0].startsWith('LAB afsluiting: vast'))).toBe(true);
      expect(fileBytes(b.env.file)).toEqual(expected(label).bytes);
      holds(fileBytes(b.env.file), label, num);
      for (const n of NUMS) expect([first.got.label, b.freeze.logLabel(first.got)].join(' ')).not.toContain(n);
      expect(b.freeze.logLabel(first.got)).toBe(FROZEN_LABEL);
      clean(b);
      const again = b.refresh(m);
      isFrozen(again.got, expected(label));
      expect(again.got.datasets).toBe(first.got.datasets);
      expect(b.state()).toBe('vast');
      for (const n of NUMS) expect([again.got.label, b.freeze.logLabel(again.got)].join(' ')).not.toContain(n);
      holds(fileBytes(b.env.file), label, num);
      clean(b);
      // S: the callback gives the ordinary data back, logged with fixed words.
      b.env.clock = S;
      expect(q.length).toBe(1);
      q.shift()!();
      expect(atS.length).toBe(1);
      const r = atS[0];
      isOrdinary(r);
      expect(b.state()).toBe('voorbij');
      expect(r.got.label).toContain(num);
      expect(b.freeze.logLabel(r.got)).toBe(RESUMED_LABEL);
      for (const n of NUMS) expect(b.freeze.logLabel(r.got)).not.toContain(n);
      clean(b);
      b.env.clock = S + HOUR;
      const after = b.refresh(m);
      isOrdinary(after);
      expect(b.state()).toBe('voorbij');
      expect(b.freeze.logLabel(after.got)).toBe(after.got.label);
      expect(after.got.label).toContain(num);
      expect(fileBytes(b.env.file)).toEqual(expected(label).bytes);
      clean(b);
    });

    it(`case ${k}: a foreign export and a non-private export are refused without their number`, () => {
      const f = bot();
      const e = expected(label);
      writeExport(f.env.data, e);
      expect(fileBytes(f.env.file)).toEqual(e.bytes);
      holds(fileBytes(f.env.file), label, num);
      const m = new FakeMarket(label);
      m.label = OTHER;
      clean(f);
      const r = f.refresh(m);
      refused(f, r, FOREIGN);
      // The rejected export's number never reaches the lab.
      expect(JSON.stringify([r.got.label, r.got.source])).not.toContain(num);
      expect(fileBytes(f.env.file)).toEqual(e.bytes);
      const p = bot();
      writeExport(p.env.data, e, 0o644);
      expect(fileBytes(p.env.file)).toEqual(e.bytes);
      holds(fileBytes(p.env.file), label, num);
      clean(p);
      refused(p, p.refresh(new FakeMarket(label)), 'de export is niet privé');
      expect(fileBytes(p.env.file)).toEqual(e.bytes);
    });

    it(`case ${k}: a thrown write and a failing fsync do not pass the label on`, async () => {
      for (const op of ['write', 'fsync'] as const) {
        const spy = spyFs();
        let reached = 0;
        // The thrown message carries the invented label: it must not reach a log, the status or the reason.
        const boom = () => {
          reached++;
          throw new Error(`${op} failed for ${label}`);
        };
        const b = bot({ fs: { ...spy.fs, [op]: boom } });
        const m = new FakeMarket(label);
        await expect(b.qualify(m)).resolves.toBe(3100);
        clean(b);
        const r = b.refresh(m);
        expect(reached).toBe(1);
        expect(spy.open()).toBe(0);
        refused(b, r, 'de export kon niet volledig worden geschreven');
        // The ordinary fallback is main's existing history route, which already names the market (not new here).
        expect(r.got.label).toContain(num);
      }
    });
  });
});

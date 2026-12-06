import { createHash } from 'node:crypto';
import type * as Fs from 'node:fs';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stateProblem, stateSummary, type Saved } from '../bot/savedState';
import { StateFile, type LoadedState, type Stored } from '../bot/stateFile';
import { freshState, type AccountState, type ClosedTrade } from '../src/core/account';
import { emptyLive, freshAutopilotState, type AutopilotState, type Deployment, type Lesson } from '../src/core/autopilot';
import type { Evaluation } from '../src/core/lab';
import { Rng } from '../src/core/rng';

/**
 * The saved state as a whole: next to the account also the autopilot, its strategies, lessons
 * and benched rules, the leaderboard and everything else that is kept. Two states can have the
 * same account and still not be the same.
 */

/**
 * The disk as the bot sees it. `before` is called right before each step of the bot: a write, a
 * sync or a rename (with its new name). There something else can do its work. Waiting for the
 * disk takes most of the time and changes nothing here; the tests of the real bot (botStart) do it.
 */
const disk = vi.hoisted(() => ({
  full: false,
  before: null as ((step: 'write' | 'sync' | 'rename', file: string) => void) | null,
  /** Called right before a file is read: the bot reads a file to compare it, and right before it would be replaced. */
  read: null as ((file: string) => void) | null,
  /** Called right before a folder is listed; it can throw, as a disk that does not answer. */
  list: null as ((folder: string) => void) | null,
  /** Called right before a file is looked at (stat); it can throw, as a disk that does not answer. */
  stat: null as ((file: string) => void) | null,
  /** Called right before a file is opened, linked, unlinked or removed, or a folder is made; apart from `before`, so it changes no count of steps. */
  names: null as ((op: 'open' | 'link' | 'unlink' | 'rm' | 'mkdir', file: string) => void) | null,
}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof Fs>();
  const readFileSync = ((f: Fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    disk.read?.(String(f));
    return (fs.readFileSync as (...a: unknown[]) => unknown)(f, ...rest);
  }) as typeof fs.readFileSync;
  const writeFileSync = (f: Fs.PathOrFileDescriptor, d: string | NodeJS.ArrayBufferView) => {
    disk.before?.('write', String(f));
    if (disk.full) throw new Error('ENOSPC: no space left');
    fs.writeFileSync(f, d);
  };
  const renameSync = (a: Fs.PathLike, b: Fs.PathLike) => {
    disk.before?.('rename', String(b));
    fs.renameSync(a, b);
  };
  const readdirSync = ((f: Fs.PathLike, ...rest: unknown[]) => {
    disk.list?.(String(f));
    return (fs.readdirSync as (...a: unknown[]) => unknown)(f, ...rest);
  }) as typeof fs.readdirSync;
  const statSync = ((f: Fs.PathLike, ...rest: unknown[]) => {
    disk.stat?.(String(f));
    return (fs.statSync as (...a: unknown[]) => unknown)(f, ...rest);
  }) as typeof fs.statSync;
  const openSync = ((f: Fs.PathLike, ...rest: unknown[]) => {
    disk.names?.('open', String(f));
    return (fs.openSync as (...a: unknown[]) => unknown)(f, ...rest);
  }) as typeof fs.openSync;
  const linkSync = ((a: Fs.PathLike, b: Fs.PathLike) => {
    disk.names?.('link', String(b));
    return fs.linkSync(a, b);
  }) as typeof fs.linkSync;
  const unlinkSync = ((f: Fs.PathLike) => {
    disk.names?.('unlink', String(f));
    return fs.unlinkSync(f);
  }) as typeof fs.unlinkSync;
  const rmSync = ((f: Fs.PathLike, ...rest: unknown[]) => {
    disk.names?.('rm', String(f));
    return (fs.rmSync as (...a: unknown[]) => unknown)(f, ...rest);
  }) as typeof fs.rmSync;
  const mkdirSync = ((f: Fs.PathLike, ...rest: unknown[]) => {
    disk.names?.('mkdir', String(f));
    return (fs.mkdirSync as (...a: unknown[]) => unknown)(f, ...rest);
  }) as typeof fs.mkdirSync;
  return { ...fs, readFileSync, readdirSync, writeFileSync, renameSync, statSync, openSync, linkSync, unlinkSync, rmSync, mkdirSync, fsyncSync: () => disk.before?.('sync', '') };
});

type State = Saved & Stored & Record<string, unknown>;
const MAIN = 'neonfx-state.json';
const COPY = 'neonfx-state.good.json';
const T1 = Date.UTC(2026, 10, 30, 10);
const T2 = Date.UTC(2026, 10, 30, 12);

let dir = '';
let clock = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'neonfx-whole-'));
  clock = Date.UTC(2026, 11, 1);
});
afterEach(() => {
  Object.assign(disk, { full: false, before: null, read: null, list: null, stat: null, names: null });
  rmSync(dir, { recursive: true, force: true });
});

const path = (name: string) => join(dir, name);
const text = (name: string) => readFileSync(path(name), 'utf8');
const names = () => readdirSync(dir).sort();
const contents = () => names().map(text);
const clear = () => names().forEach((n) => rmSync(path(n), { recursive: true }));
const parse = (name: string) => JSON.parse(text(name)) as State;
const open = (every = 3_600_000) => new StateFile<State>(path(MAIN), stateProblem, every, () => clock, stateSummary);
const clone = <T>(x: T) => JSON.parse(JSON.stringify(x)) as T;

const genome = { strategy: 'donchian', params: { period: 20 }, slAtr: 1.5, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: 7, vol: 0 };
const strategy = (id: string, status: Deployment['status'] = 'active') =>
  ({ id, genome, desc: id, expected: { valMeanR: 0.2, holdMeanR: 0.1, score: 2, robust: true }, since: 1, status, note: '', live: emptyLive(), stage: emptyLive() }) as unknown as Deployment;
const lesson = (id = 'vol:2'): Lesson => ({ id, key: { f: 'vol', v: 2 }, label: 'x', n: 9, meanR: -1, restMeanR: 0, t: -3, status: 'active', createdAt: T1, detail: '' });
const rule = (id: string) => ({ id, genome, desc: id, score: 2 }) as unknown as Evaluation;

/** A complete state, as the bot keeps it. */
function whole(change: (s: State & { account: AccountState; autopilot: AutopilotState }) => void = () => {}): State {
  const s = {
    version: 1 as const,
    account: { ...freshState(), balance: 9_924.01 },
    autopilot: { ...freshAutopilotState(), deployments: [strategy('one'), strategy('two', 'probation')], retired: [strategy('old', 'benched')], lessons: [lesson()], blacklist: ['old'] },
    market: { t: T1, rates: null },
    lab: { hof: [rule('one'), rule('two')], stats: { tested: 5000 } },
    equity: [[T1, 9_924.01]] as [number, number][],
    report: { day: 1, equity: 9_924.01, trades: 0 },
  };
  change(s as never);
  return clone(s) as State;
}
/** The account after one more trade. */
function traded(a: AccountState, net = 10): AccountState {
  const trade: ClosedTrade = { id: a.nextId + 1, positionId: a.nextId, symbol: 'EURUSD', side: 'buy', units: 1000, entry: 1.1, exit: 1.2, openTime: 1, closeTime: 2, pips: 1, gross: net, commission: 0, net, reason: 'tp', r: 1, mfe: 1, mae: 0 };
  return { ...a, balance: a.balance + net, nextId: a.nextId + 2, history: [...a.history, trade] };
}
const account = (s: Partial<State>) => s.account as AccountState;
const autopilot = (s: Partial<State>) => s.autopilot as AutopilotState;
const put = (name: string, s: State, savedAt?: number) => writeFileSync(path(name), JSON.stringify({ ...s, ...(savedAt === undefined ? {} : { savedAt }) }));

/** Each way in which two states with the same account can differ. */
type Change = [string, (s: State & { account: AccountState; autopilot: AutopilotState }) => void];
const changes: Change[] = [
  ['the autopilot is off', (s) => void (s.autopilot.config.enabled = !s.autopilot.config.enabled)],
  ['another highest risk per trade', (s) => void (s.autopilot.config.riskPct = 0.1)],
  ['a strategy has another status', (s) => void (s.autopilot.deployments[1].status = 'active')],
  ['a strategy has another paper record', (s) => void (s.autopilot.deployments[0].live.consecLoss = 6)],
  ['a strategy was replaced', (s) => void (s.autopilot.deployments[1] = strategy('three', 'probation'))],
  ['a strategy less', (s) => void s.autopilot.deployments.pop()],
  ['another lesson', (s) => void s.autopilot.lessons.push(lesson('vol:1'))],
  ['a lesson was dropped', (s) => void (s.autopilot.lessons[0].status = 'rejected')],
  ['another benched rule', (s) => void s.autopilot.blacklist.push('two')],
  ['another position has an owner', (s) => void (s.autopilot.owned['1000'] = { dep: 'one', ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } })],
  ['another last bar', (s) => void (s.autopilot.lastBar['EURUSD:H1'] = T1)],
  ['another leaderboard', (s) => void s.lab.hof.push(rule('three'))],
  ['another score on the leaderboard', (s) => void (s.lab.hof[0].score = 9)],
  ['more rules tested', (s) => void (s.lab.stats.tested = 6000)],
  ['another equity history', (s) => void s.equity!.push([T2, 1])],
  ['another daily report', (s) => void (s.report!.trades = 3)],
  ['links to practice trades', (s) => void (s.mirror = { trades: { 1000: 'x' }, sent: {} })],
  ['something of a newer version', (s) => void (s.later = { kept: true })],
];

describe('two states with the same account, and no numbers to go by', () => {
  const times: [string, number | undefined, number | undefined][] = [
    ['the file is newer', T2, T1],
    ['the other one is newer', T1, T2],
    ['both have the same time', T1, T1],
    ['there are no times', undefined, undefined],
  ];
  it.each(changes)('%s: it waits, whatever the times say, keeps both and writes over neither', (_name, change) => {
    for (const [when, fileTime, otherTime] of times) {
      for (const other of [COPY, `${MAIN}.tmp`, `${COPY}.tmp`]) {
        for (const swapped of [false, true]) {
          clear();
          put(MAIN, whole(swapped ? change : undefined), fileTime);
          put(other, whole(swapped ? undefined : change), otherTime);
          const before = new Map(names().map((n) => [n, text(n)]));
          for (let restart = 0; restart < 2; restart++) {
            const s = open(0);
            const got = s.load();
            expect([when, other, got.from, s.held, got.problem.startsWith('It is not clear which saved account')]).toEqual([when, other, 'unclear', true, true]);
            for (let k = 0; k < 3; k++) {
              clock += 3_600_000;
              expect([s.save(whole()), s.error, s.savedAt]).toEqual([false, got.problem, 0]);
            }
            for (const [n, content] of before) {
              expect(text(n)).toBe(content);
              expect(names().some((k) => k.includes('.original-') && text(k) === content)).toBe(true);
            }
            expect(names()).toHaveLength(4);
          }
        }
      }
    }
  });

  it('nothing differs but the time: there is nothing to choose between, and it goes on', () => {
    for (const [, fileTime, otherTime] of times) {
      clear();
      put(MAIN, whole(), fileTime);
      put(COPY, whole(), otherTime);
      const s = open();
      const got = s.load();
      expect([got.from === 'unclear', autopilot(got.data)]).toEqual([false, autopilot(whole())]);
      expect(s.save(got.data as State)).toBe(true);
      for (let k = 0; k < 2; k++) expect(open().load()).toMatchObject({ from: 'file', problem: '' });
    }
  });

  it('a later account does not make up for a lesson that only the other one has', () => {
    const behind = whole((s) => void s.autopilot.lessons.push(lesson('vol:1')));
    const ahead = { ...whole(), account: traded(account(whole())) };
    for (const [a, b] of [
      [ahead, behind],
      [behind, ahead],
    ]) {
      clear();
      put(MAIN, a, T2);
      put(COPY, b, T1);
      expect(open().load().from).toBe('unclear');
    }
    // With everything else the same, the account tells which one holds all of the other.
    clear();
    put(MAIN, whole(), T1);
    put(COPY, ahead, T2);
    expect(open().load()).toMatchObject({ from: 'copy', data: { account: account(ahead) } });
  });

  it('it says what is different, also when the accounts are the same', () => {
    put(MAIN, whole(), T1);
    put(COPY, whole((s) => (s.autopilot.blacklist.push('two'), s.lab.hof.pop(), void (s.lab.stats.tested = 7))), T2);
    const { problem } = open().load();
    expect(problem).toContain('neonfx-state.json: saved 2026-11-30T10:00:00.000Z, balance 9924.01, 0 closed trades, 0 open positions, 0 waiting orders, next number 1001, 2 strategies, 1 earlier ones, 1 lessons, 1 benched for good, 2 rules on the leaderboard, 5000 tested; ');
    expect(problem).toContain('2 strategies, 1 earlier ones, 1 lessons, 2 benched for good, 1 rules on the leaderboard, 7 tested. Not the same in each: autopilot, lab. Kept as ');
  });
});

/** A run of the bot: it loads, and each step changes something and saves. */
class Run {
  readonly file: StateFile<State>;
  readonly got: LoadedState<State>;
  state: State;
  constructor(every = 3_600_000) {
    this.file = open(every);
    this.got = this.file.load();
    this.state = clone((this.got.from === 'new' ? whole() : this.got.data) as State);
  }
  save(change: Change[1] = (s) => void (s.lab.stats.tested = (s.lab.stats.tested ?? 0) + 1), minutes = 1): boolean {
    clock += minutes * 60_000;
    change(this.state as never);
    return this.file.save(clone(this.state));
  }
}
/** Keeps a file as it is now under a name that the bot does not know, and puts it back. */
const keep = (name: string, as: string) => copyFileSync(path(name), path(as));
const back = (as: string, name: string) => copyFileSync(path(as), path(name));

describe('what the numbers of the saves prove', () => {
  it.each(changes)('%s: the state that was made from the other one is used, however the clock is set', (_name, change) => {
    for (const step of [60, -60 * 24 * 400]) {
      clear();
      clock = Date.UTC(2026, 11, 1);
      const one = new Run();
      one.save();
      keep(MAIN, 'older');
      expect(one.save(change, step)).toBe(true);
      keep(MAIN, 'newer');
      const [older, newer] = [text('older'), text('newer')];

      // The newer one is the state file: it is used, and nothing has to be kept.
      back('older', COPY);
      expect(open().load()).toMatchObject({ from: 'file', problem: '', data: clone(one.state) });
      expect(names().filter((n) => n.includes('original'))).toEqual([]);

      // It is the other one, as after a backup of only the state file was put back, or a power cut.
      for (const at of [COPY, `${MAIN}.tmp`, `${COPY}.tmp`]) {
        for (const n of names()) if (n.startsWith('neonfx')) rmSync(path(n));
        back('older', MAIN);
        back('newer', at);
        for (let restart = 0; restart < 2; restart++) {
          const got = open().load();
          expect([at, got.from, got.problem.includes('is older than')]).toEqual([at, 'copy', true]);
          expect(got.data).toEqual(JSON.parse(newer));
          expect([text(MAIN), [...new Set(names().filter((n) => n.includes('.original-')).map(text))].sort()]).toEqual([older, [older, newer].sort()]);
        }
      }
    }
  });

  it.each(changes)('%s in one of two runs that went on with the same save: it waits', (_name, change) => {
    const first = new Run();
    first.save();
    keep(MAIN, 'start');
    for (const minutes of [0, 1, 600]) {
      for (const n of names()) if (n.startsWith('neonfx')) rmSync(path(n));
      back('start', MAIN);
      const one = new Run();
      expect([one.got.from, one.save()]).toEqual(['file', true]);
      keep(MAIN, 'one');
      for (const n of names()) if (n.startsWith('neonfx')) rmSync(path(n));
      back('start', MAIN);
      const two = new Run();
      for (let k = 0; k < 3; k++) two.save(k ? undefined : change, minutes);
      keep(MAIN, 'two');
      for (const [a, b] of [
        ['one', 'two'],
        ['two', 'one'],
      ]) {
        for (const at of [COPY, `${MAIN}.tmp`]) {
          for (const n of names()) if (n.startsWith('neonfx')) rmSync(path(n));
          back(a, MAIN);
          back(b, at);
          const s = new Run();
          expect([a, at, s.got.from, s.save(), text(MAIN) === text(a), text(at) === text(b)]).toEqual([a, at, 'unclear', false, true, true]);
        }
      }
    }
  });

  it('also with a later account and everything else the same, two runs that went their own way are not one', () => {
    const first = new Run();
    first.save();
    keep(MAIN, 'start');
    const nothing = () => {};
    const ends = [nothing, (s: State) => void (s.account = traded(account(s)))].map((change, k) => {
      back('start', MAIN);
      rmSync(path(COPY), { force: true });
      new Run().save(change);
      keep(MAIN, `end${k}`);
      return `end${k}`;
    });
    for (const [a, b] of [ends, [...ends].reverse()]) {
      back(a, MAIN);
      back(b, COPY);
      expect(open().load().from).toBe('unclear');
    }
  });

  it('two different states with the number of the same save prove nothing', () => {
    const one = new Run();
    one.save();
    one.save();
    const { sum: _sum, ...state } = parse(MAIN);
    keep(MAIN, 'as saved');
    // The same save, with a real checksum over other content.
    const made = new StateFile<State>(path('made.json'), stateProblem, 1e15, () => clock);
    for (const n of names()) if (n.startsWith('neonfx')) rmSync(path(n));
    back('as saved', 'neonfx-state.json');
    expect(made.save({ ...clone(state), lab: { hof: [], stats: {} } })).toBe(true);
    const other = { ...clone(state), lab: { hof: [], stats: { tested: 1 } } };
    const body = JSON.stringify(other);
    writeFileSync(path(COPY), `${body.slice(0, -1)},"sum":"${createHash('sha256').update(body).digest('hex')}"}`);
    const got = open().load();
    expect([got.from, got.problem.includes('Not the same in each: lab')]).toEqual(['unclear', true]);
  });

  it('the numbers alone are not enough: the accounts have to agree as well', () => {
    const one = new Run();
    one.save();
    keep(MAIN, 'older');
    one.save((s) => void (s.account = { ...account(s), balance: account(s).balance + 500 })); // money from nowhere
    back('older', COPY);
    expect(open().load().from).toBe('unclear');
    // Also when they say the opposite: the state that was made from the other one has the older account.
    clear();
    put(MAIN, { ...whole(), account: traded(account(whole())) });
    keep(MAIN, 'made from');
    new Run().save((s) => void (s.account = account(whole())));
    back('made from', COPY);
    expect(open().load().from).toBe('unclear');
  });

  it('a state from before saves were numbered is only known by its own content', () => {
    put(MAIN, whole(), T1);
    new Run().save();
    // It was made from that one, and not from another one without numbers.
    put(COPY, whole(), T1);
    expect(open().load().from).toBe('file');
    put(COPY, whole((s) => void s.autopilot.lessons.push(lesson('vol:1'))), T1);
    expect(open().load().from).toBe('unclear');
  });

  it('goes on after many restarts, in any order of newer and older files, without growing', () => {
    let tested = 0;
    for (let run = 0; run < 260; run++) {
      const r = new Run(run % 3 ? 0 : 3_600_000);
      expect([run, r.got.from, r.got.problem, run ? r.state.lab.stats.tested : 0]).toEqual([run, run ? 'file' : 'new', '', tested]);
      r.save((s) => void (s.lab.stats.tested = ++tested));
    }
    const line = parse(MAIN).line!;
    expect([line.length, new Set(line.map(([id]) => id)).size]).toEqual([201, 201]);
    expect(names()).toEqual([COPY, MAIN]);
  });
});

describe('over restarts, recovery and saving again', () => {
  it('the first start with a state from before saves were numbered: used, and provable from then on', () => {
    put(MAIN, whole(), T1);
    const old = text(MAIN);
    const one = new Run();
    expect([one.got.from, one.got.problem, one.save()]).toEqual(['file', '', true]);
    // The copy is still the old file. A restart in the first hour has to see that it is an earlier moment.
    expect([text(COPY), autopilot(parse(MAIN)), parse(MAIN).line!.length]).toEqual([old, autopilot(whole()), 2]);
    for (let k = 0; k < 3; k++) {
      const again = new Run();
      expect([again.got.from, again.got.problem, again.save((s) => void s.autopilot.blacklist.push(`rule ${k}`))]).toEqual(['file', '', true]);
      back(MAIN, 'now');
      expect(autopilot(parse('now')).blacklist).toHaveLength(2 + k);
      // Also when the old file is put back as the copy.
      writeFileSync(path(COPY), old);
    }
    expect(open().load().from).toBe('file');
  });

  it.each([
    ['gone', () => rmSync(path(MAIN))],
    ['cut off', () => writeFileSync(path(MAIN), text(MAIN).slice(0, -20))],
    ['an earlier moment', () => back('older', MAIN)],
  ] as [string, () => void][])('the file is %s: after the recovery everything is there, once, also after saving and restarting again', (_name, damage) => {
    const one = new Run(0);
    one.save();
    keep(MAIN, 'older');
    one.save((s) => (s.autopilot.lessons.push(lesson('vol:1')), s.autopilot.blacklist.push('two'), s.lab.hof.push(rule('three')), void (s.account = traded(account(s)))));
    const full = clone(one.state);
    damage();
    const was = names().filter((n) => n.startsWith('neonfx')).map(text);
    const two = new Run();
    expect([two.got.from, two.got.data]).toMatchObject(['copy', full]);
    expect(two.save((s) => void (s.account = traded(account(s), 7)))).toBe(true);
    for (let k = 0; k < 3; k++) {
      const again = new Run();
      expect([again.got.from, again.got.problem]).toEqual(['file', '']);
      expect([autopilot(again.state), again.state.lab.hof, account(again.state)]).toEqual([autopilot(full), full.lab.hof, traded(account(full), 7)]);
      if (k) expect(again.save(() => {})).toBe(true);
    }
    for (const w of was) expect(contents()).toContain(w);
  });

  it('a backup that was made while the bot saved has files of different moments, and the newest is used', () => {
    const one = new Run(0);
    for (let k = 0; k < 3; k++) one.save();
    keep(MAIN, 'main first'); // the file was read, then the bot saved again, and then the copy was read
    one.save((s) => void s.autopilot.lessons.push(lesson('vol:1')));
    for (const [main, copy, from] of [
      ['main first', COPY, 'copy'],
      [COPY, 'main first', 'file'],
    ]) {
      const [a, b] = [text(main), text(copy)];
      for (const n of names()) if (n.startsWith('neonfx')) rmSync(path(n));
      writeFileSync(path(MAIN), a);
      writeFileSync(path(COPY), b);
      const got = open().load();
      expect([got.from, autopilot(got.data).lessons.length]).toEqual([from, 2]);
      writeFileSync(path(COPY), from === 'copy' ? b : a);
    }
  });

  it('two files with the same content from different runs: goes on, and still can after a save that could not renew the copy', () => {
    put(MAIN, whole(), T1);
    keep(MAIN, 'start');
    for (const name of ['one', 'two']) {
      for (const n of names()) if (n.startsWith('neonfx')) rmSync(path(n));
      back('start', MAIN);
      new Run().save(() => {});
      keep(MAIN, name);
    }
    for (const n of names()) if (n.startsWith('neonfx')) rmSync(path(n));
    back('two', MAIN);
    back('one', COPY);
    back('one', `${COPY}.tmp`);
    expect(text('one')).not.toBe(text('two'));
    const s = new Run();
    expect(s.got.from).toBe('file');
    // As if the copy had not been renewed at the start.
    back('one', COPY);
    expect(s.save()).toBe(true);
    for (let k = 0; k < 2; k++) {
      back('one', COPY);
      expect(open().load()).toMatchObject({ from: 'file', problem: '' });
    }
  });
});

describe('a state that was changed outside the bot, or of which a part is damaged', () => {
  const saved = (trades = 0) => {
    clear();
    const one = new Run(0);
    one.save();
    for (let k = 0; k < trades; k++) one.save((s) => void (s.account = traded(account(s))));
    return one;
  };
  /** Ways to change a saved file that leave its account as it was. */
  const edits: [string, (s: string) => string, RegExp][] = [
    ['a benched rule was taken out', (s) => s.replace('"blacklist":["old"]', '"blacklist":[]'), /it was changed after the bot saved it/],
    ['one digit is another one', (s) => s.replace('"tested":500', '"tested":900'), /it was changed after the bot saved it/],
    ['a space was added', (s) => s.replace('"version":1', '"version": 1'), /it was changed after the bot saved it/],
    ['a line was added at the end', (s) => `${s}\n`, /it was changed after the bot saved it/],
    ['the checksum is gone', (s) => s.replace(/,"sum":"\w+"/, ''), /it was changed after the bot saved it/],
    ['the checksum is another one', (s) => s.replace(/"sum":"\w+"/, `"sum":"${'0'.repeat(64)}"`), /it was changed after the bot saved it/],
    ['the numbers are gone', (s) => s.replace(/"line":\[\[.+?\]\],/, ''), /it was changed after the bot saved it/],
    ['the numbers are others', (s) => s.replace(/"line":\[\["(\w+)",\d+/, '"line":[["$1",999999'), /it was changed after the bot saved it/],
  ];
  it.each(edits)('%s: it is never used, and never replaced without a newer account', (_name, edit, why) => {
    for (const at of [MAIN, COPY]) {
      saved();
      const changed = edit(text(MAIN));
      expect(changed).not.toBe(text(MAIN));
      writeFileSync(path(at), changed);
      const good = at === MAIN ? COPY : MAIN;
      const before = [text(MAIN), text(COPY)];
      for (let k = 0; k < 2; k++) {
        // Both have the same account, so the changed one may be newer.
        const s = new Run();
        expect([at, s.got.from, s.save(() => {}), [text(MAIN), text(COPY)]]).toEqual([at, 'unclear', false, before]);
        expect(s.got.problem).toMatch(why);
        expect(s.got.problem).toContain('but the account in it is valid: balance 9924.01');
        expect(contents().filter((c) => c === changed)).toHaveLength(2);
        expect(JSON.stringify(s.got.data)).toBe(text(good));
      }
      // Without the good one there is no new start either.
      rmSync(path(good));
      const alone = new Run();
      expect([alone.got.from, alone.got.data, alone.save(() => {}), text(at)]).toEqual(['unclear', {}, false, changed]);
    }
  });

  it('one with an older account than a good file is kept, and the good file is used', () => {
    for (const at of [MAIN, COPY, `${MAIN}.tmp`]) {
      saved();
      const changed = edits[0][1](text(MAIN));
      const one = new Run(0);
      one.save((s) => void (s.account = traded(account(s))));
      writeFileSync(path(at), changed);
      for (let k = 0; k < 2; k++) {
        const s = new Run();
        expect([at, s.got.from, account(s.got.data).history.length, s.got.problem.includes('it was changed after the bot saved it')]).toEqual([at, at === MAIN ? 'copy' : 'file', 1, at === COPY && k ? false : true]);
        expect(contents()).toContain(changed);
      }
    }
  });

  it('one that is older, but of a run that went its own way: it waits, also when the other one has a later account', () => {
    for (const at of [MAIN, COPY, `${MAIN}.tmp`]) {
      saved();
      keep(MAIN, 'start');
      rmSync(path(COPY));
      new Run().save((s) => void s.autopilot.lessons.push(lesson('vol:1')));
      const other = text(MAIN).replace('"tested":500', '"tested":900');
      for (const n of [MAIN, COPY]) rmSync(path(n));
      back('start', MAIN);
      new Run(0).save((s) => void (s.account = traded(account(s))));
      writeFileSync(path(at), other);
      const s = new Run();
      expect([at, s.got.from, s.got.problem.includes('it was changed after the bot saved it'), s.save(() => {}), text(at)]).toEqual([at, 'unclear', true, false, other]);
    }
  });

  it('one whose numbers and checksum its owner has taken out is used when it is the only one', () => {
    saved();
    const edited = edits[0][1](text(MAIN)).replace(/,"line":.+$/, '}');
    expect(edited.endsWith('}')).toBe(true);
    writeFileSync(path(MAIN), edited);
    expect(open().load().from).toBe('unclear'); // the copy says something else
    rmSync(path(COPY));
    const s = new Run();
    expect([s.got.from, autopilot(s.got.data).blacklist, s.save()]).toEqual(['file', [], true]);
    expect(open().load().from).toBe('file');
  });

  /** Each part as it must never be used: what was in it would be forgotten. */
  const parts: [string, Change[1], string][] = [
    ['no strategies at all', (s) => void delete (s as Partial<State>).autopilot, 'strategies'],
    ['no leaderboard at all', (s) => void delete (s as Partial<State>).lab, 'leaderboard'],
    ['another version', (s) => void (s.version = 2 as 1), 'not saved by this version'],
    ['strategies that are not a list', (s) => void (s.autopilot.deployments = {} as never), 'strategies'],
    ['a strategy that is empty', (s) => void (s.autopilot.deployments[0] = null as never), 'strategies'],
    ['a strategy without a rule', (s) => void (s.autopilot.deployments[0].genome = null as never), 'strategies'],
    ['a strategy with an unknown status', (s) => void (s.autopilot.deployments[0].status = 'x' as never), 'strategies'],
    ['a strategy with a broken paper record', (s) => void (s.autopilot.deployments[0].live.consecLoss = null as never), 'strategies'],
    ['a strategy with a broken record of its stage', (s) => void (s.autopilot.deployments[0].stage = {} as never), 'strategies'],
    ['a strategy with a broken basis', (s) => void (s.autopilot.deployments[0].basis = { settings: 'x', valMeanR: 1 } as never), 'strategies'],
    ['an earlier strategy that is broken', (s) => void (s.autopilot.retired[0] = {} as never), 'strategies'],
    ['earlier strategies that are not a list', (s) => void (s.autopilot.retired = null as never), 'strategies'],
    ['lessons that are not a list', (s) => void (s.autopilot.lessons = 'x' as never), 'strategies'],
    ['a lesson without a condition', (s) => void delete (s.autopilot.lessons[0] as Partial<Lesson>).key, 'strategies'],
    ['a lesson with an unknown condition', (s) => void (s.autopilot.lessons[0].key.f = 'x' as never), 'strategies'],
    ['a lesson with an unknown status', (s) => void (s.autopilot.lessons[0].status = 'x' as never), 'strategies'],
    ['a lesson without a date', (s) => void (s.autopilot.lessons[0].createdAt = null as never), 'strategies'],
    ['benched rules that are not a list', (s) => void (s.autopilot.blacklist = {} as never), 'strategies'],
    ['a benched rule that is not a name', (s) => void (s.autopilot.blacklist[0] = 5 as never), 'strategies'],
    ['owners that are a list', (s) => void (s.autopilot.owned = [] as never), 'strategies'],
    ['an owner that is empty', (s) => void (s.autopilot.owned['1'] = null as never), 'strategies'],
    ['settings that are not there', (s) => void (s.autopilot.config = null as never), 'strategies'],
    ['a journal that is not a list', (s) => void (s.autopilot.journal = {} as never), 'strategies'],
    ['a journal entry without a result', (s) => void (s.autopilot.journal[0] = { ctx: {} } as never), 'strategies'],
    ['notes that are a list', (s) => void (s.autopilot.notes = [] as never), 'strategies'],
    ['a last bar that is not a time', (s) => void (s.autopilot.lastBar['EURUSD:H1'] = 'x' as never), 'strategies'],
    ['counters that went wrong', (s) => void (s.autopilot.counters.orders = null as never), 'strategies'],
    ['a last swap that is not a time', (s) => void (s.autopilot.lastSwap = 'x' as never), 'strategies'],
    ['a leaderboard that is not a list', (s) => void (s.lab.hof = {} as never), 'leaderboard'],
    ['a rule without a name on the leaderboard', (s) => void delete (s.lab.hof[0] as Partial<Evaluation>).id, 'leaderboard'],
    ['an empty rule on the leaderboard', (s) => void (s.lab.hof[0].genome = null as never), 'leaderboard'],
    ['no counts of the lab', (s) => void (s.lab.stats = null as never), 'leaderboard'],
    ['an equity history that is not a list', (s) => void (s.equity = {} as never), 'equity'],
    ['a daily report that is not one', (s) => void (s.report = 5 as never), 'report'],
    ['links to practice trades that are not there', (s) => void (s.mirror = { trades: null } as never), 'links'],
  ];
  it('has nothing against complete states, also of versions that did not keep everything yet', () => {
    expect(stateProblem(whole())).toBe('');
    for (const [, change] of changes) expect(stateProblem(whole(change))).toBe('');
    const older = whole((s) => {
      for (const part of ['equity', 'report', 'mirror'] as const) delete s[part];
      for (const part of ['retired', 'owned', 'notes', 'lessons', 'lastBar', 'blacklist', 'lastSwap'] as const) delete (s.autopilot as Partial<AutopilotState>)[part];
      for (const d of s.autopilot.deployments) delete (d as Partial<Deployment>).stage;
    });
    expect(stateProblem(older)).toBe('');
  });

  it.each(parts)('%s: not used, not replaced by something empty, and never saved', (_name, change, why) => {
    const broken = whole(change);
    expect(stateProblem(broken)).toContain(why);
    for (const [at, other] of [
      [MAIN, COPY],
      [COPY, MAIN],
    ]) {
      clear();
      put(at, broken, T2);
      const alone = new Run();
      expect([alone.got.from, alone.got.data, alone.save(() => {}), names().length]).toEqual(['unclear', {}, false, 2]);
      expect(alone.got.problem).toContain(why);
      put(other, whole(), T1);
      const both = new Run();
      expect([both.got.from, both.got.data, both.save()]).toMatchObject(['unclear', whole(), false]);
      expect(parse(at)).toEqual({ ...broken, savedAt: T2 });
      // Only with a later account it is sure that the good one is the newest.
      put(other, { ...whole(), account: traded(account(whole())) }, T1);
      const later = new Run();
      expect([later.got.from, account(later.got.data).history.length]).toEqual([other === MAIN ? 'file' : 'copy', 1]);
      expect(contents().filter((c) => JSON.stringify(JSON.parse(c)) === JSON.stringify({ ...broken, savedAt: T2 })).length).toBeGreaterThan(0);
    }
    clear();
    const good = new Run();
    good.save();
    const before = text(MAIN);
    expect([good.save(change), good.file.error.includes(why), text(MAIN)]).toEqual([false, true, before]);
  });
});

describe('a state file that something else changes while the bot runs', () => {
  /** A running bot that has saved, and has something that it has not saved yet. */
  function running(): Run {
    const r = new Run();
    r.save();
    keep(MAIN, 'older');
    r.save((s) => void s.autopilot.lessons.push(lesson('vol:1')));
    expect([r.file.changed(), r.file.held]).toEqual([false, false]);
    r.state.autopilot = { ...autopilot(r.state), blacklist: ['old', 'not saved yet'] };
    return r;
  }
  const unsaved = (n: string) => autopilot(parse(n)).blacklist.includes('not saved yet');
  /** What this bot keeps of its own: the files with a name for that. */
  const own = () => names().filter((n) => /^neonfx-state\.unsaved-[0-9a-f]{12}\.json$/.test(n));

  it('an older backup: nothing is written over it, and the next start goes on with everything', () => {
    const r = running();
    back('older', MAIN);
    expect(r.file.changed()).toBe(true);
    for (let k = 0; k < 4; k++) {
      expect([r.save(() => {}, 61), r.file.held, r.file.lost, text(MAIN), own().length, unsaved(own()[0])]).toEqual([false, true, false, text('older'), 1, true]);
    }
    expect(r.file.error).toMatch(/^neonfx-state\.json was changed by something else while the bot was running, so nothing is traded or saved\. neonfx-state\.json: saved .+; neonfx-state\.good\.json: saved .+; neonfx-state\.unsaved-\w{12}\.json: saved .+\. Not the same in each: autopilot\. Kept as .+\. Stop the bot, move each file/);
    const mine = text(own()[0]);
    expect(names().filter((n) => n.includes('.original-')).map(text)).toEqual(expect.arrayContaining([mine, text('older')]));
    // It was made from the backup, so nothing is lost with it. The backup is still kept.
    const again = new Run();
    expect([again.got.from, again.got.problem.includes('Restored from neonfx-state.unsaved-')]).toEqual(['copy', true]);
    expect([autopilot(again.got.data).blacklist, again.save(), own()]).toEqual([['old', 'not saved yet'], true, []]);
    expect(contents()).toEqual(expect.arrayContaining([mine, text('older')]));
    expect(open().load()).toMatchObject({ from: 'file', problem: '' });
  });

  it.each([
    ['another state', () => put(MAIN, whole((s) => void (s.lab.stats.tested = 1)), T2)],
    ['one that can\'t be used', () => writeFileSync(path(MAIN), '{"version":1,"acc')],
    ['an empty file', () => writeFileSync(path(MAIN), '')],
    ['the same state, with one change', () => writeFileSync(path(MAIN), text(MAIN).replace('"blacklist":["old"]', '"blacklist":[]'))],
  ] as [string, () => void][])('%s: both are kept, and nothing is saved or written over', (_name, change) => {
    const r = running();
    change();
    const theirs = text(MAIN);
    expect([r.file.changed(), r.save(() => {}), r.save(), r.file.held, r.file.savedAt]).toEqual([true, false, false, true, clock - 2 * 60_000]);
    expect([text(MAIN), own().map(unsaved)]).toEqual([theirs, [true]]);
    expect(contents().filter((c) => c === theirs).length).toBeGreaterThan(1);
    // A restart does not end it, unless what was written says nothing.
    for (let k = 0; k < 2; k++) expect(new Run().got.from).toBe(theirs.length < 20 ? 'copy' : 'unclear');
    if (theirs.length < 20) return;
    // It ends when its owner has chosen, whichever it is.
    const mine = text(own()[0]);
    for (const choice of [own()[0], MAIN]) {
      for (const n of [MAIN, COPY, ...own()]) if (n !== choice) rmSync(path(n), { force: true });
      const next = new Run();
      if (choice !== MAIN) expect([next.got.from, unsaved(COPY), next.save(() => {}), open().load().from]).toEqual(['copy', true, true, 'file']);
      else expect([next.got.from, text(MAIN)]).toEqual([theirs.includes('"line"') ? 'unclear' : 'file', theirs]);
      expect(contents()).toContain(mine);
      for (const n of [COPY, ...own()]) rmSync(path(n), { force: true });
      writeFileSync(path(MAIN), theirs);
    }
  });

  it('what was not saved yet is compared until it is in the state that is used, and stays kept', () => {
    const r = running();
    const mine = text(MAIN);
    back('older', MAIN);
    r.save(() => {});
    const unsavedText = text(own()[0]);
    // Its owner puts the last save of this bot back. That is still older than what was not saved yet.
    writeFileSync(path(MAIN), mine);
    expect(new Run().got.from).toBe('copy');
    // A start that finds it in the state file does not look at it again.
    writeFileSync(path(MAIN), unsavedText);
    const again = new Run();
    expect([again.got.from, again.save(), open().load().from]).toEqual(['file', true, 'file']);
    const name = 'neonfx-state.unsaved-0123456789ab.json';
    const keptOf = () => names().filter((n) => n.startsWith('neonfx-state.unsaved-0123456789ab.original-') && text(n) === mine).length;
    // Also when it is a copy that holds it. It stays where it is until that state has been saved.
    for (const from of ['file', 'copy']) {
      for (const n of names()) if (n.startsWith('neonfx-state.unsaved-0123456789ab')) rmSync(path(n));
      writeFileSync(path(name), mine);
      if (from === 'copy') rmSync(path(MAIN));
      for (let k = 0; k < 2; k++) expect([open().load().from, own()]).toEqual([from, [name]]);
      const next = new Run();
      expect([next.got.from, next.save(), own(), keptOf(), open().load().from]).toEqual([from, true, [], 1, 'file']);
    }
    expect(contents()).toContain(unsavedText);
  });

  it('a file that is gone is written again', () => {
    const r = running();
    rmSync(path(MAIN));
    expect([r.file.changed(), r.save(), r.file.held, unsaved(MAIN)]).toEqual([false, true, false, true]);
  });

  it('a file that can\'t be read is not written over, and is tried again', () => {
    const r = running();
    renameSync(path(MAIN), path('away'));
    mkdirSync(path(MAIN));
    expect([r.file.changed(), r.save(), r.file.held, r.file.error.includes('EISDIR')]).toEqual([false, false, false, true]);
    rmdirSync(path(MAIN));
    renameSync(path('away'), path(MAIN));
    expect([r.save(), r.file.error, unsaved(MAIN)]).toEqual([true, '', true]);
  });

  it('another copy is kept and not renewed, and the bot waits', () => {
    const r = running();
    const theirs = JSON.stringify(whole((s) => void (s.lab.stats.tested = 1)));
    writeFileSync(path(COPY), theirs);
    for (let k = 0; k < 2; k++) expect([r.file.changed(), r.save(undefined, 61), r.file.held, text(COPY)]).toEqual([true, false, true, theirs]);
    expect(names().filter((n) => n.includes('good.original-')).map(text)).toEqual([theirs]);
    expect(new Run().got.from).toBe('unclear');
  });

  it('when its own state can\'t be kept it still waits, says why and tries again', () => {
    const r = running();
    back('older', MAIN);
    disk.full = true;
    for (let k = 0; k < 3; k++) {
      expect([r.save(() => {}), r.file.held, r.file.lost, text(MAIN), own()]).toEqual([false, true, true, text('older'), []]);
      expect(r.file.error).toMatch(/^neonfx-state\.json was changed by something else .+ What this bot had not saved yet could not be kept either: ENOSPC/);
    }
    // It is not saved either when the other file is gone by then.
    const theirs = text(MAIN);
    unlinkSync(path(MAIN));
    expect([r.save(() => {}), existsSync(path(MAIN)), own()]).toEqual([false, false, []]);
    disk.full = false;
    writeFileSync(path(MAIN), theirs);
    expect([r.save(() => {}), r.file.held, r.file.lost, text(MAIN), own().map(unsaved)]).toEqual([false, true, false, theirs, [true]]);
    const { error } = r.file;
    expect([error.includes('Stop the bot, move each file'), r.save(), r.file.error, own().length]).toEqual([true, false, error, 1]);
  });

  it('two bots on one folder: one stops at once, the other at its next look, and nothing that either of them saved is lost', () => {
    for (const order of ['ab', 'abab', 'aabb', 'abba', 'baab']) {
      clear();
      put(MAIN, whole(), T1);
      const bots = { a: new Run(0), b: new Run(0) };
      const facts: string[] = [];
      for (const [k, name] of [...order].entries()) {
        const bot = bots[name as 'a' | 'b'];
        const fact = `${name}${k}`;
        // Also what could not be saved any more is a fact, as long as that bot still traded.
        if (!bot.file.held) facts.push(fact);
        bot.save((s) => void (bot.file.held || s.autopilot.blacklist.push(fact)));
      }
      expect([order, bots.a.file.held || bots.b.file.held]).toEqual([order, true]);
      // What the first one could not save any more is there now, and is not in the state of the other one.
      for (const bot of Object.values(bots)) expect([order, bot.file.held || bot.file.changed(), bot.save(() => {}), bot.file.held]).toEqual([order, true, false, true]);
      const there = contents().join();
      for (const f of facts) expect([order, f, there.includes(`"${f}"`)]).toEqual([order, f, true]);
      const next = new Run();
      expect([order, next.got.from, next.save()]).toEqual([order, 'unclear', false]);
    }
  });
});

describe('a lock that another bot makes while this one claims the folder', () => {
  const locks = () => names().filter((n) => n.includes('.lock-'));
  const claim = () => new StateFile<State>(path(MAIN), stateProblem, 3_600_000, () => clock, stateSummary, { wait: 0, beat: 0 });

  it('a newer lock is never removed: the bot that made it uses the folder, and this one waits from its first look on', () => {
    put(MAIN, whole(), T1);
    const main = text(MAIN);
    writeFileSync(path('neonfx-state.lock-1'), ''); // of a bot that stopped without giving it back
    // Right while this bot writes its own lock, another one takes the number after it.
    disk.before = (step, file) => {
      if (step === 'write' && /^\d+$/.test(file) && !existsSync(path('neonfx-state.lock-3'))) writeFileSync(path('neonfx-state.lock-3'), '');
    };
    const s = claim();
    const got = s.load();
    disk.before = null;
    // Already the renewal of the copy at the start sees it.
    expect([got.from, s.held, locks()]).toEqual(['unclear', true, ['neonfx-state.lock-2', 'neonfx-state.lock-3']]);
    expect(got.problem).toMatch(/^Another bot has taken over this data folder \(neonfx-state\.lock-3 is newer than neonfx-state\.lock-2 of this bot\), so nothing is traded or saved/);
    const before = contents();
    expect([s.save(whole()), s.held, locks()]).toEqual([false, true, ['neonfx-state.lock-2', 'neonfx-state.lock-3']]);
    // It wrote over nothing.
    for (const c of before) expect(contents()).toContain(c);
    expect(text(MAIN)).toBe(main);
  });
});

describe('another bot that takes over in the last moments of a save', () => {
  const locks = () => names().filter((n) => n.includes('.lock-'));
  const claim = () => new StateFile<State>(path(MAIN), stateProblem, 3_600_000, () => clock, stateSummary, { wait: 0, beat: 0 });
  const TAKEN = /^Another bot has taken over this data folder \(neonfx-state\.lock-2 is newer than neonfx-state\.lock-1 of this bot\), so nothing is traded or saved/;
  /** A bot that has saved once, and the state it saves next. */
  function running() {
    put(MAIN, whole(), T1);
    const s = claim();
    expect(s.load().from).toBe('file');
    expect(s.save(whole((x) => void (x.account = traded(x.account))))).toBe(true);
    clock += 60_000;
    const next = whole((x) => void (x.account = traded(traded(x.account), 20)));
    return { s, next, saved: s.savedAt, main: text(MAIN), copy: text(COPY) };
  }

  it('right after its last look at the files, before the state file is replaced: it writes nothing over it, and stops at once', () => {
    const { s, next, saved, main, copy } = running();
    // The last look reads the state file last. Right after that, another bot takes the folder.
    let armed = false;
    disk.before = (step, file) => {
      if (step === 'write' && file.startsWith(path(`${MAIN}.`))) armed = true;
    };
    disk.read = (file) => {
      if (!armed || file !== path(MAIN)) return;
      [disk.before, disk.read] = [null, null];
      writeFileSync(path('neonfx-state.lock-2'), '');
    };
    expect([s.save(next), s.held, s.savedAt]).toEqual([false, true, saved]);
    expect(s.error).toMatch(TAKEN);
    expect([text(MAIN), text(COPY), locks()]).toEqual([main, copy, ['neonfx-state.lock-1', 'neonfx-state.lock-2']]);
    // What it had not saved yet is kept under a name of its own, and nothing else is written.
    const unsaved = names().filter((n) => /^neonfx-state\.unsaved-[0-9a-f]{12}\.json$/.test(n));
    expect(unsaved.map((n) => account(parse(n)).balance)).toEqual([account(next).balance]);
    expect(names().filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('right before the rename, the one step that no look can come right before: it stops at once, and never says that it saved', () => {
    const { s, next, saved } = running();
    disk.before = (step, file) => {
      if (step !== 'rename' || file !== path(MAIN)) return;
      disk.before = null;
      writeFileSync(path('neonfx-state.lock-2'), '');
    };
    expect([s.save(next), s.held, s.savedAt]).toEqual([false, true, saved]);
    expect(s.error).toMatch(TAKEN);
    expect(s.save(next)).toBe(false);
    // The rename itself went through, so that state is in the file: the next bot goes on with it.
    expect(account(parse(MAIN)).balance).toBe(account(next).balance);
    const after = claim();
    expect([after.load().from, after.held, account(parse(MAIN)).balance]).toEqual(['file', false, account(next).balance]);
  });

  it('a real second bot that starts in that moment goes on with what this bot was writing: nothing is lost, and nothing is written over twice', () => {
    const { s, next, saved } = running();
    const other: { bot?: StateFile<State>; got?: LoadedState<State> } = {};
    disk.before = (step, file) => {
      if (step !== 'rename' || file !== path(MAIN)) return;
      disk.before = null;
      other.bot = claim();
      other.got = other.bot.load();
    };
    expect([s.save(next), s.held, s.savedAt]).toEqual([false, true, saved]);
    expect(s.error).toMatch(TAKEN);
    // The second bot found the write of the first one, and went on with it.
    const [second, got] = [other.bot!, other.got!];
    expect([got.from, account(got.data as State).balance, second.held]).toEqual(['copy', account(next).balance, false]);
    const own = text(MAIN);
    // The first one writes nothing any more; the second one saves as usual.
    expect(s.save(next)).toBe(false);
    expect(text(MAIN)).toBe(own);
    clock += 60_000;
    const later = whole((x) => void (x.account = traded(traded(traded(x.account), 20), 30)));
    expect(second.save(later)).toBe(true);
    second.release();
    const third = claim();
    expect([third.load().from, third.held, account(parse(MAIN)).balance]).toEqual(['file', false, account(later).balance]);
  });

  it('a folder that can no longer be listed: after a while it waits, says that it is the folder, keeps what it had not saved, and says so', () => {
    const { s, next, main, copy } = running();
    chmodSync(dir, 0o300); // files can still be read and written, but the folder can't be listed
    try {
      const looks = Array.from({ length: 10 }, () => s.changed());
      expect(looks).toEqual([...Array(9).fill(false), true]);
      // Not done yet: the files that are there could not be looked at, so it tries again with the next save.
      expect([s.save(next), s.held, s.lost]).toEqual([false, true, true]);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(s.error).toMatch(/^The data folder can't be read any more, so nothing is traded or saved\. What this bot had not saved yet is kept, but not everything else could be looked at and kept: EACCES/);
    expect([text(MAIN), text(COPY)]).toEqual([main, copy]);
    const unsaved = names().filter((n) => /^neonfx-state\.unsaved-[0-9a-f]{12}\.json$/.test(n));
    expect(unsaved.map((n) => account(parse(n)).balance)).toEqual([account(next).balance]);
  });
});

describe('a folder that does not answer when the bot checks that it still owns it', () => {
  const locks = () => names().filter((n) => n.includes('.lock-'));
  const claim = () => new StateFile<State>(path(MAIN), stateProblem, 3_600_000, () => clock, stateSummary, { wait: 0, beat: 0 });
  /** The folder can't be listed until `ok` is called again. */
  const eio = () => {
    const e = new Error('EIO: i/o error, scandir') as NodeJS.ErrnoException;
    e.code = 'EIO';
    return e;
  };
  const silent = () => {
    disk.list = (folder) => {
      if (folder === dir) throw eio();
    };
  };
  const ok = () => void (disk.list = null);
  function running() {
    put(MAIN, whole(), T1);
    const s = claim();
    expect(s.load().from).toBe('file');
    expect(s.save(whole((x) => void (x.account = traded(x.account))))).toBe(true);
    clock += 60_000;
    const next = whole((x) => void (x.account = traded(traded(x.account), 20)));
    return { s, next, saved: s.savedAt, main: text(MAIN), copy: text(COPY) };
  }

  for (const code of ['EACCES', 'EIO'] as const) {
    it(`already when it starts (${code}): the bot refuses, says why, takes no lock, and writes, moves or removes nothing`, () => {
      put(MAIN, whole(), T1);
      put(COPY, whole(), T1);
      writeFileSync(path('neonfx.log'), 'a line of the bot that uses this folder\n');
      writeFileSync(path('neonfx-token.txt'), 'a token\n');
      /** Everything a write could change, of every file. */
      const files = () => names().map((n) => [n, statSync(path(n)).ino, statSync(path(n)).size, statSync(path(n)).mtimeMs, text(n)]);
      const before = files();
      const seen: string[] = [];
      disk.names = (op, f) => void (op !== 'open' && seen.push(`${op} ${f}`));
      disk.before = (step, f) => void seen.push(`${step} ${f}`);
      disk.list = (folder) => {
        if (folder !== dir) return;
        const e = new Error(`${code}: the folder can't be listed, scandir`) as NodeJS.ErrnoException;
        e.code = code;
        throw e;
      };
      const s = claim();
      const got = s.load();
      ok();
      expect(got.problem).toMatch(new RegExp(`^This bot can't check whether another bot uses this data folder \\(${code}: .*\\), so it does nothing: it does not trade, it does not save and it writes over nothing`));
      expect([s.refused, s.held, s.mayWrite(), s.save(whole((x) => void (x.account = traded(x.account)))), s.changed()]).toEqual([true, true, 'no', false, false]);
      s.beat();
      s.release();
      Object.assign(disk, { names: null, before: null });
      expect([seen, locks(), files()]).toEqual([[], [], before]);
    });
  }

  it('before a save: nothing is written, nothing counts as saved, and nothing may be done until it is known again', () => {
    const { s, next, saved, main, copy } = running();
    silent();
    expect([s.changed(), s.doubt !== '', s.held]).toEqual([false, true, false]);
    expect([s.save(next), s.savedAt, s.held]).toEqual([false, saved, false]);
    expect(s.error).toMatch(/^This bot can't check that it still owns the data folder, so nothing is saved now: EIO/);
    ok();
    expect([text(MAIN), text(COPY), names().filter((n) => n.endsWith('.tmp'))]).toEqual([main, copy, []]);
  });

  it('right after the last look, before the rename: nothing is written over, and nothing counts as saved', () => {
    const { s, next, saved, main, copy } = running();
    let armed = false;
    disk.before = (step, file) => {
      if (step === 'write' && file.startsWith(path(`${MAIN}.`))) armed = true;
    };
    disk.read = (file) => {
      if (!armed || file !== path(MAIN)) return;
      [disk.before, disk.read] = [null, null];
      silent(); // the last look has just listed the folder; the next one gets no answer
    };
    expect([s.save(next), s.savedAt, s.held, s.doubt !== '']).toEqual([false, saved, false, true]);
    expect(s.error).toMatch(/^This bot can't check that it still owns the data folder, so nothing is saved now: EIO/);
    ok();
    expect([text(MAIN), text(COPY)]).toEqual([main, copy]);
  });

  it('right after the rename: the state is in the file, but it does not count as saved, and nothing may be done until it is known again', () => {
    const { s, next, saved } = running();
    disk.before = (step, file) => {
      if (step !== 'rename' || file !== path(MAIN)) return;
      disk.before = null;
      silent(); // from the next look on
    };
    expect([s.save(next), s.savedAt, s.held, s.doubt !== '']).toEqual([false, saved, false, true]);
    expect(s.error).toMatch(/^The state is written, but this bot can't check that it still owns the data folder, so it does not count as saved: EIO/);
    ok();
    expect(account(parse(MAIN)).balance).toBe(account(next).balance);
  });

  it('a second bot that takes over while the folder does not answer: once it answers, this bot waits, and writes nothing over', () => {
    const { s, next, main, copy } = running();
    silent();
    expect(s.save(next)).toBe(false);
    writeFileSync(path('neonfx-state.lock-2'), ''); // the other bot
    ok();
    expect([s.changed(), s.doubt]).toEqual([true, '']);
    expect([s.save(next), s.held]).toEqual([false, true]);
    expect(s.error).toMatch(/^Another bot has taken over this data folder \(neonfx-state\.lock-2 is newer than neonfx-state\.lock-1 of this bot\), so nothing is traded or saved/);
    expect([text(MAIN), text(COPY), locks()]).toEqual([main, copy, ['neonfx-state.lock-1', 'neonfx-state.lock-2']]);
  });

  it('a second bot that takes over right after the rename, while the folder does not answer: this bot never says it saved, and waits once it answers', () => {
    const { s, next, saved } = running();
    disk.before = (step, file) => {
      if (step !== 'rename' || file !== path(MAIN)) return;
      disk.before = null;
      writeFileSync(path('neonfx-state.lock-2'), '');
      silent();
    };
    expect([s.save(next), s.savedAt, s.held]).toEqual([false, saved, false]);
    ok();
    expect(s.changed()).toBe(true);
    expect([s.save(next), s.held]).toEqual([false, true]);
    expect(s.error).toMatch(/^Another bot has taken over this data folder/);
    // What this bot wrote is in the file, and its last attempt is kept as `unsaved`: the next bot
    // goes on with that newest one, says so, and nothing is lost.
    const after = claim();
    const got = after.load();
    expect([got.from, after.held, account(got.data as State).balance, account(parse(MAIN)).balance]).toEqual(['copy', false, account(next).balance, account(next).balance]);
  });

  it('a read error that passes: the bot is the owner again, goes on, and saves as usual', () => {
    const { s, next } = running();
    silent();
    expect([s.changed(), s.changed(), s.save(next), s.doubt !== '']).toEqual([false, false, false, true]);
    ok();
    expect([s.changed(), s.doubt, s.held]).toEqual([false, '', false]);
    expect(s.save(next)).toBe(true);
    expect([s.error, account(parse(MAIN)).balance, s.savedAt]).toEqual(['', account(next).balance, clock]);
  });

  describe('the locks of other runs', () => {
    const fails = (code: string) => (f: string) => {
      if (f.endsWith('neonfx-state.lock-1')) throw Object.assign(new Error(`${code}: i/o error, stat '${f}'`), { code });
    };

    it('a lock that can not be looked at when a bot starts is not taken for gone: the new bot does nothing, and the bot that has the folder goes on', () => {
      const { s, next } = running();
      for (const code of ['EIO', 'EACCES']) {
        disk.stat = fails(code);
        const other = claim();
        const got = other.load();
        expect([got.from, other.held, other.refused, locks()]).toEqual(['unclear', true, true, ['neonfx-state.lock-1']]);
        expect(other.error).toMatch(new RegExp(`^This bot can't check whether another bot uses this data folder \\(neonfx-state\\.lock-1: ${code}`));
        expect([other.save(next), other.mayWrite()]).toEqual([false, 'no']);
        disk.stat = null;
        // The bot that has the folder goes on as before.
        clock += 1_000;
        expect([s.changed(), s.held, s.save(next), s.error]).toEqual([false, false, true, '']);
      }
    });

    it('a lock that is gone by the time it is looked at (ENOENT) is gone: the next bot takes the next number', () => {
      running();
      disk.stat = fails('ENOENT');
      const next = claim();
      expect([next.load().from, next.held, next.refused, locks()]).toEqual(['file', false, false, ['neonfx-state.lock-2']]);
    });

    it('a lock that was removed by hand and made again by another run with the same number: the first bot sees it is not its own, stops, and writes over nothing', () => {
      const { s, next } = running();
      rmSync(path('neonfx-state.lock-1')); // by hand, while the first one runs
      const other = claim();
      expect([other.load().from, other.held, locks()]).toEqual(['file', false, ['neonfx-state.lock-1']]);
      clock += 1_000;
      const theirs = whole((x) => void (x.account = traded(traded(x.account), 40)));
      expect(other.save(theirs)).toBe(true);
      const main = text(MAIN);
      // The first one: the lock has its name, but it is not its own.
      expect([s.changed(), s.save(next), s.held, s.displaced, s.mayWrite()]).toEqual([true, false, true, true, 'no']);
      expect(s.error).toMatch(/^The lock of this bot \(neonfx-state\.lock-1\) was made again by another run: another bot uses this data folder/);
      expect(text(MAIN)).toBe(main);
      // Its heartbeat does not touch the lock of the other one either.
      const mark = statSync(path('neonfx-state.lock-1')).mtimeMs;
      s.beat();
      expect(statSync(path('neonfx-state.lock-1')).mtimeMs).toBe(mark);
      // When it stops, it gives back nothing that is not its own.
      s.release();
      expect(locks()).toEqual(['neonfx-state.lock-1']);
      // What it had not saved yet is kept under a name of its own, so the other one stops as well
      // (as for any takeover): the owner decides, and nothing of either is lost.
      expect(names().filter((n) => /^neonfx-state\.unsaved-[0-9a-f]{12}\.json$/.test(n))).toHaveLength(1);
      clock += 1_000;
      expect([other.changed(), other.save(theirs), other.held, text(MAIN)]).toEqual([true, false, true, main]);
    });
  });

  describe('the heartbeat', () => {
    const LOCK = 'neonfx-state.lock-1';
    /** Everything of a lock that a heartbeat could change. */
    const meta = (name: string) => {
      const f = statSync(path(name));
      return `${f.ino} ${f.size} ${f.mtimeMs} ${f.ctimeMs} ${text(name)}`;
    };

    it('while the bot owns the folder, it touches its own lock, and nothing else', () => {
      const { s } = running();
      const before = meta(LOCK);
      s.beat();
      expect([meta(LOCK) === before, locks(), s.displaced]).toEqual([false, [LOCK], false]);
      expect([s.changed(), s.held]).toEqual([false, false]);
    });

    it('its lock removed and made again with the same number by another run: the next heartbeat, before any other look, changes nothing of the new lock', () => {
      const { s } = running();
      rmSync(path(LOCK));
      const other = claim();
      expect([other.load().from, locks()]).toEqual(['file', [LOCK]]);
      const theirs = meta(LOCK);
      s.beat();
      s.beat();
      expect([meta(LOCK), s.displaced]).toEqual([theirs, true]);
    });

    it('another run in the same lock file: no heartbeat', () => {
      const { s } = running();
      writeFileSync(path(LOCK), JSON.stringify({ run: 'another run' }));
      const theirs = meta(LOCK);
      s.beat();
      expect([meta(LOCK), s.displaced]).toEqual([theirs, true]);
    });

    it('a copy of its own lock put back by hand, with its own run in it: it is not the file this run made, so no heartbeat', () => {
      const { s } = running();
      const content = text(LOCK);
      rmSync(path(LOCK));
      writeFileSync(path(LOCK), content);
      const copy = meta(LOCK);
      s.beat();
      expect([meta(LOCK), s.displaced]).toEqual([copy, true]);
    });

    it('a second bot takes the folder over: the heartbeat of the first one touches nothing of it, and makes no lock again', () => {
      const { s } = running();
      const other = claim();
      other.load();
      expect(locks()).toEqual(['neonfx-state.lock-2']);
      const theirs = meta('neonfx-state.lock-2');
      s.beat();
      expect([meta('neonfx-state.lock-2'), locks(), s.displaced]).toEqual([theirs, ['neonfx-state.lock-2'], true]);
    });

    it('the folder can not be listed for a moment: no heartbeat, and once it can, the heartbeat goes on', () => {
      const { s } = running();
      const mine = meta(LOCK);
      silent();
      s.beat();
      expect(meta(LOCK)).toBe(mine);
      ok();
      s.beat();
      expect([meta(LOCK) === mine, s.displaced]).toEqual([false, false]);
    });

    it('after it lost the folder: no heartbeat at all', () => {
      const { s } = running();
      writeFileSync(path('neonfx-state.lock-2'), '');
      expect(s.changed()).toBe(true);
      const [mine, theirs] = [meta(LOCK), meta('neonfx-state.lock-2')];
      s.beat();
      expect([meta(LOCK), meta('neonfx-state.lock-2')]).toEqual([mine, theirs]);
    });

    it('the lock is made again in the very moment between the check and the touch: the touch goes to the file this run made, never to the new one', () => {
      const { s } = running();
      const other = JSON.stringify({ run: 'another run' });
      let theirs = '';
      // Right after the heartbeat has read its own lock through the descriptor it will touch.
      disk.read = (f) => {
        if (!/^\d+$/.test(f) || theirs) return;
        rmSync(path(LOCK));
        writeFileSync(path(LOCK), other);
        theirs = meta(LOCK);
      };
      s.beat();
      disk.read = null;
      expect([theirs !== '', meta(LOCK)]).toEqual([true, theirs]);
    });

    it('when it stops right after its lock was made again by another run, it gives back nothing that is not its own', () => {
      const { s } = running();
      rmSync(path(LOCK));
      const other = claim();
      other.load();
      const theirs = meta(LOCK);
      s.release();
      expect([locks(), meta(LOCK)]).toEqual([[LOCK], theirs]);
    });
  });

  describe('giving the folder back', () => {
    const LOCK = 'neonfx-state.lock-1';
    /** Everything of a lock that giving it back could change. */
    const meta = (name: string) => {
      const f = statSync(path(name));
      return `${f.ino} ${f.size} ${f.mtimeMs} ${text(name)}`;
    };
    const given = (name: string) => Boolean((JSON.parse(text(name)) as { given?: unknown }).given);
    /** Every name the bot makes, moves or removes while this runs: none, for giving back. */
    function watching(): string[] {
      const seen: string[] = [];
      disk.names = (op, f) => void (op !== 'open' && seen.push(`${op} ${f.slice(dir.length + 1)}`));
      disk.before = (step, to) => void (step === 'rename' && seen.push(`rename ${to.slice(dir.length + 1)}`));
      return seen;
    }
    const later = () => whole((x) => void (x.account = traded(traded(traded(x.account), 20), 30)));

    it('its own lock: it is marked as given back in the file itself, under the same name, and the next bot starts at once and without a word', () => {
      const { s, next } = running();
      const ino = statSync(path(LOCK)).ino;
      const run = (JSON.parse(text(LOCK)) as { run: string }).run;
      const seen = watching();
      s.release();
      Object.assign(disk, { names: null, before: null });
      expect([locks(), statSync(path(LOCK)).ino === ino, (JSON.parse(text(LOCK)) as { run: string }).run === run, given(LOCK), seen]).toEqual([[LOCK], true, true, true, []]);
      expect([s.mayWrite(), s.save(next)]).toEqual(['no', false]);
      // The next one, with a real wait: it does not wait, and has nothing to say about it.
      const second = new StateFile<State>(path(MAIN), stateProblem, 3_600_000, () => clock, stateSummary, { wait: 2000, beat: 0 });
      const t0 = Date.now();
      const got = second.load();
      expect([got.from, got.problem, Date.now() - t0 < 1000, locks()]).toEqual(['file', '', true, ['neonfx-state.lock-2']]);
    });

    it('another run makes the lock again right before it is opened to be given back: that lock stays exactly as it is, and its bot stays the owner', () => {
      const { s } = running();
      let other: StateFile<State> | null = null;
      let theirs = '';
      disk.names = (op, f) => {
        if (op !== 'open' || f !== path(LOCK) || other) return;
        disk.names = null;
        rmSync(path(LOCK));
        other = claim();
        other.load();
        theirs = meta(LOCK);
      };
      s.release();
      disk.names = null;
      expect([theirs !== '', meta(LOCK), given(LOCK), locks()]).toEqual([true, theirs, false, [LOCK]]);
      // Its bot, looking meanwhile and after: still the owner, and it can save.
      clock += 1_000;
      expect([other!.changed(), other!.mayWrite(), other!.save(later()), other!.held]).toEqual([false, 'yes', true, false]);
    });

    it('another run makes the name again right after the bot opened its own lock: the mark goes into its own file only, never into the new one', () => {
      const { s } = running();
      let other: StateFile<State> | null = null;
      let theirs = '';
      // Right after it has read its own lock through the descriptor it writes the mark with.
      disk.read = (f) => {
        if (!/^\d+$/.test(f) || other) return;
        disk.read = null;
        rmSync(path(LOCK));
        other = claim();
        other.load();
        theirs = meta(LOCK);
      };
      s.release();
      disk.read = null;
      expect([theirs !== '', meta(LOCK), given(LOCK), locks()]).toEqual([true, theirs, false, [LOCK]]);
      clock += 1_000;
      expect([other!.changed(), other!.mayWrite(), other!.save(later()), other!.held]).toEqual([false, 'yes', true, false]);
    });

    it('giving back needs no rename, link, unlink or removal: when each of those fails, it is given back all the same, and nothing else changes', () => {
      const { s } = running();
      const seen: string[] = [];
      disk.names = (op, f) => {
        if (op === 'open') return;
        seen.push(`${op} ${f}`);
        throw Object.assign(new Error(`EIO: i/o error, ${op}`), { code: 'EIO' });
      };
      disk.before = (step, to) => {
        if (step !== 'rename') return;
        seen.push(`rename ${to}`);
        throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
      };
      s.release();
      Object.assign(disk, { names: null, before: null });
      expect([seen, locks(), given(LOCK)]).toEqual([[], [LOCK], true]);
    });

    it('the folder can not be listed while it gives it back: it gives nothing back and touches nothing, and the next bot waits as after a power cut', () => {
      const { s } = running();
      const mine = meta(LOCK);
      silent();
      const seen = watching();
      s.release();
      Object.assign(disk, { names: null, before: null });
      ok();
      expect([meta(LOCK), given(LOCK), locks(), seen]).toEqual([mine, false, [LOCK], []]);
      const next = claim();
      const got = next.load();
      expect([got.from, got.problem]).toEqual(['file', expect.stringMatching(/stopped without giving it back/)]);
    });

    it('an error it did not expect (its lock can not be opened): nothing is given back, renamed or removed, and it does not throw', () => {
      const { s } = running();
      const mine = meta(LOCK);
      const seen = watching();
      disk.names = (op, f) => {
        if (op === 'open' && f === path(LOCK)) throw Object.assign(new Error('EIO: i/o error, open'), { code: 'EIO' });
        if (op !== 'open') seen.push(`${op} ${f}`);
      };
      expect(() => s.release()).not.toThrow();
      Object.assign(disk, { names: null, before: null });
      expect([meta(LOCK), given(LOCK), locks(), seen]).toEqual([mine, false, [LOCK], []]);
    });

    it('a lock whose content can not be read when the next bot starts is never taken for given back: that bot does nothing', () => {
      const { s } = running();
      disk.read = (f) => {
        if (f === path(LOCK)) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
      };
      const other = claim();
      const got = other.load();
      disk.read = null;
      expect([got.from, other.refused, locks()]).toEqual(['unclear', true, [LOCK]]);
      expect(other.error).toMatch(/^This bot can't check whether another bot uses this data folder \(neonfx-state\.lock-1: EIO/);
      clock += 1_000;
      expect([s.changed(), s.held]).toEqual([false, false]);
    });
  });

  it('only the look for the lock gets no answer: that look counts as one without an answer, also when the files can be listed', () => {
    const { s, next, main } = running();
    disk.list = (folder) => {
      if (folder === dir && /\.locks \(/.test(new Error().stack ?? '')) throw eio();
    };
    expect([s.changed(), s.doubt !== '']).toEqual([false, true]);
    expect([s.save(next), s.held]).toEqual([false, false]);
    expect(Array.from({ length: 9 }, () => s.changed()).at(-1)).toBe(true);
    expect([s.save(next), s.held]).toEqual([false, true]);
    ok();
    expect(text(MAIN)).toBe(main);
  });

  it('a read error that lasts: after ten looks the bot waits for its owner, as for any file that can not be read', () => {
    const { s, next, main } = running();
    silent();
    expect(Array.from({ length: 10 }, () => s.changed())).toEqual([...Array(9).fill(false), true]);
    expect([s.save(next), s.held]).toEqual([false, true]);
    expect(s.error).toMatch(/^The data folder can't be read any more, so nothing is traded or saved/);
    ok();
    expect(text(MAIN)).toBe(main);
  });

  describe('a write that went through right before the folder stopped answering', () => {
    /** What the bot keeps about the files, read from the inside: they have to agree with each other and with the disk. */
    const inside = (s: StateFile<State>) =>
      s as unknown as { known: Map<string, Buffer>; mine: { bytes: Buffer } | null; line: readonly (readonly [string, number])[]; run: string; saves: number; unconfirmed: { bytes: Buffer } | null };
    const bytes = (name: string) => readFileSync(path(name));
    const ownFiles = () => names().filter((n) => /unsaved|original|unreadable|\.tmp$/.test(n));
    /** A bot that saved once, then saved `next` right before the folder stopped answering. */
    function unconfirmed() {
      const r = running();
      disk.before = (step, file) => {
        if (step !== 'rename' || file !== path(MAIN)) return;
        disk.before = null;
        silent(); // from the next look on
      };
      const writtenAt = clock;
      expect([r.s.save(r.next), r.s.savedAt, r.s.held, r.s.doubt !== '']).toEqual([false, r.saved, false, true]);
      const written = bytes(MAIN);
      return { ...r, written, writtenAt };
    }

    it('the folder answers again and this bot is still the owner: no hold, and what it knows agrees with the disk', () => {
      const { s, next, written, writtenAt, copy } = unconfirmed();
      const base = inside(s).line;
      ok();
      clock += 5_000;
      expect([s.changed(), s.held, s.doubt]).toEqual([false, false, '']);
      // What it wrote is confirmed: the file holds exactly those bytes, and the bot goes on with them.
      expect([inside(s).known.get(path(MAIN))?.equals(written), inside(s).mine?.bytes.equals(written)]).toEqual([true, true]);
      expect([s.savedAt, s.error]).toEqual([writtenAt, '']);
      expect([text(COPY), ownFiles(), account(parse(MAIN)).balance]).toEqual([copy, [], account(next).balance]);
      const { line } = parse(MAIN) as State & { line: [string, number][] };
      expect([line.slice(0, -1), line.at(-1)]).toEqual([base, [inside(s).run, 2]]);
      // The next save is a normal one, and goes on from it.
      clock += 60_000;
      const later = whole((x) => void (x.account = traded(traded(traded(x.account), 20), 30)));
      expect([s.save(later), s.savedAt, s.error, s.held]).toEqual([true, clock, '', false]);
      expect([inside(s).mine?.bytes.equals(bytes(MAIN)), inside(s).known.get(path(MAIN))?.equals(bytes(MAIN)), ownFiles()]).toEqual([true, true, []]);
      expect((parse(MAIN) as State & { line: [string, number][] }).line.at(-1)).toEqual([inside(s).run, 3]);
      s.release();
      const after = claim();
      expect([after.load().from, after.held, account(parse(MAIN)).balance]).toEqual(['file', false, account(later).balance]);
    });

    it('it answers again with other bytes in the state file: hold, nothing is written over, and the write never counts as saved', () => {
      const { s, next, saved, written, writtenAt } = unconfirmed();
      // The save before is the last one that counts; the write of now is a minute later.
      expect([s.savedAt, saved !== writtenAt]).toEqual([saved, true]);
      const theirs = JSON.stringify(whole((x) => void (x.account = traded(x.account, 77))));
      writeFileSync(path(MAIN), theirs); // something else wrote it while the folder did not answer
      ok();
      clock += 5_000;
      expect([s.changed(), s.save(next), s.held]).toEqual([true, false, true]);
      expect(s.error).toMatch(/^neonfx-state\.json was changed by something else while the bot was running, so nothing is traded or saved/);
      // Not the time of its own write, not the time of now: still the save before.
      expect([s.savedAt, text(MAIN), inside(s).mine?.bytes.equals(written), inside(s).mine?.bytes.equals(Buffer.from(theirs))]).toEqual([saved, theirs, false, false]);
      // Its own write is kept under a name of its own.
      expect(names().some((n) => /^neonfx-state\.unsaved-[0-9a-f]{12}\.json$/.test(n) && account(parse(n)).balance === account(next).balance)).toBe(true);
    });

    it('a second bot takes over while it does not answer: once it answers, this bot waits, and its write is not taken for its own any more', () => {
      const { s, next, written, saved } = unconfirmed();
      writeFileSync(path('neonfx-state.lock-2'), '');
      ok();
      expect([s.changed(), s.save(next), s.held]).toEqual([true, false, true]);
      expect(s.error).toMatch(/^Another bot has taken over this data folder \(neonfx-state\.lock-2 is newer than neonfx-state\.lock-1 of this bot\)/);
      expect([inside(s).mine?.bytes.equals(written), bytes(MAIN).equals(written), s.savedAt]).toEqual([false, true, saved]);
    });

    it('it keeps not answering: after ten looks the bot waits for its owner, and the file stays as it was written', () => {
      const { s, next, written, copy, saved } = unconfirmed();
      expect(Array.from({ length: 10 }, () => s.changed())).toEqual([...Array(9).fill(false), true]);
      expect([s.save(next), s.held]).toEqual([false, true]);
      expect(s.error).toMatch(/^The data folder can't be read any more, so nothing is traded or saved/);
      ok();
      expect([bytes(MAIN).equals(written), text(COPY), s.savedAt]).toEqual([true, copy, saved]);
    });

    it('the 30-second save comes by while it does not answer: once it answers, the write counts, and that save is owed: its message stays until it is made', () => {
      const { s, written, writtenAt } = unconfirmed();
      clock += 5_000;
      const later = whole((x) => void (x.account = traded(traded(traded(x.account), 20), 30)));
      expect([s.save(later), s.held, s.savedAt]).not.toContain(true);
      expect(s.error).toMatch(/^This bot can't check that it still owns the data folder, so nothing is saved now: EIO/);
      const said = s.error;
      expect(s.owed).toBe(false); // not while it is not known
      ok();
      clock += 5_000;
      // The earlier write counts: the file holds it. What the later save held is on no disk, so its message stays.
      expect([s.changed(), s.held, s.doubt, s.savedAt]).toEqual([false, false, '', writtenAt]);
      expect([s.error, s.owed, inside(s).mine?.bytes.equals(written), bytes(MAIN).equals(written)]).toEqual([said, true, true, true]);
      // More looks change nothing: only the save itself takes the message away. The bot makes it at once (see blocked in bot/main.ts).
      expect([s.changed(), s.changed(), s.error, s.owed, s.savedAt]).toEqual([false, false, said, true, writtenAt]);
      clock += 1_000;
      expect([s.save(later), s.error, s.owed, s.savedAt, account(parse(MAIN)).balance]).toEqual([true, '', false, clock, account(later).balance]);
    });

    it('it answers again, but the state file can not be read: the write does not count, and no message goes while nothing is confirmed', () => {
      const { s, saved, written, writtenAt } = unconfirmed();
      clock += 5_000;
      const later = whole((x) => void (x.account = traded(traded(traded(x.account), 20), 30)));
      expect(s.save(later)).toBe(false); // the 30-second save, while it does not answer
      const said = s.error;
      ok();
      disk.read = (file) => {
        if (file === path(MAIN)) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
      };
      clock += 5_000;
      expect([s.changed(), s.held, s.doubt, s.savedAt, inside(s).mine?.bytes.equals(written)]).toEqual([false, false, '', saved, false]);
      expect(s.error).not.toBe('');
      // Once it can be read, the write counts after all. The save that came by later is still owed, and still says so.
      disk.read = null;
      expect([s.changed(), s.error, s.owed, s.savedAt, inside(s).mine?.bytes.equals(written)]).toEqual([false, said, true, writtenAt, true]);
      clock += 1_000;
      expect([s.save(later), s.error, s.owed, s.savedAt]).toEqual([true, '', false, clock]);
    });

    describe('a save that failed only because ownership could not be checked', () => {
      const DOUBT = /^This bot can't check that it still owns the data folder, so nothing is saved now/;
      /** A bot that saved once; its next save fails because the folder does not answer. */
      function heldBack() {
        const r = running();
        silent();
        expect([r.s.changed(), r.s.save(r.next)]).toEqual([false, false]);
        expect(r.s.error).toMatch(DOUBT);
        return { ...r, said: r.s.error };
      }

      it('once it can be checked, the save is owed: its message stays and nothing counts as saved, until it is made', () => {
        const { s, next, saved, main, said } = heldBack();
        // Not while it is not known: then nothing may be saved.
        expect([s.owed, s.changed(), s.owed]).toEqual([false, false, false]);
        ok();
        clock += 5_000;
        // Known again. What that save held is still on no disk, so the bot does not say that it is saved.
        expect([s.changed(), s.held, s.doubt, s.error, s.owed, s.savedAt, text(MAIN)]).toEqual([false, false, '', said, true, saved, main]);
        expect(inside(s).mine?.bytes.equals(bytes(MAIN))).toBe(true);
        // More looks change nothing.
        expect([s.changed(), s.changed(), s.error, s.owed, s.savedAt, text(MAIN)]).toEqual([false, false, said, true, saved, main]);
        // Made again, it is a save as any other.
        clock += 1_000;
        expect([s.save(next), s.error, s.owed, s.savedAt, account(parse(MAIN)).balance]).toEqual([true, '', false, clock, account(next).balance]);
        expect([inside(s).mine?.bytes.equals(bytes(MAIN)), ownFiles()]).toEqual([true, []]);
      });

      it('made again while the disk is full: it says that, and is not tried again at every look', () => {
        // The disk is full and the folder stops answering in the same moment: only the second can be said.
        const { s, next, saved, main } = running();
        disk.full = true;
        disk.before = (step) => {
          if (step !== 'write') return;
          disk.before = null;
          silent();
        };
        expect(s.save(next)).toBe(false);
        expect(s.error).toMatch(DOUBT);
        ok();
        expect([s.changed(), s.owed]).toEqual([false, true]);
        // Made again at once, the real reason shows. That one is tried again as any failed save: with the next round of saves.
        expect([s.save(next), s.owed, s.savedAt, text(MAIN)]).toEqual([false, false, saved, main]);
        expect(s.error).toMatch(/ENOSPC/);
        const said = s.error;
        expect([s.changed(), s.changed(), s.owed, s.error]).toEqual([false, false, false, said]);
        disk.full = false;
        clock += 30_000;
        expect([s.save(next), s.error, s.owed, s.savedAt]).toEqual([true, '', false, clock]);
      });

      it('a bot that gave the files back owes nothing', () => {
        const { s } = heldBack();
        ok();
        expect([s.changed(), s.owed]).toEqual([false, true]);
        s.release();
        expect([s.owed, s.mayWrite()]).toEqual([false, 'no']);
      });

      it('a save that fails for another reason is not owed: it waits for the next round of saves', () => {
        const { s, next, saved } = running();
        disk.full = true;
        expect([s.save(next), s.owed, s.savedAt]).toEqual([false, false, saved]);
        expect(s.error).toMatch(/ENOSPC/);
        expect([s.changed(), s.owed]).toEqual([false, false]);
      });

      it('a second bot takes over before it is made: this bot waits, and owes nothing any more', () => {
        const { s, next, main, copy } = heldBack();
        writeFileSync(path('neonfx-state.lock-2'), ''); // the other bot
        ok();
        expect([s.changed(), s.doubt]).toEqual([true, '']);
        expect([s.save(next), s.held, s.owed]).toEqual([false, true, false]);
        expect(s.error).toMatch(/^Another bot has taken over this data folder/);
        // Its message is the one of the hold, and stays that.
        const said = s.error;
        expect([s.changed(), s.save(next), s.error, s.owed]).toEqual([true, false, said, false]);
        expect([text(MAIN), text(COPY)]).toEqual([main, copy]);
      });

      it('a later save goes over the state file right before the folder stops answering again: nothing older is owed, and it counts once it is confirmed', () => {
        const { s, next } = heldBack();
        ok();
        // No look in between: the next save is the first to find that the folder answers again.
        disk.before = (step, file) => {
          if (step !== 'rename' || file !== path(MAIN)) return;
          disk.before = null;
          silent(); // from the next look on
        };
        clock += 1_000;
        const writtenAt = clock;
        expect([s.save(next), s.held, s.doubt !== '']).toEqual([false, false, true]);
        expect(s.error).toMatch(/^The state is written, but this bot can't check that it still owns the data folder/);
        const written = bytes(MAIN);
        ok();
        clock += 5_000;
        expect([s.changed(), s.held, s.error, s.owed, s.savedAt, inside(s).mine?.bytes.equals(written)]).toEqual([false, false, '', false, writtenAt, true]);
      });
    });

    describe('reading the state file back right after the rename fails, while ownership is fine', () => {
      /** A bot that saved once; reading back its next save fails `times` times. */
      function unreadBack(times = 1) {
        const r = running();
        let armed = false;
        let left = times;
        disk.before = (step, file) => {
          if (step !== 'rename' || file !== path(MAIN)) return;
          disk.before = null;
          armed = true;
        };
        disk.read = (file) => {
          if (!armed || file !== path(MAIN) || left <= 0) return;
          left--;
          throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
        };
        const writtenAt = clock;
        expect([r.s.save(r.next), r.s.savedAt, r.s.held, r.s.doubt]).toEqual([false, r.saved, false, '']);
        expect(r.s.error).toMatch(/^EIO: i\/o error, read/);
        // What is on disk, read past the failing disk.
        const hook = disk.read;
        disk.read = null;
        const written = bytes(MAIN);
        disk.read = hook;
        return { ...r, writtenAt, written };
      }

      it('the next look reads it: the write counts, without a hold, and what the bot knows agrees with the disk', () => {
        const { s, next, written, writtenAt, copy } = unreadBack();
        disk.read = null;
        clock += 5_000;
        expect([s.changed(), s.held, s.doubt, s.error, s.savedAt]).toEqual([false, false, '', '', writtenAt]);
        expect([inside(s).mine?.bytes.equals(written), inside(s).known.get(path(MAIN))?.equals(written), account(parse(MAIN)).balance]).toEqual([true, true, account(next).balance]);
        expect([text(COPY), names().filter((n) => /unsaved|original|unreadable|\.tmp$/.test(n))]).toEqual([copy, []]);
        clock += 60_000;
        const later = whole((x) => void (x.account = traded(traded(traded(x.account), 20), 30)));
        expect([s.save(later), s.error, s.savedAt]).toEqual([true, '', clock]);
        expect((parse(MAIN) as State & { line: [string, number][] }).line.at(-1)).toEqual([inside(s).run, 3]);
      });

      it('a later save fails with the very same words while the write still waits: once the write is confirmed, that message stays until a save goes through', () => {
        const { s, written, writtenAt } = unreadBack(2);
        const said = s.error;
        clock += 30_000;
        const later = whole((x) => void (x.account = traded(traded(traded(x.account), 20), 30)));
        // The next round of saves: the state file still can't be read, so nothing may be written over it.
        expect([s.save(later), s.error, s.owed, s.held, bytes(MAIN).equals(written)]).toEqual([false, said, false, false, true]);
        clock += 1_000;
        // It can be read again: the first write counts. The later save did not go through, and the bot still says so.
        expect([s.changed(), s.held, s.savedAt, inside(s).mine?.bytes.equals(written), s.error]).toEqual([false, false, writtenAt, true, said]);
        clock += 29_000;
        expect([s.save(later), s.error, s.savedAt, account(parse(MAIN)).balance]).toEqual([true, '', clock, account(later).balance]);
      });

      it('it can not be read again: nothing counts as saved, its message stays, and after ten looks the bot waits', () => {
        const { s, next, saved, written } = unreadBack(Infinity);
        clock += 5_000;
        const looks = Array.from({ length: 10 }, () => s.changed());
        expect([looks.at(-1), s.savedAt, inside(s).mine?.bytes.equals(written)]).toEqual([true, saved, false]);
        expect(s.error).toMatch(/^EIO: i\/o error, read/);
        expect([s.save(next), s.held, s.savedAt]).toEqual([false, true, saved]);
        disk.read = null;
        expect(bytes(MAIN).equals(written)).toBe(true);
      });

      it('another bot takes over before the next look: hold, and the write never counts as saved', () => {
        const { s, next, saved, written } = unreadBack();
        disk.read = null;
        writeFileSync(path('neonfx-state.lock-2'), '');
        expect([s.changed(), s.save(next), s.held, s.savedAt, inside(s).mine?.bytes.equals(written)]).toEqual([true, false, true, saved, false]);
        expect(s.error).toMatch(/^Another bot has taken over this data folder/);
      });

      it('other bytes are in the file at the next look: hold, nothing is written over, and the write never counts as saved', () => {
        const { s, next, saved } = unreadBack();
        disk.read = null;
        const theirs = JSON.stringify(whole((x) => void (x.account = traded(x.account, 77))));
        writeFileSync(path(MAIN), theirs);
        expect([s.changed(), s.save(next), s.held, s.savedAt, text(MAIN)]).toEqual([true, false, true, saved, theirs]);
      });
    });

    it('reading it back fails and the folder stops answering in the same moment: it says that it is written, and once that is confirmed it counts and nothing is owed', () => {
      const { s, next, saved } = running();
      disk.before = (step, file) => {
        if (step !== 'rename' || file !== path(MAIN)) return;
        disk.before = null;
        disk.read = (read) => {
          if (read !== path(MAIN)) return;
          disk.read = null;
          silent();
          throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
        };
      };
      const writtenAt = clock;
      expect([s.save(next), s.savedAt, s.held, s.doubt !== '', s.owed]).toEqual([false, saved, false, true, false]);
      expect(s.error).toMatch(/^The state is written, but this bot can't check that it still owns the data folder, so it does not count as saved: EIO/);
      const written = bytes(MAIN);
      ok();
      clock += 5_000;
      expect([s.changed(), s.held, s.doubt, s.error, s.owed, s.savedAt]).toEqual([false, false, '', '', false, writtenAt]);
      expect([inside(s).mine?.bytes.equals(written), account(parse(MAIN)).balance, ownFiles()]).toEqual([true, account(next).balance, []]);
    });

    it('whether the bot may write a file of its own next to the state: only while it provably owns the folder', () => {
      const { s } = running();
      expect(s.mayWrite()).toBe('yes');
      silent();
      expect([s.mayWrite(), s.doubt !== '']).toEqual(['unknown', true]);
      ok();
      expect([s.mayWrite(), s.doubt]).toEqual(['yes', '']);
      writeFileSync(path('neonfx-state.lock-2'), ''); // another bot takes the folder over
      expect(s.mayWrite()).toBe('no');
      rmSync(path('neonfx-state.lock-2'));
      expect(s.mayWrite()).toBe('no'); // once lost, it stays lost
    });

    describe('the state file is gone while the bot runs', () => {
      const GONE = /^neonfx-state\.json is gone, so the state is written again/;

      it('the bot does not say that the state is saved: the save is owed, and its message stays until it is made', () => {
        const { s, next, saved } = running();
        rmSync(path(MAIN));
        clock += 1_000;
        expect([s.changed(), s.held, s.owed, s.savedAt]).toEqual([false, false, true, saved]);
        expect(s.error).toMatch(GONE);
        // More looks change nothing: only a save takes the message away.
        expect([s.changed(), s.changed(), s.owed, s.savedAt, existsSync(path(MAIN))]).toEqual([false, false, true, saved, false]);
        expect(s.error).toMatch(GONE);
        expect([s.save(next), s.error, s.owed, s.savedAt, account(parse(MAIN)).balance]).toEqual([true, '', false, clock, account(next).balance]);
        expect(ownFiles()).toEqual([]);
        // And it is owed once: a file that stays there is no reason to save again.
        expect([s.changed(), s.owed]).toEqual([false, false]);
      });

      it('while a write still waits to be confirmed: that write never counts, and the state is written again', () => {
        const { s, next, saved } = unconfirmed();
        rmSync(path(MAIN));
        ok();
        clock += 5_000;
        expect([s.changed(), s.held, s.owed, s.savedAt, inside(s).unconfirmed]).toEqual([false, false, true, saved, null]);
        expect(s.error).toMatch(GONE);
        clock += 1_000;
        expect([s.save(next), s.error, s.owed, s.savedAt, account(parse(MAIN)).balance]).toEqual([true, '', false, clock, account(next).balance]);
      });

      it('on hold nothing is owed, and the message of the hold stays', () => {
        // On hold because the folder did not answer for ten looks: once it does, a look reaches the state file again.
        const { s, next } = running();
        silent();
        expect(Array.from({ length: 10 }, () => s.changed()).at(-1)).toBe(true);
        expect([s.save(next), s.held]).toEqual([false, true]);
        const said = s.error;
        ok();
        rmSync(path(MAIN));
        s.changed();
        expect([s.owed, s.error, s.held, existsSync(path(MAIN))]).toEqual([false, said, true, false]);
      });
    });

    it('on hold after ten looks without an answer, a folder that answers again confirms nothing', () => {
      const { s, next, written, saved } = unconfirmed();
      expect(Array.from({ length: 10 }, () => s.changed()).at(-1)).toBe(true);
      expect([s.save(next), s.held]).toEqual([false, true]);
      const said = s.error;
      ok();
      clock += 5_000;
      s.changed();
      s.changed();
      expect([s.held, s.error, s.savedAt, inside(s).mine?.bytes.equals(written), s.owed]).toEqual([true, said, saved, false, false]);
    });

    it('the process stops before its write is confirmed: the next bot starts with exactly that state, and the first one never says that it saved', () => {
      const { s, next, written, saved } = unconfirmed();
      ok();
      // Another bot on the same folder, as after a crash: its own run and its own lock.
      const after = claim();
      const got = after.load();
      expect([got.from, after.held, account(got.data as State).balance, bytes(MAIN).equals(written)]).toEqual(['file', false, account(next).balance, true]);
      clock += 1_000;
      const later = whole((x) => void (x.account = traded(traded(traded(x.account), 20), 30)));
      expect([after.save(later), after.error]).toEqual([true, '']);
      // The first one, had it only been frozen: it sees the newer lock and never confirms its write.
      expect([s.changed(), s.savedAt, s.save(next), s.held, s.displaced]).toEqual([true, saved, false, true, true]);
      expect([account(parse(MAIN)).balance, locks()]).toEqual([account(later).balance, ['neonfx-state.lock-2']]);
    });

    it('without any read error a save is confirmed at once, and nothing waits to be confirmed', () => {
      const { s, next } = running();
      const at = clock;
      expect([s.save(next), s.savedAt, s.error]).toEqual([true, at, '']);
      expect([inside(s).mine?.bytes.equals(bytes(MAIN)), inside(s).known.get(path(MAIN))?.equals(bytes(MAIN)), ownFiles()]).toEqual([true, true, []]);
    });
  });
});

/** All names under which something that may hold a state can appear, next to the state file itself. */
const RUN = '0123456789abcdef';
const UNSAVED_NAME = 'neonfx-state.unsaved-0123456789ab.json';
const OTHERS = [`${MAIN}.tmp`, COPY, `${COPY}.tmp`, `${MAIN}.${RUN}.tmp`, `${COPY}.${RUN}.tmp`, UNSAVED_NAME, `${UNSAVED_NAME}.${RUN}.tmp`];

describe('each file that may hold a state, when something else adds or changes it while the bot runs', () => {
  const bytes = (name: string) => readFileSync(path(name));
  /** Everything there is, byte by byte. */
  const all = () => new Map(names().map((n) => [n, bytes(n).toString('hex')]));
  const holds = (content: Buffer) => names().filter((n) => bytes(n).equals(content));
  /** What this bot keeps of its own, and not what a test has put there. */
  const isOwn = (n: string) => n !== UNSAVED_NAME && /^neonfx-state\.unsaved-[0-9a-f]{12}\.json$/.test(n) && autopilot(parse(n)).blacklist.includes('not saved yet');
  /** A bot that has saved a few times, with a first save kept aside, and something that it has not saved yet. */
  function running() {
    const r = new Run();
    r.save((s) => void (s.account = traded(account(s))));
    const first = bytes(MAIN);
    r.save((s) => void s.autopilot.lessons.push(lesson('vol:1')));
    const last = bytes(MAIN);
    r.save((s) => void (s.lab.stats.tested = 7000));
    const now = bytes(MAIN);
    expect([r.file.changed(), r.file.held]).toEqual([false, false]);
    r.state.autopilot = { ...autopilot(r.state), blacklist: ['old', 'not saved yet'] };
    return { r, first, last, now };
  }
  /** What another run of the bot makes of a state, as it saves it. */
  function other(from: Buffer, change: Change[1]): Buffer {
    const there = mkdtempSync(join(tmpdir(), 'neonfx-other-'));
    try {
      writeFileSync(join(there, MAIN), from);
      const s = new StateFile<State>(join(there, MAIN), stateProblem, 1e15, () => clock);
      const state = clone(s.load().data as State);
      change(state as never);
      expect(s.save(state)).toBe(true);
      return readFileSync(join(there, MAIN));
    } finally {
      rmSync(there, { recursive: true });
    }
  }
  const lost = (s: State & { autopilot: AutopilotState }) => void s.autopilot.blacklist.push('only there');

  type Made = (r: ReturnType<typeof running>) => Buffer;
  /** Each of these may hold something that this bot does not have. The last column: a restart can tell that nothing is in it. */
  const dangers: [string, Made, boolean][] = [
    ['another state, from before saves were numbered', () => Buffer.from(JSON.stringify(whole(lost))), false],
    ['the same account with another status of a strategy', ({ r }) => Buffer.from(JSON.stringify({ ...clone(r.state), line: undefined, sum: undefined, autopilot: { ...autopilot(r.state), deployments: [strategy('one', 'benched')] } })), false],
    ['a state of another run, made from an earlier save', ({ first }) => other(first, lost), false],
    ['a newer state of another run, made from the last save', ({ now }) => other(now, lost), false],
    ['a state of another run with nothing but a new time', ({ now }) => other(now, () => {}), false],
    ['a state that was changed after it was saved', ({ now }) => Buffer.from(now.toString().replace('"blacklist":["old"]', '"blacklist":[]')), false],
    ['a state with damaged strategies and a valid account', ({ r }) => Buffer.from(JSON.stringify({ ...clone(r.state), line: undefined, sum: undefined, autopilot: { version: 1 } })), false],
    ['a state that is still being written', ({ now }) => now.subarray(0, now.length - 40), true],
    ['an empty file', () => Buffer.alloc(0), true],
    ['something that is not text', () => Buffer.from([0x7b, 0xff, 0xfe, 0x00, 0x80, 0x7d]), true],
  ];
  it.each(dangers.flatMap(([what, make, empty]) => OTHERS.map((name) => [name, what, make, empty] as const)))(
    '%s: %s: the bot waits, nothing is written over, and a restart does not choose',
    (name, _what, make, empty) => {
      for (const later of [0, 61]) {
        clear();
        const was = running();
        const theirs = make(was);
        writeFileSync(path(name), theirs);
        expect([was.r.file.changed(), was.r.save(() => {}, later), was.r.file.held, was.r.file.lost]).toEqual([true, false, true, false]);
        expect(was.r.file.error).toContain(`${name} was changed by something else while the bot was running, so nothing is traded or saved. `);
        // It is where it was, and kept exactly. So is what this bot had, saved or not.
        expect([bytes(name).equals(theirs), holds(theirs).length > 1, bytes(MAIN).equals(was.now), names().filter(isOwn).length]).toEqual([true, true, true, 1]);
        const after = all();
        for (let k = 0; k < 3; k++) expect([was.r.save(undefined, 61), all()]).toEqual([false, after]);
        for (let restart = 0; restart < 2; restart++) {
          const next = new Run();
          expect([restart, next.got.from, next.got.problem.includes(name)]).toEqual([restart, empty ? 'copy' : 'unclear', true]);
          if (!empty) expect([next.save(() => {}), ...[...after].map(([n, content]) => all().get(n) === content)]).toEqual([false, ...[...after].map(() => true)]);
          // Nothing is in it: the bot goes on with its own last state, and says so.
          else if (restart) expect([autopilot(next.state).blacklist, next.save(() => {}), open().load().from]).toEqual([['old', 'not saved yet'], true, 'file']);
        }
        for (const content of [theirs, was.now]) expect(holds(content).length).toBeGreaterThan(0);
      }
    },
  );

  it('a file that is removed while the bot keeps what it saw, at each step of that: what it saw is kept, and so is its own state', () => {
    for (const name of OTHERS) {
      for (let at = 1; ; at++) {
        clear();
        const was = running();
        const theirs = other(was.now, lost);
        writeFileSync(path(name), theirs);
        let steps = 0;
        disk.before = () => {
          if (++steps === at) rmSync(path(name), { force: true }); // as another bot does with its own write
        };
        const saved = was.r.save(() => {});
        disk.before = null;
        if (steps < at) break;
        const f = was.r.file;
        expect([name, at, saved, f.held, f.lost, f.error.includes('could not be kept either')]).toEqual([name, at, false, true, false, false]);
        expect([name, at, names().filter(isOwn).length]).toEqual([name, at, 1]);
        // Once it has looked at the file, what it saw there is kept, also when the file is gone now.
        if (f.error.includes(`${name}: saved `)) expect([name, at, holds(theirs).length > 0]).toEqual([name, at, true]);
      }
    }
  });

  const safe: [string, Made][] = [
    ['an earlier save of this run', ({ first }) => first],
    ['the save before the last one', ({ last }) => last],
    ['the last save itself', ({ now }) => now],
  ];
  it.each(safe.flatMap(([what, make]) => OTHERS.map((name) => [name, what, make] as const)))('%s: %s: that is all in its own state, so it goes on, and it is still kept exactly', (name, _what, make) => {
    const was = running();
    const theirs = make(was);
    // When it was there already, nothing has changed. Of the last save itself, everything is in each later one.
    const isKept = !theirs.equals(was.now) && !(existsSync(path(name)) && bytes(name).equals(theirs));
    writeFileSync(path(name), theirs);
    for (const minutes of [1, 61, 61]) {
      expect([was.r.file.changed(), was.r.save(undefined, minutes), was.r.file.held]).toEqual([false, true, false]);
      if (isKept) expect(holds(theirs).length).toBeGreaterThan(0);
    }
    const tested = was.r.state.lab.stats.tested;
    for (let k = 0; k < 2; k++) {
      const next = new Run();
      expect([next.got.from, next.got.problem, next.state.lab.stats.tested, autopilot(next.state).blacklist]).toEqual(['file', '', tested, ['old', 'not saved yet']]);
      if (k) expect([next.save(() => {}), open().load().from]).toEqual([true, 'file']);
    }
    if (isKept) expect(holds(theirs).length).toBeGreaterThan(0);
  });

  it('a file that can\'t be compared is never written over, and hides no change of another one', () => {
    for (const name of OTHERS) {
      clear();
      const { r, now } = running();
      rmSync(path(name), { force: true });
      mkdirSync(path(name));
      const ofCopy = name.startsWith(COPY);
      // Next to the copy, the state itself can still be saved. The copy is then not renewed, and that is said.
      expect([name, r.file.changed(), r.save(() => {}, 61), r.file.held, ofCopy ? r.file.copyError : r.file.error]).toEqual([name, false, ofCopy, false, expect.stringMatching(/EISDIR/)]);
      if (!ofCopy) expect(bytes(MAIN).equals(now)).toBe(true);
      if (name !== COPY) expect(parse(COPY).lab.stats.tested).not.toBe(7000);
      const theirs = Buffer.from(JSON.stringify(whole(lost)));
      writeFileSync(path(MAIN), theirs);
      expect([name, r.file.changed(), r.save(() => {}), r.file.held, bytes(MAIN).equals(theirs), new Run().got.from]).toEqual([name, true, false, true, true, 'unclear']);
    }
  });

  it('a file that can\'t be read for a moment stops nothing; when it lasts the bot waits, and keeps what it had', () => {
    for (const name of [MAIN, ...OTHERS]) {
      clear();
      const { r } = running();
      const there = existsSync(path(name)) ? bytes(name) : null;
      const gone = () => (rmSync(path(name), { recursive: true, force: true }), mkdirSync(path(name)));
      gone();
      for (let look = 1; look < 10; look++) expect([name, look, r.file.changed()]).toEqual([name, look, false]);
      rmSync(path(name), { recursive: true });
      if (there) writeFileSync(path(name), there);
      // It counts from the start again.
      expect([r.file.changed(), r.save(undefined), r.file.held]).toEqual([false, true, false]);
      gone();
      for (let look = 1; look < 10; look++) expect([name, look, r.file.changed()]).toEqual([name, look, false]);
      expect([name, r.file.changed(), r.save(() => {}), r.file.held, r.file.lost]).toEqual([name, true, false, true, false]);
      expect(r.file.error).toMatch(new RegExp(`^${name.replaceAll('.', '\\.')} can't be read any more, so nothing is traded or saved\\. .*${name.replaceAll('.', '\\.')} can't be read \\(EISDIR`));
      expect(names().filter((n) => n !== name && text(n).includes('"not saved yet"')).length).toBeGreaterThan(0);
      for (let k = 0; k < 2; k++) expect(new Run().got.from).toBe('unclear');
    }
  });

  it('a state that can\'t be saved itself does not hide a change of something else', () => {
    for (const name of [MAIN, ...OTHERS]) {
      clear();
      const { r, now } = running();
      const theirs = other(now, lost);
      writeFileSync(path(name), theirs);
      const broken = (s: State) => void ((s.lab.stats as unknown) = 5);
      expect([name, r.file.changed(), r.save(broken as never), r.file.held, r.file.lost, bytes(name).equals(theirs)]).toEqual([name, true, false, true, false, true]);
      // What this bot had is kept, also when it can't be used.
      expect(contents().some((c) => c.includes('"not saved yet"'))).toBe(true);
      for (let k = 0; k < 2; k++) expect(new Run().got.from).toBe('unclear');
      expect(holds(theirs).length).toBeGreaterThan(1);
    }
  });

  it('a write of this run never goes over one of something else, and leaves nothing behind', () => {
    const { r } = running();
    const written: string[] = [];
    disk.before = (step, file) => void (step === 'write' && written.push(file));
    for (let k = 0; k < 3; k++) expect(r.save(undefined, 61)).toBe(true);
    disk.before = null;
    const mine = /\.([0-9a-f]{16})\.tmp$/;
    const runs = new Set(written.map((f) => mine.exec(f)?.[1]));
    expect([written.length >= 6, runs.size, runs.has(undefined), names()]).toEqual([true, 1, false, [COPY, MAIN]]);
    const next = new Run();
    disk.before = (_step, file) => void (file.endsWith('.tmp') && expect(runs.has(mine.exec(file)?.[1])).toBe(false));
    expect(next.save()).toBe(true);
  });

  it('a file that appears or changes during a save or a renewal of the copy, at each step of it', { timeout: 60_000 }, () => {
    let held = 0;
    for (const name of [MAIN, ...OTHERS]) {
      for (let at = 1; ; at++) {
        clear();
        const { r, now } = running();
        const theirs = other(now, lost);
        let steps = 0;
        let mainWas = now;
        disk.before = (step, to) => {
          if (++steps !== at) return;
          // Only between the last look and its rename, a moment without any other step, nothing can be noticed.
          if (step === 'rename' && to.endsWith(name)) return void (steps = -1000);
          mainWas = step === 'rename' && to.endsWith(`/${MAIN}`) ? Buffer.alloc(0) : bytes(MAIN);
          writeFileSync(path(name), theirs);
        };
        const ok = r.save(() => {}, 61);
        disk.before = null;
        if (steps < 0) continue;
        if (steps < at) break;
        // Also when it was saved, and something turned up at the renewal of the copy: then it did not all work.
        expect([name, at, ok]).toEqual([name, at, !r.file.held]);
        // From then on the state file is not saved any more either, and no unfinished write stays behind.
        if (name !== MAIN && mainWas.length) expect([name, at, bytes(MAIN).equals(mainWas)]).toEqual([name, at, true]);
        if (r.file.held) expect(names().filter((n) => n.endsWith('.tmp') && n !== name)).toEqual([]);
        // Right now or at the next look, and never after something was written over it.
        const noticed = r.file.held || r.file.changed();
        expect([name, at, noticed, bytes(name).equals(theirs)]).toEqual([name, at, true, true]);
        expect([r.save(() => {}), r.file.held, r.file.lost]).toEqual([false, true, false]);
        held++;
        const mine = contents().some((c) => c.includes('"not saved yet"'));
        expect([name, at, mine, bytes(name).equals(theirs), holds(theirs).length > 1]).toEqual([name, at, true, true, true]);
        for (let k = 0; k < 2; k++) expect([name, at, new Run().got.from]).toEqual([name, at, 'unclear']);
        expect(holds(theirs).length).toBeGreaterThan(1);
      }
    }
    expect(held).toBeGreaterThan(40);
  });

  it('a file that appears or changes while the bot starts, at each step of that: it is never lost, and the bot waits', { timeout: 60_000 }, () => {
    // A normal start, and one that goes on with a write that only missed its name.
    for (const restore of [false, true]) {
      for (const name of [MAIN, ...OTHERS]) {
        for (let at = 1; ; at++) {
          clear();
          const { first, now } = running();
          const theirs = other(first, lost); // not made from the last save
          const newest = `${MAIN}.fedcba9876543210.tmp`;
          if (restore) {
            writeFileSync(path(MAIN), first);
            writeFileSync(path(newest), now);
          } else writeFileSync(path(COPY), first);
          let steps = 0;
          disk.before = (step, to) => {
            if (++steps !== at) return;
            if (step === 'rename' && to.endsWith(name)) return void (steps = -1000);
            writeFileSync(path(name), theirs);
          };
          const s = open();
          const { from } = s.load();
          disk.before = null;
          if (steps < 0) continue;
          if (steps < at) break;
          expect([restore, name, at, bytes(name).equals(theirs)]).toEqual([restore, name, at, true]);
          expect([restore, name, at, s.held === (from === 'unclear'), s.held || s.changed(), s.save(whole()), s.held]).toEqual([restore, name, at, true, true, false, true]);
          // The last state of the bot is still there as well.
          expect([holds(now).length > 0, holds(theirs).length > 1]).toEqual([true, true]);
          for (let k = 0; k < 2; k++) expect([restore, name, at, new Run().got.from]).toEqual([restore, name, at, 'unclear']);
        }
      }
    }
  });

  it('what is kept under a name that is already there is only kept when it holds the same', () => {
    for (const damaged of ['', 'cut off']) {
      for (const name of [MAIN, ...OTHERS]) {
        clear();
        const { r, now } = running();
        const theirs = other(now, lost);
        const kept = `${name.replace(/(\.json)?$/, '')}.original-${createHash('sha256').update(theirs).digest('hex').slice(0, 12)}.json`;
        writeFileSync(path(kept), damaged);
        writeFileSync(path(name), theirs);
        expect([name, r.file.changed(), r.save(() => {}), bytes(kept).equals(theirs), bytes(name).equals(theirs)]).toEqual([name, true, false, true, true]);
      }
    }
  });

  it('it looks at the bytes: what is not text can look the same as text', () => {
    const { r } = running();
    const start = (what: number) => Buffer.from([0x7b, what, 0x7d]);
    expect(start(0xfe).toString()).toBe(start(0xff).toString());
    for (const [was, now] of [[0xfe, 0xff], [0xff, 0xfe]]) {
      clear();
      running();
      writeFileSync(path(`${MAIN}.tmp`), start(was));
      const next = new Run();
      expect([next.got.from, next.file.changed()]).toEqual(['file', false]);
      writeFileSync(path(`${MAIN}.tmp`), start(now));
      expect([next.file.changed(), next.save(() => {}), holds(start(was)).length, holds(start(now)).length]).toEqual([true, false, 1, 2]);
    }
    expect(r.file.held).toBe(false);
  });

  it('a second bot that saves during each step of a save: both stop, nothing of either is lost, and a restart does not choose', { timeout: 60_000 }, () => {
    let rounds = 0;
    for (const every of [0, 3_600_000]) {
      for (let at = 1; ; at++) {
        clear();
        put(MAIN, whole(), T1);
        const [a, b] = [new Run(every), new Run(every)];
        let steps = 0;
        disk.before = () => {
          if (++steps !== at) return;
          disk.before = null;
          b.save((s) => void s.autopilot.blacklist.push('of b'));
        };
        a.save((s) => void s.autopilot.blacklist.push('of a'));
        disk.before = null;
        if (steps < at) break;
        rounds++;
        // Each of them looks every second. One of them knows at once, and the other one by what that one has kept.
        for (let look = 0; look < 2; look++) for (const bot of [a, b]) if (bot.file.held || bot.file.changed()) bot.save(() => {});
        expect([every, at, a.file.held, b.file.held, a.file.lost, b.file.lost]).toEqual([every, at, true, true, false, false]);
        const after = all();
        for (const fact of ['of a', 'of b']) expect([every, at, fact, contents().some((c) => c.includes(`"${fact}"`))]).toEqual([every, at, fact, true]);
        for (let restart = 0; restart < 2; restart++) {
          const next = new Run(every);
          expect([every, at, next.got.from, next.save()]).toEqual([every, at, 'unclear', false]);
        }
        for (const [n, content] of after) expect([n, all().get(n) === content]).toEqual([n, true]);
      }
    }
    expect(rounds).toBeGreaterThan(8);
  });

  it('a second bot that starts and saves next to a running one: the same', () => {
    for (const first of ['a', 'b']) {
      clear();
      put(MAIN, whole(), T1);
      const a = new Run(0);
      expect(a.save((s) => void s.autopilot.blacklist.push('of a'))).toBe(true);
      // Its start only renews the copy, with what is in the state file. That changes nothing for the other one.
      const b = new Run(0);
      expect([b.got.from, a.file.changed(), b.file.changed()]).toEqual(['file', false, false]);
      const [one, two] = first === 'a' ? [a, b] : [b, a];
      expect(one.save((s) => void s.autopilot.blacklist.push('of one'))).toBe(true);
      expect([two.file.changed(), two.save((s) => void s.autopilot.blacklist.push('of two')), two.file.held]).toEqual([true, false, true]);
      expect([one.file.changed(), one.save(() => {}), one.file.held]).toEqual([true, false, true]);
      for (const fact of ['of a', 'of one', 'of two']) expect(contents().some((c) => c.includes(`"${fact}"`))).toBe(true);
      for (let k = 0; k < 2; k++) expect(new Run().got.from).toBe('unclear');
    }
  });
});

it('saves, restarts, forks, backups, damage and deletions in any order: no file is ever chosen that misses something of another one, and none is lost', { timeout: 120_000 }, () => {
  const rng = new Rng(5);
  const pick = <T>(list: readonly T[]) => list[Math.floor(rng.next() * list.length)];
  const FOUR = [MAIN, COPY, `${MAIN}.tmp`, `${COPY}.tmp`];
  /** Everything that a start looks at. */
  const compared = () => names().filter((n) => /^neonfx-state(\.good|\.unsaved-[0-9a-f]{12})?\.json((\.[0-9a-f]{16})?\.tmp)?$/.test(n));
  const seen = { file: 0, copy: 0, new: 0, unclear: 0, held: 0 };
  /** The facts in each state that can be read; null when it can't. */
  const factsOf = (content: string): string[] | null => {
    try {
      const s = JSON.parse(content) as State;
      return stateProblem(s) ? null : autopilot(s).blacklist;
    } catch {
      return null;
    }
  };
  let fact = 0;
  let puts = 0;
  for (let round = 0; round < 60; round++) {
    clear();
    const backups: string[] = [];
    if (rng.next() < 0.5) put(MAIN, whole(), T1);
    for (let turn = 0; turn < 12; turn++) {
      clock += Math.round((rng.next() - 0.4) * 5_000_000);
      const files = () => names();
      const before = new Map(files().map((n) => [n, text(n)]));
      const candidates = compared().map((n) => factsOf(text(n))).filter((f) => f !== null);
      const r = new Run(pick([0, 3_600_000]));
      seen[r.got.from]++;
      if (r.got.from !== 'unclear') {
        // Everything of each file that could be used is in the one that is used.
        for (const c of candidates) expect([round, turn, c.filter((f) => !autopilot(r.state).blacklist.includes(f))]).toEqual([round, turn, []]);
        if (r.got.from === 'new') expect(candidates).toEqual([]);
      }
      for (let k = Math.floor(rng.next() * 4); k > 0; k--) {
        const event = rng.next();
        // Something else puts a file there while the bot runs: before a save, or during one.
        const name = event < 0.06 ? MAIN : pick([MAIN, ...OTHERS]);
        const from = backups.length && rng.next() < 0.7 ? pick(backups) : files().length ? text(pick(files())) : '';
        const theirs = rng.next() < 0.2 ? from.slice(0, Math.floor(from.length * rng.next())) : from;
        let step = event < 0.12 ? 0 : event < 0.18 ? 1 + Math.floor(rng.next() * 6) : -1;
        let put = '';
        // Written before the save, with exactly the bytes that were there: nothing changed on disk.
        const unchanged = step === 0 && existsSync(path(name)) && text(name) === theirs;
        const write = () => {
          writeFileSync(path(name), theirs);
          put = theirs;
        };
        if (step === 0) write();
        disk.before = (what, to) => {
          if (--step === 0 && !(what === 'rename' && to.endsWith(name))) write();
        };
        const overwritten = existsSync(path(MAIN)) ? text(MAIN) : null;
        const { savedAt } = r.file;
        const ok = r.save((s) => void (r.file.held || s.autopilot.blacklist.push(`fact ${++fact}`)), 20);
        disk.before = null;
        if (r.file.held && r.got.from !== 'unclear') seen.held++;
        // Only when it was really saved, and then found something at the renewal of the copy, there is a newer state.
        const had = overwritten === null ? null : factsOf(overwritten);
        const inMain = () => r.file.savedAt !== savedAt && had !== null && had.every((f) => factsOf(text(MAIN))?.includes(f));
        if (!ok && overwritten !== null && !(put && name === MAIN)) expect([round, turn, text(MAIN) === overwritten || inMain()]).toEqual([round, turn, true]);
        // It is still there exactly, also when the bot goes on. Only of a save of this bot itself something newer may be there instead.
        if (put) {
          const facts = factsOf(put);
          const later = facts !== null && ((JSON.parse(put) as State).line !== undefined || unchanged) && contents().some((c) => facts.every((f) => factsOf(c)?.includes(f)));
          expect([round, turn, name, contents().includes(put) || later]).toEqual([round, turn, name, true]);
          puts++;
        }
        if (rng.next() < 0.3 && existsSync(path(MAIN))) backups.push(text(MAIN));
      }
      // Whatever was there at the start is still there, or is in the state that is there now.
      const now = files().map((n) => text(n));
      const inNow = now.flatMap((c) => [factsOf(c) ?? []]);
      for (const [n, content] of before) {
        const facts = factsOf(content);
        const kept = now.includes(content) || (facts !== null && inNow.some((all) => facts.every((f) => all.includes(f))));
        // A write that was cut off and says nothing may be written over after it was kept.
        expect([round, turn, n, kept]).toEqual([round, turn, n, true]);
      }
      // What can happen while the bot is off.
      const off = rng.next();
      const there = compared();
      if (off < 0.2 && backups.length) writeFileSync(path(pick(FOUR)), pick(backups));
      else if (off < 0.3 && there.length) rmSync(path(pick(there)));
      else if (off < 0.4 && there.length) {
        const n = pick(there);
        writeFileSync(path(n), text(n).slice(0, Math.floor(text(n).length * rng.next())));
      } else if (off < 0.45 && there.length) {
        const n = pick(there);
        writeFileSync(path(n), text(n).replace('"riskPct":0.5', '"riskPct":0.9'));
      } else if (r.got.from === 'unclear' || r.file.held) {
        // The owner chooses one file.
        const usable = there.filter((n) => factsOf(text(n)) !== null);
        const choice = usable.length ? pick(usable) : '';
        for (const n of there) if (n !== choice) rmSync(path(n));
      }
    }
  }
  expect(Math.min(seen.file / 150, seen.copy / 25, seen.new / 10, seen.unclear / 40, seen.held / 25, puts / 60)).toBeGreaterThan(1);
});

describe('the history folder is made only in the claim itself, by the run that owns the data folder right then', () => {
  const HISTORY = 'history';
  const locks = () => names().filter((n) => n.includes('.lock-'));
  const claim = (wait = 0) => new StateFile<State>(path(MAIN), stateProblem, 3_600_000, () => clock, stateSummary, { wait, beat: 0, folders: [HISTORY] });
  /** What a change could show of a name: which file it is, its time, its size, and what is in it. */
  const of = (n: string) => {
    if (!existsSync(path(n))) return 'none';
    const f = statSync(path(n));
    return f.isDirectory() ? `folder ${f.ino} ${f.mtimeMs} ${readdirSync(path(n)).sort().join(',')}` : `${f.ino} ${f.size} ${f.mtimeMs} ${text(n)}`;
  };
  /** Every name made, moved or removed, and every write, from now on. */
  function watching(): string[] {
    const seen: string[] = [];
    disk.names = (op, f) => void (op !== 'open' && seen.push(`${op} ${f.slice(dir.length + 1)}`));
    disk.before = (step, f) => void (step !== 'sync' && seen.push(`${step} ${f.slice(dir.length + 1)}`));
    return seen;
  }
  /** Another run takes the folder over: a newer lock, with that run in it. */
  const takeOver = () => writeFileSync(path('neonfx-state.lock-2'), JSON.stringify({ run: 'another-run', process: 1, host: 'elsewhere', started: 'now' }));

  it('a run that claims a folder without one makes it right after its lock, and makes no other folder', () => {
    put(MAIN, whole(), T1);
    const seen = watching();
    const s = claim();
    expect(s.load().from).toBe('file');
    Object.assign(disk, { names: null, before: null });
    expect([s.refused, s.held, s.mayWrite(), s.unmade, statSync(path(HISTORY)).isDirectory(), readdirSync(path(HISTORY))]).toEqual([false, false, 'yes', '', true, []]);
    // First its lock (written through the file it made), then the folder; no other folder at all.
    expect([seen.filter((x) => x.startsWith('mkdir')), seen.indexOf('write ') < seen.indexOf('mkdir history')]).toEqual([['mkdir history'], true]);
  });

  it('a history folder that is there is left exactly as it is', () => {
    put(MAIN, whole(), T1);
    mkdirSync(path(HISTORY));
    writeFileSync(path(`${HISTORY}/EURUSD_H1.csv`), 'time,open,high,low,close\n');
    const before = [of(HISTORY), of(`${HISTORY}/EURUSD_H1.csv`)];
    const seen = watching();
    const s = claim();
    s.load();
    Object.assign(disk, { names: null, before: null });
    expect([s.mayWrite(), seen.filter((x) => x.startsWith('mkdir') || x.includes(HISTORY)), of(HISTORY), of(`${HISTORY}/EURUSD_H1.csv`)]).toEqual(['yes', [], ...before]);
  });

  it('a run that may not use the folder (another run uses it): no lock and no history folder; the folder stays as it was', () => {
    put(MAIN, whole(), T1);
    writeFileSync(path('neonfx-state.lock-1'), JSON.stringify({ run: 'another-run', process: 1, host: 'elsewhere', started: 'now' }));
    // The other run is alive: its lock changes while this one waits.
    let t = 1_000_000;
    disk.stat = (f) => void (f.endsWith('neonfx-state.lock-1') && utimesSync(f, (t += 1), t));
    const before = [names().join(','), of(MAIN), statSync(dir).mtimeMs];
    const seen = watching();
    const s = claim(2000);
    const got = s.load();
    Object.assign(disk, { names: null, before: null, stat: null });
    expect(got.problem).toMatch(/^Another NEONFX bot uses this data folder/);
    expect([s.refused, s.mayWrite(), seen, existsSync(path(HISTORY)), [names().join(','), of(MAIN), statSync(dir).mtimeMs]]).toEqual([true, 'no', [], false, before]);
  });

  it('a run that can not check that it may use the folder (it can not be listed): no lock and no history folder', () => {
    put(MAIN, whole(), T1);
    const before = [names().join(','), statSync(dir).mtimeMs];
    const seen = watching();
    disk.list = (f) => {
      if (f !== dir) return;
      const e = new Error('EACCES: the folder can not be listed, scandir') as NodeJS.ErrnoException;
      e.code = 'EACCES';
      throw e;
    };
    const s = claim();
    const got = s.load();
    Object.assign(disk, { names: null, before: null, list: null });
    expect(got.problem).toMatch(/^This bot can't check whether another bot uses this data folder \(EACCES/);
    expect([s.refused, s.mayWrite(), seen, existsSync(path(HISTORY)), [names().join(','), statSync(dir).mtimeMs]]).toEqual([true, 'no', [], false, before]);
  });

  it('the folder is taken over between the claim and the making of the history folder: nothing is made, and the run does nothing more', () => {
    put(MAIN, whole(), T1);
    // Right after this run made its lock, at the look before the history folder is made.
    disk.list = (f) => void (f === dir && existsSync(path('neonfx-state.lock-1')) && !existsSync(path('neonfx-state.lock-2')) && takeOver());
    const seen = watching();
    const s = claim();
    const got = s.load();
    Object.assign(disk, { names: null, before: null, list: null });
    const other = of('neonfx-state.lock-2');
    expect(got.problem).toMatch(/^Another bot has taken over this data folder \(neonfx-state\.lock-2 is newer than neonfx-state\.lock-1 of this bot\)/);
    // Only its own lock was written (in the claim), and the lock of the other run by the test itself: nothing else.
    expect([s.refused, s.displaced, s.held, s.mayWrite(), existsSync(path(HISTORY)), seen.filter((x) => !['write ', 'write neonfx-state.lock-2'].includes(x))]).toEqual([true, true, true, 'no', false, []]);
    // Nothing more: no save, no beat, no lock given back or removed; the lock of the other run stays as it is.
    expect(s.save(whole((x) => void (x.account = traded(x.account))))).toBe(false);
    s.beat();
    s.release();
    expect([locks(), of('neonfx-state.lock-2')]).toEqual([['neonfx-state.lock-1', 'neonfx-state.lock-2'], other]);
  });

  it('the folder is taken over at the very moment the history folder is made: it is made empty, as the run that owns the folder makes it too; this run sees it at once, removes nothing and does nothing more', () => {
    put(MAIN, whole(), T1);
    disk.names = (op, f) => void (op === 'mkdir' && f === path(HISTORY) && takeOver());
    const s = claim();
    const got = s.load();
    disk.names = null;
    const other = of('neonfx-state.lock-2');
    const made = of(HISTORY);
    expect(got.problem).toMatch(/^Another bot has taken over this data folder/);
    expect([s.refused, s.displaced, s.mayWrite(), readdirSync(path(HISTORY))]).toEqual([true, true, 'no', []]);
    const seen = watching();
    expect(s.save(whole((x) => void (x.account = traded(x.account))))).toBe(false);
    s.beat();
    s.release();
    Object.assign(disk, { names: null, before: null });
    expect([seen, of(HISTORY), of('neonfx-state.lock-2'), locks()]).toEqual([[], made, other, ['neonfx-state.lock-1', 'neonfx-state.lock-2']]);
  });

  for (const [code, once] of [['EACCES', false], ['EIO', false], ['EIO', true]] as const) {
    it(`the folder can not be looked at right after the history folder is made (${code}${once ? ', for that one look only' : ''}): ownership is not proven, so the claim stops: no old lock removed, no beat, nothing given back, nothing written`, async () => {
      put(MAIN, whole(), T1);
      // A lock of an earlier run, given back: a claim that goes on removes it.
      writeFileSync(path('neonfx-state.lock-1'), JSON.stringify({ run: 'earlier-run', process: 1, host: 'here', started: 'then', given: 'then' }));
      const earlier = of('neonfx-state.lock-1');
      const seen: string[] = [];
      let made = false;
      disk.names = (op, f) => {
        if (op === 'mkdir' && f === path(HISTORY)) made = true;
        if (op !== 'open') seen.push(`${op} ${f.slice(dir.length + 1)}`);
      };
      disk.before = (step, f) => void (step !== 'sync' && seen.push(`${step} ${f.slice(dir.length + 1)}`));
      let failed = 0;
      disk.list = (f) => {
        if (f !== dir || !made || (once && failed > 0)) return;
        failed++;
        const e = new Error(`${code}: the folder can not be listed, scandir`) as NodeJS.ErrnoException;
        e.code = code;
        throw e;
      };
      // A beat of 20 ms: one would have come several times in the wait below.
      const s = new StateFile<State>(path(MAIN), stateProblem, 3_600_000, () => clock, stateSummary, { wait: 0, beat: 20, folders: [HISTORY] });
      const got = s.load();
      // From here on the folder answers again: a beat or a give-back that still came would now touch the lock.
      disk.list = null;
      expect(got.problem).toMatch(new RegExp(`^This bot made its lock, but can't check right after that it still owns this data folder \\(${code}: [^)]*\\), so it does nothing: it does not trade, it does not save and it writes over nothing`));
      expect([s.refused, s.held, s.displaced, s.mayWrite(), readdirSync(path(HISTORY))]).toEqual([true, true, false, 'no', []]);
      // Only its own lock (written through the file it made) and the history folder: no old lock removed, nothing else written.
      expect([seen, locks(), of('neonfx-state.lock-1')]).toEqual([['write ', 'mkdir history'], ['neonfx-state.lock-1', 'neonfx-state.lock-2'], earlier]);
      const mine = of('neonfx-state.lock-2');
      await new Promise((r) => setTimeout(r, 150));
      // Even once the folder can be looked at again: no beat, nothing given back, no save.
      expect(s.save(whole((x) => void (x.account = traded(x.account))))).toBe(false);
      s.beat();
      s.release();
      Object.assign(disk, { names: null, before: null });
      expect([of('neonfx-state.lock-2'), of('neonfx-state.lock-1'), seen.slice(2)]).toEqual([mine, earlier, []]);
    });
  }

  it('the history folder can not be made (a disk error): the run keeps the rights of an owner and no more, and says why', () => {
    put(MAIN, whole(), T1);
    disk.names = (op, f) => {
      if (op !== 'mkdir' || f !== path(HISTORY)) return;
      const e = new Error('EIO: i/o error, mkdir') as NodeJS.ErrnoException;
      e.code = 'EIO';
      throw e;
    };
    const s = claim();
    const got = s.load();
    disk.names = null;
    expect([got.from, s.refused, s.held, s.mayWrite(), existsSync(path(HISTORY))]).toEqual(['file', false, false, 'yes', false]);
    expect(s.unmade).toMatch(/^the history folder could not be made \(EIO: /);
    // Another run that starts now is still refused: the failure gives nobody more.
    const second = new StateFile<State>(path(MAIN), stateProblem, 3_600_000, () => clock, stateSummary, { wait: 300, beat: 0, folders: [HISTORY] });
    let t = 2_000_000;
    disk.stat = (f) => void (f.endsWith('neonfx-state.lock-1') && utimesSync(f, (t += 1), t));
    const refused = second.load();
    disk.stat = null;
    expect([refused.problem.startsWith('Another NEONFX bot uses this data folder'), second.mayWrite(), existsSync(path(HISTORY))]).toEqual([true, 'no', false]);
  });
});

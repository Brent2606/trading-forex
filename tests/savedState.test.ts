import { createHash } from 'node:crypto';
import type * as Fs from 'node:fs';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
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

// Waiting for the disk takes most of the time and changes nothing here. The tests of the real bot (botStart) do it.
const disk = vi.hoisted(() => ({ full: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof Fs>();
  const writeFileSync = (f: Fs.PathOrFileDescriptor, d: string | NodeJS.ArrayBufferView) => {
    if (disk.full) throw new Error('ENOSPC: no space left');
    fs.writeFileSync(f, d);
  };
  return { ...fs, writeFileSync, fsyncSync: () => {} };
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
  disk.full = false;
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
    // Also when it is a copy that holds it.
    for (const from of ['file', 'copy']) {
      for (const n of names()) if (n.startsWith('neonfx-state.unsaved-0123456789ab')) rmSync(path(n));
      writeFileSync(path(name), mine);
      if (from === 'copy') rmSync(path(MAIN));
      expect([open().load().from, own(), keptOf()]).toEqual([from, [], 1]);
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

  it('another copy is kept before it is renewed', () => {
    const r = running();
    const theirs = JSON.stringify(whole((s) => void (s.lab.stats.tested = 1)));
    writeFileSync(path(COPY), theirs);
    expect([r.file.changed(), r.save(undefined, 61), text(COPY) === text(MAIN)]).toEqual([false, true, true]);
    expect(names().filter((n) => n.includes('good.original-')).map(text)).toEqual([theirs]);
    expect([r.save(undefined, 61), names().filter((n) => n.includes('original-')).length]).toEqual([true, 1]);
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

  it('two bots on one folder: at least one stops at once, and nothing that either of them saved is lost', () => {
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
      expect([bots.a.file.held && bots.b.file.held]).toEqual([false]);
      const there = contents().join();
      for (const f of facts) expect([order, f, there.includes(`"${f}"`)]).toEqual([order, f, true]);
      const next = new Run();
      expect([order, next.got.from, next.save()]).toEqual([order, 'unclear', false]);
    }
  });
});

it('saves, restarts, forks, backups, damage and deletions in any order: no file is ever chosen that misses something of another one, and none is lost', { timeout: 120_000 }, () => {
  const rng = new Rng(5);
  const pick = <T>(list: readonly T[]) => list[Math.floor(rng.next() * list.length)];
  const FOUR = [MAIN, COPY, `${MAIN}.tmp`, `${COPY}.tmp`];
  /** Everything that a start looks at. */
  const compared = () => names().filter((n) => FOUR.includes(n) || /^neonfx-state\.unsaved-\w{12}\.json$/.test(n));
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
        if (event < 0.08 && backups.length) writeFileSync(path(MAIN), pick(backups)); // put back while the bot runs
        else if (event < 0.12 && files().length) writeFileSync(path(MAIN), text(pick(files())));
        const overwritten = existsSync(path(MAIN)) ? text(MAIN) : null;
        const ok = r.save((s) => void (r.file.held || s.autopilot.blacklist.push(`fact ${++fact}`)), 20);
        if (r.file.held && r.got.from !== 'unclear') seen.held++;
        if (!ok && overwritten !== null) expect([round, turn, text(MAIN) === overwritten]).toEqual([round, turn, true]);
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
  expect(Math.min(seen.file / 150, seen.copy / 25, seen.new / 10, seen.unclear / 40, seen.held / 5)).toBeGreaterThan(1);
});

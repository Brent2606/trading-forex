import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type * as Fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { continues } from '../bot/accountOrder';
import { soon, StateFile } from '../bot/stateFile';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, parseState, TradingEngine, type AccountState, type ClosedTrade } from '../src/core/account';
import { Rng } from '../src/core/rng';
import { load, loadValid, save } from '../src/core/storage';
import { FakeMarket } from './helpers';

/** The bot's state survives damage: nothing unreadable is overwritten, and nothing bad is written. */

/**
 * The disk as the bot sees it. `steps` counts its writes, syncs and renames. At step `cutAt` the
 * power goes out: that write stops halfway, and nothing after it reaches the disk. A sync is
 * counted and not done: that takes most of the time and changes nothing here. The tests of the
 * real bot (botStart) do it.
 */
const disk = vi.hoisted(() => ({ steps: 0, cutAt: Infinity, renamed: null as ((to: string) => void) | null }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof Fs>();
  const step = (last: () => void, run: () => void) => {
    disk.steps++;
    if (disk.steps === disk.cutAt) last();
    if (disk.steps >= disk.cutAt) throw new Error('the power is out');
    run();
  };
  return {
    ...fs,
    writeFileSync: (f: Fs.PathOrFileDescriptor, d: string | NodeJS.ArrayBufferView) => {
      const half = typeof d === 'string' ? d.slice(0, d.length / 2) : Buffer.from(d.buffer, d.byteOffset, d.byteLength >> 1);
      step(() => fs.writeFileSync(f, half), () => fs.writeFileSync(f, d));
    },
    fsyncSync: () => step(() => {}, () => {}),
    renameSync: (a: Fs.PathLike, b: Fs.PathLike) => {
      step(() => {}, () => fs.renameSync(a, b));
      disk.renamed?.(String(b));
    },
  };
});
afterEach(() => Object.assign(disk, { steps: 0, cutAt: Infinity, renamed: null }));

interface State {
  account: unknown;
  savedAt?: number;
}
let dir = '';
let file = '';
let clock = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'neonfx-state-'));
  file = join(dir, 'neonfx-state.json');
  clock = Date.UTC(2026, 11, 1);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const check = (d: Partial<State>) => (parseState(d.account) ? '' : 'the account is not valid');
const open = (every = 3_600_000) => new StateFile<State>(file, check, every, () => clock);
const account = (balance = 9_924.01): AccountState => ({ ...freshState(), balance });
/** The same account later: after one more trade with this result. */
function traded(a: AccountState, net = 10): AccountState {
  const trade: ClosedTrade = { id: a.nextId + 1, positionId: a.nextId, symbol: 'EURUSD', side: 'buy', units: 1000, entry: 1.1, exit: 1.2, openTime: 1, closeTime: 2, pips: 1, gross: net, commission: 0, net, reason: 'tp', r: 1, mfe: 1, mae: 0 };
  return { ...a, balance: a.balance + net, nextId: a.nextId + 2, history: [...a.history, trade] };
}
const names = () => readdirSync(dir).sort();
const kept = (what: string) => names().filter((n) => n.includes(what));
const balance = (d: Partial<State>) => (d.account as AccountState | undefined)?.balance;

describe('the state file', () => {
  it('starts anew without a word when there is none, and comes back after a restart', () => {
    const s = open();
    expect(s.load()).toEqual({ data: {}, from: 'new', problem: '' });
    expect(s.save({ account: account() })).toBe(true);
    expect(s.savedAt).toBe(clock);
    const again = open().load();
    expect(again).toMatchObject({ from: 'file', problem: '' });
    expect(balance(again.data)).toBe(9_924.01);
  });

  const damaged: [string, string][] = [
    ['cut off halfway', '{"account":{"version":1,"bal'],
    ['empty', ''],
    ['only zeros', '\0\0\0\0\0\0\0\0'],
    ['not a state', '[1,2,3]'],
    ['null', 'null'],
    ['without an account', '{"autopilot":{}}'],
    ['with a balance that went wrong', JSON.stringify({ account: { ...freshState(), balance: NaN } })],
  ];
  it.each(damaged)('%s: is kept as it is, and the last good copy is used', (_name, text) => {
    open().save({ account: account() });
    writeFileSync(file, text);
    const s = open();
    const got = s.load();
    expect(got.from).toBe('copy');
    expect(balance(got.data)).toBe(9_924.01);
    expect(got.problem).toContain('can\'t be used');
    // The damaged file is still there, also after the next saves.
    s.save({ account: account(5) });
    const [aside] = kept('unreadable');
    expect(readFileSync(join(dir, aside), 'utf8')).toBe(text);
    expect(got.problem).toContain(aside);
  });

  it('does not start anew when the state file and the copy are both damaged: it waits for its owner, says so, and keeps both', () => {
    writeFileSync(file, 'broken');
    writeFileSync(file.replace('.json', '.good.json'), 'also broken');
    const s = open();
    const got = s.load();
    expect(got).toMatchObject({ data: {}, from: 'unclear' });
    expect(got.problem).toMatch(/^The account can't be known/);
    expect([s.save({ account: account() }), readFileSync(file, 'utf8')]).toEqual([false, 'broken']);
    expect(kept('unreadable').map((n) => readFileSync(join(dir, n), 'utf8')).sort()).toEqual(['also broken', 'broken']);
    for (const n of kept('unreadable')) expect(got.problem).toContain(n);
  });

  it('keeps the same damaged file once, however often the bot restarts', () => {
    open().save({ account: account() });
    writeFileSync(file, 'broken');
    for (let k = 0; k < 5; k++) open().load();
    expect(kept('unreadable')).toHaveLength(1);
    writeFileSync(file, 'broken in another way');
    open().load();
    expect(kept('unreadable')).toHaveLength(2);
  });

  it('waits for its owner when a file is there but can\'t be read, and saves nothing', () => {
    mkdirSync(file); // reading this fails, and not because it is missing
    const s = open();
    const got = s.load();
    expect([got.data, got.from]).toEqual([{}, 'unclear']);
    expect(got.problem).toContain("neonfx-state.json can't be read (EISDIR");
    expect([s.save({ account: account() }), s.error]).toEqual([false, got.problem]);
    expect(names()).toEqual(['neonfx-state.json']);
  });

  it('never writes a state that could not be loaded again, and says why', () => {
    const s = open();
    s.save({ account: account() });
    const before = readFileSync(file, 'utf8');
    expect(s.save({ account: { ...account(), balance: NaN } })).toBe(false);
    expect(s.error).toContain('could not be loaded again');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(s.savedAt).toBe(clock);
    expect(s.save({ account: account(1) })).toBe(true);
    expect(s.error).toBe('');
  });

  it('reports a failed write and leaves the file as it was', () => {
    const s = open();
    s.save({ account: account() });
    const before = readFileSync(file, 'utf8');
    mkdirSync(`${file}.tmp`); // the first step of a write now fails
    clock += 60_000;
    expect(s.save({ account: account(1) })).toBe(false);
    expect(s.error).not.toBe('');
    expect(s.savedAt).toBe(clock - 60_000);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('refreshes the good copy at most once an hour, and still saves when the copy fails', () => {
    const s = open();
    const copy = () => balance(JSON.parse(readFileSync(s.copy, 'utf8')) as State);
    s.save({ account: account(1) });
    clock += 1_800_000;
    s.save({ account: account(2) });
    expect(copy()).toBe(1);
    clock += 1_800_000;
    s.save({ account: account(3) });
    expect(copy()).toBe(3);
    mkdirSync(`${s.copy}.tmp`);
    clock += 3_600_000;
    expect(s.save({ account: account(4) })).toBe(true);
    expect(copy()).toBe(3);
  });
});

describe('when the state file is gone', () => {
  const copyFile = () => file.replace('.json', '.good.json');
  const text = (f: string) => readFileSync(f, 'utf8');
  /** An account with a history behind it, as an earlier run of the bot left it, and then without its file. */
  function lost(): string {
    const s = open();
    s.save({ account: account(1234) });
    rmSync(file);
    // When the file itself was last changed says nothing: a backup that is put back can have any time.
    utimesSync(s.copy, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    return text(s.copy);
  }
  /** The good copy, and how it is kept before anything else happens. */
  const KEPT = expect.stringMatching(/^neonfx-state\.good\.original-[0-9a-f]{12}\.json$/);

  it('goes on with the good copy, says so with its time, and changes nothing on disk yet', () => {
    const copy = lost();
    const got = open().load();
    expect([got.from, balance(got.data)]).toEqual(['copy', 1234]);
    expect(got.problem).toBe(
      `The saved state is missing. Restored from neonfx-state.good.json of 2026-12-01T00:00:00.000Z, kept as ${join(dir, kept('original')[0])}: what happened after that is not in it`,
    );
    expect([names(), text(copyFile()), text(join(dir, kept('original')[0]))]).toEqual([['neonfx-state.good.json', KEPT], copy, copy]);
  });

  it('comes back with the same account after each restart, saved or not', () => {
    const copy = lost();
    for (let k = 0; k < 3; k++) {
      clock += 30_000;
      expect(open().load()).toMatchObject({ from: 'copy', data: { account: { balance: 1234 } } });
      expect([names(), text(copyFile())]).toEqual([['neonfx-state.good.json', KEPT], copy]);
    }
    const s = open();
    const { data } = s.load();
    expect(s.save({ account: traded(data.account as AccountState, 6) })).toBe(true);
    for (let k = 0; k < 2; k++) expect(open().load()).toMatchObject({ from: 'file', problem: '', data: { account: { balance: 1240 } } });
    expect(text(join(dir, kept('original')[0]))).toBe(copy);
  });

  it('leaves the copy alone until the restored state has been saved, and for the first hour', () => {
    const copy = lost();
    const s = open();
    s.load();
    mkdirSync(`${file}.tmp`); // the first step of a write now fails
    for (let k = 0; k < 4; k++) {
      clock += 3_600_000;
      expect([s.save({ account: account(5) }), existsSync(file), text(copyFile()) === copy]).toEqual([false, false, true]);
    }
    rmdirSync(`${file}.tmp`);
    const again = open();
    expect(balance(again.load().data)).toBe(1234);
    expect(again.save({ account: { ...account(), balance: NaN } })).toBe(false);
    clock += 3_599_000;
    expect([again.save({ account: account(6) }), text(copyFile()) === copy]).toEqual([true, true]);
    clock += 1000;
    expect(again.save({ account: account(7) })).toBe(true);
    expect([balance(JSON.parse(text(file)) as State), balance(JSON.parse(text(copyFile())) as State)]).toEqual([7, 7]);
  });

  const broken: [string, string][] = [
    ['cut off halfway', '{"account":{"version":1,"bal'],
    ['empty', ''],
    ['without an account', '{"autopilot":{}}'],
    ['with a balance that went wrong', JSON.stringify({ account: { ...freshState(), balance: NaN } })],
  ];
  it.each(broken)('a copy that is %s, and no state file: the account can not be known, so the bot waits for its owner and keeps the copy as it is', (_name, content) => {
    writeFileSync(copyFile(), content);
    for (let k = 0; k < 2; k++) {
      const s = open();
      const got = s.load();
      expect([got.data, got.from, s.held]).toEqual([{}, 'unclear', true]);
      expect(got.problem).toMatch(/^The account can't be known: no saved state can be used, and a file that may hold one is damaged, so nothing is traded or saved\. neonfx-state\.good\.json can't be used \(.+\)\. Kept as neonfx-state\.good\.unreadable-[0-9a-f]{12}\.json\. Stop the bot/);
      const [aside, ...more] = kept('unreadable');
      expect([more, text(join(dir, aside))]).toEqual([[], content]);
      // Nothing is written: not a new account, and nothing over the copy.
      expect([s.save({ account: account(8) }), text(copyFile()), existsSync(file)]).toEqual([false, content, false]);
    }
    // Once the owner has moved it away, it is a new start.
    for (const n of [copyFile(), ...kept('unreadable').map((n) => join(dir, n))]) rmSync(n);
    expect(open().load()).toEqual({ data: {}, from: 'new', problem: '' });
  });

  it.each(broken)('a state file that is %s, and no copy: the same', (_name, content) => {
    writeFileSync(file, content);
    const s = open();
    expect([s.load().from, s.held, s.save({ account: account(8) }), text(file)]).toEqual(['unclear', true, false, content]);
    expect(s.error).toMatch(/^The account can't be known: no saved state can be used, and a file that may hold one is damaged, so nothing is traded or saved\. neonfx-state\.json can't be used/);
  });

  it('a write that was cut off before it ever had the name of a state says nothing about an account: alone, it is a new start, and it is kept', () => {
    const cut = JSON.stringify({ account: traded(account(1234)) }).slice(0, -1);
    writeFileSync(`${file}.tmp`, cut);
    const s = open();
    const got = s.load();
    expect([got.from, s.held, got.problem]).toEqual(['new', false, expect.stringContaining("neonfx-state.json.tmp can't be used")]);
    expect(kept('unreadable').map((n) => text(join(dir, n)))).toEqual([cut]);
  });

  it('is never a silent new start when something was kept here before', () => {
    lost();
    writeFileSync(file, 'broken');
    expect(open().load().from).toBe('copy');
    for (const n of ['neonfx-state.json', 'neonfx-state.good.json']) rmSync(join(dir, n));
    // Files of something else say nothing about the account.
    for (const n of ['neonfx.log', 'neonfx-state.txt', 'other-0123456789ab.json']) writeFileSync(join(dir, n), '');
    const was = names();
    for (let k = 0; k < 2; k++) {
      const got = open().load();
      expect([got.data, got.from]).toEqual([{}, 'new']);
      expect(got.problem).toBe(`The saved state is missing. There is no good copy, so this is a new start. Kept here: ${[...kept('original'), ...kept('unreadable')].sort().join(', ')}`);
      expect([kept('original').length, kept('unreadable').length, names()]).toEqual([1, 1, was]);
    }
    for (const n of [...kept('original'), ...kept('unreadable')]) rmSync(join(dir, n));
    expect(open().load()).toEqual({ data: {}, from: 'new', problem: '' });
  });

  it('waits for its owner when the copy is there but can\'t be read: it may be fine, or newer', () => {
    for (const main of [null, 'broken', JSON.stringify({ account: account(50) })]) {
      for (const n of names()) rmSync(join(dir, n), { recursive: true });
      if (main !== null) writeFileSync(file, main);
      mkdirSync(copyFile());
      const s = open();
      const got = s.load();
      expect([got.from, got.problem.includes("neonfx-state.good.json can't be read (EISDIR")]).toEqual(['unclear', true]);
      expect([s.save({ account: account(5) }), names().includes('neonfx-state.json'), main === null || text(file) === main]).toEqual([false, main !== null, true]);
    }
  });

  it.each([
    ['gone', null],
    ['damaged', 'broken'],
  ])('with the file %s and no good copy, a write that only missed its name is used, and kept', (_name, content) => {
    for (const bad of [null, 'also broken']) {
      for (const left of [`${file}.tmp`, `${copyFile()}.tmp`]) {
        for (const n of names()) rmSync(join(dir, n));
        if (content !== null) writeFileSync(file, content);
        if (bad !== null) writeFileSync(copyFile(), bad);
        writeFileSync(left, JSON.stringify({ account: account(77) }));
        const got = open().load();
        expect([got.from, balance(got.data)]).toEqual(['copy', 77]);
        expect(got.problem).toContain(`Restored from ${left.slice(dir.length + 1)} of `);
        // It is the good copy now, so the next write can't damage it.
        expect([existsSync(left), balance(JSON.parse(text(copyFile())) as State)]).toEqual([false, 77]);
        expect(balance(open().load().data)).toBe(77);
        for (const was of [content, bad]) if (was !== null) expect(kept('unreadable').map((n) => text(join(dir, n)))).toContain(was);
      }
    }
  });

  it('waits for its owner when any file can\'t be read, also next to a good one', () => {
    for (const locked of ['neonfx-state.json', 'neonfx-state.good.json', 'neonfx-state.json.tmp', 'neonfx-state.good.json.tmp']) {
      for (const n of names()) rmSync(join(dir, n), { recursive: true });
      for (const n of ['neonfx-state.json', 'neonfx-state.good.json']) if (n !== locked) writeFileSync(join(dir, n), JSON.stringify({ account: account(50) }));
      mkdirSync(join(dir, locked));
      const good = names().filter((n) => n !== locked);
      const s = open();
      const got = s.load();
      expect([locked, got.from, balance(got.data), got.problem.includes(`${locked} can't be read (EISDIR`)]).toEqual([locked, 'unclear', 50, true]);
      expect([s.save({ account: account(5) }), ...good.map((n) => text(join(dir, n)))]).toEqual([false, ...good.map(() => JSON.stringify({ account: account(50) }))]);
      expect(kept('original')).toHaveLength(good.length);
    }
  });

  it('never uses a write that was cut off, and keeps it', () => {
    const copy = lost();
    const cut = JSON.stringify({ account: traded(account(1234)) }).slice(0, -1);
    writeFileSync(`${file}.tmp`, cut);
    for (const from of ['copy', 'new']) {
      const got = open().load();
      expect([got.from, got.problem]).toEqual([from, expect.stringContaining("neonfx-state.json.tmp can't be used")]);
      expect([text(join(dir, kept('unreadable')[0])), kept('unreadable').length]).toEqual([cut, 1]);
      if (from === 'copy') expect([balance(got.data), text(copyFile())]).toEqual([1234, copy]);
      for (const n of [...kept('original'), 'neonfx-state.good.json']) rmSync(join(dir, n), { force: true });
    }
  });

  it('keeps a finished write that it does not use: the next write would go over it', () => {
    for (const damaged of [false, true]) {
      for (const n of names()) rmSync(join(dir, n));
      const old = account(1234);
      const s = open();
      s.save({ account: traded(traded(old)) });
      rmSync(file);
      if (damaged) writeFileSync(file, 'broken');
      const left = [old, traded(old)].map((a, k) => [[`${file}.tmp`, `${copyFile()}.tmp`][k], JSON.stringify({ account: a })]);
      for (const [f, content] of left) writeFileSync(f, content);
      for (let k = 0; k < 2; k++) {
        const again = open();
        const got = again.load();
        expect([got.from, balance(got.data)]).toEqual(['copy', 1254]);
        const contents = kept('original').map((n) => text(join(dir, n)));
        expect([contents.length, ...left.map(([, content]) => contents.includes(content)), contents.includes(text(copyFile()))]).toEqual([3, true, true, true]);
        expect(got.problem).toMatch(/what happened after that is not in it\. neonfx-state\.json\.tmp is not used; it is kept as .+\. neonfx-state\.good\.json\.tmp is not used; it is kept as /);
        if (k) expect([again.save({ account: traded(got.data.account as AccountState) }), kept('original').length]).toEqual([true, 3]);
      }
    }
  });

  const start = account(1234);
  const put = (f: string, a: AccountState, savedAt: number) => writeFileSync(f, JSON.stringify({ account: a, savedAt }));
  /** Each beginning, the newest account that is there, and what has to be there for good: everything before a restore. */
  const begins: [string, () => void, AccountState, 'all' | 'broken' | 'none'][] = [
    ['the file is gone', () => void lost(), start, 'all'],
    ['the file is damaged', () => (lost(), writeFileSync(file, 'broken')), start, 'all'],
    ['the file is older than the copy', () => (put(file, start, 1), put(copyFile(), traded(start), 2)), traded(start), 'all'],
    ['the file is older than a finished write', () => (put(file, start, 1), put(copyFile(), start, 1), put(`${file}.tmp`, traded(start), 2)), traded(start), 'all'],
    ['the copy is older than a finished write, and the file is gone', () => (lost(), put(`${file}.tmp`, traded(start), clock + 1)), traded(start), 'all'],
    ['only a finished write is left', () => put(`${file}.tmp`, start, 1), start, 'all'],
    ['the copy is damaged and a finished write is left', () => (writeFileSync(copyFile(), 'broken'), put(`${file}.tmp`, start, 1)), start, 'all'],
    ['the file is good and the copy is damaged', () => (put(file, start, 1), writeFileSync(copyFile(), 'broken')), start, 'broken'],
    ['the file is newer than the copy', () => (put(file, traded(start), 2), put(copyFile(), start, 1)), traded(start), 'none'],
  ];
  it.each(begins)('%s: the power can go out at any step, and the newest account is never lost', { timeout: 120_000 }, (_name, begin, newest, keeps) => {
    const ways = [newest, traded(newest, 1), traded(traded(newest, 1), 1)].map((a) => JSON.stringify(a));
    const run = () => {
      const s = open();
      let a = s.load().data.account as AccountState;
      // The second one also renews the copy.
      for (let k = 0; k < 2; k++) {
        a = traded(a, 1);
        if (!s.save({ account: a })) throw new Error(s.error);
        clock += 3_600_000;
      }
    };
    const begun = clock;
    begin();
    const there = () => names().map((n) => text(join(dir, n)));
    disk.steps = 0;
    run();
    const total = disk.steps;
    expect([total > 8, names().includes('neonfx-state.good.json')]).toEqual([true, true]);
    for (let cut = 1; cut <= total; cut++) {
      for (const n of names()) rmSync(join(dir, n));
      clock = begun;
      begin();
      // Each run of the bot has a name of its own, so these are not the same every time.
      const originals = keeps === 'all' ? there() : keeps === 'broken' ? ['broken'] : [];
      Object.assign(disk, { steps: 0, cutAt: cut });
      try {
        run();
      } catch (e) {
        expect(String(e)).toContain('the power is out');
      }
      expect(disk.steps).toBeGreaterThanOrEqual(cut);
      disk.cutAt = Infinity;
      // Twice: a restart after a restart finds the same.
      for (const again of [1, 2]) {
        const got = open().load();
        expect([cut, again, got.from === 'new' || got.from === 'unclear', ways.includes(JSON.stringify(got.data.account))]).toEqual([cut, again, false, true]);
      }
      for (const o of originals) expect([cut, there().includes(o)]).toEqual([cut, true]);
    }
  });
});

describe('when the state file and its copy are both valid', () => {
  const copyFile = () => file.replace('.json', '.good.json');
  const text = (f: string) => readFileSync(f, 'utf8');
  const put = (f: string, a: AccountState, savedAt?: number) => writeFileSync(f, JSON.stringify({ account: a, ...(savedAt === undefined ? {} : { savedAt }) }));
  const T1 = Date.UTC(2026, 10, 30, 10);
  const T2 = Date.UTC(2026, 10, 30, 12);
  const base = account(1234);
  const newer = traded(traded(base));
  /** Every file with its content. */
  const files = () => Object.fromEntries(names().map((n) => [n, text(join(dir, n))]));
  const originals = () => kept('original').map((n) => text(join(dir, n)));
  /** When the files were last changed, the other way round as well: that must make no difference. */
  const touched = [['2020-01-01', '2030-01-01'], ['2030-01-01', '2020-01-01']];

  it.each(touched)('a newer copy is used, and both are kept as they were (files of %s and %s)', (mainTime, copyTime) => {
    put(file, base, T1);
    put(copyFile(), newer, T2);
    utimesSync(file, new Date(mainTime), new Date(mainTime));
    utimesSync(copyFile(), new Date(copyTime), new Date(copyTime));
    const [main, copy] = [text(file), text(copyFile())];
    for (let k = 0; k < 4; k++) {
      const got = open().load();
      expect([got.from, got.data.account]).toEqual(['copy', newer]);
      expect(got.problem).toMatch(
        /^The saved state of 2026-11-30T10:00:00\.000Z is older than neonfx-state\.good\.json of 2026-11-30T12:00:00\.000Z; it is kept as .+neonfx-state\.original-.+\.json\. Restored from neonfx-state\.good\.json of 2026-11-30T12:00:00\.000Z, kept as .+neonfx-state\.good\.original-.+\.json: what happened after that is not in it$/,
      );
      // Nothing has been overwritten, however often it restarts before the first save.
      expect([text(file), text(copyFile()), originals().sort(), names().length]).toEqual([main, copy, [main, copy].sort(), 4]);
    }
    const s = open();
    s.load();
    const next = traded(newer);
    expect(s.save({ account: next })).toBe(true);
    for (let k = 0; k < 3; k++) expect(open().load()).toMatchObject({ from: 'file', problem: '', data: { account: next } });
    expect(originals().sort()).toEqual([main, copy].sort());
  });

  it.each(touched)('a newer file is used, and only then its copy is replaced (files of %s and %s)', (mainTime, copyTime) => {
    put(file, newer, T2);
    put(copyFile(), base, T1);
    utimesSync(file, new Date(mainTime), new Date(mainTime));
    utimesSync(copyFile(), new Date(copyTime), new Date(copyTime));
    const main = text(file);
    for (let k = 0; k < 4; k++) {
      expect(open().load()).toMatchObject({ from: 'file', problem: '', data: { account: newer } });
      expect(files()).toEqual({ 'neonfx-state.json': main, 'neonfx-state.good.json': main });
    }
  });

  // What the two accounts are to each other, as [the file's, the copy's].
  const other = traded(base, 77);
  const moved: AccountState = { ...base, positions: [{ id: 1000, symbol: 'EURUSD', side: 'buy', units: 1000, entry: 1.1, openTime: 1, sl: 1.09, tp: null, trailPips: null, slPips: null, tpPips: null, trailed: false, openCommission: 0, initialRisk: null, mfe: 0, mae: 0, fromOrder: null }] };
  const pairs: [string, AccountState, AccountState][] = [
    ['the same', base, base],
    ['the same trades, and a stop that was moved', moved, { ...moved, positions: [{ ...moved.positions[0], sl: 1.095 }] }],
    ['more in the file', newer, base],
    ['more in the copy', base, newer],
    ['each went its own way', newer, traded(other, 1)],
    ['another balance with the same trades', newer, { ...newer, balance: newer.balance + 1 }],
    ['a new account in the file', freshState(), { ...newer, balance: 10_020 }],
    ['a new account in the copy', { ...newer, balance: 10_020 }, freshState()],
    ['another start balance', newer, { ...newer, settings: { ...newer.settings, startBalance: 5000 } }],
  ];
  const times: [string, number | undefined, number | undefined][] = [
    ['the file is newer', T2, T1],
    ['the copy is newer', T1, T2],
    ['both have the same time', T1, T1],
    ['there are no times', undefined, undefined],
    ['only the file has a time', T1, undefined],
    ['the time of the copy is not a time', T1, NaN],
  ];
  /**
   * These states are from before saves were numbered, and hold nothing but the account. Which one
   * is used: only when its account holds everything of the other one, and no time speaks against
   * it. A time alone is no proof: two accounts with the same trades and another stop are unclear.
   */
  const used: Record<string, string> = {
    'the same': 'file copy file file file file',
    'the same trades, and a stop that was moved': 'unclear unclear unclear unclear unclear unclear',
    'more in the file': 'file unclear file file file file',
    'more in the copy': 'unclear copy copy copy copy copy',
    'each went its own way': 'unclear unclear unclear unclear unclear unclear',
    'another balance with the same trades': 'unclear unclear unclear unclear unclear unclear',
    'a new account in the file': 'unclear copy copy copy copy copy',
    'a new account in the copy': 'file unclear file file file file',
    'another start balance': 'unclear unclear unclear unclear unclear unclear',
  };
  const all = pairs.flatMap(([what, a, b]) => times.map(([when, ta, tb], k) => [what, when, used[what].split(' ')[k], a, b, ta, tb] as const));
  it.each(all)('%s, %s: %s', (_what, _when, expected, inFile, inCopy, fileTime, copyTime) => {
    put(file, inFile, fileTime);
    put(copyFile(), inCopy, copyTime);
    const before = files();
    const s = open();
    const got = s.load();
    expect(got.from).toBe(expected);
    if (expected !== 'unclear') expect(got.data.account).toEqual(expected === 'file' ? inFile : inCopy);
    if (expected === 'file') return expect([got.problem, text(file)]).toEqual(['', before['neonfx-state.json']]);
    // Anything else leaves both as they are, and keeps them first.
    expect(files()).toMatchObject(before);
    expect(originals().sort()).toEqual([...new Set(Object.values(before))].sort());
    if (expected === 'unclear') expect([s.save({ account: traded(base) }), files()]).toEqual([false, { ...before, ...Object.fromEntries(kept('original').map((n) => [n, text(join(dir, n))])) }]);
  });

  it('two accounts that went their own way: it waits, saves nothing, says what to do, and goes on with the one that is left', () => {
    for (const choice of ['file', 'copy'] as const) {
      for (const n of names()) rmSync(join(dir, n));
      put(file, newer, T1);
      put(copyFile(), traded(other, 1), T2);
      const before = files();
      for (let k = 0; k < 3; k++) {
        const s = open(0);
        const got = s.load();
        expect(got).toMatchObject({ from: 'unclear', problem: s.error });
        expect(got.problem).toBe(
          'It is not clear which saved account is the right one, so nothing is traded or saved. ' +
            'neonfx-state.json: saved 2026-11-30T10:00:00.000Z, balance 1254.00, 2 closed trades, 0 open positions, 0 waiting orders, next number 1005; ' +
            'neonfx-state.good.json: saved 2026-11-30T12:00:00.000Z, balance 1312.00, 2 closed trades, 0 open positions, 0 waiting orders, next number 1005. ' +
            `Kept as ${kept('original').sort((a, b) => a.length - b.length).join(', ')}. ` +
            'Stop the bot, move each file that should not be used to another folder, and start it again',
        );
        for (let n = 0; n < 5; n++) {
          clock += 3_600_000;
          expect([s.save({ account: traded(newer) }), s.savedAt, s.error]).toEqual([false, 0, got.problem]);
        }
        expect(files()).toMatchObject(before);
        expect([names().length, originals().sort()]).toEqual([4, Object.values(before).sort()]);
      }
      // The owner moves one of them away.
      rmSync(choice === 'file' ? copyFile() : file);
      const s = open();
      const got = s.load();
      expect([got.from, got.data.account]).toEqual([choice, choice === 'file' ? newer : traded(other, 1)]);
      expect(s.save({ account: traded(got.data.account as AccountState) })).toBe(true);
      expect(open().load()).toMatchObject({ from: 'file', problem: '' });
      // Also the one that was moved away is still kept.
      expect(Object.values(before).every((x) => originals().includes(x))).toBe(true);
    }
  });

  it('while it waits, what is damaged is kept and named as well', () => {
    put(file, newer, T1);
    put(copyFile(), traded(other, 1), T2);
    const cut = JSON.stringify({ account: traded(newer), savedAt: T2 }).slice(0, -2);
    writeFileSync(`${file}.tmp`, cut);
    const before = files();
    for (let k = 0; k < 2; k++) {
      const got = open().load();
      const [aside, ...more] = kept('unreadable');
      expect([got.from, more, text(join(dir, aside)), originals().length]).toEqual(['unclear', [], cut, 2]);
      expect([got.problem.includes("; neonfx-state.json.tmp can't be used ("), got.problem.includes(`, ${aside}. Stop the bot`)]).toEqual([true, true]);
      expect(files()).toMatchObject(before);
    }
  });

  it('a finished write that only missed its name counts as well: the newest one is used, or it waits', () => {
    const write = () => `${file}.tmp`;
    const cases: [AccountState, number, string][] = [
      [newer, T2, 'copy'], // the power went out before it got its name
      [base, T1 - 1, 'file'],
      [base, T1, 'file'],
      [newer, T1 - 1, 'unclear'],
      [{ ...newer, balance: 1 }, T2, 'unclear'],
    ];
    for (const [a, savedAt, expected] of cases) {
      for (const n of names()) rmSync(join(dir, n));
      put(file, base, T1);
      put(copyFile(), base, T1);
      put(write(), a, savedAt);
      const left = text(write());
      for (let k = 0; k < 2; k++) {
        const s = open();
        const got = s.load();
        expect([expected, savedAt, got.from, (got.data.account as AccountState).nextId]).toEqual([expected, savedAt, expected, expected === 'copy' ? newer.nextId : base.nextId]);
        // It is the good copy now, so that the next write can't go over it.
        if (expected === 'copy') expect([existsSync(write()), text(copyFile())]).toEqual([false, left]);
        if (expected !== 'file') expect(originals()).toContain(left);
        if (expected === 'unclear') expect([s.save({ account: a }), text(write())]).toEqual([false, left]);
      }
    }
  });

  it('a damaged copy or write next to a good file is kept before anything goes over it, and that is said', () => {
    for (const bad of ['neonfx-state.good.json', 'neonfx-state.json.tmp', 'neonfx-state.good.json.tmp']) {
      for (const n of names()) rmSync(join(dir, n));
      put(file, base, T1);
      const cut = JSON.stringify({ account: newer, savedAt: T2 }).slice(0, -2);
      writeFileSync(join(dir, bad), cut);
      const s = open();
      const got = s.load();
      const [aside, ...more] = kept('unreadable');
      expect([got.from, got.data.account, more]).toEqual(['file', base, []]);
      expect([got.problem.startsWith(`${bad} can't be used (`), got.problem.endsWith(`; it is kept as ${join(dir, aside)}`)]).toEqual([true, true]);
      expect(s.save({ account: traded(base) })).toBe(true);
      clock += 3_600_000;
      expect([s.save({ account: traded(traded(base)) }), text(join(dir, aside))]).toEqual([true, cut]);
      expect(open().load()).toMatchObject({ from: 'file', data: { account: traded(traded(base)) } });
    }
  });

  // Thousands of small writes: on a busy computer these take long, so they get more time than the others.
  it('100 power cuts at any moment, with a clock that jumps: it never has to wait, and loses nothing that was saved', { timeout: 180_000 }, () => {
    const rng = new Rng(11);
    const m = new FakeMarket();
    const seen = { new: 0, file: 0, copy: 0, unclear: 0, inLoad: 0 };
    /** The last account that was reported as saved, and the account when the power went out. */
    let saved = freshState(DEFAULT_SETTINGS, { ...DEFAULT_GUARD, enabled: false });
    let memory = saved;
    for (let run = 0; run < 100; run++) {
      Object.assign(disk, { steps: 0, cutAt: 1 + Math.floor(rng.next() * 60) });
      const s = open(600_000);
      let got: ReturnType<typeof s.load>;
      try {
        got = s.load();
      } catch (e) {
        expect(String(e)).toContain('the power is out');
        seen.inLoad++;
        continue;
      }
      seen[got.from]++;
      const loaded = (got.data.account as AccountState | undefined) ?? freshState(DEFAULT_SETTINGS, { ...DEFAULT_GUARD, enabled: false });
      // Everything that was saved, and nothing that never happened.
      expect([run, got.from === 'unclear', got.from === 'new' && saved.nextId > 1001, continues(loaded, saved), continues(memory, loaded)]).toEqual([run, false, false, true, true]);
      const e = new TradingEngine(JSON.parse(JSON.stringify(loaded)) as AccountState, m);
      saved = memory = loaded;
      while (disk.steps < disk.cutAt) {
        clock += Math.round((rng.next() - 0.45) * 4_000_000);
        m.t += 60_000;
        m.set('EURUSD', 1.1 + (rng.next() - 0.5) / 100);
        e.onTick();
        const roll = rng.next();
        const [p] = e.state.positions;
        if (roll < 0.4) e.submit({ symbol: 'EURUSD', side: roll < 0.2 ? 'buy' : 'sell', units: 3000, type: 'market', slPips: 30, trailPips: roll < 0.1 ? 20 : null });
        else if (roll < 0.55) e.submit({ symbol: 'EURUSD', side: 'buy', units: 1000, type: 'limit', price: m.quote('EURUSD')!.bid * 0.998, slPips: 20 });
        else if (roll < 0.7 && p) e.close(p.id, p.units > 1000 ? 1000 : undefined);
        else if (roll < 0.8 && p) e.modify(p.id, { tp: null });
        else if (roll < 0.9 && e.state.orders.length) e.cancelOrder(e.state.orders[0].id);
        memory = JSON.parse(JSON.stringify(e.state)) as AccountState;
        if (s.save({ account: e.state })) saved = memory;
        else expect(s.error).toContain('the power is out');
      }
    }
    // It really got into all of that, and the account has lived through it.
    expect([seen.unclear, seen.file > 25, seen.copy > 25, seen.inLoad > 5, memory.history.length > 100]).toEqual([0, true, true, true, true]);
    expect(kept('original').length).toBeGreaterThan(5);
  });

  it('the power can go out at any step while it keeps what something else has put there: nothing of it is lost, and nothing is chosen', { timeout: 60_000 }, () => {
    for (const name of ['neonfx-state.json', 'neonfx-state.good.json', 'neonfx-state.json.tmp', 'neonfx-state.good.json.tmp', 'neonfx-state.unsaved-0123456789ab.json']) {
      let total = Infinity;
      for (let cut = 1; cut <= total; cut++) {
        for (const n of names()) rmSync(join(dir, n));
        const s = open();
        s.save({ account: base });
        const [mine, copy] = [text(file), text(copyFile())];
        const theirs = JSON.stringify({ account: account(999) }); // not a later moment of the same account
        writeFileSync(join(dir, name), theirs);
        Object.assign(disk, { steps: 0, cutAt: cut });
        expect([name, cut, s.changed(), s.save({ account: newer }), s.held]).toEqual([name, cut, true, false, true]);
        if (disk.steps < cut) total = disk.steps;
        expect(s.lost).toBe(disk.steps >= cut);
        disk.cutAt = Infinity;
        const there = () => names().map((n) => text(join(dir, n)));
        for (let k = 0; k < 2; k++) {
          const next = open();
          expect([name, cut, next.load().from, next.save({ account: newer }), text(join(dir, name))]).toEqual([name, cut, 'unclear', false, theirs]);
          expect(there()).toEqual(expect.arrayContaining([name === 'neonfx-state.json' ? copy : mine, theirs]));
        }
      }
      expect(total).toBeGreaterThan(5);
    }
  });

  it('a time that can not be one is not a time, and breaks nothing', () => {
    for (const savedAt of [1e300, 9e15, 8.7e15, -5, 0, 1.5, '2026', null, {}, [T2]]) {
      for (const n of names()) rmSync(join(dir, n));
      writeFileSync(file, JSON.stringify({ account: base, savedAt }));
      put(copyFile(), newer, T1);
      const s = open();
      // The account itself tells which one is newer, and what is saved next has a real time again.
      expect([savedAt, s.load().from, s.save({ account: traded(newer) })]).toEqual([savedAt, 'copy', true]);
      expect((JSON.parse(text(file)) as State).savedAt).toBe(clock);
      expect(open().load()).toMatchObject({ from: 'file', data: { account: traded(newer) } });
      writeFileSync(copyFile(), JSON.stringify({ account: traded(base, 99), savedAt }));
      expect(open().load().problem).toMatch(/neonfx-state\.good\.json: saved 20\d\d-/); // the time of the file itself
    }
  });

  it('the saved time never goes back, so a clock that does can not make the newest account look old', () => {
    const s = open();
    let a = moved;
    s.save({ account: a }); // the copy is of this moment
    clock -= 86_400_000;
    for (let k = 0; k < 3; k++) s.save({ account: (a = traded(a)) });
    for (let run = 0; run < 3; run++) {
      const again = open();
      expect(again.load()).toMatchObject({ from: 'file', problem: '', data: { account: a } });
      clock -= 86_400_000;
      // Also when nothing in the account got a number: only the numbers of the saves can tell.
      a = { ...a, positions: a.positions.map((p) => ({ ...p, sl: 1.091 + run / 1000 })) };
      expect(again.save({ account: a })).toBe(true);
    }
    expect(open().load()).toMatchObject({ from: 'file', problem: '', data: { account: a } });
    const times = [file, copyFile()].map((f) => (JSON.parse(text(f)) as State).savedAt!);
    expect(times[0]).toBeGreaterThanOrEqual(times[1]);
    expect(s.savedAt).toBeLessThan(times[0]); // the status shows the clock
  });
});

describe('a disk that does not hold what was written to it', () => {
  it('is reported, and what it holds never reaches the good copy', () => {
    const s = open(0); // a copy with every save
    s.save({ account: account(1) });
    const copy = readFileSync(s.copy, 'utf8');
    disk.renamed = (to) => to === file && writeFileSync(file, JSON.stringify({ account: account(666) }));
    clock += 60_000;
    expect(s.save({ account: account(2) })).toBe(false);
    expect([s.error.startsWith('neonfx-state.json does not hold what was written to it, so nothing is traded or saved. '), s.savedAt]).toEqual([true, clock - 60_000]);
    expect(readFileSync(s.copy, 'utf8')).toBe(copy);
    const theirs = JSON.stringify({ account: account(666) });
    expect(kept('original').map((n) => readFileSync(join(dir, n), 'utf8'))).toContain(theirs);
    // It can also be a state that something else wrote at that moment: it is not written over, and the own state is kept.
    disk.renamed = null;
    for (let k = 0; k < 2; k++) expect([s.held, s.save({ account: account(3) }), readFileSync(file, 'utf8'), readFileSync(s.copy, 'utf8')]).toEqual([true, false, theirs, copy]);
    expect(kept('unsaved').filter((n) => !n.includes('original')).map((n) => balance(JSON.parse(readFileSync(join(dir, n), 'utf8')) as State))).toEqual([2]);
    expect(open().load().from).toBe('unclear');
  });

  it('a state file that is gone right after the write is reported, and written again', () => {
    const s = open();
    s.save({ account: account(1) });
    disk.renamed = (to) => to === file && rmSync(file);
    expect([s.save({ account: account(2) }), s.error, s.held]).toEqual([false, 'the file does not hold what was written to it', false]);
    disk.renamed = null;
    expect([s.save({ account: account(3) }), s.error, balance(JSON.parse(readFileSync(file, 'utf8')) as State)]).toEqual([true, '', 3]);
  });

  it('a copy that can\'t be renewed is reported, and the state is still saved', () => {
    const s = open(0);
    expect([s.save({ account: account(1) }), s.copyError]).toEqual([true, '']);
    const copy = readFileSync(s.copy, 'utf8');
    rmSync(s.copy);
    mkdirSync(s.copy); // something that can't be read, and so can't be compared
    expect([s.save({ account: account(2) }), s.error, s.held, s.copyError]).toEqual([true, '', false, expect.stringMatching(/^The good copy can't be renewed: EISDIR/)]);
    expect(balance(JSON.parse(readFileSync(file, 'utf8')) as State)).toBe(2);
    rmdirSync(s.copy);
    writeFileSync(s.copy, copy);
    expect([s.save({ account: account(3) }), s.copyError, balance(JSON.parse(readFileSync(s.copy, 'utf8')) as State)]).toEqual([true, '', 3]);
  });
});

describe('what makes a saved account untrustworthy', () => {
  /** An account with an open position and a waiting order, as it is saved. */
  const saved = () => {
    const m = new FakeMarket();
    const e = new TradingEngine(freshState(DEFAULT_SETTINGS, DEFAULT_GUARD), m);
    e.onTick();
    expect(e.submit({ symbol: 'EURUSD', side: 'buy', units: 1000, type: 'market', slPips: 30, tpPips: 60 }).ok).toBe(true);
    expect(e.submit({ symbol: 'EURUSD', side: 'buy', units: 1000, type: 'limit', price: 1.1, slPips: 30 }).ok).toBe(true);
    return JSON.parse(JSON.stringify(e.state)) as AccountState;
  };

  it('accepts it as it was saved, also without fields that older versions did not have', () => {
    expect(parseState(saved())).toEqual(saved());
    const older = saved() as unknown as Record<string, Record<string, unknown> & Record<string, unknown>[]>;
    delete older.settings.commissionPerLot;
    delete older.guard.maxRiskPct;
    delete older.positions[0].mfe;
    expect(parseState(older)).toMatchObject({ settings: { commissionPerLot: 3.5 }, guard: { maxRiskPct: 2 } });
  });

  type Break = [string, (s: AccountState) => void];
  const bad = null as unknown as number;
  const breaks: Break[] = [
    ['a commission that went wrong (trades would be free)', (s) => void (s.settings.commissionPerLot = bad)],
    ['a stop-out level that went wrong', (s) => void (s.settings.stopOutLevel = bad)],
    ['a leverage of 0', (s) => void (s.settings.leverage = 0)],
    ['a risk limit that went wrong (it would be off)', (s) => void (s.guard.maxRiskPct = bad)],
    ['a daily loss limit that went wrong', (s) => void (s.guard.dailyLossPct = bad)],
    ['a highest number of positions that went wrong', (s) => void (s.guard.maxPositions = bad)],
    ['a stop that is not a price', (s) => void (s.positions[0].sl = 'x' as unknown as number)],
    ['a stop at 0', (s) => void (s.positions[0].sl = 0)],
    ['a position without a size', (s) => void (s.positions[0].units = 0)],
    ['a position without an entry', (s) => void (s.positions[0].entry = 0)],
    ['a cost of a position that went wrong', (s) => void (s.positions[0].openCommission = bad)],
    ['a waiting order without a price', (s) => void (s.orders[0].price = 0)],
    ['a waiting order with a stop of 0 pips', (s) => void (s.orders[0].slPips = 0)],
  ];
  it.each(breaks)('%s', (_name, change) => {
    const s = saved();
    change(s);
    expect(parseState(s)).toBeNull();
  });

  it('starts the trading day again when its first equity went wrong', () => {
    const s = saved();
    s.day.startEquity = bad;
    expect(parseState(s)?.day).toMatchObject({ key: -1, startEquity: s.balance, locked: false });
  });
});

describe('saving soon after something happened', () => {
  it('saves once, after the code that caused it has finished', async () => {
    const seen: string[] = [];
    let owner = 'nobody';
    const save = soon(() => seen.push(owner));
    save(); // the position is open
    save();
    owner = 'the autopilot'; // and only then noted as its own
    expect(seen).toEqual([]);
    await new Promise((r) => setImmediate(r));
    expect(seen).toEqual(['the autopilot']);
    save();
    await new Promise((r) => setImmediate(r));
    expect(seen).toHaveLength(2);
  });
});

describe('the account in the browser', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
  });
  afterEach(() => void vi.unstubAllGlobals());

  it('is used when it is valid, and there is nothing to keep when there is none', () => {
    expect(loadValid('account', parseState)).toEqual({ value: null, kept: false });
    save('account', account(123));
    expect(loadValid('account', parseState)).toMatchObject({ value: { balance: 123 }, kept: false });
    expect([...store.keys()]).toEqual(['neonfx:account']);
  });

  it.each([
    ['cut off', '{"version":1,"bal'],
    ['with a balance that went wrong', JSON.stringify({ ...freshState(), balance: NaN })],
    ['null', 'null'],
    ['empty', ''],
  ])('%s: is kept as it was when a new one takes its place', (_name, text) => {
    store.set('neonfx:account', text);
    expect(loadValid('account', parseState)).toEqual({ value: null, kept: true });
    save('account', account(5));
    expect(load<AccountState>('account')?.balance).toBe(5);
    expect(store.get('neonfx:account-unreadable')).toBe(text);
  });

  it('does not stop the page when the storage is blocked or a check throws', () => {
    store.set('neonfx:account', '{}');
    const broken = () => {
      throw new Error('bad');
    };
    expect(loadValid('account', broken)).toEqual({ value: null, kept: true });
    vi.stubGlobal('localStorage', { getItem: broken, setItem: broken });
    expect(loadValid('account', parseState)).toEqual({ value: null, kept: false });
    vi.stubGlobal('localStorage', { getItem: () => '{}', setItem: broken });
    expect(loadValid('account', parseState)).toEqual({ value: null, kept: false });
  });
});

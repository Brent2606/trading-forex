import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type * as Fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { soon, StateFile } from '../bot/stateFile';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, parseState, TradingEngine, type AccountState } from '../src/core/account';
import { load, loadValid, save } from '../src/core/storage';
import { FakeMarket } from './helpers';

/** The bot's state survives damage: nothing unreadable is overwritten, and nothing bad is written. */

/**
 * The disk as the bot sees it. `steps` counts its writes, syncs and renames. At step `cutAt` the
 * power goes out: that write stops halfway, and nothing after it reaches the disk.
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
    fsyncSync: (fd: number) => step(() => {}, () => fs.fsyncSync(fd)),
    renameSync: (a: Fs.PathLike, b: Fs.PathLike) => {
      step(() => {}, () => fs.renameSync(a, b));
      disk.renamed?.(String(b));
    },
  };
});
afterEach(() => Object.assign(disk, { steps: 0, cutAt: Infinity, renamed: null }));

interface State {
  account: unknown;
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

  it('starts anew only when there is no good copy either, says so, and keeps both', () => {
    writeFileSync(file, 'broken');
    writeFileSync(file.replace('.json', '.good.json'), 'also broken');
    const s = open();
    const got = s.load();
    expect(got).toMatchObject({ data: {}, from: 'new' });
    expect(got.problem).toContain('There is no good copy');
    s.save({ account: account() });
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

  it('does not start when a file that can\'t be read can\'t be kept either', () => {
    mkdirSync(file); // reading this fails, and not because it is missing
    expect(() => open().load()).toThrow();
    expect(existsSync(file)).toBe(true);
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
    utimesSync(s.copy, new Date('2026-11-30T18:00:00Z'), new Date('2026-11-30T18:00:00Z'));
    return text(s.copy);
  }

  it('goes on with the good copy, says so with its time, and changes nothing on disk yet', () => {
    const copy = lost();
    const got = open().load();
    expect([got.from, balance(got.data)]).toEqual(['copy', 1234]);
    expect(got.problem).toBe('The saved state is missing. Restored from neonfx-state.good.json of 2026-11-30T18:00:00.000Z: what happened after that is not in it');
    expect([names(), text(copyFile())]).toEqual([['neonfx-state.good.json'], copy]);
  });

  it('comes back with the same account after each restart, saved or not', () => {
    const copy = lost();
    for (let k = 0; k < 3; k++) {
      clock += 30_000;
      expect(open().load()).toMatchObject({ from: 'copy', data: { account: { balance: 1234 } } });
      expect([names(), text(copyFile())]).toEqual([['neonfx-state.good.json'], copy]);
    }
    const s = open();
    const { data } = s.load();
    expect(s.save({ account: { ...(data.account as AccountState), balance: 1240 } })).toBe(true);
    for (let k = 0; k < 2; k++) expect(open().load()).toMatchObject({ from: 'file', problem: '', data: { account: { balance: 1240 } } });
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
    const again = open();
    expect(balance(again.load().data)).toBe(1234);
    rmdirSync(`${file}.tmp`);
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
  it.each(broken)('a copy that is %s: a new start, which is said, and the copy is kept as it is', (_name, content) => {
    writeFileSync(copyFile(), content);
    for (let k = 0; k < 2; k++) {
      const s = open();
      const got = s.load();
      expect([got.data, got.from]).toEqual([{}, 'new']);
      expect(got.problem).toMatch(/^The saved state is missing\. neonfx-state\.good\.json can't be used \(.+\); it is kept as .+\. There is no good copy, so this is a new start\. Kept here: neonfx-state\.good\.unreadable-[0-9a-f]{12}\.json$/);
      const [aside, ...more] = kept('unreadable');
      expect([more, text(join(dir, aside)), got.problem.split(aside).length]).toEqual([[], content, 3]);
      if (!k) continue;
      for (const b of [8, 9]) {
        expect(s.save({ account: account(b) })).toBe(true);
        clock += 3_600_000;
      }
      expect([text(join(dir, aside)), balance(JSON.parse(text(copyFile())) as State)]).toEqual([content, 9]);
    }
  });

  it('is never a silent new start when something was kept here before', () => {
    lost();
    writeFileSync(file, 'broken');
    writeFileSync(`${file}.tmp`, JSON.stringify({ account: account(77) }));
    expect(open().load().from).toBe('copy');
    for (const n of ['neonfx-state.json', 'neonfx-state.good.json', 'neonfx-state.json.tmp']) rmSync(join(dir, n));
    // Files of something else say nothing about the account.
    for (const n of ['neonfx.log', 'neonfx-state.txt', 'other-0123456789ab.json']) writeFileSync(join(dir, n), '');
    const was = names();
    for (let k = 0; k < 2; k++) {
      const got = open().load();
      expect([got.data, got.from]).toEqual([{}, 'new']);
      expect(got.problem).toBe(`The saved state is missing. There is no good copy, so this is a new start. Kept here: ${[...kept('unused'), ...kept('unreadable')].sort().join(', ')}`);
      expect([kept('unused').length, kept('unreadable').length, names()]).toEqual([1, 1, was]);
    }
    for (const n of [...kept('unused'), ...kept('unreadable')]) rmSync(join(dir, n));
    expect(open().load()).toEqual({ data: {}, from: 'new', problem: '' });
  });

  it('does not start when the copy is there but can\'t be read: it may be fine', () => {
    mkdirSync(copyFile());
    expect(() => open().load()).toThrow(/neonfx-state\.good\.json/);
    expect(names()).toEqual(['neonfx-state.good.json']);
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

  it('prefers the good copy, and never uses a write that was cut off', () => {
    lost();
    writeFileSync(`${file}.tmp`, JSON.stringify({ account: account(77) }));
    expect(balance(open().load().data)).toBe(1234);
    rmSync(copyFile());
    writeFileSync(`${file}.tmp`, JSON.stringify({ account: account(77) }).slice(0, -1));
    const got = open().load();
    expect([got.from, got.problem]).toEqual(['new', expect.stringContaining("neonfx-state.json.tmp can't be used")]);
    expect(kept('unreadable')).toHaveLength(1);
  });

  it('keeps a finished write that it does not use: the next write would go over it', () => {
    for (const damaged of [false, true]) {
      for (const n of names()) rmSync(join(dir, n));
      lost();
      if (damaged) writeFileSync(file, 'broken');
      // Both can hold trades that the copy does not have. One that was cut off holds nothing.
      const left = [`${file}.tmp`, `${copyFile()}.tmp`].map((f, k) => [f, JSON.stringify({ account: account(77 + k) })]);
      for (const [f, content] of left) writeFileSync(f, content);
      for (let k = 0; k < 2; k++) {
        const s = open();
        const got = s.load();
        expect([got.from, balance(got.data)]).toEqual(['copy', 1234]);
        expect(kept('unused').map((n) => text(join(dir, n))).sort()).toEqual(left.map(([, content]) => content));
        for (const n of kept('unused')) expect(got.problem).toContain(n);
        expect(got.problem).toMatch(/of 2026-11-30T18:00:00\.000Z: what happened after that is not in it\. neonfx-state\.json\.tmp is not used; it is kept as .+\. neonfx-state\.good\.json\.tmp is not used; it is kept as /);
        if (!k) continue;
        expect(s.save({ account: account(5) })).toBe(true);
        expect(kept('unused')).toHaveLength(2);
      }
    }
    for (const n of names()) rmSync(join(dir, n));
    lost();
    writeFileSync(`${file}.tmp`, '{"account":');
    expect([open().load().problem.includes('not used'), kept('unused')]).toEqual([false, []]);
    // The same when the write of the state itself is the one that is used.
    for (const n of names()) rmSync(join(dir, n));
    for (const [k, f] of [`${file}.tmp`, `${copyFile()}.tmp`].entries()) writeFileSync(f, JSON.stringify({ account: account(77 + k) }));
    expect([balance(open().load().data), kept('unused').map((n) => balance(JSON.parse(text(join(dir, n))) as State))]).toEqual([77, [78]]);
  });

  const begins: [string, () => void][] = [
    ['the file is gone', () => void lost()],
    ['the file is damaged', () => (lost(), writeFileSync(file, 'broken'))],
    ['a newer finished write is left next to the copy', () => (lost(), writeFileSync(`${file}.tmp`, JSON.stringify({ account: account(1237) })))],
    ['only a finished write is left', () => writeFileSync(`${file}.tmp`, JSON.stringify({ account: account(1234) }))],
    ['the copy is damaged and a finished write is left', () => (writeFileSync(copyFile(), 'broken'), writeFileSync(`${file}.tmp`, JSON.stringify({ account: account(1234) })))],
  ];
  it.each(begins)('%s: the power can go out at any step of the recovery, and the account is never lost', (_name, begin) => {
    const run = () => {
      const s = open();
      const { data } = s.load();
      for (const add of [1, 2, 3]) {
        if (!s.save({ account: { ...(data.account as AccountState), balance: 1234 + add } })) throw new Error(s.error);
        clock += 3_600_000;
      }
    };
    begin();
    disk.steps = 0;
    run();
    const total = disk.steps;
    expect(total).toBeGreaterThan(12);
    for (let cut = 1; cut <= total; cut++) {
      for (const n of names()) rmSync(join(dir, n));
      begin();
      Object.assign(disk, { steps: 0, cutAt: cut });
      try {
        run();
      } catch (e) {
        expect(String(e)).toContain('the power is out');
      }
      expect(disk.steps).toBeGreaterThanOrEqual(cut);
      disk.cutAt = Infinity;
      const got = open().load();
      expect([cut, got.from === 'new', [1234, 1235, 1236, 1237].includes(balance(got.data) ?? 0)]).toEqual([cut, false, true]);
    }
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
    expect([s.error, s.savedAt]).toEqual(['the file does not hold what was written to it', clock - 60_000]);
    expect(readFileSync(s.copy, 'utf8')).toBe(copy);
    disk.renamed = null;
    expect([s.save({ account: account(3) }), s.error]).toEqual([true, '']);
    expect(balance(JSON.parse(readFileSync(s.copy, 'utf8')) as State)).toBe(3);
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

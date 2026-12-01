import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { soon, StateFile } from '../bot/stateFile';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, parseState, TradingEngine, type AccountState } from '../src/core/account';
import { load, loadValid, save } from '../src/core/storage';
import { FakeMarket } from './helpers';

/** The bot's state survives damage: nothing unreadable is overwritten, and nothing bad is written. */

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

  it('keeps the copy of an earlier state when its file was removed for a new start', () => {
    open().save({ account: account(1234) });
    rmSync(file);
    const s = open();
    expect(s.load()).toEqual({ data: {}, from: 'new', problem: '' });
    s.save({ account: account(10_000) });
    const [old] = kept('before-new-start');
    expect(balance(JSON.parse(readFileSync(join(dir, old), 'utf8')) as State)).toBe(1234);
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

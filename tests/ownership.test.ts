import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { build } from 'vite';
import { stateProblem, stateSummary, type Saved } from '../bot/savedState';
import { ANOTHER_BOT } from '../bot/feed';
import { StateFile } from '../bot/stateFile';
import { freshState, parseState } from '../src/core/account';
import { setLang, tr } from '../src/core/i18n';
import { freshAutopilotState } from '../src/core/autopilot';
import { Rng } from '../src/core/rng';

/**
 * At most one bot uses a data folder. Here each bot is a process of its own: the real StateFile
 * with the checks of the bot (tests/stateDriver.ts), started, stopped, killed and frozen at
 * random moments. Only what was really written counts.
 */

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let built = '';
let dir = '';
let file = '';
const running: ChildProcess[] = [];

beforeAll(async () => {
  built = mkdtempSync(join(tmpdir(), 'neonfx-driver-'));
  await build({
    configFile: false,
    logLevel: 'silent',
    build: { ssr: 'tests/stateDriver.ts', outDir: built, emptyOutDir: false, target: 'node20', minify: false, rollupOptions: { output: { entryFileNames: 'state-driver.mjs' } } },
    ssr: { noExternal: true },
  });
});
afterAll(() => rmSync(built, { recursive: true, force: true }));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'neonfx-owner-'));
  file = join(dir, 'neonfx-state.json');
});
afterEach(async () => {
  for (const p of running.splice(0)) await end(p, 'SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

interface Bot {
  p: ChildProcess;
  out: string;
  started: number;
  loaded: { from: string; problem: string; balance: number; held: boolean; at: number } | null;
  /** The balance of its last save that went through, and how many there were. */
  saved: number;
  saves: number;
  held: string | null;
}

/** A bot on `file`, as the real one: it waits `wait` ms for a lock that nothing touches, and touches its own every `beat` ms. */
function bot(wait: number, beat: number): Bot {
  const p = spawn(process.execPath, [join(built, 'state-driver.mjs'), file, String(wait), String(beat)], { env: { PATH: process.env.PATH } });
  running.push(p);
  const b: Bot = { p, out: '', started: Date.now(), loaded: null, saved: 0, saves: 0, held: null };
  let rest = '';
  p.stdout?.on('data', (d: Buffer) => {
    b.out += d.toString();
    const lines = (rest + d.toString()).split('\n');
    rest = lines.pop()!;
    for (const line of lines) {
      const [what, json] = [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)];
      const data: unknown = JSON.parse(json);
      if (what === 'LOADED') b.loaded = { ...(data as NonNullable<Bot['loaded']>), at: Date.now() };
      if (what === 'SAVED') [b.saved, b.saves] = [data as number, b.saves + 1];
      if (what === 'HELD') b.held = data as string;
    }
  });
  p.stderr?.on('data', (d: Buffer) => (b.out += d.toString()));
  return b;
}
async function until(what: () => boolean, ms = 20_000, why = 'it did not happen'): Promise<void> {
  for (const stop = Date.now() + ms; !what(); await pause(5)) if (Date.now() > stop) throw new Error(why);
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function end(p: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  if (p.exitCode !== null || p.signalCode !== null) return;
  // All it said has come in only when its output is closed.
  const gone = new Promise((r) => p.once('close', r));
  p.kill(signal);
  await gone;
}
const names = () => readdirSync(dir).sort();
const locks = () => names().filter((n) => n.includes('.lock-'));
/** A lock that was given back says so itself, and keeps its name (see StateFile.release). */
const givenBack = (name: string) => Boolean((JSON.parse(readFileSync(join(dir, name), 'utf8')) as { given?: unknown }).given);
/** Every run that has a state in one of the files, or a write that is not finished. */
function runs(): Set<string> {
  const found = new Set<string>();
  for (const n of names()) {
    const tmp = /\.([0-9a-f]{16})\.tmp$/.exec(n);
    if (tmp) found.add(tmp[1]);
    if (n.includes('.lock-')) continue;
    try {
      const line = (JSON.parse(readFileSync(join(dir, n), 'utf8')) as { line?: [string, number][] }).line ?? [];
      for (const [run] of line) found.add(run);
    } catch {
      /* not finished, or not a state */
    }
  }
  return found;
}
/** The highest balance in any file: what was saved is in one of them. */
function highest(): number {
  let top = -1;
  for (const n of names()) {
    if (n.includes('.lock-')) continue;
    try {
      top = Math.max(top, parseState((JSON.parse(readFileSync(join(dir, n), 'utf8')) as Saved).account)?.balance ?? -1);
    } catch {
      /* not finished, or not a state */
    }
  }
  return top;
}
/** As the owner reads it on the Dutch dashboard. */
function dutch(text: string): string {
  setLang('nl');
  try {
    return tr(text);
  } finally {
    setLang('en');
  }
}
/** English that would show that a part was not translated. */
const ENGLISH = /stopped without|compares the files|data folder|this bot|Restored from|is older than|it is kept as|is not used|nothing is traded|Kept as|Stop the bot|started \S+ by process/;
const OTHER = /^Another NEONFX bot uses this data folder \(neonfx-state\.lock-\d+, started .+ by process \d+ on .+\), so this one does nothing/;

describe('with bots that are processes of their own', () => {
  it('two bots that start at the same moment: one uses the folder, the other one writes nothing at all', async () => {
    for (let round = 0; round < 8; round++) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      const both = [bot(5000, 50), bot(5000, 50)];
      await until(() => both.every((b) => b.loaded));
      const [owner, other] = both[0].loaded!.held ? [both[1], both[0]] : both;
      expect([owner.loaded!.held, other.loaded!.held, other.loaded!.from]).toEqual([false, true, 'unclear']);
      expect(other.loaded!.problem).toMatch(OTHER);
      // The other one keeps trying to save, and the owner goes on.
      const before = owner.saved;
      await until(() => owner.saved > before + 20);
      expect([owner.held, other.saves, runs().size, locks()]).toEqual([null, 0, 1, ['neonfx-state.lock-1']]);
      await end(other.p, 'SIGTERM');
      expect(other.out).toContain('GIVEN');
      // Stopping the other one gives back nothing that is not its own.
      const now = owner.saved;
      await until(() => owner.saved > now + 20);
      expect([owner.held, runs().size, locks()]).toEqual([null, 1, ['neonfx-state.lock-1']]);
      await end(owner.p, 'SIGTERM');
      expect([locks(), givenBack('neonfx-state.lock-1')]).toEqual([['neonfx-state.lock-1'], true]);
      expect(highest()).toBe(owner.saved);
    }
  });

  it('a second bot next to one that runs does nothing, also when it waits long, and the first one goes on', async () => {
    const first = bot(5000, 50);
    await until(() => first.saves > 10);
    const second = bot(60_000, 50);
    await until(() => second.loaded !== null);
    // It saw the first one alive long before its wait was over.
    expect([second.loaded!.held, second.loaded!.at - second.started < 20_000]).toEqual([true, true]);
    expect(second.loaded!.problem).toMatch(OTHER);
    const was = first.saved;
    await until(() => first.saved > was + 50);
    expect([first.held, second.saves, runs().size]).toEqual([null, 0, 1]);
    await end(second.p, 'SIGTERM');
    await end(first.p, 'SIGTERM');
    expect([highest(), locks(), givenBack('neonfx-state.lock-1')]).toEqual([first.saved, ['neonfx-state.lock-1'], true]);
  });

  it('a bot that was killed in the middle of its saves is taken over only after its lock stood still, and nothing it saved is lost', async () => {
    const rng = new Rng(12);
    let saved = -1;
    for (let round = 0; round < 10; round++) {
      const b = bot(400, 20);
      await until(() => b.loaded !== null);
      expect(b.loaded!.held, `${b.loaded!.problem}\n${names().join('\n')}`).toBe(false);
      // Each start goes on with all that was saved before.
      expect(b.loaded!.balance).toBeGreaterThanOrEqual(saved);
      if (round > 0) {
        expect(b.loaded!.problem).toMatch(/^A bot that used this data folder stopped without giving it back \(neonfx-state\.lock-\d+, started .+\)\. This bot uses it now/);
        expect(dutch(b.loaded!.problem)).toMatch(/^Een bot die deze datamap gebruikte, is gestopt zonder hem vrij te geven \(neonfx-state\.lock-\d+, gestart \S+ door proces \d+ op .+\)\. Deze bot gebruikt hem nu en vergelijkt de bestanden zoals na een stroomstoring/);
        expect(dutch(b.loaded!.problem)).not.toMatch(ENGLISH);
        expect(b.loaded!.at - b.started).toBeGreaterThanOrEqual(400);
      }
      const target = b.loaded!.balance + 1 + Math.floor(rng.next() * 40);
      await until(() => b.saved >= target);
      await pause(rng.next() * 15);
      await end(b.p, 'SIGKILL');
      saved = Math.max(saved, b.saved);
      // Its own lock is the only one, and it is not given back.
      expect(locks()).toEqual([`neonfx-state.lock-${round + 1}`]);
      expect(highest()).toBeGreaterThanOrEqual(saved);
    }
    // A bot that stops as it should gives the folder back: the next one starts at once, without a word.
    const last = bot(400, 20);
    await until(() => last.saved > saved + 5);
    await end(last.p, 'SIGTERM');
    const next = bot(60_000, 20);
    await until(() => next.loaded !== null);
    expect([next.loaded!.held, next.loaded!.from, next.loaded!.problem, next.loaded!.balance]).toEqual([false, 'file', '', last.saved]);
    expect(next.loaded!.at - next.started).toBeLessThan(20_000);
  });

  it('a bot that was frozen and wakes up after another one took over writes over nothing: it stops, and nothing either of them had is lost', async () => {
    const rng = new Rng(5);
    const seen = new Set<string>();
    for (let round = 0; round < 8; round++) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      const frozen = bot(300, 20);
      await until(() => frozen.saves > 5 + Math.floor(rng.next() * 30));
      frozen.p.kill('SIGSTOP');
      const next = bot(300, 20);
      await until(() => next.loaded !== null);
      expect(next.loaded!.held).toBe(false);
      await until(() => next.saved > next.loaded!.balance + 10);
      frozen.p.kill('SIGCONT');
      await until(() => frozen.held !== null, 20_000, `it did not stop:\n${frozen.out}`);
      // Also when it was frozen halfway a save, and sees the files of the other one first.
      expect(frozen.held).toMatch(/^Another bot has taken over this data folder \(neonfx-state\.lock-2 is newer than neonfx-state\.lock-1 of this bot\), so nothing is traded or saved/);
      expect(dutch(frozen.held!)).toMatch(/^Een andere bot heeft deze datamap overgenomen \(neonfx-state\.lock-2 is nieuwer dan neonfx-state\.lock-1 van deze bot\), dus er wordt niet gehandeld en niets opgeslagen\. .+\. Stop de bot, verplaats/);
      expect(dutch(frozen.held!)).not.toMatch(ENGLISH);
      // What it had not saved is kept, unless it already is in what the other one went on with. Then that one goes on.
      await pause(300);
      const unsaved = names().filter((n) => /^neonfx-state\.unsaved-[0-9a-f]{12}\.json$/.test(n));
      expect([next.held !== null, unsaved.length > 0]).toEqual([unsaved.length > 0, next.held !== null]);
      seen.add(next.held ? 'both stopped' : 'the other went on');
      expect(highest()).toBeGreaterThanOrEqual(Math.max(next.saved, frozen.saved));
      await end(frozen.p, 'SIGTERM');
      await end(next.p, 'SIGTERM');
      // A restart goes on only when nothing is in doubt.
      const again = bot(300, 20);
      await until(() => again.loaded !== null);
      if (next.held) {
        expect([again.loaded!.held, again.loaded!.from]).toEqual([true, 'unclear']);
        expect(again.loaded!.problem).toMatch(/^It is not clear which saved account is the right one/);
      } else expect([again.loaded!.held, again.loaded!.from, again.loaded!.problem, again.loaded!.balance]).toEqual([false, 'file', '', next.saved]);
      await end(again.p, 'SIGTERM');
    }
    expect(seen.size).toBeGreaterThan(0);
  });
});

describe('locks that are left behind', () => {
  const state = (balance: number): Saved => ({ version: 1, account: { ...freshState(), balance }, autopilot: freshAutopilotState(), market: { t: 0, rates: null }, lab: { hof: [], stats: {} } });
  const open = (wait = 150) => new StateFile<Saved>(file, stateProblem, 3_600_000, Date.now, stateSummary, { wait, beat: 0 });
  const everything = () => Object.fromEntries(names().map((n) => [n, statSync(join(dir, n)).isDirectory() ? 'folder' : readFileSync(join(dir, n), 'utf8')]));
  /** A bot that was saving, and stopped without giving the folder back, as after a power cut. */
  function stopped(balance = 100): void {
    const s = open(0);
    expect(s.load().from).toBe('new');
    expect(s.save(state(balance))).toBe(true);
  }

  const odd: [string, () => void, string[]][] = [
    ['with the number of a process that does not exist', () => writeFileSync(join(dir, 'neonfx-state.lock-1'), JSON.stringify({ run: 'x', process: 999_999_999, host: hostname(), started: new Date().toISOString() })), []],
    ['with the number of a process that runs: this one', () => writeFileSync(join(dir, 'neonfx-state.lock-1'), JSON.stringify({ run: 'x', process: process.pid, host: hostname(), started: new Date().toISOString() })), []],
    ['that is empty: the power went out while it was made', () => writeFileSync(join(dir, 'neonfx-state.lock-1'), ''), []],
    ['that is damaged', () => writeFileSync(join(dir, 'neonfx-state.lock-1'), '{"run":"x","proc'), []],
    // A folder can't be removed as a file: it stays, and counts for nothing.
    ['that is a folder', () => mkdirSync(join(dir, 'neonfx-state.lock-1')), ['neonfx-state.lock-1']],
  ];
  it.each(odd)('a lock %s counts only by whether it changes: it is taken over after the wait, and nothing else is touched', (_name, make, left) => {
    stopped();
    for (const n of locks()) rmSync(join(dir, n));
    make();
    const before = everything();
    const s = open();
    const started = Date.now();
    const got = s.load();
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect([got.from, got.problem.startsWith('A bot that used this data folder stopped without giving it back (neonfx-state.lock-1'), parseState(got.data.account)?.balance]).toEqual(['file', true, 100]);
    // Its own lock is the only one that counts now; the state files are as they were until it saves.
    const after = everything();
    for (const n of Object.keys({ ...before, ...after })) {
      if (!n.includes('.lock-')) continue;
      delete before[n];
      delete after[n];
    }
    expect([locks(), after]).toEqual([[...left, 'neonfx-state.lock-2'], before]);
    expect(s.save(state(101))).toBe(true);
  });

  it('a lock that was given back: the next bot starts at once, without a word', () => {
    const s = open(0);
    s.load();
    s.save(state(7));
    s.release();
    expect([locks(), givenBack('neonfx-state.lock-1')]).toEqual([['neonfx-state.lock-1'], true]);
    // After it gave the folder back, it writes nothing more.
    expect([s.save(state(8)), s.changed()]).toEqual([false, false]);
    const next = open(60_000);
    const started = Date.now();
    expect(next.load()).toMatchObject({ from: 'file', problem: '' });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(locks()).toEqual(['neonfx-state.lock-2']);
  });

  it('a bot that gives the folder back while the next one waits: that one starts right then, without a word', async () => {
    stopped();
    const lock = join(dir, locks()[0]);
    // The bot of that lock stops as it should a moment later, in a process of its own.
    const stopping = spawn(process.execPath, ['-e', `setTimeout(()=>require('fs').renameSync(${JSON.stringify(lock)},${JSON.stringify(`${lock}.given`)}),300)`]);
    running.push(stopping);
    await pause(50);
    const s = open(5000);
    const started = Date.now();
    const got = s.load();
    expect([got.from, got.problem, parseState(got.data.account)?.balance, locks()]).toEqual(['file', '', 100, ['neonfx-state.lock-2']]);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('a bot whose lock stands still gives the folder back while the next one waits: that one starts right then, without a word', async () => {
    // A bot of its own that does not touch its lock, so the next one waits for it.
    const first = bot(60_000, 0);
    await until(() => first.saves > 5);
    // It is stopped as it should be a moment later, by a process of its own: this one waits meanwhile.
    running.push(spawn(process.execPath, ['-e', `setTimeout(()=>process.kill(${first.p.pid},'SIGTERM'),300)`]));
    await pause(50);
    const s = open(5000);
    const started = Date.now();
    const got = s.load();
    expect([got.from, got.problem, Date.now() - started < 4000, locks()]).toEqual(['file', '', true, ['neonfx-state.lock-2']]);
    await until(() => first.p.exitCode !== null || first.p.signalCode !== null);
    expect([first.out.includes('GIVEN'), highest()]).toEqual([true, first.saved]);
  });

  it('only the newest lock counts: one that was given back after an older one that was not', () => {
    stopped();
    writeFileSync(join(dir, 'neonfx-state.lock-5.given'), '');
    const s = open(60_000);
    const started = Date.now();
    expect(s.load()).toMatchObject({ from: 'file', problem: '' });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(locks()).toEqual(['neonfx-state.lock-6']);
  });

  it('names that only look like a lock are not one, and stay as they are', () => {
    const look = ['neonfx-state.lock-007', 'neonfx-state.lock-', 'neonfx-state.lock-1.old', 'neonfx-state.lock-x'];
    for (const n of look) writeFileSync(join(dir, n), 'mine');
    const s = open(60_000);
    expect(s.load()).toMatchObject({ from: 'new', problem: '' });
    expect(locks()).toEqual([...look, 'neonfx-state.lock-1'].sort());
  });

  it('when there can be no next lock, the bot does nothing', () => {
    stopped();
    for (const n of locks()) rmSync(join(dir, n));
    writeFileSync(join(dir, 'neonfx-state.lock-999999999999999.given'), '');
    const before = everything();
    const s = open(0);
    const got = s.load();
    expect([got.from, s.held, s.save(state(1))]).toEqual(['unclear', true, false]);
    expect(got.problem).toMatch(/^The bot can't claim this data folder, so it does nothing \(neonfx-state\.lock-999999999999999 is the last lock there can be/);
    expect(dutch(got.problem)).toBe('De bot kan deze datamap niet in gebruik nemen, dus hij doet niets (neonfx-state.lock-999999999999999 is het laatst mogelijke slot: verwijder de sloten van bots die gestopt zijn)');
    expect(everything()).toEqual(before);
  });

  it('a bot whose lock is taken away while it runs stops at once, and keeps what it had not saved', () => {
    const s = open(0);
    s.load();
    expect(s.save(state(1))).toBe(true);
    rmSync(join(dir, 'neonfx-state.lock-1'));
    expect(s.changed()).toBe(true);
    expect([s.save(state(2)), s.held]).toEqual([false, true]);
    expect(s.error).toMatch(/^The lock of this bot \(neonfx-state\.lock-1\) is gone or was given back: another bot may use this data folder, so nothing is traded or saved/);
    expect(dutch(s.error)).toMatch(/^Het slot van deze bot \(neonfx-state\.lock-1\) is weg of vrijgegeven: een andere bot kan deze datamap gebruiken, dus er wordt niet gehandeld en niets opgeslagen\. .+ Stop de bot, verplaats/);
    expect(dutch(s.error)).not.toMatch(ENGLISH);
    expect(names().filter((n) => /^neonfx-state\.unsaved-[0-9a-f]{12}\.json$/.test(n)).map((n) => parseState((JSON.parse(readFileSync(join(dir, n), 'utf8')) as Saved).account)?.balance)).toEqual([2]);
    // Also when the lock comes back: once on hold, it stays so.
    writeFileSync(join(dir, 'neonfx-state.lock-1'), '');
    expect([s.save(state(3)), s.held]).toEqual([false, true]);
  });

  it('a bot with a living lock next to it touches nothing, whatever it is asked', async () => {
    stopped();
    const lock = join(dir, locks()[0]);
    // Another process that keeps the lock alive, as a running bot does.
    const toucher = spawn(process.execPath, ['-e', `const fs=require('fs');let t=1e9;setInterval(()=>{try{fs.utimesSync(${JSON.stringify(lock)},++t,t)}catch{}},40)`]);
    running.push(toucher);
    await pause(200);
    const before = everything();
    const s = open(5000);
    const got = s.load();
    expect([got.from, s.held, parseState(got.data.account)?.balance]).toEqual(['unclear', true, 100]);
    expect(got.problem).toMatch(OTHER);
    expect(dutch(got.problem)).toMatch(/^Een andere NEONFX-bot gebruikt deze datamap \(neonfx-state\.lock-1, gestart \S+ door proces \d+ op .+\), dus deze doet niets: hij handelt niet, slaat niets op en schrijft nergens overheen\. Stop een van beide\. Start deze pas opnieuw als de andere gestopt is$/);
    expect(dutch(ANOTHER_BOT)).toBe('De bot staat op pauze: een andere NEONFX-bot gebruikt deze datamap, dus deze doet niets tot hij opnieuw is gestart');
    expect([s.refused, s.save(state(1)), s.changed(), s.lost]).toEqual([true, false, false, false]);
    s.release();
    expect(everything()).toEqual(before);
    expect(existsSync(lock)).toBe(true);
  });
});

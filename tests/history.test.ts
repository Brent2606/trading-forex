import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeHistory } from '../bot/history';

describe('the history folder is made only by the bot that provably owns the data folder', () => {
  let dir = '';
  let history = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'neonfx-history-'));
    history = join(dir, 'history');
  });
  afterEach(() => {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  /** What a change could show of a folder: which file it is, its time, and what is in it. */
  const folder = (p: string) => {
    const f = statSync(p);
    return `${f.ino} ${f.mtimeMs} ${readdirSync(p).sort().join(',')}`;
  };

  it('not there, and the bot owns the data folder: it is made, and that is asked right before', () => {
    const asked: string[] = [];
    const got = makeHistory(history, () => (asked.push('may'), 'yes'));
    expect([got, statSync(history).isDirectory(), readdirSync(history), asked]).toEqual(['', true, [], ['may']]);
  });

  for (const [may, why] of [
    ['no', /^there is no history folder, and this bot may not make one in a data folder that it may not use$/],
    ['unknown', /^there is no history folder, and this bot does not make one while it can't check that it owns its data folder$/],
  ] as const) {
    it(`not there, and the answer is ${may}: nothing is made, and the data folder stays exactly as it was`, () => {
      writeFileSync(join(dir, 'neonfx-state.json'), '{}');
      const before = folder(dir);
      expect(makeHistory(history, () => may)).toMatch(why);
      expect([existsSync(history), folder(dir)]).toEqual([false, before]);
    });
  }

  it('there already: it is left as it is, whatever the answer would be, and nothing is asked', () => {
    mkdirSync(history);
    writeFileSync(join(history, 'EURUSD_H1.csv'), 'time,open,high,low,close\n');
    const before = [folder(dir), folder(history)];
    for (const may of ['yes', 'no', 'unknown'] as const) {
      let asked = 0;
      expect(makeHistory(history, () => (asked++, may))).toBe('');
      expect(asked).toBe(0);
    }
    expect([folder(dir), folder(history)]).toEqual(before);
  });

  it('it can not be made (the data folder may not be written): the reason is given, nothing is made, and nothing breaks', () => {
    chmodSync(dir, 0o500);
    const before = folder(dir);
    expect(makeHistory(history, () => 'yes')).toMatch(/^the history folder could not be made \(EACCES: /);
    expect([existsSync(history), folder(dir)]).toEqual([false, before]);
  });

  it('it never makes the data folder itself: without one, nothing is made', () => {
    const gone = join(dir, 'gone');
    expect(makeHistory(join(gone, 'history'), () => 'yes')).toMatch(/^the history folder could not be made \(ENOENT: /);
    expect(existsSync(gone)).toBe(false);
  });
});

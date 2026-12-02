import { describe, expect, it } from 'vitest';
import { OwnedWrite } from '../bot/ownedWrite';

/** What the bot writes next to its state, and what it says about that. */
function made(answers: ('yes' | 'no' | 'unknown')[], fail = 0) {
  const written: string[] = [];
  const said: [string, string][] = [];
  let left = fail;
  const w = new OwnedWrite<string>(
    'The new pair',
    (v) => {
      if (left-- > 0) throw new Error('ENOSPC: no space left');
      written.push(v);
    },
    () => answers.shift() ?? 'yes',
    () => 'EIO: i/o error, scandir',
    (msg, kind) => void said.push([kind, msg]),
    'Authorise again',
  );
  return { w, written, said };
}

describe('what the bot writes next to its state', () => {
  it('is written at once while the bot owns its folder, and nothing is said', () => {
    const { w, written, said } = made(['yes']);
    w.keep('one');
    expect([written, said, w.pending]).toEqual([['one'], [], false]);
  });

  it('waits in memory while it is not known that the bot owns its folder, the newest one only, and is written at the next yes', () => {
    const { w, written, said } = made(['unknown', 'unknown', 'unknown', 'yes']);
    w.keep('one');
    w.keep('two');
    w.flush();
    expect([written, w.pending]).toEqual([[], true]);
    // Said once, however often it is tried.
    expect(said).toEqual([['warn', "The new pair is not saved yet: this bot can't check now that it still owns its data folder (EIO: i/o error, scandir)"]]);
    w.flush();
    expect([written, w.pending, said.at(-1)]).toEqual([['two'], false, ['ok', 'The new pair is saved']]);
    w.flush(); // nothing waits
    expect(written).toEqual(['two']);
  });

  it('is never written by a bot that lost its folder: it is dropped, and the owner is told what to do', () => {
    const { w, written, said } = made(['unknown', 'no', 'yes']);
    w.keep('one');
    w.flush();
    expect([written, w.pending]).toEqual([[], false]);
    expect(said.at(-1)).toEqual(['err', 'The new pair is not saved: this bot may no longer use its data folder. Authorise again']);
    w.flush();
    expect(written).toEqual([]);
    // Straight away as well.
    const other = made(['no']);
    other.w.keep('x');
    expect([other.written, other.w.pending, other.said.length]).toEqual([[], false, 1]);
  });

  it('a write that fails is tried again at the next flush, and said once', () => {
    const { w, written, said } = made(['yes', 'yes', 'yes'], 2);
    w.keep('one');
    w.flush();
    expect([written, w.pending, said]).toEqual([[], true, [['err', 'The new pair could not be saved (ENOSPC: no space left). It is tried again']]]);
    w.flush();
    expect([written, w.pending, said.at(-1)]).toEqual([['one'], false, ['ok', 'The new pair is saved']]);
  });
});

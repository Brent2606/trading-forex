import type * as Fs from 'node:fs';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../bot/api';

/**
 * Two bots that start at the same moment in an empty data folder each make a token for the
 * terminal. Only one of them may end up in the file, and both bots have to use that one: a bot
 * whose token is not in the file can't be reached from the terminal.
 */

/**
 * Called right before a file is read, written, given its name or renamed (with both names): there
 * another bot can be just faster.
 */
const disk = vi.hoisted(() => ({ before: null as ((file: string, step: 'read' | 'write' | 'link' | 'rename') => void) | null }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof Fs>();
  const writeFileSync = ((file: Fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (typeof file !== 'number') disk.before?.(String(file), 'write');
    return (fs.writeFileSync as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.writeFileSync;
  const readFileSync = ((file: Fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (typeof file !== 'number') disk.before?.(String(file), 'read');
    return (fs.readFileSync as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync;
  const openSync = ((file: Fs.PathLike, flags?: Fs.OpenMode, ...rest: unknown[]) => {
    if (flags === 'r' || flags === undefined) disk.before?.(String(file), 'read');
    return (fs.openSync as (...a: unknown[]) => unknown)(file, flags, ...rest);
  }) as typeof fs.openSync;
  // The token is written whole under a name of its own, and then gets its name with a link.
  const linkSync = ((from: Fs.PathLike, to: Fs.PathLike) => {
    disk.before?.(String(to), 'link');
    return fs.linkSync(from, to);
  }) as typeof fs.linkSync;
  const renameSync = ((from: Fs.PathLike, to: Fs.PathLike) => {
    disk.before?.(String(from), 'rename');
    disk.before?.(String(to), 'rename');
    return fs.renameSync(from, to);
  }) as typeof fs.renameSync;
  return { ...fs, writeFileSync, readFileSync, openSync, linkSync, renameSync };
});

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'neonfx-token-'));
});
afterEach(() => {
  disk.before = null;
  rmSync(dir, { recursive: true, force: true });
});

it('of two bots that start at the same moment in an empty folder, both use the token that is in the file', () => {
  const theirs = 'the-token-of-the-other-bot';
  disk.before = (file, step) => {
    if (!file.endsWith('neonfx-token.txt') || (step !== 'write' && step !== 'link')) return;
    disk.before = null;
    // The other bot writes its token right before this one would.
    writeFileSync(file, `${theirs}\n`);
  };
  const mine = loadOrCreateToken(dir, undefined);
  expect([mine.token, mine.created, readFileSync(join(dir, 'neonfx-token.txt'), 'utf8').trim()]).toEqual([theirs, false, theirs]);
});

it('a token file that holds no usable token is still replaced, as before', () => {
  writeFileSync(join(dir, 'neonfx-token.txt'), 'short\n');
  const t = loadOrCreateToken(dir, undefined);
  expect([t.created, t.token.length >= 20, readFileSync(t.file, 'utf8').trim()]).toEqual([true, true, t.token]);
});

describe('a token file that holds no usable token is never written over blindly', () => {
  const THEIRS = 'the-token-of-the-other-bot';
  const token = () => join(dir, 'neonfx-token.txt');
  const isToken = (f: string) => f.endsWith('neonfx-token.txt');
  const files = () => readdirSync(dir).sort();
  const aside = () => files().filter((n) => /^neonfx-token\.txt\.unusable-[0-9a-f]{12}$/.test(n));
  beforeEach(() => writeFileSync(token(), 'short\n'));

  it('with no one else around: it is replaced by a whole new token, only the owner can read it, and the damaged one is kept aside', () => {
    const t = loadOrCreateToken(dir, undefined);
    expect([t.created, readFileSync(token(), 'utf8'), statSync(token()).mode & 0o777]).toEqual([true, `${t.token}\n`, 0o600]);
    expect([aside().length, aside().map((n) => readFileSync(join(dir, n), 'utf8'))]).toEqual([1, ['short\n']]);
    expect(t.problem).toMatch(/^neonfx-token\.txt held no usable token: it is kept as neonfx-token\.txt\.unusable-[0-9a-f]{12}, and a new token is made$/);
    expect(files().filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('a valid token that another bot writes while this one waits: that one is used, and nothing is written over', () => {
    let reads = 0;
    disk.before = (file, step) => {
      if (step !== 'read' || !isToken(file) || ++reads !== 4) return;
      disk.before = null;
      writeFileSync(file, `${THEIRS}\n`);
    };
    const t = loadOrCreateToken(dir, undefined);
    expect([t.token, t.created, readFileSync(token(), 'utf8'), files()]).toEqual([THEIRS, false, `${THEIRS}\n`, ['neonfx-token.txt']]);
  });

  it('another bot writes a valid token right before this one would replace the damaged file: that one is kept and used', () => {
    disk.before = (file, step) => {
      if (step !== 'rename' || !isToken(file)) return;
      disk.before = null;
      writeFileSync(token(), `${THEIRS}\n`);
    };
    const t = loadOrCreateToken(dir, undefined);
    expect([t.token, t.created, readFileSync(token(), 'utf8'), files()]).toEqual([THEIRS, false, `${THEIRS}\n`, ['neonfx-token.txt']]);
  });

  it('another bot makes a new token file after the damaged one was moved aside: that one is used, and the damaged one stays kept', () => {
    disk.before = (file, step) => {
      if (step !== 'link' || !isToken(file) || existsSync(file)) return;
      disk.before = null;
      writeFileSync(token(), `${THEIRS}\n`);
    };
    const t = loadOrCreateToken(dir, undefined);
    expect([t.token, t.created, readFileSync(token(), 'utf8'), aside().map((n) => readFileSync(join(dir, n), 'utf8'))]).toEqual([THEIRS, false, `${THEIRS}\n`, ['short\n']]);
  });

  it('it can not be read any more while this bot waits: it is never replaced', () => {
    let reads = 0;
    disk.before = (file, step) => {
      if (step !== 'read' || !isToken(file) || ++reads !== 3) return;
      disk.before = null;
      chmodSync(file, 0o000);
    };
    let t: ReturnType<typeof loadOrCreateToken>;
    try {
      t = loadOrCreateToken(dir, undefined);
    } finally {
      chmodSync(token(), 0o600);
    }
    expect([t.created, readFileSync(token(), 'utf8'), files()]).toEqual([false, 'short\n', ['neonfx-token.txt']]);
    expect(t.problem).toMatch(/^neonfx-token\.txt can't be read \(EACCES/);
  });
});

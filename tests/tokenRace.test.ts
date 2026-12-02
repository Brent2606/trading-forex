import type * as Fs from 'node:fs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadOrCreateToken } from '../bot/api';

/**
 * Two bots that start at the same moment in an empty data folder each make a token for the
 * terminal. Only one of them may end up in the file, and both bots have to use that one: a bot
 * whose token is not in the file can't be reached from the terminal.
 */

/** Called right before a file is written, or given its name: there another bot can be just faster. */
const disk = vi.hoisted(() => ({ before: null as ((file: string) => void) | null }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof Fs>();
  const writeFileSync = ((file: Fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    disk.before?.(String(file));
    return (fs.writeFileSync as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.writeFileSync;
  // The token is written whole under a name of its own, and then gets its name with a link.
  const linkSync = ((from: Fs.PathLike, to: Fs.PathLike) => {
    disk.before?.(String(to));
    return fs.linkSync(from, to);
  }) as typeof fs.linkSync;
  return { ...fs, writeFileSync, linkSync };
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
  disk.before = (file) => {
    if (!file.endsWith('neonfx-token.txt')) return;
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

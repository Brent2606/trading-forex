import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { build } from 'vite';

/**
 * Bots that make the terminal token at the same moment, each a process of its own: whatever the
 * order, each one ends with the one token that is in the file, and no file is written over.
 */

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let built = '';
beforeAll(async () => {
  built = mkdtempSync(join(tmpdir(), 'neonfx-token-driver-'));
  await build({
    configFile: false,
    logLevel: 'silent',
    build: { ssr: 'tests/tokenDriver.ts', outDir: built, emptyOutDir: false, target: 'node20', minify: false, rollupOptions: { output: { entryFileNames: 'token-driver.mjs' } } },
    ssr: { noExternal: true },
  });
});
afterAll(() => rmSync(built, { recursive: true, force: true }));

interface Got {
  token: string;
  created: boolean;
  problem: string;
}

/** `n` bots on `dir`, all starting at the same moment. */
async function race(dir: string, n: number): Promise<Got[]> {
  const at = Date.now() + 1500;
  return Promise.all(
    Array.from(
      { length: n },
      () =>
        new Promise<Got>((resolve, reject) => {
          const p = spawn(process.execPath, [join(built, 'token-driver.mjs'), dir, String(at)], { env: { PATH: process.env.PATH } });
          let out = '';
          p.stdout.on('data', (d: Buffer) => (out += d.toString()));
          p.stderr.on('data', (d: Buffer) => (out += d.toString()));
          p.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out) as Got) : reject(new Error(out))));
        }),
    ),
  );
}

it('of bots that start at the same moment in an empty folder, all use the one token that is in the file', async () => {
  for (let round = 0; round < 5; round++) {
    const dir = mkdtempSync(join(tmpdir(), 'neonfx-tokens-'));
    try {
      const got = await race(dir, 4);
      const file = join(dir, 'neonfx-token.txt');
      const onDisk = readFileSync(file, 'utf8').trim();
      expect([round, new Set(got.map((g) => g.token)).size, got[0].token === onDisk, got.filter((g) => g.created).length]).toEqual([round, 1, true, 1]);
      expect([readdirSync(dir), statSync(file).mode & 0o777]).toEqual([['neonfx-token.txt'], 0o600]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

it('two bots that find the same damaged token file at the same moment: both end with the one token on disk, and the damaged one is kept', async () => {
  for (let round = 0; round < 5; round++) {
    const dir = mkdtempSync(join(tmpdir(), 'neonfx-tokens-'));
    try {
      const file = join(dir, 'neonfx-token.txt');
      writeFileSync(file, 'short\n');
      const got = await race(dir, 2);
      const onDisk = readFileSync(file, 'utf8').trim();
      const aside = readdirSync(dir).filter((n) => n !== 'neonfx-token.txt');
      expect([round, new Set(got.map((g) => g.token)).size, got[0].token === onDisk, got.filter((g) => g.created).length]).toEqual([round, 1, true, 1]);
      expect([aside.length, aside.map((n) => readFileSync(join(dir, n), 'utf8')), statSync(file).mode & 0o777]).toEqual([1, ['short\n'], 0o600]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

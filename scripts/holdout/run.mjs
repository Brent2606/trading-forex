#!/usr/bin/env node
/**
 * The only way to run the holdout commands:
 *   node scripts/holdout/run.mjs <record|test|rehearsal|power> [arguments...]
 * Reads the Git state of the checkout that holds this file (not of the current folder), builds a
 * fresh bundle of exactly that command into a new temporary folder with that state written into
 * it, checks that the state did not change during the build, runs the bundle with Node and removes
 * the folder again. record refuses a dirty build and stores the commit it was built from; test also refuses a commit other than the recorded one.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const COMMANDS = ['record', 'test', 'rehearsal', 'power'];
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Git reads ignore every inherited GIT_* setting (such as GIT_DIR or GIT_WORK_TREE), so they see only
// this checkout, and keep Git's own messages off the screen.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });

function gitState() {
  const [top, commit] = git(['rev-parse', '--show-toplevel', 'HEAD']).trim().split('\n');
  if (realpathSync(top) !== realpathSync(root)) throw new Error('another checkout');
  const clean = git(['status', '--porcelain']).trim() === '';
  return { commit, clean };
}

/** Builds scripts/holdout/<command>-cli.ts into `outDir` with `state` written in; returns the bundle path. */
export async function buildCommand(command, outDir, state) {
  if (!COMMANDS.includes(command)) throw new Error(`unknown command ${command}`);
  const { build } = await import('vite');
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    // The command's name switches on only that command's entry; importing it elsewhere runs nothing.
    define: { __HOLDOUT_BUILD__: JSON.stringify(state), __HOLDOUT_COMMAND__: JSON.stringify(command) },
    build: { ssr: join(root, 'scripts', 'holdout', `${command}-cli.ts`), outDir, emptyOutDir: true, rollupOptions: { output: { entryFileNames: `${command}.mjs` } } },
  });
  return join(outDir, `${command}.mjs`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!COMMANDS.includes(command ?? '')) {
    console.error(`usage: node scripts/holdout/run.mjs <${COMMANDS.join('|')}> [arguments...]`);
    return 1;
  }
  const before = gitState();
  const out = mkdtempSync(join(tmpdir(), 'neonfx-holdout-'));
  try {
    const bundle = await buildCommand(command, out, before);
    const after = gitState();
    if (after.commit !== before.commit || after.clean !== before.clean) {
      console.error('refused: the checkout changed during the build');
      return 1;
    }
    const r = spawnSync(process.execPath, [bundle, ...args], { stdio: 'inherit' });
    return r.status ?? 1;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => (process.exitCode = code),
    () => {
      console.error('refused: the command could not be built');
      process.exitCode = 1;
    },
  );
}

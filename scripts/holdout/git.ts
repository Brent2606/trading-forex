/**
 * Git state of the code that runs. The launcher (run.mjs) checks the checkout, builds a fresh
 * bundle from it and writes the commit and cleanliness it built from into the bundle; record and
 * test use only that, never the folder they happen to be started from. Import-safe.
 */
import { Refusal } from './protocol';

export interface GitState {
  commit: string;
  clean: boolean;
}

declare const __HOLDOUT_BUILD__: GitState | undefined;

/** The state this bundle was built from; refuses code that the launcher did not build. */
export function builtGit(): GitState {
  const b = typeof __HOLDOUT_BUILD__ === 'undefined' ? undefined : __HOLDOUT_BUILD__;
  if (!b || typeof b.commit !== 'string' || typeof b.clean !== 'boolean') throw new Refusal('git: this code was not built by scripts/holdout/run.mjs');
  return { commit: b.commit, clean: b.clean };
}

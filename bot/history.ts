import { existsSync, mkdirSync } from 'node:fs';

/**
 * Makes the folder for price files (`history`, in the data folder) when it is not there yet, and
 * only while this bot provably owns the data folder right then (`may` says 'yes', see
 * StateFile.mayWrite). A bot that may not use the folder ('no'), or can't check that now
 * ('unknown'), makes nothing in it. A folder that is there is left as it is, and `may` is then not
 * even asked. Only that one folder is made, never the data folder itself. The bot does this only in
 * its claim, right after its lock (see StateFile.own and Ownership.folders).
 *
 * Returns why it is not there ('' = it is); it never throws. Without it the lab has no price files
 * of its own, and that is all: nothing else depends on it.
 */
export function makeHistory(folder: string, may: () => 'yes' | 'no' | 'unknown'): string {
  if (existsSync(folder)) return '';
  const now = may();
  if (now === 'no') return 'there is no history folder, and this bot may not make one in a data folder that it may not use';
  if (now === 'unknown') return "there is no history folder, and this bot does not make one while it can't check that it owns its data folder";
  try {
    mkdirSync(folder);
    return '';
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return ''; // made meanwhile: it is there
    return `the history folder could not be made (${e instanceof Error ? e.message : String(e)})`;
  }
}

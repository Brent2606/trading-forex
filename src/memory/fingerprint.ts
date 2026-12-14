import type { Genome } from '../core/genome';
import { sha256Hex } from '../core/sha256';

/**
 * The ID of a strategy record that carries a genome: `genome-` and the first 16 hex characters of the SHA-256 of the
 * genome's canonical text. That text is built exactly as genomeId in src/core/genome.ts builds it, from the fields as
 * given (no normalize), with JavaScript's own number formatting.
 */
export function genomeFingerprint(g: Genome): string {
  const text = [g.strategy, ...Object.keys(g.params).sort().map((key) => key + '=' + g.params[key]), g.slAtr, g.tpAtr, g.trend, g.exitOnOpposite ? 1 : 0, g.sessions, g.vol].join('|');
  return 'genome-' + sha256Hex(new TextEncoder().encode(text)).slice(0, 16);
}

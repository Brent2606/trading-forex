import { describe, expect, it } from 'vitest';
import type { Genome } from '../src/core/genome';
import { sha256Hex } from '../src/core/sha256';
import { genomeFingerprint } from '../src/memory/fingerprint';

const BASE: Genome = { strategy: 'ema-cross', params: { fast: 7, slow: 23 }, slAtr: 1.25, tpAtr: 2.5, trend: 50, exitOnOpposite: true, sessions: 31, vol: 2 };

describe('genomeFingerprint', () => {
  it('gives the pinned ID for the pinned genome', () => {
    expect(genomeFingerprint(BASE)).toBe('genome-684767677458d1e3');
    // The same digest straight from the canonical text.
    const text = 'ema-cross|fast=7|slow=23|1.25|2.5|50|1|31|2';
    expect('genome-' + sha256Hex(new TextEncoder().encode(text)).slice(0, 16)).toBe('genome-684767677458d1e3');
  });

  it('does not depend on the order of the parameters', () => {
    expect(genomeFingerprint({ ...BASE, params: { slow: 23, fast: 7 } })).toBe(genomeFingerprint(BASE));
  });

  it('changes when any single field changes', () => {
    const variants: Genome[] = [
      { ...BASE, strategy: 'macd-cross' },
      { ...BASE, params: { fast: 8, slow: 23 } },
      { ...BASE, params: { fast: 7, slow: 24 } },
      { ...BASE, params: { fast: 7, slower: 23 } },
      { ...BASE, params: { fast: 7, slow: 23, signal: 9 } },
      { ...BASE, slAtr: 1.3 },
      { ...BASE, tpAtr: 0 },
      { ...BASE, trend: 100 },
      { ...BASE, exitOnOpposite: false },
      { ...BASE, sessions: 30 },
      { ...BASE, vol: 1 },
    ];
    const ids = new Set([genomeFingerprint(BASE), ...variants.map(genomeFingerprint)]);
    expect(ids.size).toBe(variants.length + 1);
  });

  it('always has the genome- prefix and 16 lowercase hex characters', () => {
    for (const g of [BASE, { ...BASE, params: {} }, { ...BASE, strategy: 'donchian', params: { period: 20 }, vol: 0 as const }]) {
      expect(genomeFingerprint(g)).toMatch(/^genome-[0-9a-f]{16}$/);
    }
  });
});

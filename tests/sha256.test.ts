import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Rng } from '../src/core/rng';
import { Sha256, sha256Hex } from '../src/core/sha256';

/** The lab's own SHA-256 must be exactly SHA-256: the identity of its price data rests on it. */
const node = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const ascii = (s: string) => new TextEncoder().encode(s);
const random = (rng: Rng, n: number) => Uint8Array.from({ length: n }, () => Math.floor(rng.next() * 256));

describe('SHA-256', () => {
  it('gives the standard test vectors (FIPS 180-4)', () => {
    expect(sha256Hex(ascii(''))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex(ascii('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex(ascii('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    // One million times "a", added in pieces of 1000.
    const sha = new Sha256();
    const piece = ascii('a'.repeat(1000));
    for (let k = 0; k < 1000; k++) sha.update(piece);
    expect(sha.hex()).toBe('cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0');
  });

  it('agrees with Node for every length around the block and padding borders', () => {
    const rng = new Rng(1);
    for (let n = 0; n <= 260; n++) {
      const data = random(rng, n);
      expect(sha256Hex(data), `length ${n}`).toBe(node(data));
    }
    for (const n of [1023, 1024, 1025, 65_535, 65_536, 65_537, 200_003]) {
      const data = random(rng, n);
      expect(sha256Hex(data), `length ${n}`).toBe(node(data));
    }
  });

  it('agrees with Node however the data is cut into pieces', () => {
    const rng = new Rng(2);
    for (let round = 0; round < 300; round++) {
      const data = random(rng, Math.floor(rng.next() * 700));
      const sha = new Sha256();
      for (let i = 0; i < data.length; ) {
        const step = Math.floor(rng.next() * 150); // also pieces of length 0
        sha.update(data.subarray(i, i + step));
        i += step;
      }
      expect(sha.hex()).toBe(node(data));
    }
  });

  it('gives another digest for every single changed bit', () => {
    const rng = new Rng(3);
    const data = random(rng, 200);
    const base = sha256Hex(data);
    const seen = new Set([base]);
    for (let bit = 0; bit < data.length * 8; bit++) {
      const copy = data.slice();
      copy[bit >> 3] ^= 1 << (bit & 7);
      seen.add(sha256Hex(copy));
    }
    expect(seen.size).toBe(data.length * 8 + 1);
  });

  it('takes no more bytes once the digest was taken', () => {
    const sha = new Sha256().update(ascii('abc'));
    sha.hex();
    expect(() => sha.update(ascii('d'))).toThrow();
  });
});

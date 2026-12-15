import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HOUR, nyOffsetMs } from '../src/core/time';
import { calendar, DEFAULT_T, weekOf } from '../scripts/holdout/protocol';

describe('calendar', () => {
  it('has the default dates in New York time', () => {
    const c = calendar();
    expect(new Date(c.T).toISOString()).toBe('2027-01-15T22:00:00.000Z');
    expect(new Date(c.start).toISOString()).toBe('2027-01-31T22:00:00.000Z');
    expect(new Date(c.end).toISOString()).toBe('2028-01-14T22:00:00.000Z');
    expect(c.weeks.length).toBe(51);
    expect(c.seed).toBe(20270115);
    expect(c.asOf).toBe('2027-01-15');
    expect(DEFAULT_T).toBe(c.T);
  });
  it('crosses both DST changes at 17:00 New York', () => {
    const c = calendar();
    for (const w of c.weeks.slice(0, 50)) {
      const local = new Date(w + nyOffsetMs(w));
      expect([local.getUTCDay(), local.getUTCHours()]).toEqual([0, 17]);
    }
    // March 2027 (EDT, 21:00 UTC) and November 2027 (EST, 22:00 UTC).
    expect(c.weeks.some((w) => new Date(w).getUTCHours() === 21)).toBe(true);
    const nov = c.weeks.find((w) => new Date(w).toISOString().startsWith('2027-11-07'));
    expect(new Date(nov!).toISOString()).toBe('2027-11-07T22:00:00.000Z');
    const mar = c.weeks.find((w) => new Date(w).toISOString().startsWith('2027-03-14'));
    expect(new Date(mar!).toISOString()).toBe('2027-03-14T21:00:00.000Z');
  });
  it('shifts by whole local weeks only, also into summer time', () => {
    const s = calendar(10);
    expect(new Date(s.T).toISOString()).toBe('2027-03-26T21:00:00.000Z');
    expect(s.seed).toBe(20270326);
    expect(calendar(-1).asOf).toBe('2027-01-08');
    expect(() => calendar(0.5)).toThrow();
  });
  it('places the week boundaries exactly', () => {
    const c = calendar();
    expect(weekOf(c, c.start - 1)).toBe(-1);
    expect(weekOf(c, c.start)).toBe(0);
    expect(weekOf(c, c.weeks[1] - HOUR)).toBe(0);
    expect(weekOf(c, c.weeks[1])).toBe(1);
    expect(weekOf(c, c.end - HOUR)).toBe(49);
    expect(weekOf(c, c.end)).toBe(-1);
  });
});

/**
 * A reference to the holdout scripts, register or results: as one path, as separate path parts
 * (join/resolve('research', 'holdout')), or as a round file name built from pieces ('ronde-' + n).
 * Generic holdout words (the lab's holdout split, 'holdout' alone) are not references.
 */
const q = `['"\`]`;
const HOLDOUT_REF = new RegExp(
  [
    String.raw`(scripts|research)[\\/]+holdout\b`,
    String.raw`${q}(scripts|research)${q}\s*,\s*${q}holdout\b`,
    String.raw`${q}(scripts|research)[\\/]*${q}\s*\+\s*${q}[\\/]*holdout\b`,
    String.raw`${q}ronde-`,
    String.raw`ronde-(\d|\$\{)`,
    String.raw`\.verbruikt\b`,
    String.raw`uitslag\.json`,
  ].join('|'),
);
const refersToHoldout = (source: string) => HOLDOUT_REF.test(source);

describe('isolation from the bot', () => {
  it('the scan recognizes joined, resolved and concatenated register paths, not generic holdout words', () => {
    for (const s of [
      "import { recordRound } from '../../scripts/holdout/record';",
      "readFileSync(join('research', 'holdout', 'ronde-' + n + '.json'))",
      'readdirSync(join("research", "holdout"))',
      'readdirSync(resolve(root, `research`,  `holdout`))',
      "const dir = path.resolve('research' + '/holdout');",
      "readFileSync(`research/holdout/ronde-${n}.json`)",
      "existsSync(join(dir, 'ronde-3.verbruikt'))",
      "readFileSync(join(dir, name + '.verbruikt'))",
      "readFileSync(join(dir, 'ronde-1.uitslag.json'))",
      "import('..\\\\..\\\\scripts\\\\holdout\\\\test')",
    ])
      expect(refersToHoldout(s), s).toBe(true);
    for (const s of [
      'robust: strategies that also passed the holdout first',
      "const split = { train: 0.6, val: 0.2, holdout: 0.2 };",
      "log('holdout-tested rules', e.hold.meanR)",
      "join('research', 'labcheck.ts')",
      "const scripts = 'holdouts are tested in research';",
      "const ronde = 3; // ronde",
    ])
      expect(refersToHoldout(s), s).toBe(false);
  });

  it('nothing under src/ or bot/ imports the holdout scripts or reads their register or results', () => {
    const root = join(__dirname, '..');
    const files: string[] = [];
    const walk = (p: string) => {
      for (const f of readdirSync(p)) {
        const q = join(p, f);
        if (statSync(q).isDirectory()) walk(q);
        else if (/\.(ts|tsx|js|mjs|cjs|json)$/.test(f)) files.push(q);
      }
    };
    walk(join(root, 'src'));
    walk(join(root, 'bot'));
    expect(files.length).toBeGreaterThan(10);
    const bad = files.filter((f) => refersToHoldout(readFileSync(f, 'utf8')));
    expect(bad.map((f) => relative(root, f))).toEqual([]);
  });
});

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settingsIdentity } from '../src/core/dataId';
import { genomeId, randomGenome } from '../src/core/genome';
import { DEFAULT_LAB, scoreSettings } from '../src/core/lab';
import { Rng } from '../src/core/rng';
import { SCORE_RULES } from '../src/core/scoreSettings';
import { HOUR, nyOffsetMs } from '../src/core/time';
import { builtGit, type GitState } from '../scripts/holdout/git';
import { calendar, DEFAULT_T, expectedHour, GROUP_T, holmThresholds, MARKET_HOURS_RULE, marketHours, MAX_DRAWS, MAX_FINANCING_BYTES, MAX_LAB_STATUS_BYTES, MAX_PAIRS, MAX_PRICE_FILE_BYTES, nyLocal, Refusal, REQUIREMENTS, scheduledClosures, seal, sha256, TEST_COSTS, unseal, weekOf, ZERO_LINK } from '../scripts/holdout/protocol';
import { recordRound } from '../scripts/holdout/record';
import { parseBars } from '../scripts/holdout/selection';
import { main as recordMain } from '../scripts/holdout/record-cli';
import { checkHead, cliMessage, FORMAT, markerFile, readChain, readInput, recordFile, resultFile, writeExclusive, type Mode, type RoundRecord } from '../scripts/holdout/registry';
import { computeResult, runTest, validateTestPrices, verifyBeforeTest, type TestDeps } from '../scripts/holdout/test';
import { main as testMain, testCommand } from '../scripts/holdout/test-cli';

const dirs: string[] = [];
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), 'holdout-reg-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const COMMIT = 'c'.repeat(40);
const rng = new Rng(11);
const rules = (n: number) => Array.from({ length: n }, () => {
  const genome = randomGenome(rng);
  return { id: genomeId(genome), genome };
});
const EIGHT = rules(8);
const CONTROLS = { seed: 20270115, draws: 999, rules: rules(200) };

/** A complete record body as record.ts writes it (selection tested in holdoutRecord.test.ts). */
function body(round: number, previous: string, weekShift: number, mode: Mode = 'echt', over: Partial<RoundRecord> = {}): Record<string, unknown> {
  const cal = calendar(weekShift);
  const settings = scoreSettings(DEFAULT_LAB);
  const r: Omit<RoundRecord, 'sha256'> = {
    format: FORMAT,
    mode,
    round,
    selection: 'selectie-1',
    explore: true,
    previousSha256: previous,
    gitCommit: COMMIT,
    scoreRules: SCORE_RULES,
    settingsId: settingsIdentity(settings),
    settings: { ...settings },
    sourceKind: 'history H1',
    data: { pairs: 1, bars: 3000, lastBar: cal.T - HOUR, hash: 'e'.repeat(64), commitment: 'd'.repeat(64) },
    tested: 500,
    timeframe: 'H1',
    pairs: [{ symbol: 'EURUSD', pip: 0.0001, spreadPips: 1, conv: { kind: 'one' } }],
    marketHours: marketHours(cal, ['EURUSD']),
    costs: { ...TEST_COSTS },
    financing: { source: 'broker', asOf: cal.asOf, note: '', pairs: { EURUSD: { longPipsPerNight: 1, shortPipsPerNight: -1 } } },
    decision: { requirements: [...REQUIREMENTS], weeks: 50, alpha: '0.0125', microPerR: 1e6, minTrades: 500, neweyWestLag: 4, baseGroupT: '2.313', groupT: GROUP_T, holmT: holmThresholds() },
    dates: { weekShift, T: cal.T, start: cal.start, end: cal.end, TIso: new Date(cal.T).toISOString(), startIso: new Date(cal.start).toISOString(), endIso: new Date(cal.end).toISOString(), weeks: cal.weeks },
    budget: { roundBp: mode === 'echt' ? 125 : 0, totalBp: 500, usedBeforeBp: mode === 'echt' ? (round - 1) * 125 : 0 },
    eight: EIGHT,
    controls: { ...CONTROLS, seed: cal.seed },
    excluded: 0,
    ...over,
  };
  return r as unknown as Record<string, unknown>;
}

/** A sealed consumption marker as runTest writes it. */
const marker = (round: number, record: string, mode: Mode = 'echt') => seal({ kind: 'verbruikt', format: FORMAT, round, mode, record, at: 0 });

/** Writes rounds 1..n, one year apart, each tested (consumed) except the last when `open`. */
function chainOf(dir: string, n: number, open = true, mode: Mode = 'echt'): string[] {
  let link = ZERO_LINK;
  const files: string[] = [];
  for (let k = 1; k <= n; k++) {
    const text = seal(body(k, link, 53 * (k - 1), mode));
    writeFileSync(join(dir, recordFile(k)), text);
    if (k < n || !open) writeFileSync(join(dir, markerFile(k)), marker(k, sha256(text), mode));
    link = sha256(text);
    files.push(text);
  }
  return files;
}

/** A flat bar: a constant price gives no rule a signal. */
const flat = (t: number, p = 1) => ({ t, o: p, h: p, l: p, c: p, v: 0 });
/** Test prices with a flat bar at every expected hour from 200 hours before the start, none in a closure. */
function complete(weekShift = 0, p = 1, drop?: number): string {
  const cal = calendar(weekShift);
  const closures = scheduledClosures(cal.start, cal.end);
  const out: ReturnType<typeof flat>[] = [];
  for (let t = cal.start - 200 * HOUR; t < cal.end; t += HOUR) if (expectedHour(t, closures) && t !== drop) out.push(flat(t, p));
  return JSON.stringify({ pairs: { EURUSD: out } });
}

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

describe('sealed files', () => {
  it('reject edits, re-serialization and a wrong digest', () => {
    const text = seal({ a: 1, b: 'x' });
    expect(unseal(text)).toMatchObject({ a: 1, b: 'x' });
    expect(() => unseal(text.replace('"x"', '"y"'))).toThrow(/SHA-256/);
    expect(() => unseal(JSON.stringify(JSON.parse(text), null, 1))).toThrow(/canonical/);
    expect(() => unseal(text.trimEnd())).toThrow(/canonical/);
  });
  it('never overwrite', () => {
    const d = fresh();
    writeExclusive(join(d, 'f'), 'a');
    expect(() => writeExclusive(join(d, 'f'), 'b')).toThrow();
    expect(readFileSync(join(d, 'f'), 'utf8')).toBe('a');
  });
});

describe('register chain', () => {
  it('accepts a sound chain of four and its links', () => {
    const d = fresh();
    chainOf(d, 4);
    const c = readChain(d, 'echt');
    expect(c.map((e) => e.record.round)).toEqual([1, 2, 3, 4]);
    expect(c.map((e) => e.record.budget.usedBeforeBp)).toEqual([0, 125, 250, 375]);
  });
  it('detects edited, rehashed, missing and swapped records', () => {
    const d = fresh();
    const files = chainOf(d, 3);
    writeFileSync(join(d, recordFile(2)), files[1].replace('"tested":500', '"tested":501'));
    expect(() => readChain(d, 'echt')).toThrow(/round 2.*SHA-256/);
    // Rehashed: the record seals again, but round 3 no longer links to it.
    const re = JSON.parse(files[1]);
    delete re.sha256;
    re.tested = 501;
    writeFileSync(join(d, recordFile(2)), seal(re));
    expect(() => readChain(d, 'echt')).toThrow(/round 3 does not link/);
    writeFileSync(join(d, recordFile(2)), files[1]);
    renameSync(join(d, recordFile(2)), join(d, 'elders'));
    expect(() => readChain(d, 'echt')).toThrow(/round 2 is missing/);
    renameSync(join(d, 'elders'), join(d, recordFile(2)));
    renameSync(join(d, recordFile(1)), join(d, 'tmp'));
    renameSync(join(d, recordFile(2)), join(d, recordFile(1)));
    renameSync(join(d, 'tmp'), join(d, recordFile(2)));
    expect(() => readChain(d, 'echt')).toThrow(/holds another round number/);
  });
  it('detects a changed last record only against the published digest', () => {
    const d = fresh();
    const [text] = chainOf(d, 1);
    const re = JSON.parse(text);
    delete re.sha256;
    re.tested = 900;
    writeFileSync(join(d, recordFile(1)), seal(re));
    expect(readChain(d, 'echt')).toHaveLength(1);
    const deps: TestDeps = { now: () => calendar().end, git: () => ({ commit: COMMIT, clean: true }), registerDir: d, mode: 'echt', round: 1, anchor: sha256(text), testData: () => '' };
    expect(() => verifyBeforeTest(deps)).toThrow(/published/);
  });
  it('refuses overlap, a fifth round, wrong budget, open rounds and stray files', () => {
    const d = fresh();
    writeFileSync(join(d, recordFile(1)), seal(body(1, ZERO_LINK, 0)));
    writeFileSync(join(d, markerFile(1)), marker(1, sha256(readFileSync(join(d, recordFile(1)), 'utf8'))));
    writeFileSync(join(d, recordFile(2)), seal(body(2, sha256(readFileSync(join(d, recordFile(1)), 'utf8')), 30)));
    expect(() => readChain(d, 'echt')).toThrow(/overlaps/);
    const e = fresh();
    chainOf(e, 4, false);
    writeFileSync(join(e, recordFile(5)), 'x');
    expect(() => readChain(e, 'echt')).toThrow(/more than 4/);
    const f = fresh();
    writeFileSync(join(f, recordFile(1)), seal(body(1, ZERO_LINK, 0, 'echt', { budget: { roundBp: 125, totalBp: 500, usedBeforeBp: 125 } })));
    expect(() => readChain(f, 'echt')).toThrow(/budget/);
    const g = fresh();
    chainOf(g, 2);
    rmSync(join(g, markerFile(1)));
    expect(() => readChain(g, 'echt')).toThrow(/never tested/);
    const h = fresh();
    chainOf(h, 1);
    writeFileSync(join(h, resultFile(1)), 'x');
    expect(() => readChain(h, 'echt')).toThrow(/without its consumption/);
    writeFileSync(join(h, 'ronde-1.kopie'), 'x');
    expect(() => readChain(h, 'echt')).toThrow(/an unknown ronde-\* file/);
  });
  it('keeps rehearsal records out of a real register and the other way round', () => {
    const d = fresh();
    chainOf(d, 1, true, 'repetitie');
    expect(() => readChain(d, 'echt')).toThrow(/repetitie/);
    expect(readChain(d, 'repetitie')[0].record.budget.roundBp).toBe(0);
    const e = fresh();
    chainOf(e, 1);
    expect(() => readChain(e, 'repetitie')).toThrow(/not a rehearsal/);
  });
});

/** The message of a Refusal (anything else fails the test). */
const refused = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(Refusal);
    return (e as Error).message;
  }
  throw new Error('nothing was refused');
};
/** A computation step for tests that pass the marker without the real computation. */
const stub: TestDeps['compute'] = (r) => ({ mode: r.mode, round: r.round, outcome: 'niet te beoordelen', problems: [] });
const MH = marketHours(calendar(0), ['EURUSD'])[0];

describe('the one-time test', () => {
  function setup(over: Partial<RoundRecord> = {}, weekShift = 0) {
    const d = fresh();
    const text = seal(body(1, ZERO_LINK, weekShift, 'echt', over));
    writeFileSync(join(d, recordFile(1)), text);
    const deps: TestDeps = { now: () => calendar(weekShift).end, git: () => ({ commit: COMMIT, clean: true }), registerDir: d, mode: 'echt', round: 1, anchor: sha256(text), testData: () => complete(weekShift), compute: stub };
    return { d, deps };
  }
  it('refuses before the end, dirty or other code, and a rehearsal marker', () => {
    const { d, deps } = setup();
    expect(() => verifyBeforeTest({ ...deps, now: () => calendar().end - 1 })).toThrow(/too early/);
    expect(() => verifyBeforeTest({ ...deps, git: () => ({ commit: COMMIT, clean: false }) })).toThrow(/uncommitted/);
    expect(() => verifyBeforeTest({ ...deps, git: () => ({ commit: 'd'.repeat(40), clean: true }) })).toThrow(/HEAD/);
    expect(() => verifyBeforeTest({ ...deps, round: 2 })).toThrow(/no record/);
    expect(() => verifyBeforeTest({ ...deps, mode: 'repetitie' })).toThrow(/not a rehearsal/);
    expect(readdirSync(d)).toEqual([recordFile(1)]);
  });
  it('refuses any change in the frozen rules, ids, SCORE_RULES, settings or expected market hours', () => {
    const changedGenome = EIGHT.map((e, k) => (k === 3 ? { ...e, genome: { ...e.genome, slAtr: e.genome.slAtr + 0.5 } } : e));
    for (const [over, why] of [
      [{ scoreRules: 'neonfx-rules-0' }, /SCORE_RULES/],
      [{ settingsId: 'other' }, /score settings/],
      [{ settings: { ...scoreSettings(DEFAULT_LAB), minSqn: 9 } }, /score settings/],
      [{ eight: changedGenome }, /no longer means/],
      [{ eight: EIGHT.slice(0, 7) }, /eight/],
      [{ costs: { ...TEST_COSTS, allowShort: false } }, /costs/],
      [{ decision: { ...body(1, ZERO_LINK, 0).decision as RoundRecord['decision'], groupT: '2.000' } }, /thresholds/],
      [{ marketHours: [{ ...MH, expected: MH.expected + 1 }] }, /^frozen: the expected market hours changed$/],
      [{ marketHours: [{ ...MH, closures: MH.closures.slice(1) }] }, /^frozen: the expected market hours changed$/],
      [{ marketHours: [{ ...MH, rule: 'FX-NY-1700-v0' }] }, /^frozen: the expected market hours changed$/],
    ] as [Partial<RoundRecord>, RegExp][]) {
      const { d, deps } = setup(over);
      expect(() => runTest(deps)).toThrow(why);
      expect(readdirSync(d)).toEqual([recordFile(1)]);
    }
    // An unverified id is never repeated: the error names the rule's place.
    const { deps } = setup({ eight: EIGHT.map((e, k) => (k === 5 ? { ...e, id: 'ACC98765432' } : e)) });
    expect(() => verifyBeforeTest(deps)).toThrow(/^register: round 1 eight: rule 5 no longer means the same/);
    expect(() => verifyBeforeTest(deps)).not.toThrow(/98765432/);
  });
  it('consumes the one look first, then refuses every further attempt', () => {
    const { d, deps } = setup();
    const r = runTest(deps);
    expect(r.outcome).toBe('niet te beoordelen');
    expect(existsSync(join(d, markerFile(1)))).toBe(true);
    expect(unseal(readFileSync(join(d, resultFile(1)), 'utf8')).outcome).toBe('niet te beoordelen');
    expect(() => runTest(deps)).toThrow(/tested already/);
    // A racing attempt that passed the checks still cannot create the marker.
    expect(() => writeExclusive(join(d, markerFile(1)), 'x')).toThrow();
    // The register stays valid and the round's window and budget are used up.
    expect(readChain(d, 'echt')[0]).toMatchObject({ consumed: true, result: true });
  });
  it('computes a complete file of flat prices once, with every table, through the real computation', () => {
    const { d, deps } = setup();
    const r = runTest({ ...deps, compute: undefined });
    expect(r).toMatchObject({ outcome: 'niet te beoordelen', problems: [] });
    const t = r.tables!;
    for (const v of ['vast', 'variabel'] as const) expect(t.decision!.variants[v].assess).toEqual({ eightFloor: false, controlsFloor: false, complete: true });
    expect(t.rules).toHaveLength(208);
    expect(t.rules.every((x) => x.vast.trades === 0 && x.variabel.trades === 0 && x.verschil.usd === 0)).toBe(true);
    expect(t.weekly.vast).toHaveLength(50);
    expect(t.weeklyControls.variabel).toHaveLength(50);
    expect(t.controls.vast.trades.median).toBe(0);
    expect(Object.keys(t.financing)).toEqual(['vast', 'variabel', 'vast-dubbel', 'variabel-dubbel']);
    expect(readChain(d, 'echt')[0]).toMatchObject({ consumed: true, result: true });
    expect(unseal(readFileSync(join(d, resultFile(1)), 'utf8')).outcome).toBe('niet te beoordelen');
    expect(refused(() => runTest(deps))).toBe('this round was tested already');
  }, 30_000);
  it('refuses no prices in a window that starts inside a closure at its first expected hour', () => {
    const { d, deps } = setup({}, 99);
    expect(refused(() => runTest({ ...deps, testData: () => '{"pairs":{}}' }))).toBe('test prices: EURUSD: no bar at 2028-12-25T22:00:00.000Z');
    expect(readdirSync(d)).toEqual([recordFile(1)]);
  });
  it('leaves the marker when the computation throws: the round stays used, without a result', () => {
    const { d, deps } = setup();
    expect(() => runTest({ ...deps, compute: () => { throw new Error('boom'); } })).toThrow('boom');
    expect(unseal(readFileSync(join(d, markerFile(1)), 'utf8'))).toMatchObject({ kind: 'verbruikt', format: FORMAT, round: 1, mode: 'echt', record: deps.anchor });
    expect(existsSync(join(d, resultFile(1)))).toBe(false);
    expect(readChain(d, 'echt')[0]).toMatchObject({ consumed: true, result: false });
    expect(refused(() => runTest(deps))).toBe('this round was tested already');
  });
  it('gives ongeldig with only a whitelisted text when the default computation fails', () => {
    const r = unseal(seal(body(1, ZERO_LINK, 0))) as unknown as RoundRecord;
    const fail = (m: string) => computeResult(r, {}, () => { throw new Error(m); });
    expect(fail('bars are not in strictly increasing time order')).toEqual({ mode: 'echt', round: 1, outcome: 'ongeldig', problems: ['bars are not in strictly increasing time order'] });
    expect(fail('private 98765432')).toEqual({ mode: 'echt', round: 1, outcome: 'ongeldig', problems: ['the test could not be computed'] });
  });
  it('keeps all eight and 200 frozen rules whatever the leaderboard does later', () => {
    const { deps } = setup();
    const r = verifyBeforeTest(deps);
    expect(r.eight.map((e) => e.id)).toEqual(EIGHT.map((e) => e.id));
    expect(r.controls.rules).toHaveLength(200);
    expect(MAX_DRAWS).toBe(100_000);
  });
});

describe('sealed markers, published history, complete records and durable writes', () => {
  it('refuses false, empty, swapped or foreign markers and results', () => {
    const d = fresh();
    const texts = chainOf(d, 2);
    const good = readFileSync(join(d, markerFile(1)), 'utf8');
    for (const bad of ['x', '', marker(2, sha256(texts[0])), marker(1, sha256(texts[1])), marker(1, sha256(texts[0]), 'repetitie'), seal({ kind: 'uitslag', format: FORMAT, round: 1, mode: 'echt', record: sha256(texts[0]) })]) {
      writeFileSync(join(d, markerFile(1)), bad);
      expect(() => readChain(d, 'echt'), bad).toThrow(/ronde-1.verbruikt (is damaged|belongs to another)/);
    }
    writeFileSync(join(d, markerFile(1)), good);
    expect(readChain(d, 'echt')).toHaveLength(2);
    writeFileSync(join(d, resultFile(1)), good); // a marker copied over as a result
    expect(() => readChain(d, 'echt')).toThrow(/uitslag.json belongs to another/);
  });

  it('extends only the published history: no altered last record, missing suffix or budget reset', () => {
    const d = fresh();
    const texts = chainOf(d, 2);
    const head = { round: 2, sha256: sha256(texts[1]) };
    expect(() => checkHead(readChain(d, 'echt'), head)).not.toThrow();
    const re = JSON.parse(texts[1]);
    delete re.sha256;
    re.tested = 777;
    writeFileSync(join(d, recordFile(2)), seal(re));
    expect(() => checkHead(readChain(d, 'echt'), head)).toThrow(/round 2 differs from the published one/);
    writeFileSync(join(d, recordFile(2)), texts[1]);
    rmSync(join(d, recordFile(2)));
    expect(existsSync(join(d, markerFile(2)))).toBe(false);
    expect(() => checkHead(readChain(d, 'echt'), head)).toThrow(/holds 1 rounds, the published history 2/);
    expect(() => checkHead(readChain(join(d, 'gone'), 'echt'), head)).toThrow(/holds 0 rounds/);
    expect(() => checkHead(readChain(d, 'echt'), { round: 0 })).toThrow(/holds 1 rounds, the published history 0/);
    expect(() => checkHead([], { round: 0 })).not.toThrow();
  });

  it('refuses incomplete or changed decision rules, selection invariants, dates, financing, market hours and encodings, without a marker', () => {
    const dec = body(1, ZERO_LINK, 0).decision as RoundRecord['decision'];
    const base = body(1, ZERO_LINK, 0) as unknown as RoundRecord;
    const moved = [[MH.closures[0][0] + HOUR, MH.closures[0][1]], MH.closures[1]];
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ decision: { ...dec, requirements: [] } }, /decision rules/],
      [{ decision: { ...dec, minTrades: 400 } }, /decision rules/],
      [{ decision: { ...dec, neweyWestLag: 3 } }, /decision rules/],
      [{ decision: { ...dec, alpha: '0.05' } }, /decision rules/],
      [{ decision: { ...dec, microPerR: 1000 } }, /decision rules/],
      [{ decision: { ...dec, baseGroupT: '2.000' } }, /decision rules/],
      [{ decision: { ...dec, extra: 1 } }, /exactly the keys/],
      [{ selection: 'selectie-2' }, /selectie-1/],
      [{ explore: false }, /explore/],
      [{ timeframe: 'M15' }, /H1/],
      [{ controls: { ...CONTROLS, seed: 20270116 } }, /control seed/],
      [{ controls: { ...CONTROLS, draws: MAX_DRAWS + 1 } }, /draw count/],
      [{ controls: { ...CONTROLS, draws: 199 } }, /draw count/],
      [{ dates: { ...base.dates, TIso: '' } }, /dates other/],
      [{ financing: { ...base.financing, extra: 1 } }, /financing/],
      [{ financing: { ...base.financing, asOf: '2027-01-14' } }, /financing/],
      [{ pairs: [{ ...base.pairs[0], conv: { kind: 'one', x: 1 } }] }, /conv/],
      [{ sourceKind: 'live H1 · ICM 123' }, /source kind/],
      [{ tested: 149 }, /tested/],
      [{ eight: [...EIGHT.slice(0, 7), EIGHT[0]] }, /twice/],
      [{ extra: 1 }, /exactly the keys/],
      [{ marketHours: [] }, /^register: round 1 has malformed market hours$/],
      [{ marketHours: [{ ...MH, extra: 1 }] }, /^register: round 1 market hours must have exactly the keys/],
      [{ marketHours: [{ ...MH, closures: [[5, 5]] }] }, /^register: round 1 has malformed market hours$/],
      [{ marketHours: [{ ...MH, expected: MH.expected - 1 }] }, /^frozen: the expected market hours changed$/],
      [{ marketHours: [{ ...MH, closures: moved }] }, /^frozen: the expected market hours changed$/],
    ];
    for (const [over, why] of cases) {
      const d = fresh();
      const text = seal({ ...base, ...over } as unknown as Record<string, unknown>);
      writeFileSync(join(d, recordFile(1)), text);
      const deps: TestDeps = { now: () => calendar().end, git: () => ({ commit: COMMIT, clean: true }), registerDir: d, mode: 'echt', round: 1, anchor: sha256(text), testData: () => complete(), compute: stub };
      expect(() => runTest(deps), JSON.stringify(over)).toThrow(why);
      expect(readdirSync(d)).toEqual([recordFile(1)]);
    }
    // Exact bytes: a byte order mark or invalid UTF-8 is refused, the hash is over the raw bytes.
    const text = seal(base as unknown as Record<string, unknown>);
    const d = fresh();
    writeFileSync(join(d, recordFile(1)), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]));
    expect(() => readChain(d, 'echt')).toThrow(/not valid JSON|canonical/);
    writeFileSync(join(d, recordFile(1)), Buffer.concat([Buffer.from(text.slice(0, 10)), Buffer.from([0xff]), Buffer.from(text.slice(10))]));
    expect(() => readChain(d, 'echt')).toThrow(/UTF-8/);
  });

  it('writes every byte through short writes and stays used after a failed marker or result write', () => {
    const d = fresh();
    const text = 'é'.repeat(5000);
    let calls = 0;
    writeExclusive(join(d, 'short'), text, (fd, buf, off, len) => (calls++, writeSync(fd, buf as Uint8Array, off as number, Math.min(len as number, 7))));
    expect(readFileSync(join(d, 'short'), 'utf8')).toBe(text);
    expect(calls).toBeGreaterThan(1000);
    expect(() => writeExclusive(join(d, 'zero'), 'abc', () => 0)).toThrow(/could not write/);
    // An interrupted marker: the file exists partially; the round can never be tested again.
    const r = fresh();
    const rec = seal(body(1, ZERO_LINK, 0));
    writeFileSync(join(r, recordFile(1)), rec);
    const prices = complete();
    const deps: TestDeps = { now: () => calendar().end, git: () => ({ commit: COMMIT, clean: true }), registerDir: r, mode: 'echt', round: 1, anchor: sha256(rec), testData: () => prices, compute: stub };
    const half: TestDeps['write'] = (p, t) => writeExclusive(p, t, (fd, buf, off) => {
      writeSync(fd, buf as Uint8Array, off as number, 10);
      throw new Error('disk full');
    });
    expect(() => runTest({ ...deps, write: half })).toThrow(/disk full/);
    expect(() => readChain(r, 'echt')).toThrow(/verbruikt is damaged/);
    expect(() => runTest(deps)).toThrow(/damaged/);
    // A failed result write: the marker is there, nothing can be computed a second time.
    const s = fresh();
    writeFileSync(join(s, recordFile(1)), rec);
    let n = 0;
    const failResult: TestDeps['write'] = (p, t) => {
      if (n++ === 1) throw new Error('result write failed');
      writeExclusive(p, t);
    };
    expect(() => runTest({ ...deps, registerDir: s, write: failResult })).toThrow(/result write failed/);
    expect(readChain(s, 'echt')[0]).toMatchObject({ consumed: true, result: false });
    expect(() => runTest({ ...deps, registerDir: s })).toThrow(/tested already/);
  });

  it('refuses a damaged test price file before any write, quoting nothing of it', () => {
    const d = fresh();
    const rec = seal(body(1, ZERO_LINK, 0));
    writeFileSync(join(d, recordFile(1)), rec);
    const msg = refused(() => runTest({ now: () => calendar().end, git: () => ({ commit: COMMIT, clean: true }), registerDir: d, mode: 'echt', round: 1, anchor: sha256(rec), testData: () => '{"pairs": SENTINEL 98765432' }));
    expect(msg).toBe('test prices: not valid JSON');
    expect(readdirSync(d)).toEqual([recordFile(1)]);
  });

  it('recordRound refuses an exhausted budget and an overlapping window, leaving the register as it is', () => {
    for (const [n, shift, why] of [[4, 212, 'budget: all four rounds are used'], [1, 10, 'this window overlaps an earlier round']] as const) {
      const d = fresh();
      const texts = chainOf(d, n, false);
      const before = readdirSync(d);
      const c = calendar(shift);
      const deps = { now: () => c.T, git: () => ({ commit: COMMIT, clean: true }), registerDir: d, mode: 'echt' as const, head: { round: n, sha256: sha256(texts[n - 1]) }, snapshotText: '', devText: '', financingText: '', weekShift: shift };
      expect(refused(() => recordRound(deps))).toBe(why);
      expect(readdirSync(d)).toEqual(before);
    }
  });
});

describe('expected market hours (choice A)', () => {
  const iso = (t: number) => new Date(t).toISOString();
  it('closes 24 and 31 December from 12:00 to 17:00 the next day, New York time, for every year', () => {
    expect(MARKET_HOURS_RULE).toBe('FX-NY-1700-v1');
    expect(iso(nyLocal(2027, 11, 24, 12))).toBe('2027-12-24T17:00:00.000Z');
    expect(iso(nyLocal(2028, 0, 1, 17))).toBe('2028-01-01T22:00:00.000Z');
    const cs = scheduledClosures(Date.UTC(2027, 11, 1), Date.UTC(2030, 1, 1));
    expect(cs).toEqual([2027, 2028, 2029].flatMap((y) => [[nyLocal(y, 11, 24, 12), nyLocal(y, 11, 25, 17)], [nyLocal(y, 11, 31, 12), nyLocal(y + 1, 0, 1, 17)]]));
    const rows: [number, number, number, number, boolean][] = [
      [2027, 11, 24, 11, true], [2027, 11, 24, 12, false], [2027, 11, 25, 16, false], [2027, 11, 25, 17, false],
      [2027, 11, 31, 11, true], [2027, 11, 31, 12, false], [2028, 0, 1, 16, false], [2028, 0, 1, 17, false],
      [2028, 11, 24, 11, false], [2028, 11, 24, 17, false], [2028, 11, 25, 16, false], [2028, 11, 25, 17, true],
      [2028, 11, 31, 17, false], [2029, 0, 1, 16, false], [2029, 0, 1, 17, true],
      [2029, 11, 24, 11, true], [2029, 11, 24, 12, false], [2029, 11, 25, 16, false], [2029, 11, 25, 17, true],
      [2029, 11, 31, 11, true], [2029, 11, 31, 12, false], [2030, 0, 1, 16, false], [2030, 0, 1, 17, true],
    ];
    for (const [y, m, d, h, want] of rows) expect(expectedHour(nyLocal(y, m, d, h), cs), `${y}-${m + 1}-${d} ${h}:00`).toBe(want);
  });
  it('freezes per pair the intersecting closures, unclipped and in order, and the count of expected hours', () => {
    const at = (k: number, symbols = ['EURUSD']) => marketHours(calendar(k), symbols);
    const span = (h: { closures: [number, number][] }) => h.closures.map(([a, b]) => [iso(a), iso(b)]);
    const two = at(0, ['EURUSD', 'GBPUSD']);
    expect(two.map((h) => [h.symbol, h.rule, h.expected])).toEqual([['EURUSD', 'FX-NY-1700-v1', 5990], ['GBPUSD', 'FX-NY-1700-v1', 5990]]);
    expect(span(two[0])).toEqual([['2027-12-24T17:00:00.000Z', '2027-12-25T22:00:00.000Z'], ['2027-12-31T17:00:00.000Z', '2028-01-01T22:00:00.000Z']]);
    // Independent copies: changing one pair's entry leaves the other.
    two[0].closures[0][0] = 0;
    two[0].closures.pop();
    expect(span(two[1])).toEqual(span(at(0)[0]));
    const c0 = calendar(0);
    let open = 0;
    for (let h = c0.start; h < c0.end; h += HOUR) if (expectedHour(h, [])) open++;
    expect(open).toBe(6000);
    expect(at(53)[0].expected).toBe(5952);
    expect(span(at(53)[0])).toEqual([['2028-12-24T17:00:00.000Z', '2028-12-25T22:00:00.000Z'], ['2028-12-31T17:00:00.000Z', '2029-01-01T22:00:00.000Z']]);
    const c99 = calendar(99);
    expect(iso(c99.start)).toBe('2028-12-24T22:00:00.000Z');
    const h99 = at(99)[0];
    expect(h99.expected).toBe(5952);
    expect(h99.closures[0][0]).toBeLessThan(c99.start);
    let first = c99.start;
    while (!expectedHour(first, h99.closures)) first += HOUR;
    expect(iso(first)).toBe('2028-12-25T22:00:00.000Z');
  });
});

describe('the built commands (Vite SSR bundles)', () => {
  it('the command entry modules run nothing when imported: no output, no exit status, no files', async () => {
    vi.resetModules();
    const log = vi.spyOn(console, 'log');
    const err = vi.spyOn(console, 'error');
    const code = process.exitCode;
    const argv = process.argv;
    const d = fresh();
    process.argv = [argv[0], argv[1], join(d, 'reg'), '1', 'a'.repeat(64), join(d, 'p.json')];
    try {
      const mods = [await import('../scripts/holdout/record-cli'), await import('../scripts/holdout/test-cli')];
      for (const m of mods) expect(typeof m.main).toBe('function');
      expect(log).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(code);
      expect(readdirSync(d)).toEqual([]);
    } finally {
      process.argv = argv;
      process.exitCode = code;
      log.mockRestore();
      err.mockRestore();
    }
  });
  it('refuses code that the launcher did not build', () => {
    expect(refused(() => builtGit())).toBe('git: this code was not built by scripts/holdout/run.mjs');
  });
  it('the measurement and rehearsal entry modules run nothing when imported: no output, no exit status, no files', async () => {
    vi.resetModules();
    const log = vi.spyOn(console, 'log');
    const err = vi.spyOn(console, 'error');
    const code = process.exitCode;
    const argv = process.argv;
    const d = fresh();
    const tmp = process.env.TMPDIR;
    // Every temporary folder the rehearsal could create is counted, and tmpdir() points into d.
    const made: unknown[] = [];
    vi.doMock('node:fs', async (importOriginal) => {
      const fs = await importOriginal<typeof import('node:fs')>();
      return { ...fs, mkdtempSync: (...a: unknown[]) => (made.push(a), Reflect.apply(fs.mkdtempSync, fs, a)) };
    });
    try {
      process.env.TMPDIR = d;
      expect((await import('node:fs')).mkdtempSync).not.toBe(mkdtempSync);
      // Arguments each command would act on if it ran: a small measurement, a valid rehearsal seed.
      process.argv = [argv[0], argv[1], '7', '12', '4'];
      const power = await import('../scripts/holdout/power-cli');
      process.argv = [argv[0], argv[1], '20270115'];
      const rehearsal = await import('../scripts/holdout/rehearsal-cli');
      for (const m of [power, rehearsal]) expect(typeof m.main).toBe('function');
      expect(log).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(code);
      expect(made).toEqual([]);
      expect(readdirSync(d)).toEqual([]);
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
      vi.doUnmock('node:fs');
      vi.resetModules();
      process.argv = argv;
      process.exitCode = code;
      log.mockRestore();
      err.mockRestore();
    }
  });
  it('invalid arguments give only the usage text and exit status 1; an unknown launcher command builds nothing', async () => {
    const power = await import('../scripts/holdout/power-cli');
    const rehearsal = await import('../scripts/holdout/rehearsal-cli');
    const call = (main: (argv: string[]) => void, args: string[]) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const code = process.exitCode;
      try {
        process.exitCode = undefined;
        main(args);
        return { out: log.mock.calls.map((c) => c.join(' ')), err: err.mock.calls.map((c) => c.join(' ')), status: process.exitCode };
      } finally {
        process.exitCode = code;
        log.mockRestore();
        err.mockRestore();
      }
    };
    expect(call(power.main, ['x'])).toEqual({ out: [], err: ['usage: power [seed] [null periods] [periods per edge]'], status: 1 });
    expect(call(rehearsal.main, ['1', '2'])).toEqual({ out: [], err: ['usage: rehearsal [seed]'], status: 1 });
    const root = join(__dirname, '..');
    const l = spawnSync(process.execPath, [join(root, 'scripts', 'holdout', 'run.mjs'), 'unknown'], { encoding: 'utf8', cwd: root });
    expect(l.status).toBe(1);
    expect(l.stdout).toBe('');
    expect(l.stderr).toBe('usage: node scripts/holdout/run.mjs <record|test|rehearsal|power> [arguments...]\n');
  });
  it('the launcher keeps Git messages off the screen and refuses Git that reports another checkout', () => {
    const root = join(__dirname, '..');
    const launch = (git: string) => {
      const bin = fresh();
      writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "fatal: /private/98765432" >&2\n${git}\n`, { mode: 0o755 });
      return spawnSync(process.execPath, [join(root, 'scripts', 'holdout', 'run.mjs'), 'rehearsal', 'x', 'y'], { encoding: 'utf8', cwd: root, env: { ...process.env, PATH: bin, HOLDOUT_TEST_OTHER: fresh() } });
    };
    // A failing Git read, and a Git that answers for another (clean) checkout. The path reaches the
    // stand-in Git through the environment, so no folder name becomes part of the shell source.
    for (const git of ['exit 128', `printf '%s\\n' "$HOLDOUT_TEST_OTHER"\necho ${'b'.repeat(40)}`]) {
      const l = launch(git);
      expect(l.status).toBe(1);
      expect(l.stdout).toBe('');
      expect(l.stderr).toBe('refused: the command could not be built\n');
    }
  });
  it('the launcher reads Git only for its own checkout, whatever GIT_DIR or GIT_WORK_TREE say', () => {
    const root = join(__dirname, '..');
    const elsewhere = join(fresh(), '98765432');
    // A stand-in Git, so the host's Git and the state of this checkout play no part: it fails when it
    // sees GIT_DIR or GIT_WORK_TREE or runs outside the checkout, and otherwise reports this checkout,
    // a fixed commit and a clean tree.
    const bin = fresh();
    const git = [
      '#!/bin/sh',
      'if [ -n "${GIT_DIR+x}" ] || [ -n "${GIT_WORK_TREE+x}" ]; then exit 128; fi',
      'if [ "$(pwd -P)" != "$HOLDOUT_TEST_ROOT" ]; then exit 128; fi',
      'case "$1" in',
      `  rev-parse) printf '%s\\n' "$HOLDOUT_TEST_ROOT"; echo ${'b'.repeat(40)} ;;`,
      '  status) ;;',
      '  *) exit 128 ;;',
      'esac',
      '',
    ].join('\n');
    writeFileSync(join(bin, 'git'), git, { mode: 0o755 });
    const env = { ...process.env, PATH: bin, GIT_DIR: elsewhere, GIT_WORK_TREE: elsewhere, HOLDOUT_TEST_ROOT: realpathSync(root) };
    const l = spawnSync(process.execPath, [join(root, 'scripts', 'holdout', 'run.mjs'), 'rehearsal', 'x', 'y'], { encoding: 'utf8', cwd: root, env });
    // Git still read this checkout, so the rehearsal was built and refused only its arguments.
    expect(l.status).toBe(1);
    expect(l.stdout).toBe('');
    expect(l.stderr).toBe('usage: rehearsal [seed]\n');
  }, 40_000);

  const run = (bundle: string, args: string[]) => spawnSync(process.execPath, [bundle, ...args], { encoding: 'utf8', cwd: join(__dirname, '..') });
  it('start only their own command, refuse code built from another commit, and keep the rehearsal away from record and test', async () => {
    const { buildCommand } = (await import('../scripts/holdout/run.mjs' as string)) as { buildCommand: (c: string, out: string, s: GitState) => Promise<string> };
    const out = fresh();
    const other = { commit: 'b'.repeat(40), clean: true };
    const test = await buildCommand('test', join(out, 't'), other);
    const record = await buildCommand('record', join(out, 'r'), other);
    const rehearsal = await buildCommand('rehearsal', join(out, 'h'), other);
    const t0 = run(test, []);
    expect(t0.status).toBe(1);
    expect(t0.stderr).toMatch(/^refused: usage: test/);
    expect(t0.stderr + t0.stdout).not.toMatch(/lab status|usage: record/);
    const r0 = run(record, []);
    expect(r0.status).toBe(1);
    expect(r0.stderr).toMatch(/^refused: usage: record/);
    expect(r0.stderr + r0.stdout).not.toMatch(/usage: test/);
    const h = readFileSync(rehearsal, 'utf8');
    expect(h).not.toMatch(/usage: record|usage: test|process\.argv\[[13]\]|__HOLDOUT_BUILD__|run\.mjs/);
    expect(run(rehearsal, ['x', 'y']).status).toBe(1);
    // A bundle built from another commit, started in the right checkout: refused before the look.
    const reg = fresh();
    const rec = seal(body(1, ZERO_LINK, 0));
    writeFileSync(join(reg, recordFile(1)), rec);
    writeFileSync(join(reg, 'prices.json'), '{"pairs":{}}');
    const stale = run(test, [reg, '1', sha256(rec), join(reg, 'prices.json')]);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toMatch(/HEAD is not the recorded commit/);
    expect(readdirSync(reg).sort()).toEqual(['prices.json', recordFile(1)]);
    // Code that the launcher did not build has no Git state at all.
    expect(() => builtGit()).toThrow(/not built by scripts\/holdout\/run.mjs/);
  }, 40_000);
});

describe('closed output channels (sentinel 98765432)', () => {
  const S = /98765432/;
  /** Runs a command's main with console and exit status captured and restored. */
  function cli(main: (argv: string[]) => void, argv: string[]) {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = process.exitCode;
    try {
      process.exitCode = undefined;
      main(argv);
      return { out: log.mock.calls.join('\n'), err: err.mock.calls.join('\n'), status: process.exitCode };
    } finally {
      process.exitCode = code;
      log.mockRestore();
      err.mockRestore();
    }
  }
  it('prints a Refusal, otherwise a fixed text with at most a safe Node code', () => {
    const coded = (code: unknown) => Object.assign(new Error('private /home/98765432'), { code });
    expect(cliMessage(new Refusal('x'), 'test')).toBe('refused: x');
    expect(cliMessage(coded('ENOENT'), 'record')).toBe('refused: the record command stopped (ENOENT)');
    for (const e of [coded('enoent'), coded('ENOENT 98765432/'), coded(5), new Error('private 98765432'), null, undefined, 'private 98765432']) expect(cliMessage(e, 'test')).toBe('refused: the test command stopped');
  });
  it('reads an input up to its limit by role, never naming the path', () => {
    const d = join(fresh(), 'in98765432');
    mkdirSync(d);
    writeFileSync(join(d, 'f'), 'é12');
    expect(readInput(join(d, 'f'), 'test prices', 4)).toBe('é12');
    expect(refused(() => readInput(join(d, 'f'), 'test prices', 3))).toBe('cannot read the test prices (larger than the limit)');
    expect(refused(() => readInput(d, 'financing', 9))).toBe('cannot read the financing (not a regular file)');
    expect(refused(() => readInput(join(d, 'g'), 'lab status', 9))).toBe('cannot read the lab status (ENOENT)');
    expect([MAX_LAB_STATUS_BYTES, MAX_PRICE_FILE_BYTES, MAX_FINANCING_BYTES, MAX_PAIRS]).toEqual([67108864, 268435456, 1048576, 64]);
    const src = (f: string) => readFileSync(join(__dirname, '..', 'scripts', 'holdout', f), 'utf8');
    expect(src('record-cli.ts')).toMatch(/readInput\(snapshot, 'lab status', MAX_LAB_STATUS_BYTES\)[^]*readInput\(dev, 'development data', MAX_PRICE_FILE_BYTES\)[^]*readInput\(financing, 'financing', MAX_FINANCING_BYTES\)/);
    expect(src('test-cli.ts')).toContain("readInput(prices, 'test prices', env.maxPriceBytes ?? MAX_PRICE_FILE_BYTES)");
  });
  it('the record command refuses missing inputs by role and its usage, writing and showing nothing', () => {
    const d = join(fresh(), 'x98765432');
    mkdirSync(d);
    const p = ['lab', 'dev', 'fin'].map((f) => join(d, `${f}98765432.json`));
    for (const [k, role] of ['lab status', 'development data', 'financing'].entries()) {
      if (k) writeFileSync(p[k - 1], '{}');
      const before = readdirSync(d);
      expect(cli(recordMain, [...p, join(d, 'reg'), 'eerste'])).toEqual({ out: '', err: `refused: cannot read the ${role} (ENOENT)`, status: 1 });
      expect(readdirSync(d)).toEqual(before);
    }
    expect(cli(recordMain, [])).toEqual({ out: '', err: 'refused: usage: record <lab status.json> <development data.json> <financing.json> <register folder> <eerste|N:sha256> [week shift]', status: 1 });
  });
  it('the test command reaches the register first: a register path that is a file', () => {
    const f = join(fresh(), 'reg98765432');
    writeFileSync(f, 'x');
    expect(cli(testMain, [f, '1', 'a'.repeat(64), join(f, 'p.json')])).toEqual({ out: '', err: 'refused: register: cannot read the register folder (ENOTDIR)', status: 1 });
  });
  it('names only ronde-N files and safe codes for a damaged register or a failed write', () => {
    const at = () => {
      const d = join(fresh(), 'reg98765432');
      mkdirSync(d);
      return d;
    };
    const tail = '; the round counts as used and needs repair by hand';
    const cases: [(d: string) => void, string][] = [
      [(d) => writeFileSync(join(d, recordFile(1)), seal(body(98765432, ZERO_LINK, 0))), 'register: file of round 1 holds another round number'],
      [(d) => writeFileSync(join(d, 'ronde-98765432x'), 'x'), 'register: an unknown ronde-* file'],
      [(d) => mkdirSync(join(d, recordFile(1))), 'register: round 1: cannot read ronde-1.json (EISDIR)'],
      [(d) => (chainOf(d, 1), mkdirSync(join(d, markerFile(1)))), `register: ronde-1.verbruikt is damaged (cannot read ronde-1.verbruikt (EISDIR))${tail}`],
      [(d) => (chainOf(d, 1), writeFileSync(join(d, markerFile(1)), Buffer.from([0x7b, 0xff, 0x7d]))), `register: ronde-1.verbruikt is damaged (not valid UTF-8)${tail}`],
    ];
    for (const [make, want] of cases) {
      const d = at();
      make(d);
      const msg = refused(() => readChain(d, 'echt'));
      expect(msg).toBe(want);
      expect(msg).not.toMatch(S);
    }
    const d = at();
    writeFileSync(join(d, 'f'), 'a');
    expect(refused(() => writeExclusive(join(d, 'f'), 'b'))).toBe('register: cannot create the file (EEXIST)');
    expect(refused(() => writeExclusive(join(d, 'g'), 'b', () => 0))).toBe('register: could not write the whole file');
  });
  it('the test command validates the whole price file before the marker, then tests the round once', () => {
    const base = join(fresh(), 'x98765432');
    const reg = join(base, 'reg');
    mkdirSync(reg, { recursive: true });
    const rec = seal(body(1, ZERO_LINK, 0));
    writeFileSync(join(reg, recordFile(1)), rec);
    const cal = calendar(0);
    const env = { now: () => cal.end, git: () => ({ commit: COMMIT, clean: true }) };
    const good = JSON.parse(complete()).pairs.EURUSD as ReturnType<typeof flat>[];
    const withBars = (f: (b: unknown[]) => unknown[]) => JSON.stringify({ pairs: { EURUSD: f([...good]) } });
    const insert = (b: ReturnType<typeof flat>) => withBars((x) => [...x, b].sort((p, q) => (p as typeof b).t - (q as typeof b).t));
    const g16 = Date.parse('2027-12-24T16:00:00.000Z');
    const malformed = 'test prices: EURUSD: malformed bars';
    const noBar = (s: string) => `test prices: EURUSD: no bar at ${s}`;
    const pairs65 = JSON.stringify({ pairs: Object.fromEntries(Array.from({ length: 65 }, (_, k) => [`P${k}USD`, []])) });
    const rows: [string, string | null, string, number?][] = [
      ['missing path', null, 'cannot read the test prices (ENOENT)'],
      ['directory', 'DIR', 'cannot read the test prices (not a regular file)'],
      ['over the limit', '98765432..', 'cannot read the test prices (larger than the limit)', 9],
      ['not JSON', '{"pairs": 98765432', 'test prices: not valid JSON'],
      ['a pair twice', '{"pairs":{"EURUSD":[],"EURUSD":[]}}', 'test prices: a key appears twice in one object'],
      ['a field twice', '{"pairs":{"EURUSD":[{"t":1,"t":2}]}}', 'test prices: a key appears twice in one object'],
      ['an escaped twin', '{"pairs":{"EURUSD":[],"EUR\\u0055SD":[]}}', 'test prices: a key appears twice in one object'],
      ['extra key', '{"pairs":{},"x":1}', 'test prices must have exactly the keys pairs'],
      ['pairs a list', '{"pairs":[]}', 'test prices: pairs must be an object'],
      ['65 pairs', pairs65, 'test prices: more than 64 pairs'],
      ['unknown pair', '{"pairs":{"GBPUSD":[]}}', 'test prices: a pair that is not in the record'],
      ['not a list', '{"pairs":{"EURUSD":{}}}', 'test prices: EURUSD: bars must be a list'],
      ['missing field', withBars((b) => [{ t: good[0].t, o: 1, h: 1, l: 1, c: 1 }, ...b.slice(1)]), malformed],
      ['text field', withBars((b) => [{ ...flat(good[0].t), o: '98765432' }, ...b.slice(1)]), malformed],
      ['infinite', `{"pairs":{"EURUSD":[{"t":${cal.start},"o":1e400,"h":1,"l":1,"c":1,"v":0}]}}`, malformed],
      ['off the grid', withBars((b) => [flat(good[0].t + 1), ...b.slice(1)]), malformed],
      ['a jump', withBars((b) => b.map((x, k) => (k === 300 ? flat(good[300].t, 98765432) : x))), malformed],
      ['no valid Date', insert(flat(8640000003600000)), malformed],
      ['structure before coverage', withBars((b) => [...b.slice(0, 5), flat(nyLocal(2027, 0, 30, 12)), flat(cal.start + 1)]), malformed],
      ['no pairs', '{"pairs":{}}', noBar('2027-01-31T22:00:00.000Z')],
      ['an empty list', '{"pairs":{"EURUSD":[]}}', noBar('2027-01-31T22:00:00.000Z')],
      ['two bars', JSON.stringify({ pairs: { EURUSD: [flat(cal.start), flat(cal.start + HOUR)] } }), noBar('2027-02-01T00:00:00.000Z')],
      ['a gap', complete(0, 1, g16), noBar('2027-12-24T16:00:00.000Z')],
      ['a gap in prices of 98765432', complete(0, 98765432, g16), noBar('2027-12-24T16:00:00.000Z')],
      ['closed in the warm-up', insert(flat(nyLocal(2027, 0, 30, 12))), 'test prices: EURUSD: a bar while the market is closed at 2027-01-30T17:00:00.000Z'],
      ['closed after the end before a gap', JSON.stringify({ pairs: { EURUSD: [...JSON.parse(complete(0, 1, g16)).pairs.EURUSD, flat(cal.end + 14 * HOUR)] } }), 'test prices: EURUSD: a bar while the market is closed at 2028-01-15T12:00:00.000Z'],
    ];
    for (const [name, content, want, limit] of rows) {
      const p = join(base, `p98765432-${name.replaceAll(' ', '-')}.json`);
      if (content === 'DIR') mkdirSync(p);
      else if (content !== null) writeFileSync(p, content);
      let e: unknown;
      try {
        testCommand([reg, '1', sha256(rec), p], { ...env, maxPriceBytes: limit });
      } catch (x) {
        e = x;
      }
      expect(e, name).toBeInstanceOf(Refusal);
      expect((e as Error).message, name).toBe(want);
      expect(cliMessage(e, 'test')).toBe(`refused: ${want}`);
      expect(want).not.toMatch(S);
      expect(readdirSync(reg), name).toEqual([recordFile(1)]);
    }
    // The jump row fails on the jump between bars, not on another fault.
    const jump = JSON.parse(rows.find((x) => x[0] === 'a jump')![1]!).pairs.EURUSD;
    expect(() => parseBars(jump, 'x')).toThrow('x: a price jump at bar 300');
    // An open bar after the end is allowed (cut later); optional bars inside a closure are kept.
    const r = unseal(rec) as unknown as RoundRecord;
    const inClosure = Date.parse('2027-12-24T18:00:00.000Z');
    expect(validateTestPrices(insert(flat(cal.end + 48 * HOUR)), r).EURUSD.at(-1)!.t).toBe(cal.end + 48 * HOUR);
    expect(validateTestPrices(insert(flat(inClosure)), r).EURUSD.some((b) => b.t === inClosure)).toBe(true);
    const p = join(base, 'complete98765432.json');
    writeFileSync(p, complete());
    expect(testCommand([reg, '1', sha256(rec), p], env)).toMatch(/^round 1: niet te beoordelen$/);
    expect(readdirSync(reg).sort()).toEqual([recordFile(1), markerFile(1), resultFile(1)].sort());
    expect(refused(() => testCommand([reg, '1', sha256(rec), p], env))).toBe('this round was tested already');
  }, 30_000);
  it('with two pairs checks the structure of every pair first, then the coverage in record order', () => {
    const reg = join(fresh(), 'reg');
    mkdirSync(reg);
    const cal = calendar(0);
    const two = ['EURUSD', 'GBPUSD'];
    const rec = seal(body(1, ZERO_LINK, 0, 'echt', {
      data: { pairs: 2, bars: 3000, lastBar: cal.T - HOUR, hash: 'e'.repeat(64), commitment: 'd'.repeat(64) },
      pairs: two.map((symbol) => ({ symbol, pip: 0.0001, spreadPips: 1, conv: { kind: 'one' } })),
      marketHours: marketHours(cal, two),
      financing: { source: 'broker', asOf: cal.asOf, note: '', pairs: Object.fromEntries(two.map((s) => [s, { longPipsPerNight: 1, shortPipsPerNight: -1 }])) },
    }));
    writeFileSync(join(reg, recordFile(1)), rec);
    const env = { now: () => cal.end, git: () => ({ commit: COMMIT, clean: true }) };
    const bars = (drop?: number) => JSON.parse(complete(0, 1, drop)).pairs.EURUSD as ReturnType<typeof flat>[];
    const g16 = Date.parse('2027-12-24T16:00:00.000Z');
    const gap = bars(g16);
    const closedAfterEnd = [...bars(), flat(cal.end + 14 * HOUR)];
    const rows: [string, Record<string, unknown>, string][] = [
      ['a gap in the first, bad bars in the second', { EURUSD: gap, GBPUSD: [{ t: gap[0].t, o: 1, h: 1, l: 1, c: 1 }, ...gap.slice(1)] }, 'test prices: GBPUSD: malformed bars'],
      ['the second pair first, closed after the end', { GBPUSD: closedAfterEnd, EURUSD: gap }, 'test prices: EURUSD: no bar at 2027-12-24T16:00:00.000Z'],
      ['the second pair first, empty', { GBPUSD: [], EURUSD: gap }, 'test prices: EURUSD: no bar at 2027-12-24T16:00:00.000Z'],
      ['only the second pair incomplete', { GBPUSD: closedAfterEnd, EURUSD: bars() }, 'test prices: GBPUSD: a bar while the market is closed at 2028-01-15T12:00:00.000Z'],
    ];
    for (const [name, pairs, want] of rows) {
      const p = join(fresh(), 'p.json');
      writeFileSync(p, JSON.stringify({ pairs }));
      expect(refused(() => testCommand([reg, '1', sha256(rec), p], env)), name).toBe(want);
      expect(readdirSync(reg), name).toEqual([recordFile(1)]);
    }
  });
});

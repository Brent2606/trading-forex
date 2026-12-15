import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { TradingEngine } from '../src/core/account';
import { Autopilot, freshAutopilotState, MIN_TESTED_BEFORE_DEPLOY } from '../src/core/autopilot';
import { dataIdentity, scoreIdentity, settingsIdentity } from '../src/core/dataId';
import { genomeId, randomGenome, type Genome } from '../src/core/genome';
import { DEFAULT_LAB, leaderboardOrder, scoreGenome, scoreSettings, usableBoard, type Dataset } from '../src/core/lab';
import { Rng } from '../src/core/rng';
import { SCORE_RULES } from '../src/core/scoreSettings';
import { HOUR } from '../src/core/time';
import { calendar, dataCommitment, decisionRules, holmThresholds, MAX_DRAWS, sha256, TEST_COSTS, unseal, ZERO_LINK } from '../scripts/holdout/protocol';
import { recordRound, type RecordDeps } from '../scripts/holdout/record';
import { inventedSeries, inventedSnapshot, REHEARSAL_PAIRS } from '../scripts/holdout/rehearsal';
import { drawControls, labScorer, parseDevData, parseSnapshot, checkSnapshot } from '../scripts/holdout/selection';

const cal = calendar();
const from = cal.T - 3408 * HOUR;
const datasets: Dataset[] = REHEARSAL_PAIRS.map((p, k) => ({ ...p, candles: inventedSeries(9, k, from, cal.T) }));
/** A source as the bot writes it, with an account number in the broker label that must never be published. */
const SOURCE = 'live H1 · cTrader demo · ICM 98765432';
const { snapshot, dev } = inventedSnapshot(9, datasets, SOURCE, 30);
const settings0 = scoreSettings(DEFAULT_LAB);
const usable0 = datasets.filter((x) => x.candles.length >= settings0.minBars);
/** Independent expectation: one seeded Rng, randomGenome, and the lab's own scoreGenome eligibility. */
let expected: { draws: number; rules: { id: string; genome: Genome }[] } | null = null;
const expectedControls = () => {
  if (expected) return expected;
  const rng = new Rng(20270115);
  const rules: { id: string; genome: Genome }[] = [];
  let draws = 0;
  while (rules.length < 200) {
    const g = randomGenome(rng);
    draws++;
    const e = scoreGenome(g, usable0, settings0);
    if (Number.isFinite(e.score) && e.validated) rules.push({ id: genomeId(g), genome: g });
  }
  return (expected = { draws, rules });
};
const RATES = { NEOUSD: { longPipsPerNight: 0.6, shortPipsPerNight: -0.3 }, FOXUSD: { longPipsPerNight: -0.4, shortPipsPerNight: 0.7 }, USDZED: { longPipsPerNight: 1.2, shortPipsPerNight: -2.5 }, KAPLUM: { longPipsPerNight: 0.2, shortPipsPerNight: 0.2 } };
const financing = (over: Record<string, unknown> = {}) => JSON.stringify({ source: 'central-bank', asOf: cal.asOf, note: 'n', pairs: RATES, ...over });

const dirs: string[] = [];
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), 'holdout-rec-'));
  dirs.push(d);
  return join(d, 'register');
};
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const COMMIT = 'a'.repeat(40);
/** A fast stand-in scorer for tests that are not about the controls. */
const quick: RecordDeps['scorer'] = () => () => ({ score: 1, validated: true });
const deps = (over: Partial<RecordDeps> = {}): RecordDeps => ({
  now: () => cal.T,
  git: () => ({ commit: COMMIT, clean: true }),
  registerDir: fresh(),
  mode: 'echt',
  head: { round: 0 },
  snapshotText: snapshot,
  devText: dev,
  financingText: financing(),
  scorer: quick,
  ...over,
});
const nothingWritten = (d: RecordDeps) => expect(existsSync(d.registerDir) ? readdirSync(d.registerDir) : []).toEqual([]);

describe('recording a round', () => {
  const settings = scoreSettings(DEFAULT_LAB);
  const snap = parseSnapshot(snapshot);
  const devData = parseDevData(dev);

  it('freezes the autopilot choice, real controls and every rule, as a sealed first link', () => {
    const d = deps({ scorer: undefined });
    const { record, text, path } = recordRound(d);
    expect(path.endsWith('ronde-1.json')).toBe(true);
    expect(unseal(text).sha256).toBe(record.sha256);
    expect(record).toMatchObject({ round: 1, mode: 'echt', selection: 'selectie-1', explore: true, previousSha256: ZERO_LINK, gitCommit: COMMIT, scoreRules: SCORE_RULES, settingsId: settingsIdentity(settings), tested: 5000, timeframe: 'H1', sourceKind: 'live H1' });
    // The identity is checked privately; only the source kind and the source-free score hash are frozen.
    const full = scoreIdentity(dataIdentity(SOURCE, usable0), settings);
    // The full dataId (with the label) is bound by a commitment keyed with the private snapshot copy.
    expect(record.data).toEqual({ pairs: 4, bars: full.bars, lastBar: full.lastBar, hash: full.hash, commitment: dataCommitment(snapshot, full.id) });
    expect(JSON.parse(snapshot).lab.stats.dataId).toBe(full.id);
    expect(text).not.toMatch(/98765432|cTrader|ICM/);
    expect(record.decision).toEqual(decisionRules());
    expect(record.dates.TIso).toBe('2027-01-15T22:00:00.000Z');
    // Exactly the first 200 eligible genomes of one seeded sequence, with the number of draws.
    expect(record.controls).toEqual({ seed: 20270115, ...expectedControls() });
    expect(record.settings).toEqual({ ...settings });
    expect(record.costs).toEqual({ ...TEST_COSTS });
    const c = record.costs;
    expect([c.startBalance, c.riskPct, c.leverage, c.fixedLots, c.allowLong, c.allowShort, c.commissionPerLot, c.stopSlipAtr]).toEqual([100000, 0.5, 500, 0.1, true, true, 3.5, 0.2]);
    expect(record.pairs.map((p) => p.symbol)).toEqual(REHEARSAL_PAIRS.map((p) => p.symbol));
    expect(record.pairs[3].conv).toEqual({ kind: 'const', k: 1.25 });
    expect(record.decision).toMatchObject({ weeks: 50, alpha: '0.0125', groupT: '2.313', baseGroupT: '2.313', minTrades: 500, neweyWestLag: 4, holmT: holmThresholds() });
    expect(record.decision.requirements.length).toBeGreaterThan(5);
    expect(record.dates).toMatchObject({ T: cal.T, start: cal.start, end: cal.end, weekShift: 0 });
    expect(record.budget).toEqual({ roundBp: 125, totalBp: 500, usedBeforeBp: 0 });
    expect(record.financing).toEqual(JSON.parse(financing()));
    // Real sync parity: an isolated explore pilot with eight empty places picks exactly these.
    const state = freshAutopilotState({ enabled: true, maxDeployments: 8, mode: 'explore' });
    const pilot = new Autopilot(state, { engine: { state: { positions: [] } } as unknown as TradingEngine, series: () => [], quote: () => undefined, mid: () => undefined, now: () => 0, validate: async () => ({ ok: false, detail: '' }), log: () => {} });
    pilot.sync(usableBoard(snap.hof, snap.stats), snap.stats.tested);
    expect(record.eight).toEqual(state.deployments.map((x) => ({ id: x.id, genome: x.genome })));
    expect(new Set(record.eight.map((e) => e.id)).size).toBe(8);
    // Controls: the first 200 lab-validated genomes from the seed of T, independent of financing.
    const usable = datasets.filter((x) => x.candles.length >= settings.minBars);
    const again = drawControls(cal.seed, labScorer(usable, settings));
    expect(record.controls).toEqual(again);
    expect(record.controls.seed).toBe(20270115);
    expect(record.controls.rules).toHaveLength(200);
    expect(record.controls.draws).toBeGreaterThanOrEqual(200);
    const other = drawControls(cal.seed + 1, labScorer(usable, settings), MAX_DRAWS, 5);
    expect(other.rules.map((r) => r.id)).not.toEqual(record.controls.rules.slice(0, 5).map((r) => r.id));
    // No overwrite: a second recording in the same register is refused while round 1 is open.
    expect(() => recordRound({ ...d, scorer: quick, head: { round: 1, sha256: sha256(text) } })).toThrow(/still going on/);
  }, 30_000);

  it('controls do not depend on the financing table', () => {
    const a = recordRound(deps()).record;
    const b = recordRound(deps({ financingText: financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 99, shortPipsPerNight: -99 } } }) })).record;
    expect(a.controls).toEqual(b.controls);
    expect(a.eight).toEqual(b.eight);
    expect(b.financing.pairs.NEOUSD.longPipsPerNight).toBe(99);
    // With the lab's real scoring as well: other rates, the same 200 controls.
    const c = recordRound(deps({ scorer: undefined, financingText: financing({ pairs: { ...RATES, KAPLUM: { longPipsPerNight: -50, shortPipsPerNight: 50 } } }) })).record;
    expect(c.controls).toEqual({ seed: 20270115, ...expectedControls() });
    expect(c.eight).toEqual(a.eight);
  }, 30_000);

  it("uses the saved tested count at the autopilot's minimum, not below it", () => {
    const at = (n: number) => {
      const s = JSON.parse(snapshot);
      s.lab.stats.tested = n;
      return deps({ snapshotText: JSON.stringify(s) });
    };
    expect(MIN_TESTED_BEFORE_DEPLOY).toBe(150);
    const below = at(149);
    expect(() => recordRound(below)).toThrow(/chooses 0 rules, not 8/);
    nothingWritten(below);
    expect(recordRound(at(150)).record.tested).toBe(150);
  });

  it('publishes no account label, copies no unknown field and repeats no input text', () => {
    const d0 = deps();
    expect(readFileSync(recordRound(d0).path, 'utf8')).not.toMatch(/98765432/);
    const withExtra = JSON.parse(dev);
    withExtra.datasets[1].conv = { kind: 'one', secret: 'SENTINEL-CONV' };
    const extraTop = JSON.parse(dev);
    extraTop.datasets[0].account = 'SENTINEL-ACC';
    const constExtra = JSON.parse(dev);
    constExtra.datasets[3].conv = { kind: 'const', k: 1.25, note: 'SENTINEL-K' };
    for (const [over, why] of [
      [{ devText: JSON.stringify(withExtra) }, /conv must have exactly the keys/],
      [{ devText: JSON.stringify(extraTop) }, /must have exactly the keys/],
      [{ devText: JSON.stringify(constExtra) }, /conv must have exactly the keys/],
      [{ snapshotText: '{"lab": SENTINEL-SNAP 98765432' }, /^lab status: not valid JSON$/],
      [{ devText: '{"source": "SENTINEL-DEV 98765432", ' }, /^development data: not valid JSON$/],
      [{ financingText: '{"note": "SENTINEL-FIN 98765432" x' }, /^financing: not valid JSON$/],
    ] as [Partial<RecordDeps>, RegExp][]) {
      const d = deps(over);
      let msg = '';
      try {
        recordRound(d);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toMatch(why);
      expect(msg).not.toMatch(/SENTINEL|98765432/);
      nothingWritten(d);
    }
  });

  it('refuses stale, unordered, future, off-grid and other-timeframe development data before trusting a hash', () => {
    const edit = (f: (v: { source: string; datasets: { candles: { t: number }[] }[] }) => void) => {
      const v = JSON.parse(dev);
      f(v);
      return JSON.stringify(v);
    };
    const cases: [string, RegExp][] = [
      [edit((v) => v.datasets.forEach((d) => d.candles.pop())), /stale/],
      [edit((v) => v.datasets[2].candles.push({ ...v.datasets[2].candles.at(-1)!, t: cal.T })), /bars after T/],
      [edit((v) => ([v.datasets[1].candles[5], v.datasets[1].candles[6]] = [v.datasets[1].candles[6], v.datasets[1].candles[5]])), /comes after a later one/],
      [edit((v) => (v.datasets[0].candles[10].t += 60_000)), /H1 grid/],
      [edit((v) => (v.source = 'history M15 · ICM')), /H1 history/],
      [edit((v) => (v.source = 'simulated H1')), /H1 history/],
      [edit((v) => ((v.datasets[0].candles[3] as unknown as { h: number }).h = -1)), /impossible prices/],
    ];
    for (const [text, why] of cases) {
      const d = deps({ devText: text });
      expect(() => recordRound(d)).toThrow(why);
      nothingWritten(d);
    }
  });

  it('needs the saved autopilot blacklist and sets aside unknown rules of any age first', () => {
    for (const f of [(s: { autopilot?: unknown }) => delete s.autopilot, (s: { autopilot?: unknown }) => (s.autopilot = null), (s: { autopilot: { blacklist?: unknown } }) => (s.autopilot.blacklist = null), (s: { autopilot: { blacklist?: unknown } }) => delete s.autopilot.blacklist]) {
      const s = JSON.parse(snapshot);
      f(s);
      const d = deps({ snapshotText: JSON.stringify(s) });
      expect(() => recordRound(d)).toThrow(/autopilot/);
      nothingWritten(d);
    }
    const s = JSON.parse(snapshot);
    s.lab.hof.push({ ...s.lab.hof[0], id: 'old', dataVersion: 0, dataId: 'an older data set', genome: { ...s.lab.hof[0].genome, strategy: 'retired-strategy' } });
    const r = recordRound(deps({ snapshotText: JSON.stringify(s) })).record;
    expect(r.excluded).toBe(1);
  });

  it('refuses a board out of leaderboard order, void or malformed versions, repeated ids and impossible entries', () => {
    const edit = (f: (s: { lab: { hof: Record<string, unknown>[]; stats: Record<string, unknown> } }) => void) => {
      const s = JSON.parse(snapshot);
      f(s);
      return JSON.stringify(s);
    };
    const snap0 = parseSnapshot(snapshot);
    // The fixture is a real board in the lab's order, with strict steps to reverse.
    expect(snap0.hof.some((e, k) => k > 0 && leaderboardOrder(snap0.hof[k - 1], e) < 0)).toBe(true);
    // A rule the lab really scores, but with a score it never lists.
    const rng = new Rng(3);
    let low = scoreGenome(randomGenome(rng), usable0, settings0, 1);
    while (low.score > 0 && low.train.meanR > 0) low = scoreGenome(randomGenome(rng), usable0, settings0, 1);
    const cases: [string, RegExp][] = [
      [edit((s) => s.lab.hof.reverse()), /out of the lab's leaderboard order/],
      [edit((s) => ([s.lab.hof[0], s.lab.hof[1]] = [s.lab.hof[1], s.lab.hof[0]])), /leaderboard order/],
      [edit((s) => s.lab.hof.push(s.lab.hof[0])), /entry 30 repeats an earlier id/],
      [edit((s) => s.lab.hof.push({ ...low, at: 0, dataId: s.lab.stats.dataId })), /could never be on the leaderboard/],
      [edit((s) => ((s.lab.stats.dataVersion = -1), s.lab.hof.forEach((e) => (e.dataVersion = -1)))), /dataVersion must be a positive whole number/],
      [edit((s) => ((s.lab.stats.dataVersion = 0), s.lab.hof.forEach((e) => (e.dataVersion = 0)))), /dataVersion must be a positive whole number/],
      [edit((s) => ((s.lab.stats.dataVersion = 1.5), s.lab.hof.forEach((e) => (e.dataVersion = 1.5)))), /dataVersion must be a positive whole number/],
      [edit((s) => (s.lab.stats.dataVersion = '1')), /dataVersion must be a finite number/],
    ];
    for (const [text, why] of cases) {
      const d = deps({ snapshotText: text });
      expect(() => recordRound(d)).toThrow(why);
      nothingWritten(d);
    }
  });

  it('publishes no unverified id: unknown rules are only counted, errors name places', () => {
    const SENT = 'ACC98765432';
    const run = (f: (hof: Record<string, unknown>[]) => void) => {
      const s = JSON.parse(snapshot);
      f(s.lab.hof);
      const d = deps({ snapshotText: JSON.stringify(s) });
      try {
        return { text: readFileSync(recordRound(d).path, 'utf8'), msg: '' };
      } catch (e) {
        nothingWritten(d);
        return { text: '', msg: (e as Error).message };
      }
    };
    // An unknown but well-formed strategy is set aside and only counted.
    const ok = run((h) => h.push({ ...h[0], id: SENT, genome: { ...(h[0].genome as object), strategy: 'retired-one' } }));
    expect(ok.msg).toBe('');
    expect(ok.text).not.toMatch(/ACC98765432|retired-one/);
    expect(JSON.parse(ok.text).excluded).toBe(1);
    for (const [f, why] of [
      [(h) => h.push({ ...h[0], id: SENT, genome: {} }), /entry 30 has no well-formed strategy/],
      [(h) => h.push({ ...h[0], id: SENT, genome: { ...(h[0].genome as object), strategy: SENT } }), /entry 30 has no well-formed strategy/],
      [(h) => (h[4] = { ...h[4], id: SENT }), /entry 4 does not match its genome/],
      [(h) => (h[2] = { ...h[2], id: SENT, dataVersion: 0 }), /entry 2 has a stale score/],
      [(h) => (h[1] = { ...h[1], score: 9 }), /entry 1 does not have the score/],
    ] as [(h: Record<string, unknown>[]) => void, RegExp][]) {
      const r = run(f);
      expect(r.msg).toMatch(why);
      expect(r.msg).not.toMatch(/ACC98765432/);
    }
  });

  it('binds the full development dataId: another source label gives another record without showing it', () => {
    const OTHER = 'live H1 · cTrader demo · ICM 11223344';
    const full = scoreIdentity(dataIdentity(OTHER, usable0), settings0);
    const s = JSON.parse(snapshot);
    s.lab.stats.dataId = full.id;
    for (const e of s.lab.hof) e.dataId = full.id;
    const otherSnap = JSON.stringify(s);
    const otherDev = JSON.stringify({ ...JSON.parse(dev), source: OTHER });
    const a = recordRound(deps());
    const b = recordRound(deps({ snapshotText: otherSnap, devText: otherDev }));
    expect(b.record.data.hash).toBe(a.record.data.hash);
    expect(b.record.data.commitment).not.toBe(a.record.data.commitment);
    expect(b.text).not.toBe(a.text);
    expect(b.record.data.commitment).toBe(dataCommitment(otherSnap, full.id));
    expect(b.text).not.toMatch(/11223344|98765432|cTrader|ICM/);
    // The other source with the first snapshot does not fit at all.
    const mixed = deps({ devText: otherDev });
    expect(() => recordRound(mixed)).toThrow(/not made on these development data/);
    nothingWritten(mixed);
  });

  it('rejects inconsistent, stale, provisional or pending lab states without writing', () => {
    const edit = (f: (s: { lab: { hof: Record<string, unknown>[]; stats: Record<string, unknown> }; autopilot: { blacklist: string[] } }) => void) => {
      const s = JSON.parse(snapshot);
      f(s);
      return JSON.stringify(s);
    };
    const cases: [string, RegExp][] = [
      [edit((s) => (s.lab.stats.dataId = 'other')), /development data/],
      [edit((s) => (s.lab.stats.settingsId = 'other')), /score settings/],
      [edit((s) => (s.lab.stats.provisional = true)), /provisional/],
      [edit((s) => (s.lab.stats.retest = 2)), /re-test/],
      [edit((s) => delete s.lab.stats.tested), /tested/],
      [edit((s) => (s.lab.hof[2].dataVersion = 0)), /stale/],
      [edit((s) => ((s.lab.hof[1].val as { meanR: number }).meanR += 0.01)), /score the lab gives/],
      [edit((s) => (s.lab.hof[0].id = 'x')), /does not match/],
      [edit((s) => (s.lab.hof = s.lab.hof.slice(0, 3))), /chooses \d rules, not 8/],
      ['{', /JSON/],
    ];
    for (const [text, why] of cases) {
      const d = deps({ snapshotText: text });
      expect(() => recordRound(d)).toThrow(why);
      nothingWritten(d);
    }
    const shortDev = JSON.parse(dev);
    shortDev.datasets[0].candles.pop();
    const d = deps({ devText: JSON.stringify(shortDev) });
    expect(() => recordRound(d)).toThrow(/development data/);
    nothingWritten(d);
  });

  it('excludes unknown strategies and respects the saved blacklist', () => {
    const s = JSON.parse(snapshot);
    s.lab.hof.push({ ...s.lab.hof[0], id: 'zz', genome: { ...s.lab.hof[0].genome, strategy: 'gone' } });
    const first = recordRound(deps()).record.eight[0].id;
    s.autopilot.blacklist = [first];
    const r = recordRound(deps({ snapshotText: JSON.stringify(s) })).record;
    expect(r.excluded).toBe(1);
    expect(r.eight.map((e) => e.id)).not.toContain(first);
    expect(() => checkSnapshot(parseSnapshot(snapshot), parseDevData(dev), datasets[0].candles.at(-1)!.t)).toThrow(/after T/);
    void devData;
  });

  it('validates the financing table strictly at every level', () => {
    const bad: string[] = [
      'x',
      '[]',
      financing({ source: 'bank' }),
      financing({ asOf: '2027-01-14' }),
      financing({ asOf: '2027-1-15' }),
      financing({ note: 3 }),
      financing({ extra: 1 }),
      JSON.stringify({ source: 'broker', asOf: cal.asOf, pairs: RATES }),
      financing({ pairs: { ...RATES, EXTRA: { longPipsPerNight: 0, shortPipsPerNight: 0 } } }),
      financing({ pairs: { NEOUSD: RATES.NEOUSD, FOXUSD: RATES.FOXUSD, USDZED: RATES.USDZED } }),
      financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 0.1 } } }),
      financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 0.1, shortPipsPerNight: 0, x: 1 } } }),
      financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: '0.1', shortPipsPerNight: 0 } } }),
      financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: null, shortPipsPerNight: 0 } } }),
      financing({ pairs: { ...RATES, NEOUSD: [0.1, 0] } }),
      financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 100.0001, shortPipsPerNight: 0 } } }),
      financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 0, shortPipsPerNight: -101 } } }),
      financing().replace('0.6', '1e400'),
    ];
    for (const text of bad) {
      const d = deps({ financingText: text });
      expect(() => recordRound(d), text).toThrow(/financing/);
      nothingWritten(d);
    }
    const edge = financing({ pairs: { ...RATES, NEOUSD: { longPipsPerNight: 100, shortPipsPerNight: -100 } } });
    expect(recordRound(deps({ financingText: edge })).record.financing).toEqual(JSON.parse(edge));
  });

  it('refuses at or after the window start, also when generation was slow, and on a dirty checkout', () => {
    const late = deps({ now: () => cal.start });
    expect(() => recordRound(late)).toThrow(/too late/);
    nothingWritten(late);
    let calls = 0;
    const slow = deps({ now: () => (calls++ === 0 ? cal.start - 1 : cal.start) });
    expect(() => recordRound(slow)).toThrow(/while recording/);
    nothingWritten(slow);
    const dirty = deps({ git: () => ({ commit: COMMIT, clean: false }) });
    expect(() => recordRound(dirty)).toThrow(/uncommitted/);
    nothingWritten(dirty);
    // A shifted round needs development data up to its own T: the unshifted data are stale there.
    const stale = deps({ weekShift: 3, now: () => cal.start, financingText: financing({ asOf: '2027-02-05' }) });
    expect(() => recordRound(stale)).toThrow(/stale/);
    nothingWritten(stale);
    const cal3 = calendar(3);
    const data3: Dataset[] = REHEARSAL_PAIRS.map((p, k) => ({ ...p, candles: inventedSeries(9, k, cal3.T - 3408 * HOUR, cal3.T) }));
    const fix3 = inventedSnapshot(9, data3, SOURCE, 30);
    const shifted = recordRound(deps({ weekShift: 3, now: () => cal.start, snapshotText: fix3.snapshot, devText: fix3.dev, financingText: financing({ asOf: '2027-02-05' }) })).record;
    expect(shifted.data.lastBar).toBe(cal3.T - HOUR);
    expect(shifted.dates.start).toBe(calendar(3).start);
    expect(shifted.controls.seed).toBe(20270205);
  });

  it('writes nothing when the controls run out of draws, with 100000 as the production bound', () => {
    const d = deps({ scorer: undefined, maxDraws: 40 });
    expect(() => recordRound(d)).toThrow(/after 40 draws/);
    nothingWritten(d);
    let n = 0;
    expect(() => drawControls(1, () => (n++, { score: -Infinity, validated: false }))).toThrow(/after 100000 draws/);
    expect(n).toBe(100_000);
    let m = 0;
    expect(() => drawControls(1, () => (m++, { score: Number.NaN, validated: true }), 10)).toThrow();
    expect(m).toBe(10);
    expect(sha256('')).toHaveLength(64);
  });
});

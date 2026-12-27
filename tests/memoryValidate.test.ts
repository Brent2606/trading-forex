import { describe, expect, it } from 'vitest';
import type { Genome } from '../src/core/genome';
import { genomeFingerprint } from '../src/memory/fingerprint';
import { REASONS, TIMESCALES, type MemoryError } from '../src/memory/types';
import { validateGenome, validateRecord } from '../src/memory/validate';

type Obj = Record<string, unknown>;

const GENOME: Genome = { strategy: 'ema-cross', params: { fast: 7, slow: 23 }, slAtr: 1.25, tpAtr: 2.5, trend: 50, exitOnOpposite: true, sessions: 31, vol: 2 };
const SID = genomeFingerprint(GENOME);

const strategy = (): Obj => ({ kind: 'strategy', id: SID, at: '2026-01-05', name: 'EMA 7/23 cross', family: 'trend', genome: { ...GENOME, params: { ...GENOME.params } } });
const handStrategy = (): Obj => ({ kind: 'strategy', id: 'hand-rule', at: '2026-01-05', name: 'Hand rule', family: 'discretionary', genome: null });
const test = (): Obj => ({
  kind: 'test',
  id: 'test-001',
  at: '2026-01-06',
  question: 'Does the cross beat costs on the hour?',
  retrospective: false,
  plan: 'Run once on the held-out half.',
  direction: { info: 'price', timescale: 'hour', market: 'EURUSD' },
  data: { synthetic: false, source: 'local file', from: '2024-01-01', to: '2024-06-30', unseen: true },
  tries: 12,
  strategies: [SID, 'hand-rule'],
  code: 'a'.repeat(40),
});
const result = (): Obj => ({
  kind: 'result',
  id: 'result-001',
  at: '2026-01-07',
  test: 'test-001',
  outcome: 'failed',
  reasons: ['selection-luck'],
  border: false,
  metrics: { trades: 40, beforeCosts: { meanR: 0.1, t: 1.2 }, afterCosts: { meanR: -0.02, t: -0.3 }, minDetectableR: 0.15 },
  note: null,
});
const correction = (): Obj => ({ kind: 'correction', id: 'correction-001', at: '2026-01-08', corrects: 'result-001', note: 'The cost model was wrong.' });

const MAKERS: Record<string, () => Obj> = { strategy, test, result, correction };

/** The same object with its schema keys in reverse order, all the way down (arrays and params, which keep their own order, kept). */
function reversed(v: unknown): unknown {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return v;
  return Object.fromEntries(Object.entries(v as Obj).reverse().map(([k, x]) => [k, k === 'params' ? x : reversed(x)]));
}

/** `make()` changed by `change`, which edits it in place. */
function edit(make: () => Obj, change: (o: Obj & { [k: string]: any }) => void): Obj {
  const o = make();
  change(o as any);
  return o;
}

function only(value: unknown, line = 1): MemoryError {
  const r = validateRecord(value, line);
  if (r.ok) throw new Error('expected a rejection');
  expect(r.errors).toHaveLength(1);
  return r.errors[0];
}

function accepted(value: unknown) {
  const r = validateRecord(value, 1);
  if (!r.ok) throw new Error(`unexpected ${JSON.stringify(r.errors)}`);
  return r.record as any;
}

describe('validateRecord: valid records', () => {
  it('accepts all four kinds and builds them with keys in schema order, whatever the input order', () => {
    for (const make of [strategy, handStrategy, test, result, correction]) {
      const r = accepted(reversed(make()));
      expect(r).toEqual(make());
      expect(JSON.stringify(r)).toBe(JSON.stringify(make()));
    }
    const s = accepted(reversed(strategy()));
    expect(Object.keys(s)).toEqual(['kind', 'id', 'at', 'name', 'family', 'genome']);
    expect(Object.keys(s.genome)).toEqual(['strategy', 'params', 'slAtr', 'tpAtr', 'trend', 'exitOnOpposite', 'sessions', 'vol']);
    const t = accepted(reversed(test()));
    expect(Object.keys(t)).toEqual(['kind', 'id', 'at', 'question', 'retrospective', 'plan', 'direction', 'data', 'tries', 'strategies', 'code']);
    expect(Object.keys(t.direction)).toEqual(['info', 'timescale', 'market']);
    expect(Object.keys(t.data)).toEqual(['synthetic', 'source', 'from', 'to', 'unseen']);
    const r = accepted(reversed(result()));
    expect(Object.keys(r)).toEqual(['kind', 'id', 'at', 'test', 'outcome', 'reasons', 'border', 'metrics', 'note']);
    expect(Object.keys(r.metrics)).toEqual(['trades', 'beforeCosts', 'afterCosts', 'minDetectableR']);
    expect(Object.keys(r.metrics.beforeCosts)).toEqual(['meanR', 't']);
    expect(Object.keys(r.metrics.afterCosts)).toEqual(['meanR', 't']);
    expect(Object.keys(accepted(reversed(correction())))).toEqual(['kind', 'id', 'at', 'corrects', 'note']);
  });

  it('returns fresh objects, not the input', () => {
    const input = test();
    const r = accepted(input);
    expect(r).not.toBe(input);
    expect(r.direction).not.toBe(input.direction);
    expect(r.strategies).not.toBe(input.strategies);
  });

  it('accepts the nullable fields as null, every timescale and the edges of the ranges', () => {
    expect(accepted(edit(test, (o) => ((o.retrospective = true), (o.plan = null), (o.code = null), (o.strategies = [])))).plan).toBeNull();
    for (const ts of TIMESCALES) expect(accepted(edit(test, (o) => (o.direction.timescale = ts))).direction.timescale).toBe(ts);
    const m = { trades: null, beforeCosts: { meanR: null, t: null }, afterCosts: { meanR: null, t: null }, minDetectableR: null };
    expect(accepted(edit(result, (o) => (o.metrics = m))).metrics).toEqual(m);
    expect(accepted(edit(result, (o) => (o.metrics.minDetectableR = 0))).metrics.minDetectableR).toBe(0);
    expect(accepted(edit(test, (o) => (o.tries = 1_000_000_000))).tries).toBe(1_000_000_000);
    expect(accepted(edit(test, (o) => (o.data.to = o.data.from))).data.to).toBe('2024-01-01');
    expect(accepted(edit(handStrategy, (o) => ((o.id = 'a'.repeat(64)), (o.name = 'n'.repeat(200)), (o.family = 'f'.repeat(80))))).id).toHaveLength(64);
    expect(accepted(edit(test, (o) => (o.strategies = Array.from({ length: 1000 }, (_, i) => `s-${i}`)))).strategies).toHaveLength(1000);
    const g: Genome = { ...GENOME, tpAtr: 0, trend: 0, sessions: 1, vol: 0, exitOnOpposite: false };
    expect(accepted({ ...strategy(), id: genomeFingerprint(g), genome: g }).genome).toEqual(g);
  });

  it('keeps valid text exactly, spaces and all', () => {
    expect(accepted(edit(handStrategy, (o) => (o.name = '  Ünïcode — rule \\ | ✓ '))).name).toBe('  Ünïcode — rule \\ | ✓ ');
  });

  it('turns -0 into 0 everywhere', () => {
    const r = accepted(JSON.parse('{"kind":"result","id":"result-001","at":"2026-01-07","test":"test-001","outcome":"passed","reasons":[],"border":false,"metrics":{"trades":-0,"beforeCosts":{"meanR":-0,"t":-0},"afterCosts":{"meanR":-0,"t":-0},"minDetectableR":-0},"note":null}'));
    for (const v of [r.metrics.trades, r.metrics.beforeCosts.meanR, r.metrics.beforeCosts.t, r.metrics.afterCosts.meanR, r.metrics.afterCosts.t, r.metrics.minDetectableR]) expect(Object.is(v, 0)).toBe(true);
    const g = { ...GENOME, params: { fast: -0, slow: 23 }, tpAtr: -0, trend: -0 };
    const s = accepted({ ...strategy(), id: genomeFingerprint(g), genome: g });
    expect(Object.is(s.genome.params.fast, 0)).toBe(true);
    expect(Object.is(s.genome.tpAtr, 0)).toBe(true);
    expect(Object.is(s.genome.trend, 0)).toBe(true);
  });
});

describe('validateRecord: errors and their fields', () => {
  it('rejects a non-object, a missing kind and an unknown kind', () => {
    for (const v of [null, [], [strategy()], 5, 'x', true]) expect(only(v, 7)).toEqual({ line: 7, code: 'not-object' });
    expect(only({})).toEqual({ line: 1, code: 'missing-field', field: 'kind' });
    expect(only({ kind: 'note', extra: 1 })).toEqual({ line: 1, code: 'unknown-kind', field: 'kind' });
    expect(only({ kind: 5 })).toEqual({ line: 1, code: 'unknown-kind', field: 'kind' });
    expect(only({ kind: null })).toEqual({ line: 1, code: 'unknown-kind', field: 'kind' });
    // kind only on the prototype is not an own key.
    expect(only(Object.create({ kind: 'strategy' }))).toEqual({ line: 1, code: 'missing-field', field: 'kind' });
  });

  it('rejects an unknown key without naming it, also __proto__ at the top', () => {
    expect(only({ ...strategy(), secret: 'x' })).toEqual({ line: 1, code: 'unknown-field' });
    const proto = JSON.parse(JSON.stringify(correction()).replace('{', '{"__proto__":{"x":1},'));
    expect(Object.keys(proto)).toContain('__proto__');
    expect(only(proto)).toEqual({ line: 1, code: 'unknown-field' });
    // A key of another kind's schema is unknown here.
    expect(only({ ...correction(), test: 'test-001' })).toEqual({ line: 1, code: 'unknown-field' });
  });

  type Case = [string, () => Obj, (o: any) => void, string, string];
  const cases: Case[] = [
    ['id missing', strategy, (o) => delete o.id, 'missing-field', 'id'],
    ['id number', handStrategy, (o) => (o.id = 5), 'bad-type', 'id'],
    ['id upper case', handStrategy, (o) => (o.id = 'Hand-rule'), 'bad-value', 'id'],
    ['id too short', handStrategy, (o) => (o.id = 'ab'), 'bad-value', 'id'],
    ['id too long', handStrategy, (o) => (o.id = 'a'.repeat(65)), 'bad-value', 'id'],
    ['id leading dash', handStrategy, (o) => (o.id = '-abc'), 'bad-value', 'id'],
    ['at missing', handStrategy, (o) => delete o.at, 'missing-field', 'at'],
    ['at number', handStrategy, (o) => (o.at = 20260105), 'bad-type', 'at'],
    ['at short form', handStrategy, (o) => (o.at = '2026-1-05'), 'bad-value', 'at'],
    ['at with time', handStrategy, (o) => (o.at = '2026-01-05T00:00'), 'bad-value', 'at'],
    ['name missing', handStrategy, (o) => delete o.name, 'missing-field', 'name'],
    ['name number', handStrategy, (o) => (o.name = 5), 'bad-type', 'name'],
    ['name empty', handStrategy, (o) => (o.name = ''), 'bad-value', 'name'],
    ['name blank', handStrategy, (o) => (o.name = ' \t '), 'bad-value', 'name'],
    ['name too long', handStrategy, (o) => (o.name = 'n'.repeat(201)), 'bad-value', 'name'],
    ['family too long', handStrategy, (o) => (o.family = 'f'.repeat(81)), 'bad-value', 'family'],
    ['genome missing', handStrategy, (o) => delete o.genome, 'missing-field', 'genome'],
    ['genome array', handStrategy, (o) => (o.genome = []), 'bad-type', 'genome'],
    ['genome string', handStrategy, (o) => (o.genome = 'ema'), 'bad-type', 'genome'],
    ['genome unknown key', strategy, (o) => (o.genome.extra = 1), 'unknown-field', 'genome'],
    ['genome.strategy missing', strategy, (o) => delete o.genome.strategy, 'missing-field', 'genome.strategy'],
    ['genome.strategy number', strategy, (o) => (o.genome.strategy = 1), 'bad-type', 'genome.strategy'],
    ['genome.strategy unknown', strategy, (o) => (o.genome.strategy = 'moon-phase'), 'bad-value', 'genome.strategy'],
    ['genome.params null', strategy, (o) => (o.genome.params = null), 'bad-type', 'genome.params'],
    ['genome.params array', strategy, (o) => (o.genome.params = [1]), 'bad-type', 'genome.params'],
    ['genome.params 17 keys', strategy, (o) => (o.genome.params = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`p${i}`, i]))), 'bad-value', 'genome.params'],
    ['genome.params bad key', strategy, (o) => (o.genome.params = { '1fast': 7 }), 'bad-value', 'genome.params'],
    ['genome.params long key', strategy, (o) => (o.genome.params = { ['k'.repeat(33)]: 7 }), 'bad-value', 'genome.params'],
    ['genome.params string value', strategy, (o) => (o.genome.params = { fast: '7' }), 'bad-type', 'genome.params'],
    ['genome.params infinite value', strategy, (o) => (o.genome.params = { fast: Infinity }), 'bad-value', 'genome.params'],
    ['genome.slAtr zero', strategy, (o) => (o.genome.slAtr = 0), 'bad-value', 'genome.slAtr'],
    ['genome.slAtr NaN', strategy, (o) => (o.genome.slAtr = NaN), 'bad-value', 'genome.slAtr'],
    ['genome.tpAtr negative', strategy, (o) => (o.genome.tpAtr = -1), 'bad-value', 'genome.tpAtr'],
    ['genome.trend fraction', strategy, (o) => (o.genome.trend = 1.5), 'bad-value', 'genome.trend'],
    ['genome.trend negative', strategy, (o) => (o.genome.trend = -50), 'bad-value', 'genome.trend'],
    ['genome.exitOnOpposite number', strategy, (o) => (o.genome.exitOnOpposite = 1), 'bad-type', 'genome.exitOnOpposite'],
    ['genome.sessions zero', strategy, (o) => (o.genome.sessions = 0), 'bad-value', 'genome.sessions'],
    ['genome.sessions too big', strategy, (o) => (o.genome.sessions = 32), 'bad-value', 'genome.sessions'],
    ['genome.vol 3', strategy, (o) => (o.genome.vol = 3), 'bad-value', 'genome.vol'],
    ['genome.vol string', strategy, (o) => (o.genome.vol = '1'), 'bad-type', 'genome.vol'],
    ['genome-ID without genome', handStrategy, (o) => (o.id = 'genome-0123456789abcdef'), 'bad-value', 'id'],
    ['question too long', test, (o) => (o.question = 'q'.repeat(501)), 'bad-value', 'question'],
    ['retrospective string', test, (o) => (o.retrospective = 'no'), 'bad-type', 'retrospective'],
    ['plan number', test, (o) => (o.plan = 5), 'bad-type', 'plan'],
    ['plan too long', test, (o) => (o.plan = 'p'.repeat(4001)), 'bad-value', 'plan'],
    ['direction null', test, (o) => (o.direction = null), 'bad-type', 'direction'],
    ['direction array', test, (o) => (o.direction = []), 'bad-type', 'direction'],
    ['direction unknown key', test, (o) => (o.direction.extra = 'x'), 'unknown-field', 'direction'],
    ['direction.info missing', test, (o) => delete o.direction.info, 'missing-field', 'direction.info'],
    ['direction.info too long', test, (o) => (o.direction.info = 'i'.repeat(61)), 'bad-value', 'direction.info'],
    ['direction.timescale unknown', test, (o) => (o.direction.timescale = 'year'), 'bad-value', 'direction.timescale'],
    ['direction.timescale number', test, (o) => (o.direction.timescale = 1), 'bad-type', 'direction.timescale'],
    ['direction.market empty', test, (o) => (o.direction.market = ''), 'bad-value', 'direction.market'],
    ['data unknown key', test, (o) => (o.data.extra = 1), 'unknown-field', 'data'],
    ['data.synthetic null', test, (o) => (o.data.synthetic = null), 'bad-type', 'data.synthetic'],
    ['data.source too long', test, (o) => (o.data.source = 's'.repeat(201)), 'bad-value', 'data.source'],
    ['data.from not a date', test, (o) => (o.data.from = '2024-13-01'), 'bad-value', 'data.from'],
    ['data.unseen missing', test, (o) => delete o.data.unseen, 'missing-field', 'data.unseen'],
    ['tries zero', test, (o) => (o.tries = 0), 'bad-value', 'tries'],
    ['tries fraction', test, (o) => (o.tries = 1.5), 'bad-value', 'tries'],
    ['tries too many', test, (o) => (o.tries = 1_000_000_001), 'bad-value', 'tries'],
    ['tries string', test, (o) => (o.tries = '3'), 'bad-type', 'tries'],
    ['strategies string', test, (o) => (o.strategies = 'hand-rule'), 'bad-type', 'strategies'],
    ['strategies number element', test, (o) => (o.strategies = [5]), 'bad-type', 'strategies'],
    ['strategies bad ID', test, (o) => (o.strategies = ['Hand']), 'bad-value', 'strategies'],
    ['strategies duplicate', test, (o) => (o.strategies = ['hand-rule', 'hand-rule']), 'bad-value', 'strategies'],
    ['strategies 1001', test, (o) => (o.strategies = Array.from({ length: 1001 }, (_, i) => `s-${i}`)), 'bad-value', 'strategies'],
    ['code upper case', test, (o) => (o.code = 'A'.repeat(40)), 'bad-value', 'code'],
    ['code too short', test, (o) => (o.code = 'a'.repeat(39)), 'bad-value', 'code'],
    ['code number', test, (o) => (o.code = 5), 'bad-type', 'code'],
    ['plan null before the run', test, (o) => (o.plan = null), 'bad-value', 'plan'],
    ['data.to before data.from', test, (o) => (o.data.to = '2023-12-31'), 'bad-value', 'data.to'],
    ['test bad ID', result, (o) => (o.test = 'T'), 'bad-value', 'test'],
    ['outcome unknown', result, (o) => (o.outcome = 'won'), 'bad-value', 'outcome'],
    ['outcome number', result, (o) => (o.outcome = 1), 'bad-type', 'outcome'],
    ['reasons string', result, (o) => (o.reasons = 'selection-luck'), 'bad-type', 'reasons'],
    ['reasons number element', result, (o) => (o.reasons = [3]), 'bad-type', 'reasons'],
    ['reasons unknown code', result, (o) => (o.reasons = ['bad-luck']), 'bad-value', 'reasons'],
    ['border null', result, (o) => (o.border = null), 'bad-type', 'border'],
    ['metrics array', result, (o) => (o.metrics = []), 'bad-type', 'metrics'],
    ['metrics unknown key', result, (o) => (o.metrics.sharpe = 1), 'unknown-field', 'metrics'],
    ['metrics.trades missing', result, (o) => delete o.metrics.trades, 'missing-field', 'metrics.trades'],
    ['metrics.trades negative', result, (o) => (o.metrics.trades = -1), 'bad-value', 'metrics.trades'],
    ['metrics.trades fraction', result, (o) => (o.metrics.trades = 1.5), 'bad-value', 'metrics.trades'],
    ['metrics.beforeCosts null', result, (o) => (o.metrics.beforeCosts = null), 'bad-type', 'metrics.beforeCosts'],
    ['metrics.afterCosts unknown key', result, (o) => (o.metrics.afterCosts.p = 0.1), 'unknown-field', 'metrics.afterCosts'],
    ['metrics.afterCosts.t string', result, (o) => (o.metrics.afterCosts.t = '1'), 'bad-type', 'metrics.afterCosts.t'],
    ['metrics.beforeCosts.meanR missing', result, (o) => delete o.metrics.beforeCosts.meanR, 'missing-field', 'metrics.beforeCosts.meanR'],
    ['metrics.minDetectableR negative', result, (o) => (o.metrics.minDetectableR = -0.1), 'bad-value', 'metrics.minDetectableR'],
    ['note empty', result, (o) => (o.note = ''), 'bad-value', 'note'],
    ['note missing', result, (o) => delete o.note, 'missing-field', 'note'],
    ['corrects bad ID', correction, (o) => (o.corrects = 'X'), 'bad-value', 'corrects'],
    ['correction note null', correction, (o) => (o.note = null), 'bad-type', 'note'],
    ['correction note too long', correction, (o) => (o.note = 'n'.repeat(1001)), 'bad-value', 'note'],
  ];
  it.each(cases)('%s', (_name, make, change, code, field) => {
    expect(only(edit(make, change), 4)).toEqual({ line: 4, code, field });
  });

  it('never puts an input key, index or value in an error', () => {
    const marker = 'zz-marker-zz';
    const errs = [
      only({ ...strategy(), [marker]: 1 }),
      only(edit(strategy, (o) => (o.genome.params = { [marker]: 1 }))),
      only(edit(test, (o) => (o.strategies = ['ok-id', marker.toUpperCase()]))),
      only(edit(result, (o) => (o.note = marker + '\u0007'))),
    ];
    expect(errs).toEqual([
      { line: 1, code: 'unknown-field' },
      { line: 1, code: 'bad-value', field: 'genome.params' },
      { line: 1, code: 'bad-value', field: 'strategies' },
      { line: 1, code: 'bad-value', field: 'note' },
    ]);
    expect(JSON.stringify(errs)).not.toMatch(/marker/i);
  });
});

describe('validateRecord: order of precedence', () => {
  it('reports the first problem in schema order', () => {
    // An unknown key comes before any missing key.
    expect(only({ kind: 'test', extra: 1 })).toEqual({ line: 1, code: 'unknown-field' });
    // A missing ID comes before a bad date.
    expect(only(edit(handStrategy, (o) => (delete o.id, (o.at = 'yesterday'))))).toEqual({ line: 1, code: 'missing-field', field: 'id' });
    // A bad name comes before a bad genome.
    expect(only(edit(strategy, (o) => ((o.name = ''), (o.genome.vol = 9))))).toEqual({ line: 1, code: 'bad-value', field: 'name' });
    // A genome's unknown keys come before its missing ones.
    expect(only(edit(strategy, (o) => (delete o.genome.strategy, (o.genome.extra = 1))))).toEqual({ line: 1, code: 'unknown-field', field: 'genome' });
    // A nested object's unknown key comes before its bad values, a nested object before later fields.
    expect(only(edit(test, (o) => ((o.direction.extra = 1), (o.direction.info = ''))))).toEqual({ line: 1, code: 'unknown-field', field: 'direction' });
    expect(only(edit(test, (o) => ((o.direction = null), (o.data = null))))).toEqual({ line: 1, code: 'bad-type', field: 'direction' });
    // Depth first: metrics.beforeCosts.t before metrics.afterCosts.
    expect(only(edit(result, (o) => ((o.metrics.beforeCosts.t = 'x'), (o.metrics.afterCosts = null))))).toEqual({ line: 1, code: 'bad-type', field: 'metrics.beforeCosts.t' });
    // The genome type is checked before the ID rule for strategies without a genome.
    expect(only(edit(handStrategy, (o) => ((o.id = 'genome-0123456789abcdef'), (o.genome = 5))))).toEqual({ line: 1, code: 'bad-type', field: 'genome' });
    // Field checks come before the checks across fields.
    expect(only(edit(test, (o) => ((o.plan = null), (o.code = 'x'))))).toEqual({ line: 1, code: 'bad-value', field: 'code' });
    expect(only(edit(result, (o) => ((o.outcome = 'passed'), (o.border = true), (o.note = ''))))).toEqual({ line: 1, code: 'bad-value', field: 'note' });
    expect(only(edit(strategy, (o) => ((o.id = 'not-the-print'), (o.family = ''))))).toEqual({ line: 1, code: 'bad-value', field: 'family' });
  });

  it('reports a missing plan before dates in the wrong order', () => {
    expect(only(edit(test, (o) => ((o.plan = null), (o.data.to = '2023-01-01'))))).toEqual({ line: 1, code: 'bad-value', field: 'plan' });
    expect(only(edit(test, (o) => ((o.plan = null), (o.retrospective = true), (o.data.to = '2023-01-01'))))).toEqual({ line: 1, code: 'bad-value', field: 'data.to' });
  });
});

describe('validateRecord: dates, text and keys shaped like prototypes', () => {
  it('accepts only real calendar dates in 2000 through 2099', () => {
    for (const d of ['2026-02-30', '1999-12-31', '2100-01-01', '2023-02-29', '1900-02-29', '2026-04-31', '2026-00-10', '2026-01-00', ' 2026-01-05', '2026-01-05 ']) {
      expect(only(edit(handStrategy, (o) => (o.at = d)))).toEqual({ line: 1, code: 'bad-value', field: 'at' });
    }
    for (const d of ['2024-02-29', '2000-02-29', '2000-01-01', '2099-12-31', '2026-12-31']) expect(accepted(edit(handStrategy, (o) => (o.at = d))).at).toBe(d);
  });

  it('rejects text with invisible, control or separator characters', () => {
    const invisible = ['a\u{200b}b', 'bell\u{0007}', 'line\nbreak', 'tab\tbed', 'rtl\u{202e}', 'sep\u{2028}', 'para\u{2029}', 'lone\u{d800}', 'bom\u{feff}', 'del\u{007f}', 'soft\u{00ad}'];
    for (const bad of invisible) {
      expect(only(edit(handStrategy, (o) => (o.name = bad)))).toEqual({ line: 1, code: 'bad-value', field: 'name' });
      expect(only(edit(test, (o) => (o.question = bad)))).toEqual({ line: 1, code: 'bad-value', field: 'question' });
    }
  });

  it('rejects a __proto__ parameter and keeps an own constructor parameter through a JSON round trip', () => {
    const proto = JSON.parse(JSON.stringify(strategy()).replace('"params":{', '"params":{"__proto__":1,'));
    expect(Object.keys(proto.genome.params)).toContain('__proto__');
    expect(only(proto)).toEqual({ line: 1, code: 'bad-value', field: 'genome.params' });

    const g = { ...GENOME, params: JSON.parse('{"constructor":3,"fast":7}') };
    const input = JSON.parse(JSON.stringify({ ...strategy(), id: genomeFingerprint(g), genome: g }));
    const r = accepted(input);
    expect(Object.prototype.hasOwnProperty.call(r.genome.params, 'constructor')).toBe(true);
    expect(r.genome.params.constructor).toBe(3);
    expect(Object.keys(r.genome.params)).toEqual(['constructor', 'fast']);
    const again = accepted(JSON.parse(JSON.stringify(r)));
    expect(again).toEqual(r);
    expect(JSON.stringify(again)).toBe(JSON.stringify(r));
    expect(({} as Obj).constructor).toBe(Object);
  });
});

describe('validateRecord: results', () => {
  const [A, B, C] = [REASONS[1].code, REASONS[4].code, REASONS[6].code];
  const run = (outcome: string, reasons: string[], border: boolean) => validateRecord({ ...result(), outcome, reasons, border }, 1);
  const field = (outcome: string, reasons: string[], border: boolean) => {
    const r = run(outcome, reasons, border);
    return r.ok ? 'ok' : r.errors[0].field;
  };

  it('accepts and rejects the combinations of outcome, reasons and border', () => {
    for (const outcome of ['passed', 'aborted']) {
      expect(field(outcome, [], false)).toBe('ok');
      expect(field(outcome, [], true)).toBe('border');
      expect(field(outcome, [A], false)).toBe('reasons');
      expect(field(outcome, [A], true)).toBe('border');
      expect(field(outcome, [A, B], true)).toBe('border');
    }
    expect(field('failed', [], false)).toBe('reasons');
    expect(field('failed', [], true)).toBe('reasons');
    expect(field('failed', [A], false)).toBe('ok');
    expect(field('failed', [A], true)).toBe('ok');
    expect(field('failed', [A, B], true)).toBe('ok');
    expect(field('failed', [B, A], true)).toBe('reasons');
    expect(field('failed', [A, B], false)).toBe('reasons');
    expect(field('failed', [A, A], true)).toBe('reasons');
    expect(field('failed', [A, B, C], true)).toBe('reasons');
    const r = run('passed', [], true);
    expect(r.ok ? null : r.errors).toEqual([{ line: 1, code: 'bad-value', field: 'border' }]);
  });
});

describe('validateRecord: strategy fingerprints', () => {
  it('requires the genome fingerprint as the ID of a strategy with a genome', () => {
    expect(accepted(strategy()).id).toBe(SID);
    expect(only(edit(strategy, (o) => (o.id = 'ema-cross-7-23')))).toEqual({ line: 1, code: 'bad-fingerprint', field: 'id' });
    expect(only(edit(strategy, (o) => (o.genome.slAtr = 1.3)))).toEqual({ line: 1, code: 'bad-fingerprint', field: 'id' });
    expect(only(edit(strategy, (o) => (o.id = 'genome-0000000000000000')))).toEqual({ line: 1, code: 'bad-fingerprint', field: 'id' });
  });
});

describe('validateGenome', () => {
  it('validates a genome on its own with an empty prefix', () => {
    const r = validateGenome(reversed(GENOME), 3, '');
    expect(r).toEqual({ ok: true, genome: GENOME });
    if (r.ok) expect(Object.keys(r.genome)).toEqual(['strategy', 'params', 'slAtr', 'tpAtr', 'trend', 'exitOnOpposite', 'sessions', 'vol']);
    expect(validateGenome(null, 3, '')).toEqual({ ok: false, errors: [{ line: 3, code: 'not-object' }] });
    expect(validateGenome([GENOME], 3, '')).toEqual({ ok: false, errors: [{ line: 3, code: 'not-object' }] });
    expect(validateGenome({ ...GENOME, x: 1 }, 3, '')).toEqual({ ok: false, errors: [{ line: 3, code: 'unknown-field' }] });
    expect(validateGenome({ ...GENOME, vol: 5 }, 3, '')).toEqual({ ok: false, errors: [{ line: 3, code: 'bad-value', field: 'vol' }] });
    const { sessions: _omit, ...rest } = GENOME;
    expect(validateGenome(rest, 3, '')).toEqual({ ok: false, errors: [{ line: 3, code: 'missing-field', field: 'sessions' }] });
  });

  it('uses the given prefix in fields', () => {
    expect(validateGenome({ ...GENOME, slAtr: -1 }, 2, 'genome.')).toEqual({ ok: false, errors: [{ line: 2, code: 'bad-value', field: 'genome.slAtr' }] });
  });
});

describe('validateRecord: the judge of a test', () => {
  const JUDGE = { targetMilliR: 100, testFrom: '2016-12-31', inputSha256: 'b'.repeat(64) };
  const judged = (): Obj => ({ ...test(), data: { synthetic: false, source: 'invented', from: '2016-01-01', to: '2017-12-30', unseen: false }, judge: { ...JUDGE } });
  const withJudge = (change: (j: Obj & { [k: string]: any }) => void, o: Partial<Obj> = {}) => edit(judged, (r) => { Object.assign(r, o); change(r.judge); });

  it('accepts a judge as the last key and keeps a test without one free of it', () => {
    const r = accepted(reversed(judged()));
    expect(Object.keys(r)).toEqual(['kind', 'id', 'at', 'question', 'retrospective', 'plan', 'direction', 'data', 'tries', 'strategies', 'code', 'judge']);
    expect(Object.keys(r.judge)).toEqual(['targetMilliR', 'testFrom', 'inputSha256']);
    expect(r.judge).toEqual(JUDGE);
    expect(Object.prototype.hasOwnProperty.call(accepted(test()), 'judge')).toBe(false);
  });

  it('wants targetMilliR a whole number 50..500', () => {
    for (const v of [50, 500, 100]) expect(accepted(withJudge((j) => (j.targetMilliR = v))).judge.targetMilliR).toBe(v);
    for (const v of [49, 501, 50.5, 0, -100, 1e9]) expect(only(withJudge((j) => (j.targetMilliR = v)))).toEqual({ line: 1, code: 'bad-value', field: 'judge.targetMilliR' });
    expect(only(withJudge((j) => (j.targetMilliR = '100')))).toEqual({ line: 1, code: 'bad-type', field: 'judge.targetMilliR' });
  });

  it('wants a real testFrom date and a lowercase 64-character hash', () => {
    for (const v of ['2017-02-29', '2016-13-01', '2016-12-31T00:00', '1999-12-31']) expect(only(withJudge((j) => (j.testFrom = v)))).toEqual({ line: 1, code: 'bad-value', field: 'judge.testFrom' });
    expect(only(withJudge((j) => (j.testFrom = 20161231)))).toEqual({ line: 1, code: 'bad-type', field: 'judge.testFrom' });
    for (const v of ['B'.repeat(64), 'b'.repeat(63), 'b'.repeat(65), 'g'.repeat(64), ` ${'b'.repeat(63)}`]) expect(only(withJudge((j) => (j.inputSha256 = v)))).toEqual({ line: 1, code: 'bad-value', field: 'judge.inputSha256' });
    expect(only(withJudge((j) => (j.inputSha256 = null)))).toEqual({ line: 1, code: 'bad-type', field: 'judge.inputSha256' });
  });

  it('refuses missing, unknown and wrongly typed judge keys, first problem first', () => {
    expect(only(edit(judged, (r) => (r.judge = null)))).toEqual({ line: 1, code: 'bad-type', field: 'judge' });
    expect(only(edit(judged, (r) => (r.judge = [])))).toEqual({ line: 1, code: 'bad-type', field: 'judge' });
    expect(only(edit(judged, (r) => (r.judge = undefined)))).toEqual({ line: 1, code: 'bad-type', field: 'judge' });
    expect(only(withJudge((j) => (j.extra = 1)))).toEqual({ line: 1, code: 'unknown-field', field: 'judge' });
    expect(only(withJudge((j) => delete j.targetMilliR))).toEqual({ line: 1, code: 'missing-field', field: 'judge.targetMilliR' });
    expect(only(withJudge((j) => delete j.testFrom))).toEqual({ line: 1, code: 'missing-field', field: 'judge.testFrom' });
    expect(only(withJudge((j) => delete j.inputSha256))).toEqual({ line: 1, code: 'missing-field', field: 'judge.inputSha256' });
    // In order: unknown keys, then targetMilliR, testFrom, inputSha256; code before judge, judge before the cross checks.
    expect(only(withJudge((j) => Object.assign(j, { extra: 1, targetMilliR: 1 })))).toEqual({ line: 1, code: 'unknown-field', field: 'judge' });
    expect(only(withJudge((j) => Object.assign(j, { targetMilliR: 1, testFrom: 'x', inputSha256: 'x' })))).toEqual({ line: 1, code: 'bad-value', field: 'judge.targetMilliR' });
    expect(only(withJudge((j) => Object.assign(j, { testFrom: 'x', inputSha256: 'x' })))).toEqual({ line: 1, code: 'bad-value', field: 'judge.testFrom' });
    expect(only(withJudge((j) => (j.targetMilliR = 1), { code: 'x' }))).toEqual({ line: 1, code: 'bad-value', field: 'code' });
    expect(only(withJudge((j) => (j.targetMilliR = 1), { plan: null }))).toEqual({ line: 1, code: 'bad-value', field: 'judge.targetMilliR' });
    expect(only(withJudge((j) => (j.testFrom = '2030-01-01'), { plan: null }))).toEqual({ line: 1, code: 'bad-value', field: 'plan' });
    expect(only(withJudge((j) => (j.testFrom = '2030-01-01'), { data: { synthetic: false, source: 'x', from: '2017-01-01', to: '2016-01-01', unseen: false } }))).toEqual({ line: 1, code: 'bad-value', field: 'data.to' });
  });

  it('refuses a judge on a retrospective test before the part lengths', () => {
    expect(only(withJudge(() => undefined, { retrospective: true }))).toEqual({ line: 1, code: 'bad-value', field: 'judge' });
    expect(only(withJudge((j) => (j.testFrom = '2030-01-01'), { retrospective: true }))).toEqual({ line: 1, code: 'bad-value', field: 'judge' });
  });

  it('wants both parts at least 365 whole UTC days: for 2016-01-01 through 2017-12-30 only 2016-12-31 splits', () => {
    expect(accepted(judged()).judge.testFrom).toBe('2016-12-31');
    for (const v of ['2016-12-30', '2017-01-01', '2016-01-01', '2017-12-30', '2015-12-31', '2018-06-01']) expect(only(withJudge((j) => (j.testFrom = v)))).toEqual({ line: 1, code: 'bad-value', field: 'judge.testFrom' });
    // 365 versus 364 days in each part on its own, a leap day included.
    const period = (from: string, to: string, testFrom: string) => withJudge((j) => (j.testFrom = testFrom), { data: { synthetic: false, source: 'x', from, to, unseen: false } });
    expect(accepted(period('2015-01-01', '2020-12-31', '2016-01-01')).judge.testFrom).toBe('2016-01-01');
    expect(only(period('2015-01-02', '2020-12-31', '2016-01-01'))).toEqual({ line: 1, code: 'bad-value', field: 'judge.testFrom' });
    expect(accepted(period('2010-01-01', '2020-02-29', '2019-03-02')).judge.testFrom).toBe('2019-03-02');
    expect(only(period('2010-01-01', '2020-02-28', '2019-03-02'))).toEqual({ line: 1, code: 'bad-value', field: 'judge.testFrom' });
  });
});

describe('every kind', () => {
  it('has a valid example', () => {
    for (const make of Object.values(MAKERS)) expect(validateRecord(make(), 1).ok).toBe(true);
  });
});

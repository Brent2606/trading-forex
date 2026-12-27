import { describe, expect, it } from 'vitest';
import type { Genome } from '../src/core/genome';
import { genomeFingerprint } from '../src/memory/fingerprint';
import { checkNext, parseMemory, serializeRecord, withRecord } from '../src/memory/store';
import type { Memory, MemoryRecord } from '../src/memory/types';
import { validateRecord } from '../src/memory/validate';

type Obj = Record<string, unknown>;

const GENOME: Genome = { strategy: 'donchian', params: { period: 20 }, slAtr: 2, tpAtr: 0, trend: 0, exitOnOpposite: false, sessions: 31, vol: 0 };
const GID = genomeFingerprint(GENOME);

const strategy = (id: string, at = '2026-01-05'): Obj => ({ kind: 'strategy', id, at, name: `Rule ${id}`, family: 'breakout', genome: null });
const genomeStrategy = (): Obj => ({ kind: 'strategy', id: GID, at: '2026-01-05', name: 'Donchian 20', family: 'breakout', genome: GENOME });
const test = (id: string, strategies: string[], at = '2026-01-10'): Obj => ({
  kind: 'test',
  id,
  at,
  question: 'Is there an edge?',
  retrospective: false,
  plan: 'Fixed plan.',
  direction: { info: 'price', timescale: 'day', market: 'EURUSD' },
  data: { synthetic: true, source: 'generated', from: '2025-01-01', to: '2025-12-31', unseen: true },
  tries: 3,
  strategies,
  code: null,
});
const result = (id: string, testId: string, at = '2026-01-12', outcome = 'failed'): Obj => ({
  kind: 'result',
  id,
  at,
  test: testId,
  outcome,
  reasons: outcome === 'failed' ? ['too-little-evidence'] : [],
  border: false,
  metrics: { trades: 10, beforeCosts: { meanR: 0.05, t: 0.4 }, afterCosts: { meanR: -0.01, t: -0.1 }, minDetectableR: 0.3 },
  note: null,
});
const correction = (id: string, corrects: string, at = '2026-01-15'): Obj => ({ kind: 'correction', id, at, corrects, note: 'Withdrawn.' });

const EMPTY = (() => {
  const p = parseMemory('');
  if (!p.ok) throw new Error('empty memory must parse');
  return p.memory;
})();

/** A memory built by checking and adding each value in turn. */
function build(values: Obj[]): Memory {
  let m = EMPTY;
  for (const v of values) {
    const c = checkNext(m, v);
    if (!c.ok) throw new Error(`fixture rejected: ${JSON.stringify(c.errors)}`);
    m = withRecord(m, c.record);
  }
  return m;
}

const file = (values: unknown[]) => values.map((v) => JSON.stringify(v) + '\n').join('');

/** The base history: two strategies, a test of both, its result. */
const BASE = [strategy('rule-a'), strategy('rule-b'), test('test-1', ['rule-a', 'rule-b']), result('result-1', 'test-1')];

function errorsOf(m: Memory, v: unknown, line?: number) {
  const c = line === undefined ? checkNext(m, v) : checkNext(m, v, line);
  return c.ok ? 'ok' : c.errors;
}

describe('checkNext', () => {
  it('accepts a valid next record and passes on validation errors with the next line number', () => {
    const m = build(BASE);
    expect(checkNext(m, strategy('rule-c'))).toEqual({ ok: true, record: strategy('rule-c') });
    expect(errorsOf(m, { kind: 'strategy' })).toEqual([{ line: 5, code: 'missing-field', field: 'id' }]);
    expect(errorsOf(m, 7, 42)).toEqual([{ line: 42, code: 'not-object' }]);
    expect(errorsOf(build([genomeStrategy()]), { ...genomeStrategy(), id: 'genome-ffffffffffffffff' })).toEqual([{ line: 2, code: 'bad-fingerprint', field: 'id' }]);
  });

  it('refuses an ID used before, of any kind and also when withdrawn', () => {
    const m = build([...BASE, correction('fix-1', 'rule-b')]);
    expect(errorsOf(m, strategy('test-1'))).toEqual([{ line: 6, code: 'duplicate-id' }]);
    expect(errorsOf(m, strategy('rule-b'))).toEqual([{ line: 6, code: 'duplicate-id' }]);
    expect(errorsOf(m, correction('fix-1', 'rule-a'))).toEqual([{ line: 6, code: 'duplicate-id' }]);
  });

  it('refuses references to missing records or records of the wrong kind', () => {
    const m = build([...BASE, correction('fix-1', 'result-1')]);
    expect(errorsOf(m, result('result-2', 'test-9'))).toEqual([{ line: 6, code: 'unknown-reference', field: 'test' }]);
    expect(errorsOf(m, result('result-2', 'rule-a'))).toEqual([{ line: 6, code: 'unknown-reference', field: 'test' }]);
    expect(errorsOf(m, test('test-2', ['rule-a', 'rule-z']))).toEqual([{ line: 6, code: 'unknown-reference', field: 'strategies' }]);
    expect(errorsOf(m, test('test-2', ['test-1']))).toEqual([{ line: 6, code: 'unknown-reference', field: 'strategies' }]);
    expect(errorsOf(m, correction('fix-2', 'nothing-here'))).toEqual([{ line: 6, code: 'unknown-reference', field: 'corrects' }]);
    // A correction cannot be corrected.
    expect(errorsOf(m, correction('fix-2', 'fix-1'))).toEqual([{ line: 6, code: 'unknown-reference', field: 'corrects' }]);
    // Strategies, tests and results can.
    for (const target of ['rule-a', 'test-1']) expect(checkNext(m, correction('fix-2', target)).ok).toBe(true);
  });

  it('refuses references to withdrawn records, a second withdrawal included', () => {
    const m = build([...BASE, correction('fix-1', 'rule-b'), correction('fix-2', 'test-1')]);
    expect(errorsOf(m, test('test-2', ['rule-a', 'rule-b']))).toEqual([{ line: 7, code: 'withdrawn-reference', field: 'strategies' }]);
    expect(errorsOf(m, result('result-2', 'test-1'))).toEqual([{ line: 7, code: 'withdrawn-reference', field: 'test' }]);
    expect(errorsOf(m, correction('fix-3', 'rule-b'))).toEqual([{ line: 7, code: 'withdrawn-reference', field: 'corrects' }]);
    expect(errorsOf(m, correction('fix-3', 'test-1'))).toEqual([{ line: 7, code: 'withdrawn-reference', field: 'corrects' }]);
  });

  it('refuses a second result for a test and accepts a replacement after the first is withdrawn', () => {
    const m = build(BASE);
    expect(errorsOf(m, result('result-2', 'test-1'))).toEqual([{ line: 5, code: 'result-exists' }]);
    const corrected = build([...BASE, correction('fix-1', 'result-1')]);
    expect(corrected.resultByTest.has('test-1')).toBe(false);
    const c = checkNext(corrected, result('result-2', 'test-1', '2026-01-20', 'passed'));
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    const replaced = withRecord(corrected, c.record);
    expect(replaced.resultByTest.get('test-1')).toBe('result-2');
    expect(errorsOf(replaced, result('result-3', 'test-1', '2026-01-21'))).toEqual([{ line: 7, code: 'result-exists' }]);
    // The withdrawn result stays in the file order and the ID index.
    expect(replaced.records.map((r) => r.id)).toEqual(['rule-a', 'rule-b', 'test-1', 'result-1', 'fix-1', 'result-2']);
    expect(replaced.byId.get('result-1')?.kind).toBe('result');
    expect([...replaced.withdrawn]).toEqual(['result-1']);
  });

  it('refuses a date before any record it refers to', () => {
    const m = build([strategy('rule-a', '2026-01-01'), strategy('rule-b', '2026-01-09'), test('test-1', ['rule-a', 'rule-b'], '2026-01-10')]);
    expect(errorsOf(m, test('test-2', ['rule-a', 'rule-b'], '2026-01-08'))).toEqual([{ line: 4, code: 'bad-value', field: 'at' }]);
    expect(checkNext(m, test('test-2', ['rule-a', 'rule-b'], '2026-01-09')).ok).toBe(true);
    expect(errorsOf(m, result('result-1', 'test-1', '2026-01-09'))).toEqual([{ line: 4, code: 'bad-value', field: 'at' }]);
    expect(checkNext(m, result('result-1', 'test-1', '2026-01-10')).ok).toBe(true);
    expect(errorsOf(m, correction('fix-1', 'rule-b', '2026-01-08'))).toEqual([{ line: 4, code: 'bad-value', field: 'at' }]);
  });

  it('refuses a valid, fully linked record whose canonical line is longer than 20,000 code units', () => {
    const ids = Array.from({ length: 400 }, (_, i) => `s${String(i).padStart(3, '0')}-`.padEnd(64, 'x'));
    expect(new Set(ids).size).toBe(400);
    expect(ids.every((id) => id.length === 64)).toBe(true);
    const m = build(ids.map((id) => strategy(id)));
    const candidate = test('test-long', ids);
    expect(validateRecord(candidate, 1).ok).toBe(true);
    expect(JSON.stringify(candidate).length).toBeGreaterThan(20_000);
    expect(errorsOf(m, candidate)).toEqual([{ line: 401, code: 'line-too-long' }]);
    expect(checkNext(m, test('test-short', ids.slice(0, 250))).ok).toBe(true);
  });

  it('reports only the earliest failing rule', () => {
    const m = build([...BASE, correction('fix-1', 'rule-b')]);
    // Duplicate ID before an unknown reference.
    expect(errorsOf(m, result('rule-a', 'test-9'))).toEqual([{ line: 6, code: 'duplicate-id' }]);
    // Any unknown reference before any withdrawn one, whatever the array order.
    expect(errorsOf(m, test('test-2', ['rule-b', 'rule-z']))).toEqual([{ line: 6, code: 'unknown-reference', field: 'strategies' }]);
    // Withdrawn before the date.
    expect(errorsOf(m, test('test-2', ['rule-b'], '2026-01-01'))).toEqual([{ line: 6, code: 'withdrawn-reference', field: 'strategies' }]);
    // An existing result before the date.
    expect(errorsOf(m, result('result-2', 'test-1', '2026-01-01'))).toEqual([{ line: 6, code: 'result-exists' }]);
    // A withdrawn test before an existing result.
    const gone = build([...BASE, correction('fix-1', 'test-1')]);
    expect(errorsOf(gone, result('result-2', 'test-1'))).toEqual([{ line: 6, code: 'withdrawn-reference', field: 'test' }]);
    // Validation before everything else.
    expect(errorsOf(m, { ...result('rule-a', 'test-9'), note: '' })).toEqual([{ line: 6, code: 'bad-value', field: 'note' }]);
  });
});

describe('withRecord', () => {
  it('leaves the previous memory and its collections unchanged', () => {
    const before = build(BASE);
    const snapshot = { records: [...before.records], byId: new Map(before.byId), withdrawn: new Set(before.withdrawn), resultByTest: new Map(before.resultByTest) };
    const c = checkNext(before, correction('fix-1', 'result-1'));
    if (!c.ok) throw new Error('fixture');
    const after = withRecord(before, c.record);
    expect(after).not.toBe(before);
    expect(after.records).toHaveLength(5);
    expect(after.withdrawn.has('result-1')).toBe(true);
    expect(after.resultByTest.has('test-1')).toBe(false);
    expect(before.records).toEqual(snapshot.records);
    expect(before.byId).toEqual(snapshot.byId);
    expect(before.withdrawn).toEqual(snapshot.withdrawn);
    expect(before.resultByTest).toEqual(snapshot.resultByTest);
    expect(before.byId.has('fix-1')).toBe(false);
  });
});

describe('serializeRecord', () => {
  it('writes one JSON line in schema order that reads back to the same record', () => {
    for (const v of [...BASE, genomeStrategy(), correction('fix-1', 'result-1')]) {
      const c = validateRecord(v, 1);
      if (!c.ok) throw new Error('fixture');
      const line = serializeRecord(c.record);
      expect(line).not.toContain('\n');
      expect(line).toBe(JSON.stringify(v));
      const back = validateRecord(JSON.parse(line), 1);
      expect(back).toEqual(c);
    }
  });

  it('puts a record built with keys in another order in schema order', () => {
    const shuffled = { note: 'Withdrawn.', corrects: 'result-1', at: '2026-01-15', id: 'fix-1', kind: 'correction' } as MemoryRecord;
    expect(serializeRecord(shuffled)).toBe('{"kind":"correction","id":"fix-1","at":"2026-01-15","corrects":"result-1","note":"Withdrawn."}');
  });

  it('refuses a hand-built record that is not valid, such as one with an extra field', () => {
    const extra = { extra: 1, kind: 'correction', id: 'fix-1', at: '2026-01-15', corrects: 'result-1', note: 'Withdrawn.' } as MemoryRecord;
    expect(() => serializeRecord(extra)).toThrow('serializeRecord: not a valid record');
    const badNote = { kind: 'correction', id: 'fix-1', at: '2026-01-15', corrects: 'result-1', note: '' } as MemoryRecord;
    expect(() => serializeRecord(badNote)).toThrow('serializeRecord: not a valid record');
  });

  it('keeps the bytes of a test without a judge and puts a judge last, from shuffled and spaced input', () => {
    const legacy =
      '{"kind":"test","id":"test-1","at":"2026-01-10","question":"Is there an edge?","retrospective":false,"plan":"Fixed plan.",' +
      '"direction":{"info":"price","timescale":"day","market":"EURUSD"},"data":{"synthetic":true,"source":"generated","from":"2025-01-01","to":"2025-12-31","unseen":true},' +
      '"tries":3,"strategies":["rule-a","rule-b"],"code":null}';
    const shuffle = (o: Obj): Obj => Object.fromEntries(Object.entries(o).reverse().map(([k, v]) => [k, typeof v === 'object' && v !== null && !Array.isArray(v) ? shuffle(v as Obj) : v]));
    const spaced = (o: Obj) => JSON.parse(JSON.stringify(shuffle(o), null, 3)) as MemoryRecord;
    expect(serializeRecord(test('test-1', ['rule-a', 'rule-b']) as unknown as MemoryRecord)).toBe(legacy);
    expect(serializeRecord(spaced(test('test-1', ['rule-a', 'rule-b'])))).toBe(legacy);
    const parsedLegacy = parseMemory(file([strategy('rule-a'), strategy('rule-b')]) + legacy + '\n');
    expect(parsedLegacy.ok && serializeRecord(parsedLegacy.memory.records[2])).toBe(legacy);
    const judged = {
      ...test('test-1', ['rule-a', 'rule-b']),
      data: { synthetic: true, source: 'generated', from: '2016-01-01', to: '2017-12-30', unseen: false },
      judge: { targetMilliR: 250, testFrom: '2016-12-31', inputSha256: 'c'.repeat(64) },
    };
    const line =
      '{"kind":"test","id":"test-1","at":"2026-01-10","question":"Is there an edge?","retrospective":false,"plan":"Fixed plan.",' +
      '"direction":{"info":"price","timescale":"day","market":"EURUSD"},"data":{"synthetic":true,"source":"generated","from":"2016-01-01","to":"2017-12-30","unseen":false},' +
      `"tries":3,"strategies":["rule-a","rule-b"],"code":null,"judge":{"targetMilliR":250,"testFrom":"2016-12-31","inputSha256":"${'c'.repeat(64)}"}}`;
    expect(serializeRecord(spaced(judged))).toBe(line);
    const m = build([strategy('rule-a'), strategy('rule-b')]);
    const checked = checkNext(m, spaced(judged));
    expect(checked.ok && JSON.stringify(checked.record)).toBe(line);
    if (!checked.ok) return;
    const next = withRecord(m, checked.record);
    expect(next.byId.get('test-1')).toEqual(checked.record);
    const parsed = parseMemory(file([strategy('rule-a'), strategy('rule-b')]) + line + '\n');
    expect(parsed.ok && serializeRecord(parsed.memory.records[2])).toBe(line);
  });

  it('round-trips a whole memory through parseMemory', () => {
    const m = build([...BASE, correction('fix-1', 'result-1'), result('result-2', 'test-1', '2026-01-20', 'aborted')]);
    const text = m.records.map((r) => serializeRecord(r) + '\n').join('');
    const p = parseMemory(text);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.memory.records).toEqual(m.records);
    expect(p.memory.byId).toEqual(m.byId);
    expect(p.memory.withdrawn).toEqual(m.withdrawn);
    expect(p.memory.resultByTest).toEqual(m.resultByTest);
  });
});

describe('parseMemory', () => {
  it('accepts empty text as an empty memory', () => {
    const p = parseMemory('');
    expect(p.ok).toBe(true);
    if (p.ok) expect([p.memory.records.length, p.memory.byId.size, p.memory.withdrawn.size, p.memory.resultByTest.size]).toEqual([0, 0, 0, 0]);
  });

  it('accepts a valid file and builds the indexes', () => {
    const p = parseMemory(file([...BASE, correction('fix-1', 'rule-b')]));
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.memory.records.map((r) => r.id)).toEqual(['rule-a', 'rule-b', 'test-1', 'result-1', 'fix-1']);
    expect([...p.memory.withdrawn]).toEqual(['rule-b']);
    expect([...p.memory.resultByTest]).toEqual([['test-1', 'result-1']]);
  });

  it('reports a missing final newline after the check of the last line', () => {
    const valid = file(BASE).slice(0, -1);
    expect(parseMemory(valid)).toEqual({ ok: false, errors: [{ line: 4, code: 'no-final-newline' }] });
    expect(parseMemory(file(BASE.slice(0, 3)) + '{"kind":')).toEqual({ ok: false, errors: [{ line: 4, code: 'not-json' }, { line: 4, code: 'no-final-newline' }] });
    expect(parseMemory(file(BASE.slice(0, 3)) + '[1]')).toEqual({ ok: false, errors: [{ line: 4, code: 'not-object' }, { line: 4, code: 'no-final-newline' }] });
    expect(parseMemory(file(BASE.slice(0, 3)) + JSON.stringify(result('result-1', 'test-9')))).toEqual({
      ok: false,
      errors: [
        { line: 4, code: 'unknown-reference', field: 'test' },
        { line: 4, code: 'no-final-newline' },
      ],
    });
    expect(parseMemory('x'.repeat(20_001))).toEqual({ ok: false, errors: [{ line: 1, code: 'line-too-long' }, { line: 1, code: 'no-final-newline' }] });
  });

  it('reports empty and blank lines, long raw lines, bad JSON and non-objects, and keeps checking with the right line numbers', () => {
    const lines = [
      JSON.stringify(strategy('rule-a')), // 1 ok
      '', // 2 empty
      '   ', // 3 whitespace only
      '\t', // 4 whitespace only
      'x'.repeat(20_001), // 5 long raw line
      '{"kind":"strategy",', // 6 not JSON
      '"just a string"', // 7 not an object
      'null', // 8 not an object
      JSON.stringify(strategy('rule-b')), // 9 ok
      JSON.stringify(test('test-1', ['rule-a', 'rule-b'])), // 10 ok, after bad lines
      JSON.stringify(strategy('rule-a')), // 11 duplicate
      JSON.stringify(test('test-2', ['rule-c'])), // 12 unknown
      JSON.stringify(strategy('rule-c')), // 13 ok: line 12 never entered
      '{' + ' '.repeat(19_999), // 14 exactly 20,000 code units, not JSON
    ];
    expect(lines[13]).toHaveLength(20_000);
    expect(parseMemory(lines.join('\n') + '\n')).toEqual({
      ok: false,
      errors: [
        { line: 2, code: 'empty-line' },
        { line: 3, code: 'not-json' },
        { line: 4, code: 'not-json' },
        { line: 5, code: 'line-too-long' },
        { line: 6, code: 'not-json' },
        { line: 7, code: 'not-object' },
        { line: 8, code: 'not-object' },
        { line: 11, code: 'duplicate-id' },
        { line: 12, code: 'unknown-reference', field: 'strategies' },
        { line: 14, code: 'not-json' },
      ],
    });
  });

  it('treats a lone newline and a trailing blank line as empty lines', () => {
    expect(parseMemory('\n')).toEqual({ ok: false, errors: [{ line: 1, code: 'empty-line' }] });
    expect(parseMemory(file(BASE) + '\n')).toEqual({ ok: false, errors: [{ line: 5, code: 'empty-line' }] });
  });

  it('leaves duplicate JSON keys to JSON.parse, which keeps the last', () => {
    const line = '{"kind":"strategy","id":"rule-a","at":"2026-01-05","name":"First","family":"f","genome":null,"name":"Second"}';
    const p = parseMemory(line + '\n');
    expect(p.ok).toBe(true);
    if (p.ok) expect((p.memory.records[0] as { name: string }).name).toBe('Second');
    expect(parseMemory('{"kind":"strategy","kind":"note","id":"rule-a"}\n')).toEqual({ ok: false, errors: [{ line: 1, code: 'unknown-kind', field: 'kind' }] });
  });

  it('keeps the first 50 errors and adds one too-many-errors when there were more', () => {
    const bad = (n: number) => Array.from({ length: n }, () => 'nope\n').join('');
    const fifty = parseMemory(bad(50));
    expect(fifty.ok).toBe(false);
    if (!fifty.ok) {
      expect(fifty.errors).toHaveLength(50);
      expect(fifty.errors.at(-1)).toEqual({ line: 50, code: 'not-json' });
    }
    for (const n of [51, 120]) {
      const p = parseMemory(bad(n));
      expect(p.ok).toBe(false);
      if (p.ok) continue;
      expect(p.errors).toHaveLength(51);
      expect(p.errors.slice(0, 50)).toEqual(Array.from({ length: 50 }, (_, i) => ({ line: i + 1, code: 'not-json' })));
      expect(p.errors[50]).toEqual({ line: 0, code: 'too-many-errors' });
    }
    // The missing final newline counts as one more error.
    const p = parseMemory(bad(50).slice(0, -1));
    expect(p.ok ? null : p.errors.slice(-2)).toEqual([{ line: 50, code: 'not-json' }, { line: 0, code: 'too-many-errors' }]);
  });

  it('scans a file of very many short bad lines one line at a time, keeping line numbers and the cap', () => {
    // 4 MiB of blank lines, then a bad line without its final newline: only 51 errors are kept.
    const n = 4 * 1024 * 1024;
    const p = parseMemory('\n'.repeat(n) + 'x');
    expect(p.ok).toBe(false);
    if (p.ok) return;
    expect(p.errors).toEqual([...Array.from({ length: 50 }, (_, i) => ({ line: i + 1, code: 'empty-line' })), { line: 0, code: 'too-many-errors' }]);
    // The same lines with one valid record at the end of a short file still number the last line exactly.
    const q = parseMemory('\n\nx\n' + JSON.stringify(strategy('rule-a')));
    expect(q.ok ? null : q.errors).toEqual([
      { line: 1, code: 'empty-line' },
      { line: 2, code: 'empty-line' },
      { line: 3, code: 'not-json' },
      { line: 4, code: 'no-final-newline' },
    ]);
  });
});

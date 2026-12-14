import type { ErrorCode, Memory, MemoryError, MemoryRecord, RecordCheck, RecordKind } from './types';
import { validateRecord } from './validate';

/** The longest line, raw or canonical, in UTF-16 code units. */
const MAX_LINE = 20_000;
/** How many errors parseMemory keeps before it adds one too-many-errors. */
const MAX_ERRORS = 50;

/** The same shape as Memory, but its collections may grow: used while parsing so no line copies them. */
interface Builder {
  records: MemoryRecord[];
  byId: Map<string, MemoryRecord>;
  withdrawn: Set<string>;
  resultByTest: Map<string, string>;
}

const empty = (): Builder => ({ records: [], byId: new Map(), withdrawn: new Set(), resultByTest: new Map() });

/** Adds an accepted record to the collections in place. */
function apply(b: Builder, record: MemoryRecord): void {
  b.records.push(record);
  b.byId.set(record.id, record);
  if (record.kind === 'result') b.resultByTest.set(record.test, record.id);
  if (record.kind === 'correction') {
    b.withdrawn.add(record.corrects);
    const target = b.byId.get(record.corrects);
    if (target?.kind === 'result' && b.resultByTest.get(target.test) === target.id) b.resultByTest.delete(target.test);
  }
}

const fail = (line: number, code: ErrorCode, field?: string): RecordCheck => ({ ok: false, errors: [field === undefined ? { line, code } : { line, code, field }] });

/** The earlier records a record refers to, each with the kinds it may have, in field order. */
function references(record: MemoryRecord): { field: string; id: string; kinds: readonly RecordKind[] }[] {
  if (record.kind === 'result') return [{ field: 'test', id: record.test, kinds: ['test'] }];
  if (record.kind === 'test') return record.strategies.map((id) => ({ field: 'strategies', id, kinds: ['strategy'] }));
  if (record.kind === 'correction') return [{ field: 'corrects', id: record.corrects, kinds: ['strategy', 'test', 'result'] }];
  return [];
}

/**
 * Whether `value` may be appended to `memory` as line `line`: a valid record, a new ID, references to earlier
 * records of the right kind that are not withdrawn, at most one standing result per test, a date not before
 * anything it refers to, and a canonical line of at most 20,000 code units. The first failing rule is the answer.
 */
export function checkNext(memory: Memory, value: unknown, line = memory.records.length + 1): RecordCheck {
  const checked = validateRecord(value, line);
  if (!checked.ok) return checked;
  const record = checked.record;
  if (memory.byId.has(record.id)) return fail(line, 'duplicate-id');
  const refs = references(record);
  for (const ref of refs) {
    const target = memory.byId.get(ref.id);
    if (target === undefined || !ref.kinds.includes(target.kind)) return fail(line, 'unknown-reference', ref.field);
  }
  for (const ref of refs) if (memory.withdrawn.has(ref.id)) return fail(line, 'withdrawn-reference', ref.field);
  if (record.kind === 'result' && memory.resultByTest.has(record.test)) return fail(line, 'result-exists');
  for (const ref of refs) if (record.at < memory.byId.get(ref.id)!.at) return fail(line, 'bad-value', 'at');
  if (JSON.stringify(record).length > MAX_LINE) return fail(line, 'line-too-long');
  return checked;
}

/** A new memory with `record` appended; `memory` and its collections stay as they were. Check it with checkNext first. */
export function withRecord(memory: Memory, record: MemoryRecord): Memory {
  const b: Builder = { records: [...memory.records], byId: new Map(memory.byId), withdrawn: new Set(memory.withdrawn), resultByTest: new Map(memory.resultByTest) };
  apply(b, record);
  return b;
}

/** The record as one JSON line without the newline, keys in schema order. */
export function serializeRecord(record: MemoryRecord): string {
  // Only a valid record is written, rebuilt with its keys in schema order; anything else is refused.
  const fresh = validateRecord(record, 0);
  if (!fresh.ok) throw new Error('serializeRecord: not a valid record');
  return JSON.stringify(fresh.record);
}

/**
 * Parses a whole memory file: one record per LF-terminated line. Every line is checked, also after a bad one;
 * rejected lines never enter the memory. Only an error-free file yields a memory; otherwise the first 50 errors,
 * and one too-many-errors (line 0) when there were more.
 */
export function parseMemory(text: string): { ok: true; memory: Memory } | { ok: false; errors: MemoryError[] } {
  const b = empty();
  if (text === '') return { ok: true, memory: b };
  const errors: MemoryError[] = [];
  let more = false;
  const report = (e: MemoryError) => {
    if (errors.length < MAX_ERRORS) errors.push(e);
    else more = true;
  };
  // One line at a time, never an array of all lines, so a file of many short lines stays small in memory.
  let start = 0;
  for (let line = 1; start < text.length; line++) {
    const lf = text.indexOf('\n', start);
    const end = lf === -1 ? text.length : lf;
    if (end === start) report({ line, code: 'empty-line' });
    else if (end - start > MAX_LINE) report({ line, code: 'line-too-long' });
    else {
      let value: unknown;
      let parsed = true;
      try {
        value = JSON.parse(text.slice(start, end));
      } catch {
        parsed = false;
        report({ line, code: 'not-json' });
      }
      if (parsed) {
        const checked = checkNext(b, value, line);
        if (checked.ok) apply(b, checked.record);
        else checked.errors.forEach(report);
      }
    }
    if (lf === -1) report({ line, code: 'no-final-newline' });
    start = end + 1;
  }
  if (errors.length === 0) return { ok: true, memory: b };
  return { ok: false, errors: more ? [...errors, { line: 0, code: 'too-many-errors' }] : errors };
}

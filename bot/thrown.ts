import { isSecretName, REDACTED, redactText, withoutCutSecret } from './redact';

/** At most this much is said about an error, a thrown text or a thrown object. */
export const TEXT_LIMIT = 1000;
/** At most this much of a stack, in the log only. */
export const STACK_LIMIT = 8000;
/** Ends a description that was cut off. It counts in the limit. */
export const TRUNCATED = '… [truncated]';

/**
 * Where a description goes:
 * - 'log': the bot's own log. An Error with its stack; a thrown object with its fields, with the
 *   value of each field whose name says it holds a secret masked, and only a bounded part of it.
 * - 'owner': a message to the owner, which goes to an outside service. An Error with its message
 *   only; of a thrown object nothing of its content, only that it was an object (and an error
 *   code such as ECONNRESET, when it has one).
 * Each time with every secret that can be recognised replaced (see redactText).
 */
export type ThrownFor = 'log' | 'owner';

/**
 * What was thrown, as text, whatever it is: an Error, but also null, undefined, a string, a number,
 * an object, or something that can't even be looked at. It never throws itself and never says more
 * than its limit: the crash handler uses it, and that has to go on whatever happened (see main).
 *
 * What it costs is bounded too: of a large text only the part that is said is looked at, and of an
 * object at most 200 values, 20 fields or items per level and 4 levels deep. No getter is run and
 * no toJSON is called. What can't be bounded: the list of field names of one object (JavaScript
 * gives all of them at once), and a value that already takes much memory before it is thrown.
 */
export function thrownText(e: unknown, where: ThrownFor = 'owner'): string {
  try {
    return describe(e, where);
  } catch {
    // Describing it, or masking what is in it, failed: then nothing of it is said, so nothing that
    // should have been masked is.
    return 'an error that can not be described safely';
  }
}

function describe(e: unknown, where: ThrownFor): string {
  if (e === null) return 'null';
  if (e === undefined) return 'undefined';
  switch (typeof e) {
    case 'string':
      return e ? safe(e, TEXT_LIMIT) : 'an empty string';
    case 'number':
    case 'boolean':
      return String(e);
    case 'bigint':
      return bigintText(e);
    case 'symbol':
      return safe(e.toString(), TEXT_LIMIT);
    case 'function':
      return 'a function';
  }
  const o = e as object;
  if (isError(o)) return errorText(o, where);
  const kind = arrayKind(o);
  if (where === 'owner') return `a thrown ${kind}${errorCode(o)}`;
  return cut(`a thrown ${kind}: ${masked(o)}`, TEXT_LIMIT);
}

/** How much more is read of a text than is said: a secret that runs across the limit is still recognised whole (when it is shorter than this). */
const MARGIN = 256;

/**
 * A text with its secrets replaced, and at most `limit` long. Of a long text only the first part is
 * looked at: `limit` and MARGIN more. Where looking stops, a secret may be cut in two, and half a
 * secret is not recognised. So of a text that was cut there:
 * - the start of a secret the bot holds, at its end, is left out, however long that secret is;
 * - what is left of those last MARGIN characters is not said, except up to the last thing that
 *   was replaced: they are only there so that what comes before them is seen whole. Without this,
 *   a masked value earlier in the text, which makes it shorter, would bring them within the limit.
 * Such a text always ends with TRUNCATED.
 */
function safe(text: string, limit: number): string {
  if (text.length <= limit + MARGIN) return cut(redactText(text), limit);
  const looked = text.slice(0, limit + MARGIN);
  const whole = withoutCutSecret(looked);
  const seen = redactText(whole);
  const unsure = Math.max(0, MARGIN - (looked.length - whole.length));
  const replaced = seen.lastIndexOf(REDACTED);
  const sure = Math.max(seen.length - unsure, replaced < 0 ? 0 : replaced + REDACTED.length);
  return seen.slice(0, Math.min(sure, limit - TRUNCATED.length)) + TRUNCATED;
}

/** At most `limit` characters, with TRUNCATED at the end when it was longer. */
function cut(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit - TRUNCATED.length) + TRUNCATED;
}

const HUGE = 10n ** 999n;
function bigintText(n: bigint): string {
  return n > HUGE || n < -HUGE ? 'a bigint of more than 1000 digits' : cut(String(n), TEXT_LIMIT);
}

/** An Error, also one of another realm. Any check that fails (a Proxy, say) is a no. */
function isError(o: object): boolean {
  try {
    if (o instanceof Error) return true;
  } catch {
    /* next check */
  }
  try {
    return Object.prototype.toString.call(o) === '[object Error]';
  } catch {
    return false;
  }
}

/** A property that is text, or '': one that can't be read (a getter that throws) is ''. */
function textOf(o: object, key: string): string {
  try {
    const v = (o as Record<string, unknown>)[key];
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

function errorText(o: object, where: ThrownFor): string {
  const message = textOf(o, 'message');
  if (where === 'log') {
    const stack = textOf(o, 'stack');
    if (stack) return safe(stack, STACK_LIMIT);
  }
  return safe(message || textOf(o, 'name') || 'an error without a message', TEXT_LIMIT);
}

function arrayKind(o: object): string {
  try {
    return Array.isArray(o) ? 'array' : 'object';
  } catch {
    return 'object';
  }
}

/** An error code of a thrown object, such as ECONNRESET or 404, as ` (code X)`, or ''. Only a code that can't hold a secret. */
function errorCode(o: object): string {
  try {
    const d = Object.getOwnPropertyDescriptor(o, 'code');
    const c: unknown = d && 'value' in d ? d.value : undefined;
    if (typeof c === 'number' && Number.isInteger(c) && Math.abs(c) < 1e6) return ` (code ${c})`;
    if (typeof c === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(c) && redactText(c) === c) return ` (code ${c})`;
  } catch {
    /* no code */
  }
  return '';
}

const MAX_DEPTH = 4;
const MAX_ENTRIES = 20;
const MAX_VALUES = 200;
const MAX_STRING = 200;

/** What `f` reads, or undefined when reading fails: a Proxy, a revoked Proxy. */
function read<T>(f: () => T): T | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

/**
 * A thrown object as JSON-like text, for the log: the value of each field whose name says it holds a
 * secret is REDACTED, every text in it has its secrets replaced, and it stops at the limits above.
 * Only own enumerable fields, read through their descriptors: no getter runs. A part that can't be
 * read is "[unreadable]"; one that was seen before is "[circular]". Masking itself is never caught
 * here: when it fails, thrownText says nothing of the object at all.
 */
function masked(root: object): string {
  const seen = new WeakSet<object>();
  const out: string[] = [];
  let length = 0;
  let values = 0;
  const full = () => length > TEXT_LIMIT || values > MAX_VALUES;
  const put = (s: string) => {
    if (length > TEXT_LIMIT) return;
    out.push(s);
    length += s.length;
  };
  const quoted = (s: string, limit: number) => JSON.stringify(safe(s, limit));
  const value = (v: unknown, depth: number): void => {
    if (full()) return;
    values++;
    if (v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean') return put(String(v));
    if (typeof v === 'bigint') return put(quoted(`${bigintText(v)}n`, MAX_STRING));
    if (typeof v === 'string') return put(quoted(v, MAX_STRING));
    if (typeof v === 'symbol') return put('"a symbol"');
    if (typeof v === 'function') return put('"a function"');
    const o = v as object;
    if (seen.has(o)) return put('"[circular]"');
    seen.add(o);
    if (depth >= MAX_DEPTH) return put('"[…]"');
    if (isError(o)) return put(quoted(`${textOf(o, 'name') || 'Error'}: ${textOf(o, 'message')}`, MAX_STRING));
    // Only reading the object is caught: a Proxy or a revoked one is "[unreadable]".
    const shape = read(() => (Array.isArray(o) ? 'array' : ArrayBuffer.isView(o) ? 'bytes' : o instanceof Map ? 'Map' : o instanceof Set ? 'Set' : 'object'));
    if (shape === undefined) return put('"[unreadable]"');
    if (shape === 'array') return items(o as unknown[], depth);
    if (shape === 'object') return fields(o, depth);
    const about = read(() => (shape === 'bytes' ? `${Object.prototype.toString.call(o).slice(8, -1)} of ${(o as { byteLength: number }).byteLength} bytes` : `${shape} of ${(o as Map<unknown, unknown>).size}`));
    put(about === undefined ? '"[unreadable]"' : `"[${about}]"`);
  };
  /** A field or an item: through its descriptor, so a getter is never run. */
  const own = (o: object, key: string, depth: number): void => {
    let d: PropertyDescriptor | undefined;
    try {
      d = Object.getOwnPropertyDescriptor(o, key);
    } catch {
      return put('"[unreadable]"');
    }
    if (!d) return put('null');
    if (!('value' in d)) return put('"[getter]"');
    value(d.value, depth + 1);
  };
  const items = (a: unknown[], depth: number): void => {
    const n = read(() => a.length);
    if (typeof n !== 'number') return put('"[unreadable]"');
    put('[');
    let i = 0;
    for (; i < Math.min(n, MAX_ENTRIES) && !full(); i++) {
      if (i) put(',');
      own(a, String(i), depth);
    }
    if (n > i) put(`${i ? ',' : ''}"… ${n - i} more"`);
    put(']');
  };
  const fields = (o: object, depth: number): void => {
    const keys = read(() => Object.keys(o));
    if (!keys) return put('"[unreadable]"');
    put('{');
    let i = 0;
    for (; i < Math.min(keys.length, MAX_ENTRIES) && !full(); i++) {
      if (i) put(',');
      const key = keys[i];
      put(`${quoted(key, 100)}:`);
      if (isSecretName(key)) put(`"${REDACTED}"`);
      else own(o, key, depth);
    }
    if (keys.length > i) put(`${i ? ',' : ''}"…":"${keys.length - i} more"`);
    put('}');
  };
  value(root, 0);
  return out.join('');
}

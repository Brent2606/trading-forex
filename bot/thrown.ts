/**
 * What was thrown, as text, whatever it is: an Error, but also null, undefined, a string, a number,
 * an object, or something that can't even be turned into text. It never throws itself: the crash
 * handler uses it, and that has to go on whatever happened (see main).
 *
 * `stack`: an Error with its stack, for the log. Without it only its message, for a message to the
 * owner. Anything else is the same either way.
 */
export function thrownText(e: unknown, stack = false): string {
  try {
    if (e === null) return 'null';
    if (e === undefined) return 'undefined';
    if (typeof e === 'string') return short(e) || 'an empty string';
    if (typeof e === 'number' || typeof e === 'boolean' || typeof e === 'bigint') return String(e);
    if (typeof e === 'symbol') return e.toString();
    if (typeof e === 'function') return 'a function';
    // An Error, also one of another realm, or anything else that looks like one. Each property can
    // be a getter that throws: then this falls through to the end.
    const o = e as { stack?: unknown; message?: unknown; name?: unknown };
    const text = (x: unknown) => (typeof x === 'string' && x ? x : '');
    const found = (stack && text(o.stack)) || text(o.message) || (e instanceof Error ? text(o.name) : '');
    if (found) return found;
    return short(JSON.stringify(e) ?? '') || Object.prototype.toString.call(e);
  } catch {
    try {
      return Object.prototype.toString.call(e);
    } catch {
      /* not even that */
    }
  }
  return 'something that can not be described';
}

/** At most 1000 characters: a thrown value can be large. */
function short(text: string): string {
  return text.length > 1000 ? `${text.slice(0, 999)}…` : text;
}

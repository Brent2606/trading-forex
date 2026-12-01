/** localStorage wrapper that never throws (private mode, blocked storage, sandboxed frames). */
const PREFIX = 'neonfx:';

export function load<T>(key: string): T | null {
  try {
    const raw = globalThis.localStorage?.getItem(PREFIX + key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function save(key: string, value: unknown): boolean {
  try {
    globalThis.localStorage?.setItem(PREFIX + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function remove(key: string): void {
  try {
    globalThis.localStorage?.removeItem(PREFIX + key);
  } catch {
    /* ignore */
  }
}

/**
 * Loads something that has to be valid. Content that is there but can't be used is first kept
 * as it is under `<key>-unreadable`, because the next save would overwrite it. `kept` says so.
 */
export function loadValid<T>(key: string, parse: (raw: unknown) => T | null): { value: T | null; kept: boolean } {
  let raw: string | null = null;
  try {
    raw = globalThis.localStorage?.getItem(PREFIX + key) ?? null;
    const value = raw === null ? null : parse(JSON.parse(raw));
    if (value !== null || raw === null) return { value, kept: false };
  } catch {
    /* not readable: kept below */
  }
  if (raw === null) return { value: null, kept: false };
  try {
    globalThis.localStorage?.setItem(`${PREFIX}${key}-unreadable`, raw);
    return { value: null, kept: true };
  } catch {
    return { value: null, kept: false };
  }
}

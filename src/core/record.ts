/** Whether this is an object with fields, and not a list or null. */
export const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Whether this is an ordinary number: not NaN and not infinite. */
export const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

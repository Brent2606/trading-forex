import { dateTime, escapeHtml } from '../core/format';
import { SIGNAL_REASON_GROUPS } from '../core/signalLog';

/** The signal log of /api/status as HTML for the 24/7 Bot tab: the note above the table, and the table. */
export interface SignalLogHtml {
  noteHtml: string;
  tableHtml: string;
}

const MAX_ROWS = 100;
const MAX_COUNT = 100_000;
const MAX_DESC = 300;
const SINCE_MIN = Date.UTC(2000, 0, 1);
const SINCE_MAX = Date.UTC(2100, 0, 1);
const GROUPS = new Set<string>(SIGNAL_REASON_GROUPS);

interface Counts {
  signals: number;
  opened: number;
  skipped: number;
  rejected: number;
  reasons: { group: string; n: number }[];
}
interface Row extends Counts {
  desc: string;
  deployed: boolean;
}

// Each fixed label in its own span, so the Dutch translation (i18nDom) sees it alone.
const part = (t: string) => `<span>${escapeHtml(t)}</span>`;
const block = (inner: string, cls = '') => `<span${cls ? ` class="${cls}"` : ''} style="display:block">${inner}</span>`;

const plain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const count = (v: unknown, min = 0): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= MAX_COUNT;

/** The counts as they came in, copied, or null when they are not valid. May throw (caught by the caller). */
function counts(v: unknown): Counts | null {
  if (!plain(v)) return null;
  const { signals, opened, skipped, rejected } = v;
  const reasons = v.reasons;
  if (!count(signals) || !count(opened) || !count(skipped) || !count(rejected)) return null;
  if (signals !== opened + skipped + rejected) return null;
  if (!Array.isArray(reasons)) return null;
  const len: unknown = reasons.length;
  if (!count(len) || len > SIGNAL_REASON_GROUPS.length) return null;
  const out: Counts['reasons'] = [];
  const seen = new Set<string>();
  let sum = 0;
  for (let i = 0; i < len; i++) {
    const x: unknown = reasons[i];
    if (!plain(x)) return null;
    const group = x.group;
    const n = x.n;
    if (typeof group !== 'string' || !GROUPS.has(group) || seen.has(group) || !count(n, 1)) return null;
    seen.add(group);
    sum += n;
    out.push({ group, n });
  }
  if (sum !== skipped) return null;
  return { signals, opened, skipped, rejected, reasons: out };
}

/** The whole summary as it came in, copied, or null when anything in it is not valid. May throw. */
function read(value: unknown): { since: number | null; complete: boolean; total: Counts; rows: Row[]; rest: Counts & { strategies: number } } | null {
  if (!plain(value)) return null;
  const since = value.since;
  const complete = value.complete;
  if (typeof complete !== 'boolean') return null;
  if (since !== null && (typeof since !== 'number' || !Number.isFinite(since) || since < SINCE_MIN || since >= SINCE_MAX)) return null;
  const total = counts(value.total);
  if (!total) return null;
  const rawRows = value.rows;
  if (!Array.isArray(rawRows)) return null;
  const len: unknown = rawRows.length;
  if (!count(len) || len > MAX_ROWS) return null;
  const rows: Row[] = [];
  for (let i = 0; i < len; i++) {
    const r: unknown = rawRows[i];
    if (!plain(r)) return null;
    const c = counts(r);
    const dep = r.dep;
    const desc = r.desc;
    const deployed = r.deployed;
    if (!c || typeof dep !== 'string' || typeof desc !== 'string' || desc.length > MAX_DESC || typeof deployed !== 'boolean') return null;
    rows.push({ ...c, desc, deployed });
  }
  const rawRest = value.rest;
  if (!plain(rawRest)) return null;
  const rc = counts(rawRest);
  const strategies = rawRest.strategies;
  if (!rc || !count(strategies) || (strategies === 0 && rc.signals !== 0)) return null;
  const rest = { ...rc, strategies };
  for (const k of ['signals', 'opened', 'skipped', 'rejected'] as const) {
    if (rows.reduce((s, r) => s + r[k], rest[k]) !== total[k]) return null;
  }
  if ((since === null) !== (total.signals === 0)) return null;
  return { since, complete, total, rows, rest };
}

const unknownLog = (): SignalLogHtml => ({ noteHtml: `${part('Signal log:')} ${part('unknown')}`, tableHtml: '' });

function cells(label: string, c: Counts): string {
  const reasons = c.reasons.map((x) => block(`${x.n} × ${part(x.group)}`)).join('');
  return `<tr><td class="desc">${label}</td><td class="r">${c.signals}</td><td class="r">${c.opened}</td><td class="r">${c.skipped}</td><td class="r">${c.rejected}</td><td>${reasons}</td></tr>`;
}

/**
 * The `autopilot.signalLog` of /api/status as HTML: anything missing or not valid, also when its
 * counts do not add up, gives `Signal log: unknown` and no table. Pure (no DOM); never throws.
 */
export function formatSignalLog(value: unknown): SignalLogHtml {
  let s: ReturnType<typeof read>;
  try {
    s = read(value);
  } catch {
    return unknownLog();
  }
  if (!s) return unknownLog();
  const incomplete = s.complete ? '' : block(part('Signal log incomplete: earlier signals are missing'));
  if (s.since === null) return { noteHtml: `${part('Signal log:')} ${part('no signals recorded yet')}${incomplete}`, tableHtml: '' };
  const noteHtml = `${part('Signals recorded since')} ${part(dateTime(s.since))}${incomplete}`;
  const head = `<thead><tr><th>${part('Strategy')}</th><th class="r">${part('Signals')}</th><th class="r">${part('Trade opened')}</th><th class="r">${part('No trade')}</th><th class="r">${part('Order rejected')}</th><th>${part('Why no trade')}</th></tr></thead>`;
  const rows = [
    cells(`<b>${part('All strategies')}</b>`, s.total),
    ...s.rows.map((r) => cells(`${r.desc ? escapeHtml(r.desc) : part('unknown')}${r.deployed ? '' : block(part('replaced'), 'dim')}`, r)),
    ...(s.rest.strategies > 0 ? [cells(part(`Other replaced strategies (${s.rest.strategies})`), s.rest)] : []),
  ];
  return { noteHtml, tableHtml: `${head}<tbody>${rows.join('')}</tbody>` };
}

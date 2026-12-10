import { currentStatus } from '../core/health';

/**
 * The mode chip in the header: it says that this is a paper account, and where its prices come
 * from, only as far as that is proven. It is display-only. A remote status older than
 * STATUS_AGE proves nothing, and neither does a status that does not name its source.
 */

/** The parts of the bot's /api/status (BotStatus) the chip looks at. Anything may be missing or malformed. */
export interface ModeStatus {
  feed?: unknown;
  broker?: { connected?: unknown } | null;
  health?: { items?: unknown } | null;
  summary?: { realPrices?: unknown } | null;
}

export type ModeInput =
  | { kind: 'local' }
  | {
      kind: 'remote';
      /** The last status that came in, or null when none did. */
      status: ModeStatus | null;
      /** When the browser received it (UTC ms, 0 = never), and the time to judge it at. */
      receivedAt: number;
      now: number;
    };

/** `sim`: simulated prices. `demo`: a broker's demo account, proven. `warn`: a broker that is not proven to be a demo. */
export type ModeState = 'sim' | 'demo' | 'warn' | 'unknown';

export interface ModeChip {
  /** English; shown through tr(). */
  text: string;
  state: ModeState;
  /** English warning text ('' when there is none); shown through tr(). */
  detail: string;
}

export const MODE_LOCAL = 'PAPER · SIMULATOR';
export const MODE_BOT_SIM = 'PAPER · BOT · SIMULATOR';
export const MODE_UNKNOWN = 'PAPER · BOT · SOURCE UNKNOWN';
export const MODE_UNPROVEN = 'PAPER · BOT · NOT CONFIRMED AS DEMO';
export const MODE_NO_PROOF = 'The bot does not confirm that the broker account is a demo account';
export const modeDemo = (broker: string) => `PAPER · BOT · DEMO ${broker}`;

/** The messages of the `mode` check (src/core/health.ts) that prove a demo account, each with its own state. */
const DEMO_ONLY = /^Paper account\. The (.+) demo account only gives prices: no orders are sent$/;
const DEMO_MIRROR = /^Paper account\. Trades are also copied to the (.+) demo account$/;
/** A broker name, as the bot names one (OANDA, cTrader): nothing that looks like an account id or a sentence. */
const BROKER_NAME = /^[A-Za-z][A-Za-z0-9.+-]{0,23}$/;

const result = (text: string, state: ModeState, detail = ''): ModeChip => ({ text, state, detail });

function modeItem(items: unknown): { state: string; text: string } | null {
  if (!Array.isArray(items)) return null;
  const it: unknown = items.find((i) => i && typeof i === 'object' && (i as { id?: unknown }).id === 'mode');
  if (!it) return null;
  const { state, text } = it as { state?: unknown; text?: unknown };
  return typeof state === 'string' && typeof text === 'string' ? { state, text } : null;
}

/** The broker whose demo account the check proves, or null when it does not prove one. */
function provenDemo(item: { state: string; text: string } | null): string | null {
  if (!item) return null;
  const m = item.state === 'ok' ? DEMO_ONLY.exec(item.text) : item.state === 'warn' ? DEMO_MIRROR.exec(item.text) : null;
  return m && BROKER_NAME.test(m[1]) ? m[1] : null;
}

export function modeChip(x: ModeInput): ModeChip {
  if (x.kind === 'local') return result(MODE_LOCAL, 'sim');
  const s = x.status;
  if (!s || typeof s !== 'object' || !currentStatus(x.receivedAt, x.now)) return result(MODE_UNKNOWN, 'unknown');
  const real = s.summary && typeof s.summary === 'object' ? s.summary.realPrices : undefined;
  const b = s.broker;
  if (b === null || b === undefined) {
    // Without a broker only the simulator's own feed label says where the prices come from.
    // A paused feed also has no real prices, so that alone proves nothing.
    return typeof s.feed === 'string' && s.feed.startsWith('SIM · ') && real !== true ? result(MODE_BOT_SIM, 'sim') : result(MODE_UNKNOWN, 'unknown');
  }
  if (typeof b !== 'object' || b.connected !== true) return result(MODE_UNKNOWN, 'unknown');
  const item = modeItem(s.health && typeof s.health === 'object' ? s.health.items : undefined);
  const demo = provenDemo(item);
  if (demo === null) {
    const failed = item && item.state === 'fail' && item.text.trim() ? item.text : MODE_NO_PROOF;
    return result(MODE_UNPROVEN, 'warn', failed);
  }
  // A demo account is proven, but not that the prices come from it.
  return real === true ? result(modeDemo(demo), 'demo') : result(MODE_UNKNOWN, 'unknown');
}

/** The parts of a status the chip keeps (so the rest of a large status is not held on to). */
export function modeStatusOf(s: unknown): ModeStatus | null {
  if (!s || typeof s !== 'object') return null;
  const o = s as Record<string, unknown>;
  // Anything that is not an object is kept as it is, so that modeChip() judges it and not its absence.
  const pick = (v: unknown, keys: string[]): unknown => {
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = (v as Record<string, unknown>)[k];
    return out;
  };
  return {
    feed: o.feed,
    broker: pick(o.broker, ['connected']) as ModeStatus['broker'],
    health: pick(o.health, ['items']) as ModeStatus['health'],
    summary: pick(o.summary, ['realPrices']) as ModeStatus['summary'],
  };
}

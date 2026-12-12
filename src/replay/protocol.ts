import { DEFAULT_GUARD, DEFAULT_SETTINGS, type AccountSettings, type GuardSettings } from '../core/account';
import { DEFAULT_AUTOPILOT, type AutopilotConfig } from '../core/autopilot';

/** PAPER research: fixed rules comparing the bot's immediate swap with "shadow first". Any change needs a new `version`. */
export const PROTOCOL = Object.freeze({
  version: 2,
  /** Weekly evidence: each trade's R counts in the calendar week (Monday 00:00 UTC) in which it closed. */
  evidenceWeek: 'trade close',
  followMs: 28 * 86_400_000,
  shadowTrades: 5,
  shadowMaxMs: 14 * 86_400_000,
  minCaseTrades: 5,
  minCases: 30,
  minWeeks: 26,
  tCrit: 2.06,
  nwLag: 4,
  powerZ: 0.84,
});

export type Protocol = { readonly [K in Exclude<keyof typeof PROTOCOL, 'evidenceWeek'>]: number } & { readonly evidenceWeek: 'trade close' };

/** The replay's own lab budget and clock. */
export const REPLAY_DEFAULTS = Object.freeze({
  seed: 1,
  labBars: 6000,
  refreshBars: 24,
  stepsPerBar: 20,
  warmupSteps: 3000,
});

export type ReplayLabSettings = { -readonly [K in keyof typeof REPLAY_DEFAULTS]: number };

export interface ReplayOverrides {
  account?: Partial<AccountSettings>;
  guard?: Partial<GuardSettings>;
  autopilot?: Partial<AutopilotConfig>;
  lab?: Partial<ReplayLabSettings>;
  /** Inclusive UTC bounds for clock starts (ms). */
  from?: number;
  to?: number;
  follow?: boolean;
}

export interface ResolvedSettings {
  account: AccountSettings;
  guard: GuardSettings;
  autopilot: AutopilotConfig;
  lab: ReplayLabSettings;
  from: number | null;
  to: number | null;
  follow: boolean;
}

const LAB_MIN: Record<keyof ReplayLabSettings, number> = { seed: 0, labBars: 300, refreshBars: 1, stepsPerBar: 0, warmupSteps: 0 };

type Kind = 'positive' | 'nonneg' | 'count' | 'bool' | 'mode' | 'forced';
/** Zero maxRiskPct switches that check off, as in the core guard; the replay sets the 'forced' fields. */
const OVERRIDABLE: Record<'account' | 'guard' | 'autopilot', Record<string, Kind>> = {
  account: { startBalance: 'positive', leverage: 'positive', commissionPerLot: 'nonneg', stopOutLevel: 'nonneg', marginCallLevel: 'nonneg' },
  guard: { enabled: 'bool', requireStopLoss: 'bool', maxRiskPct: 'nonneg', dailyLossPct: 'nonneg', maxPositions: 'count', autoFlatten: 'bool' },
  autopilot: { mode: 'mode', riskPct: 'positive', probationRiskPct: 'positive', maxDeployments: 'count', maxOpen: 'count', maxPerCurrency: 'count', enabled: 'forced', lab: 'forced', tf: 'forced', labData: 'forced', universe: 'forced' },
};
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const KINDS: Record<Kind, [(v: unknown) => boolean, string]> = {
  positive: [(v) => num(v) && v > 0, 'a number above 0'],
  nonneg: [(v) => num(v) && v >= 0, 'a number of at least 0'],
  count: [(v) => Number.isSafeInteger(v) && (v as number) >= 1, 'a whole number of at least 1'],
  bool: [(v) => typeof v === 'boolean', 'true or false'],
  mode: [(v) => v === 'strict' || v === 'explore', "'strict' or 'explore'"],
  forced: [() => true, ''],
};

/** Only known settings of their kind. Messages never repeat a value or unknown name. */
function checkParts(o: ReplayOverrides): void {
  for (const part of ['account', 'guard', 'autopilot'] as const) {
    const x: unknown = o[part];
    if (x === undefined) continue;
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error(`Replay settings: ${part} must be an object`);
    const spec = OVERRIDABLE[part];
    for (const [name, v] of Object.entries(x)) {
      if (!Object.hasOwn(spec, name)) throw new Error(`Replay settings: ${part} holds a setting the replay does not accept (allowed: ${Object.keys(spec).join(', ')})`);
      const [fits, text] = KINDS[spec[name]];
      if (!fits(v)) throw new Error(`Replay settings: ${part}.${name} must be ${text}`);
    }
  }
}

/** Merges overrides with the defaults and forces what the replay needs. Throws on a bad value. */
export function resolveSettings(pairs: readonly string[], o: ReplayOverrides = {}): ResolvedSettings {
  checkParts(o);
  const lab = { ...REPLAY_DEFAULTS, ...o.lab } as ReplayLabSettings;
  if (o.lab !== undefined && Object.keys(o.lab).some((k) => !Object.hasOwn(LAB_MIN, k))) throw new Error(`Replay lab settings: only ${Object.keys(LAB_MIN).join(', ')} are accepted`);
  for (const k of Object.keys(LAB_MIN) as (keyof ReplayLabSettings)[]) {
    if (!Number.isSafeInteger(lab[k]) || lab[k] < LAB_MIN[k]) throw new Error(`Replay setting ${k} must be a whole number of at least ${LAB_MIN[k]}`);
  }
  for (const [name, v] of [['from', o.from], ['to', o.to]] as const) {
    if (v !== undefined && !Number.isFinite(v)) throw new Error(`Replay bound ${name} must be a finite UTC time`);
  }
  if (o.from !== undefined && o.to !== undefined && o.from > o.to) throw new Error('Replay bound from lies after to');
  return {
    account: { ...DEFAULT_SETTINGS, ...o.account },
    guard: { ...DEFAULT_GUARD, ...o.guard },
    autopilot: { ...DEFAULT_AUTOPILOT, ...o.autopilot, enabled: true, lab: true, tf: 'H1', labData: 'csv', universe: [...pairs] },
    lab,
    from: o.from ?? null,
    to: o.to ?? null,
    follow: o.follow ?? true,
  };
}

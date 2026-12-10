import { afterEach, describe, expect, it } from 'vitest';
import type { BotStatus } from '../src/core/botTypes';
import { healthChecks, STATUS_AGE, worst, type HealthInput } from '../src/core/health';
import { setLang, tr } from '../src/core/i18n';
import { modeChip, modeStatusOf, type ModeInput } from '../src/ui/modeChip';

/** Fixed times: nothing here reads the host clock. 2026-03-04 12:00 UTC, a Wednesday. */
const NOW = Date.UTC(2026, 2, 4, 12, 0, 0);

type Broker = HealthInput['broker'];

/** The health checks the bot publishes, made by the bot's own code (src/core/health.ts). */
function health(broker: Broker, simulator: boolean): BotStatus['health'] {
  const items = healthChecks({
    now: NOW,
    broker,
    simulator,
    hold: false,
    prices: { last: NOW - 1000, open: true, closedReason: null },
    lab: { running: true, perMinute: 10, data: null, error: '', skipped: [] },
    autopilot: { enabled: true, active: 1, probation: 0, benched: 0 },
    account: { open: 0, unpriced: [], locked: '', risk: { usd: 0, pct: 0, withoutStop: 0 } },
    save: null,
  });
  return { state: worst(items), items };
}

/** The parts of /api/status the chip reads, shaped as the bot sends them (bot/main.ts). */
function status(o: { feed: string; broker: BotStatus['broker']; health?: BotStatus['health']; realPrices: boolean }): Partial<BotStatus> {
  return {
    time: new Date(NOW).toISOString(),
    uptimeSec: 60,
    feed: o.feed,
    marketOpen: true,
    lastPrice: NOW - 1000,
    health: o.health,
    broker: o.broker,
    log: [],
    summary: { startBalance: 10_000, totalNet: 0, wins: 0, losses: 0, autoLocked: false, dayLocked: false, dayLockReason: '', nextDecision: 0, marketOpensAt: null, realPrices: o.realPrices, labData: 'sim' },
  };
}

const brokerOf = (name: string, demo: boolean, mirror = false, connected = true): NonNullable<Broker> => ({ name, connected, demo, mirror, error: '', nextTry: 0 });

const SIM = status({ feed: 'SIM · ECB 2026-03-03', broker: null, health: health(null, true), realPrices: false });
const PAUSED = status({ feed: 'PAUSED · no broker is set up', broker: null, health: health(null, false), realPrices: false });
const DEMO = status({
  feed: 'cTrader demo · real prices',
  broker: { connected: true, label: 'cTrader demo · 12***89 · prices only', mirror: false, nav: null, openTrades: 0, error: '' },
  health: health(brokerOf('cTrader', true), false),
  realPrices: true,
});
const MIRROR = status({
  feed: 'OANDA practice · real prices',
  broker: { connected: true, label: 'practice 101-***-001 · prices only', mirror: true, nav: 1000, openTrades: 0, error: '' },
  health: health(brokerOf('OANDA', true, true), false),
  realPrices: true,
});
const UNPROVEN = status({
  feed: 'cTrader demo · real prices',
  broker: { connected: true, label: 'cTrader · prices only', mirror: false, nav: null, openTrades: 0, error: '' },
  health: health(brokerOf('cTrader', false), false),
  realPrices: true,
});
const DISCONNECTED = status({
  feed: 'PAUSED · waiting for cTrader',
  broker: { connected: false, label: 'cTrader: not connected', mirror: false, nav: null, openTrades: 0, error: 'timeout' },
  health: health(brokerOf('cTrader', true, false, false), false),
  realPrices: false,
});

const remote = (s: unknown, receivedAt = NOW - 1000, now = NOW): ModeInput => ({ kind: 'remote', status: modeStatusOf(s), receivedAt, now });

describe('mode chip', () => {
  afterEach(() => setLang('en'));

  it('says paper and simulator for the local terminal', () => {
    expect(modeChip({ kind: 'local' })).toEqual({ text: 'PAPER · SIMULATOR', state: 'sim', detail: '' });
  });

  it('names the simulator of a bot without a broker', () => {
    expect(modeChip(remote(SIM))).toEqual({ text: 'PAPER · BOT · SIMULATOR', state: 'sim', detail: '' });
  });

  it('names the demo broker only when the mode check proves it and the prices come from the broker', () => {
    expect(modeChip(remote(DEMO))).toEqual({ text: 'PAPER · BOT · DEMO cTrader', state: 'demo', detail: '' });
    // The mirroring message proves a demo too, with its own state.
    expect(modeChip(remote(MIRROR))).toEqual({ text: 'PAPER · BOT · DEMO OANDA', state: 'demo', detail: '' });
    // No account id and no feed label gets into the chip.
    expect(modeChip(remote(DEMO)).text).not.toMatch(/\*|prices only|real prices/);
  });

  it('warns with the exact text of the failed mode check', () => {
    const item = UNPROVEN.health!.items.find((i) => i.id === 'mode')!;
    expect(item).toMatchObject({ state: 'fail', text: 'It is not known that the cTrader account is a demo account' });
    expect(modeChip(remote(UNPROVEN))).toEqual({
      text: 'PAPER · BOT · NOT CONFIRMED AS DEMO',
      state: 'warn',
      detail: 'It is not known that the cTrader account is a demo account',
    });
  });

  it('warns when a connected broker has no demo proof at all, or one that does not fit', () => {
    const fallback = { text: 'PAPER · BOT · NOT CONFIRMED AS DEMO', state: 'warn', detail: 'The bot does not confirm that the broker account is a demo account' };
    // An older bot without health checks.
    expect(modeChip(remote({ ...DEMO, health: undefined }))).toEqual(fallback);
    // Checks without a mode check.
    expect(modeChip(remote({ ...DEMO, health: { state: 'ok', items: DEMO.health!.items.filter((i) => i.id !== 'mode') } }))).toEqual(fallback);
    // The right message with the wrong state, and the wrong message with the right state.
    const swap = (state: 'ok' | 'warn', text: string) => ({ ...DEMO, health: { state: 'ok', items: [{ id: 'mode', label: 'Paper mode', state, text }] } });
    expect(modeChip(remote(swap('ok', 'Paper account. Trades are also copied to the OANDA demo account')))).toEqual(fallback);
    expect(modeChip(remote(swap('warn', 'Paper account. The cTrader demo account only gives prices: no orders are sent')))).toEqual(fallback);
    expect(modeChip(remote(swap('ok', 'Paper account. No broker is set up, so no order can be sent')))).toEqual(fallback);
    // A failed mode check without text.
    expect(modeChip(remote({ ...DEMO, health: { state: 'fail', items: [{ id: 'mode', label: 'Paper mode', state: 'fail', text: '' }] } }))).toEqual(fallback);
  });

  it('does not know the source of a paused feed, a disconnected broker or a demo without broker prices', () => {
    const unknown = { text: 'PAPER · BOT · SOURCE UNKNOWN', state: 'unknown', detail: '' };
    expect(modeChip(remote(PAUSED))).toEqual(unknown);
    expect(modeChip(remote(DISCONNECTED))).toEqual(unknown);
    expect(modeChip(remote({ ...DEMO, summary: { ...DEMO.summary!, realPrices: false } }))).toEqual(unknown);
    expect(modeChip(remote({ ...DEMO, summary: undefined }))).toEqual(unknown);
    // A simulator label with a flag that says the prices are real contradicts itself.
    expect(modeChip(remote({ ...SIM, summary: { ...SIM.summary!, realPrices: true } }))).toEqual(unknown);
    // Not a status at all.
    expect(modeChip(remote(null))).toEqual(unknown);
    expect(modeChip(remote('nonsense'))).toEqual(unknown);
    expect(modeChip(remote({ ...SIM, broker: 'none' }))).toEqual(unknown);
  });

  it('does not know anything from a status that is missing or no longer current', () => {
    const unknown = { text: 'PAPER · BOT · SOURCE UNKNOWN', state: 'unknown', detail: '' };
    expect(modeChip({ kind: 'remote', status: null, receivedAt: 0, now: NOW })).toEqual(unknown);
    // Never received, even with a status.
    expect(modeChip(remote(DEMO, 0))).toEqual(unknown);
    // Just inside the boundary it counts; at STATUS_AGE it does not.
    expect(modeChip(remote(DEMO, NOW - STATUS_AGE + 1))).toEqual({ text: 'PAPER · BOT · DEMO cTrader', state: 'demo', detail: '' });
    expect(modeChip(remote(DEMO, NOW - STATUS_AGE))).toEqual(unknown);
    expect(modeChip(remote(UNPROVEN, NOW - STATUS_AGE + 1)).state).toBe('warn');
    expect(modeChip(remote(UNPROVEN, NOW - STATUS_AGE))).toEqual(unknown);
    expect(modeChip(remote(SIM, NOW - STATUS_AGE - 60_000))).toEqual(unknown);
    // From more than a minute in the future: a clock is wrong.
    expect(modeChip(remote(DEMO, NOW + 60_001))).toEqual(unknown);
    expect(modeChip(remote(DEMO, NaN))).toEqual(unknown);
  });

  it('gives a new result every time, so changing one cannot change another', () => {
    const a = modeChip(remote(null));
    a.text = 'LIVE';
    a.state = 'demo';
    a.detail = 'changed';
    expect(modeChip(remote(null))).toEqual({ text: 'PAPER · BOT · SOURCE UNKNOWN', state: 'unknown', detail: '' });
    const b = modeChip(remote(DEMO, NOW - STATUS_AGE));
    b.text = 'LIVE';
    expect(modeChip(remote(DEMO, NOW - STATUS_AGE)).text).toBe('PAPER · BOT · SOURCE UNKNOWN');
    const c = modeChip(remote(PAUSED));
    c.state = 'sim';
    expect(modeChip(remote(PAUSED)).state).toBe('unknown');
    const d = modeChip({ kind: 'local' });
    d.text = 'LIVE';
    expect(modeChip({ kind: 'local' }).text).toBe('PAPER · SIMULATOR');
  });

  it('keeps every label in PAPER', () => {
    for (const s of [SIM, PAUSED, DEMO, MIRROR, UNPROVEN, DISCONNECTED, null]) expect(modeChip(remote(s)).text).toMatch(/^PAPER · /);
  });

  it('reads the same in English and Dutch through tr()', () => {
    const shown = (x: ModeInput) => {
      const m = modeChip(x);
      return [tr(m.text), tr(m.detail)];
    };
    setLang('en');
    expect(shown({ kind: 'local' })).toEqual(['PAPER · SIMULATOR', '']);
    expect(shown(remote(SIM))).toEqual(['PAPER · BOT · SIMULATOR', '']);
    expect(shown(remote(DEMO))).toEqual(['PAPER · BOT · DEMO cTrader', '']);
    expect(shown(remote(UNPROVEN))).toEqual(['PAPER · BOT · NOT CONFIRMED AS DEMO', 'It is not known that the cTrader account is a demo account']);
    expect(shown(remote(null))).toEqual(['PAPER · BOT · SOURCE UNKNOWN', '']);
    setLang('nl');
    expect(shown({ kind: 'local' })).toEqual(['PAPER · SIMULATOR', '']);
    expect(shown(remote(SIM))).toEqual(['PAPER · BOT · SIMULATOR', '']);
    expect(shown(remote(DEMO))).toEqual(['PAPER · BOT · DEMO cTrader', '']);
    expect(shown(remote(MIRROR))).toEqual(['PAPER · BOT · DEMO OANDA', '']);
    expect(shown(remote(UNPROVEN))).toEqual(['PAPER · BOT · NIET BEVESTIGD ALS DEMO', 'Het staat niet vast dat de cTrader-rekening een demorekening is']);
    expect(shown(remote({ ...DEMO, health: undefined }))).toEqual(['PAPER · BOT · NIET BEVESTIGD ALS DEMO', 'De bot bevestigt niet dat de brokerrekening een demorekening is']);
    expect(shown(remote(null))).toEqual(['PAPER · BOT · BRON ONBEKEND', '']);
    setLang('en');
    expect(shown(remote(UNPROVEN))).toEqual(['PAPER · BOT · NOT CONFIRMED AS DEMO', 'It is not known that the cTrader account is a demo account']);
  });
});

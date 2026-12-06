import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { NO_BROKER } from '../bot/feed';
import { EXTRA_CHECK, evidenceOf, evidenceText, luckBar, tValue } from '../src/core/evidence';
import { currentStatus, healthChecks, shownChecks, STATUS_AGE, worst, type HealthInput, type HealthItem, type HealthState } from '../src/core/health';
import { setLang, tr } from '../src/core/i18n';
import { segmentStats, type Evaluation } from '../src/core/lab';
import { Rng } from '../src/core/rng';

/** Nothing is ever shown as fine unless it was seen to be fine. */

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** A Wednesday in market hours, and the Saturday after it. */
const NOW = Date.UTC(2026, 10, 25, 12);
const SATURDAY = Date.UTC(2026, 10, 28, 12);

type Deep<T> = { [K in keyof T]?: T[K] extends object | null ? Deep<NonNullable<T[K]>> | null : T[K] };
const fine = (): HealthInput => ({
  now: NOW,
  broker: { name: 'cTrader', connected: true, demo: true, mirror: false, error: '', nextTry: 0 },
  simulator: false,
  hold: false,
  prices: { last: NOW - 3000, open: true, closedReason: null },
  lab: { running: true, perMinute: 900, data: { kind: 'real', pairs: 16, provisional: false, retest: 0, lastBar: NOW - 60 * MIN }, error: '', skipped: [] },
  autopilot: { enabled: true, active: 2, probation: 3, benched: 4 },
  account: { open: 2, unpriced: [], locked: '', risk: { usd: 50, pct: 0.5, withoutStop: 0 } },
  save: { at: NOW - 20_000, error: '', problem: '' },
});
function merge(base: unknown, over: unknown): unknown {
  if (!over || typeof over !== 'object' || Array.isArray(over) || !base || typeof base !== 'object') return over;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) out[k] = merge(out[k], v);
  return out;
}
const check = (over: Deep<HealthInput> = {}) => healthChecks(merge(fine(), over) as HealthInput);
const item = (id: HealthItem['id'], over: Deep<HealthInput>): HealthItem => check(over).find((i) => i.id === id)!;

describe('the checks of the bot on itself', () => {
  it('are all fine when everything was seen to be fine, and only then is the whole fine', () => {
    const items = check();
    expect(items.map((i) => [i.id, i.state])).toEqual(['mode', 'broker', 'prices', 'data', 'lab', 'autopilot', 'account', 'save'].map((id) => [id, 'ok']));
    expect(worst(items)).toBe('ok');
    expect(items.every((i) => i.text && i.label)).toBe(true);
  });

  const cases: [string, HealthItem['id'], HealthState, Deep<HealthInput>, RegExp][] = [
    ['the account may be a live one', 'mode', 'fail', { broker: { demo: false } }, /not known that the cTrader account is a demo/],
    ['trades are copied to a practice account', 'mode', 'warn', { broker: { name: 'OANDA', mirror: true } }, /also copied to the OANDA demo account/],
    ['the broker is not connected', 'broker', 'fail', { broker: { connected: false, error: 'timeout', nextTry: NOW + 5 * MIN } }, /^Not connected with cTrader: timeout\. Next attempt in 5 minutes$/],
    ['the broker is connected with an error', 'broker', 'warn', { broker: { error: 'mirror failed' } }, /mirror failed/],
    ['there is no broker', 'broker', 'unknown', { broker: null, simulator: true }, /No broker/],
    ['there is no broker, and no simulator', 'broker', 'fail', { broker: null }, /^No broker is set up, and the simulator is off$/],
    ['there is no broker, and nothing gives prices', 'prices', 'fail', { broker: null, prices: { last: 0, open: false, closedReason: NO_BROKER } }, /^The bot is paused: no broker is set up.+There was no price yet$/],
    ['that is so in the weekend', 'prices', 'fail', { now: SATURDAY, broker: null, prices: { last: 0, open: false, closedReason: NO_BROKER } }, /no broker is set up/],
    ['prices come in, and it is not known from where', 'prices', 'fail', { broker: null }, /not known where/],
    ['the prices are simulated', 'prices', 'warn', { broker: null, simulator: true }, /Simulated/],
    ['the last price is two minutes old', 'prices', 'fail', { prices: { last: NOW - 2 * MIN } }, /no current prices.*2026-11-25 11:58 UTC/],
    ['the last price is from the future', 'prices', 'fail', { prices: { last: NOW + 2 * MIN } }, /no current prices/],
    ['there was never a price', 'prices', 'fail', { prices: { last: 0 } }, /There was no price yet/],
    ['the time of the last price is not a number', 'prices', 'fail', { prices: { last: NaN } }, /no price yet/],
    ['trading waits for prices', 'prices', 'fail', { prices: { open: false, closedReason: 'No connection with cTrader: trading waits until prices return' } }, /^No connection with cTrader: .+ return\. Last price/],
    ['trading waits without a reason', 'prices', 'fail', { prices: { open: false } }, /The market is not open/],
    ['the bot is paused in the weekend', 'prices', 'fail', { now: SATURDAY, prices: { open: false, closedReason: 'The bot is paused: it waits for cTrader' } }, /paused/],
    ['it is weekend', 'prices', 'unknown', { now: SATURDAY, prices: { open: false } }, /closed for the weekend/],
    ['the lab has not reported', 'data', 'unknown', { lab: { data: null } }, /not reported/],
    ['the prices are temporary', 'data', 'warn', { lab: { data: { provisional: true }, error: 'BAD' } }, /Temporary.*The last load failed: BAD/],
    ['there is no history', 'data', 'fail', { lab: { data: { pairs: 0 } } }, /no price history/],
    ['there are no bars', 'data', 'fail', { lab: { data: { lastBar: 0 } } }, /no price history/],
    ['rules wait for a new score', 'data', 'warn', { lab: { data: { retest: 4 } } }, /4 rules wait/],
    ['the last load failed', 'data', 'warn', { lab: { error: 'timeout' } }, /The newest bar is of .*The last load failed: timeout/],
    ['the history is old', 'data', 'warn', { lab: { data: { lastBar: NOW - 5 * DAY } } }, /that is old/],
    ['a file is not used', 'data', 'warn', { lab: { skipped: ['a.csv (impossible prices in the bar of 2025-12-01 05:00)', 'b.csv (no bars)'] } }, /Not used: a\.csv/],
    ['the history is simulated', 'data', 'warn', { lab: { data: { kind: 'sim' } } }, /Simulated history/],
    ['the search is paused', 'lab', 'warn', { lab: { running: false } }, /paused/],
    ['the search has not reported', 'lab', 'unknown', { lab: { data: null } }, /not reported/],
    ['the search stands still', 'lab', 'warn', { lab: { perMinute: 0 } }, /no rule was tested/],
    ['the speed of the search is not a number', 'lab', 'warn', { lab: { perMinute: NaN } }, /no rule was tested/],
    ['auto-trading is off', 'autopilot', 'warn', { autopilot: { enabled: false } }, /off \(2 active, 3 on probation, 4 benched\)/],
    ['trading waits for prices, so the autopilot waits too', 'autopilot', 'warn', { prices: { open: false, closedReason: 'No connection with cTrader: trading waits until prices return' } }, /waits for prices \(2 active/],
    ['trading is locked for today', 'autopilot', 'warn', { account: { locked: 'daily loss' } }, /locked trading for today: daily loss/],
    ['there is no strategy', 'autopilot', 'unknown', { autopilot: { active: 0, probation: 0 } }, /no strategy yet/],
    ['it is not known which account is the right one', 'account', 'fail', { hold: true, account: { open: 0, risk: { pct: 0 } } }, /^It is not known which saved account is the right one$/],
    ['a position has no price', 'account', 'fail', { account: { unpriced: ['EURUSD', 'USDJPY'] } }, /EURUSD, USDJPY/],
    ['a position has no stop loss', 'account', 'warn', { account: { risk: { withoutStop: 1 } } }, /1 of 2 open positions have no stop/],
    ['the risk is not known', 'account', 'fail', { account: { risk: { pct: NaN } } }, /not known/],
    ['saving fails', 'save', 'fail', { save: { error: 'disk full' } }, /not saved: disk full/],
    ['nothing was saved yet', 'save', 'unknown', { save: { at: 0 } }, /Nothing was saved/],
    ['the last save is two minutes old', 'save', 'fail', { save: { at: NOW - 2 * MIN } }, /last saved on 2026-11-25 11:58 UTC/],
    ['the last save is from the future', 'save', 'fail', { save: { at: NOW + 2 * MIN } }, /last saved on/],
    ['the saved state was damaged at the start', 'save', 'warn', { save: { problem: "The saved state can't be used (cut off); it is kept as x. There is no good copy, so this is a new start. Kept here: x" } }, /kept as x/],
    ['the saved state was gone at the start', 'save', 'warn', { save: { problem: 'The saved state is missing. Restored from neonfx-state.good.json of 2026-11-25T11:00:00.000Z, kept as x.json: what happened after that is not in it' } }, /Restored from/],
    ['the saved state was gone and nothing is saved yet', 'save', 'warn', { save: { at: 0, problem: 'The saved state is missing. Restored from neonfx-state.good.json of 2026-11-25T11:00:00.000Z, kept as x.json: what happened after that is not in it' } }, /Restored from/],
    ['there is no file to save to', 'save', 'unknown', { save: null }, /this browser/],
  ];
  it.each(cases)('are not fine when %s', (_name, id, state, over, text) => {
    const i = item(id, over);
    expect([i.state, i.text]).toEqual([state, expect.stringMatching(text)]);
    expect(['ok', worst(check(over))]).not.toEqual(['ok', 'ok']);
  });

  it('are not shown as those of now once the status is old, and none came in yet', () => {
    const items = check();
    expect(worst(shownChecks(items, NOW, NOW))).toBe('ok');
    expect(shownChecks(items, NOW - STATUS_AGE + 1, NOW)).toEqual(items);
    for (const received of [NOW - STATUS_AGE, NOW - 3 * DAY, NOW + 2 * MIN, 0, NaN]) {
      const shown = shownChecks(items, received, NOW);
      expect([received, currentStatus(received, NOW), worst(shown), shown.length]).toEqual([received, false, 'fail', 1]);
      expect(shown.some((i) => i.state === 'ok')).toBe(false);
    }
    expect(shownChecks(items, NOW - MIN, NOW)[0].text).toBe('No status from the bot since 2026-11-25 11:59 UTC: what is shown here is old');
    // An older bot that reports no checks: nothing is known.
    expect(worst(shownChecks(undefined, NOW, NOW))).toBe('unknown');
    setLang('nl');
    for (const received of [0, NOW - MIN]) {
      const [i] = shownChecks(items, received, NOW);
      expect([tr(i.label), tr(i.text)]).not.toEqual(expect.arrayContaining([expect.stringMatching(/\b(status of|there is|since|shown|the bot)\b/i)]));
    }
    setLang('en');
  });

  it('take the worst as the whole, and know nothing without any check', () => {
    const of = (...s: HealthState[]) => worst(s.map((state) => ({ id: 'lab', label: '', state, text: '' })));
    expect([of(), of('ok'), of('ok', 'unknown'), of('unknown', 'warn', 'ok'), of('warn', 'fail', 'ok')]).toEqual(['unknown', 'ok', 'unknown', 'warn', 'fail']);
  });

  it('count the strategies that trade, and those that were stopped for good', () => {
    expect(item('autopilot', {}).text).toBe('Auto-trading is on: 2 active, 3 on probation, 4 benched');
  });

  it('say how much is at risk, and that nothing is without open positions', () => {
    expect(item('account', {}).text).toBe('2 open, together 0.50% of the equity at risk down to their stops');
    expect(item('account', { account: { open: 0, risk: { pct: 0 } } })).toMatchObject({ state: 'ok', text: 'No open positions' });
  });

  it('call prices simulated only when they are, and stay paper-safe without a broker', () => {
    const text = (over: Deep<HealthInput>) => check({ broker: null, ...over }).map((i) => i.text).join();
    expect(item('mode', { broker: null, simulator: true })).toMatchObject({ state: 'ok', text: 'Paper account on simulated prices, without a broker' });
    expect(item('mode', { broker: null })).toMatchObject({ state: 'ok', text: 'Paper account. No broker is set up, so no order can be sent' });
    expect(text({ prices: { last: 0, open: false, closedReason: NO_BROKER } })).not.toMatch(/simulated/i);
    expect(check({ broker: null, simulator: true }).filter((i) => ['broker', 'prices'].includes(i.id) && i.state === 'ok')).toEqual([]);
  });

  it('are paper-safe without a connection, and never call that connected', () => {
    for (const broker of [{ connected: false, demo: false }, { connected: false, mirror: true }]) {
      expect(item('mode', { broker }).text).toContain('No broker is connected, so no order can be sent');
      expect(item('broker', { broker }).state).toBe('fail');
      expect(worst(check({ broker }))).toBe('fail');
    }
  });

  describe('in Dutch', () => {
    afterEach(() => setLang('en'));
    it('have a translation for every text', () => {
      setLang('nl');
      const inputs: Deep<HealthInput>[] = [{}, { broker: { connected: false } }, { account: { open: 0 } }, ...cases.map((c) => c[3])];
      for (const over of inputs) {
        for (const i of check(over)) {
          if (!['Lab', 'Autopilot'].includes(i.label)) expect(tr(i.label), i.label).not.toBe(i.label);
          expect(tr(i.text), i.text).not.toMatch(/\b(the|not|with|prices|no|and|rules|saved|last|ago|seconds|minutes|old|waits|there|history)\b/i);
        }
      }
    });
  });
});

describe('how much the results of the lab say', () => {
  const seg = (n: number, meanR: number, sdR = 1) => ({ ...segmentStats([1, -1]), n, meanR, sdR });
  const rule = (n: number, meanR: number): Evaluation => ({ hold: seg(n, meanR) }) as Evaluation;

  it('the t-value is the average over its standard error, and nothing without data', () => {
    expect(tValue(seg(100, 0.2, 1))).toBeCloseTo(2, 10);
    expect(tValue(seg(400, -0.1, 2))).toBeCloseTo(-1, 10);
    for (const s of [seg(0, 1), seg(1, 1), seg(50, 1, 0), seg(50, NaN), seg(50, 1, NaN), seg(50, Infinity), seg(NaN, 1)]) expect(tValue(s)).toBe(0);
    const rs = [1, -1, 2, -0.5, 0.3];
    const mean = rs.reduce((a, b) => a + b) / rs.length;
    const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (rs.length - 1));
    expect(tValue(segmentStats(rs))).toBeCloseTo((mean / sd) * Math.sqrt(5), 6);
  });

  it('the bar rises with the number of rules that were tried', () => {
    expect([1, 2, 1000, 100_000].map((n) => Math.round(luckBar(n) * 100) / 100)).toEqual([1.18, 1.18, 3.72, 4.8]);
    for (const n of [0, -5, NaN]) expect(luckBar(n)).toBe(luckBar(2));
  });

  it('rules without any edge stay under it, and come close to it', () => {
    const rng = new Rng(8);
    const normal = () => Math.sqrt(-2 * Math.log(1 - rng.next())) * Math.cos(2 * Math.PI * rng.next());
    for (const tries of [1000, 20_000]) {
      let above = 0;
      let close = 0;
      for (let run = 0; run < 40; run++) {
        let best = -Infinity;
        for (let k = 0; k < tries; k++) best = Math.max(best, normal());
        if (best > luckBar(tries)) above++;
        if (best > luckBar(tries) * 0.75) close++;
      }
      expect(above).toBeLessThan(14);
      expect(close).toBeGreaterThan(34);
    }
  });

  it('is told in words, also in Dutch, and never calls anything proven', () => {
    const texts = [evidenceOf([], 5000), evidenceOf([rule(100, 0.2)], 5000), evidenceOf([rule(400, 0.5)], 5000)].map(evidenceText);
    expect(texts[0]).toContain('no rule to compare');
    expect(texts[1]).toBe('After 5000 rules, luck alone gives the best one a t of about 4.1. The highest here is 2.0: no different from luck');
    expect(texts[2]).toContain('The highest here is 10.0: 1 above it, which is a hint and no proof');
    setLang('nl');
    for (const x of [...texts, EXTRA_CHECK]) expect(tr(x)).not.toMatch(/\b(the|luck|after|rules|highest|above|data\. It)\b/i);
    setLang('en');
  });

  it('counts only what is above the bar, whatever a rule is called', () => {
    expect(evidenceOf([], 5000)).toEqual({ tries: 5000, bar: luckBar(5000), best: null, above: 0 });
    const board = [rule(100, 0.2), rule(100, 0.45), rule(400, 0.25), rule(5, NaN)];
    board[0].robust = true;
    expect(evidenceOf(board, 5000)).toMatchObject({ best: expect.closeTo(5, 10), above: 2 });
    expect(evidenceOf(board, 1e9).above).toBe(0);
  });
});

it('every part of the page has a name of its own', () => {
  // With one name twice the second part stays empty: the leaderboard in the bot tab was never shown.
  const names = [...readFileSync('index.html', 'utf8').matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  // What the bot tab fills in is there.
  const used = [...readFileSync('src/ui/botPanel.ts', 'utf8').matchAll(/\$(?:<\w+>)?\('([\w-]+)'\)/g)].map((m) => m[1]);
  expect(used).toContain('bot-board');
  expect(used.filter((n) => !names.includes(n) && n !== 'cnt-bot')).toEqual([]);
});

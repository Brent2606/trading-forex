import { describe, expect, it } from 'vitest';
import { runBacktest, type BacktestConfig, type BtTrade, type Strategy } from '../src/core/backtest';
import type { Candle } from '../src/core/candles';
import { financeTrades, rolloverNights, type FinancingRates } from '../src/core/financing';
import { Rng } from '../src/core/rng';
import { DAY, HOUR, nyOffsetMs } from '../src/core/time';
import { bar } from './helpers';

const ROLL_MSG = 'rolloverNights needs finite times with exit not before entry';
const u = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi);
const jan = (d: number, h: number) => u(2026, 1, d, h);

/** Independent reference: scan every whole hour and count 17:00:00 New York, weighted by weekday. */
const REF_WEIGHT = [0, 1, 1, 3, 1, 1, 0];
function referenceNights(entry: number, exit: number): number {
  let n = 0;
  for (let h = (Math.floor(entry / HOUR) + 1) * HOUR; h <= exit; h += HOUR) {
    const local = new Date(h + nyOffsetMs(h));
    if (
      local.getUTCHours() === 17 &&
      local.getUTCMinutes() === 0 &&
      local.getUTCSeconds() === 0 &&
      local.getUTCMilliseconds() === 0
    ) {
      n += REF_WEIGHT[local.getUTCDay()];
    }
  }
  return n;
}

function trade(over: Partial<BtTrade>): BtTrade {
  return {
    side: 'buy',
    entryIdx: 0,
    exitIdx: 1,
    entry: 1.1,
    exit: 1.1,
    units: 10_000,
    pips: 0,
    net: 7.25,
    risk: 0,
    reason: 'signal',
    ...over,
  };
}

const candles = (...ts: number[]): Candle[] => ts.map((t) => bar(t, 1.1, 1.1005, 1.0995, 1.1));

function cfgOf(c: Candle[], q: (p: number) => number = () => 2, pip = 0.0001) {
  return { candles: c, pip, quoteToUsd: q };
}

const RATES: FinancingRates = { longPipsPerNight: 1.5, shortPipsPerNight: -0.5 };

function expectRange(fn: () => unknown, msg: string) {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(RangeError);
  expect((err as Error).message).toBe(msg);
}

describe('rolloverNights', () => {
  it('1. counts winter weekday cutoffs at 22:00 UTC', () => {
    expect(rolloverNights(jan(12, 10), jan(12, 20))).toBe(0);
    expect(rolloverNights(jan(12, 21), jan(13, 10))).toBe(1);
    expect(rolloverNights(jan(14, 21), jan(15, 10))).toBe(3);
    expect(rolloverNights(jan(13, 22), jan(14, 21))).toBe(0);
    expect(rolloverNights(jan(13, 21), jan(13, 22))).toBe(1);
    expect(rolloverNights(jan(13, 21), jan(13, 22) - 1)).toBe(0);
  });

  it('2. charges Friday once and nothing for the weekend', () => {
    expect(rolloverNights(jan(16, 21), jan(19, 10))).toBe(1);
    expect(rolloverNights(jan(16, 22), jan(19, 10))).toBe(0);
    expect(rolloverNights(jan(16, 22), jan(19, 22))).toBe(1);
  });

  it('3. counts long spans by whole weeks', () => {
    expect(rolloverNights(jan(12, 12), jan(19, 12))).toBe(7);
    expect(rolloverNights(jan(12, 12), jan(12, 12) + 364 * DAY)).toBe(364);
    expect(rolloverNights(u(2026, 12, 29, 12), u(2027, 1, 5, 12))).toBe(7);
  });

  it('4. follows the 2026 DST changes', () => {
    expect(rolloverNights(u(2026, 3, 5, 21), u(2026, 3, 5, 22))).toBe(1);
    expect(rolloverNights(u(2026, 3, 6, 21), u(2026, 3, 9, 20))).toBe(1);
    expect(rolloverNights(u(2026, 3, 9, 20), u(2026, 3, 9, 21))).toBe(1);
    expect(rolloverNights(u(2026, 3, 9, 21), u(2026, 3, 9, 23))).toBe(0);
    expect(rolloverNights(u(2026, 10, 30, 20), u(2026, 10, 30, 21))).toBe(1);
    expect(rolloverNights(u(2026, 11, 2, 21), u(2026, 11, 2, 22))).toBe(1);
    expect(rolloverNights(u(2026, 10, 30, 20), u(2026, 11, 2, 21, 59))).toBe(1);
  });

  it('5. matches an independent hourly scan on 600 seeded intervals', () => {
    const rng = new Rng(20260112);
    const start = Date.UTC(2026, 0, 1);
    let mismatches = 0;
    let total = 0;
    for (let i = 0; i < 600; i++) {
      const entry = start + Math.floor(rng.next() * 730 * DAY);
      const exit = entry + Math.floor(rng.next() * (120 * DAY));
      const want = referenceNights(entry, exit);
      total += want;
      if (rolloverNights(entry, exit) !== want) mismatches++;
    }
    expect(mismatches).toBe(0);
    expect(total).toBeGreaterThan(0);
  });

  it('6. rejects nonfinite or reversed times', () => {
    expectRange(() => rolloverNights(NaN, jan(12, 10)), ROLL_MSG);
    expectRange(() => rolloverNights(jan(12, 10), Infinity), ROLL_MSG);
    expectRange(() => rolloverNights(jan(12, 10), jan(12, 10) - 1), ROLL_MSG);
  });
});

describe('financeTrades', () => {
  it('7. selects the rate by side and weights Wednesday', () => {
    const c = candles(jan(12, 12), jan(13, 12), jan(14, 12), jan(15, 12));
    const [mon, wed, short] = financeTrades(
      [
        trade({ entryIdx: 0, exitIdx: 1 }),
        trade({ entryIdx: 2, exitIdx: 3 }),
        trade({ side: 'sell', entryIdx: 1, exitIdx: 2, net: -4 }),
      ],
      cfgOf(c),
      RATES,
    );
    expect(mon.nights).toBe(1);
    expect(mon.financing).toBeCloseTo(3, 9);
    expect(mon.net).toBeCloseTo(7.25 - 3, 9);
    expect(wed.nights).toBe(3);
    expect(wed.financing).toBeCloseTo(9, 9);
    expect(short.nights).toBe(1);
    expect(short.financing).toBeCloseTo(-1, 9);
    expect(short.net).toBeCloseTo(-4 + 1, 9);
  });

  it('8. converts at the exit fill', () => {
    const calls: number[] = [];
    const q = (p: number) => {
      calls.push(p);
      return 1 / p;
    };
    const [f] = financeTrades(
      [trade({ entry: 149, exit: 150, units: 100_000 })],
      cfgOf(candles(jan(12, 12), jan(13, 12)), q, 0.01),
      { longPipsPerNight: 2, shortPipsPerNight: 0 },
    );
    expect(f.nights).toBe(1);
    expect(f.financing).toBeCloseTo(40 / 3, 9);
    expect(calls).toEqual([150]);
  });

  it('9. zero nights give positive zero without calling the converter', () => {
    let calls = 0;
    const t = trade({ side: 'sell', risk: 50, net: -3.3 });
    const [f] = financeTrades(
      [t],
      cfgOf(candles(jan(12, 10), jan(12, 20)), () => {
        calls++;
        return 1;
      }),
      { longPipsPerNight: -0.5, shortPipsPerNight: -0.5 },
    );
    expect(f.nights).toBe(0);
    expect(Object.is(f.financing, 0)).toBe(true);
    expect(f.net).toBe(t.net);
    expect(f.r).toBe(t.net / t.risk);
    expect(calls).toBe(0);
  });

  it('10. uses the exit bar open for a stop exit', () => {
    const t = trade({ reason: 'sl' });
    expect(financeTrades([t], cfgOf(candles(jan(13, 10), jan(13, 22))), RATES)[0].nights).toBe(1);
    expect(financeTrades([t], cfgOf(candles(jan(13, 10), jan(13, 21))), RATES)[0].nights).toBe(0);
  });

  it('11. computes R on the adjusted net when finite', () => {
    const c = candles(jan(12, 12), jan(13, 12));
    const cfg = cfgOf(c, () => 1);
    const [f] = financeTrades([trade({ units: 100_000, net: -10, risk: 50 })], cfg, RATES);
    expect(f.financing).toBeCloseTo(15, 9);
    expect(f.net).toBeCloseTo(-25, 9);
    expect(f.r).toBeCloseTo(-0.5, 9);
    expect(financeTrades([trade({ units: 100_000, net: -10, risk: 0 })], cfg, RATES)[0].r).toBeNull();
    expect(financeTrades([trade({ units: 100_000, net: -10, risk: Number.MIN_VALUE })], cfg, RATES)[0].r).toBeNull();
  });

  it('12. validates rates, pip, indices, times, conversion and overflow', () => {
    const c = candles(jan(12, 12), jan(13, 12), jan(14, 12));
    const ok = trade({ entryIdx: 0, exitIdx: 1 });
    const RATE_MSG = 'financing rates must be finite numbers';
    const PIP_MSG = 'financing needs a finite pip size above 0';
    expectRange(() => financeTrades([ok], cfgOf(c), { longPipsPerNight: NaN, shortPipsPerNight: 0 }), RATE_MSG);
    expectRange(() => financeTrades([ok], cfgOf(c), { longPipsPerNight: 0, shortPipsPerNight: Infinity }), RATE_MSG);
    expectRange(() => financeTrades([], cfgOf(c), { longPipsPerNight: NaN, shortPipsPerNight: 0 }), RATE_MSG);
    expectRange(() => financeTrades([], cfgOf(c), { longPipsPerNight: 0, shortPipsPerNight: Infinity }), RATE_MSG);
    expect(financeTrades([], cfgOf(c), RATES)).toEqual([]);
    expectRange(() => financeTrades([ok], cfgOf(c, () => 2, 0), { longPipsPerNight: NaN, shortPipsPerNight: 0 }), RATE_MSG);
    for (const pip of [0, -0.0001, NaN]) expectRange(() => financeTrades([ok], cfgOf(c, () => 2, pip), RATES), PIP_MSG);

    const IDX_MSG = 'trade 1 has bar indices outside the candles';
    for (const bad of [
      { entryIdx: -1, exitIdx: 1 },
      { entryIdx: 0, exitIdx: c.length },
      { entryIdx: 2, exitIdx: 1 },
      { entryIdx: 1.5, exitIdx: 2 },
    ]) {
      expectRange(() => financeTrades([ok, trade(bad)], cfgOf(c), RATES), IDX_MSG);
    }

    const reversed = candles(jan(13, 12), jan(12, 12));
    expectRange(() => financeTrades([trade({ entryIdx: 0, exitIdx: 1 })], cfgOf(reversed), RATES), ROLL_MSG);

    const Q_MSG = 'trade 1 has a USD conversion factor that is not a finite number above 0';
    for (const bad of [0, -1, NaN]) {
      let calls = 0;
      const q = () => (++calls === 1 ? 2 : bad);
      expectRange(() => financeTrades([ok, trade({ entryIdx: 1, exitIdx: 2 })], cfgOf(c, q), RATES), Q_MSG);
      expect(calls).toBe(2);
    }

    const zeroNight = trade({ entryIdx: 0, exitIdx: 0 });
    expectRange(
      () =>
        financeTrades([zeroNight, trade({ units: 100_000 })], cfgOf(c, () => 1), {
          longPipsPerNight: 1e308,
          shortPipsPerNight: 0,
        }),
      'trade 1 has a financing amount that is not finite',
    );
  });

  it('13. keeps inputs intact and output fresh and in order', () => {
    const c = candles(jan(12, 12), jan(13, 12), jan(14, 12), jan(15, 12));
    const trades = [
      trade({ entryIdx: 2, exitIdx: 3, net: 1 }),
      trade({ entryIdx: 0, exitIdx: 0, net: 2 }),
      trade({ side: 'sell', entryIdx: 0, exitIdx: 1, net: 3, risk: 10 }),
    ];
    const tradesBefore = structuredClone(trades);
    const candlesBefore = structuredClone(c);
    const out = financeTrades(trades, cfgOf(c), RATES);
    expect(trades).toEqual(tradesBefore);
    expect(c).toEqual(candlesBefore);
    expect(out).not.toBe(trades);
    expect(out).toHaveLength(3);
    expect(out.map((f) => f.nights)).toEqual([3, 0, 1]);
    expect(out[0].financing).toBeCloseTo(9, 9);
    expect(out[0].net).toBeCloseTo(-8, 9);
    expect(out[0].r).toBeNull();
    expect(Object.is(out[1].financing, 0)).toBe(true);
    expect(out[1].net).toBe(2);
    expect(out[2].financing).toBeCloseTo(-1, 9);
    expect(out[2].net).toBeCloseTo(4, 9);
    expect(out[2].r).toBeCloseTo(0.4, 9);
    expect(financeTrades(trades, cfgOf(c), RATES)).not.toBe(out);
  });
});

describe('financeTrades after runBacktest', () => {
  const scripted: Strategy = {
    id: 'scripted',
    name: 'Scripted',
    blurb: '',
    params: [],
    signals: (c) => {
      const out = new Int8Array(c.length);
      const sig: Record<number, 1 | -1> = { 20: 1, 40: -1, 70: 1, 72: -1 };
      for (const [i, s] of Object.entries(sig)) out[Number(i)] = s;
      return out;
    },
  };
  const start = Date.UTC(2026, 0, 12);
  const cfg: BacktestConfig = {
    candles: Array.from({ length: 120 }, (_, i) => bar(start + i * HOUR, 1.1, 1.1005, 1.0995, 1.1)),
    strategy: scripted,
    params: {},
    pip: 0.0001,
    spreadPips: 1,
    commissionPerLot: 0,
    startBalance: 10_000,
    riskPct: 1,
    fixedLots: 1,
    slAtr: 0,
    tpAtr: 0,
    exitOnOpposite: true,
    allowLong: true,
    allowShort: true,
    trendFilter: 0,
    leverage: 100,
    quoteToUsd: () => 1,
  };

  it('14. finances the four completed trades', () => {
    const res = runBacktest(cfg);
    const fin = financeTrades(res.trades, cfg, RATES);
    expect(res.trades).toHaveLength(4);
    expect(fin).toHaveLength(4);
    expect(res.trades.map((t, i) => [t.side, t.entryIdx, t.exitIdx, t.reason, fin[i].nights])).toEqual([
      ['buy', 21, 41, 'signal', 1],
      ['sell', 41, 71, 'signal', 4],
      ['buy', 71, 73, 'signal', 0],
      ['sell', 73, 119, 'end', 2],
    ]);
    const want = [15, -20, 0, -10];
    fin.forEach((f, i) => {
      expect(f.financing).toBeCloseTo(want[i], 9);
      expect(f.net).toBeCloseTo(res.trades[i].net - f.financing, 9);
      expect(f.r).toBeNull();
    });
  });

  it('15. leaves the backtest result unchanged and zero rates change nothing', () => {
    const res = runBacktest(cfg);
    const before = structuredClone(res);
    const charged = financeTrades(res.trades, cfg, RATES);
    expect(charged).toHaveLength(4);
    expect(res).toEqual(before);
    for (const rates of [
      { longPipsPerNight: 0, shortPipsPerNight: 0 },
      { longPipsPerNight: -0, shortPipsPerNight: -0 },
    ]) {
      const fin = financeTrades(res.trades, cfg, rates);
      expect(fin).toHaveLength(4);
      fin.forEach((f, i) => {
        expect(Object.is(f.financing, 0)).toBe(true);
        expect(f.net).toBe(res.trades[i].net);
      });
    }
    expect(res).toEqual(before);
  });
});

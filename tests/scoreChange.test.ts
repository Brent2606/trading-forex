import { describe, expect, it } from 'vitest';
import { DEFAULT_GUARD, DEFAULT_SETTINGS, freshState, TradingEngine, type ClosedTrade } from '../src/core/account';
import { Autopilot, emptyLive, freshAutopilotState, parseAutopilotState, type AutopilotDeps, type AutopilotState, type Deployment, type Lesson } from '../src/core/autopilot';
import type { Candle } from '../src/core/candles';
import { ALL_SESSIONS, genomeId, normalize } from '../src/core/genome';
import { segmentStats, type Evaluation, type LessonCheck } from '../src/core/lab';
import { createLabHost, type LabOut } from '../src/core/labHost';
import { Rng } from '../src/core/rng';
import { FakeMarket } from './helpers';

/**
 * What happens to a lesson and to a promise when the prices or the settings that scores are made
 * with change: neither may go on deciding things as if it had been checked on those of now.
 */

const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 10, 23, 0);
/** Two sets of prices with the same settings, and one with other settings. */
const A = 'A | settings 1';
const B = 'B | settings 1';
const C = 'A | settings 2';
const settingsOf = (on: string | undefined) => on?.split(' | ')[1];

const donchian = normalize({ strategy: 'donchian', params: { period: 20 }, slAtr: 1.5, tpAtr: 3, trend: 0, exitOnOpposite: false, sessions: ALL_SESSIONS, vol: 0 });
function scoreOf(dataId: string, meanR: number, over: Partial<Evaluation> = {}): Evaluation {
  const s = segmentStats(Array.from({ length: 60 }, (_, i) => (i % 3 ? 1 : -1)));
  return { id: genomeId(donchian), genome: donchian, desc: 'x', train: s, val: { ...s, meanR }, hold: s, fitness: 2, score: 2, breadth: 1, breadthN: 4, validated: true, robust: true, at: 0, dataVersion: 1, dataId, ...over };
}

/** Quiet prices, and a break upwards in the bar that closed `k` bars after the first. */
function breakout(k: number): Candle[] {
  const n = 400 + k;
  const c: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const p = 1.1 + Math.sin(i / 3) * 0.0005;
    c.push({ t: T0 + i * H, o: p, h: p + 0.0006, l: p - 0.0006, c: p, v: 10 });
  }
  if (k) c[n - 2] = { t: T0 + (n - 2) * H, o: 1.1, h: 1.104, l: 1.0998, c: 1.1035, v: 10 };
  return c;
}

/** An autopilot with one strategy, of which `on` says what scores are made with now. */
function setup(deps: Partial<AutopilotDeps> = {}, state?: AutopilotState) {
  const m = new FakeMarket();
  m.t = T0 + 399 * H + 1000;
  const engine = new TradingEngine(freshState({ ...DEFAULT_SETTINGS, commissionPerLot: 0 }, DEFAULT_GUARD), m);
  engine.onTick();
  const logs: string[] = [];
  const now = { on: A as string | undefined, bars: breakout(0) };
  const ap = new Autopilot(state ?? freshAutopilotState({ enabled: true, universe: ['EURUSD'], tf: 'H1', maxDeployments: 1 }), {
    engine,
    series: () => now.bars,
    quote: m.quote,
    mid: m.mid,
    now: m.now,
    validate: async () => ({ ok: true, detail: 'agrees', on: now.on }),
    settings: () => settingsOf(now.on),
    scores: () => now.on,
    log: (x) => logs.push(x),
    ...deps,
  });
  engine.on((e) => {
    if (e.type === 'close') ap.onClose(e.trade);
  });
  if (!state) ap.sync([scoreOf(A, 0.4)]);
  return { ap, m, engine, logs, now };
}
type Setup = ReturnType<typeof setup>;
const saved = (ap: Autopilot) => parseAutopilotState(JSON.parse(JSON.stringify(ap.state)))!;

describe('a lesson, when the prices or settings that scores are made with change', () => {
  const lesson = (over: Partial<Lesson> = {}): Lesson => ({ id: 'x', key: { f: 'vol', v: 1 }, label: 'a lesson', n: 10, meanR: -1, restMeanR: 0, t: -3, status: 'active', createdAt: T0 + 390 * H, detail: 'Live: x', check: { on: A, at: T0, result: 'confirmed', detail: '' }, ...over });
  /** Each condition there is, so one of them always holds for the next trade. */
  const every = (over: Partial<Lesson> = {}) => ([0, 1, 2] as const).map((v) => lesson({ id: `vol:${v}`, key: { f: 'vol', v }, ...over }));
  let bar = 0;
  /** The strategy sees its signal in a new bar. Says what came of it. */
  function signal(s: Setup): string {
    if (bar === 0) s.ap.onTick(); // the first bar it sees is only noted
    s.now.bars = breakout(++bar);
    s.m.t = Math.max(s.m.t, T0 + (399 + bar) * H + 1000);
    const before = { ...s.ap.state.counters };
    s.ap.onTick();
    const { counters } = s.ap.state;
    const what = (['orders', 'vetoed', 'skipped', 'rejected'] as const).filter((k) => counters[k] > before[k]);
    for (const p of [...s.engine.state.positions]) s.engine.close(p.id);
    expect(counters.signals).toBe(before.signals + 1);
    return what.join();
  }
  function withLessons(lessons: Lesson[], deps: Partial<AutopilotDeps> = {}) {
    const s = setup(deps);
    s.ap.state.lessons.push(...lessons);
    bar = 0;
    return s;
  }

  it('is applied only while its check is on those of now and confirmed it', () => {
    expect(signal(withLessons([]))).toBe('orders');
    const s = withLessons(every());
    expect([signal(s), s.ap.state.lessons.map((l) => s.ap.precautionUntil(l))]).toEqual(['vetoed', [null, null, null]]);
    expect(s.logs.at(-1)).toBe('AUTOPILOT skipped BUY EURUSD: lesson "a lesson"');
  });

  const others: [string, string | undefined, Partial<Lesson>][] = [
    ['the prices are others', B, {}],
    ['the settings are others', C, {}],
    ['it is not known what scores are made with', undefined, {}],
    ['it was never checked on known prices', A, { check: undefined }],
    ['history could not tell', A, { check: { on: A, at: T0, result: 'unclear', detail: '' } }],
    ['history disagreed', A, { check: { on: A, at: T0, result: 'refuted', detail: '' } }],
  ];
  it.each(others)('when %s: it blocks only as a precaution, which is said and not counted as a lesson, and for a day at most', (_name, on, over) => {
    const s = withLessons(every(over));
    s.now.on = on;
    expect(signal(s)).toBe('skipped');
    const began = s.m.t;
    expect(s.logs.at(-1)).toBe('AUTOPILOT skipped BUY EURUSD: lesson "a lesson", as a precaution until it is checked on the prices and costs of now');
    expect(s.ap.state.lessons.map((l) => [l.status, l.unsure, s.ap.precautionUntil(l)])).toEqual([0, 1, 2].map(() => ['active', began, began + DAY]));
    // Nothing can check it. A restart does not give it more time, and neither does a clock that was set back.
    const again = setup({}, saved(s.ap));
    again.now.on = on;
    for (const t of [began + H, began - H, began + DAY - H - 1]) {
      again.m.t = t;
      void again.ap.recheckLessons(undefined);
      expect(again.ap.state.lessons.map((l) => l.status)).toEqual(['active', 'active', 'active']);
    }
    again.m.t = began + DAY - H; // a day after the earliest moment that was seen
    expect(signal(again)).toBe('orders');
    for (const l of again.ap.state.lessons) {
      expect([l.status, l.detail, again.ap.precautionUntil(l)]).toEqual(['expired', 'Live: x. For a day it could not be checked on the prices and costs of now', null]);
    }
    expect(again.logs.filter((l) => l === 'AUTOPILOT drops a lesson: a lesson. For a day it could not be checked on the prices and costs of now')).toHaveLength(3);
  });

  it('one that is sure again because the earlier prices and settings are back, gets a whole day the next time', () => {
    // The lab never answers, so only what is known already counts.
    const s = withLessons([lesson()], { validate: () => new Promise(() => {}) });
    const [l] = s.ap.state.lessons;
    const look = (on: string | undefined, hours: number) => {
      s.now.on = on;
      s.m.t += hours * H;
      void s.ap.recheckLessons();
      return [l.status, l.unsure];
    };
    expect(look(B, 1)).toEqual(['active', s.m.t]);
    expect(look(A, 1)).toEqual(['active', undefined]);
    expect(look(A, 48)).toEqual(['active', undefined]);
    expect(look(C, 1)).toEqual(['active', s.m.t]);
    const began = s.m.t;
    expect(look(undefined, 23)).toEqual(['active', began]);
    expect(look(B, 1)).toEqual(['expired', began]);
  });

  it('one that is sure goes before one that is not, so the reason is the sure one', () => {
    const s = withLessons([...every({ check: undefined, label: 'not sure' }), ...every({ label: 'sure' })]);
    expect([signal(s), s.logs.at(-1)]).toEqual(['vetoed', 'AUTOPILOT skipped BUY EURUSD: lesson "sure"']);
  });

  it('blocks nothing any more once it is too old, also when nobody asked for a check', () => {
    const s = withLessons(every({ createdAt: T0 + 401 * H - 21 * DAY }));
    expect(signal(s)).toBe('vetoed');
    bar += 1;
    expect([signal(s), s.ap.state.lessons.map((l) => l.status)]).toEqual(['orders', ['expired', 'expired', 'expired']]);
  });

  const answers: [string, LessonCheck, string, string][] = [
    ['confirms it', { ok: true, detail: 'agrees' }, 'active', 'vetoed'],
    ['refutes it', { ok: false, refuted: true, detail: 'made money' }, 'rejected', 'orders'],
    ['can no longer tell', { ok: false, detail: 'History has only 3 such trades' }, 'rejected', 'orders'],
  ];
  it.each(answers)('the check on the new prices or settings decides: history %s', async (_name, answer, status, then) => {
    for (const on of [B, C]) {
      const s: Setup = withLessons(every(), { validate: async () => ({ ...answer, on: s.now.on }) });
      expect(signal(s)).toBe('vetoed');
      s.now.on = undefined; // scores are being made again
      await s.ap.recheckLessons();
      expect(signal(s)).toBe('skipped');
      s.now.on = on;
      expect(signal(s)).toBe('skipped');
      await s.ap.recheckLessons();
      expect(s.ap.state.lessons.map((l) => [l.status, l.check?.on, l.unsure])).toEqual([0, 1, 2].map(() => [status, on, status === 'active' ? undefined : expect.any(Number)]));
      expect([signal(s), s.logs.filter((l) => l.startsWith('AUTOPILOT drops a lesson: a lesson. ')).length]).toEqual([then, status === 'active' ? 0 : 3]);
      // Also after a restart, and an answer for one set of prices is none for another.
      const again = setup({}, saved(s.ap));
      again.now.on = on;
      expect(again.ap.state.lessons.map((l) => again.ap.precautionUntil(l))).toEqual([null, null, null]);
      again.now.on = A;
      expect(again.ap.state.lessons.map((l) => again.ap.precautionUntil(l) === null)).toEqual([0, 1, 2].map(() => status !== 'active'));
    }
  });

  it('an answer about prices or settings that changed during the check decides nothing, and is asked for again', async () => {
    for (const after of [C, undefined]) {
      for (const answer of [{ ok: true, detail: '' }, { ok: false, refuted: true, detail: '' }, { ok: false, detail: '' }]) {
        let reply: (r: LessonCheck & { on?: string }) => void = () => {};
        const asked: string[] = [];
        const s = withLessons([lesson()], { validate: (l) => new Promise((r) => ((reply = r), asked.push(l.id))) });
        s.now.on = B;
        const round = s.ap.recheckLessons();
        s.now.on = after;
        reply({ ...answer, on: B });
        await round;
        expect(s.ap.state.lessons[0]).toMatchObject({ status: 'active', check: { on: A }, unsure: s.m.t });
        s.now.on = C;
        const next = s.ap.recheckLessons();
        reply({ ok: true, detail: 'agrees', on: C });
        await next;
        expect([asked.length, s.ap.state.lessons[0].check, s.ap.precautionUntil(s.ap.state.lessons[0])]).toMatchObject([2, { on: C, result: 'confirmed' }, null]);
      }
    }
  });

  it('a new lesson whose check was on prices that have changed meanwhile is not sure either', async () => {
    let reply: (r: LessonCheck & { on?: string }) => void = () => {};
    const s = withLessons([lesson({ status: 'pending', check: undefined })], { validate: () => new Promise((r) => (reply = r)) });
    const round = s.ap.recheckLessons();
    s.now.on = B;
    reply({ ok: true, detail: 'agrees', on: A });
    await round;
    const [l] = s.ap.state.lessons;
    expect([l.status, l.check!.on, s.ap.precautionUntil(l)]).toEqual(['active', A, s.m.t + DAY]);
  });

  it('about the spread goes by paper trades alone, so nothing changes for it', () => {
    const s = withLessons([lesson({ id: 'spread:true', key: { f: 'spread', v: true }, check: undefined })]);
    for (const on of [B, C, undefined]) {
      s.now.on = on;
      s.m.t += 2 * DAY;
      void s.ap.recheckLessons();
      expect([s.ap.state.lessons[0].status, s.ap.state.lessons[0].unsure, s.ap.precautionUntil(s.ap.state.lessons[0])]).toEqual(['active', undefined, null]);
    }
  });

  it('without strategies or prices the lab has checked nothing: that is no answer, and the lesson does not become sure', async () => {
    const out: Extract<LabOut, { type: 'validated' }>[] = [];
    const host = createLabHost((x) => void (x.type === 'validated' && out.push(x)), 20);
    host({ type: 'init', seed: 1, commission: 3, hof: [], stats: {}, blacklist: [] });
    const dataset = { symbol: 'EURUSD', candles: breakout(0), pip: 0.0001, spreadPips: 1, conv: { kind: 'one' as const } };
    const ask = (genomes: (typeof donchian)[], datasets: (typeof dataset)[]) => {
      host({ type: 'data', datasets, kind: 'real', label: 'A', source: 'A' });
      host({ type: 'validate', req: 1, lesson: lesson(), genomes });
      return out.at(-1)!;
    };
    expect([ask([], [dataset]), ask([donchian], []), ask([], [])].map((r) => [r.ok, r.on, r.refuted])).toEqual([0, 1, 2].map(() => [false, undefined, undefined]));
    expect(ask([donchian], [dataset]).on).toMatch(/\S/);
    const s = withLessons([lesson()], { validate: async () => ({ ok: false, detail: 'No strategies or history to check against' }) });
    s.now.on = B;
    await s.ap.recheckLessons();
    expect([s.ap.state.lessons[0].status, s.ap.precautionUntil(s.ap.state.lessons[0])]).toEqual(['active', s.m.t + DAY]);
  });
});

describe('promises and paper results, when the prices or settings that scores are made with change', () => {
  let id = 9000;
  /** Closed paper trades, `r` each on average. */
  function trades(s: Setup, n: number, r: number, spread = 0.3): void {
    for (let k = 0; k < n; k++) {
      const positionId = ++id;
      const d = s.ap.state.deployments[0];
      s.ap.state.owned[String(positionId)] = { dep: d.id, ctx: { session: 1, vol: 1, withTrend: true, wideSpread: false } };
      const result = r + (k % 2 ? spread : -spread);
      s.ap.onClose({ positionId, symbol: 'EURUSD', side: 'buy', openTime: 0, closeTime: 1, r: result, net: result * 10, reason: 'sl' } as ClosedTrade);
    }
  }
  function strategy(status: Deployment['status'], promise = 0.6) {
    const s = setup();
    const d = s.ap.state.deployments[0];
    Object.assign(d, { status, expected: { ...d.expected, valMeanR: promise } });
    expect([d.scoredOn, d.settings]).toEqual([A, 'settings 1']);
    return { ...s, d };
  }

  it('on the same prices and settings everything is as before', () => {
    const s = strategy('active');
    trades(s, 19, 0.1);
    expect(s.d.status).toBe('active');
    trades(s, 1, 0.1);
    expect([s.d.status, s.d.note]).toEqual(['probation', expect.stringMatching(/^Demoted: live 0\.\d\dR is well below its historical 0\.60R\. Back to small risk$/)]);
    trades(s, 14, 0.1);
    expect(s.d.status).toBe('probation');
    trades(s, 1, 0.1);
    expect(s.d.status).toBe('active');
  });

  it('a promise of other prices alone never sends a strategy back', () => {
    for (const scores of [[], [scoreOf(A, 0.6)], [scoreOf(B, 0.6, { score: -Infinity })], [scoreOf(B, 0.6, { score: NaN })]]) {
      const s = strategy('active');
      s.now.on = B;
      s.ap.sync([], Infinity, scores);
      trades(s, 60, 0.1);
      expect([s.d.status, s.d.basis]).toEqual(['active', undefined]);
    }
    // And neither while it is not known what scores are made with.
    const s = strategy('active');
    s.ap.sync([], Infinity, [scoreOf(A, 0.6)]);
    s.now.on = undefined;
    trades(s, 60, 0.1);
    expect(s.d.status).toBe('active');
  });

  it('nothing sends a strategy back while the lab makes its scores again, also when the settings are known', () => {
    const s = setup({ settings: () => 'settings 1' });
    const d = s.ap.state.deployments[0];
    Object.assign(d, { status: 'active', expected: { ...d.expected, valMeanR: 0.6 } });
    s.ap.sync([], Infinity, [scoreOf(A, 0.6)]);
    s.now.on = undefined;
    trades(s, 40, 0.1);
    expect([d.status, d.basis, s.ap.current(d)]).toEqual(['active', undefined, null]);
    // When they are back on the same prices and settings, the promise counts again.
    s.now.on = A;
    trades(s, 1, 0.1);
    expect(d.status).toBe('probation');
  });

  it('it only goes back when its results are below both that promise and what history says now', () => {
    for (const [promise, says, status] of [
      [0.6, 0.6, 'probation'],
      [0.6, 0.12, 'active'], // history expects this now
      [0.12, 0.6, 'active'], // this is what was promised
      [0.12, 0.12, 'active'],
      [0.6, -0.5, 'active'],
    ] as const) {
      const s = strategy('active', promise);
      s.now.on = B;
      s.ap.sync([], Infinity, [scoreOf(B, says)]);
      trades(s, 30, 0.1);
      expect([promise, says, s.d.status]).toEqual([promise, says, status]);
      // What was promised is history, and stays as it was.
      expect([s.d.expected.valMeanR, s.d.scoredOn]).toEqual([promise, A]);
    }
    const s = strategy('active', 0.6);
    s.now.on = B;
    s.ap.sync([], Infinity, [scoreOf(B, 0.5)]);
    trades(s, 30, 0.1);
    expect(s.d.note).toMatch(/^Demoted: live 0\.\d\dR is well below its historical 0\.50R\. Back to small risk$/);
  });

  it('a backtest of before a change is not one of now, also when the settings are the same', () => {
    const s = strategy('active');
    s.ap.sync([], Infinity, [scoreOf(A, 0.6)]);
    expect(s.ap.current(s.d)!.val.meanR).toBe(0.6);
    for (const on of [B, C, undefined]) {
      s.now.on = on;
      expect([on, s.ap.current(s.d)]).toEqual([on, null]);
    }
    s.now.on = B;
    s.ap.sync([], Infinity, [scoreOf(B, 0.3)]);
    expect(s.ap.current(s.d)!.val.meanR).toBe(0.3);
  });

  it('trades with other costs never earn a promotion: it takes 15 new ones with those of now', () => {
    const s = strategy('probation');
    trades(s, 14, 0.5);
    s.now.on = C;
    trades(s, 1, 0.5);
    expect([s.d.status, s.d.stage.n, s.d.basis!.live.n]).toEqual(['probation', 15, 1]);
    trades(s, 13, 0.5);
    expect(s.d.status).toBe('probation');
    trades(s, 1, 0.5);
    expect([s.d.status, s.d.note]).toEqual(['active', expect.stringMatching(/^Promoted: \+0\.\d\dR average over 15 live trades$/)]);
    // Back at the first settings the count starts again as well.
    const t = strategy('probation');
    trades(t, 10, 0.5);
    t.now.on = C;
    trades(t, 10, 0.5);
    t.now.on = A;
    trades(t, 14, 0.5);
    expect(t.d.status).toBe('probation');
    trades(t, 1, 0.5);
    expect(t.d.status).toBe('active');
  });

  it('losses with the costs of now are not made up for by profits with earlier ones', () => {
    const s = strategy('probation');
    trades(s, 14, 1);
    s.now.on = C;
    trades(s, 20, -0.02);
    expect([s.d.status, s.d.stage.sumR > 0]).toEqual(['probation', true]);
  });

  it('only other prices do not take earned paper trades away: those were made with the same costs', () => {
    const s = strategy('probation');
    trades(s, 14, 0.5);
    s.now.on = B;
    trades(s, 1, 0.5);
    expect([s.d.status, s.d.basis]).toEqual(['active', undefined]);
  });

  it('nothing is promoted while the settings are not known, or were not known when it was chosen', () => {
    const s = strategy('probation');
    s.now.on = undefined;
    trades(s, 30, 0.5);
    expect(s.d.status).toBe('probation');
    const t = strategy('probation');
    delete t.d.settings; // chosen by an earlier version
    trades(t, 14, 0.5);
    expect(t.d.status).toBe('probation');
    trades(t, 1, 0.5);
    expect(t.d.status).toBe('active');
  });

  it('a new promise is made with a real score of now, knows on what, and is kept through a restart', () => {
    const s = strategy('active');
    s.now.on = C;
    s.ap.sync([], Infinity, [scoreOf(C, 0.5, { score: -Infinity })]);
    trades(s, 1, 0.5);
    expect(s.d.basis!.valMeanR).toBeNull();
    s.ap.sync([], Infinity, [scoreOf(C, 0.5)]);
    trades(s, 1, 0.5);
    expect(s.d.basis).toMatchObject({ settings: 'settings 2', valMeanR: 0.5, on: C });
    const again = setup({}, saved(s.ap));
    again.now.on = C;
    expect(again.ap.state.deployments[0].basis).toEqual(s.d.basis);
    // On those prices it counts without a newer score. On other ones it takes one.
    const other = setup({}, saved(s.ap));
    other.now.on = 'D | settings 2';
    trades(again, 30, 0.05);
    trades(other, 30, 0.05);
    expect([again.ap.state.deployments[0].status, other.ap.state.deployments[0].status]).toEqual(['probation', 'active']);
    other.ap.sync([], Infinity, [scoreOf('D | settings 2', 0.5)]);
    trades(other, 1, 0.05);
    expect(other.ap.state.deployments[0].status).toBe('probation');
  });

  it('protection against losses goes on as before, whatever has changed', () => {
    for (const on of [A, B, C, undefined]) {
      for (const status of ['probation', 'active'] as const) {
        const s = strategy(status, -50);
        trades(s, 3, -0.5, 0.1);
        s.now.on = on;
        trades(s, 4, -0.5, 0.1);
        expect([s.d.status, s.d.note, s.ap.state.blacklist]).toEqual(['benched', 'Benched: 7 losses in a row', [s.d.id]]);
      }
    }
  });

  it('never raises the risk on anything but 15 profitable trades with the settings of now, in any order of events', () => {
    const rng = new Rng(8);
    const seen = { promoted: 0, demoted: 0 };
    for (let run = 0; run < 300; run++) {
      const s = strategy(rng.next() < 0.5 ? 'probation' : 'active', rng.next() - 0.2);
      /** Trades since the last change of settings or status, kept apart from the autopilot. */
      let own: number[] = [];
      let settings = settingsOf(s.now.on);
      for (let k = 0; k < 120 && s.d.status !== 'benched'; k++) {
        const roll = rng.next();
        if (roll < 0.05) {
          s.now.on = [A, B, C, undefined][Math.floor(rng.next() * 4)];
          const score = rng.next() < 0.3 ? -Infinity : 2;
          if (rng.next() < 0.7) s.ap.sync([], Infinity, [scoreOf([A, B, C][Math.floor(rng.next() * 3)], rng.next() - 0.3, { score })]);
          continue;
        }
        const was = s.d.status;
        const of = settingsOf(s.now.on);
        const before = { ...s.d.live };
        trades(s, 1, rng.next() * 1.2 - 0.35, 0.2);
        const r = s.d.live.sumR - before.sumR;
        if (of !== undefined && of !== settings) own = [];
        if (of !== undefined) {
          settings = of;
          own.push(r);
        }
        const now = s.d.status as Deployment['status'];
        if (was === 'probation' && now === 'active') {
          seen.promoted++;
          expect([run, k, of !== undefined, own.length >= 15, own.reduce((a, b) => a + b, 0) > 0]).toEqual([run, k, true, true, true]);
        }
        if (was === 'active' && now === 'probation') {
          seen.demoted++;
          const current = s.ap.current(s.d);
          const known = of !== undefined && (s.d.basis ? s.d.basis.on : s.d.scoredOn) === s.now.on;
          expect([run, k, known || (current !== null && Number.isFinite(current.score))]).toEqual([run, k, true]);
        }
        if (now !== was) own = [];
      }
      expect(s.d.live.n).toBeGreaterThan(0);
    }
    expect([seen.promoted > 20, seen.demoted > 10]).toEqual([true, true]);
    expect(emptyLive().n).toBe(0);
  });
});

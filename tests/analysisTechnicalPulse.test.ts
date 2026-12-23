import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Candle } from '../src/core/candles';
import { technicalSummary, type TechSummary } from '../src/core/signals';
import { initAnalysis } from '../src/ui/analysis';
import type { App } from '../src/ui/context';
import { drawGauge } from '../src/ui/minicharts';
import { fromCloses } from './helpers';

// Record what the gauge looked like when it was drawn; no canvas is needed.
const draws = vi.hoisted(() => [] as { canvas: unknown; score: number; hidden: boolean }[]);
vi.mock('../src/ui/minicharts', () => ({
  drawGauge: vi.fn((canvas: { hidden: boolean }, score: number) => {
    draws.push({ canvas, score, hidden: canvas.hidden });
  }),
}));

// Invented prices on fixed UTC timestamps (fromCloses defaults). No real data, no network, no host clock.
const RISING = fromCloses(Array.from({ length: 260 }, (_, i) => 1 + i * 0.0005 + Math.sin(i) * 0.0003));
const FALLING = fromCloses(Array.from({ length: 260 }, (_, i) => 2 - i * 0.0005 + Math.sin(i) * 0.0003));
const ONE = fromCloses([150.25]);
const TWO = fromCloses([150.25, 150.25]);

type Listener = (e: unknown) => void;

function fakeElement() {
  const listeners: Record<string, Listener[]> = {};
  return {
    innerHTML: '',
    textContent: '',
    className: '',
    hidden: false,
    value: '',
    listeners,
    addEventListener(type: string, fn: Listener) {
      (listeners[type] ??= []).push(fn);
    },
  };
}

function setup(initial: readonly Candle[]) {
  const ids = ['tech-note', 'tech-verdict', 'gauge', 'tech-counts', 'tech-table', 'sessions', 'str-lb', 'scan-table', 'cor-tf', 'cor-n'];
  const els = new Map(ids.map((id) => [id, fakeElement()]));
  els.get('tech-verdict')!.className = 'verdict';
  vi.stubGlobal('document', { getElementById: (id: string) => els.get(id) ?? null });
  const state = { candles: initial };
  const app = {
    prefs: { symbol: 'EURUSD', tf: 'H1' },
    chartSource: 'live',
    csv: null,
    chartCandles: () => state.candles,
  };
  const { renderTech } = initAnalysis(app as unknown as App);
  const el = (id: string) => els.get(id)!;
  return { app, state, el, renderTech };
}

type Ctx = ReturnType<typeof setup>;

function rows(html: string) {
  return [...html.matchAll(/<tr><td>([^<]*)<\/td><td class="r">([^<]*)<\/td><td class="r ([^"]*)">([^<]*)<\/td><\/tr>/g)].map((m) => ({
    name: m[1],
    value: m[2],
    cls: m[3],
    action: m[4],
  }));
}

function expectCleared(ctx: Ctx, label: string, drawCount: number) {
  expect(ctx.el('tech-note').textContent).toBe(label);
  expect(ctx.el('tech-verdict').textContent).toBe('—');
  expect(ctx.el('tech-verdict').className).toBe('verdict');
  expect(ctx.el('gauge').hidden).toBe(true);
  expect(ctx.el('tech-counts').innerHTML).toBe('');
  expect(ctx.el('tech-table').innerHTML).toBe('');
  expect(draws).toHaveLength(drawCount);
}

function expectPopulated(ctx: Ctx, series: readonly Candle[], label: string): TechSummary {
  const s = technicalSummary(series);
  expect(ctx.el('tech-note').textContent).toBe(label);
  expect(ctx.el('tech-verdict').textContent).toBe(s.verdict);
  const dir = s.verdict.includes('BUY') ? 'buy' : s.verdict.includes('SELL') ? 'sell' : 'neutral';
  expect(ctx.el('tech-verdict').className).toBe('verdict ' + dir);
  expect(ctx.el('gauge').hidden).toBe(false);
  const last = draws[draws.length - 1];
  expect(last.canvas).toBe(ctx.el('gauge'));
  expect(last.hidden).toBe(false);
  expect(last.score).toBe(s.score);
  const counts = ctx.el('tech-counts').innerHTML;
  for (const [title, list] of [['Moving averages', s.movingAverages], ['Oscillators', s.oscillators]] as const) {
    const n = (a: string) => list.filter((x) => x.action === a).length;
    expect(counts).toContain(
      `<div class="mini-h">${title}</div><span class="pos">${n('BUY')} buy</span> · <span class="dim">${n('NEUTRAL')} neutral</span> · <span class="neg">${n('SELL')} sell</span>`,
    );
  }
  const r = rows(ctx.el('tech-table').innerHTML);
  expect(r).toHaveLength(17);
  const all = [...s.movingAverages, ...s.oscillators];
  expect(r.map((x) => x.name)).toEqual(all.map((x) => x.name));
  expect(r.map((x) => x.action)).toEqual(all.map((x) => x.action));
  return s;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(drawGauge).mockClear();
  draws.length = 0;
});

describe('technical pulse with insufficient chart history', () => {
  it('shows a cleared pulse for an initially empty chart', () => {
    const ctx = setup([]);
    ctx.renderTech();
    expectCleared(ctx, 'EUR/USD · H1', 0);
    ctx.renderTech();
    expectCleared(ctx, 'EUR/USD · H1', 0);
    expect(drawGauge).not.toHaveBeenCalled();
  });

  it('clears buy readings on a switch to an empty chart, stays cleared with one candle and recovers with an opposite trend', () => {
    const ctx = setup(RISING);
    ctx.renderTech();
    const up = expectPopulated(ctx, RISING, 'EUR/USD · H1');
    expect(up.score).toBeGreaterThan(0.1);
    expect(ctx.el('tech-verdict').className).toBe('verdict buy');
    expect(draws).toHaveLength(1);

    ctx.app.prefs.symbol = 'USDJPY';
    ctx.app.prefs.tf = 'M15';
    ctx.state.candles = [];
    ctx.renderTech();
    expectCleared(ctx, 'USD/JPY · M15', 1);

    ctx.state.candles = ONE;
    ctx.renderTech();
    expectCleared(ctx, 'USD/JPY · M15', 1);

    ctx.state.candles = FALLING;
    ctx.renderTech();
    const down = expectPopulated(ctx, FALLING, 'USD/JPY · M15');
    expect(down.score).toBeLessThan(-0.1);
    expect(ctx.el('tech-verdict').className).toBe('verdict sell');
    expect(draws).toHaveLength(2);
    expect(draws[1].score).toBe(down.score);
    // Representative current readings: the falling trend puts price below its moving averages.
    const r = rows(ctx.el('tech-table').innerHTML);
    expect(r.slice(0, 10).filter((x) => x.action === 'SELL').length).toBeGreaterThan(5);
    expect(r[0].cls).toBe(r[0].action === 'BUY' ? 'pos' : r[0].action === 'SELL' ? 'neg' : 'dim');
  });

  for (const [name, series, cls] of [
    ['sell', FALLING, 'verdict sell'],
    ['buy', RISING, 'verdict buy'],
  ] as const) {
    it(`clears ${name} readings directly when the chart drops to a single candle`, () => {
      const ctx = setup(series);
      ctx.renderTech();
      expectPopulated(ctx, series, 'EUR/USD · H1');
      expect(ctx.el('tech-verdict').className).toBe(cls);
      expect(ctx.el('tech-counts').innerHTML).not.toBe('');

      ctx.state.candles = ONE;
      ctx.renderTech();
      expectCleared(ctx, 'EUR/USD · H1', 1);
    });
  }

  it('resumes normal rendering at exactly two candles, even when the verdict is neutral', () => {
    const ctx = setup(ONE);
    ctx.app.chartSource = 'csv';
    (ctx.app as { csv: unknown }).csv = { name: 'synthetic.csv' };
    ctx.renderTech();
    expectCleared(ctx, 'synthetic.csv · H1', 0);

    ctx.state.candles = TWO;
    ctx.renderTech();
    const s = expectPopulated(ctx, TWO, 'synthetic.csv · H1');
    expect(s.verdict).toBe('NEUTRAL');
    expect(ctx.el('tech-verdict').className).toBe('verdict neutral');
    expect(draws).toHaveLength(1);
  });
});

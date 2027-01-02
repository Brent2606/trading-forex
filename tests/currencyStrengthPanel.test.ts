import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Candle, Timeframe } from '../src/core/candles';
import { CURRENCIES } from '../src/core/instruments';
import { initAnalysis } from '../src/ui/analysis';
import type { App } from '../src/ui/context';
import { fromCloses } from './helpers';

// Invented hourly closes on fixed UTC timestamps. No real data, no network, no host clock.
const START = Date.UTC(2026, 0, 5);
const STEP = 3_600_000;
const candles = (closes: number[]): Candle[] => fromCloses(closes, START, STEP);

type Listener = (e: unknown) => void;

function fakeElement() {
  const listeners: Record<string, Listener[]> = {};
  return {
    innerHTML: '',
    textContent: '',
    value: '',
    listeners,
    addEventListener(type: string, fn: Listener) {
      (listeners[type] ??= []).push(fn);
    },
  };
}

interface Row {
  ccy: string;
  html: string;
  val: string;
  valClass: string;
  fill: { dir: string; width: string } | null;
}

function setup(lookback: string) {
  const ids = ['sessions', 'str-lb', 'strength', 'scan-table', 'cor-tf', 'cor-n'];
  const els = new Map(ids.map((id) => [id, fakeElement()]));
  els.get('str-lb')!.value = lookback;
  vi.stubGlobal('document', { getElementById: (id: string) => els.get(id) ?? null });
  const fixtures = new Map<string, readonly Candle[]>();
  const app = {
    prefs: { symbol: 'EURUSD', tf: 'H1' },
    market: { series: (symbol: string, tf: Timeframe) => fixtures.get(`${symbol}:${tf}`) ?? [] },
  };
  const { renderStrength } = initAnalysis(app as unknown as App);
  const setH1 = (symbol: string, closes: number[]) => fixtures.set(`${symbol}:H1`, candles(closes));
  const html = () => els.get('strength')!.innerHTML;
  const rows = (): Row[] =>
    [...html().matchAll(/<div class="str"><b>(\w+)<\/b>(.*?)<\/div>/g)].map((m) => {
      const fill = m[2].match(/<span class="fill (\w+)" style="width:([^"]*)"><\/span>/);
      const val = m[2].match(/<span class="val ([^"]*)">(.*?)<\/span>/);
      expect(val, `value span for ${m[1]}`).not.toBeNull();
      return { ccy: m[1], html: m[0], val: val![2], valClass: val![1], fill: fill ? { dir: fill[1], width: fill[2] } : null };
    });
  const row = (ccy: string) => {
    const r = rows().find((x) => x.ccy === ccy);
    expect(r, `row for ${ccy}`).toBeDefined();
    return r!;
  };
  const lbSel = els.get('str-lb')!;
  const changeLookback = (v: string) => {
    lbSel.value = v;
    expect(lbSel.listeners.change).toHaveLength(1);
    lbSel.listeners.change[0]({});
  };
  return { setH1, renderStrength, html, rows, row, changeLookback };
}

function expectCleanMarkup(html: string) {
  expect(html).not.toMatch(/NaN|Infinity/);
  for (const m of html.matchAll(/width:([^"]*)/g)) {
    expect(m[1]).toMatch(/^\d+\.\d%$/);
    expect(Number.isFinite(parseFloat(m[1]))).toBe(true);
  }
}

function expectUnavailable(r: Row) {
  expect(r.fill, `${r.ccy} has no fill`).toBeNull();
  expect(r.html).not.toContain('class="fill');
  expect(r.html).toContain('<span class="track"></span>');
  expect(r.val).toBe('—');
  expect(r.valClass).toBe('dim');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('currency strength panel', () => {
  it('renders every currency as unavailable on an empty history', () => {
    const ctx = setup('24');
    ctx.renderStrength();
    const rows = ctx.rows();
    expect(rows.map((r) => r.ccy)).toEqual([...CURRENCIES]);
    for (const r of rows) expectUnavailable(r);
    expectCleanMarkup(ctx.html());
  });

  it('keeps the 0.05 scale floor when every finite score is tiny', () => {
    const ctx = setup('4');
    ctx.setH1('EURUSD', [1, 1, 1, 1, 1.0002]); // +0.02%
    ctx.renderStrength();
    expect(ctx.row('EUR').val).toBe('+0.02%');
    expect(ctx.row('EUR').fill).toEqual({ dir: 'up', width: '20.0%' });
    expect(ctx.row('USD').val).toBe('-0.02%');
    expect(ctx.row('USD').fill).toEqual({ dir: 'down', width: '20.0%' });
    expectUnavailable(ctx.row('GBP'));
    expectCleanMarkup(ctx.html());
  });

  it('updates values, ranking and fills through 4, 24, 120 and back on one instance', () => {
    const ctx = setup('4');
    ctx.setH1('EURUSD', [1, 1.01, 1.02, 1.03, 1.04]);
    ctx.setH1('EURGBP', [...Array.from({ length: 24 }, () => 1), 1.02]);
    ctx.setH1('AUDNZD', Array.from({ length: 25 }, () => 1.08));

    const at4 = () => {
      expect(ctx.rows().map((r) => r.ccy)).toEqual(['EUR', 'AUD', 'NZD', 'GBP', 'USD', 'JPY', 'CHF', 'CAD']);
      expect(ctx.row('EUR')).toMatchObject({ val: '+3.00%', valClass: 'pos', fill: { dir: 'up', width: '37.5%' } });
      expect(ctx.row('GBP')).toMatchObject({ val: '-2.00%', valClass: 'neg', fill: { dir: 'down', width: '25.0%' } });
      expect(ctx.row('USD')).toMatchObject({ val: '-4.00%', valClass: 'neg', fill: { dir: 'down', width: '50.0%' } });
      for (const c of ['AUD', 'NZD']) {
        expect(ctx.row(c)).toMatchObject({ val: '+0.00%', valClass: 'pos', fill: { dir: 'up', width: '0.0%' } });
      }
      for (const c of ['JPY', 'CHF', 'CAD']) expectUnavailable(ctx.row(c));
      expectCleanMarkup(ctx.html());
    };

    ctx.renderStrength();
    at4();
    const first = ctx.html();

    ctx.changeLookback('24');
    // Unavailable USD follows even the negative GBP score.
    expect(ctx.rows().map((r) => r.ccy)).toEqual(['EUR', 'AUD', 'NZD', 'GBP', 'USD', 'JPY', 'CHF', 'CAD']);
    expect(ctx.row('EUR')).toMatchObject({ val: '+2.00%', valClass: 'pos', fill: { dir: 'up', width: '50.0%' } });
    expect(ctx.row('GBP')).toMatchObject({ val: '-2.00%', valClass: 'neg', fill: { dir: 'down', width: '50.0%' } });
    for (const c of ['AUD', 'NZD']) {
      expect(ctx.row(c)).toMatchObject({ val: '+0.00%', valClass: 'pos', fill: { dir: 'up', width: '0.0%' } });
    }
    for (const c of ['USD', 'JPY', 'CHF', 'CAD']) expectUnavailable(ctx.row(c));
    expectCleanMarkup(ctx.html());

    ctx.changeLookback('120');
    expect(ctx.rows().map((r) => r.ccy)).toEqual([...CURRENCIES]);
    for (const r of ctx.rows()) expectUnavailable(r);
    expectCleanMarkup(ctx.html());

    ctx.changeLookback('4');
    at4();
    expect(ctx.html()).toBe(first);
  });

  it('does not reorder the shared CURRENCIES list', () => {
    const before = [...CURRENCIES];
    const ctx = setup('4');
    ctx.setH1('USDJPY', [100, 100, 100, 100, 110]);
    ctx.renderStrength();
    expect(ctx.rows().map((r) => r.ccy)).toEqual(['USD', 'JPY', 'EUR', 'GBP', 'CHF', 'AUD', 'CAD', 'NZD']);
    expect([...CURRENCIES]).toEqual(before);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBacktest, type BacktestResult } from '../src/core/backtest';
import { parseCsv } from '../src/core/csv';
import { getLang, setLang, tr, type Lang } from '../src/core/i18n';
import { displaySymbol } from '../src/core/instruments';
import { initBacktest } from '../src/ui/backtestPanel';
import type { App, ImportedData } from '../src/ui/context';
import { bar } from './helpers';

// Spy on the real engine so the test can read the trade count and the inputs it received.
vi.mock('../src/core/backtest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/backtest')>();
  return { ...actual, runBacktest: vi.fn(actual.runBacktest) };
});

// Invented prices on fixed UTC timestamps. No real data, no network, no host clock.
const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);
const N = 60;

function ohlc(base: number, i: number) {
  const p = base * (1 + 0.004 * Math.sin(i / 3));
  const w = base * 0.0006;
  return { t: T0 + i * H, o: p, h: p + w, l: p - w, c: p + w / 6 };
}

/** Synthetic CSV text, parsed with the real importer under the given file name. */
function csvFile(name: string, base: number): ImportedData {
  const digits = base > 20 ? 3 : 5;
  const rows = Array.from({ length: N }, (_, i) => {
    const b = ohlc(base, i);
    const ts = new Date(b.t).toISOString().slice(0, 16).replace('T', ' ');
    return [ts, b.o, b.h, b.l, b.c].map((v) => (typeof v === 'number' ? v.toFixed(digits) : v)).join(',');
  });
  const res = parseCsv(['Date,Open,High,Low,Close', ...rows].join('\n'), name);
  expect(res.candles).toHaveLength(N);
  expect(res.skipped).toBe(0);
  return { ...res, name };
}

const CHART_CANDLES = Array.from({ length: N }, (_, i) => {
  const b = ohlc(1.1, i);
  return bar(b.t, b.o, b.h, b.l, b.c);
});

type Listener = (e: unknown) => void;

function fakeElement(value = '', children: Record<string, unknown> = {}) {
  const listeners: Record<string, Listener[]> = {};
  return {
    innerHTML: '',
    textContent: '',
    value,
    checked: true,
    disabled: false,
    dataset: {} as Record<string, string>,
    listeners,
    addEventListener(type: string, fn: Listener) {
      (listeners[type] ??= []).push(fn);
    },
    querySelector: (sel: string): unknown => children[sel] ?? null,
    querySelectorAll: (_sel: string): unknown[] => [],
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
  };
}

/** Bot flag and market metadata as the terminal would see them; the market object is used as given. */
interface Meta {
  bot?: boolean;
  market?: object;
}

function setup(source: 'csv' | 'chart', csv: ImportedData | null, meta: Meta = {}) {
  const values: Record<string, string> = { 'bt-tf': 'H1', 'bt-source': source, 'bt-risk': '1', 'bt-lots': '0.1', 'bt-sl': '2', 'bt-tp': '3', 'bt-trend': '0' };
  const ids = [
    'bt-strategy', 'bt-source', 'bt-params', 'bt-blurb', 'bt-tf', 'bt-form', 'bt-clear-marks', 'bt-file', 'bt-csv-info',
    'bt-risk', 'bt-lots', 'bt-sl', 'bt-tp', 'bt-trend', 'bt-opp', 'bt-long', 'bt-short', 'bt-tiles', 'bt-curve', 'bt-note',
  ];
  // The chart option as index.html defines it.
  const chartOption = { value: 'chart', textContent: 'Chart pair (simulated)', disabled: false, selected: source === 'chart' };
  const els = new Map(
    ids.map((id) => [id, fakeElement(values[id] ?? '', id === 'bt-source' ? { 'option[value="chart"]': chartOption } : {})]),
  );
  vi.stubGlobal('document', { getElementById: (id: string) => els.get(id) ?? null, documentElement: {} });
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));

  const app = {
    chartSource: source === 'csv' ? 'csv' : 'live',
    csv,
    marks: null,
    prefs: { symbol: 'EURUSD', tf: 'H1' },
    // Only USDJPY is quoted, so EURJPY needs the real inverse lookup in convert().
    market: Object.assign(meta.market ?? {}, {
      series: vi.fn(() => CHART_CANDLES),
      mid: vi.fn((s: string) => (s === 'USDJPY' ? 150 : undefined)),
    }),
    engine: { state: { settings: { commissionPerLot: 7, startBalance: 10_000, leverage: 30 } } },
    toast: vi.fn(),
    log: vi.fn(),
    select: vi.fn(),
    showCsvOnChart: vi.fn(),
    ...(meta.bot === undefined ? {} : { bot: meta.bot }),
  };
  initBacktest(app as unknown as App);
  const submit = els.get('bt-form')!.listeners['submit'];
  expect(submit).toHaveLength(1);
  submit[0]({ preventDefault() {} });
  expect(app.toast).not.toHaveBeenCalled();
  expect(runBacktest).toHaveBeenCalledTimes(1);
  const input = vi.mocked(runBacktest).mock.calls[0][0];
  const result = vi.mocked(runBacktest).mock.results[0].value as BacktestResult;
  const lastLog = () => {
    const calls = app.log.mock.calls as unknown as [string, string][];
    expect(calls.length).toBeGreaterThan(0);
    return calls[calls.length - 1];
  };
  /** Submits the same registered form listener again, e.g. after the feed metadata changed. */
  const again = () => {
    const before = vi.mocked(runBacktest).mock.calls.length;
    submit[0]({ preventDefault() {} });
    expect(app.toast).not.toHaveBeenCalled();
    expect(runBacktest).toHaveBeenCalledTimes(before + 1);
    const res = vi.mocked(runBacktest).mock.results[before].value as BacktestResult;
    return { note: els.get('bt-note')!.textContent, log: lastLog(), trades: res.stats.trades, net: res.stats.net };
  };
  return {
    app,
    note: els.get('bt-note')!.textContent,
    input,
    trades: result.stats.trades,
    net: result.stats.net,
    log: lastLog(),
    chartOption,
    source: els.get('bt-source')!,
    tf: els.get('bt-tf')!,
    again,
  };
}

const COMMON = {
  en: {
    has: (trades: number) => [
      `Only ${trades} trades: too few to trust.`,
      "Entries fill at the next bar's open with spread and commission",
      '×ATR past the stop price (slippage) and are assumed hit before targets inside a bar.',
    ],
    sim: 'Simulated prices are a random walk',
    foreign: ['Maar ', 'wisselkoers', 'quotevaluta', 'Gesimuleerde', 'Instappen'],
  },
  nl: {
    has: (trades: number) => [
      `Maar ${trades} trades: te weinig om op te vertrouwen.`,
      'Instappen gebeurt op de open van de volgende candle met spread en commissie',
      '×ATR voorbij de stopprijs gevuld (slippage) en gaan binnen een candle vóór targets.',
    ],
    sim: 'Gesimuleerde koersen zijn een random walk',
    foreign: ['Only ', 'exchange rate', 'quote currency', 'Simulated', 'Entries fill'],
  },
} as const;

const UNKNOWN = { en: 'Pair not recognised from the file name', nl: 'Paar niet herkend uit de bestandsnaam' };
const CONVERTED = { en: 'at the current exchange rate', nl: 'tegen de huidige wisselkoers' };

interface Case {
  file: string;
  base: number;
  spread: number;
  has: Record<Lang, string[]>;
  unknown: boolean;
  converted: boolean;
}

const CASES: Case[] = [
  {
    file: 'sample.csv',
    base: 1.1,
    spread: 1,
    unknown: true,
    converted: false,
    has: {
      en: [`${UNKNOWN.en}: P/L assumes USD as the quote currency.`, 'Spread 1 pip.'],
      nl: [`${UNKNOWN.nl}: voor winst en verlies wordt USD als quotevaluta aangenomen.`, 'Spread 1 pip.'],
    },
  },
  {
    file: 'EURJPY_H1.csv',
    base: 160,
    spread: 1.2,
    unknown: false,
    converted: true,
    has: {
      en: [`P/L converted from JPY ${CONVERTED.en}.`, 'Spread 1.2 pips.'],
      nl: [`Winst en verlies worden omgerekend vanuit JPY ${CONVERTED.nl}.`, 'Spread 1,2 pips.'],
    },
  },
  {
    file: 'EURUSD_H1.csv',
    base: 1.1,
    spread: 0.6,
    unknown: false,
    converted: false,
    has: { en: ['Spread 0.6 pips.'], nl: ['Spread 0,6 pips.'] },
  },
  {
    file: 'USDJPY_H1.csv',
    base: 150,
    spread: 0.8,
    unknown: false,
    converted: false,
    has: { en: ['Spread 0.8 pips.'], nl: ['Spread 0,8 pips.'] },
  },
];

const LANGS: Lang[] = ['en', 'nl'];

afterEach(() => {
  vi.mocked(runBacktest).mockClear();
  vi.unstubAllGlobals();
  setLang('en');
});

describe('backtest result note: CSV assumptions', () => {
  for (const c of CASES) {
    for (const lang of LANGS) {
      it(`${c.file} in ${lang}`, () => {
        expect(getLang()).toBe('en');
        const csv = csvFile(c.file, c.base);
        setLang(lang);
        const { app, note, input, trades } = setup('csv', csv);

        // The note reflects the same inputs the engine received.
        expect(input.candles).toBe(csv.candles);
        expect(input.spreadPips).toBe(c.spread);
        if (c.converted) expect(input.quoteToUsd(160)).toBeCloseTo(1 / 150, 12);
        expect(app.market.series).not.toHaveBeenCalled();

        expect(trades).toBeLessThan(30);
        for (const frag of [...c.has[lang], ...COMMON[lang].has(trades)]) expect(note).toContain(frag);

        expect(note.includes(UNKNOWN[lang])).toBe(c.unknown);
        expect(note.includes(CONVERTED[lang])).toBe(c.converted);
        // Exactly one spread statement, with the right decimal separator and pip form.
        expect(note.match(/Spread \d/g)).toHaveLength(1);
        const other = lang === 'nl' ? String(c.spread) : String(c.spread).replace('.', ',');
        if (other !== String(c.spread)) expect(note).not.toContain(`Spread ${other}`);
        if (c.spread === 1) expect(note).not.toMatch(/Spread 1 pips/);
        else expect(note).not.toMatch(/Spread [\d.,]+ pip\./);

        // No simulated-price warning on CSV runs, and no text from the other language.
        expect(note).not.toContain(COMMON.en.sim);
        expect(note).not.toContain(COMMON.nl.sim);
        expect(note).not.toContain('random walk');
        for (const f of COMMON[lang].foreign) expect(note).not.toContain(f);
      });
    }
  }
});

describe('backtest result note: simulated chart run', () => {
  for (const lang of LANGS) {
    it(`keeps the random-walk warning without CSV assumptions in ${lang}`, () => {
      setLang(lang);
      const { app, note, input, trades } = setup('chart', null);
      expect(app.market.series).toHaveBeenCalledWith('EURUSD', 'H1');
      expect(input.spreadPips).toBe(0.6);

      expect(trades).toBeLessThan(30);
      for (const frag of [COMMON[lang].sim, ...COMMON[lang].has(trades)]) expect(note).toContain(frag);
      expect(note).not.toMatch(/Spread \d/);
      for (const frag of [UNKNOWN.en, UNKNOWN.nl, CONVERTED.en, CONVERTED.nl, 'quote currency', 'quotevaluta']) {
        expect(note).not.toContain(frag);
      }
      for (const f of COMMON[lang].foreign) expect(note).not.toContain(f);
    });
  }
});

// Price-source wording per language. The selector label is translated by the page translator (tr()).
const SRC = {
  en: {
    local: 'simulated local prices',
    botSim: 'simulated prices from the bot',
    broker: 'broker prices from the bot',
    unknown: 'bot chart prices, origin unknown',
  },
  nl: {
    local: 'gesimuleerde lokale koersen',
    botSim: 'gesimuleerde koersen van de bot',
    broker: 'brokerkoersen van de bot',
    unknown: 'grafiekkoersen van de bot, herkomst onbekend',
  },
} as const;
type SrcKind = keyof (typeof SRC)['en'];
const ALL_SRC = [...Object.values(SRC.en), ...Object.values(SRC.nl)];
const PAIR_TF = `${displaySymbol('EURUSD')} H1`;
const SIM_WORDS = /simulat|gesimuleerd|random walk/i;
const EXEC_WORDS = /\blive\b|real money|echt geld|real account|echte rekening|demo account|live account/i;

/** A bot market whose metadata can change between polls, like the remote feed. */
function botFeed(real: unknown, label: unknown) {
  const feed = { real, label, get seed() { return { label: feed.label, source: 'bot' }; } };
  return feed;
}

function expectChartRun(lang: Lang, kind: SrcKind, note: string, log: [string, string], trades: number, net: number) {
  const expected = `${PAIR_TF} (${SRC[lang][kind]})`;
  expect(note).toContain(expected);
  expect(log[0]).toContain(expected);
  expect(log[0]).toMatch(/^Backtest .+: \d+ trades, net /);
  expect(log[1]).toBe(net >= 0 ? 'ok' : 'warn');
  for (const other of ALL_SRC) if (other !== SRC[lang][kind]) {
    expect(note).not.toContain(`(${other})`);
    expect(log[0]).not.toContain(`(${other})`);
  }
  expect(trades).toBeLessThan(30);
  for (const frag of COMMON[lang].has(trades)) expect(note).toContain(frag);
  for (const f of COMMON[lang].foreign) expect(note).not.toContain(f);
  expect(note).not.toMatch(/Spread \d/);
  for (const text of [note, log[0]]) expect(text).not.toMatch(EXEC_WORDS);
  const sim = kind === 'local' || kind === 'botSim';
  if (sim) {
    expect(note).toContain(COMMON[lang].sim);
    expect(note).toContain(tr('Simulated prices are a random walk, so no strategy has a real edge here and costs make most of them lose. Import real broker data (CSV) to test an idea for real.'));
    expect(note.split('random walk')).toHaveLength(2);
    expect(log[0]).not.toMatch(/broker/i);
  } else {
    for (const text of [note, log[0]]) expect(text).not.toMatch(SIM_WORDS);
    expect(note).not.toContain(COMMON.en.sim);
    expect(note).not.toContain(COMMON.nl.sim);
    if (kind === 'unknown') for (const text of [note, log[0]]) expect(text).not.toMatch(/broker/i);
  }
}

describe('backtest chart run: price source', () => {
  for (const lang of LANGS) {
    it(`standalone keeps the simulated selector and note in ${lang}`, () => {
      setLang(lang);
      const r = setup('chart', null, { bot: false, market: botFeed(true, 'Broker') });
      expect(r.chartOption.value).toBe('chart');
      expect(r.chartOption.textContent).toBe('Chart pair (simulated)');
      expect(tr(r.chartOption.textContent)).toBe(lang === 'nl' ? 'Grafiekpaar (gesimuleerd)' : 'Chart pair (simulated)');
      expect(r.source.value).toBe('chart');
      expect(r.app.market.series).toHaveBeenCalledWith('EURUSD', 'H1');
      expectChartRun(lang, 'local', r.note, r.log, r.trades, r.net);
    });

    it(`bot with broker prices shows a neutral selector and broker source in ${lang}`, () => {
      setLang(lang);
      const r = setup('chart', null, { bot: true, market: botFeed(true, 'Demo broker · EUR/USD') });
      expect(r.chartOption.value).toBe('chart');
      expect(r.chartOption.textContent).toBe('Chart pair');
      expect(tr(r.chartOption.textContent)).toBe(lang === 'nl' ? 'Grafiekpaar' : 'Chart pair');
      expect(r.source.value).toBe('chart');
      expect(r.input.spreadPips).toBe(0.6);
      expectChartRun(lang, 'broker', r.note, r.log, r.trades, r.net);
    });

    it(`bot with broker prices keeps the broker source when the label cannot be read in ${lang}`, () => {
      setLang(lang);
      const market = { real: true, get seed(): never { throw new Error('gone'); } };
      const r = setup('chart', null, { bot: true, market });
      expect(r.chartOption.textContent).toBe('Chart pair');
      expectChartRun(lang, 'broker', r.note, r.log, r.trades, r.net);
    });

    it(`bot with its simulator keeps the random-walk warning in ${lang}`, () => {
      setLang(lang);
      const r = setup('chart', null, { bot: true, market: botFeed(false, 'SIM · built-in rates') });
      expect(r.chartOption.textContent).toBe('Chart pair');
      expectChartRun(lang, 'botSim', r.note, r.log, r.trades, r.net);
    });

    it(`bot with missing or inconclusive metadata stays neutral in ${lang}`, () => {
      setLang(lang);
      const cases: object[] = [
        {},
        botFeed(false, 'Demo broker'),
        botFeed(undefined, 'SIM · built-in rates'),
        botFeed('true', 'Broker'),
        botFeed(false, undefined),
        botFeed(1, 'SIM · x'),
        { real: false },
        { real: false, seed: null },
        { real: false, get seed(): never { throw new Error('gone'); } },
      ];
      for (const market of cases) {
        vi.mocked(runBacktest).mockClear();
        const r = setup('chart', null, { bot: true, market });
        expect(r.chartOption.textContent).toBe('Chart pair');
        expectChartRun(lang, 'unknown', r.note, r.log, r.trades, r.net);
      }
    });

    it(`follows feed changes between submissions on one panel in ${lang}`, () => {
      setLang(lang);
      const feed = botFeed(true, 'Demo broker');
      const r = setup('chart', null, { bot: true, market: feed });
      expectChartRun(lang, 'broker', r.note, r.log, r.trades, r.net);

      feed.real = false;
      feed.label = 'SIM · built-in rates';
      const a = r.again();
      expectChartRun(lang, 'botSim', a.note, a.log, a.trades, a.net);
      expect(r.chartOption.textContent).toBe('Chart pair');

      feed.label = 'Demo broker';
      const b = r.again();
      expectChartRun(lang, 'unknown', b.note, b.log, b.trades, b.net);

      feed.real = true;
      const c = r.again();
      expectChartRun(lang, 'broker', c.note, c.log, c.trades, c.net);
      expect(r.app.log).toHaveBeenCalledTimes(4);
      expect(r.chartOption.textContent).toBe('Chart pair');
      expect(r.source.value).toBe('chart');
    });
  }
});

describe('backtest CSV run in bot mode: no chart source', () => {
  for (const c of CASES) {
    for (const lang of LANGS) {
      it(`${c.file} in ${lang}`, () => {
        const csv = csvFile(c.file, c.base);
        setLang(lang);
        const r = setup('csv', csv, { bot: true, market: botFeed(false, 'SIM · built-in rates') });
        expect(r.input.candles).toBe(csv.candles);
        expect(r.input.spreadPips).toBe(c.spread);
        if (c.converted) expect(r.input.quoteToUsd(160)).toBeCloseTo(1 / 150, 12);
        expect(r.app.market.series).not.toHaveBeenCalled();
        expect(r.chartOption.textContent).toBe('Chart pair');
        expect(r.source.value).toBe('csv');

        const desc = `${c.file} (${N} bars)`;
        expect(r.note).toContain(desc);
        expect(r.log[0]).toContain(desc);
        for (const frag of [...c.has[lang], ...COMMON[lang].has(r.trades)]) expect(r.note).toContain(frag);
        expect(r.note.includes(UNKNOWN[lang])).toBe(c.unknown);
        expect(r.note.includes(CONVERTED[lang])).toBe(c.converted);
        expect(r.note.match(/Spread \d/g)).toHaveLength(1);
        for (const text of [r.note, r.log[0]]) {
          expect(text).not.toMatch(SIM_WORDS);
          for (const s of ALL_SRC) expect(text).not.toContain(s);
        }
      });
    }
  }
});

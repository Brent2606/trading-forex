import { afterEach, describe, expect, it, vi } from 'vitest';
import { runBacktest, STRATEGIES, type BacktestResult } from '../src/core/backtest';
import type { CandleRow, MarketDump } from '../src/core/botTypes';
import { parseCsv } from '../src/core/csv';
import { getLang, setLang, tr, type Lang } from '../src/core/i18n';
import { LAB_STOP_SLIP_ATR } from '../src/core/lab';
import type { Quote } from '../src/core/rates';
import { initBacktest } from '../src/ui/backtestPanel';
import type { App, ImportedData } from '../src/ui/context';
import { RemoteMarket } from '../src/ui/remote';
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

function fakeElement(value = '') {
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
    querySelector: (_sel: string): unknown => null,
    querySelectorAll: (_sel: string): unknown[] => [],
    getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
  };
}

interface SetupOptions {
  /** app.bot; left out of the app object when undefined, like the older test doubles. */
  bot?: boolean;
  /** A market to use instead of the default double (for instance a real RemoteMarket). */
  market?: object;
  symbol?: string;
  /** The backtest timeframe (bt-tf). */
  tf?: string;
  /** The timeframe the chart shows (app.prefs.tf). */
  chartTf?: string;
  /** Runs after initBacktest and before the first submission. */
  afterInit?: (panel: Panel) => void;
}

interface Run {
  note: string;
  log: string;
  severity: unknown;
  input: Parameters<typeof runBacktest>[0];
  result: BacktestResult;
  trades: number;
}

type Panel = ReturnType<typeof mount>;

function defaultMarket() {
  // Only USDJPY is quoted, so EURJPY needs the real inverse lookup in convert().
  return { series: vi.fn(() => CHART_CANDLES), mid: vi.fn((s: string) => (s === 'USDJPY' ? 150 : undefined)) };
}

/** Builds the panel on fake elements; submit() runs the registered submit listener once more. */
function mount(source: 'csv' | 'chart', csv: ImportedData | null, opts: SetupOptions = {}) {
  const values: Record<string, string> = { 'bt-tf': opts.tf ?? 'H1', 'bt-source': source, 'bt-risk': '1', 'bt-lots': '0.1', 'bt-sl': '2', 'bt-tp': '3', 'bt-trend': '0' };
  const ids = [
    'bt-strategy', 'bt-source', 'bt-params', 'bt-blurb', 'bt-tf', 'bt-form', 'bt-clear-marks', 'bt-file', 'bt-csv-info',
    'bt-risk', 'bt-lots', 'bt-sl', 'bt-tp', 'bt-trend', 'bt-opp', 'bt-long', 'bt-short', 'bt-tiles', 'bt-curve', 'bt-note',
  ];
  const els = new Map(ids.map((id) => [id, fakeElement(values[id] ?? '')]));
  const chartOpt = fakeElement('chart');
  chartOpt.textContent = 'Chart pair (simulated)';
  const csvOpt = fakeElement('csv');
  csvOpt.textContent = csv ? `Imported: ${csv.name}` : 'Imported CSV';
  csvOpt.disabled = csv === null;
  els.get('bt-source')!.querySelector = (sel: string) =>
    sel === 'option[value="chart"]' ? chartOpt : sel === 'option[value="csv"]' ? csvOpt : null;
  vi.stubGlobal('document', { getElementById: (id: string) => els.get(id) ?? null, documentElement: {} });
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));

  const app = {
    chartSource: source === 'csv' ? 'csv' : 'live',
    csv,
    marks: null,
    prefs: { symbol: opts.symbol ?? 'EURUSD', tf: opts.chartTf ?? 'H1' },
    ...(opts.bot === undefined ? {} : { bot: opts.bot }),
    market: (opts.market ?? defaultMarket()) as ReturnType<typeof defaultMarket>,
    engine: { state: { settings: { commissionPerLot: 7, startBalance: 10_000, leverage: 30 } } },
    toast: vi.fn(),
    log: vi.fn(),
    select: vi.fn(),
    showCsvOnChart: vi.fn(),
  };
  initBacktest(app as unknown as App);
  const submitListeners = els.get('bt-form')!.listeners['submit'];
  expect(submitListeners).toHaveLength(1);

  function submit(): Run {
    const before = vi.mocked(runBacktest).mock.calls.length;
    const logsBefore = app.log.mock.calls.length;
    submitListeners[0]({ preventDefault() {} });
    expect(app.toast).not.toHaveBeenCalled();
    expect(runBacktest).toHaveBeenCalledTimes(before + 1);
    expect(app.log).toHaveBeenCalledTimes(logsBefore + 1);
    const input = vi.mocked(runBacktest).mock.calls[before][0];
    const result = vi.mocked(runBacktest).mock.results[before].value as BacktestResult;
    const [log, severity] = app.log.mock.calls[logsBefore] as unknown as [string, unknown];
    return { note: els.get('bt-note')!.textContent, log, severity, input, result, trades: result.stats.trades };
  }
  const setSource = (v: 'csv' | 'chart') => {
    els.get('bt-source')!.value = v;
  };
  return { app, els, chartOpt, csvOpt, submit, setSource };
}

function setup(source: 'csv' | 'chart', csv: ImportedData | null, opts: SetupOptions = {}) {
  const panel = mount(source, csv, opts);
  opts.afterInit?.(panel);
  const run = panel.submit();
  expect(runBacktest).toHaveBeenCalledTimes(1);
  return { ...panel, ...run, app: panel.app, note: run.note, input: run.input, trades: run.trades };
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

// ---------------------------------------------------------------------------
// Where the chart prices come from: standalone simulator, the bot's simulator or the bot's broker.

type Source = 'local-sim' | 'bot-sim' | 'bot-broker' | 'bot-unknown';

const SRC: Record<Source, Record<Lang, string>> = {
  'local-sim': { en: 'simulated local prices', nl: 'gesimuleerde lokale koersen' },
  'bot-sim': { en: 'bot feed now: simulated prices', nl: 'botfeed nu: gesimuleerde koersen' },
  'bot-broker': { en: 'bot feed now: broker prices', nl: 'botfeed nu: brokerkoersen' },
  'bot-unknown': { en: 'bot chart prices, origin unknown', nl: 'grafiekkoersen van de bot, herkomst onbekend' },
};
const OLDER: Record<Lang, string> = { en: ', older bars may come from another feed', nl: ', oudere candles kunnen van een andere feed komen' };
const SCOPE: Record<Lang, string> = { en: 'For the simulated bars: ', nl: 'Voor de gesimuleerde candles: ' };
const WARN: Record<Lang, string> = {
  en: 'Simulated prices are a random walk, so no strategy has a real edge here and costs make most of them lose. Import real broker data (CSV) to test an idea for real.',
  nl: 'Gesimuleerde koersen zijn een random walk, dus geen enkele strategie heeft hier een echte voorsprong en door de kosten verliezen de meeste. Importeer echte broker-data (CSV) om een idee echt te testen.',
};
const LIVE_CLAIM = /\blive\b|real[- ]money|echt geld|executed|uitgevoerd/i;
const SIM_WORD: Record<Lang, RegExp> = { en: /simulat/i, nl: /gesimuleerd/i };

const count = (text: string, frag: string) => text.split(frag).length - 1;

/** The note's opening and the log's envelope for a description, in the panel's language. */
function heads(lang: Lang, description: string) {
  const name = STRATEGIES[0].name;
  return {
    note: lang === 'nl' ? `${tr(name)} op ${description} · ` : `${name} on ${description} · `,
    log: `Backtest ${name} on ${description}: `,
  };
}

function expectCommon(run: Run, lang: Lang) {
  expect(run.severity).toBe(run.result.stats.net >= 0 ? 'ok' : 'warn');
  expect(run.input.stopSlipAtr).toBe(LAB_STOP_SLIP_ATR);
  expect(run.note).toContain(lang === 'nl' ? `stops worden ${run.input.stopSlipAtr}×ATR voorbij` : `stops fill ${run.input.stopSlipAtr}×ATR past`);
  const frags = COMMON[lang].has(run.trades);
  for (const frag of run.trades < 30 ? frags : frags.slice(1)) expect(run.note).toContain(frag);
  for (const f of COMMON[lang].foreign) expect(run.note).not.toContain(f);
  for (const text of [run.note, run.log]) expect(text).not.toMatch(LIVE_CLAIM);
}

interface ChartExpect {
  source: Source;
  mixed?: boolean;
  pair?: string;
  tf?: string;
}

/** Checks the description in note and log, and the warning that belongs to the source. */
function expectChart(run: Run, lang: Lang, e: ChartExpect) {
  const description = `${e.pair ?? 'EUR/USD'} ${e.tf ?? 'H1'} (${SRC[e.source][lang]})${e.mixed ? OLDER[lang] : ''}`;
  const h = heads(lang, description);
  expect(run.note.startsWith(h.note), run.note).toBe(true);
  expect(run.log.startsWith(h.log), run.log).toBe(true);
  for (const text of [run.note, run.log]) {
    expect(count(text, description)).toBe(1);
    expect(count(text, OLDER.en) + count(text, OLDER.nl)).toBe(e.mixed ? 1 : 0);
    for (const s of Object.keys(SRC) as Source[]) {
      for (const l of LANGS) if (s !== e.source || l !== lang) expect(text).not.toContain(SRC[s][l]);
    }
  }
  const sim = e.source === 'local-sim' || e.source === 'bot-sim';
  expect(count(run.note, WARN[lang])).toBe(sim ? 1 : 0);
  expect(run.note).not.toContain(WARN[lang === 'en' ? 'nl' : 'en']);
  expect(run.note.includes(SCOPE[lang])).toBe(sim && !!e.mixed);
  if (sim) expect(run.note).toContain(`${e.mixed ? `. ${SCOPE[lang]}` : '. '}${WARN[lang]} ${lang === 'nl' ? 'Instappen' : 'Entries'}`);
  else {
    expect(run.note).not.toContain('random walk');
    // No simulated attribution anywhere after the description.
    expect(run.note.slice(h.note.length)).not.toMatch(SIM_WORD[lang]);
    expect(run.log.slice(h.log.length)).not.toMatch(SIM_WORD[lang]);
  }
  expect(run.note).not.toMatch(/Spread \d/);
  expect(run.note).not.toContain('(simulated)');
  expectCommon(run, lang);
}

/** A plain bot market double with the given metadata (getters may throw). */
function botMarket(props: PropertyDescriptorMap) {
  const m = defaultMarket();
  Object.defineProperties(m, props);
  return m;
}
const val = (value: unknown): PropertyDescriptor => ({ value, enumerable: true, writable: true });
const boom = (): PropertyDescriptor => ({
  enumerable: true,
  get() {
    throw new Error('unreadable');
  },
});
const meta = (connected: unknown, real: unknown, label: unknown) => ({
  connected: val(connected),
  real: val(real),
  seed: val({ label, source: 'bot' }),
});

const SOURCE_CASES: { name: string; market: () => object; source: Source }[] = [
  { name: 'simulator feed', market: () => botMarket(meta(true, false, 'SIM · invented walk')), source: 'bot-sim' },
  { name: 'broker feed', market: () => botMarket(meta(true, true, 'Invented Broker · demo')), source: 'bot-broker' },
  { name: 'real true with a SIM label', market: () => botMarket(meta(true, true, 'SIM · invented walk')), source: 'bot-broker' },
  { name: 'real true with a throwing seed', market: () => botMarket({ connected: val(true), real: val(true), seed: boom() }), source: 'bot-broker' },
  { name: 'real true without seed', market: () => botMarket({ connected: val(true), real: val(true) }), source: 'bot-broker' },
  {
    name: 'broker feed on a closed market',
    market: () => botMarket({ ...meta(true, true, 'Invented Broker · demo'), open: val(false), closed: val('Weekend (invented)') }),
    source: 'bot-broker',
  },
  { name: 'simulator feed on a closed market', market: () => botMarket({ ...meta(true, false, 'SIM · invented walk'), open: val(false) }), source: 'bot-sim' },
  { name: 'connected false with broker metadata', market: () => botMarket(meta(false, true, 'Invented Broker · demo')), source: 'bot-unknown' },
  { name: 'connected false with simulator metadata', market: () => botMarket(meta(false, false, 'SIM · invented walk')), source: 'bot-unknown' },
  { name: 'connected missing', market: () => botMarket({ real: val(true), seed: val({ label: 'SIM · x', source: 'bot' }) }), source: 'bot-unknown' },
  { name: 'connected not boolean', market: () => botMarket(meta('yes', true, 'Invented Broker')), source: 'bot-unknown' },
  { name: 'connected unreadable', market: () => botMarket({ connected: boom(), real: val(true) }), source: 'bot-unknown' },
  { name: 'real missing', market: () => botMarket({ connected: val(true), seed: val({ label: 'SIM · x', source: 'bot' }) }), source: 'bot-unknown' },
  { name: 'real as a string', market: () => botMarket(meta(true, 'true', 'Invented Broker')), source: 'bot-unknown' },
  { name: 'real as a number', market: () => botMarket(meta(true, 0, 'SIM · x')), source: 'bot-unknown' },
  {
    name: 'real unreadable',
    market: () => botMarket({ connected: val(true), real: boom(), seed: val({ label: 'SIM · x', source: 'bot' }) }),
    source: 'bot-unknown',
  },
  { name: 'simulation seed unreadable', market: () => botMarket({ connected: val(true), real: val(false), seed: boom() }), source: 'bot-unknown' },
  { name: 'simulation seed missing', market: () => botMarket({ connected: val(true), real: val(false) }), source: 'bot-unknown' },
  { name: 'simulation seed null', market: () => botMarket({ connected: val(true), real: val(false), seed: val(null) }), source: 'bot-unknown' },
  { name: 'label not a string', market: () => botMarket(meta(true, false, 42)), source: 'bot-unknown' },
  { name: 'empty label', market: () => botMarket(meta(true, false, '')), source: 'bot-unknown' },
  { name: 'paused label', market: () => botMarket(meta(true, false, 'PAUSED · SIM · invented')), source: 'bot-unknown' },
  ...['SIM', 'SIM ·', 'SIM·x', 'SIM ·x', 'SIM· x', 'SIM - x', 'sim · x', ' SIM · x', 'SIM  · x', 'SIM : x'].map((label) => ({
    name: `malformed prefix ${JSON.stringify(label)}`,
    market: () => botMarket(meta(true, false, label)),
    source: 'bot-unknown' as Source,
  })),
];

describe('backtest chart run: source of the prices', () => {
  for (const lang of LANGS) {
    it(`standalone keeps the simulated option and simulated local prices in ${lang}`, () => {
      setLang(lang);
      for (const bot of [undefined, false]) {
        vi.mocked(runBacktest).mockClear();
        // Even broker metadata does not count without the bot.
        const r = setup('chart', null, { bot, market: bot === false ? botMarket(meta(true, true, 'Invented Broker')) : undefined });
        expect(r.chartOpt.textContent).toBe('Chart pair (simulated)');
        expect(tr(r.chartOpt.textContent)).toBe(lang === 'nl' ? 'Grafiekpaar (gesimuleerd)' : 'Chart pair (simulated)');
        expect(r.chartOpt.value).toBe('chart');
        expect(r.csvOpt.value).toBe('csv');
        expect(r.csvOpt.disabled).toBe(true);
        expect(r.els.get('bt-source')!.value).toBe('chart');
        expect(r.els.get('bt-tf')!.disabled).toBe(false);
        expectChart(r, lang, { source: 'local-sim' });
        expect(r.app.select).not.toHaveBeenCalled();
      }
    });

    it(`bot mode shows a neutral chart option and keeps values and CSV selection in ${lang}`, () => {
      setLang(lang);
      const csv = csvFile('EURUSD_H1.csv', 1.1);
      const r = setup('csv', csv, { bot: true, market: botMarket(meta(true, true, 'Invented Broker')) });
      expect(r.chartOpt.textContent).toBe('Chart pair');
      expect(tr(r.chartOpt.textContent)).toBe(lang === 'nl' ? 'Grafiekpaar' : 'Chart pair');
      expect(r.chartOpt.value).toBe('chart');
      expect(r.chartOpt.disabled).toBe(false);
      expect(r.csvOpt.value).toBe('csv');
      expect(r.csvOpt.textContent).toBe('Imported: EURUSD_H1.csv');
      expect(r.csvOpt.disabled).toBe(false);
      expect(r.els.get('bt-source')!.value).toBe('csv');
      expect(r.input.candles).toBe(csv.candles);
    });

    for (const c of SOURCE_CASES) {
      it(`${c.name} in ${lang}`, () => {
        setLang(lang);
        const r = setup('chart', null, { bot: true, market: c.market() });
        expect(r.chartOpt.textContent).toBe('Chart pair');
        expect(r.app.market.series).toHaveBeenCalledWith('EURUSD', 'H1');
        expect(r.input.spreadPips).toBe(0.6);
        expectChart(r, lang, { source: c.source });
      });
    }

    it(`repeat submissions and a broker-name change alone add nothing in ${lang}`, () => {
      setLang(lang);
      const market = botMarket(meta(true, true, 'Invented Broker A · demo'));
      const p = mount('chart', null, { bot: true, market });
      expectChart(p.submit(), lang, { source: 'bot-broker' });
      expectChart(p.submit(), lang, { source: 'bot-broker' });
      (market as unknown as { seed: unknown }).seed = { label: 'Invented Broker B · demo', source: 'bot' };
      expectChart(p.submit(), lang, { source: 'bot-broker' });
      const sim = mount('chart', null, { bot: true, market: botMarket(meta(true, false, 'SIM · invented walk')) });
      expectChart(sim.submit(), lang, { source: 'bot-sim' });
      expectChart(sim.submit(), lang, { source: 'bot-sim' });
    });

    for (const mode of ['standalone', 'bot-sim', 'bot-broker'] as const) {
      it(`USDJPY M15 while the chart shows H1 (${mode}) in ${lang}`, () => {
        setLang(lang);
        const market =
          mode === 'standalone' ? undefined : botMarket(meta(true, mode === 'bot-broker', mode === 'bot-broker' ? 'Invented Broker' : 'SIM · invented walk'));
        const r = setup('chart', null, { bot: mode !== 'standalone', market, symbol: 'USDJPY', tf: 'M15', chartTf: 'H1' });
        expect(r.app.market.series).toHaveBeenCalledWith('USDJPY', 'M15');
        expect(r.app.market.series).not.toHaveBeenCalledWith('USDJPY', 'H1');
        expect(r.input.spreadPips).toBe(0.8);
        expect(r.input.quoteToUsd(150)).toBeCloseTo(1 / 150, 12);
        expect(r.input.quoteToUsd(100)).toBeCloseTo(1 / 100, 12);
        expect(r.app.select).toHaveBeenCalledWith('USDJPY', 'M15');
        expectChart(r, lang, { source: mode === 'standalone' ? 'local-sim' : mode, pair: 'USD/JPY', tf: 'M15' });
        expect(r.note).not.toContain('EUR/USD');
        expect(r.note).not.toContain('H1');
        expect(r.log).not.toContain('H1');
      });
    }
  }
});

/** CSV runs: file name and bar count only, whatever the bot's feed. */
function expectCsv(run: Run, lang: Lang, csv: ImportedData, c: Case) {
  const description = `${csv.name} (${csv.candles.length} bars)`;
  const h = heads(lang, description);
  expect(run.note.startsWith(h.note), run.note).toBe(true);
  expect(run.log.startsWith(h.log), run.log).toBe(true);
  expect(run.input.candles).toBe(csv.candles);
  expect(run.input.spreadPips).toBe(c.spread);
  if (c.converted) expect(run.input.quoteToUsd(160)).toBeCloseTo(1 / 150, 12);
  if (c.file.startsWith('USDJPY')) {
    expect(run.input.quoteToUsd(150)).toBeCloseTo(1 / 150, 12);
    expect(run.input.quoteToUsd(120)).toBeCloseTo(1 / 120, 12);
  }
  for (const frag of c.has[lang]) expect(run.note).toContain(frag);
  expect(run.note.includes(UNKNOWN[lang])).toBe(c.unknown);
  expect(run.note.includes(CONVERTED[lang])).toBe(c.converted);
  expect(run.note.match(/Spread \d/g)).toHaveLength(1);
  for (const text of [run.note, run.log]) {
    for (const s of Object.keys(SRC) as Source[]) for (const l of LANGS) expect(text).not.toContain(SRC[s][l]);
    expect(text).not.toContain(OLDER.en);
    expect(text).not.toContain(OLDER.nl);
    expect(text).not.toContain('random walk');
    expect(text).not.toContain(SCOPE.en);
    expect(text).not.toContain(SCOPE.nl);
    expect(text).not.toContain('(simulated)');
    expect(text).not.toContain('EUR/USD H1');
  }
  expectCommon(run, lang);
}

describe('backtest CSV run in bot and standalone modes', () => {
  for (const c of CASES) {
    for (const lang of LANGS) {
      for (const mode of ['standalone', 'bot-sim', 'bot-broker', 'bot-unknown'] as const) {
        it(`${c.file} (${mode}) in ${lang}`, () => {
          const csv = csvFile(c.file, c.base);
          setLang(lang);
          const market =
            mode === 'standalone'
              ? undefined
              : botMarket(meta(mode !== 'bot-unknown', mode === 'bot-broker', mode === 'bot-broker' ? 'Invented Broker' : 'SIM · invented walk'));
          const r = setup('csv', csv, { bot: mode !== 'standalone', market });
          expect(r.app.market.series).not.toHaveBeenCalled();
          expect(r.chartOpt.textContent).toBe(mode === 'standalone' ? 'Chart pair (simulated)' : 'Chart pair');
          expectCsv(r, lang, csv, c);
        });
      }
    }
  }
});

// ---------------------------------------------------------------------------
// The bot switches feeds while the page stays open: RemoteMarket keeps the loaded candles and
// extends them with ticks of the new feed, so older bars can come from the other feed.

type Feed = 'sim' | 'broker';
const FEEDS: Record<Feed, { base: number; real: boolean; label: string; source: Source }> = {
  sim: { base: 1.1, real: false, label: 'SIM · invented test walk', source: 'bot-sim' },
  broker: { base: 1.3, real: true, label: 'Invented Broker · demo feed', source: 'bot-broker' },
};
const otherFeed = (f: Feed): Feed => (f === 'sim' ? 'broker' : 'sim');

const rowsFor = (base: number): CandleRow[] =>
  Array.from({ length: N }, (_, i) => {
    const b = ohlc(base, i);
    return [b.t, b.o, b.h, b.l, b.c, 1];
  });

function quoteAt(bid: number, t: number): Quote {
  return { symbol: 'EURUSD', bid, ask: bid + 0.00006, mid: bid + 0.00003, spread: 0.6, t };
}

function dumpFor(feed: Feed, override: Partial<MarketDump> = {}): MarketDump {
  const f = FEEDS[feed];
  return {
    time: T0 + N * H - 1,
    label: f.label,
    real: f.real,
    open: true,
    closed: null,
    quotes: [quoteAt(f.base, T0 + N * H - 1)],
    candles: { EURUSD: { H1: rowsFor(f.base), M1: [] } },
    ...override,
  };
}

/** A live poll of `feed` with one new bid at `t`. */
function tick(market: RemoteMarket, feed: Feed, t: number, bid = FEEDS[feed].base + 0.0012) {
  const f = FEEDS[feed];
  market.apply({ time: t, label: f.label, real: f.real, open: true, closed: null, quotes: [quoteAt(bid, t)] });
  return bid;
}

/** The bot pauses its feed: no feed label, real false, no quotes. */
function pause(market: RemoteMarket, t: number) {
  market.apply({ time: t, label: 'PAUSED · invented', real: false, open: false, closed: 'Feed paused (invented)', quotes: [] });
}

const firstOpen = (feed: Feed) => rowsFor(FEEDS[feed].base)[0][1];

describe('backtest chart run: another feed behind an open page', () => {
  for (const lang of LANGS) {
    for (const from of ['sim', 'broker'] as Feed[]) {
      const to = otherFeed(from);
      const tag = `${from}→${to} in ${lang}`;

      it(`names the feed of now and warns about older bars after a switch, ${tag}`, () => {
        setLang(lang);
        const market = new RemoteMarket(dumpFor(from));
        const p = mount('chart', null, { bot: true, market });
        expect(p.chartOpt.textContent).toBe('Chart pair');

        const r1 = p.submit();
        expect(r1.input.candles).toHaveLength(N);
        expectChart(r1, lang, { source: FEEDS[from].source });

        const bid = tick(market, to, T0 + N * H);
        const r2 = p.submit();
        expect(r2.input.candles).toHaveLength(N + 1);
        expect(r2.input.candles[0].o).toBe(firstOpen(from));
        expect(r2.input.candles[N].c).toBe(bid);
        expectChart(r2, lang, { source: FEEDS[to].source, mixed: true });

        // Switching back keeps the addition.
        const back = tick(market, from, T0 + (N + 1) * H);
        const r3 = p.submit();
        expect(r3.input.candles).toHaveLength(N + 2);
        expect(r3.input.candles[0].o).toBe(firstOpen(from));
        expect(r3.input.candles[N + 1].c).toBe(back);
        expectChart(r3, lang, { source: FEEDS[from].source, mixed: true });

        // A later pause, a lost connection and a closed market keep it too.
        pause(market, T0 + (N + 1) * H + 60_000);
        expectChart(p.submit(), lang, { source: 'bot-unknown', mixed: true });
        tick(market, to, T0 + (N + 1) * H + 120_000);
        market.connected = false;
        expectChart(p.submit(), lang, { source: 'bot-unknown', mixed: true });
        market.connected = true;
        market.apply({ ...dumpFor(from, { quotes: [], open: false, closed: 'Market closed (invented)' }), time: T0 + (N + 2) * H });
        expect(market.isOpen()).toBe(false);
        expectChart(p.submit(), lang, { source: FEEDS[from].source, mixed: true });
      });

      it(`a pause alone adds nothing, a genuine change afterwards does, ${tag}`, () => {
        setLang(lang);
        const market = new RemoteMarket(dumpFor(from));
        const p = mount('chart', null, { bot: true, market });
        expectChart(p.submit(), lang, { source: FEEDS[from].source });
        pause(market, T0 + N * H);
        expect(market.real).toBe(false);
        const paused = p.submit();
        expect(paused.input.candles).toHaveLength(N);
        expectChart(paused, lang, { source: 'bot-unknown' });
        tick(market, from, T0 + N * H + 60_000);
        expectChart(p.submit(), lang, { source: FEEDS[from].source });
        tick(market, to, T0 + (N + 1) * H);
        expectChart(p.submit(), lang, { source: FEEDS[to].source, mixed: true });
        pause(market, T0 + (N + 1) * H + 60_000);
        expectChart(p.submit(), lang, { source: 'bot-unknown', mixed: true });
      });

      it(`a switch before the first run, ${tag}`, () => {
        setLang(lang);
        const market = new RemoteMarket(dumpFor(from));
        let bid = 0;
        const r = setup('chart', null, { bot: true, market, afterInit: () => (bid = tick(market, to, T0 + N * H)) });
        expect(r.input.candles).toHaveLength(N + 1);
        expect(r.input.candles[0].o).toBe(firstOpen(from));
        expect(r.input.candles[N].c).toBe(bid);
        expectChart(r, lang, { source: FEEDS[to].source, mixed: true });
      });

      it(`a CSV run as the only submission between two switches, ${tag}`, () => {
        setLang(lang);
        const c = CASES.find((x) => x.file === 'EURUSD_H1.csv')!;
        const csv = csvFile(c.file, c.base);
        const market = new RemoteMarket(dumpFor(from));
        const p = mount('chart', null, { bot: true, market });
        expectChart(p.submit(), lang, { source: FEEDS[from].source });
        tick(market, to, T0 + N * H);
        p.app.csv = csv;
        p.setSource('csv');
        expectCsv(p.submit(), lang, csv, c);
        tick(market, from, T0 + (N + 1) * H);
        p.setSource('chart');
        const r = p.submit();
        expect(r.input.candles).toHaveLength(N + 2);
        expectChart(r, lang, { source: FEEDS[from].source, mixed: true });
        p.setSource('csv');
        expectCsv(p.submit(), lang, csv, c);
      });

      it(`unknown metadata at the start sets nothing, the first confirmed feed does, ${tag}`, () => {
        setLang(lang);
        // Opened while paused, then disconnected with stale metadata of the other feed.
        const market = new RemoteMarket(dumpFor(from, { label: 'PAUSED · invented', real: false, quotes: [] }));
        const p = mount('chart', null, { bot: true, market });
        expectChart(p.submit(), lang, { source: 'bot-unknown' });
        market.apply({ ...dumpFor(to), time: T0 + N * H - 1 });
        market.connected = false;
        expectChart(p.submit(), lang, { source: 'bot-unknown' });
        market.connected = true;
        tick(market, from, T0 + N * H);
        expectChart(p.submit(), lang, { source: FEEDS[from].source });
        tick(market, to, T0 + (N + 1) * H);
        expectChart(p.submit(), lang, { source: FEEDS[to].source, mixed: true });
      });

      it(`lost contact and reconnection to the same and then the other feed, ${tag}`, () => {
        setLang(lang);
        const market = new RemoteMarket(dumpFor(from));
        const p = mount('chart', null, { bot: true, market });
        expectChart(p.submit(), lang, { source: FEEDS[from].source });
        market.connected = false;
        expectChart(p.submit(), lang, { source: 'bot-unknown' });
        market.connected = true;
        tick(market, from, T0 + N * H);
        expectChart(p.submit(), lang, { source: FEEDS[from].source });
        market.connected = false;
        expectChart(p.submit(), lang, { source: 'bot-unknown' });
        tick(market, to, T0 + (N + 1) * H);
        market.connected = true;
        const r = p.submit();
        expect(r.input.candles).toHaveLength(N + 2);
        expect(r.input.candles[0].o).toBe(firstOpen(from));
        expectChart(r, lang, { source: FEEDS[to].source, mixed: true });
        market.connected = false;
        expectChart(p.submit(), lang, { source: 'bot-unknown', mixed: true });
      });
    }
  }
});

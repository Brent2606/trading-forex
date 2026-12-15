import { afterEach, describe, expect, it, vi } from 'vitest';
import { initBacktest } from '../src/ui/backtestPanel';
import type { App, BacktestMarks, ImportedData } from '../src/ui/context';

// Synthetic OHLC data only (fixed UTC timestamps, made-up prices). No real price files.
const CSV_A = [
  'time,open,high,low,close',
  '2024-01-02 00:00,1.1000,1.1010,1.0990,1.1005',
  '2024-01-02 01:00,1.1005,1.1020,1.1000,1.1015',
  '2024-01-02 02:00,1.1015,1.1030,1.1010,1.1025',
].join('\n');

// Same timestamps as CSV_A, clearly different prices.
const CSV_B = [
  'time,open,high,low,close',
  '2024-01-02 00:00,1.2000,1.2010,1.1990,1.2005',
  '2024-01-02 01:00,1.2005,1.2020,1.2000,1.2015',
  '2024-01-02 02:00,1.2015,1.2030,1.2010,1.2025',
].join('\n');

// Same timestamps as CSV_A, JPY-level prices for a different pair.
const CSV_JPY = [
  'time,open,high,low,close',
  '2024-01-02 00:00,160.00,160.50,159.50,160.20',
  '2024-01-02 01:00,160.20,160.80,160.00,160.60',
  '2024-01-02 02:00,160.60,161.00,160.40,160.90',
].join('\n');

const CSV_BAD = ['time,open,high,low,close', 'not-a-date,x,y,z,w'].join('\n');

interface FakeFile {
  name: string;
  size: number;
  text: string;
  failRead?: boolean;
}

class FakeFileReader {
  result: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsText(file: FakeFile): void {
    if (file.failRead) {
      this.onerror?.();
      return;
    }
    this.result = file.text;
    this.onload?.();
  }
}

type Listener = (e: unknown) => void;

function fakeElement() {
  const listeners: Record<string, Listener[]> = {};
  const el = {
    innerHTML: '',
    textContent: '',
    value: '',
    disabled: false,
    dataset: {} as Record<string, string>,
    listeners,
    addEventListener(type: string, fn: Listener) {
      (listeners[type] ??= []).push(fn);
    },
    querySelector: (_sel: string): unknown => null,
    querySelectorAll: (_sel: string): unknown[] => [],
  };
  return el;
}

interface Observation {
  csv: ImportedData | null;
  marks: BacktestMarks | null;
}

function setup(chartSource: 'live' | 'csv' = 'csv') {
  const ids = ['bt-strategy', 'bt-source', 'bt-params', 'bt-blurb', 'bt-tf', 'bt-form', 'bt-clear-marks', 'bt-file', 'bt-csv-info'];
  const els = new Map(ids.map((id) => [id, fakeElement()]));
  const csvOption = { disabled: true, textContent: 'CSV' };
  const src = els.get('bt-source')!;
  src.value = 'chart';
  src.querySelector = (sel: string) => (sel === 'option[value="csv"]' ? csvOption : null);

  vi.stubGlobal('document', {
    getElementById: (id: string) => els.get(id) ?? null,
  });
  vi.stubGlobal('FileReader', FakeFileReader);

  const shown: Observation[] = [];
  const toasts: { title: string; msg: string; kind: string }[] = [];
  const app = {
    chartSource,
    csv: null as ImportedData | null,
    marks: null as BacktestMarks | null,
    prefs: { symbol: 'EURUSD', tf: 'H1' },
    showCsvOnChart: vi.fn(() => {
      shown.push({ csv: app.csv, marks: app.marks });
    }),
    toast: vi.fn((title: string, msg: string, kind: string) => {
      toasts.push({ title, msg, kind });
    }),
  };
  initBacktest(app as unknown as App);

  const changeListeners = els.get('bt-file')!.listeners['change'] ?? [];
  expect(changeListeners).toHaveLength(1);

  function importFile(file: FakeFile) {
    const input = { files: [file], value: 'C:\\fakepath\\' + file.name };
    changeListeners[0]({ target: input });
    return input;
  }

  function reset() {
    shown.length = 0;
    toasts.length = 0;
    app.showCsvOnChart.mockClear();
    app.toast.mockClear();
  }

  return { app, els, csvOption, shown, toasts, importFile, reset };
}

const file = (name: string, text: string, failRead = false): FakeFile => ({ name, size: text.length, text, failRead });

function csvMarksFor(csv: ImportedData): BacktestMarks {
  const c = csv.candles;
  return {
    key: 'csv',
    markers: [
      { t: c[0].t, price: c[0].l, dir: 'up', color: '#00f0b5' },
      { t: c[2].t, price: c[2].h, dir: 'down', color: '#ffc23d' },
    ],
  };
}

/** Imports the first dataset and seeds CSV markers on its candles. */
function withFirstImport(chartSource: 'live' | 'csv' = 'csv') {
  const ctx = setup(chartSource);
  ctx.importFile(file('EURUSD_H1.csv', CSV_A));
  expect(ctx.app.showCsvOnChart).toHaveBeenCalledTimes(1);
  const firstCsv = ctx.app.csv!;
  expect(firstCsv.candles[0].o).toBe(1.1);
  const firstMarks = csvMarksFor(firstCsv);
  ctx.app.marks = firstMarks;
  ctx.reset();
  return { ...ctx, firstCsv, firstMarks };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CSV import clears stale CSV backtest markers', () => {
  it('replacing with a different file shows the new candles without the old CSV markers', () => {
    const { app, shown, toasts, importFile, firstCsv } = withFirstImport();
    const input = importFile(file('EURUSD_H1_other.csv', CSV_B));

    expect(app.showCsvOnChart).toHaveBeenCalledTimes(1);
    expect(shown).toHaveLength(1);
    expect(shown[0].csv).not.toBe(firstCsv);
    expect(shown[0].csv!.name).toBe('EURUSD_H1_other.csv');
    expect(shown[0].csv!.candles.map((c) => c.o)).toEqual([1.2, 1.2005, 1.2015]);
    expect(shown[0].marks).toBeNull();
    expect(app.csv).toBe(shown[0].csv);
    expect(app.marks).toBeNull();
    expect(toasts.map((t) => t.kind)).toEqual(['ok']);
    expect(input.value).toBe('');
  });

  it('re-importing the same file name with changed candles clears the old CSV markers', () => {
    const { app, shown, importFile, firstCsv } = withFirstImport();
    importFile(file('EURUSD_H1.csv', CSV_B));

    expect(shown).toHaveLength(1);
    expect(shown[0].csv!.name).toBe(firstCsv.name);
    expect(shown[0].csv).not.toBe(firstCsv);
    expect(shown[0].csv!.candles.map((c) => c.c)).toEqual([1.2005, 1.2015, 1.2025]);
    expect(shown[0].marks).toBeNull();
    expect(app.marks).toBeNull();
  });

  it('overlapping timestamps from a different pair do not inherit the old CSV markers', () => {
    const { app, shown, importFile, firstCsv, firstMarks } = withFirstImport('live');
    importFile(file('USDJPY_H1.csv', CSV_JPY));

    expect(shown).toHaveLength(1);
    const next = shown[0].csv!;
    // The replacement candles share every timestamp the old markers point at.
    expect(next.candles.map((c) => c.t)).toEqual(firstCsv.candles.map((c) => c.t));
    for (const m of firstMarks.markers) expect(next.candles.some((c) => c.t === m.t)).toBe(true);
    expect(next.symbol).toBe('USDJPY');
    expect(next.symbol).not.toBe(firstCsv.symbol);
    expect(next.candles[0].o).toBe(160);
    expect(shown[0].marks).toBeNull();
    expect(app.csv).toBe(next);
    expect(app.marks).toBeNull();
  });

  it('a malformed CSV keeps the previous dataset and markers and does not show a chart', () => {
    const { app, toasts, importFile, firstCsv, firstMarks } = withFirstImport();
    const csvSnapshot = structuredClone(firstCsv);
    const marksSnapshot = structuredClone(firstMarks);
    const input = importFile(file('EURUSD_H1_broken.csv', CSV_BAD));

    expect(app.showCsvOnChart).not.toHaveBeenCalled();
    expect(app.csv).toBe(firstCsv);
    expect(app.marks).toBe(firstMarks);
    expect(app.csv).toEqual(csvSnapshot);
    expect(app.marks).toEqual(marksSnapshot);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].title).toBe('Import failed');
    expect(toasts[0].kind).toBe('err');
    expect(input.value).toBe('');
  });

  it('a file read error keeps the previous dataset and markers and does not show a chart', () => {
    const { app, toasts, importFile, firstCsv, firstMarks } = withFirstImport();
    const csvSnapshot = structuredClone(firstCsv);
    const marksSnapshot = structuredClone(firstMarks);
    importFile(file('EURUSD_H1_other.csv', CSV_B, true));

    expect(app.showCsvOnChart).not.toHaveBeenCalled();
    expect(app.csv).toBe(firstCsv);
    expect(app.marks).toBe(firstMarks);
    expect(app.csv).toEqual(csvSnapshot);
    expect(app.marks).toEqual(marksSnapshot);
    expect(toasts).toEqual([{ title: 'Import', msg: 'Could not read the file', kind: 'err' }]);
  });

  it('a successful import keeps non-CSV markers and shows the new dataset', () => {
    const { app, shown, importFile, firstCsv } = withFirstImport();
    const liveMarks: BacktestMarks = {
      key: 'live:EURUSD:H1',
      markers: [{ t: firstCsv.candles[1].t, price: 1.1, dir: 'up', color: '#00f0b5' }],
    };
    const liveSnapshot = structuredClone(liveMarks);
    app.marks = liveMarks;
    importFile(file('GBPUSD_H1.csv', CSV_B));

    expect(shown).toHaveLength(1);
    expect(shown[0].csv!.name).toBe('GBPUSD_H1.csv');
    expect(shown[0].csv!.candles[0].o).toBe(1.2);
    expect(shown[0].marks).toBe(liveMarks);
    expect(app.marks).toBe(liveMarks);
    expect(app.marks).toEqual(liveSnapshot);
    expect(app.csv).toBe(shown[0].csv);
  });

  it('a successful import with no markers leaves markers null', () => {
    const { app, shown, importFile } = withFirstImport();
    app.marks = null;
    importFile(file('EURUSD_H1_other.csv', CSV_B));

    expect(shown).toHaveLength(1);
    expect(shown[0].marks).toBeNull();
    expect(app.marks).toBeNull();
  });
});

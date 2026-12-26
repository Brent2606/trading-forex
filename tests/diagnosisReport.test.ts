import { describe, expect, it } from 'vitest';
import { analyse, type Analysis, type Trade } from '../src/diagnosis/analyse';
import { fixed, renderDiagnosis } from '../src/diagnosis/report';

/** Synthetic trades at fixed UTC times only. */

const DAY = 86_400_000;
/** Monday 2025-01-06 10:00 UTC. */
const BASE = Date.UTC(2025, 0, 6, 10);

function two(b1: number, b2: number, a1: number, a2: number, symbol = 'EURUSD'): Trade[] {
  const out: Trade[] = [];
  for (const [d, b, a] of [[0, b1, a1], [1, b2, a2]]) {
    for (let k = 0; k < 15; k++) out.push({ time: BASE + d * DAY + k * 60_000, symbol, segment: 'test', rBefore: b, rAfter: a, regime: d === 0 ? 'trend-up' : null });
  }
  return out;
}
const run = (trades: Trade[], targetR = 2, tries = 1, checksFailed = false): Analysis => analyse({ tries, targetR, checksFailed, trades });
const line = (text: string, start: string) => text.split('\n').find((l) => l.startsWith(start));

describe('fixed', () => {
  it('gives exactly the requested decimals without exponent or negative zero', () => {
    expect(fixed(1e21, 2)).toBe('1000000000000000000000.00');
    expect(fixed(1e21, 0)).toBe('1000000000000000000000');
    const big = fixed(-1e300, 3);
    expect(big).toMatch(/^-1\d{300}\.000$/);
    expect(big).not.toMatch(/e/i);
    expect(fixed(-0.00001, 4)).toBe('0.0000');
    expect(fixed(-0, 2)).toBe('0.00');
    expect(fixed(-0.00005, 4)).toBe('-0.0001');
    expect(fixed(0, 0)).toBe('0');
    expect(fixed(2.5, 0)).toBe('3');
    expect(fixed(-2.4, 0)).toBe('-2');
    expect(fixed(-0.4, 0)).toBe('0');
    expect(fixed(1 / 3, 20)).toMatch(/^0\.\d{20}$/);
    expect(fixed(1e-7, 20)).toBe('0.00000010000000000000');
    expect(fixed(5e-324, 20)).toBe('0.00000000000000000000');
    expect(fixed(-5e-324, 20)).toBe('0.00000000000000000000');
    expect(fixed(Number.MAX_VALUE, 1)).toMatch(/^1797\d{305}\.0$/);
    expect(fixed(123.456, 1)).toBe('123.5');
  });

  it('has the right number of decimals for every precision 0..20', () => {
    for (const x of [0, -0, 1, -1, 0.5, -123.456789, 1e-12, 9.999999e20, 1e21, -3.7e25, 1e300]) {
      for (let d = 0; d <= 20; d++) {
        const s = fixed(x, d);
        expect(s).not.toMatch(/e/i);
        if (d === 0) expect(s).not.toContain('.');
        else expect(s.split('.')[1]).toHaveLength(d);
        expect(s).toMatch(/^-?\d+(\.\d+)?$/);
      }
    }
  });
});

describe('renderDiagnosis', () => {
  it('lists the verdict, reasons, border and summary in order with their precisions', () => {
    // Primary reason 5 with reason 4 as the border reason.
    const a = run(two(3, 1, 2.7, 0.7), 3, 7);
    const text = renderDiagnosis(a);
    const lines = text.split('\n');
    expect(lines[0]).toBe('# Failure analysis');
    expect(line(text, '- verdict:')).toBe('- verdict: failed');
    expect(line(text, '- primary reason:')).toBe('- primary reason: Signal smaller than the costs (signal-below-costs)');
    expect(line(text, '- secondary reason:')).toBe('- secondary reason: No signal before costs (no-signal-before-costs)');
    expect(line(text, '- border:')).toBe('- border: yes');
    expect(line(text, '- target (R):')).toBe('- target (R): 3.0000');
    expect(line(text, '- checks:')).toBe('- checks: passed');
    expect(line(text, '- test trades:')).toBe('- test trades: 30');
    expect(line(text, '- selection trades:')).toBe('- selection trades: 0');
    expect(line(text, '- test mean before costs (R):')).toBe('- test mean before costs (R): 2.0000');
    expect(line(text, '- test t before costs:')).toBe('- test t before costs: 2.00');
    expect(line(text, '- test mean after costs (R):')).toBe('- test mean after costs (R): 1.7000');
    expect(line(text, '- test t after costs:')).toBe('- test t after costs: 1.70');
    expect(line(text, '- selection t after costs:')).toBe('- selection t after costs: –');
    expect(line(text, '- luck bar:')).toBe(`- luck bar: ${Math.sqrt(2 * Math.log(7)).toFixed(2)}`);
    expect(line(text, '- minimum detectable R:')).toBe('- minimum detectable R: 2.8000');
    expect(line(text, '- second-half mean after costs (R):')).toBe('- second-half mean after costs (R): 0.7000');
    const order = ['# Failure analysis', '- verdict:', '- primary reason:', '- secondary reason:', '- border:', '- target excluded:', '- target (R):', '- checks:', '- test trades:', '- selection trades:', '- test mean before', '- test t before', '- test mean after', '- test t after', '- selection t after', '- luck bar', '- minimum detectable', '- second-half', '## Where it lost', '### By year', '### By symbol', '### By regime', '### By session'];
    const at = order.map((p) => lines.findIndex((l) => l.startsWith(p)));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
  });

  it('shows whether the target is excluded directly after the border line', () => {
    // 30 trades on 25 days, mean 0 and SE 0.5: a target of 100 is excluded; two days never exclude it.
    const days = Array.from({ length: 30 }, (_, i) => Math.min(i, 24));
    const r30 = days.map((_, i) => (i >= 24 ? 0 : i % 2 === 0 ? 3 : -3));
    const spread = r30.map((x, i): Trade => ({ time: BASE + days[i] * DAY + i * 60_000, symbol: 'EURUSD', segment: 'test', rBefore: x, rAfter: x, regime: null }));
    for (const [a, want, border] of [[run(spread, 100), 'yes', 'no'], [run(two(3, 1, 2.7, 0.7), 3), 'no', 'yes']] as const) {
      expect(a.targetExcluded).toBe(want === 'yes');
      const lines = renderDiagnosis(a).split('\n');
      const i = lines.indexOf(`- border: ${border}`);
      expect(i).toBeGreaterThan(0);
      expect(lines.slice(i + 1, i + 3)).toEqual([`- target excluded: ${want}`, '']);
    }
  });

  it('shows the primary reason alone, no border, failed checks and a numeric selection t', () => {
    const sel: Trade[] = [
      { time: BASE + 50 * DAY, symbol: 'EURUSD', segment: 'selection', rBefore: 0, rAfter: 2, regime: null },
      { time: BASE + 51 * DAY, symbol: 'EURUSD', segment: 'selection', rBefore: 0, rAfter: 0, regime: null },
    ];
    const text = renderDiagnosis(run([...two(3, 1, 3, 1), ...sel], 2, 2, true));
    expect(line(text, '- primary reason:')).toBe('- primary reason: Measurement or calculation error (measurement-error)');
    expect(line(text, '- secondary reason:')).toBeUndefined();
    expect(line(text, '- border:')).toBe('- border: no');
    expect(line(text, '- checks:')).toBe('- checks: failed');
    expect(line(text, '- selection trades:')).toBe('- selection trades: 2');
    expect(line(text, '- selection t after costs:')).toBe('- selection t after costs: 1.00');
    expect(line(text, '- luck bar:')).toBe('- luck bar: 1.18');
  });

  it('shows a pass with dashes for its reason', () => {
    const text = renderDiagnosis(run(two(3, 1, 3, 1)));
    expect(line(text, '- verdict:')).toBe('- verdict: passed');
    expect(line(text, '- primary reason:')).toBe('- primary reason: –');
    expect(line(text, '- border:')).toBe('- border: no');
  });

  it('renders the four tables with their columns and precisions', () => {
    const trades: Trade[] = [
      { time: Date.UTC(2024, 2, 1, 3), symbol: 'EURUSD', segment: 'test', rBefore: 1, rAfter: 0.5, regime: 'trend-up' },
      { time: Date.UTC(2024, 2, 1, 8), symbol: 'GBPUSD', segment: 'test', rBefore: -1, rAfter: -1.5, regime: null },
      { time: Date.UTC(2025, 5, 2, 13), symbol: 'EURUSD', segment: 'test', rBefore: 0.5, rAfter: -0.5, regime: 'unknown' },
      { time: Date.UTC(2025, 5, 2, 18), symbol: 'USDJPY', segment: 'test', rBefore: 0, rAfter: -1, regime: 'range' },
    ];
    const text = renderDiagnosis(run(trades));
    const header = (name: string) => `| ${name} | Trades | Mean before (R) | Mean after (R) | Mean cost (R) | Sum after (R) | Share of the loss |`;
    expect(text).toContain(`## Where it lost\n\n### By year (UTC)\n\n${header('Year')}\n| --- | --- | --- | --- | --- | --- | --- |\n| 2024 | 2 | 0.0000 | -0.5000 | 0.5000 | -1.0000 | 40.0% |\n| 2025 | 2 | 0.2500 | -0.7500 | 1.0000 | -1.5000 | 60.0% |\n`);
    expect(text).toContain(`### By symbol\n\n${header('Symbol')}\n| --- | --- | --- | --- | --- | --- | --- |\n| GBPUSD | 1 | -1.0000 | -1.5000 | 0.5000 | -1.5000 | 60.0% |\n| USDJPY | 1 | 0.0000 | -1.0000 | 1.0000 | -1.0000 | 40.0% |\n| EURUSD | 2 | 0.7500 | 0.0000 | 0.7500 | 0.0000 | – |\n`);
    expect(text).toContain(`### By regime\n\n${header('Regime')}\n| --- | --- | --- | --- | --- | --- | --- |\n| unknown | 2 | -0.2500 | -1.0000 | 0.7500 | -2.0000 | 66.7% |\n| range | 1 | 0.0000 | -1.0000 | 1.0000 | -1.0000 | 33.3% |\n| trend-up | 1 | 1.0000 | 0.5000 | 0.5000 | 0.5000 | – |\n`);
    expect(text).toContain(`### By session (UTC)\n\n${header('Session')}\n| --- | --- | --- | --- | --- | --- | --- |\n| Asia | 1 | 1.0000 | 0.5000 | 0.5000 | 0.5000 | – |\n| London | 1 | -1.0000 | -1.5000 | 0.5000 | -1.5000 | 50.0% |\n| London/NY overlap | 1 | 0.5000 | -0.5000 | 1.0000 | -0.5000 | 16.7% |\n| New York | 1 | 0.0000 | -1.0000 | 1.0000 | -1.0000 | 33.3% |\n`);
    expect(text.endsWith('|\n')).toBe(true);
  });

  it('keeps all four headers and dashes for an empty test segment', () => {
    const text = renderDiagnosis(run([]));
    for (const l of ['- test trades: 0', '- test mean before costs (R): –', '- test t before costs: –', '- test mean after costs (R): –', '- test t after costs: –', '- minimum detectable R: –', '- second-half mean after costs (R): –']) {
      expect(text.split('\n')).toContain(l);
    }
    for (const [title, name] of [['By year (UTC)', 'Year'], ['By symbol', 'Symbol'], ['By regime', 'Regime'], ['By session (UTC)', 'Session']]) {
      expect(text).toContain(`### ${title}\n\n| ${name} | Trades | Mean before (R) | Mean after (R) | Mean cost (R) | Sum after (R) | Share of the loss |\n| --- | --- | --- | --- | --- | --- | --- |\n`);
    }
    expect(text.endsWith('| --- | --- | --- | --- | --- | --- | --- |\n')).toBe(true);
    expect(text.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| ---')).length).toBe(4);
  });
});

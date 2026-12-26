import { REASONS, type ReasonCode } from '../memory/types';
import type { Analysis, Row } from './analyse';

/** The Markdown report of a failure analysis. Every number goes through `fixed`; a missing value is shown as –. */

const DASH = '–';

/**
 * `x` with exactly `digits` decimals (0..20), never in exponent notation and never as -0: the minus sign only
 * appears when the rounded magnitude is not zero.
 */
export function fixed(x: number, digits: number): string {
  if (!Number.isFinite(x) || !Number.isInteger(digits) || digits < 0 || digits > 20) throw new RangeError('fixed needs a finite number and 0..20 digits');
  const mag = Math.abs(x);
  const text = mag < 1e21 ? mag.toFixed(digits) : `${BigInt(mag).toString()}${digits > 0 ? `.${'0'.repeat(digits)}` : ''}`;
  return x < 0 && /[1-9]/.test(text) ? `-${text}` : text;
}

const orDash = (x: number | null, digits: number) => (x === null ? DASH : fixed(x, digits));
const r = (x: number | null) => orDash(x, 4);
const t = (x: number | null) => orDash(x, 2);
const count = (x: number) => fixed(x, 0);
const label = (code: ReasonCode) => REASONS.find((x) => x.code === code)?.label ?? code;
const reasonText = (code: ReasonCode | null) => (code === null ? DASH : `${label(code)} (${code})`);

const HEADER = ['Trades', 'Mean before (R)', 'Mean after (R)', 'Mean cost (R)', 'Sum after (R)', 'Share of the loss'];

function table(title: string, name: string, rows: readonly Row[]): string[] {
  const lines = [`### ${title}`, '', `| ${[name, ...HEADER].join(' | ')} |`, `|${' --- |'.repeat(HEADER.length + 1)}`];
  for (const row of rows) {
    const cells = [
      typeof row.name === 'number' ? fixed(row.name, 0) : row.name,
      count(row.count),
      r(row.meanBeforeR),
      r(row.meanAfterR),
      r(row.meanCostR),
      r(row.sumAfterR),
      row.lossShare === null ? DASH : `${fixed(row.lossShare * 100, 1)}%`,
    ];
    lines.push(`| ${cells.join(' | ')} |`);
  }
  lines.push('');
  return lines;
}

export function renderDiagnosis(a: Analysis): string {
  const secondary = a.reasons.filter((c) => c !== a.primary);
  const lines = [
    '# Failure analysis',
    '',
    `- verdict: ${a.verdict}`,
    `- primary reason: ${reasonText(a.primary)}`,
    ...secondary.map((c) => `- secondary reason: ${reasonText(c)}`),
    `- border: ${a.border ? 'yes' : 'no'}`,
    `- target excluded: ${a.targetExcluded ? 'yes' : 'no'}`,
    '',
    `- target (R): ${r(a.targetR)}`,
    `- checks: ${a.checksFailed ? 'failed' : 'passed'}`,
    `- test trades: ${count(a.testCount)}`,
    `- selection trades: ${count(a.selectionCount)}`,
    `- test mean before costs (R): ${r(a.testBefore.meanR)}`,
    `- test t before costs: ${t(a.testBefore.t)}`,
    `- test mean after costs (R): ${r(a.testAfter.meanR)}`,
    `- test t after costs: ${t(a.testAfter.t)}`,
    `- selection t after costs: ${t(a.selectionT)}`,
    `- luck bar: ${t(a.luckBar)}`,
    `- minimum detectable R: ${r(a.minDetectableR)}`,
    `- second-half mean after costs (R): ${r(a.secondHalfMeanR)}`,
    '',
    '## Where it lost',
    '',
    ...table('By year (UTC)', 'Year', a.breakdowns.year),
    ...table('By symbol', 'Symbol', a.breakdowns.symbol),
    ...table('By regime', 'Regime', a.breakdowns.regime),
    ...table('By session (UTC)', 'Session', a.breakdowns.session),
  ];
  return lines.join('\n');
}

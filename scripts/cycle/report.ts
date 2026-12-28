/**
 * W-16B: the Markdown report of one learning-cycle round. It shows counts, R values and t-values only: never a price,
 * a bar time of the input or either source field. Text from the memory goes through `cell`.
 */
import { fixed, renderDiagnosis } from '../../src/diagnosis/report';
import { cell } from '../../src/generate/report';
import { REASONS } from '../../src/memory/types';
import { EXITS, FALLBACK_TEXT, MIN_SELECTION_TRADES, type CycleResult } from './run';

const DASH = '–';
const orDash = (x: number | null, digits: number) => (x === null ? DASH : fixed(x, digits));
const row = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
const header = (names: readonly string[]) => [row(names), row(names.map(() => '---'))];

function opening(result: CycleResult): string[] {
  const a = result.analysis;
  if (a.verdict === 'passed') {
    return [
      'The chosen variant passed after costs on the test part, which makes it a candidate, not proof; only the final test counts.',
      'Next step: record this result in the memory and plan a final test on data that no research has seen.',
    ];
  }
  const label = REASONS.find((r) => r.code === a.primary)?.label ?? 'No reason';
  return [
    `The chosen variant did not pass after costs on the test part: ${label.toLowerCase()}.`,
    'Next step: record this result in the memory and let targeted generation propose the next plan from its lesson.',
  ];
}

export function renderCycle(result: CycleResult): string {
  const s = result.summary;
  const chosen = result.selection.find((v) => v.id === result.chosen)!;
  const lines: string[] = [
    ...opening(result),
    '',
    '# Learning cycle',
    '',
    `- test: ${result.testId}`,
    result.invented ? '- prices: invented; this result says nothing about a real market' : '- prices: real',
    `- period: ${result.from} to ${result.to}`,
    `- split: the test part starts on ${result.testFrom}`,
    `- direction tries: ${fixed(result.tries, 0)}`,
    `- market: ${cell(result.market)} (${result.pairs.join(', ')})`,
    `- chosen variant: ${result.chosen}`,
    `- selection trades of the chosen variant: ${fixed(chosen.count, 0)}`,
    `- test trades: ${fixed(result.testTrades.length, 0)}`,
    `- trades across the split (in neither part): ${fixed(s.across, 0)}`,
    '',
    '## Selection (bars before the split only)',
    '',
    ...header(['Variant', 'Selection trades', 'Mean after (R)', 'Weekly t after', 'Eligible']),
    ...result.selection.map((v) => row([v.id, fixed(v.count, 0), orDash(v.meanAfterR, 4), orDash(v.t, 2), v.eligible ? 'yes' : 'no'])),
    '',
  ];
  if (result.fallback) lines.push(FALLBACK_TEXT, '');
  lines.push(
    '## Exits of the chosen variant in the test part',
    '',
    ...header(['Exit', 'Trades', 'Sum after (R)', 'Note']),
    ...EXITS.map((e) => row([e, fixed(s.exits[e].count, 0), fixed(Number(s.exits[e].sumAfter) / 1e6, 4), s.exits[e].count < MIN_SELECTION_TRADES ? 'too few to say anything' : ''])),
    '',
    '## Mean costs per test trade',
    '',
    ...header(['Cost', 'Mean (R)']),
    row(['spread', orDash(s.meanCosts.spread, 4)]),
    row(['commission', orDash(s.meanCosts.commission, 4)]),
    row(['swap', orDash(s.meanCosts.swap, 4)]),
    '',
    'Stop slippage is not added back: it stays in the result after costs, so the result before costs is spread, commission and swap more than the result after costs.',
    `Losers that won before costs: ${fixed(s.losersWonBefore, 0)}.`,
    '',
    renderDiagnosis(result.analysis),
  );
  return lines.join('\n');
}

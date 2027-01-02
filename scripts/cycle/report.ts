/**
 * W-16B: the Markdown report of one learning-cycle round. It shows counts, R values and t-values only: never a price,
 * a bar time of the input or either source field. Text from the memory goes through `cell`.
 */
import { fixed, renderDiagnosis } from '../../src/diagnosis/report';
import { cell } from '../../src/generate/report';
import { REASONS } from '../../src/memory/types';
import { EXITS, FALLBACK_TEXT, MIN_SELECTION_TRADES, type CyclePreview, type CycleResult } from './run';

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

const NO_REASONS = { trades: 'fewer than 30 expected trades', spread: 'an expected 2.8 standard errors above the target' } as const;
const UNKNOWN_REASONS = { trades: 'fewer than 30 selection trades', spread: 'no computable weekly spread of the selection trades' } as const;

function previewOpening(p: CyclePreview): string[] {
  const o = p.outlook;
  const what = `variant ${p.chosen} and its target of ${fixed(p.targetR, 3)} R after costs`;
  if (o.canShow === 'yes') {
    return [
      `Yes: the test part is long enough for ${what}: at least 30 expected trades and 2.8 expected standard errors of at most the target.`,
      'Next step: run the cycle with show and record; a long enough test part is no sign that the rule has an edge.',
    ];
  }
  if (o.canShow === 'no') {
    return [
      `No: the test part is too short for ${what}: ${o.short.map((s) => NO_REASONS[s]).join(' and ')}.`,
      'Next step: plan a longer test part, or a rule that trades more often.',
    ];
  }
  return [
    `Unknown: nothing can be said for ${what}: ${o.short.map((s) => UNKNOWN_REASONS[s]).join(' and ')}.`,
    'Next step: plan a longer selection part, so that it holds enough trades with a computable weekly spread.',
  ];
}

/** The Markdown report of a preview: counts, days and R values only, never a price or a bar time of the input. */
export function renderPreview(p: CyclePreview): string {
  const o = p.outlook;
  const lines: string[] = [
    ...previewOpening(p),
    '',
    '# Preview of a learning cycle',
    '',
    `- test: ${p.testId}`,
    p.invented ? '- prices: invented; this preview says nothing about a real market' : '- prices: real',
    `- period: ${p.from} to ${p.to}`,
    `- split: the test part starts on ${p.testFrom}; no variant ran on a bar of the test part`,
    `- target after costs: ${fixed(p.targetR, 3)} R`,
    `- chosen variant: ${p.chosen}`,
    `- selection trades of the chosen variant: ${fixed(o.seenCount, 0)}`,
    `- expected trades in the test part: ${o.expectedTrades === null ? DASH : fixed(o.expectedTrades, 0)} (at least ${fixed(MIN_SELECTION_TRADES, 0)} needed)`,
    `- length the test part needs for both limits: at least ${o.neededDays === null ? DASH : fixed(o.neededDays, 0)} days, and it has ${fixed(p.testDays, 0)} days`,
    '',
    'This preview predicts no verdict. It assumes that the test part trades at the same pace and with the same weekly spread of results after costs as the selection part of the chosen variant.',
    'A test part that is too short can still pass, and one that is long enough can still fail.',
  ];
  if (p.fallback) lines.push('', FALLBACK_TEXT);
  lines.push('');
  return lines.join('\n');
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

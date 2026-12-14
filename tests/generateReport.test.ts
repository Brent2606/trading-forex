import { describe, expect, it } from 'vitest';
import type { Genome } from '../src/core/genome';
import { generate, type GeneratedDirection, type Generation } from '../src/generate/plans';
import { cell, fixed, renderPlans } from '../src/generate/report';
import { genomeFingerprint } from '../src/memory/fingerprint';
import { parseMemory, serializeRecord } from '../src/memory/store';
import type { Direction, Memory, MemoryRecord, ResultRecord, StrategyRecord, TestRecord } from '../src/memory/types';

const g1: Genome = { strategy: 'ema-cross', params: { fast: 10, slow: 50 }, slAtr: 2, tpAtr: 3, trend: 0, exitOnOpposite: true, sessions: 31, vol: 0 };
const ID1 = genomeFingerprint(g1);
const ID1_WIDE = genomeFingerprint({ ...g1, slAtr: 3, tpAtr: 4.5 });
const WIDER_ID = 'plan-d19a57b892f21e3f';
const LONGER_ID = 'plan-cc1a97a97fbaed12';
const DASH = '–';

const strategy: StrategyRecord = { kind: 'strategy', id: ID1, at: '2020-01-01', name: 'EMA rule', family: 'ema-cross', genome: g1 };

function test(id: string, direction: Partial<Direction> = {}): TestRecord {
  return {
    kind: 'test',
    id,
    at: '2020-01-01',
    question: 'Does it work?',
    retrospective: true,
    plan: null,
    direction: { info: 'ema-cross', timescale: 'hour', market: 'fx-12', ...direction },
    data: { synthetic: false, source: 'fixture', from: '2010-01-01', to: '2015-12-31', unseen: false },
    tries: 1,
    strategies: [ID1],
    code: null,
  };
}

const fail = (id: string, testId: string, reason: ResultRecord['reasons'][number]): ResultRecord => ({
  kind: 'result',
  id,
  at: '2020-01-02',
  test: testId,
  outcome: 'failed',
  reasons: [reason],
  border: false,
  metrics: { trades: 40, beforeCosts: { meanR: null, t: null }, afterCosts: { meanR: null, t: -1.5 }, minDetectableR: null },
  note: null,
});

function memory(records: MemoryRecord[]): Memory {
  const parsed = parseMemory(records.map((r) => serializeRecord(r) + '\n').join(''));
  if (!parsed.ok) throw new Error(`fixture: ${JSON.stringify(parsed.errors)}`);
  return parsed.memory;
}

const PLAN_HEADER = '| # | plan | direction | action | lesson | from test | variants | new | region | tries after | luck bar after | data | hypothesis |';
const PLAN_RULE = '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |';
const DIRECTION_HEADER = '| info | timescale | market | tests | tries | luck bar | status | lesson | from test | next |';
const DIRECTION_RULE = '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |';
const SUMMARY_LIMITS = '- a direction holds at most 90 tries (luck bar 3.00); a plan holds at most 8 variants, fixed before its run';
const RULE_LINES = [
  '- Lessons come only from tests on real data that was not unseen; a result on unseen data can only stop a direction.',
  "- A plan's data may not overlap the data of any earlier test of the same strategy and market.",
  '- A direction closes when a planned test without border finds no signal before costs or a choice by luck, or when it holds 90 tries.',
  '- Every plan is written down before its run, with a fixed list of at most 8 variants; its tries count from then on, also if it never runs.',
  '- This tool runs no backtest, reads no prices and changes no strategy, lab, autopilot or bot.',
];

/** The whole report, given its plan and direction rows. */
const report = (directions: number, plans: string[], rows: string[]) =>
  [
    '# Next test plans',
    '',
    `- directions: ${directions}`,
    `- plans: ${plans.length}`,
    SUMMARY_LIMITS,
    '',
    '## Plans',
    '',
    PLAN_HEADER,
    PLAN_RULE,
    ...plans,
    '',
    '## Directions',
    '',
    DIRECTION_HEADER,
    DIRECTION_RULE,
    ...rows,
    '',
    '## Rules',
    '',
    ...RULE_LINES,
    '',
  ].join('\n');

describe('generate report: helpers', () => {
  it('escapes backslash first, then HTML, then Markdown', () => {
    expect(cell('a\\b')).toBe('a\\\\b');
    expect(cell('&<>')).toBe('&amp;&lt;&gt;');
    expect(cell('`*_[]()!|#~')).toBe('\\`\\*\\_\\[\\]\\(\\)\\!\\|\\#\\~');
    expect(cell('\\|')).toBe('\\\\\\|');
    expect(cell('&amp;')).toBe('&amp;amp;');
    expect(cell('plain text, 1.5 - ok')).toBe('plain text, 1.5 - ok');
  });

  it('writes fixed notation without exponent or negative zero', () => {
    expect(fixed(1e21, 2)).toBe('1000000000000000000000.00');
    expect(fixed(1e21, 0)).toBe('1000000000000000000000');
    expect(fixed(-1e300, 2)).toBe('-' + BigInt(1e300).toString() + '.00');
    expect(fixed(-1e300, 2)).toMatch(/^-1\d{300}\.00$/);
    expect(fixed(-1e300, 2)).not.toMatch(/e/i);
    expect(fixed(-0.00001, 2)).toBe('0.00');
    expect(fixed(-0, 0)).toBe('0');
    expect(fixed(-0.4, 0)).toBe('0');
    expect(fixed(-0.6, 0)).toBe('-1');
    expect(fixed(1.005, 2)).toBe((1.005).toFixed(2));
    expect(fixed(2.9997, 2)).toBe('3.00');
    expect(fixed(1.7976931348623157e308, 1)).toBe(BigInt(1.7976931348623157e308).toString() + '.0');
  });
});

describe('generate report: rendering', () => {
  it('renders the worked example in full', () => {
    const text = renderPlans(generate(memory([strategy, test('t-ema-hour'), fail('r-ema-hour', 't-ema-hour', 'signal-below-costs')])));
    const wider = `| 1 | plan-d19a57b892f21e3f | ema-cross / hour / fx-12 | wider | Signal smaller than the costs | t-ema-hour | 1 | 1 | fast 10, slow 50, slAtr 3, tpAtr 4.5 | 2 | 1.18 | not overlapping 2010-01-01 to 2015-12-31 | With stop and target 1.5 times wider, the costs are a smaller share of R, so a signal smaller than the costs may clear them. |`;
    const longer = `| 2 | plan-cc1a97a97fbaed12 | ema-cross / 4-hour / fx-12 | longer | Signal smaller than the costs | t-ema-hour | 1 | 0 | fast 10, slow 50, slAtr 2, tpAtr 3 | 1 | 1.18 | not overlapping 2010-01-01 to 2015-12-31 | On longer bars the same rules make fewer and larger trades, so the costs are a smaller share of R. |`;
    const direction = `| ema-cross | hour | fx-12 | 1 | 1 | 1.18 | active | Signal smaller than the costs | t-ema-hour | wider: ${WIDER_ID}; longer: ${LONGER_ID} |`;
    expect(text).toBe(report(1, [wider, longer], [direction]));
    expect(ID1_WIDE).not.toBe(ID1);
  });

  it('keeps every header of an empty memory, with no body rows', () => {
    const text = renderPlans(generate(memory([])));
    expect(text).toBe(report(0, [], []));
    expect(text.split('\n').filter((l) => l.startsWith('#'))).toEqual(['# Next test plans', '## Plans', '## Directions', '## Rules']);
  });

  it('shows drops, more-data periods and dashes', () => {
    const text = renderPlans(
      generate(
        memory([
          strategy,
          { ...test('t-month', { timescale: 'month' }), data: { synthetic: false, source: 'fixture', from: '2012-01-01', to: '2012-12-31', unseen: false } },
          fail('r-month', 't-month', 'too-little-evidence'),
          test('t-day', { timescale: 'day' }),
          fail('r-day', 't-day', 'signal-below-costs'),
          test('t-week', { timescale: 'week' }),
          test('t-open', { timescale: 'minute' }),
        ]),
      ),
    );
    const lines = text.split('\n');
    expect(lines).toContain('| ema-cross | minute | fx-12 | 1 | 1 | 1.18 | waiting for a result | – | – | – |');
    expect(lines).toContain('| ema-cross | week | fx-12 | 1 | 1 | 1.18 | waiting for a result | – | – | – |');
    expect(lines.find((l) => l.startsWith('| ema-cross | day |'))).toMatch(/ \| active \| Signal smaller than the costs \| t-day \| wider: plan-[0-9a-f]{16}; longer: target-tested \|$/);
    expect(lines.find((l) => l.startsWith('| ema-cross | month |'))).toMatch(/ \| active \| Too little evidence \| t-month \| more-data: plan-[0-9a-f]{16} \|$/);
    expect(lines.find((l) => l.includes('| more-data |'))).toContain('| not overlapping 2012-01-01 to 2012-12-31, longer than 365 days | The earlier test had too little evidence; a longer period gives more trades to judge by. |');
    expect(text).toContain('- plans: 2\n');
  });

  it('labels every status', () => {
    const base: GeneratedDirection = { direction: { info: 'i', timescale: 'day', market: 'm' }, tests: 2, tries: 12, bar: 2.2, lesson: null, source: null, sourceT: null, status: 'waiting', why: null, outcomes: [] };
    const cases: [Partial<GeneratedDirection>, string, string][] = [
      [{ status: 'evidence', lesson: 'passed', source: 't-x' }, 'evidence on unseen data: the owner decides', 'passed'],
      [{ status: 'closed', why: 'no-signal', lesson: 'no-signal-before-costs', source: 't-x' }, 'closed: no signal before costs', 'No signal before costs'],
      [{ status: 'closed', why: 'luck', lesson: 'selection-luck', source: 't-x' }, 'closed: chosen by luck', 'Chosen by luck'],
      [{ status: 'closed', why: 'budget', lesson: 'real-but-thin', source: 't-x' }, 'closed: no tries left', 'Real, but too thin'],
      [{ status: 'waiting' }, 'waiting for a result', DASH],
      [{ status: 'no-lesson' }, 'no lesson yet', DASH],
      [{ status: 'repair', lesson: 'measurement-error', source: 't-x' }, 'repair the measurement', 'Measurement or calculation error'],
      [{ status: 'parked', why: 'no-signal', lesson: 'no-signal-before-costs', source: 't-x' }, 'parked: no signal before costs', 'No signal before costs'],
      [{ status: 'parked', why: 'luck', lesson: 'selection-luck', source: 't-x' }, 'parked: chosen by luck', 'Chosen by luck'],
      [{ status: 'confirm', lesson: 'passed', source: 't-x' }, "passed: an unseen-data test is the owner's decision", 'passed'],
      [{ status: 'active', lesson: 'not-persistent', source: 't-x', outcomes: [{ action: 'other-period', plan: null, drop: 'over-budget' }] }, 'active', 'Not persistent'],
    ];
    const directions = cases.map(([o]) => ({ ...base, ...o }));
    const lines = renderPlans({ directions, plans: [] }).split('\n');
    const start = lines.indexOf(DIRECTION_RULE) + 1;
    expect(lines.slice(start, start + cases.length)).toEqual(
      cases.map(([o, status, lesson]) => `| i | day | m | 2 | 12 | 2.20 | ${status} | ${lesson} | ${o.source ?? DASH} | ${o.outcomes ? 'other-period: over-budget' : DASH} |`),
    );
    expect(lines[start + cases.length]).toBe('');
  });

  it('keeps record text inert in both tables', () => {
    const market = '<img src=x> [a](http://x) ![i](http://x) a|b \\ #~';
    const escaped = '&lt;img src=x&gt; \\[a\\]\\(http://x\\) \\!\\[i\\]\\(http://x\\) a\\|b \\\\ \\#\\~';
    const text = renderPlans(generate(memory([strategy, test('t-ema-hour', { market }), fail('r-ema-hour', 't-ema-hour', 'signal-below-costs')])));
    const lines = text.split('\n');
    // Every row keeps its column count: an escaped pipe (an odd number of backslashes before it) does not open a cell.
    const cells = (l: string) => l.split(/(?<!\\)(?:\\\\)*\|/).length;
    const planRows = lines.filter((l) => /^\| [12] \| plan-/.test(l));
    expect(planRows).toHaveLength(2);
    for (const row of planRows) expect(row).toContain(` / ${escaped} | `);
    const directionRows = lines.filter((l) => l.startsWith('| ema-cross | hour |'));
    expect(directionRows).toHaveLength(1);
    expect(directionRows[0]).toMatch(/ \| active \| Signal smaller than the costs \| t-ema-hour \| wider: plan-[0-9a-f]{16}; longer: plan-[0-9a-f]{16} \|$/);
    expect(directionRows[0].startsWith(`| ema-cross | hour | ${escaped} | 1 | 1 | 1.18 | active |`)).toBe(true);
    expect(cells(directionRows[0])).toBe(cells(DIRECTION_HEADER));
    expect(text).not.toContain('<img');
    expect(text).not.toContain('](http');
    expect(text).not.toContain('a|b');
    for (const row of planRows) expect(cells(row)).toBe(cells(PLAN_HEADER));
  });

  it('escapes a hand-made plan once in every composite cell', () => {
    const gen = generate(memory([strategy, test('t-ema-hour'), fail('r-ema-hour', 't-ema-hour', 'signal-below-costs')]));
    const plan = { ...gen.plans[0], direction: { info: 'a_b', timescale: 'hour' as const, market: 'c*d' }, region: 'k_1 1..2', hypothesis: 'x (y)' };
    const custom: Generation = { directions: [], plans: [plan] };
    const row = renderPlans(custom).split('\n').find((l) => l.startsWith('| 1 |'))!;
    expect(row).toContain('| a\\_b / hour / c\\*d | wider |');
    expect(row).toContain('| k\\_1 1..2 |');
    expect(row.endsWith('| x \\(y\\) |')).toBe(true);
  });
});

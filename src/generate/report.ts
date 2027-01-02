import { BAR_LIMIT, MAX_TRIES, PLAN_MAX_VARIANTS, reasonLabel, type DirectionState, type Lesson, type Mode } from './rules';
import type { Generation, Outcome } from './plans';

/**
 * The Markdown report of a generation. Every text that comes from a record is escaped exactly once, so it renders as
 * plain text: no link, image, HTML or extra table cell. The table syntax itself stays outside the escaping.
 */

/** Record text made inert inside a Markdown table cell. */
export function cell(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[`*_[\]()!|#~]/g, (c) => '\\' + c);
}

/** Fixed notation with exactly `digits` decimals for any finite double, never an exponent or a negative zero. */
export function fixed(x: number, digits: number): string {
  if (!Number.isFinite(x)) return String(x);
  const s = Math.abs(x) < 1e21 ? x.toFixed(digits) : BigInt(x).toString() + (digits > 0 ? '.' + '0'.repeat(digits) : '');
  return /^-0(\.0*)?$/.test(s) ? s.slice(1) : s;
}

const DASH = '–';

const STATUS_TEXT = {
  evidence: 'evidence on unseen data: the owner decides',
  'closed no-signal': 'closed: no signal before costs',
  'closed luck': 'closed: chosen by luck',
  'closed budget': 'closed: no tries left',
  waiting: 'waiting for a result',
  'no-lesson': 'no lesson yet',
  repair: 'repair the measurement',
  'parked no-signal': 'parked: no signal before costs',
  'parked luck': 'parked: chosen by luck',
  confirm: "passed: an unseen-data test is the owner's decision",
  active: 'active',
} as const;

const PRACTICE_CONFIRM = 'passed on invented prices: that says nothing about a real market';

/** The status line of a direction. */
export function statusText(s: Pick<DirectionState, 'status' | 'why'>, mode: Mode = 'real'): string {
  const key = s.why === null ? s.status : `${s.status} ${s.why}`;
  if (mode === 'practice' && key === 'confirm') return PRACTICE_CONFIRM;
  return Object.prototype.hasOwnProperty.call(STATUS_TEXT, key) ? STATUS_TEXT[key as keyof typeof STATUS_TEXT] : s.status;
}

const lessonText = (lesson: Lesson | null) => (lesson === null ? DASH : lesson === 'passed' ? 'passed' : cell(reasonLabel(lesson)));
const outcomeText = (o: Outcome) => `${o.action}: ${o.plan !== null ? cell(o.plan) : (o.drop ?? DASH)}`;
const row = (cells: readonly string[]) => `| ${cells.join(' | ')} |`;
const header = (names: readonly string[]) => [row(names), row(names.map(() => '---'))];

const PLAN_COLUMNS = ['#', 'plan', 'direction', 'action', 'lesson', 'from test', 'variants', 'new', 'region', 'tries after', 'luck bar after', 'data', 'hypothesis'];
const DIRECTION_COLUMNS = ['info', 'timescale', 'market', 'tests', 'tries', 'luck bar', 'status', 'lesson', 'from test', 'next'];

export const RULES = [
  'Lessons come only from tests on real data that was not unseen; a result on unseen data can only stop a direction.',
  "A plan's data may not overlap the data of any earlier test of the same strategy and market.",
  `A direction closes when a planned test without border finds no signal before costs or a choice by luck, or when it holds ${MAX_TRIES} tries.`,
  `Every plan is written down before its run, with a fixed list of at most ${PLAN_MAX_VARIANTS} variants; its tries count from then on, also if it never runs.`,
  'This tool runs no backtest, reads no prices and changes no strategy, lab, autopilot or bot.',
];

/** The first rule of a practice report; the others are those of research. */
export const PRACTICE_FIRST_RULE = 'Lessons come only from tests on invented prices; a memory that holds a test on real prices or on unseen data is refused.';

export function renderPlans(generation: Generation, mode: Mode = 'real'): string {
  const practice = mode === 'practice';
  const lines: string[] = [
    practice ? '# Next practice plans' : '# Next test plans',
    '',
    ...(practice ? ['- prices: invented; nothing here says anything about a real market'] : []),
    `- directions: ${fixed(generation.directions.length, 0)}`,
    `- plans: ${fixed(generation.plans.length, 0)}`,
    `- a direction holds at most ${fixed(MAX_TRIES, 0)} tries (luck bar ${fixed(BAR_LIMIT, 2)}); a plan holds at most ${fixed(PLAN_MAX_VARIANTS, 0)} variants, fixed before its run`,
    '',
    '## Plans',
    '',
    ...header(PLAN_COLUMNS),
  ];
  generation.plans.forEach((p, i) => {
    const t = p.direction;
    const longer = p.longerThanDays === null ? '' : `, longer than ${fixed(p.longerThanDays, 0)} days`;
    lines.push(
      row([
        fixed(i + 1, 0),
        cell(p.id),
        `${cell(t.info)} / ${cell(t.timescale)} / ${cell(t.market)}`,
        cell(p.action),
        cell(reasonLabel(p.lesson)),
        cell(p.source),
        fixed(p.variants.length, 0),
        fixed(p.variants.filter((v) => v.isNew).length, 0),
        cell(p.region),
        fixed(p.triesAfter, 0),
        fixed(p.barAfter, 2),
        `not overlapping ${cell(p.sourceData.from)} to ${cell(p.sourceData.to)}${longer}`,
        cell(p.hypothesis),
      ]),
    );
  });
  lines.push('', '## Directions', '', ...header(DIRECTION_COLUMNS));
  for (const d of generation.directions) {
    lines.push(
      row([
        cell(d.direction.info),
        cell(d.direction.timescale),
        cell(d.direction.market),
        fixed(d.tests, 0),
        fixed(d.tries, 0),
        fixed(d.bar, 2),
        statusText(d, mode),
        lessonText(d.lesson),
        d.source === null ? DASH : cell(d.source),
        d.outcomes.length === 0 ? DASH : d.outcomes.map(outcomeText).join('; '),
      ]),
    );
  }
  const rules = practice ? [PRACTICE_FIRST_RULE, ...RULES.slice(1)] : RULES;
  lines.push('', '## Rules', '', ...rules.map((r) => `- ${r}`), '');
  return lines.join('\n');
}

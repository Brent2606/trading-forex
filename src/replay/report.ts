import { caseResult, exactSum, summarize, type CaseResult, type Summary } from './compare';
import { PROTOCOL } from './protocol';
import type { ReplayResult } from './replay';

/** Marks an entry without readable bytes, in place of a hash prefix. */
export const NO_HASH = 'hash unavailable';

/**
 * How an input is named everywhere: its number (from 1) in the sorted folder listing, the known pair from its name and
 * the first 12 lowercase hexadecimal characters of the SHA-256 of its bytes. The file name itself is never shown or saved.
 */
export interface FileRef {
  file: number;
  pair: string | null;
  sha256Prefix: string;
}

export interface InputFile extends FileRef {
  pair: string;
  bars: number;
  first: string;
  last: string;
  sha256: string;
}

export interface SkippedFile extends FileRef {
  reason: string;
}

export const fileRef = (r: FileRef) => `file ${r.file} (${r.pair ? `${r.pair}, ` : ''}${r.sha256Prefix === NO_HASH ? NO_HASH : `sha256 ${r.sha256Prefix}`})`;

export type ReplayPayload = ReturnType<typeof buildPayload>;

const iso = (t: number) => new Date(t).toISOString();

export function buildPayload(r: ReplayResult, data: { files: InputFile[]; skipped: SkippedFile[] }) {
  const cases = r.followUps.map((f, i) => {
    const swap = r.main.swaps[i];
    return { swap, result: caseResult(swap, f.out, f.in), outTrades: f.out.trades, inTrades: f.in.trades };
  });
  return {
    kind: 'PAPER research replay of strategy swaps',
    protocol: PROTOCOL,
    settings: r.settings,
    data,
    period: { from: iso(r.period.from), to: iso(r.period.to), clocks: r.period.clocks },
    swaps: r.main.swaps.length,
    labTested: r.main.tested,
    main: { trades: r.main.trades.length, net: exactSum(r.main.trades.map((t) => t.net)) },
    cases,
    summary: summarize(cases.map((c) => c.result)),
  };
}

const money = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;
const num = (v: number | null, d = 2) => (v === null ? '-' : v.toFixed(d));
const cell = (s: string) => s.replace(/\|/g, '\\|');

export const LIMITS = [
  'PAPER research only: no broker, orders or live account; the bot is not changed.',
  'The lab searches with a reduced budget, so its candidates and swaps differ from the bot\'s.',
  'Hourly candles with a fixed spread per pair; no spread widening or financing costs.',
  'Fills: entries and gaps through a stop at the open; within the hour a touched stop (with the lab\'s ATR slippage) goes before a touched target, filled at the target.',
  'Each swap window is followed on its own and does not alter later swaps, which come from the main replay only.',
  'Each strategy trades in a fresh single-strategy paper account: no shared portfolio effects (limits, exposure, margin).',
  'After a promotion, the candidate\'s fills come from its own shadow account.',
  'Weeks are assigned by swap date (Monday 00:00 UTC), not by trade dates.',
  'The verdict uses a fixed critical value of 2.06 (Student t, 25 degrees of freedom).',
  'Lessons are checked against history at once, while the bot waits for its lab.',
  'At a window\'s deadline a pair without a bar is closed at its last published quote.',
];

const VERDICT = { shadow_better: 'shadow first did better', current_better: 'the current rule did better', no_difference: 'no clear difference' };
const verdictLine = (s: Summary) =>
  s.verdict === 'insufficient' ? `Verdict: too little evidence (${s.reasons.join('; ')}).` : `Verdict: ${VERDICT[s.verdict]} (t = ${s.weekly.t.toFixed(2)}).`;

export function renderReport(p: ReplayPayload): string {
  const P = p.protocol;
  const L = p.settings.lab;
  const out: string[] = [];
  out.push('# Replay of strategy swaps (PAPER research)', '');
  out.push('The current rule (immediate swap) against shadow first. Any change to the bot is decided separately.', '');
  out.push(`## Protocol version ${P.version}`, '');
  out.push(`- Follow window: ${P.followMs / 86_400_000} days per strategy`);
  out.push(`- Shadow decision: at the ${P.shadowTrades}th closed shadow trade, at most ${P.shadowMaxMs / 86_400_000} days after the swap`);
  out.push(`- Trades per variant for a comparable swap: ${P.minCaseTrades}`);
  out.push(`- Needed for a verdict: ${P.minCases} comparable swaps over ${P.minWeeks} weeks`);
  out.push(`- Critical t: ${P.tCrit}; Newey-West lag: ${P.nwLag} weeks; power z: ${P.powerZ}`, '');
  out.push('## Lab settings', '');
  out.push(`- Seed ${L.seed}, ${L.labBars} hourly bars per pair, refresh every ${L.refreshBars} hours, ${L.stepsPerBar} lab steps per hour, ${L.warmupSteps} warm-up steps`);
  out.push('');
  out.push('## Data', '');
  out.push('| File | Pair | Bars | First | Last | SHA-256 |', '|---|---|---|---|---|---|');
  for (const f of p.data.files) out.push(`| ${f.file} | ${f.pair} | ${f.bars} | ${f.first} | ${f.last} | ${f.sha256Prefix} |`);
  for (const s of p.data.skipped) out.push('', `Skipped ${fileRef(s)}: ${s.reason}`);
  out.push('', `Replay period: ${p.period.from} to ${p.period.to} (${p.period.clocks} hours). Swaps: ${p.swaps}. Lab rules tested: ${p.labTested}. Main account: ${p.main.trades} trades, ${money(p.main.net)}.`, '');
  out.push('## Limitations', '', ...LIMITS.map((l) => `- ${l}`), '');
  out.push('## Swaps', '');
  out.push('| Time (UTC) | Left | Came | Shadow decision | Current trades / net / drawdown | Shadow trades / net / drawdown | Status |', '|---|---|---|---|---|---|---|');
  for (const { result: c } of p.cases) {
    const d = c.decision;
    const dec = d.kind === 'promote' ? `promoted ${iso(d.at).slice(0, 16)}` : d.kind === 'reject' ? `rejected: ${d.reason}` : 'none: the prices end first';
    const v = (m: CaseResult['current']) => `${m.trades} / ${money(m.net)} / ${money(m.maxDrawdown)}`;
    const status = c.status === 'ok' ? 'ok' : `${c.status}: too little evidence (${c.evidence.join('; ')})`;
    out.push(`| ${iso(c.at).slice(0, 16)} | ${cell(c.out.desc)} | ${cell(c.in.desc)} | ${cell(dec)} | ${v(c.current)} | ${v(c.shadow)} | ${cell(status)} |`);
  }
  if (!p.cases.length) out.push('| - | - | - | - | - | - | no swaps |');
  const s = p.summary;
  out.push('', '## Summary', '');
  out.push(`Swaps: ${s.counts.all} (ok ${s.counts.ok}, thin ${s.counts.thin}, incomplete ${s.counts.incomplete}).`, '');
  for (const [name, set] of [
    ['Comparable (ok)', s.comparable],
    ['Complete (ok and thin, for information)', s.complete],
  ] as const) {
    out.push(`- ${name}: ${set.cases} swaps. Current ${set.current.trades} trades, ${money(set.current.net)}, ${num(set.current.sumR)}R, worst drawdown ${money(set.current.worstDrawdown)}. Shadow ${set.shadow.trades} trades, ${money(set.shadow.net)}, ${num(set.shadow.sumR)}R, worst drawdown ${money(set.shadow.worstDrawdown)}. Shadow higher ${set.shadowHigher}, current higher ${set.currentHigher}, tied ${set.tied}, promotions ${set.promotions}. Mean difference ${money(set.meanNetDiff)}, ${num(set.meanRDiff)}R per swap.`);
  }
  out.push('', `Weekly R difference (shadow minus current): ${s.weekly.weeks} weeks, mean ${num(s.weekly.mean)}R, standard error ${num(s.weekly.se)}, t ${num(s.weekly.t)}, smallest detectable difference ${num(s.weekly.mde)}R.`, '');
  out.push(verdictLine(s), '');
  return out.join('\n');
}

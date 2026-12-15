/**
 * Records (freezes) a round. Import-safe: the command itself is record-cli.ts, started through
 * node scripts/holdout/run.mjs record (docs/holdout-fase1.md).
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Dataset } from '../../src/core/lab';
import { SCORE_RULES } from '../../src/core/scoreSettings';
import type { GitState } from './git';
import { calendar, dataCommitment, decisionRules, marketHours, MAX_ROUNDS, Refusal, ROUND_BUDGET_BP, seal, TEST_COSTS, TOTAL_BUDGET_BP, unseal, ZERO_LINK, type Calendar } from './protocol';
import { checkHead, checkRecord, FORMAT, readChain, recordFile, safeCode, writeExclusive, type Head, type Mode, type RoundRecord } from './registry';
import { chooseRound, type Scorer } from './selection';

export interface RecordDeps {
  now(): number;
  git(): GitState;
  registerDir: string;
  mode: Mode;
  /** The published state of the register this round extends (round 0: the very first round). */
  head: Head;
  snapshotText: string;
  devText: string;
  financingText: string;
  weekShift?: number;
  /** Tests only: a smaller draw limit or another scorer for the controls. */
  maxDraws?: number;
  scorer?: (usable: readonly Dataset[]) => Scorer;
}

/** Builds and writes the sealed record; writes nothing when any check fails. */
export function recordRound(deps: RecordDeps): { path: string; record: RoundRecord; text: string } {
  let cal: Calendar;
  try {
    cal = calendar(deps.weekShift ?? 0);
  } catch {
    throw new Refusal('week shift must be a whole number of weeks');
  }
  // One clock read for both bounds, before Git, the register or any input.
  const now = deps.now();
  if (!(cal.T <= now)) throw new Refusal('too early: the development data must be complete through T');
  if (!(now < cal.start)) throw new Refusal('too late: the window has started');
  const git = deps.git();
  if (!/^[0-9a-f]{40}$/.test(git.commit)) throw new Refusal('git: no valid commit');
  if (!git.clean) throw new Refusal('git: the code checkout has uncommitted changes');
  const chain = readChain(deps.registerDir, deps.mode);
  checkHead(chain, deps.head);
  const round = chain.length + 1;
  if (round > MAX_ROUNDS) throw new Refusal('budget: all four rounds are used');
  const prev = chain.at(-1);
  if (prev && !prev.consumed) throw new Refusal(`round ${prev.record.round} is still going on`);
  if (prev && !(cal.T >= prev.record.dates.end)) throw new Refusal('this window overlaps an earlier round');
  const { snap, checked, eight, financing, controls } = chooseRound({ snapshotText: deps.snapshotText, devText: deps.devText, financingText: deps.financingText, cal, maxDraws: deps.maxDraws, scorer: deps.scorer });
  const rehearsal = deps.mode === 'repetitie';
  const body: Omit<RoundRecord, 'sha256'> = {
    format: FORMAT,
    mode: deps.mode,
    round,
    selection: 'selectie-1',
    explore: true,
    previousSha256: prev ? prev.fileSha256 : ZERO_LINK,
    gitCommit: git.commit,
    scoreRules: SCORE_RULES,
    settingsId: checked.settingsId,
    settings: { ...checked.settings },
    sourceKind: checked.sourceKind,
    // The verified full dataId (with the source text) only as a commitment, keyed by the private copy.
    data: { ...checked.data, commitment: dataCommitment(deps.snapshotText, snap.stats.dataId) },
    tested: snap.stats.tested,
    timeframe: 'H1',
    // Only the known fields, rebuilt by the validator (never copied objects).
    pairs: checked.usable.map((d) => ({ symbol: d.symbol, pip: d.pip, spreadPips: d.spreadPips, conv: d.conv.kind === 'const' ? { kind: 'const', k: d.conv.k } : { kind: d.conv.kind } })),
    marketHours: marketHours(cal, checked.usable.map((d) => d.symbol)),
    costs: { ...TEST_COSTS },
    financing,
    decision: decisionRules(),
    dates: {
      weekShift: cal.weekShift,
      T: cal.T,
      start: cal.start,
      end: cal.end,
      TIso: new Date(cal.T).toISOString(),
      startIso: new Date(cal.start).toISOString(),
      endIso: new Date(cal.end).toISOString(),
      weeks: cal.weeks,
    },
    budget: { roundBp: rehearsal ? 0 : ROUND_BUDGET_BP, totalBp: TOTAL_BUDGET_BP, usedBeforeBp: rehearsal ? 0 : (round - 1) * ROUND_BUDGET_BP },
    eight,
    controls,
    excluded: checked.excluded,
  };
  const text = seal(body as unknown as Record<string, unknown>);
  checkRecord(unseal(text), round, deps.mode);
  // Generation can be slow: check the clock again just before the record exists.
  if (!(deps.now() < cal.start)) throw new Refusal('too late: the window started while recording');
  try {
    mkdirSync(deps.registerDir, { recursive: true });
  } catch (e) {
    const code = safeCode(e);
    throw new Refusal(`register: cannot create the register folder${code ? ` (${code})` : ''}`);
  }
  const path = join(deps.registerDir, recordFile(round));
  writeExclusive(path, text);
  return { path, record: JSON.parse(text) as RoundRecord, text };
}

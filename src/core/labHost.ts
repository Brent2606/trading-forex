import { lessonMatches, type Lesson } from './autopilot';
import type { Genome } from './genome';
import { DEFAULT_LAB, Lab, validateLessonOnHistory, type Dataset, type Evaluation, type LabStats, type LessonCheck } from './lab';

/** Messages into the lab host (a Web Worker in the browser, in-process in the 24/7 bot). */
export type LabIn =
  | { type: 'init'; seed: number; commission: number; hof: Evaluation[]; stats: Partial<LabStats>; blacklist: string[]; hofSize?: number }
  | { type: 'data'; datasets: Dataset[]; kind: 'sim' | 'real'; label: string; source?: string; provisional?: boolean; change?: number }
  /** The account's commission, when it has changed: it is part of every score (Lab.configure). */
  | { type: 'settings'; commission: number; change?: number }
  | { type: 'run'; on: boolean; duty?: number }
  | { type: 'ban'; ids: string[] }
  /** The strategies that trade: the lab keeps a score of each on the data in use (Lab.watch). */
  | { type: 'watch'; genomes: Genome[] }
  | { type: 'validate'; req: number; lesson: Lesson; genomes: Genome[] };

export type LabOut =
  /**
   * `change` is the number of the last `data` or `settings` message the lab has taken in (0 =
   * none had one). Scores in a message with an older number are from before a later change.
   */
  | { type: 'progress'; stats: LabStats; hof: Evaluation[]; saved: Evaluation[]; watched: Evaluation[]; running: boolean; rate: number; change: number }
  /** `on`: the prices and settings the lesson was checked with (LabStats.dataId). Missing when it was not checked. */
  | ({ type: 'validated'; req: number; on?: string } & LessonCheck);

/** What a lesson check is told when the real prices did not come in time. */
export const NO_REAL_HISTORY = 'No real price history to check against yet: not confirmed for now';

/**
 * Runs the lab in time slices: work for `slice` ms, then rest so the host stays responsive.
 * `duty` (0.1–1) is the share of time spent searching.
 *
 * A lesson is never judged on stand-in prices: the verdict would stay in force long after they
 * are gone. A check that comes in on stand-in prices waits for the real ones. If they are not
 * there after `lessonWait` ms it is answered "not confirmed", so the autopilot is not kept
 * waiting and can look at the pattern again later.
 */
export function createLabHost(post: (m: LabOut) => void, slice = 250, lessonWait = 10 * 60_000): (m: LabIn) => void {
  let lab = new Lab(1);
  let change = 0;
  let running = false;
  let duty = 0.6;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastPost = 0;
  /** Kept here so a new lab (init) watches the same strategies. */
  let watching: Genome[] = [];
  const recent: number[] = [];
  type Check = Extract<LabIn, { type: 'validate' }>;
  /** Lesson checks that came in on stand-in prices. */
  const waiting = new Set<Check>();
  const validate = (m: Check) => {
    const r = validateLessonOnHistory(m.genomes, lab.data(), lab.scoreSettings(), (ctx) => lessonMatches(m.lesson.key, ctx));
    // Without strategies or prices nothing was checked.
    const checked = m.genomes.length > 0 && lab.data().length > 0;
    post({ type: 'validated', req: m.req, ...r, ...(checked ? { on: lab.stats.dataId } : {}) });
  };
  const check = (m: Check) => {
    if (!lab.stats.provisional) return validate(m);
    waiting.add(m);
    const t = setTimeout(() => {
      if (!waiting.delete(m)) return;
      if (lab.stats.provisional) post({ type: 'validated', req: m.req, ok: false, detail: NO_REAL_HISTORY });
      else validate(m);
    }, lessonWait);
    (t as { unref?: () => void }).unref?.();
  };

  const progress = () => {
    const now = Date.now();
    while (recent.length && now - recent[0] > 60_000) recent.shift();
    lab.checkSettings(); // first, so the stats and the lists below are of the same moment
    post({ type: 'progress', stats: { ...lab.stats }, hof: lab.hof(), saved: lab.saved(), watched: lab.watched(), running, rate: recent.length, change });
    lastPost = now;
  };

  const loop = () => {
    timer = null;
    if (!running) return;
    const t0 = Date.now();
    while (Date.now() - t0 < slice) {
      const e = lab.step();
      if (!e) break;
      recent.push(Date.now());
    }
    if (Date.now() - lastPost > 1000) progress();
    const work = Math.max(1, Date.now() - t0);
    timer = setTimeout(loop, Math.round((work * (1 - duty)) / duty));
  };

  return (m: LabIn) => {
    switch (m.type) {
      case 'init':
        lab = new Lab(m.seed, { ...DEFAULT_LAB, commissionPerLot: m.commission, ...(m.hofSize ? { hofSize: m.hofSize } : {}) });
        lab.restore(m.hof ?? [], m.stats);
        for (const id of m.blacklist ?? []) lab.ban(id);
        lab.watch(watching);
        progress();
        break;
      case 'data':
        lab.setData(m.datasets, m.kind, m.label, m.source, m.provisional);
        change = m.change ?? change;
        progress();
        if (!lab.stats.provisional) {
          const ready = [...waiting];
          waiting.clear();
          ready.forEach(validate);
        }
        break;
      case 'settings':
        lab.configure({ commissionPerLot: m.commission });
        change = m.change ?? change;
        progress();
        break;
      case 'run':
        running = m.on;
        if (m.duty) duty = Math.min(1, Math.max(0.1, m.duty));
        if (running && !timer) timer = setTimeout(loop, 0);
        progress();
        break;
      case 'ban':
        for (const id of m.ids) lab.ban(id);
        progress();
        break;
      case 'watch':
        watching = m.genomes;
        lab.watch(watching);
        progress();
        break;
      case 'validate':
        check(m);
        break;
    }
  };
}

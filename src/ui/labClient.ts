import type { Lesson } from '../core/autopilot';
import type { Genome } from '../core/genome';
import type { Dataset, Evaluation, LabStats } from '../core/lab';
import { createLabHost, type LabIn, type LabOut } from '../core/labHost';
import LabWorker from './labWorker?worker&inline';

/** Makes usableBoard treat the lab's scores as still waiting for a re-test: they decide nothing. */
const held = (s: LabStats): LabStats => ({ ...s, retest: Math.max(1, s.retest) });

/**
 * Browser side of the strategy lab: a Web Worker, or an in-page fallback.
 *
 * A worker answers later. Between a change of the data or the settings and its answer, the
 * scores here, and those in messages that are still on their way, are from before the change.
 * So every change has a number, and until the lab reports that number `stats` says that rules
 * wait for a new score.
 */
export class LabClient {
  hof: Evaluation[] = [];
  /** The lab's scores on the data in use for the strategies that trade now. */
  watched: Evaluation[] = [];
  stats: LabStats | null = null;
  running = false;
  rate = 0;
  readonly inWorker: boolean;
  onProgress: (() => void) | null = null;
  private send: (m: LabIn) => void;
  private req = 0;
  /** Number of the last change (data or settings) that was sent. */
  private change = 0;
  private commission: number;
  private watching = '';
  private pending = new Map<number, (r: { ok: boolean; detail: string }) => void>();

  constructor(init: Extract<LabIn, { type: 'init' }>) {
    this.commission = init.commission;
    const receive = (m: LabOut) => {
      if (m.type === 'progress') {
        this.hof = m.hof;
        this.watched = m.watched;
        this.stats = m.change === this.change ? m.stats : held(m.stats);
        this.running = m.running;
        this.rate = m.rate;
        this.onProgress?.();
      } else {
        this.pending.get(m.req)?.({ ok: m.ok, detail: m.detail });
        this.pending.delete(m.req);
      }
    };
    let worker: Worker | null = null;
    try {
      worker = new LabWorker();
      worker.onmessage = (e: MessageEvent<LabOut>) => receive(e.data);
    } catch {
      worker = null;
    }
    this.inWorker = worker !== null;
    if (worker) {
      const w = worker;
      this.send = (m) => w.postMessage(m);
    } else {
      // No workers available: search on the main thread in short slices.
      const host = createLabHost(receive, 40);
      this.send = (m) => host(m);
    }
    this.send(init);
  }

  setData(datasets: Dataset[], kind: 'sim' | 'real', label: string): void {
    this.sendChange({ type: 'data', datasets, kind, label });
  }

  /** Tells the lab the account's commission. Call it before every use of a score: the same value does nothing. */
  setCommission(commission: number): void {
    if (Object.is(commission, this.commission)) return;
    this.commission = commission;
    this.sendChange({ type: 'settings', commission });
  }

  private sendChange(m: Extract<LabIn, { type: 'data' | 'settings' }>): void {
    this.change++;
    if (this.stats) this.stats = held(this.stats);
    this.send({ ...m, change: this.change });
  }

  run(on: boolean, duty: number): void {
    this.send({ type: 'run', on, duty });
  }

  ban(ids: string[]): void {
    this.send({ type: 'ban', ids });
  }

  /** Names the strategies that trade, so the lab keeps a score of each on the data in use. */
  watch(genomes: Genome[]): void {
    const key = JSON.stringify(genomes);
    if (key === this.watching) return;
    this.watching = key;
    this.send({ type: 'watch', genomes });
  }

  validate(lesson: Lesson, genomes: Genome[]): Promise<{ ok: boolean; detail: string }> {
    const req = ++this.req;
    return new Promise((resolve) => {
      this.pending.set(req, resolve);
      this.send({ type: 'validate', req, lesson, genomes });
      setTimeout(() => {
        if (this.pending.delete(req)) resolve({ ok: false, detail: 'History check timed out' });
      }, 60_000);
    });
  }
}

/**
 * Splits recognition from translation so a slow translation provider never
 * blocks the next ASR call.
 *
 *   segment -> asrQueue  -> ASR worker (1) -> onText -> translateQueue
 *   translateQueue        -> translation worker (1) -> onTranslated
 *
 * Tasks carry a snapshot of the timeline (start/end/persist) and the
 * generation/epoch they were captured in; anything older than the last abort is
 * dropped. Queues are bounded: overflow is reported to the hooks so the caller
 * can persist it (the live path itself never silently grows).
 */
export interface PipelineTask {
  seq: number;
  wav: ArrayBuffer;
  t0: number;
  t1: number;
  start: number;
  end: number;
  generation: number;
  epoch: number;
  persist: boolean;
}

export interface PipelineHooks {
  transcribe(task: PipelineTask): Promise<string | null>;
  translate(task: PipelineTask, text: string): Promise<{ zh: string; status: 'ok' | 'failed' } | null>;
  onText(task: PipelineTask, text: string): void;
  onTranslated(task: PipelineTask, text: string, zh: string, status: 'ok' | 'failed'): void;
  /** ASR queue overflow: the caller should persist the task for backfill. */
  onSpill?(task: PipelineTask): void;
  /** Translation queue overflow: the caller should persist (task, text). */
  onTranslateSpill?(task: PipelineTask, text: string): void;
  /** ASR failed for this task (provider error / empty): persist for backfill. */
  onAsrFailure?(task: PipelineTask): void;
  /** Translation failed or timed out: persist the text for backfill. */
  onTranslateFailure?(task: PipelineTask, text: string): void;
}

export interface PipelineLimits {
  asr: number;
  translate: number;
}

export interface PipelineStats {
  asrQueue: number;
  translateQueue: number;
  asrInFlight: number;
  translateInFlight: number;
  dropped: number;
  spilled: number;
}

const DEFAULT_LIMITS: PipelineLimits = { asr: 8, translate: 16 };

export class LivePipeline {
  private readonly asrQueue: PipelineTask[] = [];
  private readonly translateQueue: Array<{ task: PipelineTask; text: string }> = [];
  /**
   * Slow-ASR overflow: tasks are moved here instead of being dropped, so the
   * cache stays complete until the durable backlog exists. `hardCap` bounds
   * memory as a last resort.
   */
  private readonly asrOverflow: PipelineTask[] = [];
  private readonly translateOverflow: Array<{ task: PipelineTask; text: string }> = [];
  private readonly hardCap = 128;
  private cutoffGeneration = -1;
  private asrInFlight = 0;
  private currentAsr?: PipelineTask;
  private translateInFlight = 0;
  private dropped = 0;
  private spilled = 0;
  private closed = false;

  constructor(
    private readonly hooks: PipelineHooks,
    private readonly limits: PipelineLimits = DEFAULT_LIMITS,
  ) {}

  stats(): PipelineStats {
    return {
      asrQueue: this.asrQueue.length,
      translateQueue: this.translateQueue.length,
      asrInFlight: this.asrInFlight,
      translateInFlight: this.translateInFlight,
      dropped: this.dropped,
      spilled: this.spilled,
    };
  }

  push(task: PipelineTask): 'queued' | 'spilled' | 'dropped' {
    if (this.closed || task.generation < this.cutoffGeneration) {
      this.dropped++;
      return 'dropped';
    }
    if (this.asrQueue.length >= this.limits.asr) {
      if (this.asrOverflow.length >= this.hardCap) {
        this.dropped++;
        return 'dropped';
      }
      this.asrOverflow.push(task);
      this.spilled++;
      this.hooks.onSpill?.(task);
      return 'spilled';
    }
    this.asrQueue.push(task);
    this.pumpAsr();
    return 'queued';
  }

  /** Drops queued work older than `generation` (seek / restart). */
  abortGeneration(generation: number): void {
    this.cutoffGeneration = generation;
    for (let i = this.asrQueue.length - 1; i >= 0; i--) {
      if (this.asrQueue[i]!.generation < generation) {
        this.asrQueue.splice(i, 1);
        this.dropped++;
      }
    }
    for (let i = this.translateQueue.length - 1; i >= 0; i--) {
      if (this.translateQueue[i]!.task.generation < generation) {
        this.translateQueue.splice(i, 1);
        this.dropped++;
      }
    }
    for (let i = this.asrOverflow.length - 1; i >= 0; i--) {
      if (this.asrOverflow[i]!.generation < generation) {
        this.asrOverflow.splice(i, 1);
        this.dropped++;
      }
    }
    for (let i = this.translateOverflow.length - 1; i >= 0; i--) {
      if (this.translateOverflow[i]!.task.generation < generation) {
        this.translateOverflow.splice(i, 1);
        this.dropped++;
      }
    }
  }

  /** Stops accepting work; in-flight results are still delivered. */
  close(): void {
    this.closed = true;
    this.asrQueue.length = 0;
    this.translateQueue.length = 0;
    this.asrOverflow.length = 0;
    this.translateOverflow.length = 0;
  }

  /** Resolves once both workers are idle. */
  async whenIdle(): Promise<void> {
    while (
      this.asrQueue.length > 0 ||
      this.asrOverflow.length > 0 ||
      this.asrInFlight > 0 ||
      this.translateQueue.length > 0 ||
      this.translateOverflow.length > 0 ||
      this.translateInFlight > 0
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** Snapshot of ASR work that has not produced a cue yet (stop / backlog). */
  pendingTasks(): PipelineTask[] {
    return [
      ...(this.currentAsr ? [this.currentAsr] : []),
      ...this.asrQueue,
      ...this.asrOverflow,
    ];
  }

  private pumpAsr(): void {
    while (this.asrQueue.length < this.limits.asr && this.asrOverflow.length > 0) {
      this.asrQueue.push(this.asrOverflow.shift()!);
    }
    while (this.asrInFlight < 1 && this.asrQueue.length > 0) {
      const task = this.asrQueue.shift()!;
      this.asrInFlight++;
      this.currentAsr = task;
      void this.runAsr(task);
    }
  }

  private async runAsr(task: PipelineTask): Promise<void> {
    try {
      const text = await this.hooks.transcribe(task);
      if (task.generation >= this.cutoffGeneration && text) {
        this.hooks.onText(task, text);
        if (this.translateQueue.length >= this.limits.translate) {
          if (this.translateOverflow.length >= this.hardCap) {
            this.dropped++;
          } else {
            this.translateOverflow.push({ task, text });
            this.spilled++;
            this.hooks.onTranslateSpill?.(task, text);
          }
        } else {
          this.translateQueue.push({ task, text });
          this.pumpTranslate();
        }
      } else if (!text) {
        this.dropped++;
        if (task.generation >= this.cutoffGeneration) this.hooks.onAsrFailure?.(task);
      }
    } catch {
      this.dropped++;
      if (task.generation >= this.cutoffGeneration) this.hooks.onAsrFailure?.(task);
    } finally {
      this.asrInFlight--;
      if (this.currentAsr === task) this.currentAsr = undefined;
      if (!this.closed) this.pumpAsr();
    }
  }

  private pumpTranslate(): void {
    while (this.translateQueue.length < this.limits.translate && this.translateOverflow.length > 0) {
      this.translateQueue.push(this.translateOverflow.shift()!);
    }
    while (this.translateInFlight < 1 && this.translateQueue.length > 0) {
      const entry = this.translateQueue.shift()!;
      this.translateInFlight++;
      void this.runTranslate(entry.task, entry.text);
    }
  }

  private async runTranslate(task: PipelineTask, text: string): Promise<void> {
    try {
      const hit = await this.hooks.translate(task, text);
      if (task.generation >= this.cutoffGeneration && hit) {
        this.hooks.onTranslated(task, text, hit.zh, hit.status);
      } else {
        if (task.generation >= this.cutoffGeneration) this.hooks.onTranslateFailure?.(task, text);
        this.dropped++;
      }
    } catch {
      if (task.generation >= this.cutoffGeneration) this.hooks.onTranslateFailure?.(task, text);
      this.dropped++;
    } finally {
      this.translateInFlight--;
      if (!this.closed) this.pumpTranslate();
    }
  }
}

import type { TrackCue, TrackRecord } from '../types';
import { pruneTracks, saveTrack } from './track-store';

interface DirtyEntry {
  record: TrackRecord;
  version: number;
}

export interface TrackWriterStats {
  puts: number;
  flushes: number;
  prunes: number;
  getalls: number;
  cues: number;
  lastFlushMs: number;
}

type Persist = (record: TrackRecord) => Promise<void>;
type Prune = (protectedMediaKey?: string) => Promise<void>;

/**
 * Coalesces cue updates and persists a TrackRecord at most once per debounce
 * window. The in-memory record stays authoritative during playback.
 */
export class TrackWriter {
  private dirty = new Map<string, DirtyEntry>();
  private versions = new Map<string, number>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private inflight = new Map<string, Promise<void>>();
  private activeMediaKey: string | undefined;
  private lastPruneAt = 0;
  private readonly debounceMs = 800;
  private readonly pruneevery = 20;
  private counters: TrackWriterStats = {
    puts: 0,
    flushes: 0,
    prunes: 0,
    getalls: 0,
    cues: 0,
    lastFlushMs: 0,
  };

  constructor(
    private readonly persist: Persist = saveTrack,
    private readonly pruneFn: Prune = pruneTracks,
  ) {}

  get stats(): TrackWriterStats {
    return { ...this.counters };
  }

  setActiveMediaKey(mediaKey?: string): void {
    this.activeMediaKey = mediaKey;
  }

  markDirty(record: TrackRecord): void {
    if (!record.mediaKey) return;
    const version = (this.versions.get(record.mediaKey) ?? 0) + 1;
    this.versions.set(record.mediaKey, version);
    this.dirty.set(record.mediaKey, { record, version });
    this.counters.cues = Math.max(this.counters.cues, record.cues.length);
    this.schedule(record.mediaKey);
  }

  appendCue(record: TrackRecord, cue: TrackCue): void {
    const index = record.cues.findIndex((item) => item.id === cue.id);
    if (index >= 0) record.cues[index] = cue;
    else record.cues.push(cue);
    record.cues.sort((a, b) => a.start - b.start);
    record.updatedAt = Date.now();
    this.markDirty(record);
  }

  patchCue(record: TrackRecord, cueId: string, patch: Partial<TrackCue>): void {
    const cue = record.cues.find((item) => item.id === cueId);
    if (!cue) return;
    Object.assign(cue, patch);
    record.updatedAt = Date.now();
    this.markDirty(record);
  }

  async flushNow(mediaKey?: string): Promise<void> {
    const keys = mediaKey ? [mediaKey] : [...this.dirty.keys(), ...this.inflight.keys()];
    await Promise.all([...new Set(keys)].map((key) => this.flushKey(key)));
    this.counters.flushes++;
    this.counters.lastFlushMs = Date.now();
    await this.maybePrune();
  }

  async cancel(mediaKey?: string): Promise<void> {
    const keys = mediaKey ? [mediaKey] : [...this.dirty.keys(), ...this.timers.keys()];
    for (const key of keys) {
      const timer = this.timers.get(key);
      if (timer) clearTimeout(timer);
      this.timers.delete(key);
      this.dirty.delete(key);
    }
    if (mediaKey) {
      await (this.inflight.get(mediaKey) ?? Promise.resolve());
    } else {
      await Promise.all(this.inflight.values());
    }
  }

  async prune(protectedMediaKey?: string): Promise<void> {
    try {
      await this.pruneFn(protectedMediaKey ?? this.activeMediaKey);
      this.counters.prunes++;
      this.lastPruneAt = Date.now();
    } catch {
      // best effort
    }
  }

  private schedule(mediaKey: string): void {
    if (this.timers.has(mediaKey)) return;
    const timer = setTimeout(() => {
      this.timers.delete(mediaKey);
      void this.flushKey(mediaKey).then(() => this.maybePrune());
    }, this.debounceMs);
    this.timers.set(mediaKey, timer);
  }

  private async flushKey(mediaKey: string): Promise<void> {
    const existing = this.inflight.get(mediaKey);
    if (existing) {
      await existing;
      if (!this.dirty.has(mediaKey)) return;
    }
    const task = this.flushLoop(mediaKey);
    this.inflight.set(mediaKey, task);
    try {
      await task;
    } finally {
      if (this.inflight.get(mediaKey) === task) this.inflight.delete(mediaKey);
    }
  }

  private async flushLoop(mediaKey: string): Promise<void> {
    const timer = this.timers.get(mediaKey);
    if (timer) clearTimeout(timer);
    this.timers.delete(mediaKey);

    while (this.dirty.has(mediaKey)) {
      const entry = this.dirty.get(mediaKey)!;
      const snapshot = cloneRecord(entry.record);
      await this.persist(snapshot);
      this.counters.puts++;
      if ((this.versions.get(mediaKey) ?? 0) === entry.version) {
        this.dirty.delete(mediaKey);
      }
    }
  }

  private async maybePrune(): Promise<void> {
    const now = Date.now();
    if (this.counters.flushes % this.pruneevery === 0 || now - this.lastPruneAt > 60_000) {
      await this.prune();
    }
  }
}

function cloneRecord(record: TrackRecord): TrackRecord {
  return {
    ...record,
    cues: record.cues.map((cue) => ({ ...cue })),
    processedChunks: [...record.processedChunks],
  };
}

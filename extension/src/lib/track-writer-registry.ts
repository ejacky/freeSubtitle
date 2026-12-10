import { TrackWriter } from './track-writer';

/**
 * Single writer for every TrackRecord, gated by a per-mediaKey lease.
 *
 * `saveTrack` is a whole-record `put`, so two owners (a live session and the
 * background backfill) writing the same mediaKey would clobber each other.
 * Whoever mutates a record must hold the lease, and must release it only after
 * a flush.
 */
export class TrackWriterRegistry {
  readonly writer = new TrackWriter();
  private leases = new Map<string, string>();

  claim(mediaKey: string | undefined, owner: string): boolean {
    if (!mediaKey) return true; // sessions without a track have nothing to serialize
    const holder = this.leases.get(mediaKey);
    if (holder && holder !== owner) return false;
    this.leases.set(mediaKey, owner);
    return true;
  }

  release(mediaKey: string | undefined, owner: string): void {
    if (!mediaKey) return;
    if (this.leases.get(mediaKey) !== owner) return;
    this.leases.delete(mediaKey);
  }

  holder(mediaKey: string): string | undefined {
    return this.leases.get(mediaKey);
  }

  isFree(mediaKey: string): boolean {
    return !this.leases.has(mediaKey);
  }

  /** Called by cache.clear: in-flight writes from the old epoch are dropped. */
  bumpClearGeneration(): void {
    this.writer.bumpClearGeneration();
  }

  get clearGeneration(): number {
    return this.writer.clearGeneration;
  }
}

export const trackWriters = new TrackWriterRegistry();

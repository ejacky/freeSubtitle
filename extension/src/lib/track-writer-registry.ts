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

  /** Waits up to `timeoutMs` for the lease, so a session does not start on a key the backfill still holds. */
  async waitFree(mediaKey: string | undefined, timeoutMs = 2_000): Promise<boolean> {
    if (!mediaKey) return true;
    const deadline = Date.now() + timeoutMs;
    while (this.leases.has(mediaKey)) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  }

  /** Called by cache.clear: in-flight writes from the old epoch are dropped. */
  bumpClearGeneration(mediaKey?: string): void {
    this.writer.bumpClearGeneration(mediaKey);
  }

  get clearGeneration(): number {
    return this.writer.clearGeneration;
  }
}

export const trackWriters = new TrackWriterRegistry();

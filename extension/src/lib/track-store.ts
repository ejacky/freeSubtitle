import type { TrackCue, TrackRecord, TrackSummary } from '../types';
import { trackProgress, usableProgress } from './media-key';

const DB_NAME = 'freeSubtitleTracks';
const DB_VERSION = 1;
const STORE = 'tracks';
const MAX_TRACKS = 50;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'mediaKey' });
        store.createIndex('updatedAt', 'updatedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('track db open failed'));
  });
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('track db transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('track db transaction aborted'));
  });
}

function normalize(record: TrackRecord): TrackRecord {
  record.cues = Array.isArray(record.cues) ? record.cues : [];
  record.processedChunks = Array.isArray(record.processedChunks) ? record.processedChunks : [];
  if (record.status !== 'complete' && record.status !== 'partial') record.status = 'partial';
  return record;
}

export async function getTrack(mediaKey: string): Promise<TrackRecord | null> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(mediaKey);
    const result = await new Promise<TrackRecord | undefined>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result as TrackRecord | undefined);
      req.onerror = () => reject(req.error);
    });
    return result ? normalize(result) : null;
  } catch {
    return null;
  }
}

export async function saveTrack(record: TrackRecord): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(normalize(record));
    await done(tx);
    await prune();
  } catch {
    // Best effort; the in-memory track still works for this session.
  }
}

export async function appendCue(record: TrackRecord, cue: TrackCue): Promise<void> {
  const index = record.cues.findIndex((item) => item.id === cue.id);
  if (index >= 0) record.cues[index] = cue;
  else record.cues.push(cue);
  record.cues.sort((a, b) => a.start - b.start);
  record.updatedAt = Date.now();
  await saveTrack(record);
}

export async function patchCue(
  record: TrackRecord,
  cueId: string,
  patch: Partial<TrackCue>,
): Promise<void> {
  const cue = record.cues.find((item) => item.id === cueId);
  if (!cue) return;
  Object.assign(cue, patch);
  record.updatedAt = Date.now();
  await saveTrack(record);
}

export async function sequence(
  record: TrackRecord,
  chunkIndex: number,
  status: TrackRecord['status'],
): Promise<void> {
  if (!record.processedChunks.includes(chunkIndex)) record.processedChunks.push(chunkIndex);
  record.status = status;
  record.updatedAt = Date.now();
  await saveTrack(record);
}

export function summary(record: TrackRecord | null): TrackSummary {
  if (!record) return { found: false };
  return {
    found: true,
    mediaKey: record.mediaKey,
    duration: record.duration,
    cues: record.cues.length,
    progress: trackProgress(record.cues, record.duration),
    usable: usableProgress(record.cues, record.duration),
    status: record.status,
    updatedAt: record.updatedAt,
  };
}

export async function clearTracks(): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    await done(tx);
  } catch {
    // ignore
  }
}

export async function deleteTrack(mediaKey: string): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(mediaKey);
    await done(tx);
  } catch {
    // ignore
  }
}

async function prune(): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const req = store.getAll();
    const records = await new Promise<TrackRecord[]>((resolve, reject) => {
      req.onsuccess = () => resolve((req.result ?? []) as TrackRecord[]);
      req.onerror = () => reject(req.error);
    });
    if (records.length <= MAX_TRACKS) {
      await done(tx);
      return;
    }
    records
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, records.length - MAX_TRACKS)
      .forEach((record) => store.delete(record.mediaKey));
    await done(tx);
  } catch {
    // ignore
  }
}

import type { TrackCue, TrackRecord, TrackSummary } from '../types';
import { trackProgress, usableProgress } from './media-key';
import { TIMELINE_VERSION } from './capture-session';

const DB_NAME = 'freeSubtitleTracks';
const DB_VERSION = 1;
const STORE = 'tracks';
const MAX_TRACKS = 50;

let dbPromise: Promise<IDBDatabase> | null = null;
let idbFactory: IDBFactory | null = null;

export function setIdbFactory(factory: IDBFactory | null): void {
  idbFactory = factory;
  dbPromise = null;
}

export async function resetDbForTests(): Promise<void> {
  const current = dbPromise;
  dbPromise = null;
  if (current) {
    await current.then((db) => db.close()).catch(() => undefined);
  }
  await new Promise<void>((resolve) => {
    const req = (idbFactory ?? indexedDB).deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = (idbFactory ?? indexedDB).open(DB_NAME, DB_VERSION);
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
  record.gaps = Array.isArray(record.gaps) ? record.gaps : [];
  if (record.status !== 'complete' && record.status !== 'partial') record.status = 'partial';
  return record;
}

export async function getTrack(
  mediaKey: string,
  expected?: { promptVersion: number; asrProfile: string; timelineVersion: number },
): Promise<TrackRecord | null> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(mediaKey);
    const result = await new Promise<TrackRecord | undefined>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result as TrackRecord | undefined);
      req.onerror = () => reject(req.error);
    });
    if (!result) return null;
    const normalized = normalize(result);
    if (normalized.version !== 2) return null;
    if (normalized.timelineVersion !== TIMELINE_VERSION) return null;
    if (expected) {
      if (normalized.promptVersion !== expected.promptVersion) return null;
      // providerModel is diagnostic only: translation may come from DeepL or
      // OpenCode Go, and switching providers must keep the track usable.
      if (normalized.asrProfile !== expected.asrProfile) return null;
      if (normalized.timelineVersion !== expected.timelineVersion) return null;
    }
    return normalized;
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
  } catch {
    // Best effort; the in-memory track still works for this session.
  }
}

export async function pruneTracks(protectedMediaKey?: string): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const index = store.index('updatedAt');
    const countReq = index.count();
    countReq.onsuccess = () => {
      const total = countReq.result ?? 0;
      if (total <= MAX_TRACKS) return;
      let toDelete = total - MAX_TRACKS;
      const cursorReq = index.openKeyCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || toDelete <= 0) return;
        const key = cursor.primaryKey;
        if (key !== protectedMediaKey) {
          store.delete(key);
          toDelete--;
        }
        cursor.continue();
      };
    };
    await done(tx);
  } catch {
    // best effort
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
    gaps: record.gaps?.length ?? 0,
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

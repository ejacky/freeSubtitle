/**
 * Durable work queue for the cache-first pipeline.
 *
 * When the live pass cannot finish recognition/translation (stop pressed, ASR
 * queue overflow, provider failure), the segment audio or the untranslated text
 * is stored here so a background tick can finish the TrackRecord later.
 *
 * Budgets: at most 40 segments (~10 MB of 16 kHz WAV) and 7 days TTL. Overflow
 * keeps the newest work and reports the evicted windows so the caller can write
 * them into `TrackRecord.gaps`.
 */
export interface SegmentJob {
  id: string;
  mediaKey: string;
  timelineVersion: number;
  start: number;
  end: number;
  t0: number;
  t1: number;
  wav: ArrayBuffer;
  attempts: number;
  createdAt: number;
}

export interface TranslationJob {
  cueId: string;
  mediaKey: string;
  text: string;
  start: number;
  end: number;
  state: 'pending' | 'failed';
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
}

export const MAX_SEGMENTS = 40;
export const MAX_TRANSLATIONS = 200;
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DB_NAME = 'freeSubtitleBacklog';
const DB_VERSION = 1;
const SEGMENTS = 'segments';
const TRANSLATIONS = 'translations';

let idbFactory: IDBFactory | null = null;
let dbPromise: Promise<IDBDatabase> | null = null;

export function setIdbFactory(factory: IDBFactory | null): void {
  idbFactory = factory;
  dbPromise = null;
}

export async function resetDbForTests(): Promise<void> {
  const current = dbPromise;
  dbPromise = null;
  if (current) await current.then((db) => db.close()).catch(() => undefined);
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const factory = idbFactory ?? indexedDB;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SEGMENTS)) {
        const store = db.createObjectStore(SEGMENTS, { keyPath: ['mediaKey', 'id'] });
        store.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains(TRANSLATIONS)) {
        const store = db.createObjectStore(TRANSLATIONS, { keyPath: ['mediaKey', 'cueId'] });
        store.createIndex('createdAt', 'createdAt');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

function all<T>(store: IDBObjectStore): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
}

async function pruneOverflow<T extends { createdAt: number }>(
  db: IDBDatabase,
  storeName: string,
  max: number,
  keyOf: (row: T) => IDBValidKey,
): Promise<T[]> {
  const tx = db.transaction(storeName, 'readwrite');
  const store = tx.objectStore(storeName);
  const rows = await all<T>(store);
  const evicted = rows.length > max
    ? rows.sort((a, b) => a.createdAt - b.createdAt).slice(0, rows.length - max)
    : [];
  for (const row of evicted) store.delete(keyOf(row));
  await done(tx);
  return evicted;
}

export async function saveSegment(job: SegmentJob): Promise<{ evicted: SegmentJob[] }> {
  const db = await openDb();
  const tx = db.transaction(SEGMENTS, 'readwrite');
  tx.objectStore(SEGMENTS).put(job);
  await done(tx);
  const evicted = await pruneOverflow<SegmentJob>(db, SEGMENTS, MAX_SEGMENTS, (row) => [row.mediaKey, row.id]);
  return { evicted };
}

export async function saveTranslation(job: TranslationJob): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(TRANSLATIONS, 'readwrite');
  tx.objectStore(TRANSLATIONS).put(job);
  await done(tx);
  await pruneOverflow<TranslationJob>(db, TRANSLATIONS, MAX_TRANSLATIONS, (row) => [row.mediaKey, row.cueId]);
}

export async function listSegments(limit = 10): Promise<SegmentJob[]> {
  try {
    const db = await openDb();
    const tx = db.transaction(SEGMENTS, 'readonly');
    const rows = await all<SegmentJob>(tx.objectStore(SEGMENTS));
    return rows
      .filter((row) => Date.now() - row.createdAt <= TTL_MS)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, limit);
  } catch {
    return [];
  }
}

export async function listTranslations(limit = 10): Promise<TranslationJob[]> {
  try {
    const db = await openDb();
    const tx = db.transaction(TRANSLATIONS, 'readonly');
    const rows = await all<TranslationJob>(tx.objectStore(TRANSLATIONS));
    const now = Date.now();
    return rows
      .filter((row) => Date.now() - row.createdAt <= TTL_MS && row.nextAttemptAt <= now)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, limit);
  } catch {
    return [];
  }
}

export async function deleteSegment(mediaKey: string, id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(SEGMENTS, 'readwrite');
  tx.objectStore(SEGMENTS).delete([mediaKey, id]);
  await done(tx);
}

export async function deleteTranslation(mediaKey: string, cueId: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(TRANSLATIONS, 'readwrite');
  tx.objectStore(TRANSLATIONS).delete([mediaKey, cueId]);
  await done(tx);
}

export async function backlogCounts(): Promise<{ segments: number; translations: number }> {
  try {
    const db = await openDb();
    const tx = db.transaction([SEGMENTS, TRANSLATIONS], 'readonly');
    const segs = await all(tx.objectStore(SEGMENTS));
    const trans = await all(tx.objectStore(TRANSLATIONS));
    return { segments: segs.length, translations: trans.length };
  } catch {
    return { segments: 0, translations: 0 };
  }
}

export async function clearBacklog(mediaKey?: string): Promise<void> {
  try {
    const db = await openDb();
    for (const storeName of [SEGMENTS, TRANSLATIONS]) {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      if (mediaKey) {
        const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
          const req = store.getAllKeys();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        for (const key of keys) {
          if (Array.isArray(key) && key[0] === mediaKey) store.delete(key);
        }
      } else {
        store.clear();
      }
      await done(tx);
    }
  } catch {
    // best effort
  }
}

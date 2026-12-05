import { sha256Hex } from '../hash';

const DB_NAME = 'freeSubtitle';
const DB_VERSION = 2;
const STORE = 'translations';

interface CacheRecord {
  key: string;
  zh: string;
  provider?: string;
  createdAt: number;
  lastAccessAt: number;
  hits: number;
  promptVersion: number;
}

interface Touch {
  hits: number;
  lastAccessAt: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;
let idbFactory: IDBFactory | null = null;
let writesSincePrune = 0;
const pendingTouches = new Map<string, Touch>();
let touchTimer: ReturnType<typeof setTimeout> | undefined;

export interface CacheStats {
  hits: number;
  misses: number;
  evictions: number;
  expired: number;
  touchWrites: number;
}

const counters: CacheStats = { hits: 0, misses: 0, evictions: 0, expired: 0, touchWrites: 0 };

export function cacheStats(): CacheStats {
  return { ...counters };
}

export function setIdbFactory(factory: IDBFactory | null): void {
  idbFactory = factory;
  dbPromise = null;
}

export async function resetDbForTests(): Promise<void> {
  if (touchTimer) clearTimeout(touchTimer);
  touchTimer = undefined;
  pendingTouches.clear();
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
      const store = db.objectStoreNames.contains(STORE)
        ? req.transaction!.objectStore(STORE)
        : db.createObjectStore(STORE, { keyPath: 'key' });
      if (!store.indexNames.contains('createdAt')) store.createIndex('createdAt', 'createdAt');
      if (!store.indexNames.contains('lastAccessAt')) store.createIndex('lastAccessAt', 'lastAccessAt');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
  });
  return dbPromise;
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export async function makeCacheKey(parts: {
  version: number;
  provider?: string;
  targetLang: string;
  source: string;
  context?: string[];
  glossary?: string;
}): Promise<string> {
  const normalized = [
    `v${parts.version}`,
    parts.provider ?? '',
    parts.targetLang,
    parts.source.replace(/\s+/g, ' ').trim(),
    (parts.context ?? []).join('\n').slice(-500),
    (parts.glossary ?? '').slice(0, 500),
  ].join('\u241f');
  return sha256Hex(normalized);
}

function scheduleTouchFlush(): void {
  if (touchTimer) return;
  touchTimer = setTimeout(() => {
    touchTimer = undefined;
    void flushTouches();
  }, 5000);
}

export async function flushTouches(): Promise<void> {
  if (pendingTouches.size === 0) return;
  const batch = [...pendingTouches.entries()];
  pendingTouches.clear();
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    for (const [key, touch] of batch) {
      const get = store.get(key);
      get.onsuccess = () => {
        const record = get.result as CacheRecord | undefined;
        if (!record) return;
        record.hits = Math.max(record.hits ?? 0, touch.hits);
        record.lastAccessAt = Math.max(record.lastAccessAt ?? record.createdAt, touch.lastAccessAt);
        store.put(record);
        counters.touchWrites++;
      };
    }
    await txDone(tx);
  } catch {
    // best effort
  }
}

export async function getCached(
  key: string,
  ttlDays: number,
): Promise<{ zh: string; provider?: string } | null> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(key);
    const record = await new Promise<CacheRecord | undefined>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result as CacheRecord | undefined);
      req.onerror = () => reject(req.error);
    });
    await txDone(tx);
    if (!record) {
      counters.misses++;
      return null;
    }
    const ageMs = Date.now() - record.createdAt;
    if (ttlDays > 0 && ageMs > ttlDays * 86_400_000) {
      counters.expired++;
      await deleteKey(key);
      return null;
    }
    const touch = pendingTouches.get(key);
    pendingTouches.set(key, {
      hits: (touch?.hits ?? record.hits ?? 0) + 1,
      lastAccessAt: Date.now(),
    });
    scheduleTouchFlush();
    counters.hits++;
    return { zh: record.zh, provider: record.provider };
  } catch {
    counters.misses++;
    return null;
  }
}

async function deleteKey(key: string): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    await txDone(tx);
  } catch {
    // ignore
  }
}

export async function putCached(
  key: string,
  zh: string,
  provider?: string,
  maxEntries = 20_000,
  ttlDays = 30,
  promptVersion = 1,
): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    const now = Date.now();
    tx.objectStore(STORE).put({
      key,
      zh,
      provider,
      createdAt: now,
      lastAccessAt: now,
      hits: 0,
      promptVersion,
    } satisfies CacheRecord);
    await txDone(tx);
    writesSincePrune++;
    if (writesSincePrune >= 200) {
      writesSincePrune = 0;
      await pruneCache(maxEntries, ttlDays, promptVersion);
    }
  } catch {
    // Cache is best-effort.
  }
}

export async function pruneCache(
  maxEntries: number,
  ttlDays: number,
  promptVersion = 1,
): Promise<void> {
  await flushTouches();
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const now = Date.now();
    const ttlMs = ttlDays > 0 ? ttlDays * 86_400_000 : Infinity;

    const expiredCursor = store.index('createdAt').openCursor();
    expiredCursor.onsuccess = () => {
      const cursor = expiredCursor.result;
      if (!cursor) return;
      const record = cursor.value as CacheRecord;
      if (record.promptVersion !== promptVersion || now - record.createdAt > ttlMs) {
        store.delete(cursor.primaryKey);
        counters.expired++;
      }
      cursor.continue();
    };

    await txDone(tx);

    const countTx = db.transaction(STORE, 'readwrite');
    const countStore = countTx.objectStore(STORE);
    const countReq = countStore.count();
    countReq.onsuccess = () => {
      let remaining = countReq.result ?? 0;
      if (remaining <= maxEntries) return;
      const lru = countStore.index('lastAccessAt').openCursor();
      lru.onsuccess = () => {
        const cursor = lru.result;
        if (!cursor || remaining <= maxEntries) return;
        countStore.delete(cursor.primaryKey);
        counters.evictions++;
        remaining--;
        cursor.continue();
      };
    };
    await txDone(countTx);
  } catch {
    // ignore
  }
}

export async function clearCache(): Promise<void> {
  try {
    if (touchTimer) clearTimeout(touchTimer);
    touchTimer = undefined;
    pendingTouches.clear();
    const db = await openDb();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    await txDone(tx);
  } catch {
    // ignore
  }
}

export async function cacheCount(): Promise<number> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).count();
    return await new Promise<number>((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return 0;
  }
}

import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  startAfter,
  writeBatch,
  type DocumentData,
  type QueryDocumentSnapshot
} from 'firebase/firestore';
import { db, FIREBASE_PROJECT_ID } from './firebase.ts';
import type {
  FirestoreBatchDetail,
  FirestoreBatchIndexItem,
  FirestoreLectureItem
} from '../types.ts';

// Cache & cooldown windows designed for Firebase Spark (50k reads/day, 20k writes/day)
export const BATCH_INDEX_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
export const BATCH_DETAIL_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
export const LECTURES_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const REFRESH_COOLDOWN_MS = 60 * 1000; // 1 minute
export const LECTURES_PAGE_SIZE = 20;

const STORAGE_PREFIX = `${FIREBASE_PROJECT_ID}_fs_v1_`;
const BATCH_INDEX_CACHE_KEY = `${STORAGE_PREFIX}batch_index`;
const BATCH_DETAIL_KEY_PREFIX = `${STORAGE_PREFIX}batch_detail_`;
const LECTURES_KEY_PREFIX = `${STORAGE_PREFIX}lectures_`;
const COOLDOWN_KEY_PREFIX = `${STORAGE_PREFIX}cooldown_`;

interface TimedCache<T> {
  data: T;
  fetchedAt: number;
}

interface StoredLecturesCache {
  lectures: FirestoreLectureItem[];
  hasMore: boolean;
  lastOrder: number | null;
  lastId: string | null;
  usedOrderBy: boolean;
}

const memoryCache = new Map<string, TimedCache<unknown>>();
const inFlightRequests = new Map<string, Promise<unknown>>();
const lectureCursorRefs = new Map<string, QueryDocumentSnapshot<DocumentData>>();

function readStorage<T>(key: string): TimedCache<T> | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TimedCache<T>;
    if (!parsed || typeof parsed.fetchedAt !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeStorage<T>(key: string, value: TimedCache<T>): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors gracefully
  }
}

function getCached<T>(key: string, ttlMs: number): TimedCache<T> | null {
  const mem = memoryCache.get(key) as TimedCache<T> | undefined;
  if (mem && Date.now() - mem.fetchedAt < ttlMs) {
    return mem;
  }
  const disk = readStorage<T>(key);
  if (disk && Date.now() - disk.fetchedAt < ttlMs) {
    memoryCache.set(key, disk);
    return disk;
  }
  return null;
}

function setCached<T>(key: string, data: T): TimedCache<T> {
  const entry: TimedCache<T> = { data, fetchedAt: Date.now() };
  memoryCache.set(key, entry);
  writeStorage(key, entry);
  return entry;
}

export function getRefreshCooldownRemainingMs(scope: string): number {
  const key = `${COOLDOWN_KEY_PREFIX}${scope}`;
  try {
    const lastTs = Number(localStorage.getItem(key) || '0');
    if (!Number.isFinite(lastTs) || lastTs <= 0) return 0;
    const elapsed = Date.now() - lastTs;
    return elapsed < REFRESH_COOLDOWN_MS ? REFRESH_COOLDOWN_MS - elapsed : 0;
  } catch {
    return 0;
  }
}

function markRefreshedNow(scope: string): void {
  const key = `${COOLDOWN_KEY_PREFIX}${scope}`;
  try {
    localStorage.setItem(key, String(Date.now()));
  } catch {}
}

function toIsoString(val: unknown): string | undefined {
  if (!val) return undefined;
  if (typeof val === 'string') return val;
  if (typeof val === 'number') {
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  if (typeof val === 'object') {
    const obj = val as { toDate?: () => Date; seconds?: number };
    if (typeof obj.toDate === 'function') {
      try {
        return obj.toDate().toISOString();
      } catch {
        return undefined;
      }
    }
    if (typeof obj.seconds === 'number') {
      return new Date(obj.seconds * 1000).toISOString();
    }
  }
  return undefined;
}

export function formatFirestoreError(err: unknown): string {
  const e = err as { code?: string; message?: string };
  const code = String(e?.code || '').toLowerCase();
  const msg = String(e?.message || 'Unable to load data from Firestore.');
  const lowerMsg = msg.toLowerCase();

  if (
    lowerMsg.includes('permission denied on the service') ||
    lowerMsg.includes('api has not been used') ||
    lowerMsg.includes('is disabled') ||
    lowerMsg.includes('cloud firestore api')
  ) {
    return `Cloud Firestore API is not enabled or the (default) Firestore database is not created yet in Firebase Console (project: ${FIREBASE_PROJECT_ID}). Also check API key restrictions.`;
  }
  if (code.includes('permission-denied') || lowerMsg.includes('missing or insufficient permissions')) {
    return 'Firestore permission denied. In Firebase Console -> Firestore Database -> Rules, allow read on meta/batchIndex, batches, and lectures (see firestore.rules).';
  }
  if (code.includes('resource-exhausted') || /quota/i.test(msg)) {
    return 'Daily Firebase free quota reached. Please try again after quota resets (cached data remains available).';
  }
  if (code.includes('unavailable') || /offline/i.test(msg)) {
    return 'You appear to be offline or Firestore is temporarily unreachable. Please retry.';
  }
  if (code.includes('not-found')) {
    return 'Requested Firestore document or database was not found. Create the (default) Firestore database in Firebase Console.';
  }
  return msg;
}

function normalizeBatchIndexList(data: DocumentData | undefined): FirestoreBatchIndexItem[] {
  if (!data) return [];
  const rawList = Array.isArray(data.items)
    ? data.items
    : Array.isArray(data.batches)
    ? data.batches
    : Array.isArray(data.list)
    ? data.list
    : [];

  const seen = new Set<string>();
  const normalized: FirestoreBatchIndexItem[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const id = String(obj.id || '').trim();
    const name = String(obj.name || obj.title || '').trim();
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    normalized.push({
      id,
      name,
      thumbnail: String(obj.thumbnail || '').trim(),
      category: String(obj.category || 'General').trim() || 'General',
      ...(obj.isFree !== undefined ? { isFree: Boolean(obj.isFree) } : {})
    });
  }
  return normalized;
}

export interface FetchBatchIndexResult {
  items: FirestoreBatchIndexItem[];
  exists: boolean;
  fromCache: boolean;
  cooldownRemainingMs: number;
}

/**
 * Loads ONLY 1 Firestore document: meta/batchIndex
 * Cached for 1 hour in memory + localStorage (+ Firestore persistentLocalCache).
 */
export async function fetchBatchIndex(options: { forceRefresh?: boolean } = {}): Promise<FetchBatchIndexResult> {
  const { forceRefresh = false } = options;
  const cached = getCached<{ items: FirestoreBatchIndexItem[]; exists: boolean }>(
    BATCH_INDEX_CACHE_KEY,
    BATCH_INDEX_CACHE_TTL_MS
  );
  // Don't hold onto an empty/missing index result for a full hour
  const isUsableCache =
    Boolean(cached) &&
    (cached!.data.items.length > 0 || Date.now() - cached!.fetchedAt < 30_000);

  if (forceRefresh) {
    const remaining = getRefreshCooldownRemainingMs('batchIndex');
    if (remaining > 0 && isUsableCache && cached) {
      return {
        items: cached.data.items,
        exists: cached.data.exists,
        fromCache: true,
        cooldownRemainingMs: remaining
      };
    }
  } else if (isUsableCache && cached) {
    return {
      items: cached.data.items,
      exists: cached.data.exists,
      fromCache: true,
      cooldownRemainingMs: 0
    };
  }

  const inflightKey = 'meta/batchIndex';
  const existingPromise = inFlightRequests.get(inflightKey) as
    | Promise<FetchBatchIndexResult>
    | undefined;
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<FetchBatchIndexResult> => {
    try {
      const snap = await getDoc(doc(db, 'meta', 'batchIndex'));
      const exists = snap.exists();
      const items = exists ? normalizeBatchIndexList(snap.data()) : [];
      setCached(BATCH_INDEX_CACHE_KEY, { items, exists });
      if (items.length > 0) {
        markRefreshedNow('batchIndex');
      }
      return {
        items,
        exists,
        fromCache: false,
        cooldownRemainingMs: 0
      };
    } finally {
      inFlightRequests.delete(inflightKey);
    }
  })();

  inFlightRequests.set(inflightKey, task);
  return task;
}

/**
 * Fetches single batch detail doc batches/{batchId} (1 read, cached for 1 hour).
 */
export async function fetchBatchDetail(
  batchId: string,
  options: { forceRefresh?: boolean } = {}
): Promise<FirestoreBatchDetail | null> {
  const id = String(batchId || '').trim();
  if (!id) return null;

  const cacheKey = `${BATCH_DETAIL_KEY_PREFIX}${id}`;
  if (!options.forceRefresh) {
    const cached = getCached<FirestoreBatchDetail | null>(cacheKey, BATCH_DETAIL_CACHE_TTL_MS);
    if (cached) return cached.data;
  }

  const inflightKey = `batches/${id}`;
  const existingPromise = inFlightRequests.get(inflightKey) as
    | Promise<FirestoreBatchDetail | null>
    | undefined;
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<FirestoreBatchDetail | null> => {
    try {
      const snap = await getDoc(doc(db, 'batches', id));
      if (!snap.exists()) {
        setCached(cacheKey, null);
        return null;
      }
      const d = snap.data() as Record<string, unknown>;
      const detail: FirestoreBatchDetail = {
        id: snap.id,
        name: String(d.name || d.title || 'Untitled Batch').trim(),
        description: String(d.description || d.summary || '').trim(),
        thumbnail: String(d.thumbnail || '').trim(),
        category: String(d.category || 'General').trim() || 'General',
        isFree: Boolean(d.isFree),
        createdAt: toIsoString(d.createdAt)
      };
      setCached(cacheKey, detail);
      return detail;
    } finally {
      inFlightRequests.delete(inflightKey);
    }
  })();

  inFlightRequests.set(inflightKey, task);
  return task;
}

function mapLectureSnapshot(docSnap: QueryDocumentSnapshot<DocumentData>): FirestoreLectureItem {
  const d = docSnap.data() as Record<string, unknown>;
  const rawOrder = Number(d.order);
  return {
    id: docSnap.id,
    title: String(d.title || 'Untitled Lecture').trim(),
    videoUrl: String(d.videoUrl || d.url || '').trim(),
    subject: String(d.subject || 'General').trim() || 'General',
    order: Number.isFinite(rawOrder) ? rawOrder : 0,
    createdAt: toIsoString(d.createdAt)
  };
}

export interface FetchLecturesResult {
  lectures: FirestoreLectureItem[];
  hasMore: boolean;
  fromCache: boolean;
  cooldownRemainingMs: number;
}

/**
 * Loads paginated lectures (20 per page) from batches/{batchId}/lectures.
 * Strictly uses getDocs + limit(20) + startAfter (NEVER onSnapshot).
 * Cached for 30 minutes per batch.
 */
export async function fetchBatchLectures(
  batchId: string,
  options: { loadMore?: boolean; forceRefresh?: boolean } = {}
): Promise<FetchLecturesResult> {
  const id = String(batchId || '').trim();
  const { loadMore = false, forceRefresh = false } = options;
  if (!id) {
    return { lectures: [], hasMore: false, fromCache: true, cooldownRemainingMs: 0 };
  }

  const cacheKey = `${LECTURES_KEY_PREFIX}${id}`;
  const cooldownScope = `lectures_${id}`;
  const cached = getCached<StoredLecturesCache>(cacheKey, LECTURES_CACHE_TTL_MS);

  if (!loadMore) {
    if (forceRefresh) {
      const remaining = getRefreshCooldownRemainingMs(cooldownScope);
      if (remaining > 0 && cached) {
        return {
          lectures: cached.data.lectures,
          hasMore: cached.data.hasMore,
          fromCache: true,
          cooldownRemainingMs: remaining
        };
      }
    } else if (cached) {
      return {
        lectures: cached.data.lectures,
        hasMore: cached.data.hasMore,
        fromCache: true,
        cooldownRemainingMs: 0
      };
    }
  }

  const inflightKey = `lectures/${id}/${loadMore ? 'more' : 'first'}`;
  const existingPromise = inFlightRequests.get(inflightKey) as
    | Promise<FetchLecturesResult>
    | undefined;
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<FetchLecturesResult> => {
    try {
      const colRef = collection(db, 'batches', id, 'lectures');
      const existingLectures = loadMore && cached ? cached.data.lectures : [];
      const prevUsedOrderBy = cached?.data.usedOrderBy ?? true;
      const lastSnap = loadMore ? lectureCursorRefs.get(id) : undefined;
      const lastOrder = loadMore ? cached?.data.lastOrder : null;

      let docs: QueryDocumentSnapshot<DocumentData>[] = [];
      let usedOrderBy = prevUsedOrderBy;

      if (!loadMore) {
        try {
          const q = query(colRef, orderBy('order', 'asc'), limit(LECTURES_PAGE_SIZE));
          const snap = await getDocs(q);
          docs = snap.docs;
          usedOrderBy = true;
        } catch {
          // Fallback if docs lack `order` field or index is unavailable
          const fallbackQ = query(colRef, limit(LECTURES_PAGE_SIZE));
          const snap = await getDocs(fallbackQ);
          docs = snap.docs;
          usedOrderBy = false;
        }
      } else if (lastSnap) {
        const q = usedOrderBy
          ? query(colRef, orderBy('order', 'asc'), startAfter(lastSnap), limit(LECTURES_PAGE_SIZE))
          : query(colRef, startAfter(lastSnap), limit(LECTURES_PAGE_SIZE));
        const snap = await getDocs(q);
        docs = snap.docs;
      } else if (usedOrderBy && lastOrder !== null && lastOrder !== undefined) {
        const q = query(colRef, orderBy('order', 'asc'), startAfter(lastOrder), limit(LECTURES_PAGE_SIZE));
        const snap = await getDocs(q);
        docs = snap.docs;
      } else {
        // Re-fetch from start only if cursor was lost after tab reload and orderBy is unavailable
        const q = query(colRef, limit(LECTURES_PAGE_SIZE));
        const snap = await getDocs(q);
        docs = snap.docs;
        usedOrderBy = false;
      }

      const newItems = docs.map(mapLectureSnapshot);
      const seenIds = new Set(existingLectures.map((l) => l.id));
      const mergedLectures = [
        ...existingLectures,
        ...newItems.filter((l) => !seenIds.has(l.id))
      ];
      const hasMore = docs.length === LECTURES_PAGE_SIZE;
      const newLastDoc = docs[docs.length - 1];
      if (newLastDoc) {
        lectureCursorRefs.set(id, newLastDoc);
      }
      const nextLastOrder =
        newItems.length > 0 ? newItems[newItems.length - 1].order : cached?.data.lastOrder ?? null;
      const nextLastId = newLastDoc ? newLastDoc.id : cached?.data.lastId ?? null;

      setCached<StoredLecturesCache>(cacheKey, {
        lectures: mergedLectures,
        hasMore,
        lastOrder: nextLastOrder,
        lastId: nextLastId,
        usedOrderBy
      });

      if (!loadMore) {
        markRefreshedNow(cooldownScope);
      }

      return {
        lectures: mergedLectures,
        hasMore,
        fromCache: false,
        cooldownRemainingMs: 0
      };
    } finally {
      inFlightRequests.delete(inflightKey);
    }
  })();

  inFlightRequests.set(inflightKey, task);
  return task;
}

export interface ImportResult {
  imported: boolean;
  count: number;
  message: string;
}

/**
 * One-time safe import of existing PUBLIC batch catalog metadata (/batches.json)
 * ONLY runs when Firestore is completely empty (neither meta/batchIndex nor any batches doc exists).
 * Never overwrites or deletes existing Firestore data.
 */
export async function importExistingDataIfEmpty(): Promise<ImportResult> {
  // 1. Check meta/batchIndex (1 read)
  const indexSnap = await getDoc(doc(db, 'meta', 'batchIndex'));
  if (indexSnap.exists() && normalizeBatchIndexList(indexSnap.data()).length > 0) {
    return {
      imported: false,
      count: 0,
      message: 'Firestore already has batch data in meta/batchIndex. Nothing was overwritten.'
    };
  }

  // 2. Check batches collection with limit(1) (max 1 read)
  const existingBatchesSnap = await getDocs(query(collection(db, 'batches'), limit(1)));
  if (!existingBatchesSnap.empty) {
    return {
      imported: false,
      count: 0,
      message: 'Firestore already has documents in batches. Nothing was overwritten.'
    };
  }

  // 3. Load public batch catalog metadata (no passwords, no user credentials)
  const res = await fetch('/batches.json', { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Could not load existing batch catalog (HTTP ${res.status}).`);
  }
  const json = (await res.json()) as {
    new?: Array<Record<string, unknown>>;
    old?: Array<Record<string, unknown>>;
  };
  const rawList = [...(Array.isArray(json.new) ? json.new : []), ...(Array.isArray(json.old) ? json.old : [])];

  const seen = new Set<string>();
  const cleanIndexItems: FirestoreBatchIndexItem[] = [];
  const detailPayloads: Array<{
    id: string;
    name: string;
    description: string;
    thumbnail: string;
    category: string;
    isFree: boolean;
  }> = [];

  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim();
    const name = String(raw.title || raw.name || '').trim();
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const thumbnail = String(raw.thumbnail || '').trim();
    const category = String(raw.category || 'General').trim() || 'General';
    const isFree = Boolean(raw.isFree || raw.access === 'free');
    const description = String(raw.summary || raw.description || '').trim();

    cleanIndexItems.push({ id, name, thumbnail, category, isFree });
    detailPayloads.push({ id, name, description, thumbnail, category, isFree });
  }

  if (cleanIndexItems.length === 0) {
    return {
      imported: false,
      count: 0,
      message: 'No existing batch records found to import.'
    };
  }

  // 4. Write meta/batchIndex (1 write) + batches/{batchId} in chunks of 450
  const metaBatch = writeBatch(db);
  metaBatch.set(doc(db, 'meta', 'batchIndex'), {
    items: cleanIndexItems,
    updatedAt: serverTimestamp()
  });
  await metaBatch.commit();

  const CHUNK_SIZE = 450;
  for (let i = 0; i < detailPayloads.length; i += CHUNK_SIZE) {
    const chunk = detailPayloads.slice(i, i + CHUNK_SIZE);
    const wb = writeBatch(db);
    for (const item of chunk) {
      wb.set(doc(db, 'batches', item.id), {
        name: item.name,
        description: item.description,
        thumbnail: item.thumbnail,
        category: item.category,
        isFree: item.isFree,
        createdAt: serverTimestamp()
      });
    }
    await wb.commit();
  }

  // Refresh local cache with the newly imported index
  setCached(BATCH_INDEX_CACHE_KEY, { items: cleanIndexItems, exists: true });
  markRefreshedNow('batchIndex');

  return {
    imported: true,
    count: cleanIndexItems.length,
    message: `Imported ${cleanIndexItems.length} batches into Firestore successfully.`
  };
}

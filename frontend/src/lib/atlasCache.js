// Lightweight, zero-dependency L1 memory + IndexedDB + BroadcastChannel caching layer
const DB_NAME = "atlas_intelligence_cache";
const DB_VERSION = 2;
const STORE_NAME = "catalogues";
export const CACHE_SCHEMA_VERSION = 3;
let activeScope = null;
let preferenceOwner = null;
const preferenceFields = new Set(["appTypeFilter","selectedListId","selectedPublisher","selectedPricing","selectedStatus","sortBy","dateBasisV3","dateBasisV2","dateBasis","durationPreset","customStartDate","customEndDate","includeUnknownDates","windowRange","appType","competitorId","activeSubTab","trendMode","showSingleCompetitor","genreMode","genreSignalFilter"]);
export function setPreferenceOwner(user) {
  // Only a server-verified account and its permission set may own defaults.
  const ids = user?.permissions?.allowedCompetitorIds;
  const tabs = user?.permissions?.allowedTabs;
  preferenceOwner = user?.id ? `atlas_filters_v1:${user.id}:${user.role}:${(ids || []).map(Number).sort((a,b)=>a-b).join(",")}:${(tabs || []).slice().sort().join(",")}` : null;
}
const preferenceKey = key => preferenceOwner && ["play_view","amazon_view","summary_view_v2","summary_view"].includes(key) ? preferenceOwner + ":" + key : null;
export function setCacheScope(scope) { if(scope !== activeScope){activeScope=scope||null;memoryCatalogueCache.clear();viewUiStateCache.clear();recentCataloguePages.clear();} }
const scopedKey=key=>activeScope?activeScope+":"+key:null;

const memoryCatalogueCache = new Map();
const viewUiStateCache = new Map();
const recentCataloguePages = new Map();
const recentPageKey = (platform, query) => scopedKey("recent:" + platform + ":" + query);
export function getRecentCataloguePage(platform, query) {
  const key = recentPageKey(platform, query), entry = key && recentCataloguePages.get(key);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > 45000) { recentCataloguePages.delete(key); return null; }
  return entry.data;
}
export function clearRecentCataloguePages(platform, keepRevision) {
  const prefix = scopedKey("recent:" + platform + ":");
  if (!prefix) return;
  for (const [key, entry] of recentCataloguePages) {
    if (key.startsWith(prefix) && (!keepRevision || entry.data.pagination?.revision !== keepRevision)) recentCataloguePages.delete(key);
  }
}
export function rememberRecentCataloguePage(platform, query, data) {
  const key = recentPageKey(platform, query);
  if (!key || !data.pagination || data.pagination.offset !== 0 || data.games.length > 150 || query.length > 2048) return;
  clearRecentCataloguePages(platform, data.pagination.revision);
  recentCataloguePages.delete(key);
  recentCataloguePages.set(key, { data, savedAt: Date.now() });
  while (recentCataloguePages.size > 12) recentCataloguePages.delete(recentCataloguePages.keys().next().value);
}


export function getMemoryCatalogue(key) {
  key = scopedKey(key); if (!key) return null;
  return memoryCatalogueCache.get(key) || null;
}

export function markCatalogueValidated(key) {
  key = scopedKey(key); if (!key) return;
  const existing = memoryCatalogueCache.get(key);
  if (existing) {
    existing.lastValidatedAt = Date.now();
  }
}

export function getViewUiState(key, defaults = {}) {
  const diskKey = preferenceKey(key);
  key = scopedKey(key); if (!key) return {...defaults};
  let disk = {};
  if (diskKey) try { const value=JSON.parse(localStorage.getItem(diskKey)||"{}"); if(value && typeof value==="object" && !Array.isArray(value)) disk=Object.fromEntries(Object.entries(value).filter(([k,v])=>preferenceFields.has(k)&&["string","number","boolean"].includes(typeof v))); } catch {}
  const saved = viewUiStateCache.get(key);
  return { ...defaults, ...disk, ...saved };
}

export function setViewUiState(key, partial) {
  const diskKey=preferenceKey(key);
  key = scopedKey(key); if (!key) return;
  const prev = viewUiStateCache.get(key) || {};
  const next={ ...prev, ...partial };
  viewUiStateCache.set(key,next);
  if(diskKey) try { const sanitized=Object.fromEntries(Object.entries(next).filter(([k,v])=>preferenceFields.has(k)&&["string","number","boolean"].includes(typeof v)&&String(v).length<80));const serialized=JSON.stringify(sanitized);if(localStorage.getItem(diskKey)!==serialized)localStorage.setItem(diskKey,serialized); } catch {}
}

let dbPromise = null;

function getDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof window === "undefined" || !window.indexedDB) {
      return resolve(null);
    }
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "key" });
        } else {
          // Purge pre-security, unscoped catalog data.
          e.target.transaction.objectStore(STORE_NAME).clear();
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        console.warn("[AtlasCache] IndexedDB open error:", req.error);
        resolve(null);
      };
    } catch (err) {
      console.warn("[AtlasCache] IndexedDB initialization error:", err);
      resolve(null);
    }
  });
  return dbPromise;
}

export async function getCachedCatalogue(key) {
  key = scopedKey(key); if (!key) return null;
  const mem = memoryCatalogueCache.get(key);
  if (mem) return mem;
  try {
    const db = await getDB();
    if (!db) return null;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => {
        const res = req.result || null;
        if (res && res.schemaVersion !== CACHE_SCHEMA_VERSION) {
          return resolve(null);
        }
        if (!activeScope || !key.startsWith(activeScope+":")) return resolve(null);
        if (res && !memoryCatalogueCache.has(key)) {
          memoryCatalogueCache.set(key, { ...res, lastValidatedAt: 0 });
        }
        resolve(res);
      };
      req.onerror = () => resolve(null);
    });
  } catch (err) {
    console.warn(`[AtlasCache] Failed to read ${key} from IndexedDB:`, err);
    return null;
  }
}

export async function setCachedCatalogue(key, data, etag) {
  key = scopedKey(key); if (!key) return false;
  const entry = {
    key,
    data,
    etag: etag ?? memoryCatalogueCache.get(key)?.etag ?? null,
    schemaVersion: CACHE_SCHEMA_VERSION,
    updatedAt: Date.now(),
    lastValidatedAt: Date.now()
  };
  memoryCatalogueCache.set(key, entry);
  try {
    const db = await getDB();
    if (!db || !activeScope || !key.startsWith(activeScope+":")) return false;
    return new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const req = store.put({
        key,
        data,
        etag: entry.etag,
        schemaVersion: CACHE_SCHEMA_VERSION,
        updatedAt: entry.updatedAt
      });
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
    });
  } catch (err) {
    console.warn(`[AtlasCache] Failed to write ${key} to IndexedDB:`, err);
    return false;
  }
}

export async function clearCachedCatalogue(key) {
  key = scopedKey(key); if (!key) return;
  if (!key) return;
  memoryCatalogueCache.delete(key);
  try {
    const db = await getDB();
    if (!db) return;
    await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  } catch {
    // Ignore IndexedDB delete errors
  }
}

export async function clearCachedCataloguesByPrefix(prefix) {
  prefix = scopedKey(prefix); if (!prefix) return;
  for (const k of [...memoryCatalogueCache.keys()]) {
    if (String(k).startsWith(prefix)) {
      memoryCatalogueCache.delete(k);
    }
  }
  try {
    const db = await getDB();
    if (!db) return;
    await new Promise((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const keysReq = store.getAllKeys();
      keysReq.onsuccess = () => {
        const keys = Array.isArray(keysReq.result) ? keysReq.result : [];
        for (const k of keys) {
          if (String(k).startsWith(prefix)) {
            store.delete(k);
          }
        }
      };
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  } catch (err) {
    console.warn(`[AtlasCache] Failed to clear prefix ${prefix} from IndexedDB:`, err);
  }
}

// Multi-tab synchronization
let channel = null;
function getChannel() {
  if (typeof window === "undefined" || !("BroadcastChannel" in window)) return null;
  if (!channel) {
    try {
      channel = new BroadcastChannel("atlas_catalogue_sync");
    } catch {
      return null;
    }
  }
  return channel;
}

export function broadcastCatalogueUpdate(platform, etag) {
  try {
    const ch = getChannel();
    if (ch && activeScope) {
      ch.postMessage({ type: "CATALOGUE_UPDATED", scope:activeScope, platform, etag, timestamp: Date.now() });
    }
  } catch {
    // Ignore BroadcastChannel errors
  }
}

export function onCatalogueUpdate(callback) {
  const ch = getChannel();
  if (!ch) return () => {};
  const handler = (event) => {
    if (event.data && event.data.type === "CATALOGUE_UPDATED" && activeScope && event.data.scope===activeScope) {
      callback(event.data);
    }
  };
  ch.addEventListener("message", handler);
  return () => ch.removeEventListener("message", handler);
}

export async function purgeSessionCache() {
  const scope=activeScope;
  setCacheScope(null);
  if(!scope)return;
  try {
    const db=await getDB();if(!db)return;
    await new Promise(resolve=>{
      const tx=db.transaction(STORE_NAME,"readwrite"),store=tx.objectStore(STORE_NAME),req=store.getAllKeys();
      req.onsuccess=()=>{for(const key of req.result||[])if(String(key).startsWith(scope+":"))store.delete(key);};
      tx.oncomplete=tx.onerror=tx.onabort=resolve;
    });
  }catch{/* storage may be unavailable */}
}

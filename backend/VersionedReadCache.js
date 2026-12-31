// Server-only, bounded read cache. Older generations can never populate
// the cache after a hard mutation. Large reads optionally drain before retry.
function createVersionedReadCache({ ttlMs = 90_000, maxEntries = 8, staleMs = 0, serializeInvalidations = false, retryDelayMs = 5000, runBackground = fn => fn(), now = Date.now } = {}) {
  let generation = 0, dataGeneration = 0;
  const entries = new Map();
  const pending = new Map();
  function invalidate() {
    generation++;
    dataGeneration++;
    entries.clear();
    if (!serializeInvalidations) pending.clear();
  }
  // Only for data-only mutations (e.g. country scan results). Membership
  // and permission changes must continue to use invalidate().
  function markStale() {
    dataGeneration++;
    for (const entry of entries.values()) entry.expiresAt = Math.min(entry.expiresAt, now());
  }
  async function read(key, loader, { fresh = false, allowStale = true, retryDirty = true } = {}) {
    const entry = entries.get(key);
    if (!fresh && entry && entry.expiresAt > now()) return entry.value;
    const serveStale = allowStale && !fresh && entry && entry.expiresAt + staleMs > now();
    const active = pending.get(key);
    if (active) {
      if (active.generation !== generation) {
        // A hard mutation invalidated this work. Wait for it to drain, but
        // never use its value for a request from the new generation.
        try { await active.promise; } catch {}
        return read(key, loader, { fresh, allowStale, retryDirty });
      }
      if (fresh && retryDirty && active.dataGeneration !== dataGeneration) {
        try { await active.promise; } catch {}
        return read(key, loader, { fresh, allowStale, retryDirty: false });
      }
      return serveStale ? entry.value : active.promise;
    }
    if (serveStale && entry.retryAt > now()) return entry.value;
    const startedGeneration = generation;
    const startedDataGeneration = dataGeneration;
    const work = Promise.resolve().then(() => serveStale ? runBackground(loader) : loader()).then(value => {
      if (startedGeneration === generation) {
        entries.delete(key);
        entries.set(key, { value, expiresAt: now() + (startedDataGeneration === dataGeneration ? ttlMs : Math.min(ttlMs, 5000)) });
        while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      }
      return value;
    }).catch(error => {
      if (startedGeneration === generation && entry && entries.get(key) === entry)
        entry.retryAt = now() + retryDelayMs;
      throw error;
    }).finally(() => {
      if (pending.get(key)?.promise === work) pending.delete(key);
    });
    pending.set(key, { promise: work, generation: startedGeneration, dataGeneration: startedDataGeneration });
    if (serveStale) {
      // A natural TTL refresh must not block a search on slow database I/O.
      // Hard invalidation still removes the old value immediately.
      void work.catch(() => {});
      return entry.value;
    }
    return work;
  }
  return { read, invalidate, markStale };
}
// Keep an invalid/empty permission scope distinct from unrestricted access.
function catalogueScopeKey(allowed) {
  return allowed === null ? 'all' : 'scope:' + [...allowed].map(Number).sort((a, b) => a - b).join(',');
}
module.exports = { createVersionedReadCache, catalogueScopeKey };

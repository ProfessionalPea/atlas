// Server-only, bounded read cache. Invalidations detach in-flight work so an
// older generation can never populate the cache after a mutation.
function createVersionedReadCache({ ttlMs = 90_000, maxEntries = 8, now = Date.now } = {}) {
  let generation = 0;
  const entries = new Map();
  const pending = new Map();
  function invalidate() {
    generation++;
    entries.clear();
    pending.clear();
  }
  async function read(key, loader, { fresh = false } = {}) {
    const entry = entries.get(key);
    if (!fresh && entry && entry.expiresAt > now()) return entry.value;
    if (pending.has(key)) return pending.get(key);
    const startedGeneration = generation;
    const work = Promise.resolve().then(loader).then(value => {
      if (startedGeneration === generation) {
        entries.delete(key);
        entries.set(key, { value, expiresAt: now() + ttlMs });
        while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      }
      return value;
    }).finally(() => {
      if (pending.get(key) === work) pending.delete(key);
    });
    pending.set(key, work);
    return work;
  }
  return { read, invalidate };
}
// Keep an invalid/empty permission scope distinct from unrestricted access.
function catalogueScopeKey(allowed) {
  return allowed === null ? 'all' : 'scope:' + [...allowed].map(Number).sort((a, b) => a - b).join(',');
}
module.exports = { createVersionedReadCache, catalogueScopeKey };

// Keep only a bounded number of already-scoped payload references. A snapshot
// survives ordinary cache rotation, never a permission/membership invalidation.
function createCatalogueSnapshots({ ttlMs = 300_000, maxEntries = 6, maxRows = 50_000, now = Date.now } = {}) {
  const entries = new Map();
  let epoch = 0;
  function prune() {
    for (const [key, entry] of entries) if (entry.expires <= now()) entries.delete(key);
    let rows = [...entries.values()].reduce((sum, e) => sum + e.payload.games.length, 0);
    while (entries.size > maxEntries || rows > maxRows) {
      const key = entries.keys().next().value;
      rows -= entries.get(key).payload.games.length;
      entries.delete(key);
    }
  }
  return {
    epoch: () => epoch,
    invalidate() { epoch++; entries.clear(); },
    remember(scope, revision, payload, startedEpoch) {
      if (startedEpoch !== epoch) return;
      const key = JSON.stringify([scope, revision]);
      prune();
      if (entries.has(key)) return;
      entries.set(key, { payload, expires: now() + ttlMs });
      prune();
    },
    resolve(scope, revision) {
      prune();
      return entries.get(JSON.stringify([scope, revision]))?.payload;
    }
  };
}
function expiredCatalogue(res) {
  res.set('Cache-Control', 'private, no-store');
  return res.status(409).json({ code: 'ATLAS_CATALOGUE_EXPIRED',
    error: 'Catalogue updated. Your loaded titles are still here; refresh to continue.' });
}
module.exports = { createCatalogueSnapshots, expiredCatalogue };

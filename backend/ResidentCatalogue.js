// Process-local raw catalogue snapshot. Dirty publishers are merged in batches;
// an explicit permission/membership invalidation discards all old generations.
// Failed refreshes retain dirty work; a periodic full refresh reconciles drift.
function createResidentCatalogue({ ttlMs = 180000, reconcileMs = 900000, now = Date.now } = {}) {
  let value = null, epoch = 0, dirty = new Set(), full = false, expires = 0, lastFull = 0, active = null;
  function markDirty(ids) {
    expires = 0;
    if (!Array.isArray(ids) || !ids.length) full = true;
    else for (const id of ids) {
      if (Number.isSafeInteger(Number(id)) && Number(id) > 0) dirty.add(Number(id));
      else full = true;
    }
  }
  function invalidate() {
    epoch++; value = null; dirty = new Set(); full = false; expires = 0; lastFull = 0;
  }
  async function read(loader, { fresh = false, retryDirty = true } = {}) {
    // App writes mark dirty or invalidate synchronously. Do not download 6k
    // unchanged rows just because the presentation TTL expired. Reconcile
    // periodically for out-of-process edits and let explicit refresh bypass it.
    if (!fresh && value && !full && !dirty.size && now() - lastFull < reconcileMs) {
      expires = now() + ttlMs;
      return value;
    }
    if (active) {
      const running = active;
      if (running.epoch === epoch) {
        if (retryDirty && (full || dirty.size)) {
          await running.promise;
          if (full || dirty.size) return read(loader, { fresh, retryDirty: false });
          if (running.epoch !== epoch) return read(loader, { fresh, retryDirty: false });
          return value;
        }
        return running.promise;
      }
      try { await running.promise; } catch {}
      return read(loader, { fresh });
    }
    const generation = epoch, previous = value, ids = [...dirty];
    const complete = !previous || full || now() - lastFull >= reconcileMs || !ids.length;
    dirty = new Set(); full = false;
    let work;
    work = Promise.resolve().then(() => loader(complete ? null : previous, complete ? null : ids)).then(next => {
      if (generation === epoch) {
        value = next;
        if (complete) lastFull = now();
        expires = full || dirty.size ? 0 : now() + ttlMs;
      }
      return next;
    }).catch(error => {
      if (generation === epoch) {
        if (complete) full = true;
        for (const id of ids) dirty.add(id);
      }
      throw error;
    }).finally(() => { if (active?.promise === work) active = null; });
    active = { epoch: generation, promise: work };
    return work;
  }
  return { read, invalidate, markDirty, peek: () => value };
}
function replaceRows(previous, updated, affected, key, compare) {
  const keys = new Set(affected.map(String));
  const rows = [...previous.rows.filter(row => !keys.has(String(key(row)))), ...updated.rows];
  if (compare) rows.sort(compare);
  return { ...updated, rows };
}
const number = n => Number(n) || 0;
const playOrder = (a,b) => Number(Boolean(a.is_suspended))-Number(Boolean(b.is_suspended)) ||
  number(b.real_installs ?? b.min_installs)-number(a.real_installs ?? a.min_installs) ||
  number(b.ratings_count)-number(a.ratings_count) || String(a.title||'').localeCompare(String(b.title||''));
const amazonOrder = (a,b) => number(b.review_count)-number(a.review_count) || number(b.price)-number(a.price) || String(a.title||'').localeCompare(String(b.title||''));
module.exports = { createResidentCatalogue, replaceRows, playOrder, amazonOrder };

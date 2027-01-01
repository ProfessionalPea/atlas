// Lightweight process-local diagnostic, NOT the Supabase billing meter.
// Sample returned rows rather than serializing thousands on every query.
// Never retain SQL, parameters, row contents, or account identifiers.
function createDatabaseTraffic({ now = Date.now } = {}) {
  const startedAt = now();
  const hours = new Map();
  function record(result) {
    try {
      const rows = result?.rows;
      if (!Array.isArray(rows)) return;
      const samples = Math.min(rows.length, 8);
      let bytes = 0;
      for (let i = 0; i < samples; i++) {
        bytes += Buffer.byteLength(JSON.stringify(rows[Math.floor(i * rows.length / samples)]) || '');
      }
      const hour = Math.floor(now() / 3600000);
      const bucket = hours.get(hour) || { queries: 0, rows: 0, estimatedBytes: 0 };
      bucket.queries++;
      bucket.rows += rows.length;
      bucket.estimatedBytes += samples ? Math.round(bytes / samples * rows.length) : 0;
      hours.set(hour, bucket);
      for (const key of hours.keys()) if (key <= hour - 24) hours.delete(key);
    } catch { /* Diagnostics must never interfere with a successful query. */ }
  }
  function snapshot() {
    const hour = Math.floor(now() / 3600000);
    const totals = { queries: 0, rows: 0, estimatedBytes: 0 };
    for (const [key, value] of hours) if (key > hour - 24) for (const k of Object.keys(totals)) totals[k] += value[k];
    return { ...totals, since: new Date(Math.max(startedAt, (hour - 23) * 3600000)).toISOString(), asOf: new Date(now()).toISOString() };
  }
  return { record, snapshot };
}
module.exports = { createDatabaseTraffic };

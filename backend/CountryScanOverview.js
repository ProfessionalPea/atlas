const { createVersionedReadCache } = require('./VersionedReadCache');

// The library needs counts, not every individual country row. Keep the same
// whitelist, unknown-state fallback and paid semantics as the old reducer.
const sql = `SELECT scan_id,
  COUNT(*) FILTER (WHERE release_state = 'live')::int AS live,
  COUNT(*) FILTER (WHERE release_state = 'pre_register')::int AS pre_register,
  COUNT(*) FILTER (WHERE release_state = 'early_access')::int AS early_access,
  COUNT(*) FILTER (WHERE release_state = 'unavailable')::int AS unavailable,
  COUNT(*) FILTER (WHERE release_state IS NULL OR release_state NOT IN ('live','pre_register','early_access','unavailable'))::int AS unknown,
  COUNT(*) FILTER (WHERE is_paid IS TRUE)::int AS "paidCountries"
FROM package_country_scan_results
WHERE scan_id = ANY($1::bigint[]) AND country_code::text = ANY($2::text[])
GROUP BY scan_id`;
const emptyCounts = () => ({live:0, pre_register:0, early_access:0, unavailable:0, unknown:0, paidCountries:0});
function countryCounts(rows) {
  return new Map(rows.map(row => [Number(row.scan_id), Object.fromEntries(
    Object.keys(emptyCounts()).map(key => [key, Number(row[key]) || 0])
  )]));
}
const cache = createVersionedReadCache({ttlMs: 60_000, maxEntries: 1, serializeInvalidations: true});
function readCountryOverview(loader) { return cache.read('library', loader); }
function invalidateCountryOverview() { cache.invalidate(); }
module.exports = { sql, emptyCounts, countryCounts, readCountryOverview, invalidateCountryOverview };

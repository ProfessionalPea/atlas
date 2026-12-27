# Workspace performance rollout

This change keeps the existing catalogue API and client-side filtering/export contract. It avoids loading a second overlapping catalogue or prefetching a new catalogue on every navigation.

- The Play and Amazon read caches share raw server-side reads across simultaneous requests, then build distinct, bounded scope-specific responses. Mutations invalidate both caches, including in-flight work. No raw unrestricted response is stored in the browser for a restricted reader.
- Common 30/7/14-day market summary queries, collections and catalogues are warmed in the server process; warmups are staggered and debounced after invalidation. Cold server restarts still need real DB reads.
- The collections country query now groups country codes by package before transfer from Postgres to Node. A read-only Atlas DB count observed 66,109 matching raw rows vs 400 grouped package rows. This is a row-count comparison, not a measured end-to-end speedup.
- Global directory/search reads no longer aggregate retired creative metadata. Initial low-priority directory requests start after the visible page gets a head start.
- GET endpoints retain their existing access policy. The directory fast path applies the same competitor restrictions, including empty invalid scopes. Cache invalidation protects against older async requests repopulating stale caches.
- Existing catalogue pagination, sort, filters, export and scan endpoints remain in place; a true server-side pagination contract would require migrating these operations together. No database schema or new media asset is required by this PR.

## Verify after deployment

1. With DevTools Network open, disable browser cache, sign in as admin and as a restricted reader, and navigate to Play Store, Amazon, Market Summary and Collections. Repeat with cache enabled. Verify full totals, filters, sort, exports and restricted scopes.
2. Compare response transfer sizes and timing, time until table becomes interactive, and the `Server-Timing: atlas;dur=...` header. Enable optional server timing logs with `ATLAS_PERF_LOG=1`; logs include route, status, duration and available Content-Length/encoding, but not query strings or account data. Chunked/compressed responses might not expose a Content-Length, so use browser/proxy transfer sizes for bandwidth measurement.
3. Test scan launch, pause/resume where supported, cancel, completion, retry and navigation away from an active scan. Confirm no extra background scan polling for normal readers.
4. Check server memory/load and DB query duration after warmups; revert the PR if there is a regression.

The login page is unchanged pending design approval.

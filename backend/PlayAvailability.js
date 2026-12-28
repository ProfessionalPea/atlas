// A successful ad lookup is not evidence that a store listing is available.
// Only a confirmed package listing (or an independently verified catalogue
// entry) can restore a suspension. Failed/ambiguous requests never do.
const { effectiveStatusSql } = require('./PriceClassification');

function isConfirmedNotFound(error) {
  if (!error) return false;
  const status = error.status ?? error.statusCode ?? error.response?.statusCode ?? error.response?.status;
  if (status != null) return Number(status) === 404;
  return /^(?:Play Store HTTP 404 for \S+|App not found \(404\))$/i.test(String(error.message || ''));
}

function isVerifiedListing(data, packageName) {
  if (!data || typeof data.title !== 'string' || !data.title.trim()) return false;
  const observedPackage = data.appId || data.packageName;
  return !observedPackage || observedPackage === packageName;
}

async function probePlayAvailability(pkg, { fetchDs5, fetchApp }) {
  let dsMissing = false;
  try {
    const data = await fetchDs5(pkg);
    if (isVerifiedListing(data, pkg)) return { status: 'live', preregister: Boolean(data.preregister) };
  } catch (error) { dsMissing = isConfirmedNotFound(error); }
  let appMissing = false;
  try {
    const data = await fetchApp(pkg, 'us');
    if (isVerifiedListing(data, pkg)) return { status: 'live', preregister: Boolean(data.preregister || data.preRegister) };
  } catch (error) { appMissing = isConfirmedNotFound(error); }

  // A single 404 (or a parser, timeout, rate-limit or network failure) is
  // inconclusive. A second storefront also protects region-limited listings.
  if (!dsMissing || !appMissing) return { status: 'unknown' };
  try {
    const data = await fetchApp(pkg, 'gb');
    if (isVerifiedListing(data, pkg)) return { status: 'live', preregister: Boolean(data.preregister || data.preRegister) };
  } catch (error) {
    if (isConfirmedNotFound(error)) return { status: 'not_found' };
  }
  return { status: 'unknown' };
}

// Restore only positively verified packages; record a republish exactly once
// even when multiple scans observe the same listing. Keep pricing, campaign
// evidence, developer links and first-seen dates intact.
async function restoreVerifiedPlayPackages(pool, packages, { source = 'verified_play_listing', preregister = false } = {}) {
  const pkgs = [...new Set(packages.filter(Boolean))];
  if (!pkgs.length) return { restoredGames: 0, restoredPublishers: 0 };
  const { rows } = await pool.query(
    `WITH restored AS (
       UPDATE games
       SET last_suspended_at = COALESCE(suspended_at, last_suspended_at, now()),
           was_previously_suspended = true,
           republished_at = now(),
           republish_count = COALESCE(republish_count, 0) + 1,
           is_suspended = false, suspended_at = NULL,
           release_status = CASE WHEN $3::boolean THEN 'PRE_REGISTERED' ELSE 'LIVE' END,
           last_seen_at = now()
       WHERE package_name = ANY($1::text[])
         AND (COALESCE(is_suspended, false) = true OR release_status = 'SUSPENDED')
       RETURNING id, package_name
     ), events AS (
       INSERT INTO game_availability_events (package_name, event_type, source)
       SELECT package_name, 'republished', $2 FROM restored
     ), history AS (
       UPDATE game_suspensions s SET restored_at = now(), restored_by = $2
       FROM restored r WHERE s.package_name = r.package_name AND s.restored_at IS NULL
     )
     SELECT (SELECT COUNT(*)::int FROM restored) AS restored_games,
            COALESCE(array_agg(DISTINCT p.id) FILTER (WHERE p.id IS NOT NULL), ARRAY[]::int[]) AS publisher_ids
     FROM games g
     JOIN account_games ag ON ag.game_id = g.id
     JOIN play_publishers p ON p.id = ag.account_id
     LEFT JOIN restored r ON r.id = g.id
     WHERE g.package_name = ANY($1::text[])
       AND (r.id IS NOT NULL OR COALESCE(p.is_suspended_account, false) = true)`,
    [pkgs, source, preregister]
  );
  const restoredGames = Number(rows[0]?.restored_games) || 0;
  const publisherIds = rows[0]?.publisher_ids || [];
  if (!publisherIds.length) return { restoredGames, restoredPublishers: 0 };

  // The preceding statement recorded its game restoration; aggregate only
  // the affected accounts, including all of their still-live linked titles.
  const result = await pool.query(
    `WITH counts AS (
       SELECT p.id, COUNT(DISTINCT g.id)::int AS total_games,
              COUNT(DISTINCT g.id) FILTER (WHERE g.id IS NOT NULL AND ${effectiveStatusSql('g')} = 'FREE')::int AS free_games,
              COUNT(DISTINCT g.id) FILTER (WHERE g.id IS NOT NULL AND ${effectiveStatusSql('g')} = 'PAID')::int AS paid_games,
              AVG(NULLIF(g.rating, 0))::double precision AS avg_rating,
              COALESCE(SUM(g.ratings_count), 0)::bigint AS total_reviews,
              COALESCE(SUM(COALESCE(g.real_installs, g.min_installs, 0)), 0)::bigint AS total_installs,
              COALESCE(SUM(COALESCE(g.installs_delta_1d, 0)), 0)::bigint AS daily_installs_delta
       FROM play_publishers p LEFT JOIN account_games ag ON ag.account_id = p.id
       LEFT JOIN games g ON g.id = ag.game_id AND COALESCE(g.is_suspended, false) = false
         AND COALESCE(g.release_status, 'LIVE') <> 'SUSPENDED'
       WHERE p.id = ANY($1::int[]) GROUP BY p.id
     )
     UPDATE play_publishers p SET is_suspended_account = false, account_suspended_at = NULL,
       total_games = c.total_games, free_games = c.free_games, paid_games = c.paid_games,
       avg_rating = c.avg_rating, total_reviews = c.total_reviews, total_installs = c.total_installs,
       daily_installs_delta = c.daily_installs_delta
     FROM counts c WHERE p.id = c.id AND c.total_games > 0
     RETURNING p.id`,
    [publisherIds]
  );
  return { restoredGames, restoredPublishers: result.rowCount ?? result.rows.length };
}

function countryListingStatus(counts) {
  if (Number(counts?.live) > 0 || Number(counts?.early_access) > 0) return 'LIVE';
  if (Number(counts?.pre_register) > 0) return 'PRE_REGISTERED';
  return null;
}

module.exports = { isConfirmedNotFound, isVerifiedListing, probePlayAvailability, restoreVerifiedPlayPackages, countryListingStatus };

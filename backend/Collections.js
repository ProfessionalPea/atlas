const { runWithoutScanRecovery, runBackgroundDatabaseWork } = require('./DatabasePool');
const { storeUpdateDate, updateWindow, matchesUpdateWindow } = require('./GameUpdateDate');
const { allowedIds } = require('./AccessPolicy');
const COLLECTIONS_CACHE_TTL_MS = 3 * 60 * 1000;
let collectionsVersion = Date.now();
let datasetCache = { expiresAt: 0, data: null, inflight: null };
let collectionWarmPool = null;
let collectionWarmTimer = null;

const APP_CATEGORIES = new Set([
  'tools', 'productivity', 'personalization', 'photography', 'maps & navigation',
  'communication', 'entertainment', 'lifestyle', 'social', 'finance',
  'health & fitness', 'education', 'music & audio', 'music', 'art & design',
  'shopping', 'weather', 'video players & editors', 'books & reference',
  'business', 'travel & local', 'news & magazines', 'utilities',
  'auto & vehicles', 'house & home', 'medical', 'food & drink', 'parenting',
  'events', 'dating', 'beauty', 'libraries & demo', 'comics'
]);

const KEY_MARKETS = ['US', 'IN', 'GB', 'DE', 'JP'];

function invalidateCollectionsCache({ dataOnly = false } = {}) {
  collectionsVersion = Math.max(Date.now(), collectionsVersion + 1);
  if (dataOnly) datasetCache.expiresAt = 0;
  else datasetCache = { expiresAt: 0, data: null, inflight: null };
  scheduleCollectionsWarmup();
}

async function initializeCollectionsStorage(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS atlas_collections (
      id SERIAL PRIMARY KEY,
      name VARCHAR(160) NOT NULL,
      description TEXT,
      kind VARCHAR(32) NOT NULL DEFAULT 'manual',
      icon VARCHAR(64) DEFAULT 'layers',
      rules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_by VARCHAR(80),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS atlas_collection_items (
      id SERIAL PRIMARY KEY,
      collection_id INTEGER NOT NULL REFERENCES atlas_collections(id) ON DELETE CASCADE,
      store VARCHAR(16) NOT NULL DEFAULT 'play',
      item_key TEXT NOT NULL,
      added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (collection_id, store, item_key)
    );

    CREATE INDEX IF NOT EXISTS idx_atlas_collection_items_coll
      ON atlas_collection_items(collection_id);
  `);
}

function isGameCategory(category) {
  const cat = String(category || '').trim().toLowerCase();
  if (!cat) return true;
  if (cat.includes('game')) return true;
  return !APP_CATEGORIES.has(cat);
}

function parseTimestampMs(val) {
  if (!val || val === 'Unknown') return null;
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  const str = String(val).trim();
  if (!str) return null;
  const ms = Date.parse(str);
  return Number.isNaN(ms) ? null : ms;
}

function isItemPaid(item) {
  if (!item) return false;
  if (item.store === 'amazon') {
    return item.pricing === 'paid' || (Number(item.price) > 0 && item.pricing !== 'free');
  }
  const manual = String(item.manual_price_status || '').toUpperCase();
  if (manual === 'PAID') return true;
  if (manual === 'FREE') return false;
  const ps = String(item.price_status || '').toUpperCase();
  if (ps === 'PAID') return true;
  if (ps === 'FREE') return false;
  return item.is_paid === true || Number(item.price) > 0;
}

function isItemSuspended(item) {
  if (!item) return false;
  return item.is_suspended === true || String(item.release_status || '').toUpperCase() === 'SUSPENDED';
}

function hasCountryCode(collection, code) {
  if (!collection || !code) return false;
  if (collection instanceof Set) return collection.has(code);
  if (Array.isArray(collection)) return collection.includes(code);
  return false;
}

function matchesCollectionRules(item, rules = {}, nowMs = Date.now()) {
  if (!item) return false;
  const r = rules && typeof rules === 'object' ? rules : {};

  if (r.store && r.store !== 'all' && item.store !== r.store) {
    return false;
  }

  if (r.appType && r.appType !== 'all') {
    const isGame = item.store === 'amazon' ? true : isGameCategory(item.category);
    if (r.appType === 'game' && !isGame) return false;
    if (r.appType === 'app' && isGame) return false;
  }

  if (r.category && String(r.category).trim()) {
    const targetCat = String(r.category).trim().toLowerCase();
    const itemCat = String(item.category || '').trim().toLowerCase();
    if (itemCat !== targetCat) return false;
  }

  if (r.competitorId && String(r.competitorId) !== 'all') {
    const rawComp = String(r.competitorId).trim();
    if (rawComp.startsWith('group_')) {
      const grpId = Number(rawComp.slice(6));
      const hasGroup =
        (Array.isArray(item.group_ids) && item.group_ids.some((id) => Number(id) === grpId)) ||
        Number(item.group_id) === grpId;
      if (!Number.isInteger(grpId) || !hasGroup) return false;
    } else {
      const targetId = Number(rawComp);
      const hasListOrComp =
        (Array.isArray(item.list_ids) && item.list_ids.some((id) => Number(id) === targetId)) ||
        (Array.isArray(item.competitor_ids) && item.competitor_ids.some((id) => Number(id) === targetId)) ||
        Number(item.list_id) === targetId ||
        Number(item.competitor_id) === targetId;
      if (Number.isInteger(targetId) && !hasListOrComp) {
        return false;
      }
    }
  }

  const installs = Number(item.real_installs ?? item.min_installs ?? 0) || 0;
  if (r.minInstalls != null && r.minInstalls !== '' && Number.isFinite(Number(r.minInstalls))) {
    if (installs < Number(r.minInstalls)) return false;
  }
  if (r.maxInstalls != null && r.maxInstalls !== '' && Number.isFinite(Number(r.maxInstalls))) {
    if (installs > Number(r.maxInstalls)) return false;
  }

  const velocity = Number(item.installs_delta_1d || 0) || 0;
  if (
    r.minDailyVelocity != null &&
    r.minDailyVelocity !== '' &&
    Number.isFinite(Number(r.minDailyVelocity))
  ) {
    if (velocity < Number(r.minDailyVelocity)) return false;
  }

  const updatedWithinDays = r.updatedWithinDays ?? r.releasedWithinDays;
  if (Number(updatedWithinDays) > 0) {
    if (!matchesUpdateWindow(item, updateWindow(updatedWithinDays, new Date(nowMs)))) return false;
  }

  if (r.discoveredWithinHours != null && Number(r.discoveredWithinHours) > 0) {
    const seenMs = parseTimestampMs(item.first_seen_at);
    if (!seenMs || seenMs < nowMs - Number(r.discoveredWithinHours) * 3600000) return false;
  }

  if (r.pricing && r.pricing !== 'all') {
    const paid = isItemPaid(item);
    if (r.pricing === 'paid' && !paid) return false;
    if (r.pricing === 'free' && paid) return false;
  }

  if (r.status && r.status !== 'all') {
    const suspended = isItemSuspended(item);
    if (r.status === 'suspended' && !suspended) return false;
    if (r.status === 'active' && suspended) return false;
  }

  if (r.activeAdsOnly === true) {
    const hasAds = item.campaign_active === true || Number(item.ad_count || 0) > 0;
    if (!hasAds) return false;
  }

  if (r.titleQuery && String(r.titleQuery).trim()) {
    const q = String(r.titleQuery).trim().toLowerCase();
    const hay = `${item.title || ''} ${item.package_name || ''} ${item.asin || ''} ${item.publisher_name || ''}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }

  if (r.unavailableCountry && String(r.unavailableCountry).trim()) {
    const code = String(r.unavailableCountry).trim().toUpperCase();
    if (!hasCountryCode(item.unavailableCountries, code)) return false;
  }

  if (r.liveCountry && String(r.liveCountry).trim()) {
    const code = String(r.liveCountry).trim().toUpperCase();
    if (!hasCountryCode(item.liveCountries, code)) return false;
  }

  return true;
}

function aggregateCollectionMetrics(items = []) {
  let playApps = 0;
  let amazonApps = 0;
  const publisherSet = new Set();
  let published = 0;
  let removed = 0;
  let dailyInstalls = 0;
  let totalInstalls = 0;
  let topItem = null;
  let topScore = -1;

  for (const item of items) {
    if (!item) continue;
    if (item.store === 'amazon') amazonApps += 1;
    else playApps += 1;

    const pub = String(item.publisher_display_name || item.publisher_name || '')
      .trim()
      .toLowerCase();
    if (pub) publisherSet.add(pub);

    if (isItemSuspended(item)) removed += 1;
    else published += 1;

    const daily = Math.max(0, Number(item.installs_delta_1d || 0) || 0);
    const total = Math.max(0, Number(item.real_installs ?? item.min_installs ?? 0) || 0);
    dailyInstalls += daily;
    totalInstalls += total;

    if (item.icon) {
      const score = daily * 100 + total + (Number(item.review_count || item.ratings_count || 0) || 0);
      if (!topItem || score > topScore) {
        topItem = item;
        topScore = score;
      }
    }
  }

  return {
    playApps,
    amazonApps,
    publishers: publisherSet.size,
    published,
    removed,
    dailyInstalls,
    totalInstalls,
    totalItems: items.length,
    previewIcon: topItem?.icon || null
  };
}

function slugifyCategory(cat) {
  return String(cat || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function buildSmartDefinitions(playItems) {
  const baseDefs = [
    {
      id: 'smart:accelerated-success',
      name: 'Accelerated Success Apps',
      description: 'Titles updated in the last 90 days with 10K+ installs and 1K+ daily install velocity.',
      kind: 'smart_builtin',
      categoryGroup: 'smart',
      icon: 'trending_up',
      rules: { store: 'play', updatedWithinDays: 90, minInstalls: 10000, minDailyVelocity: 1000, status: 'active' }
    },
    {
      id: 'smart:found-24h',
      name: 'Apps Found Last 24 Hours',
      description: 'New games and apps discovered in Atlas over the past 24 hours.',
      kind: 'smart_builtin',
      categoryGroup: 'smart',
      icon: 'radar',
      rules: { discoveredWithinHours: 24 }
    },
    {
      id: 'smart:rapid-growth-30d',
      name: 'Rapidly Growing (30d)',
      description: 'Recently updated titles (30 days) already reaching 1K+ installs.',
      kind: 'smart_builtin',
      categoryGroup: 'smart',
      icon: 'trending_up',
      rules: { store: 'play', updatedWithinDays: 30, minInstalls: 1000, status: 'active' }
    },
    {
      id: 'smart:top-daily-movers',
      name: 'Top Daily Movers',
      description: 'Active Play Store titles gaining 500+ installs per day.',
      kind: 'smart_builtin',
      categoryGroup: 'smart',
      icon: 'star',
      rules: { store: 'play', minDailyVelocity: 500, status: 'active' }
    },
    {
      id: 'smart:active-ad-push',
      name: 'Active Ad Push',
      description: 'Titles backed by tracked Google Ads Transparency campaigns.',
      kind: 'smart_builtin',
      categoryGroup: 'smart',
      icon: 'track_changes',
      rules: { store: 'play', activeAdsOnly: true }
    },
    {
      id: 'smart:paid-titles',
      name: 'Paid Games & Apps',
      description: 'Monetized paid listings tracked across Google Play and Amazon Appstore.',
      kind: 'smart_builtin',
      categoryGroup: 'smart',
      icon: 'payments',
      rules: { pricing: 'paid' }
    },
    {
      id: 'smart:suspended-removed',
      name: 'Suspended & Removed',
      description: 'Listings flagged as suspended or removed from Google Play.',
      kind: 'smart_builtin',
      categoryGroup: 'smart',
      icon: 'block',
      rules: { store: 'play', status: 'suspended' }
    },
    {
      id: 'smart:unavailable-key-markets',
      name: 'Unavailable in Key Markets',
      description: 'Titles marked unavailable in US, IN, GB, DE, or JP in saved country scans.',
      kind: 'smart_builtin',
      categoryGroup: 'smart',
      icon: 'public',
      customFilter: (item) =>
        KEY_MARKETS.some((code) => hasCountryCode(item.unavailableCountries, code))
    }
  ];

  // Add Top Category Spotlights (top 12 categories with >= 5 titles)
  const catCounts = new Map();
  for (const item of playItems) {
    const cat = String(item.category || '').trim();
    if (!cat) continue;
    catCounts.set(cat, (catCounts.get(cat) || 0) + 1);
  }
  const topCats = [...catCounts.entries()]
    .filter(([, count]) => count >= 5)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12);

  for (const [catName] of topCats) {
    baseDefs.push({
      id: `smart:cat:${slugifyCategory(catName)}`,
      name: `Best ${catName}`,
      description: `${catName} category collection across tracked publishers.`,
      kind: 'smart_category',
      categoryGroup: 'category',
      icon: 'sports_esports',
      rules: { store: 'play', category: catName }
    });
  }

  return baseDefs;
}

function serializeCollectionItem(item) {
  return {
    store: item.store,
    itemKey: item.itemKey,
    id: item.id,
    package_name: item.package_name || null,
    asin: item.asin || null,
    title: item.title,
    icon: item.icon || null,
    category: item.category || null,
    publisher_name: item.publisher_display_name || item.publisher_name || 'Unknown',
    raw_publisher_name: item.publisher_name || null,
    competitor_name: item.list_name || null,
    competitor_id: item.competitor_id || null,
    list_id: item.list_id || null,
    rating: item.rating != null ? Number(item.rating) : null,
    ratings_count: Number(item.ratings_count || item.review_count || 0),
    installs: item.installs || null,
    real_installs: Number(item.real_installs ?? item.min_installs ?? 0),
    min_installs: Number(item.min_installs || 0),
    installs_delta_1d: Number(item.installs_delta_1d || 0),
    release_date: item.release_date || null,
    last_updated_date: storeUpdateDate(item),
    released: item.released || null,
    first_seen_at: item.first_seen_at || null,
    is_paid: isItemPaid(item),
    price: item.price != null ? Number(item.price) : null,
    price_text: item.price_text || null,
    is_suspended: isItemSuspended(item),
    release_status: item.release_status || null,
    price_status: item.price_status || null,
    manual_price_status: item.manual_price_status || null,
    campaign_active: item.campaign_active === true,
    ad_count: Number(item.ad_count || 0),
    url: item.url || null
  };
}

async function fetchCollectionsDataset(pool) {
  const [playRes, listsRes, groupsRes, customColsRes, customItemsRes, amazonRows, countryRows] = await Promise.all([
    pool.query(`
      WITH play_memberships AS (
        SELECT
          ag.game_id,
          (ARRAY_AGG(pp.publisher_name ORDER BY ag.account_id ASC))[1] AS publisher_name,
          (ARRAY_AGG(pp.display_name ORDER BY ag.account_id ASC))[1] AS publisher_display_name,
          (ARRAY_AGG(pl.id ORDER BY pl.id ASC) FILTER (WHERE pl.id IS NOT NULL))[1] AS list_id,
          (ARRAY_AGG(pl.name ORDER BY pl.id ASC) FILTER (WHERE pl.id IS NOT NULL))[1] AS list_name,
          (ARRAY_AGG(pl.competitor_id ORDER BY pl.id ASC) FILTER (WHERE pl.competitor_id IS NOT NULL))[1] AS competitor_id,
          (ARRAY_AGG(cgm.group_id ORDER BY cgm.group_id ASC) FILTER (WHERE cgm.group_id IS NOT NULL))[1] AS group_id,
          COALESCE(ARRAY_AGG(DISTINCT pl.id) FILTER (WHERE pl.id IS NOT NULL), '{}'::int[]) AS list_ids,
          COALESCE(ARRAY_AGG(DISTINCT pl.competitor_id) FILTER (WHERE pl.competitor_id IS NOT NULL), '{}'::int[]) AS competitor_ids,
          COALESCE(ARRAY_AGG(DISTINCT cgm.group_id) FILTER (WHERE cgm.group_id IS NOT NULL), '{}'::int[]) AS group_ids
        FROM account_games ag
        LEFT JOIN play_publishers pp ON pp.id = ag.account_id
        LEFT JOIN play_list_publishers plp ON plp.publisher_id = pp.id
        LEFT JOIN play_lists pl ON pl.id = plp.list_id
        LEFT JOIN competitor_group_members cgm ON cgm.competitor_id = pl.competitor_id
        GROUP BY ag.game_id
      )
      SELECT
        g.id,
        g.package_name,
        g.title,
        g.category,
        g.rating,
        g.ratings_count,
        g.icon,
        g.installs,
        g.min_installs,
        g.real_installs,
        g.installs_delta_1d,
        g.released,
        g.release_date::text AS release_date,
        g.last_updated_date::text AS last_updated_date,
        g.first_seen_at,
        g.is_paid,
        g.price,
        g.price_text,
        g.price_status,
        g.manual_price_status,
        g.release_status,
        g.is_suspended,
        g.campaign_active,
        g.ad_count,
        pm.publisher_name,
        pm.publisher_display_name,
        pm.list_id,
        pm.list_name,
        pm.competitor_id,
        pm.group_id,
        COALESCE(pm.list_ids, '{}'::int[]) AS list_ids,
        COALESCE(pm.competitor_ids, '{}'::int[]) AS competitor_ids,
        COALESCE(pm.group_ids, '{}'::int[]) AS group_ids
      FROM games g
      LEFT JOIN play_memberships pm ON pm.game_id = g.id
      WHERE g.package_name IS NOT NULL
      ORDER BY g.package_name
    `),
    pool.query(`SELECT id, name, competitor_id FROM play_lists ORDER BY name ASC`),
    pool.query(`
      SELECT g.id, g.name,
             COALESCE(ARRAY_AGG(DISTINCT cgm.competitor_id) FILTER (WHERE cgm.competitor_id IS NOT NULL), '{}'::int[]) AS competitor_ids
      FROM competitor_groups g
      LEFT JOIN competitor_group_members cgm ON cgm.group_id = g.id
      GROUP BY g.id, g.name
      ORDER BY g.name ASC
    `).catch(() => ({ rows: [] })),
    pool.query(`SELECT * FROM atlas_collections ORDER BY updated_at DESC, id DESC`),
    pool.query(`SELECT * FROM atlas_collection_items ORDER BY id ASC`),
    // Independent optional sources. Keep the existing empty fallback for each.
    pool.query(`
      WITH amz_memberships AS (
        SELECT
          alp.publisher_id,
          (ARRAY_AGG(al.id ORDER BY al.id ASC) FILTER (WHERE al.id IS NOT NULL))[1] AS list_id,
          (ARRAY_AGG(al.name ORDER BY al.id ASC) FILTER (WHERE al.id IS NOT NULL))[1] AS list_name,
          (ARRAY_AGG(al.competitor_id ORDER BY al.id ASC) FILTER (WHERE al.competitor_id IS NOT NULL))[1] AS competitor_id,
          COALESCE(ARRAY_AGG(DISTINCT al.id) FILTER (WHERE al.id IS NOT NULL), '{}'::int[]) AS list_ids,
          COALESCE(ARRAY_AGG(DISTINCT al.competitor_id) FILTER (WHERE al.competitor_id IS NOT NULL), '{}'::int[]) AS competitor_ids
        FROM amazon_list_publishers alp
        LEFT JOIN amazon_lists al ON al.id = alp.list_id
        GROUP BY alp.publisher_id
      )
      SELECT DISTINCT ON (ag.asin)
        ag.asin,
        ag.publisher_id,
        COALESCE(ap.display_name, ag.publisher_name, ap.publisher_name) AS publisher_name,
        ag.title,
        ag.url,
        ag.icon,
        ag.price_text,
        ag.price,
        ag.pricing,
        ag.rating,
        ag.review_count,
        ag.release_date::text AS release_date,
        ag.first_seen_at,
        am.list_id,
        am.list_name,
        am.competitor_id,
        COALESCE(am.list_ids, '{}'::int[]) AS list_ids,
        COALESCE(am.competitor_ids, '{}'::int[]) AS competitor_ids
      FROM amazon_games ag
      LEFT JOIN amazon_publishers ap ON ap.id = ag.publisher_id
      LEFT JOIN amz_memberships am ON am.publisher_id = ag.publisher_id
      ORDER BY ag.asin, ag.last_seen_at DESC NULLS LAST
    `).then(result => result.rows).catch(() => []),
    pool.query(`
      WITH latest_cs AS (
        SELECT DISTINCT ON (package_name) id, package_name
        FROM package_country_scans
        WHERE status = 'complete'
        ORDER BY package_name, id DESC
      )
      SELECT l.package_name,
        ARRAY_AGG(r.country_code::text) FILTER (WHERE r.release_state = 'unavailable') AS unavailable_codes,
        ARRAY_AGG(r.country_code::text) FILTER (WHERE r.release_state = 'live') AS live_codes
      FROM latest_cs l
      JOIN package_country_scan_results r ON r.scan_id = l.id
      WHERE r.release_state IN ('unavailable', 'live')
      GROUP BY l.package_name
    `).then(result => result.rows).catch(() => [])
  ]);

  const unavailableByPkg = new Map();
  const liveByPkg = new Map();
  for (const row of countryRows) {
    const pkg = String(row.package_name || '').trim().toLowerCase();
    if (!pkg) continue;
    for (const [codes, target] of [[row.unavailable_codes, unavailableByPkg], [row.live_codes, liveByPkg]]) {
      if (!Array.isArray(codes)) continue;
      if (!target.has(pkg)) target.set(pkg, new Set());
      for (const raw of codes) {
        const code = String(raw || '').trim().toUpperCase();
        if (code) target.get(pkg).add(code);
      }
    }
  }

  const playItems = playRes.rows.map((row) => {
    const key = String(row.package_name || '').trim().toLowerCase();
    return {
      ...row,
      store: 'play',
      itemKey: key,
      unavailableCountries: unavailableByPkg.get(key) || null,
      liveCountries: liveByPkg.get(key) || null
    };
  });

  const amazonItems = amazonRows.map((row) => ({
    ...row,
    store: 'amazon',
    itemKey: String(row.asin || '').trim().toUpperCase(),
    category: 'Amazon Appstore',
    real_installs: 0,
    min_installs: 0,
    installs_delta_1d: 0,
    is_suspended: false
  }));

  const allItems = [...playItems, ...amazonItems];
  const itemByLookup = new Map();
  for (const item of allItems) {
    itemByLookup.set(`${item.store}:${item.itemKey.toLowerCase()}`, item);
    itemByLookup.set(item.itemKey.toLowerCase(), item);
  }

  const manualItemsByCollection = new Map();
  for (const ci of customItemsRes.rows) {
    const cId = Number(ci.collection_id);
    if (!manualItemsByCollection.has(cId)) manualItemsByCollection.set(cId, []);
    const matched =
      itemByLookup.get(`${ci.store}:${String(ci.item_key).toLowerCase()}`) ||
      itemByLookup.get(String(ci.item_key).toLowerCase());
    if (matched) manualItemsByCollection.get(cId).push(matched);
  }

  const nowMs = Date.now();
  const smartDefs = buildSmartDefinitions(playItems);
  const collectionMap = new Map();
  const collections = [];

  for (const def of smartDefs) {
    const matched = allItems.filter((item) =>
      def.customFilter ? def.customFilter(item) : matchesCollectionRules(item, def.rules, nowMs)
    );
    const metrics = aggregateCollectionMetrics(matched);
    const entry = {
      id: def.id,
      name: def.name,
      description: def.description,
      kind: def.kind,
      categoryGroup: def.categoryGroup,
      icon: def.icon,
      isCustom: false,
      rules: def.rules || null,
      metrics,
      items: matched
    };
    collections.push(entry);
    collectionMap.set(def.id, entry);
  }

  for (const cRow of customColsRes.rows) {
    const cId = Number(cRow.id);
    const rules = cRow.rules_json && typeof cRow.rules_json === 'object' ? cRow.rules_json : {};
    const matched =
      cRow.kind === 'smart_rule'
        ? allItems.filter((item) => matchesCollectionRules(item, rules, nowMs))
        : manualItemsByCollection.get(cId) || [];
    const metrics = aggregateCollectionMetrics(matched);
    const entry = {
      id: String(cId),
      numericId: cId,
      name: cRow.name,
      description: cRow.description || '',
      kind: cRow.kind,
      categoryGroup: 'custom',
      icon: cRow.icon || 'layers',
      isCustom: true,
      rules,
      createdBy: cRow.created_by || null,
      createdAt: cRow.created_at,
      updatedAt: cRow.updated_at,
      metrics,
      items: matched
    };
    collections.push(entry);
    collectionMap.set(String(cId), entry);
  }

  const categories = [...new Set(playItems.map((i) => String(i.category || '').trim()).filter(Boolean))].sort(
    (a, b) => a.localeCompare(b)
  );
  const competitors = [
    ...(groupsRes.rows || []).map((g) => ({
      id: `group_${g.id}`,
      name: `${g.name} (Batch)`,
      competitorIds: Array.isArray(g.competitor_ids) ? g.competitor_ids.map(Number) : []
    })),
    ...(listsRes.rows || []).map((l) => ({
      id: String(l.id),
      name: l.name,
      competitorId: l.competitor_id != null ? Number(l.competitor_id) : null
    }))
  ];

  return {
    version: nowMs,
    collections,
    collectionMap,
    filterOptions: { categories, competitors },
    generatedAt: new Date(nowMs).toISOString()
  };
}

async function getCollectionsDataset(pool, forceFresh = false) {
  if (!forceFresh && datasetCache.data && datasetCache.expiresAt > Date.now()) {
    return datasetCache.data;
  }
  if (!forceFresh && datasetCache.data) {
    if (!datasetCache.inflight) void runBackgroundDatabaseWork(() => getCollectionsDataset(pool, true)).catch(() => {});
    return datasetCache.data;
  }
  if (datasetCache.inflight) return datasetCache.inflight;

  const cache = datasetCache;
  cache.inflight = fetchCollectionsDataset(pool)
    .then((data) => {
      if (cache === datasetCache) {
        collectionsVersion = Math.max(collectionsVersion + 1, data.version || Date.now());
        data.version = collectionsVersion;
        cache.data = data;
        cache.expiresAt = Date.now() + COLLECTIONS_CACHE_TTL_MS;
      }
      return data;
    })
    .finally(() => {
      cache.inflight = null;
    });

  return cache.inflight;
}

// Warm only after a quiet period; no browser prefetch or repeated timer polling.
function scheduleCollectionsWarmup() {
  if (!collectionWarmPool) return;
  clearTimeout(collectionWarmTimer);
  collectionWarmTimer = setTimeout(() => {
    void runBackgroundDatabaseWork(() => runWithoutScanRecovery(() => getCollectionsDataset(collectionWarmPool))).catch(err => console.warn('[Collections warmup]', err.message));
  }, 20000);
  collectionWarmTimer.unref?.();
}

function toSummaryEntry(entry) {
  return {
    id: entry.id,
    numericId: entry.numericId || null,
    name: entry.name,
    description: entry.description,
    kind: entry.kind,
    categoryGroup: entry.categoryGroup,
    icon: entry.icon,
    isCustom: entry.isCustom,
    rules: entry.rules,
    createdBy: entry.createdBy || null,
    createdAt: entry.createdAt || null,
    updatedAt: entry.updatedAt || null,
    metrics: entry.metrics,
    itemKeys: entry.kind === 'manual' ? entry.items.map((i) => `${i.store}:${i.itemKey}`) : undefined
  };
}

function getAllowedCompetitorSet(req) {
  const ids = allowedIds(req.user);
  return ids === null ? null : new Set(ids);
}

function scopeKeyFromSet(allowedSet) {
  if (!allowedSet) return 'all';
  return [...allowedSet].sort((a, b) => a - b).join(',');
}

function itemMatchesAllowedCompetitors(item, allowedSet) {
  if (!allowedSet) return true;
  if (Array.isArray(item.competitor_ids) && item.competitor_ids.some((id) => allowedSet.has(Number(id)))) {
    return true;
  }
  return item.competitor_id != null && allowedSet.has(Number(item.competitor_id));
}

function registerCollectionsRoutes({ app, pool }) {
  collectionWarmPool = pool;
  scheduleCollectionsWarmup();
  app.get('/api/collections', async (req, res) => {
    try {
      const forceFresh = req.query?.fresh === '1';
      const allowedSet = getAllowedCompetitorSet(req);
      const scopeKey = scopeKeyFromSet(allowedSet);
      const dataset = await getCollectionsDataset(pool, forceFresh);
      const currentEtag = `W/"collections-${dataset.version || collectionsVersion}-${scopeKey}"`;
      res.set('ETag', currentEtag);
      res.set('Cache-Control', 'private, no-cache');
      if (!forceFresh && req.get('if-none-match') === currentEtag) {
        return res.status(304).end();
      }

      const scopedCollections = allowedSet
        ? dataset.collections.map((entry) => {
            const scopedItems = entry.items.filter((item) => itemMatchesAllowedCompetitors(item, allowedSet));
            return toSummaryEntry({
              ...entry,
              items: scopedItems,
              metrics: aggregateCollectionMetrics(scopedItems)
            });
          })
        : dataset.collections.map(toSummaryEntry);

      const scopedCompetitors = allowedSet
        ? (dataset.filterOptions.competitors || []).filter((c) => {
            if (Array.isArray(c.competitorIds)) {
              return c.competitorIds.some((id) => allowedSet.has(Number(id)));
            }
            return c.competitorId != null && allowedSet.has(Number(c.competitorId));
          })
        : dataset.filterOptions.competitors;

      return res.json({
        collections: scopedCollections,
        filterOptions: {
          ...dataset.filterOptions,
          categories: allowedSet ? [...new Set(dataset.collections.flatMap(e=>e.items.filter(i=>itemMatchesAllowedCompetitors(i,allowedSet)).map(i=>i.category).filter(Boolean)))].sort() : dataset.filterOptions.categories,
          competitors: scopedCompetitors.map(c=>allowedSet&&Array.isArray(c.competitorIds)?{...c,competitorIds:c.competitorIds.filter(id=>allowedSet.has(Number(id)))}:c)
        },
        generatedAt: dataset.generatedAt
      });
    } catch (err) {
      console.error('[Collections GET Error]:', err);
      return res.status(500).json({ error: 'Failed to load collections.' });
    }
  });

  app.get('/api/collections/:id', async (req, res) => {
    try {
      const idParam = String(req.params.id || '').trim();
      const allowedSet = getAllowedCompetitorSet(req);
      const dataset = await getCollectionsDataset(pool, req.query?.fresh === '1');
      const entry = dataset.collectionMap.get(idParam);
      if (!entry) {
        return res.status(404).json({ error: 'Collection not found.' });
      }
      const scopedItems = allowedSet
        ? entry.items.filter((item) => itemMatchesAllowedCompetitors(item, allowedSet))
        : entry.items;
      const scopedEntry = allowedSet
        ? { ...entry, items: scopedItems, metrics: aggregateCollectionMetrics(scopedItems) }
        : entry;

      return res.json({
        collection: toSummaryEntry(scopedEntry),
        items: scopedItems.map(item=>serializeCollectionItem(allowedSet&&!allowedSet.has(Number(item.competitor_id))?{...item,competitor_id:null,list_id:null,list_name:null}:item))
      });
    } catch (err) {
      console.error('[Collection Detail GET Error]:', err);
      return res.status(500).json({ error: 'Failed to load collection details.' });
    }
  });

  app.post('/api/collections', async (req, res) => {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: Admin access required.' });
    }
    const client = await pool.connect();
    try {
      const name = String(req.body?.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Collection name is required.' });

      const description = String(req.body?.description || '').trim() || null;
      const kind = req.body?.kind === 'smart_rule' ? 'smart_rule' : 'manual';
      const icon = String(req.body?.icon || 'layers').trim() || 'layers';
      const rules = req.body?.rules && typeof req.body.rules === 'object' ? req.body.rules : {};

      await client.query('BEGIN');

      const dupRes = await client.query(
        `SELECT id, name FROM atlas_collections WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1`,
        [name]
      );
      if (dupRes.rows.length > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `A collection named "${dupRes.rows[0].name}" already exists.` });
      }

      const ins = await client.query(
        `INSERT INTO atlas_collections (name, description, kind, icon, rules_json, created_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         RETURNING *`,
        [name, description, kind, icon, JSON.stringify(rules), req.user?.username || 'admin']
      );
      const created = ins.rows[0];

      const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
      if (kind === 'manual' && rawItems.length > 0) {
        const stores = [];
        const keys = [];
        for (const raw of rawItems) {
          const store = raw?.store === 'amazon' ? 'amazon' : 'play';
          const itemKey = String(raw?.itemKey || raw || '').trim();
          if (!itemKey) continue;
          stores.push(store);
          keys.push(store === 'amazon' ? itemKey.toUpperCase() : itemKey.toLowerCase());
        }
        if (stores.length > 0) {
          await client.query(
            `INSERT INTO atlas_collection_items (collection_id, store, item_key)
             SELECT $1, t.store, t.item_key
             FROM UNNEST($2::text[], $3::text[]) AS t(store, item_key)
             ON CONFLICT (collection_id, store, item_key) DO NOTHING`,
            [created.id, stores, keys]
          );
        }
      }

      await client.query('COMMIT');
      invalidateCollectionsCache();
      return res.json({ status: 'created', collection: created });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[Collections POST Error]:', err);
      return res.status(500).json({ error: 'Failed to create collection.' });
    } finally {
      client.release();
    }
  });

  app.patch('/api/collections/:id', async (req, res) => {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: Admin access required.' });
    }
    try {
      const colId = Number(req.params.id);
      if (!Number.isInteger(colId) || colId <= 0) {
        return res.status(400).json({ error: 'Invalid collection ID.' });
      }

      const name = String(req.body?.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Collection name is required.' });
      const description =
        req.body?.description !== undefined ? String(req.body.description || '').trim() || null : undefined;
      const icon = req.body?.icon !== undefined ? String(req.body.icon || 'layers').trim() || 'layers' : undefined;
      const rules = req.body?.rules !== undefined && typeof req.body.rules === 'object' ? req.body.rules : undefined;

      const dupRes = await pool.query(
        `SELECT id, name FROM atlas_collections WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND id <> $2 LIMIT 1`,
        [name, colId]
      );
      if (dupRes.rows.length > 0) {
        return res.status(409).json({ error: `A collection named "${dupRes.rows[0].name}" already exists.` });
      }

      const upd = await pool.query(
        `UPDATE atlas_collections
         SET name = $2,
             description = CASE WHEN $3::boolean THEN $4 ELSE description END,
             icon = COALESCE($5, icon),
             rules_json = COALESCE($6::jsonb, rules_json),
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          colId,
          name,
          description !== undefined,
          description ?? null,
          icon ?? null,
          rules !== undefined ? JSON.stringify(rules) : null
        ]
      );
      if (upd.rows.length === 0) {
        return res.status(404).json({ error: 'Collection not found.' });
      }

      invalidateCollectionsCache();
      return res.json({ status: 'updated', collection: upd.rows[0] });
    } catch (err) {
      console.error('[Collections PATCH Error]:', err);
      return res.status(500).json({ error: 'Failed to update collection.' });
    }
  });

  app.delete('/api/collections/:id', async (req, res) => {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: Admin access required.' });
    }
    try {
      const colId = Number(req.params.id);
      if (!Number.isInteger(colId) || colId <= 0) {
        return res.status(400).json({ error: 'Invalid collection ID.' });
      }
      await pool.query(`DELETE FROM atlas_collections WHERE id = $1`, [colId]);
      invalidateCollectionsCache();
      return res.json({ status: 'deleted', id: colId });
    } catch (err) {
      console.error('[Collections DELETE Error]:', err);
      return res.status(500).json({ error: 'Failed to delete collection.' });
    }
  });

  app.post('/api/collections/:id/items', async (req, res) => {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: Admin access required.' });
    }
    try {
      const colId = Number(req.params.id);
      if (!Number.isInteger(colId) || colId <= 0) {
        return res.status(400).json({ error: 'Invalid collection ID.' });
      }
      const action = req.body?.action === 'remove' ? 'remove' : 'add';
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      if (items.length === 0) {
        return res.status(400).json({ error: 'No items provided.' });
      }

      const colCheck = await pool.query(`SELECT id, kind FROM atlas_collections WHERE id = $1`, [colId]);
      if (colCheck.rows.length === 0) {
        return res.status(404).json({ error: 'Collection not found.' });
      }
      if (colCheck.rows[0].kind !== 'manual') {
        return res.status(400).json({ error: 'Items can only be manually edited on Manual collections.' });
      }

      for (const raw of items) {
        const store = raw?.store === 'amazon' ? 'amazon' : 'play';
        const rawKey = String(raw?.itemKey || raw || '').trim();
        if (!rawKey) continue;
        const itemKey = store === 'amazon' ? rawKey.toUpperCase() : rawKey.toLowerCase();

        if (action === 'remove') {
          await pool.query(
            `DELETE FROM atlas_collection_items WHERE collection_id = $1 AND store = $2 AND LOWER(item_key) = LOWER($3)`,
            [colId, store, itemKey]
          );
        } else {
          await pool.query(
            `INSERT INTO atlas_collection_items (collection_id, store, item_key)
             VALUES ($1, $2, $3)
             ON CONFLICT (collection_id, store, item_key) DO NOTHING`,
            [colId, store, itemKey]
          );
        }
      }

      await pool.query(`UPDATE atlas_collections SET updated_at = now() WHERE id = $1`, [colId]);
      invalidateCollectionsCache();
      return res.json({ status: 'updated' });
    } catch (err) {
      console.error('[Collections Items POST Error]:', err);
      return res.status(500).json({ error: 'Failed to update collection items.' });
    }
  });
}

module.exports = {
  initializeCollectionsStorage,
  registerCollectionsRoutes,
  invalidateCollectionsCache,
  matchesCollectionRules,
  aggregateCollectionMetrics
};

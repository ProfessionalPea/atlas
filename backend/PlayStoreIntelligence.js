const { classifyStoreError, isRetryableStoreError, runAbortableStoreRequest, createStoreRequestPolicy } = require('./PlayScanReliability');
const { runScanWithDatabaseRecovery, isConnectivityError, runWithoutScanRecovery, runBackgroundDatabaseWork } = require('./DatabasePool');
const { persistCountryScan } = require('./CountryScanPersistence');
const { readCatalogueQueries, catalogueReadError, isTransientCatalogueError } = require('./CatalogueReadReliability');
const { countryBatchCandidates, cleanCountryCandidates } = require('./CountryBatchScope');
const { isAndroidPackageName } = require('./AndroidPackage');
const { createCatalogueSnapshots, expiredCatalogue } = require('./CatalogueSnapshots');
const { storeUpdateDate, storeUpdateDateFromEpoch, updateWindow, matchesUpdateWindow } = require('./GameUpdateDate');
const { isConfirmedNotFound, isVerifiedListing, probePlayAvailability, restoreVerifiedPlayPackages, countryListingStatus } = require('./PlayAvailability');
const { sendCataloguePage } = require('./CataloguePage');
const { createResidentCatalogue, replaceRows, playOrder } = require('./ResidentCatalogue');
const { createVersionedReadCache, catalogueScopeKey } = require('./VersionedReadCache');
const { allowedIds, scopeCatalogRows, scopeGroup, canReadGame, canSaveLookup } = require('./AccessPolicy');
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
const gplayRaw = require('google-play-scraper');
const gplay = gplayRaw.default || gplayRaw;
const {
  fetchPlayStoreDs5,
  runInstallVelocityPipeline,
  runFullTelemetryForPackage,
  runCardStatusPipeline,
  normalizeCardStatusValue,
  setManualCardStatusOverride,
  getCardStatusHistory
} = require('./PlayStoreTelemetry');
const {
  PRICE_STATUS,
  RELEASE_STATUS,
  PRICE_SOURCE,
  classifyPlayPrice,
  resolveEffectivePricing,
  effectiveStatusSql,
  initializePriceClassificationStorage,
  applyPriceClassification,
  recomputePublisherPriceCounts,
  setManualPriceOverride,
  offerFromGplayApp,
  offerFromDs5
} = require('./PriceClassification');
const {
  COUNTRY_CODES,
  normalizePackageName,
  scanPackageCountries
} = require('./CountryAvailabilityScanner');
const {
  reconcileCompetitorsByAdsId,
  isPlaceholderCompetitorName
} = require('./CompetitorReconciliation');
const { detectPackageTitleMismatch } = require('./ReskinDetector');

function resolveAppPricing(appItem, existing = null) {
  const priceNum = Number(appItem?.price);
  const origPriceNum = Number(appItem?.originalPrice);
  const isPreRegister = Boolean(appItem?.preregister || appItem?.preRegister);
  const isPositivePrice = Number.isFinite(priceNum) && priceNum > 0;
  const hasOriginalPrice = Number.isFinite(origPriceNum) && origPriceNum > 0;

  if (isPreRegister && !isPositivePrice) {
    return {
      isPaid: false,
      price: null,
      currency: null,
      priceText: 'Pre-Register',
      isPreRegister: true
    };
  }

  const isPaid = isPositivePrice || (!isPreRegister && hasOriginalPrice);

  let effectivePrice = null;
  if (isPositivePrice) effectivePrice = priceNum;
  else if (!isPreRegister && hasOriginalPrice) effectivePrice = origPriceNum;

  const currency = isPaid ? (appItem?.currency || existing?.currency || 'USD') : null;

  let priceText;
  if (!isPaid) {
    priceText = 'Free';
  } else if (isPositivePrice) {
    priceText = appItem?.priceText || `$${priceNum.toFixed(2)}`;
  } else {
    priceText = `$${origPriceNum.toFixed(2)}`;
  }

  return { isPaid, price: effectivePrice, currency, priceText, isPreRegister };
}

let playScanStatus = {
  running: false,
  state: 'idle',
  phase: 'idle',
  mode: 'batch', // 'batch' | 'update_all' | 'list' | 'single'
  isCancelled: false,
  isComplete: false,
  isError: false,
  currentPublisher: null,
  publisherIndex: 0,
  completedPublishers: 0,
  totalPublishers: 0,
  gamesFoundInCurrent: 0,
  totalGamesSaved: 0,
  newGamesDiscovered: 0,
  startedAt: null,
  finishedAt: null,
  resultsSummary: [],
  failedLinks: [],
  log: '> Ready to scan Google Play Store publisher accounts.'
};
let activePlayScanCancelled = false;

let sheetImportStatus = {
  running: false,
  state: 'idle', // 'idle' | 'reading_sheet' | 'importing' | 'scanning' | 'cancelling' | 'complete' | 'cancelled' | 'error'
  phase: 'idle',
  autoScanNew: true,
  totalColumnsChecked: 0,
  totalInSheet: 0,
  skippedExisting: 0,
  totalNewAccounts: 0,
  importedCount: 0,
  scannedCount: 0,
  failedCount: 0,
  listsCreated: 0,
  membershipsAdded: 0,
  gamesDiscovered: 0,
  currentAccount: null,
  currentCompetitor: null,
  startedAt: null,
  finishedAt: null,
  error: null,
  results: [],
  failedLinks: [],
  ambiguousPublishers: [],
  log: ''
};
let activeSheetImportCancelled = false;

// Resumable Batch Country Scanner Queue State
let countryBatchQueue = {
  running: false,
  paused: false,
  cancelled: false,
  state: 'idle', // 'idle' | 'running' | 'paused' | 'complete' | 'cancelled' | 'error'
  scopeLabel: '',
  skipDays: 7,
  updatedWithinDays: 0,
  totalPackages: 0,
  completedPackages: 0,
  skippedPackages: 0,
  failedPackages: [],
  currentPackage: null,
  currentAppTitle: null,
  currentCountryChecked: 0,
  currentCountryTotal: COUNTRY_CODES.length,
  currentCountryCode: null,
  pendingPackages: [],
  startedAt: null,
  finishedAt: null,
  log: '> Ready for batch country availability scans.'
};

// Bulk Cards Status Refresh Queue State
let cardBatchQueue = {
  running: false,
  cancelled: false,
  state: 'idle', // 'idle' | 'running' | 'complete' | 'cancelled' | 'error'
  scope: 'all',
  scopeLabel: '',
  totalPackages: 0,
  completedPackages: 0,
  openCount: 0,
  closedCount: 0,
  unverifiedCount: 0,
  failedCount: 0,
  currentPackage: null,
  currentAppTitle: null,
  startedAt: null,
  finishedAt: null
};

function normalizePlayPublisherKey(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizePublisherMatchCompact(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Verifies that an app returned by gplay.developer genuinely belongs to the queried publisher,
 * rejecting Google Play keyword-search fallback results from unrelated developers.
 */
function doesAppMatchPublisher(appItem, { queriedDevId, targetPublisher, existingPub, resolvedDeveloperId }) {
  const isNumericQuery = /^\d+$/.test(String(queriedDevId || '').trim());
  if (isNumericQuery) {
    return true;
  }

  const itemDevId = appItem?.developerId ? String(appItem.developerId).trim() : '';
  if (resolvedDeveloperId && itemDevId && /^\d+$/.test(itemDevId) && itemDevId === String(resolvedDeveloperId).trim()) {
    return true;
  }
  if (existingPub?.developer_id && itemDevId && itemDevId === String(existingPub.developer_id).trim()) {
    return true;
  }

  const itemDevName = String(appItem?.developer || '').trim();
  if (!itemDevName) {
    return false;
  }

  const itemKey = normalizePlayPublisherKey(itemDevName);
  const itemCompact = normalizePublisherMatchCompact(itemDevName);

  const allowedNames = [
    queriedDevId,
    targetPublisher,
    existingPub?.publisher_name,
    existingPub?.display_name,
    existingPub?.sample_dev_name
  ].filter(Boolean);

  for (const candidate of allowedNames) {
    if (normalizePlayPublisherKey(candidate) === itemKey) return true;
    const candCompact = normalizePublisherMatchCompact(candidate);
    if (candCompact && candCompact.length >= 3 && candCompact === itemCompact) return true;
  }

  return false;
}

/**
 * Enforces `1 Game -> 1 Canonical Publisher Account` in `account_games`,
 * logging any ownership transfer in `game_publisher_history`.
 */
async function ensureAccountRowForPublisher(pool, publisherId) {
  if (!publisherId) return;
  // Ensure a matching `accounts` row exists for `publisherId` so `account_games_account_id_fkey` is always satisfied.
  await pool.query(
    `INSERT INTO accounts (id, competitor_id, publisher_name, normalized_name)
     SELECT p.id,
            (SELECT pl.competitor_id
             FROM play_list_publishers plp
             JOIN play_lists pl ON pl.id = plp.list_id
             WHERE plp.publisher_id = p.id AND pl.competitor_id IS NOT NULL
             ORDER BY pl.id ASC LIMIT 1),
            p.publisher_name,
            LOWER(REGEXP_REPLACE(p.publisher_name, '[^a-zA-Z0-9]', '', 'g'))
     FROM play_publishers p
     WHERE p.id = $1
       AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = p.id)
     ON CONFLICT (id) DO NOTHING`,
    [publisherId]
  );
}

async function linkGameToCanonicalPublisher(pool, {
  publisherId,
  gameId,
  packageName,
  reason = 'publisher_scan',
  skipEnsureAccount = false,
  alreadyLinked = false
}) {
  if (!publisherId || !gameId) return;

  if (!skipEnsureAccount) {
    await ensureAccountRowForPublisher(pool, publisherId);
  }
  if (alreadyLinked) return;

  const existingLinks = await pool.query(
    `SELECT account_id FROM account_games WHERE game_id = $1`,
    [gameId]
  );

  const otherPublisherIds = existingLinks.rows
    .map((r) => Number(r.account_id))
    .filter((id) => id !== Number(publisherId));

  if (otherPublisherIds.length > 0) {
    for (const prevPubId of otherPublisherIds) {
      await pool
        .query(
          `INSERT INTO game_publisher_history (
             game_id, package_name, previous_publisher_id, new_publisher_id, reason
           ) VALUES ($1, $2, $3, $4, $5)`,
          [gameId, packageName || null, prevPubId, publisherId, reason]
        )
        .catch(() => {});
    }
    try {
      await pool.query(
        `DELETE FROM account_games WHERE game_id = $1 AND account_id <> $2`,
        [gameId, publisherId]
      );
    } finally { invalidatePlayOverviewCache(); }
  }

  let inserted;
  try {
    inserted = await pool.query(
      `INSERT INTO account_games (account_id, game_id)
       VALUES ($1, $2)
       ON CONFLICT (game_id) DO NOTHING RETURNING account_id`,
      [publisherId, gameId]
    );
    if (inserted.rowCount === 0) {
      // A concurrent scan may have linked this game since our initial SELECT.
      let changed;
      try {
        changed = await pool.query(
          `UPDATE account_games SET account_id = $1 WHERE game_id = $2 AND account_id <> $1 RETURNING account_id`,
          [publisherId, gameId]
        );
      } finally { if (!changed || changed.rowCount) invalidatePlayOverviewCache(); }
    }
  } finally { if (otherPublisherIds.length) invalidatePlayOverviewCache(); }
}

function fixUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  return trimmed;
}

function parseReleaseDateIso(value) {
  if (!value || value === 'Unknown') return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const str = String(value).trim();
  if (!str || str.toLowerCase() === 'unknown') return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const parsed = new Date(str + ' UTC');
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  const fallback = new Date(str);
  if (!Number.isNaN(fallback.getTime())) {
    return fallback.toISOString().slice(0, 10);
  }
  return null;
}

/**
 * Filter and deduplicate candidate packages by latest store update within the last N UTC days.
 * Passing 0 / falsy returns all deduplicated rows, including unknown update dates.
 */
function filterCandidatesByUpdateWindow(rows = [], updatedWithinDays = 0, now = new Date()) {
  const window = updateWindow(updatedWithinDays, now);
  const deduped = [];
  const seen = new Set();
  for (const row of rows || []) {
    const pkg = String(row?.package_name || '').trim();
    if (!pkg || seen.has(pkg) || !matchesUpdateWindow(row, window)) continue;
    seen.add(pkg);
    deduped.push(row);
  }

  return deduped;
}

/**
 * Validate a Play Store developer URL or raw publisher name / numeric developer ID.
 * Supports:
 * - https://play.google.com/store/apps/developer?id=Lion+Gamez+Studio
 * - https://play.google.com/store/apps/dev?id=6602199032879859147
 * - https://play.google.com/store/search?q=pub:Lion+Gamez+Studio&c=apps
 * - Raw publisher name or numeric developer ID
 */
function validatePlayStoreUrl(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) {
    return { valid: false, raw, reason: 'Empty input' };
  }

  let publisher = null;
  let developerId = null;
  let isNumericDevPage = false;

  if (/^https?:\/\//i.test(raw) || /^play\.google\.com\//i.test(raw)) {
    const normalizedRaw = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    let parsed;
    try {
      parsed = new URL(normalizedRaw);
    } catch {
      return { valid: false, raw, reason: 'Malformed URL' };
    }

    if (!/^(?:www\.)?play\.google\.com$/i.test(parsed.hostname)) {
      return { valid: false, raw, reason: `Unsupported host: ${parsed.hostname} (must be play.google.com)` };
    }

    const pathname = parsed.pathname || '';
    const idParam = parsed.searchParams.get('id');
    const qParam = parsed.searchParams.get('q');

    if (/\/store\/apps\/dev\/?$/i.test(pathname) && idParam) {
      const cleanId = decodeURIComponent(idParam.replace(/\+/g, ' ')).trim();
      if (!cleanId) {
        return { valid: false, raw, reason: 'Missing developer ID in /store/apps/dev?id=' };
      }
      isNumericDevPage = /^\d+$/.test(cleanId);
      if (isNumericDevPage) {
        developerId = cleanId;
      }
      publisher = cleanId;
    } else if (/\/store\/apps\/developer\/?$/i.test(pathname) && idParam) {
      const cleanName = decodeURIComponent(idParam.replace(/\+/g, ' ')).trim();
      if (!cleanName) {
        return { valid: false, raw, reason: 'Missing publisher name in /store/apps/developer?id=' };
      }
      publisher = cleanName;
      if (/^\d+$/.test(cleanName)) {
        developerId = cleanName;
        isNumericDevPage = true;
      }
    } else if (/\/store\/search\/?$/i.test(pathname) && qParam) {
      const cleanedQ = decodeURIComponent(qParam.replace(/\+/g, ' '))
        .replace(/^pub:/i, '')
        .trim();
      if (!cleanedQ) {
        return { valid: false, raw, reason: 'Empty search query' };
      }
      publisher = cleanedQ;
    } else if (/\/store\/apps\/details\/?$/i.test(pathname) && idParam) {
      const cleanPkg = decodeURIComponent(idParam).trim().toLowerCase();
      return {
        valid: true,
        type: 'game',
        raw,
        packageName: cleanPkg,
        publisher: cleanPkg,
        developerId: null,
        isNumericDevPage: false,
        normalizedKey: cleanPkg,
        normalizedUrl: `https://play.google.com/store/apps/details?id=${encodeURIComponent(cleanPkg)}`
      };
    } else {
      return {
        valid: false,
        raw,
        reason: 'URL must be a Google Play developer page (/store/apps/developer?id=... or /store/apps/dev?id=...)'
      };
    }
  } else {
    // Allow raw publisher name, numeric developer ID, or raw package ID (com...)
    const cleanRaw = raw.replace(/^pub:/i, '').trim();
    if (/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(cleanRaw) && (cleanRaw.startsWith('com.') || cleanRaw.includes('.'))) {
      return {
        valid: true,
        type: 'game',
        raw,
        packageName: cleanRaw.toLowerCase(),
        publisher: cleanRaw.toLowerCase(),
        developerId: null,
        isNumericDevPage: false,
        normalizedKey: cleanRaw.toLowerCase(),
        normalizedUrl: `https://play.google.com/store/apps/details?id=${encodeURIComponent(cleanRaw.toLowerCase())}`
      };
    }
    if (cleanRaw.length < 2 || cleanRaw.length > 120) {
      return { valid: false, raw, reason: 'Publisher name must be between 2 and 120 characters' };
    }
    publisher = cleanRaw;
    if (/^\d{10,25}$/.test(cleanRaw)) {
      developerId = cleanRaw;
      isNumericDevPage = true;
    }
  }

  const normalizedKey = normalizePlayPublisherKey(publisher);
  const encodedId = encodeURIComponent(publisher).replace(/%20/g, '+');
  const normalizedUrl = isNumericDevPage
    ? `https://play.google.com/store/apps/dev?id=${encodeURIComponent(developerId || publisher)}`
    : `https://play.google.com/store/apps/developer?id=${encodedId}`;

  return {
    valid: true,
    type: 'publisher',
    raw,
    publisher,
    developerId,
    isNumericDevPage,
    normalizedKey,
    normalizedUrl
  };
}

function validatePlayBatch(rawLinks) {
  const seen = new Set();
  const list = Array.isArray(rawLinks) ? rawLinks : [];
  return list.map((raw) => {
    const v = validatePlayStoreUrl(raw);
    if (!v.valid) return { ...v, duplicate: false };
    const dup = seen.has(v.normalizedKey);
    seen.add(v.normalizedKey);
    return { ...v, duplicate: dup };
  });
}

function parseInputLinks(raw) {
  if (Array.isArray(raw)) {
    return raw
      .flatMap((item) => String(item || '').split(/[\r\n]+/))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return String(raw || '')
    .split(/[\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function mapWithConcurrency(items, concurrency, worker, shouldStop = () => false) {
  const results = new Array(items.length);
  let cursor = 0;
  const count = Math.min(Math.max(1, Number(concurrency) || 1), Math.max(1, items.length));

  await Promise.all(
    Array.from({ length: count }, async () => {
      while (!shouldStop()) {
        const idx = cursor++;
        if (idx >= items.length) return;
        try {
          results[idx] = await worker(items[idx], idx);
        } catch (err) {
          results[idx] = null;
        }
      }
    })
  );

  return results;
}

const PLAY_SCAN_PUBLISHER_CONCURRENCY = Math.min(
  10,
  Math.max(1, Number(process.env.PLAY_SCAN_PUBLISHER_CONCURRENCY) || 3)
);
const PLAY_SCAN_MAX_INFLIGHT_HTTP = Math.min(
  24,
  Math.max(2, Number(process.env.PLAY_SCAN_MAX_INFLIGHT_HTTP) || 8)
);
const PLAY_SCAN_MIN_SPACING_MS = Math.max(
  0,
  Math.min(2000, Number(process.env.PLAY_SCAN_MIN_SPACING_MS) || 150)
);

let playHttpInFlight = 0;
const playHttpWaitQueue = [];
let playHttpBackoffMs = 0;
let playHttpCooldownUntil = 0;
let playHttpNextAllowedAt = 0;
const playHttpPolicy = createStoreRequestPolicy(PLAY_SCAN_MAX_INFLIGHT_HTTP);
let playHttpSuccessStreak = 0;

function drainPlayHttpQueue() {
  while (playHttpWaitQueue.length && playHttpInFlight < playHttpPolicy.limit) {
    playHttpInFlight++;
    playHttpWaitQueue.shift()();
  }
}
function acquirePlayHttpSlot() {
  return new Promise(resolve => { playHttpWaitQueue.push(resolve); drainPlayHttpQueue(); });
}
function releasePlayHttpSlot() {
  playHttpInFlight = Math.max(0, playHttpInFlight - 1);
  drainPlayHttpQueue();
}
async function withPlayHttpSlot(fn) {
  await acquirePlayHttpSlot();
  try {
    // Recheck cooldown after a wait; another active request may have received 429.
    for (;;) {
      const now = Date.now();
      const target = Math.max(playHttpCooldownUntil, playHttpNextAllowedAt);
      if (target <= now) { playHttpNextAllowedAt = now + PLAY_SCAN_MIN_SPACING_MS; break; }
      await new Promise(resolve => setTimeout(resolve, target - now));
    }
    const result = await fn();
    playHttpPolicy.success();
    if (++playHttpSuccessStreak >= 5) playHttpBackoffMs = 0;
    return result;
  } catch (err) {
    const delay = playHttpPolicy.failure(err);
    if (delay) {
      playHttpSuccessStreak = 0;
      playHttpBackoffMs = Math.min(15000, Math.max(delay, playHttpBackoffMs ? playHttpBackoffMs * 2 : delay));
      playHttpCooldownUntil = Math.max(playHttpCooldownUntil, Date.now() + playHttpBackoffMs);
    }
    throw err;
  } finally {
    releasePlayHttpSlot();
  }
}
function fetchScraper(method, params, { label, timeoutMs, isCancelled } = {}) {
  return runAbortableStoreRequest(requestOptions => gplay[method]({ ...params, requestOptions }), {
    label, timeoutMs: timeoutMs || playHttpPolicy.timeout, isCancelled
  });
}

/**
 * Fetch all apps for a Play Store publisher account using gplay.developer.
 * Handles Google Play's case-sensitive developer?id= endpoint by:
 * 1. Trying the exact publisher name / devId
 * 2. Trying known canonical developer_name or developer_id from existing games in DB
 * 3. Trying lowercase / titlecase variants if 404
 * 4. Unioning results when both developer name and numeric developer_id exist
 */
async function fetchPlayDeveloperApps(pool, target, options = {}) {
  const fastMode = options.fastMode === true;
  const candidateDevIds = [];
  const seenCandidates = new Set();
  const addCandidate = (val) => {
    const clean = String(val || '').trim();
    if (!clean || seenCandidates.has(clean)) return;
    seenCandidates.add(clean);
    candidateDevIds.push(clean);
  };

  // Look up existing account and any known games for canonical developer_name / developer_id
  let existingPub = options.existingPub || null;
  if (!existingPub) {
    try {
      const pubRes = await pool.query(
        `SELECT p.*,
                (SELECT g.package_name FROM account_games ag JOIN games g ON g.id = ag.game_id WHERE ag.account_id = p.id LIMIT 1) AS sample_pkg,
                (SELECT g.developer_name FROM account_games ag JOIN games g ON g.id = ag.game_id WHERE ag.account_id = p.id AND g.developer_name IS NOT NULL LIMIT 1) AS sample_dev_name,
                (SELECT g.developer_id FROM account_games ag JOIN games g ON g.id = ag.game_id WHERE ag.account_id = p.id AND g.developer_id IS NOT NULL LIMIT 1) AS sample_dev_id
         FROM play_publishers p
         WHERE ($3::int IS NOT NULL AND p.id = $3)
            OR ($3::int IS NULL AND (p.normalized_name = $1 OR ($2::text IS NOT NULL AND p.developer_id = $2)))
         LIMIT 1`,
        [target.normalizedKey, target.developerId || null, target.publisherId || null]
      );
      existingPub = pubRes.rows[0] || null;
    } catch {}
  }

  // Prioritize known-working canonical query & numeric developerId first
  if (existingPub?.canonical_dev_query) addCandidate(existingPub.canonical_dev_query);
  if (existingPub?.developer_id) addCandidate(existingPub.developer_id);
  if (target.developerId) addCandidate(target.developerId);
  if (existingPub?.publisher_name) addCandidate(existingPub.publisher_name);
  addCandidate(target.publisher);
  if (existingPub?.sample_dev_name) addCandidate(existingPub.sample_dev_name);
  if (existingPub?.sample_dev_id) addCandidate(existingPub.sample_dev_id);

  // Case variants for case-sensitive developer?id= (only tried if primary candidates find 0 apps)
  const fallbackCandidates = [];
  const baseName = String(target.publisher || '').trim();
  if (baseName && !/^\d+$/.test(baseName)) {
    const lower = baseName.toLowerCase();
    if (!seenCandidates.has(lower)) {
      seenCandidates.add(lower);
      fallbackCandidates.push(lower);
    }
    const titleCased = baseName
      .toLowerCase()
      .replace(/\b\w/g, (c) => c.toUpperCase());
    if (!seenCandidates.has(titleCased)) {
      seenCandidates.add(titleCased);
      fallbackCandidates.push(titleCased);
    }
  }

  const appsByPackage = new Map();
  let resolvedPublisherName = existingPub?.publisher_name || target.publisher;
  let resolvedDeveloperId = existingPub?.developer_id || target.developerId || null;
  let lastError = null;
  let transientError = null;
  let transientAttempts = 0;
  const isCancelled = options.isCancelled || (() => false);
  const canTry = () => !isCancelled() && transientAttempts < (options.recoveryPass ? 2 : 1);
  let anySucceeded = false;
  let winningQuery = null;

  const tryFetchDevId = async (devId) => {
    try {
      if (!canTry()) return -1;
      const list = await withPlayHttpSlot(() => fetchScraper('developer', { devId, country: 'us', lang: 'en', num: 200 }, {
        label: `gplay.developer(${devId})`, isCancelled,
        timeoutMs: options.recoveryPass ? 30000 : playHttpPolicy.timeout
      }));
      if (Array.isArray(list) && list.length > 0) {
        let matchedCount = 0;
        for (const item of list) {
          const pkg = String(item?.appId || '').trim();
          if (!pkg) continue;
          // Reject keyword-search fallback results from unrelated developers
          if (
            !doesAppMatchPublisher(item, {
              queriedDevId: devId,
              targetPublisher: target.publisher,
              existingPub,
              resolvedDeveloperId
            })
          ) {
            continue;
          }
          matchedCount += 1;
          if (!appsByPackage.has(pkg)) {
            appsByPackage.set(pkg, item);
          }
          if (item.developer && !/^\d+$/.test(String(item.developer))) {
            resolvedPublisherName = String(item.developer).trim();
          }
          if (item.developerId && /^\d+$/.test(String(item.developerId))) {
            resolvedDeveloperId = String(item.developerId).trim();
          }
        }
        if (matchedCount > 0) {
          anySucceeded = true;
          if (!winningQuery) winningQuery = devId;
        }
        return matchedCount;
      }
      return 0;
    } catch (err) {
      lastError = err;
      if (isRetryableStoreError(err)) { transientError = err; transientAttempts++; }
      return -1;
    }
  };

  for (const candidate of candidateDevIds) {
    if (!canTry()) break;
    const count = await tryFetchDevId(candidate);
    if (count > 0 && (fastMode || !/^\d+$/.test(candidate))) {
      break;
    }
  }

  if (appsByPackage.size === 0) {
    for (const candidate of fallbackCandidates) {
      if (!canTry()) break;
      const count = await tryFetchDevId(candidate);
      if (count > 0) break;
    }
  }

  // On non-fast scans (or if 0 apps found), also union secondary numeric/name endpoints if discovered
  if (canTry() && (!fastMode || appsByPackage.size === 0)) {
    if (resolvedDeveloperId && !seenCandidates.has(resolvedDeveloperId)) {
      addCandidate(resolvedDeveloperId);
      await tryFetchDevId(resolvedDeveloperId);
    }
    if (resolvedPublisherName && !seenCandidates.has(resolvedPublisherName) && !/^\d+$/.test(resolvedPublisherName)) {
      addCandidate(resolvedPublisherName);
      await tryFetchDevId(resolvedPublisherName);
    }
  }

  // Fallback: if 0 apps found and we have a sample_pkg in DB, inspect its ds:5 to learn the exact Play Store developerName
  if (canTry() && appsByPackage.size === 0 && existingPub?.sample_pkg) {
    try {
      const ds5 = await withPlayHttpSlot(() => fetchPlayStoreDs5(existingPub.sample_pkg, { timeoutMs: 8000 }));
      if (ds5?.developerName && !seenCandidates.has(ds5.developerName)) {
        resolvedPublisherName = ds5.developerName;
        await tryFetchDevId(ds5.developerName);
      }
    } catch {}
  }

  return {
    apps: [...appsByPackage.values()],
    resolvedPublisherName,
    resolvedDeveloperId,
    anySucceeded,
    lastError: transientError || lastError,
    winningQuery,
    existingPub
  };
}

/**
 * Scan a single Play Store publisher, upsert its games into `games` and `account_games`,
 * enrich new/unscanned games via `fetchPlayStoreDs5` + `runInstallVelocityPipeline`,
 * and update `play_publishers` and `play_scan_snapshots`.
 */
async function scanAndSavePlayPublisher(pool, targetInput, options = {}) {
  const validated = typeof targetInput === 'string' ? validatePlayStoreUrl(targetInput) : targetInput;
  if (!validated || !validated.valid) {
    return {
      status: 'error',
      statusDetail: validated?.reason || 'Invalid Play Store publisher link',
      publisher: validated?.raw || 'Unknown',
      games: [],
      addedPackages: []
    };
  }

  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : () => false;

  onProgress({
    phase: 'fetching_catalogue',
    publisher: validated.publisher,
    found: 0
  });

  const devResult = await fetchPlayDeveloperApps(pool, validated, {
    fastMode: Boolean(options.fastMode), isCancelled, recoveryPass: options.recoveryPass
  });
  if (isCancelled()) return { status: "cancelled", publisher: validated.publisher, publisherId: validated.publisherId, addedPackages: [] };
  const rawApps = devResult.apps || [];
  const pubName = devResult.resolvedPublisherName || validated.publisher;
  const normKey = normalizePlayPublisherKey(pubName);
  const devId = devResult.resolvedDeveloperId || validated.developerId || null;
  const sourceUrl =
    validated.normalizedUrl ||
    `https://play.google.com/store/apps/developer?id=${encodeURIComponent(pubName).replace(/%20/g, '+')}`;

  // Reuse existing publisher record from fetchPlayDeveloperApps when available
  let pubRecord = devResult.existingPub || null;
  if (!pubRecord) {
    const existingPubRes = validated.publisherId
      ? await pool.query(`SELECT * FROM play_publishers WHERE id = $1`, [validated.publisherId])
      : await pool.query(
          `SELECT * FROM play_publishers WHERE normalized_name = $1 OR normalized_name = $2 ORDER BY id ASC LIMIT 1`,
          [normKey, validated.normalizedKey]
        );
    pubRecord = existingPubRes.rows[0] || null;
  }

  if (validated.publisherId && Number(pubRecord?.id) !== Number(validated.publisherId)) {
    return { status: 'error', statusDetail: 'The requested publisher account no longer exists.', publisher: validated.publisher, sourceUrl, addedPackages: [] };
  }
  const errDetail = devResult.lastError?.message || 'Google Play developer page returned no verified apps';
  const isNotFound404 = isConfirmedNotFound(devResult.lastError);
  const recoveryScan = Boolean(pubRecord && (options.recheckSuspended || pubRecord.is_suspended_account));

  // If 0 apps returned and a transient error occurred (network/rate-limit/timeout), preserve existing data and mark error.
  // If Google Play returned a confirmed 404 on an existing publisher, continue below so linked games are checked for suspension.
  if (rawApps.length === 0 && !devResult.anySucceeded && (!isNotFound404 || !pubRecord) && !recoveryScan) {
    const nonError404 = isNotFound404 && !pubRecord;
    if (pubRecord) {
      await pool.query(
        `UPDATE play_publishers
         SET last_scan_status = 'error',
             last_scan_detail = $2,
             last_scanned_at = now()
         WHERE id = $1`,
        [pubRecord.id, errDetail]
      );
      await pool.query(
        `INSERT INTO play_scan_snapshots (
           publisher_id, publisher_name, status, status_detail, total_games, free_games, paid_games, new_games_count
         ) VALUES ($1, $2, 'error', $3, $4, $5, $6, 0)`,
        [
          pubRecord.id,
          pubRecord.publisher_name,
          errDetail,
          pubRecord.total_games || 0,
          pubRecord.free_games || 0,
          pubRecord.paid_games || 0
        ]
      );
    }
    return {
      publisherId: pubRecord?.id || null,
      publisher: pubRecord?.publisher_name || pubName,
      sourceUrl,
      status: nonError404 ? 'warning' : 'error',
      statusDetail: nonError404 ? 'Developer page not found on Google Play (404)' : errDetail,
      retryable: isRetryableStoreError(devResult.lastError),
      failureKind: classifyStoreError(devResult.lastError),
      games: [],
      addedPackages: []
    };
  }

  const effectivePubName =
    rawApps.length === 0 && !devResult.resolvedPublisherName && pubRecord?.publisher_name
      ? pubRecord.publisher_name
      : pubName;

  // Ensure publisher exists in play_publishers (and keep legacy accounts table in sync)
  if (!pubRecord) {
    let legacyAccountRes = await pool.query(
      `SELECT id, competitor_id FROM accounts WHERE LOWER(TRIM(publisher_name)) = $1 ORDER BY id ASC LIMIT 1`,
      [normKey]
    );
    let accountId = legacyAccountRes.rows[0]?.id || null;
    if (!accountId) {
      const insAcc = await pool.query(
        `INSERT INTO accounts (competitor_id, publisher_name, normalized_name)
         VALUES (NULL, $1, $2)
         RETURNING id`,
        [pubName, pubName.toLowerCase().replace(/[^a-z0-9]/g, '')]
      );
      accountId = insAcc.rows[0].id;
    }

    const insPub = await pool.query(
      `INSERT INTO play_publishers (
         id, publisher_name, normalized_name, developer_id, source_url,
         last_scan_status, last_scanned_at
       ) VALUES ($1, $2, $3, $4, $5, 'scanning', now())
       ON CONFLICT (normalized_name) DO UPDATE SET
         publisher_name = EXCLUDED.publisher_name,
         developer_id = COALESCE(EXCLUDED.developer_id, play_publishers.developer_id),
         source_url = COALESCE(EXCLUDED.source_url, play_publishers.source_url),
         last_scanned_at = now()
       RETURNING *`,
      [accountId, pubName, normKey, devId, sourceUrl]
    );
    pubRecord = insPub.rows[0];
  }

  const publisherId = pubRecord.id;
  await ensureAccountRowForPublisher(pool, publisherId);

  // Check which packages already exist in `games` and `account_games` for this publisher
  const pkgList = rawApps.map((a) => String(a.appId || '').trim()).filter(Boolean);
  const existingGamesRes = pkgList.length > 0
    ? await pool.query(
        `SELECT id, package_name, category, ratings_count, description, min_installs, updated,
                release_date, released, real_installs, installs, store_scanned_at,
                release_status, is_suspended, price_status, price, currency, is_paid, manual_price_status
         FROM games
         WHERE package_name = ANY($1::text[])`,
        [pkgList]
      )
    : { rows: [] };
  const existingGameByPkg = new Map(existingGamesRes.rows.map((g) => [g.package_name, g]));

  const prevLinkedRes = await pool.query(
    `SELECT g.package_name, (COALESCE(g.is_suspended, false) OR COALESCE(g.release_status, 'LIVE') = 'SUSPENDED') AS is_suspended
     FROM account_games ag
     JOIN games g ON g.id = ag.game_id
     WHERE ag.account_id = $1`,
    [publisherId]
  );
  const prevLinkedSet = new Set(prevLinkedRes.rows.map((r) => r.package_name));
  const prevLiveLinkedSet = new Set(
    prevLinkedRes.rows.filter((r) => !r.is_suspended).map((r) => r.package_name)
  );

  const addedPackages = [];
  const packagesNeedingTelemetry = [];
  let restoredGames = 0;

  for (const appItem of rawApps) {
    if (isCancelled()) break;
    const pkg = String(appItem.appId || '').trim();
    if (!pkg) continue;

    const existing = existingGameByPkg.get(pkg);
    const isNewToAtlas = !existing;
    const isNewToPublisher = !prevLinkedSet.has(pkg);
    if (isNewToAtlas || isNewToPublisher) {
      addedPackages.push(pkg);
    }

    const { isPaid, price: priceNum, currency, priceText, isPreRegister } = resolveAppPricing(appItem, existing);
    const developerUrl = devId
      ? `https://play.google.com/store/apps/dev?id=${encodeURIComponent(devId)}`
      : sourceUrl;

    const isPaidStatus = isPreRegister ? 'PRICE_TBA' : (isPaid ? 'PAID' : 'FREE');
    const upsertRes = await pool.query(
      `INSERT INTO games (
         package_name, title, category, rating, ratings_count, icon,
         description, short_description, installs, min_installs, released,
         updated, ad_count, developer_id, developer_url, developer_name,
         is_paid, price, currency, price_text,
         first_seen_at, last_seen_at, discovery_source,
         price_status, price_source
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11,
         $12, 0, $13, $14, $15,
         $16, $17, $18, $19,
         now(), now(), 'play_publisher',
         $20, 'play_store_price'
       )
       ON CONFLICT (package_name) DO UPDATE SET
         title = COALESCE(NULLIF(EXCLUDED.title, ''), games.title),
         rating = CASE WHEN EXCLUDED.rating > 0 THEN EXCLUDED.rating ELSE games.rating END,
         icon = COALESCE(EXCLUDED.icon, games.icon),
         short_description = COALESCE(NULLIF(EXCLUDED.short_description, ''), games.short_description),
         developer_id = COALESCE(EXCLUDED.developer_id, games.developer_id),
         developer_url = COALESCE(EXCLUDED.developer_url, games.developer_url),
         developer_name = COALESCE(EXCLUDED.developer_name, games.developer_name),
         is_paid = EXCLUDED.is_paid,
         price = COALESCE(EXCLUDED.price, games.price),
         currency = COALESCE(EXCLUDED.currency, games.currency),
         price_text = COALESCE(EXCLUDED.price_text, games.price_text),
         price_status = CASE WHEN games.manual_price_status IS NOT NULL THEN games.price_status ELSE EXCLUDED.price_status END,
         price_source = CASE WHEN games.manual_price_status IS NOT NULL THEN games.price_source ELSE EXCLUDED.price_source END,
         last_seen_at = now()
       RETURNING id, release_date, last_updated_date, real_installs, store_scanned_at, card_status`,
      [
        pkg,
        appItem.title || pkg,
        existing?.category || 'Game',
        Number(appItem.score) || 0,
        existing?.ratings_count || 0,
        fixUrl(appItem.icon),
        appItem.summary || existing?.description || '',
        appItem.summary || null,
        existing?.installs || '0+',
        existing?.min_installs || 0,
        existing?.released || 'Unknown',
        existing?.updated || 0,
        devId,
        developerUrl,
        pubName,
        isPaid,
        priceNum,
        currency,
        priceText,
        isPaidStatus
      ]
    );

    const gameRow = upsertRes.rows[0];
    await linkGameToCanonicalPublisher(pool, {
      publisherId,
      gameId: gameRow.id,
      packageName: pkg,
      reason: 'verified_publisher_catalogue_scan',
      skipEnsureAccount: true,
      alreadyLinked: prevLinkedSet.has(pkg)
    });
    if (existing?.is_suspended || existing?.release_status === 'SUSPENDED') {
      const restored = await restoreVerifiedPlayPackages(pool, [pkg], { source: 'publisher_scan', preregister: isPreRegister });
      restoredGames += restored.restoredGames;
    }

    try {
      const offer = offerFromGplayApp(appItem, existing);
      const hintTexts = [appItem.summary, appItem.description];
      const nextCls = classifyPlayPrice(offer, hintTexts, existing);
      const priceChanged =
        !existing ||
        !existing.price_status ||
        !existing.release_status ||
        existing.release_status !== nextCls.releaseStatus ||
        existing.price_status !== nextCls.priceStatus ||
        Boolean(existing.is_paid) !== Boolean(nextCls.isPaid) ||
        Number(existing.price ?? 0) !== Number(nextCls.price ?? 0);
      if (priceChanged) {
        await applyPriceClassification(
          pool,
          pkg,
          offer,
          hintTexts,
          { source: 'publisher_scan', prevRow: existing || undefined }
        );
      }
    } catch (e) {
      console.warn('[PriceClassification] publisher scan error for ' + pkg + ':', e.message);
    }

    const needsDs5 =
      options.forceTelemetry === true ||
      !gameRow.release_date ||
      !gameRow.last_updated_date ||
      gameRow.real_installs == null ||
      !gameRow.store_scanned_at;

    if (needsDs5) {
      packagesNeedingTelemetry.push(pkg);
    }
  }

  // Enrich new or incomplete games via ds:5 + install velocity pipeline with bounded concurrency (4)
  if (packagesNeedingTelemetry.length > 0 && !isCancelled()) {
    let enrichedCount = 0;
    await mapWithConcurrency(
      packagesNeedingTelemetry,
      4,
      async (pkg) => {
        if (isCancelled()) return;
        try {
          const ds5 = await withPlayHttpSlot(() => fetchPlayStoreDs5(pkg, { timeoutMs: 12000 }));
          await runInstallVelocityPipeline(pool, pkg, ds5, { skipReturnHistory: true });
          // Also backfill ratings_count and rating from ds:5 if available
        } catch {
          // Fallback to gplay.app if ds:5 fails
          try {
            const appData = await withPlayHttpSlot(() =>
              fetchScraper('app', { appId: pkg, country: 'us', lang: 'en' }, { timeoutMs: 8000, label: `gplay.app(${pkg})` })
            );
            if (appData) {
              const relIso = parseReleaseDateIso(appData.released);
              const updMs = Number(appData.updated);
              const updIso = storeUpdateDateFromEpoch(updMs);
              await pool.query(
                `UPDATE games
                 SET category = COALESCE($2, category),
                     rating = COALESCE($3, rating),
                     ratings_count = COALESCE($4, ratings_count),
                     installs = COALESCE($5, installs),
                     min_installs = COALESCE($6, min_installs),
                     released = COALESCE($7, released),
                     release_date = COALESCE($8::date, release_date),
                     original_release_date = COALESCE($8::date, original_release_date),
                     last_updated_date = COALESCE($11::date, last_updated_date),
                     updated = COALESCE($9, updated),
                     header_image = COALESCE($10, header_image),
                     store_scanned_at = now()
                 WHERE package_name = $1`,
                [
                  pkg,
                  appData.genre || 'Game',
                  Number(appData.score) || 0,
                  Number(appData.ratings) || 0,
                  appData.installs || '0+',
                  Number(appData.minInstalls) || 0,
                  appData.released || 'Unknown',
                  relIso,
                  appData.updated || null,
                  fixUrl(appData.headerImage),
                  updIso
                ]
              );
            }
          } catch {}
        } finally {
          enrichedCount += 1;
          onProgress({
            phase: 'enriching_games',
            publisher: pubName,
            found: rawApps.length,
            enriched: enrichedCount,
            totalToEnrich: packagesNeedingTelemetry.length
          });
        }
      },
      isCancelled
    );
  }

  let suspendedNowCount = 0;
  let rescuedLiveCount = 0;

  // A suspended account's developer page can be empty, wrong or blocked.
  // Independently check ALL previously linked packages missing from it.
  // Ordinary scans check missing live games; recovery checks never suspend
  // additional games merely because a recheck failed.
  let checkedMissing = 0;
  let inconclusiveCount = 0;
  let confirmedMissing = 0;
  const confirmedLive = [];
  const confirmedPrereg = [];
  if ((recoveryScan || devResult.anySucceeded || isNotFound404) && !isCancelled()) {
    const liveSet = new Set(pkgList);
    const candidates = recoveryScan ? prevLinkedSet : prevLiveLinkedSet;
    const missingPkgs = [...candidates].filter(pkg => !liveSet.has(pkg));
    if (recoveryScan || (rawApps.length > 0 || isNotFound404)) {
      await mapWithConcurrency(missingPkgs, 4, async (pkg) => {
        if (isCancelled()) return;
        const result = await probePackageLiveOnPlay(pkg);
        checkedMissing += 1;
        if (result.status === 'live') {
          (result.preregister ? confirmedPrereg : confirmedLive).push(pkg);
          rescuedLiveCount += 1;
        } else if (result.status === 'not_found') {
          confirmedMissing += 1;
          if (!recoveryScan) suspendedNowCount += await markPlayPackageUnavailable(pool, pkg, 'publisher_scan');
        } else if (result.status === 'unknown') inconclusiveCount += 1;
        if (recoveryScan) onProgress({ phase: 'checking_linked_games', publisher: effectivePubName,
          found: rawApps.length + rescuedLiveCount, checked: checkedMissing, totalToCheck: missingPkgs.length });
      }, isCancelled);
      const verified = await restoreVerifiedPlayPackages(pool, confirmedLive, { source: 'publisher_linked_game_check' });
      const prereg = await restoreVerifiedPlayPackages(pool, confirmedPrereg, { source: 'publisher_linked_game_check', preregister: true });
      restoredGames += verified.restoredGames + prereg.restoredGames;
    }
  }

  // Recompute aggregate publisher metrics from all linked games
  const effSql = effectiveStatusSql('g');
  const aggRes = await pool.query(
    `SELECT
       COUNT(DISTINCT g.id)::int AS total_games,
       COUNT(DISTINCT g.id) FILTER (WHERE ${effSql} = 'FREE')::int AS free_games,
       COUNT(DISTINCT g.id) FILTER (WHERE ${effSql} = 'PAID')::int AS paid_games,
       AVG(NULLIF(g.rating, 0))::double precision AS avg_rating,
       COALESCE(SUM(COALESCE(g.ratings_count, 0)), 0)::bigint AS total_reviews,
       COALESCE(SUM(COALESCE(g.real_installs, g.min_installs, 0)), 0)::bigint AS total_installs,
       COALESCE(SUM(COALESCE(g.installs_delta_1d, 0)), 0)::bigint AS daily_installs_delta
     FROM account_games ag
     JOIN games g ON g.id = ag.game_id
     WHERE ag.account_id = $1
       AND COALESCE(g.is_suspended, false) = false
       AND COALESCE(g.release_status, 'LIVE') <> 'SUSPENDED'`,
    [publisherId]
  );
  const agg = aggRes.rows[0] || {};
  const totalGames = Number(agg.total_games) || 0;
  const freeGames = Number(agg.free_games) || 0;
  const paidGames = Number(agg.paid_games) || 0;
  const avgRating = agg.avg_rating != null ? Number(Number(agg.avg_rating).toFixed(2)) : null;
  const totalReviews = Number(agg.total_reviews) || 0;
  const totalInstalls = Number(agg.total_installs) || 0;
  const dailyDelta = Number(agg.daily_installs_delta) || 0;

  const recoveryInconclusive = recoveryScan && rawApps.length === 0 && rescuedLiveCount === 0 && confirmedMissing === 0;
  const finalScanDetail = recoveryScan
    ? `Rechecked ${checkedMissing} linked game(s); ${restoredGames} restored, ${confirmedMissing} unavailable, ${inconclusiveCount} inconclusive.`
    : rawApps.length === 0 && isNotFound404
      ? prevLinkedSet.size > 0
        ? `Developer page 404 on Google Play — checked ${prevLinkedSet.size} linked game(s) (${suspendedNowCount} suspended, ${rescuedLiveCount} live)`
        : 'Developer page not found on Google Play (404)'
      : null;

  await pool.query(
    `UPDATE play_publishers
     SET publisher_name = $2,
         developer_id = COALESCE($3, developer_id),
         source_url = COALESCE($4, source_url),
         total_games = $5,
         free_games = $6,
         paid_games = $7,
         avg_rating = $8,
         total_reviews = $9,
         total_installs = $10,
         daily_installs_delta = $11,
         last_scan_status = CASE WHEN $14::boolean THEN 'error' ELSE 'complete' END,
         last_scan_detail = $12,
         canonical_dev_query = COALESCE($13, canonical_dev_query),
         last_scanned_at = now(),
         last_successful_scan_at = CASE WHEN $14::boolean THEN last_successful_scan_at ELSE now() END
     WHERE id = $1`,
    [
      publisherId,
      effectivePubName,
      devId,
      sourceUrl,
      totalGames,
      freeGames,
      paidGames,
      avgRating,
      totalReviews,
      totalInstalls,
      dailyDelta,
      finalScanDetail,
      devResult.winningQuery || null,
      recoveryInconclusive
    ]
  );

  await recomputePublisherSuspensionStatus(pool, publisherId, rawApps.length > 0 || rescuedLiveCount > 0);

  await pool.query(
    `INSERT INTO play_scan_snapshots (
       publisher_id, publisher_name, status, status_detail,
       total_games, free_games, paid_games, new_games_count, added_packages
     ) VALUES ($1, $2, $9, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      publisherId,
      effectivePubName,
      finalScanDetail,
      totalGames,
      freeGames,
      paidGames,
      addedPackages.length,
      JSON.stringify(addedPackages),
      recoveryInconclusive ? 'error' : 'complete'
    ]
  );

  return {
    publisherId,
    publisher: effectivePubName,
    sourceUrl,
    status: recoveryInconclusive ? 'error' : 'complete',
    statusDetail: finalScanDetail,
    totalGames,
    freeGames,
    paidGames,
    suspendedCount: suspendedNowCount,
    restoredGames,
    addedPackages
  };
}


/**
 * Scan and import an individual Google Play game/package, link to its developer account,
 * fetch install velocity telemetry, and preserve campaign evidence.
 */
async function scanAndSavePlayGame(pool, targetInput, options = {}) {
  const pkg = normalizePackageName(
    typeof targetInput === 'object' ? targetInput.packageName || targetInput.raw : targetInput
  );
  if (!pkg) throw new Error('Invalid package name');

  let appData = null;
  try {
    appData = await fetchScraper('app', { appId: pkg, country: 'us', lang: 'en' }, { timeoutMs: 8000, label: `gplay.app(${pkg})` });
  } catch (err) {
    try {
      const ds5 = await fetchPlayStoreDs5(pkg, { timeoutMs: 8000 });
      if (isVerifiedListing(ds5, pkg)) {
        appData = {
          title: ds5.title,
          preregister: ds5.preregister,
          developer: ds5.developerName,
          developerId: ds5.developerId,
          score: ds5.rating,
          ratings: ds5.ratingsCount,
          installs: ds5.installsTier,
          minInstalls: ds5.realInstalls,
          released: ds5.releaseDate,
          updated: ds5.updatedEpochMs || null,
          lastUpdatedDate: ds5.lastUpdatedDate || null,
          genre: ds5.category || 'Game',
          free: true,
          price: 0
        };
      }
    } catch {}
  }

  if (!isVerifiedListing(appData, pkg)) {
    return {
      success: false, packageName: pkg, status: 'unavailable',
      error: `Could not verify listing for package "${pkg}" on Google Play. Existing availability is unchanged.`
    };
  }

  const curGameRes = await pool.query(
    `SELECT id, is_paid, price, currency, release_status, price_status, manual_price_status, title, icon FROM games WHERE package_name = $1 LIMIT 1`,
    [pkg]
  );
  const prevGameRow = curGameRes.rows[0] || null;
  const { isPaid, price: priceNum, currency, priceText, isPreRegister } = resolveAppPricing(appData, prevGameRow);
  const existingOwner = !appData.developer && prevGameRow ? (await pool.query(
    `SELECT a.publisher_name FROM account_games ag JOIN accounts a ON a.id = ag.account_id WHERE ag.game_id = $1 LIMIT 1`,
    [prevGameRow.id]
  )).rows[0]?.publisher_name : null;
  const pubName = appData.developer || existingOwner || 'Unknown Publisher';
  const normalizedPub = normalizePlayPublisherKey(pubName);
  const legacyNormalizedPub = normalizePublisherMatchCompact(pubName);
  const devId = appData.developerId ? String(appData.developerId) : null;
  const developerUrl = devId
    ? `https://play.google.com/store/apps/dev?id=${encodeURIComponent(devId)}`
    : `https://play.google.com/store/search?q=${encodeURIComponent(pubName)}&c=apps`;
  const relIso = appData.releaseDateIso || parseReleaseDateIso(appData.released);

  // 1. Ensure publisher account exists in play_publishers & accounts
  let pubRes = await pool.query(
    `SELECT id, publisher_name FROM play_publishers
     WHERE normalized_name = $1 OR normalized_name = $2 OR LOWER(TRIM(publisher_name)) = $1
        OR ($3::text IS NOT NULL AND developer_id = $3)
     ORDER BY CASE WHEN developer_id = $3 THEN 0 WHEN normalized_name = $1 THEN 1 ELSE 2 END, id
     LIMIT 1`,
    [normalizedPub, legacyNormalizedPub, devId]
  );
  let pubId = pubRes.rows[0]?.id;
  if (options.scopeIds !== undefined && options.scopeIds !== null) {
    // A scoped lookup must not adopt an existing publisher from another
    // competitor or change that publisher's catalog, even for a new package.
    const existing = await pool.query(
      `SELECT a.id FROM accounts a WHERE a.normalized_name=$1 OR a.id=$2 OR LOWER(TRIM(a.publisher_name))=$3`,
      [legacyNormalizedPub, pubId || null, normalizedPub]
    );
    for (const row of existing.rows) {
      const membership = await pool.query(
        `SELECT 1 FROM play_list_publishers m JOIN play_lists l ON l.id=m.list_id
          WHERE m.publisher_id=$1 AND l.competitor_id=ANY($2::int[]) LIMIT 1`,
        [row.id, options.scopeIds]
      );
      if (!membership.rows.length) return {success:false,status:'forbidden',error:'This publisher is outside your permitted competitors.'};
    }
  }


  if (!pubId) {
    let accRes = await pool.query(
      `SELECT id FROM accounts WHERE normalized_name = $1 OR LOWER(TRIM(publisher_name)) = $2 ORDER BY id LIMIT 1`,
      [legacyNormalizedPub, normalizedPub]
    );
    let accId = accRes.rows[0]?.id;
    if (!accId) {
      const insAcc = await pool.query(
        `INSERT INTO accounts (publisher_name, normalized_name) VALUES ($1, $2) RETURNING id`,
        [pubName, legacyNormalizedPub]
      );
      accId = insAcc.rows[0].id;
    }

    const insPub = await pool.query(
      `INSERT INTO play_publishers (id, publisher_name, normalized_name, developer_id, source_url, last_scan_status)
       VALUES ($1, $2, $3, $4, $5, 'complete')
       ON CONFLICT (normalized_name) DO UPDATE SET developer_id = COALESCE(play_publishers.developer_id, EXCLUDED.developer_id)
       RETURNING id`,
      [accId, pubName, normalizedPub, devId, developerUrl]
    );
    pubId = insPub.rows[0].id;
  }

  // 2. UPSERT into games table (preserving campaign evidence!)
  const isPaidStatus = isPreRegister ? 'PRICE_TBA' : (isPaid ? 'PAID' : 'FREE');
  const updMs = Number(appData.updated);
  const updIso = storeUpdateDate({ last_updated_date: appData.lastUpdatedDate }) || storeUpdateDateFromEpoch(updMs);
  const upsertGame = await pool.query(
    `INSERT INTO games (
       package_name, title, category, rating, ratings_count, icon, header_image,
       description, short_description, installs, min_installs, released, release_date,
       original_release_date, last_updated_date,
       updated, is_paid, price, currency, price_text, developer_name, developer_id, developer_url,
       first_seen_at, last_seen_at, store_scanned_at, discovery_source,
       price_status, price_source
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7,
       $8, $9, $10, $11, $12, $13::date,
       $13::date, $23::date,
       $14, $15, $16, $17, $18, $19, $20, $21,
       now(), now(), now(), 'single_game_import',
       $22, 'play_store_price'
     )
     ON CONFLICT (package_name) DO UPDATE SET
       title = COALESCE(NULLIF(EXCLUDED.title, ''), games.title),
       rating = CASE WHEN EXCLUDED.rating > 0 THEN EXCLUDED.rating ELSE games.rating END,
       ratings_count = CASE WHEN EXCLUDED.ratings_count > 0 THEN EXCLUDED.ratings_count ELSE games.ratings_count END,
       icon = COALESCE(EXCLUDED.icon, games.icon),
       header_image = COALESCE(EXCLUDED.header_image, games.header_image),
       description = COALESCE(NULLIF(EXCLUDED.description, ''), games.description),
       short_description = COALESCE(NULLIF(EXCLUDED.short_description, ''), games.short_description),
       installs = COALESCE(EXCLUDED.installs, games.installs),
       min_installs = GREATEST(COALESCE(EXCLUDED.min_installs, 0), COALESCE(games.min_installs, 0)),
       released = CASE WHEN EXCLUDED.released IS NOT NULL AND EXCLUDED.released <> 'Unknown' THEN EXCLUDED.released ELSE games.released END,
       release_date = COALESCE(EXCLUDED.release_date, games.release_date),
       original_release_date = COALESCE(EXCLUDED.original_release_date, games.original_release_date),
       last_updated_date = COALESCE(EXCLUDED.last_updated_date, games.last_updated_date),
       updated = COALESCE(NULLIF(EXCLUDED.updated, 0), games.updated),
       is_paid = EXCLUDED.is_paid,
       price = COALESCE(EXCLUDED.price, games.price),
       currency = COALESCE(EXCLUDED.currency, games.currency),
       price_text = COALESCE(EXCLUDED.price_text, games.price_text),
       price_status = CASE WHEN games.manual_price_status IS NOT NULL THEN games.price_status ELSE EXCLUDED.price_status END,
       price_source = CASE WHEN games.manual_price_status IS NOT NULL THEN games.price_source ELSE EXCLUDED.price_source END,
       developer_name = COALESCE(EXCLUDED.developer_name, games.developer_name),
       developer_id = COALESCE(EXCLUDED.developer_id, games.developer_id),
       developer_url = COALESCE(EXCLUDED.developer_url, games.developer_url),
       last_seen_at = now(),
       store_scanned_at = now()
     RETURNING id, package_name, title, real_installs`,
    [
      pkg,
      appData.title || pkg,
      appData.genre || 'Game',
      Number(appData.score) || 0,
      Number(appData.ratings) || 0,
      fixUrl(appData.icon),
      fixUrl(appData.headerImage),
      appData.description || null,
      appData.summary || null,
      appData.installs || null,
      Number(appData.minInstalls) || 0,
      appData.released || 'Unknown',
      relIso,
      appData.updated || 0,
      isPaid,
      priceNum,
      currency,
      priceText,
      pubName,
      devId,
      developerUrl,
      isPaidStatus,
      updIso
    ]
  );

  const gameId = upsertGame.rows[0].id;

  if (pubId && gameId) {
    await linkGameToCanonicalPublisher(pool, {
      publisherId: pubId,
      gameId,
      packageName: pkg,
      reason: 'single_game_import'
    });
  }

  const recovered = await restoreVerifiedPlayPackages(pool, [pkg], { source: 'single_game_import', preregister: isPreRegister });

  try {
    await applyPriceClassification(
      pool,
      pkg,
      offerFromGplayApp(appData),
      [appData.summary, appData.description],
      { source: 'single_game_scan', prevRow: prevGameRow || undefined }
    );
  } catch (e) {
    console.warn('[PriceClassification] single game error for ' + pkg + ':', e.message);
  }

  await recordGameChanges(pool, pkg, prevGameRow, {
    title: appData.title || pkg,
    icon: fixUrl(appData.icon)
  });

  try {
    await runFullTelemetryForPackage(pool, pkg, { forceRefresh: true });
  } catch {}

  await pool.query(
    `UPDATE play_publishers p
     SET
       total_games = sub.total_cnt,
       free_games = sub.free_cnt,
       paid_games = sub.paid_cnt
     FROM (
       SELECT
         ag.account_id,
         COUNT(DISTINCT g.id)::int AS total_cnt,
         COUNT(DISTINCT g.id) FILTER (WHERE ${effectiveStatusSql('g')} = 'FREE')::int AS free_cnt,
         COUNT(DISTINCT g.id) FILTER (WHERE ${effectiveStatusSql('g')} = 'PAID')::int AS paid_cnt
       FROM account_games ag
       JOIN games g ON g.id = ag.game_id AND COALESCE(g.is_suspended, false) = false
       WHERE ag.account_id = $1
       GROUP BY ag.account_id
     ) sub
     WHERE p.id = sub.account_id`,
    [pubId]
  );

  return {
    success: true,
    isNew: !prevGameRow,
    restoredGames: recovered.restoredGames,
    packageName: pkg,
    title: appData.title || pkg,
    publisher: pubName,
    isPaid,
    priceText
  };
}

/**
 * Initialize Play Store Intelligence schema non-destructively and backfill from
 * existing `competitors`, `accounts`, `account_games`, and `games`.
 */
async function initializePlayStoreStorage(pool) {
  await initializePriceClassificationStorage(pool);
  await pool.query(`
    ALTER TABLE games
      ADD COLUMN IF NOT EXISTS first_seen_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ DEFAULT now(),
      ADD COLUMN IF NOT EXISTS discovery_source TEXT DEFAULT 'play_publisher';

    ALTER TABLE games
      ALTER COLUMN first_seen_at SET DEFAULT now();

    WITH min_ads AS (
      SELECT game_id, MIN(first_seen_at) AS min_seen
      FROM ad_creatives
      WHERE game_id IS NOT NULL
      GROUP BY game_id
    )
    UPDATE games g
    SET first_seen_at = COALESCE(
      g.store_scanned_at,
      g.installs_scanned_at,
      ma.min_seen,
      now()
    )
    FROM min_ads ma
    WHERE g.first_seen_at IS NULL AND g.id = ma.game_id;

    UPDATE games
    SET first_seen_at = COALESCE(store_scanned_at, installs_scanned_at, now())
    WHERE first_seen_at IS NULL;

    UPDATE games
    SET campaign_active = false,
        release_status = 'SUSPENDED'
    WHERE COALESCE(is_suspended, false) = true OR release_status = 'SUSPENDED';

    CREATE TABLE IF NOT EXISTS play_publishers (
      id SERIAL PRIMARY KEY,
      publisher_name TEXT NOT NULL,
      normalized_name TEXT NOT NULL UNIQUE,
      display_name TEXT,
      developer_id TEXT,
      source_url TEXT NOT NULL,
      total_games INTEGER NOT NULL DEFAULT 0,
      free_games INTEGER NOT NULL DEFAULT 0,
      paid_games INTEGER NOT NULL DEFAULT 0,
      avg_rating DOUBLE PRECISION,
      total_reviews BIGINT NOT NULL DEFAULT 0,
      total_installs BIGINT NOT NULL DEFAULT 0,
      daily_installs_delta BIGINT NOT NULL DEFAULT 0,
      last_scan_status TEXT DEFAULT 'unscanned',
      last_scan_detail TEXT,
      last_scanned_at TIMESTAMPTZ,
      last_successful_scan_at TIMESTAMPTZ,
      is_suspended_account BOOLEAN NOT NULL DEFAULT false,
      account_suspended_at TIMESTAMPTZ,
      manual_unsuspended BOOLEAN NOT NULL DEFAULT false,
      manual_unsuspended_at TIMESTAMPTZ,
      manual_unsuspended_by TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );

    ALTER TABLE play_publishers
      ADD COLUMN IF NOT EXISTS is_suspended_account BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS account_suspended_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS manual_unsuspended BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS manual_unsuspended_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS manual_unsuspended_by TEXT,
      ADD COLUMN IF NOT EXISTS canonical_dev_query TEXT;

    CREATE TABLE IF NOT EXISTS play_lists (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      ads_id TEXT,
      description TEXT,
      competitor_id INTEGER REFERENCES competitors(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT now(),
      updated_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS play_list_publishers (
      list_id INTEGER NOT NULL REFERENCES play_lists(id) ON DELETE CASCADE,
      publisher_id INTEGER NOT NULL REFERENCES play_publishers(id) ON DELETE CASCADE,
      added_at TIMESTAMPTZ DEFAULT now(),
      PRIMARY KEY (list_id, publisher_id)
    );

    CREATE INDEX IF NOT EXISTS idx_play_list_publishers_pub ON play_list_publishers(publisher_id);

    CREATE TABLE IF NOT EXISTS play_scan_snapshots (
      id SERIAL PRIMARY KEY,
      publisher_id INTEGER REFERENCES play_publishers(id) ON DELETE CASCADE,
      publisher_name TEXT NOT NULL,
      status TEXT NOT NULL,
      status_detail TEXT,
      total_games INTEGER NOT NULL DEFAULT 0,
      free_games INTEGER NOT NULL DEFAULT 0,
      paid_games INTEGER NOT NULL DEFAULT 0,
      new_games_count INTEGER NOT NULL DEFAULT 0,
      added_packages JSONB DEFAULT '[]'::jsonb,
      scanned_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS hierarchy_relationship_backup (
      id SERIAL PRIMARY KEY,
      backup_type TEXT NOT NULL,
      table_name TEXT NOT NULL,
      record_json JSONB NOT NULL,
      reason TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS game_publisher_history (
      id SERIAL PRIMARY KEY,
      game_id INTEGER NOT NULL,
      package_name TEXT,
      previous_publisher_id INTEGER,
      new_publisher_id INTEGER,
      reason TEXT,
      recorded_at TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS deleted_play_publishers (
      normalized_name TEXT PRIMARY KEY,
      developer_id TEXT,
      original_name TEXT,
      deleted_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS game_change_logs (
      id BIGSERIAL PRIMARY KEY,
      package_name TEXT NOT NULL,
      field_name TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_game_change_logs_pkg_date
      ON game_change_logs(package_name, changed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_game_change_logs_changed_at
      ON game_change_logs(changed_at DESC);

    ALTER TABLE games
      ADD COLUMN IF NOT EXISTS was_previously_suspended BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS republished_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS republish_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS last_suspended_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS added_by TEXT;

    CREATE TABLE IF NOT EXISTS atlas_background_jobs (
      job_type TEXT PRIMARY KEY,
      payload_json JSONB,
      status TEXT NOT NULL DEFAULT 'idle',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    UPDATE games
    SET last_suspended_at = COALESCE(last_suspended_at, suspended_at)
    WHERE suspended_at IS NOT NULL AND last_suspended_at IS NULL;

    CREATE TABLE IF NOT EXISTS game_availability_events (
      id BIGSERIAL PRIMARY KEY,
      package_name TEXT NOT NULL,
      event_type TEXT NOT NULL,
      detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      source TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_game_availability_events_pkg_date
      ON game_availability_events(package_name, detected_at DESC);
    CREATE INDEX IF NOT EXISTS idx_game_availability_events_type_date
      ON game_availability_events(event_type, detected_at DESC);
  `);

  await syncLegacyAccountsAndCompetitors(pool);
  scheduleStartup404Reconciliation(pool);
  scheduleDailyAvailabilityChecker(pool);
}

let dailyAvailabilityTimer = null;
function scheduleDailyAvailabilityChecker(pool) {
  if (dailyAvailabilityTimer) return;
  dailyAvailabilityTimer = setInterval(() => {
    runDailyAvailabilityCheck(pool, { source: 'daily_scheduler' }).catch((err) => {
      console.warn('[DailyAvailabilityCheck]:', err?.message || err);
    });
  }, 24 * 60 * 60 * 1000);
  if (typeof dailyAvailabilityTimer.unref === 'function') {
    dailyAvailabilityTimer.unref();
  }
}

let availabilityCheckStatus = {
  running: false,
  state: 'idle',
  phase: 'idle',
  checkedSuspended: 0,
  totalSuspended: 0,
  republishedFound: 0,
  checkedLive: 0,
  totalLive: 0,
  newlySuspendedFound: 0,
  startedAt: null,
  finishedAt: null,
  lastRunAt: null,
  log: ''
};

async function probePackageLiveOnPlay(pkg) {
  return probePlayAvailability(pkg, {
    fetchDs5: name => withPlayHttpSlot(() => fetchPlayStoreDs5(name, { timeoutMs: 8000 })),
    fetchApp: (name, country) => withPlayHttpSlot(() => fetchScraper('app', { appId: name, country, lang: 'en' }, { timeoutMs: 7000, label: `gplay.app(${name}, ${country})` }))
  });
}

async function markPlayPackageUnavailable(pool, pkg, source) {
  const result = await pool.query(
    `WITH suspended AS (
       UPDATE games SET is_suspended = true, suspended_at = COALESCE(suspended_at, now()),
         last_suspended_at = COALESCE(suspended_at, last_suspended_at, now()),
         release_status = 'SUSPENDED', campaign_active = false
       WHERE package_name = $1 AND COALESCE(is_suspended, false) = false
         AND COALESCE(release_status, 'LIVE') <> 'SUSPENDED'
       RETURNING package_name
     )
     INSERT INTO game_availability_events (package_name, event_type, source)
     SELECT package_name, 'suspended', $2 FROM suspended`, [pkg, source]
  );
  return result.rowCount || 0;
}

async function runDailyAvailabilityCheck(pool, { source = 'daily_scheduler', maxLiveBatch = 400 } = {}) {
  if (availabilityCheckStatus.running || playScanStatus.running) {
    return { skipped: true, availabilityCheckStatus };
  }

  availabilityCheckStatus = {
    running: true,
    state: 'running',
    phase: 'checking_suspended',
    checkedSuspended: 0,
    totalSuspended: 0,
    republishedFound: 0,
    checkedLive: 0,
    totalLive: 0,
    newlySuspendedFound: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    lastRunAt: availabilityCheckStatus.lastRunAt,
    log: 'Checking suspended games for republishes...'
  };

  let changed = false;
  try {
    const suspRes = await pool.query(
      `SELECT package_name FROM games
       WHERE COALESCE(is_suspended, false) = true OR release_status = 'SUSPENDED'
       ORDER BY suspended_at DESC NULLS LAST`
    );
    const suspPkgs = (suspRes.rows || []).map((r) => r.package_name).filter(Boolean);
    availabilityCheckStatus.totalSuspended = suspPkgs.length;

    await mapWithConcurrency(suspPkgs, 5, async (pkg) => {
      const status = await probePackageLiveOnPlay(pkg);
      availabilityCheckStatus.checkedSuspended += 1;
      if (status.status === 'live') {
        const restored = await restoreVerifiedPlayPackages(pool, [pkg], { source, preregister: status.preregister });
        availabilityCheckStatus.republishedFound += restored.restoredGames;
        changed ||= Boolean(restored.restoredGames || restored.restoredPublishers);
      }
    });

    availabilityCheckStatus.phase = 'checking_live';
    availabilityCheckStatus.log = `Checked ${suspPkgs.length} suspended game(s) (${availabilityCheckStatus.republishedFound} republished). Checking live games for suspensions...`;

    const liveRes = await pool.query(
      `SELECT package_name FROM games
       WHERE COALESCE(is_suspended, false) = false
         AND COALESCE(release_status, 'LIVE') <> 'SUSPENDED'
         AND (store_scanned_at IS NULL OR store_scanned_at < now() - INTERVAL '20 hours')
       ORDER BY store_scanned_at ASC NULLS FIRST
       LIMIT $1`,
      [maxLiveBatch]
    );
    const livePkgs = (liveRes.rows || []).map((r) => r.package_name).filter(Boolean);
    availabilityCheckStatus.totalLive = livePkgs.length;

    await mapWithConcurrency(livePkgs, 5, async (pkg) => {
      const status = await probePackageLiveOnPlay(pkg);
      availabilityCheckStatus.checkedLive += 1;
      if (status.status === 'not_found') {
        const suspended = await markPlayPackageUnavailable(pool, pkg, source);
        availabilityCheckStatus.newlySuspendedFound += suspended;
        changed ||= Boolean(suspended);
      } else if (status.status === 'live') {
        const restored = await restoreVerifiedPlayPackages(pool, [pkg], { source, preregister: status.preregister });
        changed ||= Boolean(restored.restoredGames || restored.restoredPublishers);
        await pool.query(`UPDATE games SET store_scanned_at = now() WHERE package_name = $1`, [pkg]).catch(() => {});
      }
    });

    if (changed) {
      await recomputePublisherSuspensionStatus(pool);
      refreshPlayPublisherCatalogue(null, { final: true });
    }

    const nowIso = new Date().toISOString();
    availabilityCheckStatus = {
      ...availabilityCheckStatus,
      running: false,
      state: 'complete',
      phase: 'complete',
      finishedAt: nowIso,
      lastRunAt: nowIso,
      log: `Availability check complete: ${availabilityCheckStatus.republishedFound} republished, ${availabilityCheckStatus.newlySuspendedFound} newly suspended.`
    };
    return availabilityCheckStatus;
  } catch (err) {
    availabilityCheckStatus = {
      ...availabilityCheckStatus,
      running: false,
      state: 'error',
      phase: 'error',
      finishedAt: new Date().toISOString(),
      log: `Availability check failed: ${err?.message || 'Unknown error'}`
    };
    return availabilityCheckStatus;
  }
}

let startup404ReconcileScheduled = false;
function scheduleStartup404Reconciliation(pool) {
  if (startup404ReconcileScheduled) return;
  startup404ReconcileScheduled = true;
  setImmediate(() => {
    reconcileStuck404Publishers(pool).catch((err) => {
      console.warn('[PlayStoreStartup404Reconcile]:', err?.message || err);
    });
  });
}

/**
 * Reconcile any play_publishers currently stuck in last_scan_status = 'error' due to 404/not found
 * by checking all linked games on Google Play, marking 404 games SUSPENDED (removing campaign_active),
 * recomputing counts, and updating publisher status to 'complete'.
 */
async function reconcileStuck404Publishers(pool) {
  const stuckRes = await pool.query(
    `SELECT id, publisher_name, source_url, developer_id
     FROM play_publishers
     WHERE last_scan_status = 'error'
       AND (last_scan_detail ILIKE '%404%' OR last_scan_detail ILIKE '%not found%')
     ORDER BY id ASC`
  );
  const rows = stuckRes.rows || [];
  if (rows.length === 0) return { processed: 0, suspendedGames: 0 };

  let processed = 0;
  let suspendedGames = 0;
  await mapWithConcurrency(rows, 3, async (pub) => {
    const validated = validatePlayStoreUrl(pub.source_url || pub.publisher_name);
    if (!validated.valid) return;
    if (!validated.developerId && pub.developer_id) validated.developerId = pub.developer_id;
    const res = await scanAndSavePlayPublisher(pool, validated);
    processed += 1;
    suspendedGames += Number(res?.suspendedCount) || 0;
  });

  if (processed > 0) {
    invalidatePlayOverviewCache();
  }
  return { processed, suspendedGames };
}

/**
 * Sync legacy `competitors` and `accounts` rows into `play_lists`, `play_publishers`, and `play_list_publishers`,
 * consolidating duplicate publisher rows and refreshing aggregate publisher stats.
 */
async function syncLegacyAccountsAndCompetitors(pool) {
  await reconcileCompetitorsByAdsId(pool).catch((err) =>
    console.warn('[Play Sync] Competitor reconciliation warning:', err.message)
  );

  // Sync existing `competitors` into `play_lists` (matching by competitor_id, ads_id, or name)
  await pool.query(`
    INSERT INTO play_lists (name, ads_id, description, competitor_id)
    SELECT c.name, c.ads_id,
           CASE WHEN c.ads_id IS NOT NULL THEN 'Imported from Competitor ' || c.ads_id ELSE 'Competitor Group' END,
           c.id
    FROM competitors c
    WHERE NOT EXISTS (
      SELECT 1 FROM play_lists pl
      WHERE pl.competitor_id = c.id
         OR (c.ads_id IS NOT NULL AND LOWER(TRIM(pl.ads_id)) = LOWER(TRIM(c.ads_id)))
         OR LOWER(TRIM(pl.name)) = LOWER(TRIM(c.name))
    );
  `);

  // Promote any placeholder play_lists names whose linked competitor already has a real saved name
  await pool.query(`
    UPDATE play_lists pl
    SET name = c.name,
        ads_id = COALESCE(pl.ads_id, c.ads_id),
        updated_at = now()
    FROM competitors c
    WHERE (pl.competitor_id = c.id OR (c.ads_id IS NOT NULL AND pl.ads_id IS NOT NULL AND LOWER(TRIM(pl.ads_id)) = LOWER(TRIM(c.ads_id))))
      AND (pl.name ILIKE 'Unsaved (%' OR (pl.ads_id IS NOT NULL AND LOWER(TRIM(pl.name)) = LOWER(TRIM(pl.ads_id))))
      AND c.name IS NOT NULL
      AND TRIM(c.name) <> ''
      AND c.name NOT ILIKE 'Unsaved (%'
      AND (c.ads_id IS NULL OR LOWER(TRIM(c.name)) <> LOWER(TRIM(c.ads_id)))
      AND NOT EXISTS (
        SELECT 1 FROM play_lists pl2
        WHERE pl2.id <> pl.id AND LOWER(TRIM(pl2.name)) = LOWER(TRIM(c.name))
      );
  `);

  // Advance play_publishers sequence past max(id) first to prevent primary key collision
  await pool.query(`
    SELECT setval(
      pg_get_serial_sequence('play_publishers', 'id'),
      GREATEST(COALESCE((SELECT MAX(id) FROM play_publishers), 1), COALESCE((SELECT MAX(id) FROM accounts), 1))
    );
  `);

  // Purge 0-title placeholder "Unsaved (AR...)" / "AR..." rows that leaked from failed Ads Transparency lookups
  await pool.query(`
    DELETE FROM play_publishers p
    WHERE (p.publisher_name ILIKE 'Unsaved (%' OR p.publisher_name ~* '^AR[0-9]{10,}$')
      AND NOT EXISTS (SELECT 1 FROM account_games ag WHERE ag.account_id = p.id);
    DELETE FROM accounts a
    WHERE (a.publisher_name ILIKE 'Unsaved (%' OR a.publisher_name ~* '^AR[0-9]{10,}$')
      AND NOT EXISTS (SELECT 1 FROM account_games ag WHERE ag.account_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM play_publishers p WHERE p.id = a.id);
  `).catch(() => {});

  // Consolidate duplicate accounts in `accounts` (same LOWER(TRIM(publisher_name))) into the lowest account_id
  // in bulk SQL statements with NOT EXISTS guards to prevent duplicate key violations across both id and normalized_name
  await pool.query(`
    INSERT INTO play_publishers (id, publisher_name, normalized_name, source_url)
    SELECT
      MIN(a.id) AS canonical_id,
      (array_agg(a.publisher_name ORDER BY a.id ASC))[1] AS canonical_name,
      LOWER(TRIM(a.publisher_name)) AS norm_key,
      'https://play.google.com/store/apps/developer?id=' || REPLACE( (array_agg(a.publisher_name ORDER BY a.id ASC))[1], ' ', '+' ) AS source_url
    FROM accounts a
    WHERE TRIM(COALESCE(a.publisher_name, '')) <> ''
      AND a.publisher_name NOT ILIKE 'Unsaved (%'
      AND a.publisher_name !~* '^AR[0-9]{10,}$'
      AND NOT EXISTS (
        SELECT 1 FROM deleted_play_publishers d
        WHERE d.normalized_name = LOWER(TRIM(a.publisher_name))
           OR d.normalized_name = LOWER(REGEXP_REPLACE(a.publisher_name, '[^a-zA-Z0-9]', '', 'g'))
      )
      AND NOT EXISTS (
        SELECT 1 FROM play_publishers p
        WHERE p.id = a.id
           OR p.normalized_name = LOWER(TRIM(a.publisher_name))
           OR p.normalized_name = LOWER(REGEXP_REPLACE(a.publisher_name, '[^a-zA-Z0-9]', '', 'g'))
      )
    GROUP BY LOWER(TRIM(a.publisher_name))
    ON CONFLICT DO NOTHING;
  `);

  // Ensure every `play_publishers` row has a matching `accounts` row with the same `id`
  // so `account_games_account_id_fkey` (`REFERENCES accounts(id)`) never fails for newer publishers.
  await pool.query(`
    INSERT INTO accounts (id, competitor_id, publisher_name, normalized_name)
    SELECT p.id,
           (SELECT pl.competitor_id
            FROM play_list_publishers plp
            JOIN play_lists pl ON pl.id = plp.list_id
            WHERE plp.publisher_id = p.id AND pl.competitor_id IS NOT NULL
            ORDER BY pl.id ASC LIMIT 1),
           p.publisher_name,
           LOWER(REGEXP_REPLACE(p.publisher_name, '[^a-zA-Z0-9]', '', 'g'))
    FROM play_publishers p
    LEFT JOIN accounts a ON a.id = p.id
    WHERE a.id IS NULL
    ON CONFLICT (id) DO NOTHING;
  `);

  // Keep both `play_publishers` and `accounts` sequences synchronized past max(id)
  await pool.query(`
    SELECT setval(
      pg_get_serial_sequence('accounts', 'id'),
      GREATEST(COALESCE((SELECT MAX(id) FROM play_publishers), 1), COALESCE((SELECT MAX(id) FROM accounts), 1))
    );
    SELECT setval(
      pg_get_serial_sequence('play_publishers', 'id'),
      GREATEST(COALESCE((SELECT MAX(id) FROM play_publishers), 1), COALESCE((SELECT MAX(id) FROM accounts), 1))
    );
  `);

  // Copy any `account_games` links from secondary duplicate account rows onto their canonical `play_publishers.id`
  // only when the game is not already linked to a canonical publisher
  await pool.query(`
    INSERT INTO account_games (account_id, game_id)
    SELECT DISTINCT ON (ag.game_id) p.id, ag.game_id
    FROM accounts a
    JOIN play_publishers p ON p.normalized_name = LOWER(TRIM(a.publisher_name))
    JOIN account_games ag ON ag.account_id = a.id
    WHERE a.id <> p.id
      AND NOT EXISTS (
        SELECT 1 FROM account_games ag2
        JOIN play_publishers p2 ON p2.id = ag2.account_id
        WHERE ag2.game_id = ag.game_id
      )
    ORDER BY ag.game_id, p.id ASC
    ON CONFLICT DO NOTHING;
  `);

  // Remove orphaned secondary duplicate account_games links whose account_id is not a canonical play_publishers row
  await pool.query(`
    DELETE FROM account_games ag
    WHERE NOT EXISTS (SELECT 1 FROM play_publishers p WHERE p.id = ag.account_id)
      AND EXISTS (
        SELECT 1 FROM account_games ag2
        JOIN play_publishers p2 ON p2.id = ag2.account_id
        WHERE ag2.game_id = ag.game_id
      );
  `);

  // Ensure 1-to-1 unique index on account_games(game_id) when clean
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_account_games_unique_game_id ON account_games(game_id);
  `).catch(() => {});

  // Link every publisher to its primary `play_lists` entry corresponding to `accounts.competitor_id`
  // only if that publisher does not already have a competitor list assignment
  await pool.query(`
    INSERT INTO play_list_publishers (list_id, publisher_id)
    SELECT DISTINCT ON (p.id) pl.id, p.id
    FROM accounts a
    JOIN play_publishers p ON p.normalized_name = LOWER(TRIM(a.publisher_name))
    JOIN play_lists pl ON pl.competitor_id = a.competitor_id
    WHERE a.competitor_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM play_list_publishers plp WHERE plp.publisher_id = p.id
      )
    ORDER BY p.id, pl.id ASC
    ON CONFLICT (publisher_id) DO NOTHING;
  `).catch(async () => {
    // Fallback if unique index on publisher_id is not yet created
    await pool.query(`
      INSERT INTO play_list_publishers (list_id, publisher_id)
      SELECT DISTINCT ON (p.id) pl.id, p.id
      FROM accounts a
      JOIN play_publishers p ON p.normalized_name = LOWER(TRIM(a.publisher_name))
      JOIN play_lists pl ON pl.competitor_id = a.competitor_id
      WHERE a.competitor_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM play_list_publishers plp WHERE plp.publisher_id = p.id
        )
      ORDER BY p.id, pl.id ASC
      ON CONFLICT DO NOTHING;
    `);
  });

  // Deduplicate any existing multi-parent conflicts in play_list_publishers before enforcing 1-parent-per-publisher
  await deduplicatePlayListPublishers(pool);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_play_list_publishers_unique_publisher
      ON play_list_publishers(publisher_id);
  `).catch((err) => console.warn('[Play Sync] Unique publisher parent index warning:', err.message));

  // Advance play_publishers sequence past max(id)
  await pool.query(`
    SELECT setval(
      pg_get_serial_sequence('play_publishers', 'id'),
      GREATEST(COALESCE((SELECT MAX(id) FROM play_publishers), 1), COALESCE((SELECT MAX(id) FROM accounts), 1))
    );
  `);

  // Backfill aggregate metrics on `play_publishers` from existing `account_games` + `games`
  await pool.query(`
    WITH agg AS (
      SELECT
        p.id AS pub_id,
        COUNT(DISTINCT g.id)::int AS total_games,
        COUNT(DISTINCT g.id) FILTER (WHERE ${effectiveStatusSql('g')} = 'FREE')::int AS free_games,
        COUNT(DISTINCT g.id) FILTER (WHERE ${effectiveStatusSql('g')} = 'PAID')::int AS paid_games,
        AVG(NULLIF(g.rating, 0))::double precision AS avg_rating,
        COALESCE(SUM(COALESCE(g.ratings_count, 0)), 0)::bigint AS total_reviews,
        COALESCE(SUM(COALESCE(g.real_installs, g.min_installs, 0)), 0)::bigint AS total_installs,
        COALESCE(SUM(COALESCE(g.installs_delta_1d, 0)), 0)::bigint AS daily_installs_delta,
        MAX(COALESCE(g.store_scanned_at, g.installs_scanned_at, g.last_seen_at)) AS latest_game_scan,
        MAX(g.developer_id) FILTER (WHERE g.developer_id IS NOT NULL) AS dev_id
      FROM play_publishers p
      LEFT JOIN account_games ag ON ag.account_id = p.id
      LEFT JOIN games g ON g.id = ag.game_id AND COALESCE(g.is_suspended, false) = false
      GROUP BY p.id
    )
    UPDATE play_publishers p
    SET total_games = agg.total_games,
        free_games = agg.free_games,
        paid_games = agg.paid_games,
        avg_rating = agg.avg_rating,
        total_reviews = agg.total_reviews,
        total_installs = agg.total_installs,
        daily_installs_delta = agg.daily_installs_delta,
        developer_id = COALESCE(p.developer_id, agg.dev_id),
        last_scan_status = CASE
          WHEN p.last_scan_status IS NOT NULL AND p.last_scan_status <> 'unscanned' THEN p.last_scan_status
          WHEN agg.total_games > 0 THEN 'complete'
          ELSE 'unscanned'
        END,
        last_scanned_at = COALESCE(p.last_scanned_at, agg.latest_game_scan),
        last_successful_scan_at = COALESCE(
          p.last_successful_scan_at,
          CASE WHEN agg.total_games > 0 THEN COALESCE(agg.latest_game_scan, p.created_at) ELSE NULL END
        )
    FROM agg
    WHERE p.id = agg.pub_id;
  `);

  await recomputePublisherSuspensionStatus(pool);
}

async function deduplicatePlayListPublishers(pool) {
  const conflictRes = await pool.query(`
    SELECT publisher_id
    FROM play_list_publishers
    GROUP BY publisher_id
    HAVING COUNT(*) > 1
  `);
  if (conflictRes.rows.length === 0) return { resolved: 0 };

  let resolved = 0;
  for (const { publisher_id: pubId } of conflictRes.rows) {
    const candidatesRes = await pool.query(
      `SELECT plp.list_id, plp.publisher_id, plp.added_at,
              pl.name AS list_name, pl.competitor_id AS list_competitor_id,
              p.publisher_name, a.competitor_id AS account_competitor_id
       FROM play_list_publishers plp
       JOIN play_lists pl ON pl.id = plp.list_id
       JOIN play_publishers p ON p.id = plp.publisher_id
       LEFT JOIN accounts a ON a.id = p.id
       WHERE plp.publisher_id = $1
       ORDER BY plp.list_id ASC`,
      [pubId]
    );
    const rows = candidatesRes.rows || [];
    if (rows.length <= 1) continue;

    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const pubNorm = norm(rows[0].publisher_name);

    const scored = rows.map((r) => {
      const listNorm = norm(r.list_name);
      let score = 0;
      if (pubNorm && listNorm) {
        if (pubNorm === listNorm) score += 100;
        else if (pubNorm.length >= 4 && listNorm.length >= 4 && (listNorm.includes(pubNorm) || pubNorm.includes(listNorm))) {
          score += 50;
        }
      }
      if (r.account_competitor_id && Number(r.list_competitor_id) === Number(r.account_competitor_id)) {
        score += 20;
      }
      return { row: r, score };
    });

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return Number(a.row.list_id) - Number(b.row.list_id);
    });

    const winner = scored[0].row;
    const losers = scored.slice(1).map((s) => s.row);

    for (const loser of losers) {
      await pool
        .query(
          `INSERT INTO hierarchy_relationship_backup (backup_type, table_name, record_json, reason)
           VALUES ('dedup_single_parent_migration', 'play_list_publishers', $1::jsonb, 'Resolved multi-competitor conflict deterministically')`,
          [JSON.stringify({ list_id: loser.list_id, publisher_id: loser.publisher_id, added_at: loser.added_at })]
        )
        .catch(() => {});
      await pool.query(
        `DELETE FROM play_list_publishers WHERE list_id = $1 AND publisher_id = $2`,
        [loser.list_id, pubId]
      );
    }

    if (winner.list_competitor_id) {
      await pool.query(`UPDATE accounts SET competitor_id = $2 WHERE id = $1`, [pubId, winner.list_competitor_id]).catch(() => {});
    }
    resolved += 1;
  }
  return { resolved };
}

async function recomputePublisherSuspensionStatus(pool, publisherId = null, allowRestore = false) {
  const params = [];
  const whereClause = publisherId ? 'WHERE p.id = $1' : '';
  if (publisherId) params.push(Number(publisherId));

  await pool.query(
    `WITH counts AS (
       SELECT
         p.id AS pub_id,
         COUNT(DISTINCT g.id)::int AS linked_total,
         COUNT(DISTINCT g.id) FILTER (
           WHERE COALESCE(g.is_suspended, false) = false
             AND COALESCE(g.release_status, 'LIVE') <> 'SUSPENDED'
         )::int AS linked_live
       FROM play_publishers p
       LEFT JOIN account_games ag ON ag.account_id = p.id
       LEFT JOIN games g ON g.id = ag.game_id
       ${whereClause}
       GROUP BY p.id
     )
     UPDATE play_publishers p
     SET is_suspended_account = CASE
           WHEN c.linked_live > 0 AND ${allowRestore ? 'true' : 'false'} THEN false
           WHEN c.linked_total > 0 AND c.linked_live = 0 AND COALESCE(p.manual_unsuspended, false) = false THEN true
           ELSE p.is_suspended_account
         END,
         account_suspended_at = CASE
           WHEN c.linked_live > 0 AND ${allowRestore ? 'true' : 'false'} THEN NULL
           WHEN c.linked_total > 0 AND c.linked_live = 0 AND COALESCE(p.manual_unsuspended, false) = false
             THEN COALESCE(p.account_suspended_at, now())
           ELSE p.account_suspended_at
         END
     FROM counts c
     WHERE p.id = c.pub_id`,
    params
  );
}

/**
 * Read the Google Sheet 'Competitor Analysis' tab and preview/import lists + publisher accounts.
 */
async function fetchSheetCompetitorAnalysis(pool) {
  let authConfig = { scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] };
  if (process.env.GOOGLE_CREDENTIALS_JSON) {
    authConfig.credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS_JSON);
  } else {
    authConfig.keyFile = path.join(__dirname, 'google-credentials.json');
  }
  const auth = new google.auth.GoogleAuth(authConfig);
  const sheets = google.sheets({ version: 'v4', auth });

  const settingsQuery = await pool.query("SELECT value FROM settings WHERE key = 'google_sheet_id'");
  const sheetId = settingsQuery.rows[0]?.value || '1tQysvSfuGZ3p9sydcueagW4fS_h2PufqDN0nx3i7ohs';

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: "'Competitor Analysis'"
  });

  const rows = res.data.values || [];
  const headers = rows[0] || [];

  const existingPubsRes = await pool.query(
    `SELECT id, publisher_name, normalized_name, developer_id, source_url, last_scan_status FROM play_publishers`
  );
  const existingByNormName = new Map();
  const existingByDevId = new Map();
  const existingByUrl = new Map();
  const existingByAlphaKey = new Map();

  for (const p of existingPubsRes.rows) {
    const norm = String(p.normalized_name || '').trim().toLowerCase();
    if (norm && !existingByNormName.has(norm)) existingByNormName.set(norm, p);

    const devIdKey = String(p.developer_id || '').trim().toLowerCase();
    if (devIdKey && !existingByDevId.has(devIdKey)) existingByDevId.set(devIdKey, p);

    const urlKey = String(p.source_url || '').trim().toLowerCase();
    if (urlKey && !existingByUrl.has(urlKey)) existingByUrl.set(urlKey, p);

    const alphaKey = String(p.publisher_name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (alphaKey && !/^\d+$/.test(alphaKey) && !existingByAlphaKey.has(alphaKey)) {
      existingByAlphaKey.set(alphaKey, p);
    }
  }

  const existingListsRes = await pool.query(`SELECT id, name, ads_id, competitor_id FROM play_lists`);
  const existingListByName = new Map(
    existingListsRes.rows.map((l) => [String(l.name || '').trim().toLowerCase(), l])
  );
  const existingListByAdsId = new Map(
    existingListsRes.rows.filter((l) => l.ads_id).map((l) => [String(l.ads_id).trim().toUpperCase(), l])
  );

  const columns = [];
  let totalLinksInSheet = 0;
  const uniqueSheetPublishers = new Map();
  const invalidEntries = [];

  for (let colIdx = 0; colIdx < headers.length; colIdx++) {
    const rawHeader = String(headers[colIdx] || '').trim();
    if (!rawHeader) continue;

    // Parse "<Competitor Name> [<AR_ID>]"
    const match = rawHeader.match(/^(.*?)\s*\[(AR\d+)\]\s*$/i);
    const listName = (match ? match[1] : rawHeader).trim();
    const adsId = match ? match[2].toUpperCase() : null;

    const existingList =
      (adsId && existingListByAdsId.get(adsId)) ||
      existingListByName.get(listName.toLowerCase()) ||
      null;
    const colPublishers = [];
    const seenInCol = new Set();

    for (let r = 1; r < rows.length; r++) {
      const cell = rows[r] && rows[r][colIdx] ? String(rows[r][colIdx]).trim() : '';
      if (!cell) continue;
      totalLinksInSheet += 1;

      const v = validatePlayStoreUrl(cell);
      if (!v.valid) {
        invalidEntries.push({ column: listName, row: r + 1, raw: cell, reason: v.reason });
        continue;
      }

      if (seenInCol.has(v.normalizedKey)) continue;
      seenInCol.add(v.normalizedKey);

      const alphaKey = v.publisher.toLowerCase().replace(/[^a-z0-9]/g, '');
      const matchedExisting =
        existingByNormName.get(v.normalizedKey) ||
        (v.developerId && existingByDevId.get(String(v.developerId).trim().toLowerCase())) ||
        existingByUrl.get(v.normalizedUrl.toLowerCase()) ||
        (alphaKey && !/^\d+$/.test(alphaKey) ? existingByAlphaKey.get(alphaKey) : null) ||
        null;

      colPublishers.push({
        publisher: v.publisher,
        normalizedKey: v.normalizedKey,
        normalizedUrl: v.normalizedUrl,
        developerId: v.developerId,
        alreadyInAtlas: Boolean(matchedExisting),
        existingPublisherId: matchedExisting?.id || null
      });

      const dedupeKey = matchedExisting ? `id:${matchedExisting.id}` : v.normalizedKey;
      if (!uniqueSheetPublishers.has(dedupeKey)) {
        uniqueSheetPublishers.set(dedupeKey, {
          ...v,
          alreadyInAtlas: Boolean(matchedExisting),
          lists: [listName]
        });
      } else {
        const entry = uniqueSheetPublishers.get(dedupeKey);
        if (!entry.lists.includes(listName)) entry.lists.push(listName);
      }
    }

    const newAccountsInCol = colPublishers.filter((p) => !p.alreadyInAtlas);
    columns.push({
      rawHeader,
      listName,
      adsId,
      alreadyExistsAsList: Boolean(existingList),
      existingListId: existingList?.id || null,
      accountCount: colPublishers.length,
      newAccountCount: newAccountsInCol.length,
      existingAccountCount: colPublishers.length - newAccountsInCol.length,
      newAccounts: newAccountsInCol.map((p) => ({
        publisher: p.publisher,
        normalizedUrl: p.normalizedUrl
      })),
      accounts: colPublishers
    });
  }

  const allUnique = [...uniqueSheetPublishers.values()];
  return {
    sheetId,
    totalColumns: columns.length,
    totalLinksInSheet,
    uniquePublishersCount: allUnique.length,
    newPublishersCount: allUnique.filter((p) => !p.alreadyInAtlas).length,
    existingPublishersCount: allUnique.filter((p) => p.alreadyInAtlas).length,
    invalidCount: invalidEntries.length,
    invalidEntries: invalidEntries.slice(0, 25),
    columns
  };
}

/**
 * Helper to execute a single country availability scan and persist results to `package_country_scans`.
 */
async function executeAndSaveSingleCountryScan(pool, packageName, onProgress = () => {}, options = {}) {
  const pkg = normalizePackageName(packageName);
  const gameRow = (
    await pool.query(`SELECT id, title, developer_name FROM games WHERE package_name = $1 LIMIT 1`, [pkg])
  ).rows[0];

  const { rows: scanRows } = await pool.query(
    `INSERT INTO package_country_scans (package_name, app_title, developer, status)
     VALUES ($1, $2, $3, 'running')
     RETURNING *`,
    [pkg, gameRow?.title || null, gameRow?.developer_name || null]
  );
  const scan = scanRows[0];

  try {
    const countryResult = await scanPackageCountries(pkg, {
      ...(options?.concurrency ? { concurrency: options.concurrency } : {}),
      onProgress
    });
    let appTitle = gameRow?.title || null;
    let developer = gameRow?.developer_name || null;

    await persistCountryScan(pool, scan.id, async client => {
      await client.query('DELETE FROM package_country_scan_results WHERE scan_id = $1', [scan.id]);

      if (countryResult.results.length > 0) {
        const payloadJson = JSON.stringify(
          countryResult.results.map((item) => ({
            country_code: item.countryCode,
            country_name: item.countryName,
            release_state: item.state,
            confidence: item.confidence,
            play_rating: item.playRating ?? null,
            ratings_count: item.ratingsCount || 0,
            reviews_count: item.reviewsCount || 0,
            rating_histogram: item.histogram || null,
            positive_ratings: item.positiveRatings || 0,
            negative_ratings: item.negativeRatings || 0,
            positive_share: item.positiveShare ?? null,
            negative_share: item.negativeShare ?? null,
            atlas_market_score: item.atlasMarketScore ?? null,
            performance_confidence: item.performanceConfidence || 'none',
            is_paid: item.isPaid === true,
            price: item.price ?? null,
            currency: item.currency || null,
            price_text: item.priceText || null,
            evidence: item.evidence || {}
          }))
        );

        await client.query(
          `INSERT INTO package_country_scan_results (
             scan_id, country_code, country_name, release_state, confidence,
             play_rating, ratings_count, reviews_count, rating_histogram,
             positive_ratings, negative_ratings, positive_share, negative_share,
             atlas_market_score, performance_confidence,
             is_paid, price, currency, price_text, evidence
           )
           SELECT
             $1,
             r.country_code, r.country_name, r.release_state, r.confidence,
             r.play_rating, r.ratings_count, r.reviews_count, r.rating_histogram,
             r.positive_ratings, r.negative_ratings, r.positive_share, r.negative_share,
             r.atlas_market_score, r.performance_confidence,
             r.is_paid, r.price, r.currency, r.price_text, COALESCE(r.evidence, '{}'::jsonb)
           FROM jsonb_to_recordset($2::jsonb) AS r(
             country_code CHAR(2),
             country_name TEXT,
             release_state TEXT,
             confidence TEXT,
             play_rating NUMERIC(4,3),
             ratings_count BIGINT,
             reviews_count BIGINT,
             rating_histogram JSONB,
             positive_ratings BIGINT,
             negative_ratings BIGINT,
             positive_share NUMERIC(6,2),
             negative_share NUMERIC(6,2),
             atlas_market_score NUMERIC(6,2),
             performance_confidence TEXT,
             is_paid BOOLEAN,
             price NUMERIC(12,4),
             currency TEXT,
             price_text TEXT,
             evidence JSONB
           )`,
          [scan.id, payloadJson]
        );
      }

      await client.query(
        `UPDATE package_country_scans
         SET status = 'complete',
             completed_at = now(),
             app_title = COALESCE($2, app_title),
             developer = COALESCE($3, developer),
             live_count = $4,
             preregister_count = $5,
             early_access_count = $6,
             unavailable_count = $7,
             unknown_count = $8,
             error_message = NULL
         WHERE id = $1`,
        [
          scan.id,
          appTitle,
          developer,
          countryResult.counts.live,
          countryResult.counts.pre_register,
          countryResult.counts.early_access,
          countryResult.counts.unavailable,
          countryResult.counts.unknown
        ]
      );

      const listingStatus = countryListingStatus(countryResult.counts);
      if (listingStatus) await restoreVerifiedPlayPackages(client, [pkg], { source: 'country_batch_scan', preregister: listingStatus === 'PRE_REGISTERED' });
    });

    return {
      scanId: Number(scan.id),
      packageName: pkg,
      counts: countryResult.counts
    };
  } catch (err) {
    await pool
      .query(
        `UPDATE package_country_scans
         SET status = 'error', completed_at = now(), error_message = $2
         WHERE id = $1 AND status <> 'complete'`,
        [scan.id, String(err?.message || err).slice(0, 1000)]
      )
      .catch(() => {});
    throw err;
  }
}

const BATCH_COUNTRY_GAME_CONCURRENCY = 2;

async function processCountryBatchLoop(pool) {
  if (countryBatchQueue.running) return;
  countryBatchQueue.running = true;
  countryBatchQueue.state = 'running';
  let lastCountryRefresh = 0;
  const changedPackages = new Set();
  const flushCountry = (final = false) => { refreshCountryCatalogue({ packages: [...changedPackages], final }); changedPackages.clear(); };

  try {
    const workerCount = Math.min(BATCH_COUNTRY_GAME_CONCURRENCY, Math.max(1, countryBatchQueue.pendingPackages.length));
    const runWorker = async () => {
      while (countryBatchQueue.pendingPackages.length > 0) {
        if (countryBatchQueue.cancelled || countryBatchQueue.paused) {
          return;
        }

        const nextItem = countryBatchQueue.pendingPackages.shift();
        if (!nextItem) continue;
        const pkg = nextItem.packageName;
        const title = nextItem.title || pkg;

        countryBatchQueue.currentPackage = pkg;
        countryBatchQueue.currentAppTitle = title;
        countryBatchQueue.currentCountryChecked = 0;
        countryBatchQueue.currentCountryTotal = COUNTRY_CODES.length;
        countryBatchQueue.log = `[${countryBatchQueue.completedPackages + 1}/${countryBatchQueue.totalPackages}] Scanning countries for ${title} (${pkg})...`;

        try {
          const res = await executeAndSaveSingleCountryScan(
            pool,
            pkg,
            (p) => {
              if (countryBatchQueue.currentPackage === pkg) {
                countryBatchQueue.currentCountryChecked = p.checked || 0;
                countryBatchQueue.currentCountryTotal = p.total || COUNTRY_CODES.length;
                countryBatchQueue.currentCountryCode = p.currentCountry || null;
              }
            },
            { concurrency: 10 }
          );
          countryBatchQueue.completedPackages += 1;
          changedPackages.add(pkg);
          if (Date.now() - lastCountryRefresh >= 30000) {
            lastCountryRefresh = Date.now();
            flushCountry();
          }
          countryBatchQueue.log = `[${countryBatchQueue.completedPackages}/${countryBatchQueue.totalPackages}] ${title}: Live in ${res.counts.live}/${COUNTRY_CODES.length} countries.`;
        } catch (err) {
          changedPackages.add(pkg);
          countryBatchQueue.completedPackages += 1;
          countryBatchQueue.failedPackages.push({
            packageName: pkg,
            title,
            error: err.message || 'Scan failed'
          });
          countryBatchQueue.log = `[${countryBatchQueue.completedPackages}/${countryBatchQueue.totalPackages}] ${title} failed: ${err.message}`;
          if (!countryBatchQueue.cancelled && countryBatchQueue.pendingPackages.length > 0 && (err.code === 'ATLAS_DB_UNAVAILABLE' || isConnectivityError(err))) {
            countryBatchQueue.paused = true;
            countryBatchQueue.log = 'Database recovery timed out. Remaining games are queued; resume when connected.';
            return;
          }
        }
      }
    };

    await runScanWithDatabaseRecovery({ isCancelled: () => countryBatchQueue.cancelled, onWait: () => { countryBatchQueue.log = "Database unavailable. Waiting to save and resume…"; }, onResume: () => { countryBatchQueue.log = "Database connection restored. Resuming queue."; } }, () => Promise.all(Array.from({ length: workerCount }, () => runWorker())));

    if (countryBatchQueue.cancelled) {
      countryBatchQueue.state = 'cancelled';
      countryBatchQueue.running = false;
      countryBatchQueue.finishedAt = new Date().toISOString();
      flushCountry(true);
      countryBatchQueue.log = `Country batch scan cancelled. Completed ${countryBatchQueue.completedPackages}/${countryBatchQueue.totalPackages} games.`;
      return;
    }

    if (countryBatchQueue.paused) {
      countryBatchQueue.state = 'paused';
      countryBatchQueue.running = false;
      flushCountry(true);
      countryBatchQueue.log = `Country batch scan paused (${countryBatchQueue.completedPackages}/${countryBatchQueue.totalPackages} done, ${countryBatchQueue.pendingPackages.length} remaining).`;
      return;
    }

    countryBatchQueue.running = false;
    countryBatchQueue.currentPackage = null;
    countryBatchQueue.currentAppTitle = null;
    countryBatchQueue.state = 'complete';
    countryBatchQueue.finishedAt = new Date().toISOString();
    flushCountry(true);
    countryBatchQueue.log = `Batch country scan complete. Scanned ${countryBatchQueue.completedPackages} games (${countryBatchQueue.skippedPackages} skipped as fresh, ${countryBatchQueue.failedPackages.length} failed).`;
  } catch (err) {
    countryBatchQueue.running = false;
    countryBatchQueue.state = 'error';
    countryBatchQueue.finishedAt = new Date().toISOString();
    flushCountry(true);
    countryBatchQueue.log = `Batch country scan error: ${err.message}`;
  }
}

// In-memory TTL cache for /api/play/overview so repeated tab switches and page reloads respond in <5ms
const playOverviewCache = createVersionedReadCache({ ttlMs: 180_000, staleMs: 300_000, runBackground: runBackgroundDatabaseWork });
const playSnapshots = createCatalogueSnapshots();
const playOverviewRows = createResidentCatalogue();
let playCatalogueVersion = Date.now();
const playCacheInvalidators = new Set();
function registerPlayCacheInvalidator(fn) {
  if (typeof fn === 'function') playCacheInvalidators.add(fn);
}
// Country scans only change listing status and country telemetry, not account
// memberships. Retain scoped snapshots and allow one coalesced refresh.
function refreshCountryCatalogue({ final = false, packages = null } = {}) {
  require('./CountryScanOverview').invalidateCountryOverview();
  if (!Array.isArray(packages) || packages.length) {
    const raw = playOverviewRows.peek();
    const wanted = new Set(packages || []);
    const matching = raw && Array.isArray(packages) ? raw[3].rows.filter(g => wanted.has(g.package_name)) : [];
    const covered = new Set(matching.map(g => g.package_name));
    const publisherIds = packages && covered.size === wanted.size ? [...new Set(matching.map(g => Number(g.publisher_id)))] : null;
    playOverviewRows.markDirty(publisherIds);
    schedulePlayWarmup();
    playOverviewCache.markStale();
    playCatalogueVersion = Math.max(Date.now(), playCatalogueVersion + 1);
  }
  if (final) {
    require('./WorkspaceSearch').invalidateWorkspaceSearch();
    for (const fn of playCacheInvalidators) {
      try { fn({ cascade: false, dataOnly: true }); } catch {}
    }
  }
}
function refreshPlayPublisherCatalogue(publisherIds, { final = false } = {}) {
  playOverviewRows.markDirty(publisherIds);
  playOverviewCache.markStale();
  playCatalogueVersion = Math.max(Date.now(), playCatalogueVersion + 1);
  schedulePlayWarmup();
  if (final) {
    require('./WorkspaceSearch').invalidateWorkspaceSearch();
    for (const fn of playCacheInvalidators) {
      try { fn({ cascade: false, dataOnly: true }); } catch {}
    }
  }
}
function invalidatePlayOverviewCache(options = {}) {
  require('./CountryScanOverview').invalidateCountryOverview();
  playSnapshots.invalidate();
  require('./WorkspaceSearch').invalidateWorkspaceSearch();
  playOverviewCache.invalidate();
  playOverviewRows.invalidate();
  schedulePlayWarmup();
  playCatalogueVersion = Math.max(Date.now(), playCatalogueVersion + 1);
  if (options?.cascade !== false) {
    for (const fn of playCacheInvalidators) {
      try {
        fn({ cascade: false });
      } catch {}
    }
  }
}

async function recordGameChanges(pool, packageName, prevRow, nextValues = {}) {
  if (!packageName || !prevRow) return;
  try {
    const prevTitle = String(prevRow.title || '').trim();
    const nextTitle = String(nextValues.title || '').trim();
    if (
      prevTitle &&
      nextTitle &&
      prevTitle !== packageName &&
      nextTitle !== packageName &&
      prevTitle.toLowerCase() !== nextTitle.toLowerCase()
    ) {
      await pool.query(
        `INSERT INTO game_change_logs (package_name, field_name, old_value, new_value)
         VALUES ($1, 'title', $2, $3)`,
        [packageName, prevTitle, nextTitle]
      );
    }

    const normIcon = (u) => String(u || '').trim().replace(/=[sw]\d+.*$/i, '');
    const prevIcon = normIcon(prevRow.icon);
    const nextIcon = normIcon(nextValues.icon);
    if (prevIcon && nextIcon && prevIcon !== nextIcon) {
      await pool.query(
        `INSERT INTO game_change_logs (package_name, field_name, old_value, new_value)
         VALUES ($1, 'icon', $2, $3)`,
        [packageName, prevRow.icon, nextValues.icon]
      );
    }
  } catch (err) {
    console.warn('[GameChangeLog] record error:', err?.message || err);
  }
}

const lookupRateMap = new Map();
function checkLookupRateLimit(req, bucket, maxPerMin) {
  const key = `${bucket}:${req.user?.id || req.ip || 'anon'}`;
  const now = Date.now();
  const rec = lookupRateMap.get(key);
  if (!rec || rec.resetAt <= now) {
    lookupRateMap.set(key, { count: 1, resetAt: now + 60000 });
    return true;
  }
  if (rec.count >= maxPerMin) return false;
  rec.count += 1;
  return true;
}

let playWarmPool = null;
let playWarmTimer = null;
function loadPlayOverviewRows(pool, forceFresh = false) {
  return playOverviewRows.read(async (previous, publisherIds) => {
    const tasks = [
        () => pool.query(`
          SELECT *
          FROM play_publishers
          ORDER BY total_games DESC, total_installs DESC, publisher_name ASC
        `),
        () => pool.query(`
          SELECT *
          FROM play_lists
          ORDER BY id ASC
        `),
        () => pool.query(`
          SELECT list_id, publisher_id
          FROM play_list_publishers
        `),
        (ids) => pool.query(`
          SELECT
            ag.account_id AS publisher_id,
            p.publisher_name,
            g.id,
            g.package_name,
            g.title,
            g.category,
            g.subcategories,
            g.rating,
            g.ratings_count,
            g.icon,
            g.installs,
            g.installs_tier,
            g.min_installs,
            g.real_installs,
            g.installs_delta_1d,
            g.released,
            g.release_date::text AS release_date,
            g.original_release_date::text AS original_release_date,
            g.last_updated_date::text AS last_updated_date,
            g.updated,
            g.is_paid,
            g.price,
            g.currency,
            g.price_text,
            g.ad_count,
            g.card_status,
            g.developer_id,
            g.developer_name,
            g.first_seen_at,
            g.last_seen_at,
            COALESCE(g.campaign_active, false) AS campaign_active,
            g.campaign_source,
            g.release_status,
            g.price_status,
            g.monetization_hint,
            g.monetization_hint_evidence,
            g.manual_price_status,
            g.manual_price_note,
            g.manual_price_by,
            COALESCE(g.is_suspended, false) AS is_suspended,
            g.suspended_at,
            COALESCE(g.was_previously_suspended, false) AS was_previously_suspended,
            g.republished_at,
            COALESCE(g.republish_count, 0) AS republish_count,
            g.last_suspended_at
          FROM account_games ag
          JOIN play_publishers p ON p.id = ag.account_id
          JOIN games g ON g.id = ag.game_id
          ${ids ? "WHERE ag.account_id = ANY($1::int[])" : ""}
          ORDER BY COALESCE(g.is_suspended, false) ASC, COALESCE(g.real_installs, g.min_installs, 0) DESC, COALESCE(g.ratings_count, 0) DESC, g.title ASC
        `, ids ? [ids] : []),
        () => pool.query(`
          SELECT *
          FROM play_scan_snapshots
          ORDER BY scanned_at DESC
          LIMIT 10
        `),
        (packages) => pool.query(`
          SELECT DISTINCT ON (package_name)
            id AS scan_id,
            package_name,
            live_count,
            preregister_count,
            early_access_count,
            unavailable_count,
            unknown_count,
            completed_at
          FROM package_country_scans
          WHERE status = 'complete'
          ${packages ? 'AND package_name = ANY($1::text[])' : ''}
          ORDER BY package_name, id DESC
        `, packages ? [packages] : []),
        (packages) => pool.query(`
          SELECT DISTINCT ON (package_name)
            package_name,
            old_value AS previous_title,
            changed_at
          FROM game_change_logs
          WHERE field_name = 'title'
          ${packages ? 'AND package_name = ANY($1::text[])' : ''}
          ORDER BY package_name, changed_at DESC
        `, packages ? [packages] : []).catch(error => { if (isTransientCatalogueError(error)) throw error; return { rows: [] }; }),
        (packages) => pool.query(`
          SELECT package_name,
                 ARRAY_AGG(real_installs ORDER BY snapshot_date ASC) AS pts
          FROM app_install_history
          WHERE snapshot_date >= CURRENT_DATE - 7
            AND real_installs IS NOT NULL
          ${packages ? "AND package_name = ANY($1::text[])" : ""}
          GROUP BY package_name
        `, packages ? [packages] : []).catch(error => { if (isTransientCatalogueError(error)) throw error; return { rows: [] }; }),
        () => pool.query(`
          SELECT
            g.id,
            g.name,
            g.description,
            COALESCE(array_agg(c.id) FILTER (WHERE c.id IS NOT NULL), '{}') AS competitor_ids,
            COALESCE(array_agg(c.name) FILTER (WHERE c.name IS NOT NULL), '{}') AS competitor_names
          FROM competitor_groups g
          LEFT JOIN competitor_group_members gm ON g.id = gm.group_id
          LEFT JOIN competitors c ON gm.competitor_id = c.id
          GROUP BY g.id
          ORDER BY g.name ASC
        `).catch(error => { if (isTransientCatalogueError(error)) throw error; return { rows: [] }; })
      ];
    if (!previous || !publisherIds) return readCatalogueQueries(tasks, 2);
    const ids = new Set(publisherIds.map(Number));
    const [pubs, changedGames, snaps] = await readCatalogueQueries([tasks[0], () => tasks[3](publisherIds), tasks[4]], 2);
    const packages = [...new Set([...previous[3].rows.filter(g => ids.has(Number(g.publisher_id))), ...changedGames.rows].map(g => g.package_name))];
    const extra = packages.length ? await readCatalogueQueries([() => tasks[5](packages), () => tasks[6](packages), () => tasks[7](packages)], 2) : [{rows:[]},{rows:[]},{rows:[]}];
    const merged = [pubs, previous[1], previous[2], replaceRows(previous[3], changedGames, publisherIds, g=>g.publisher_id, playOrder), snaps,
      replaceRows(previous[5], extra[0], packages, g=>g.package_name),
      replaceRows(previous[6], extra[1], packages, g=>g.package_name),
      replaceRows(previous[7], extra[2], packages, g=>g.package_name), previous[8]];
    return Object.assign(merged, { loadedAt: Date.now() });
  }, { fresh: forceFresh });
}
function schedulePlayWarmup() {
  if (!playWarmPool) return;
  if (playWarmTimer) return;
  playWarmTimer = setTimeout(() => {
    playWarmTimer = null;
    void runBackgroundDatabaseWork(() => runWithoutScanRecovery(() => loadPlayOverviewRows(playWarmPool))).catch(err => console.warn('[Play catalogue warmup]', err.message));
  }, 10000);
  playWarmTimer.unref?.();
}

function registerPlayStoreRoutes({ app, pool }) {
  playWarmPool = pool;
  schedulePlayWarmup();
  // Invalidate overview cache automatically whenever any Play Store mutation runs
  app.use('/api/play', (req, res, next) => {
    const path = String(req.path || '').replace(/\/+$/, '').toLowerCase();
    // Queue controls and link validation don't edit catalogue membership.
    // Scan progress/finalization is invalidated by the worker after commits.
    if (req.method !== 'GET' && req.method !== 'OPTIONS' &&
        !['/country-queue/start', '/country-queue/control', '/validate', '/cancel-scan', '/sheet-import-cancel', '/scan'].includes(path)) {
      res.on('finish', () => invalidatePlayOverviewCache());
    }
    next();
  });
  // 1. Validate Play Store publisher links
  app.post('/api/play/validate', (req, res) => {
    const links = parseInputLinks(req.body?.links || req.body?.urls || '');
    const validation = validatePlayBatch(links);
    const validItems = validation.filter((v) => v.valid && !v.duplicate);
    const validCount = validItems.length;
    const gamesCount = validItems.filter((v) => v.type === 'game').length;
    const publishersCount = validItems.filter((v) => v.type === 'publisher').length;
    const duplicateCount = validation.filter((v) => v.duplicate).length;
    const invalidCount = validation.filter((v) => !v.valid).length;
    res.json({
      totalSubmitted: validation.length,
      validCount,
      gamesCount,
      publishersCount,
      duplicateCount,
      invalidCount,
      validation
    });
  });

  // 1b. Ephemeral On-Demand Package Lookup (no DB writes; accessible to both users & admin)
  app.get('/api/play/lookup', async (req, res) => {
    try {
      if (!checkLookupRateLimit(req, 'lookup', 20)) {
        return res.status(429).json({ error: 'Rate limit exceeded for package lookups. Please wait a minute.' });
      }
      const rawInput = String(req.query?.packageName || req.query?.q || '').trim();
      if (!rawInput) {
        return res.status(400).json({ error: 'Package name or Google Play URL is required.' });
      }
      const validated = validatePlayStoreUrl(rawInput);
      const pkg = validated.valid && validated.type === 'game'
        ? normalizePackageName(validated.packageName)
        : normalizePackageName(rawInput);
      if (!pkg) {
        return res.status(400).json({ error: 'Invalid Android package name.' });
      }

      // Read-only check if already in Atlas
      const lookupScope = allowedIds(req.user);
      const existingRes = await pool.query(
        `SELECT g.id, g.package_name, g.title, p.publisher_name,
                (SELECT pl.name FROM play_list_publishers plp JOIN play_lists pl ON pl.id = plp.list_id WHERE plp.publisher_id = p.id AND ($2::int[] IS NULL OR pl.competitor_id=ANY($2::int[])) LIMIT 1) AS competitor_name
         FROM games g
         LEFT JOIN account_games ag ON ag.game_id = g.id
         LEFT JOIN play_publishers p ON p.id = ag.account_id
         WHERE g.package_name = $1 AND ($2::int[] IS NULL OR EXISTS (
           SELECT 1 FROM play_list_publishers m JOIN play_lists l ON l.id=m.list_id
           WHERE m.publisher_id=p.id AND l.competitor_id=ANY($2::int[])))
         LIMIT 1`,
        [pkg,lookupScope]
      );
      const existingRow = existingRes.rows[0] || null;

      // Live ephemeral fetch from Google Play (zero DB writes)
      const [gplayRes, ds5Res, reviewsRes] = await Promise.allSettled([
        fetchScraper('app', { appId: pkg, country: 'us', lang: 'en' }, { timeoutMs: 9000, label: `gplay.app(${pkg})` }),
        fetchPlayStoreDs5(pkg, { timeoutMs: 10000 }),
        fetchScraper('reviews', { appId: pkg, country: 'us', lang: 'en', sort: gplay.sort?.HELPFULNESS ?? 2, num: 6 }, { timeoutMs: 5000, label: `gplay.reviews(${pkg})` })
      ]);

      const appData = gplayRes.status === 'fulfilled' ? gplayRes.value : null;
      const ds5 = ds5Res.status === 'fulfilled' ? ds5Res.value : null;
      const reviewsPayload = reviewsRes.status === 'fulfilled' ? reviewsRes.value : null;

      if (!appData && !ds5) {
        return res.status(404).json({ error: `App "${pkg}" not found on Google Play Store (404).` });
      }

      const gplayScore = Number(appData?.score);
      const ds5Rating = Number(ds5?.rating);
      const resolvedRating =
        (Number.isFinite(gplayScore) && gplayScore > 0 ? gplayScore : null) ??
        (Number.isFinite(ds5Rating) && ds5Rating > 0 ? ds5Rating : null);

      const resolvedRatingsCount = Math.max(
        Number(appData?.ratings) || 0,
        Number(ds5?.ratingsCount) || 0
      );
      const writtenReviewsCount = Number(appData?.reviews) || 0;
      const ratingHistogram =
        appData?.histogram && typeof appData.histogram === 'object' ? appData.histogram : null;
      const rawReviewsList = Array.isArray(reviewsPayload?.data)
        ? reviewsPayload.data
        : Array.isArray(reviewsPayload)
        ? reviewsPayload
        : [];
      const sampleReviews = rawReviewsList
        .slice(0, 6)
        .map((r) => ({
          id: r.id || null,
          userName: r.userName || 'Play Store User',
          score: Number(r.score) || 0,
          date: r.date || null,
          text: String(r.text || '').trim(),
          thumbsUp: Number(r.thumbsUp) || 0,
          version: r.version || null
        }))
        .filter((r) => r.text);

      const offerInput = ds5 ? offerFromDs5(ds5) : offerFromGplayApp(appData);
      const descTexts = [
        ds5?.shortDescription || appData?.summary || '',
        ds5?.longDescription || appData?.description || ''
      ];
      const cls = classifyPlayPrice(offerInput, descTexts, null);

      const originalRelDate =
        ds5?.originalReleaseDate ||
        (appData?.released ? parseReleaseDateIso(appData.released) : null) ||
        null;
      const updMs = ds5?.updatedEpochMs || (Number(appData?.updated) || null);
      const lastUpdDate =
        ds5?.lastUpdatedDate ||
        (Number.isFinite(updMs) && updMs > 1000000000000 ? new Date(updMs).toISOString().slice(0, 10) : null);

      const devName = ds5?.developerName || appData?.developer || 'Unknown Developer';
      const devId = appData?.developerId ? String(appData.developerId) : null;
      const devUrl = devId
        ? `https://play.google.com/store/apps/dev?id=${encodeURIComponent(devId)}`
        : `https://play.google.com/store/apps/developer?id=${encodeURIComponent(devName)}`;

      res.json({
        ephemeral: true,
        alreadyInAtlas: Boolean(existingRow),
        existingContext: existingRow
          ? {
              publisherName: existingRow.publisher_name || null,
              competitorName: existingRow.competitor_name || null
            }
          : null,
        game: {
          package_name: pkg,
          title: ds5?.title || appData?.title || pkg,
          icon: fixUrl(ds5?.icon || appData?.icon),
          header_image: fixUrl(ds5?.headerImage || appData?.headerImage),
          developer_name: devName,
          developer_id: devId,
          developer_url: devUrl,
          developer_website: ds5?.developerWebsite || appData?.developerWebsite || null,
          category: appData?.genre || 'Game',
          subcategories: ds5?.subcategories || [],
          release_status: cls.release_status,
          pricing:
            cls.price_status === PRICE_STATUS.PAID
              ? 'paid'
              : cls.price_status === PRICE_STATUS.PRICE_TBA
              ? 'tba'
              : 'free',
          price_status: cls.price_status,
          price: cls.price,
          currency: cls.currency,
          price_text: cls.price_text,
          monetization_hint: cls.monetization_hint,
          monetization_hint_evidence: cls.monetization_hint_evidence,
          real_installs: ds5?.realInstalls ?? (Number(appData?.minInstalls) || null),
          installs: ds5?.installsTier || appData?.installs || '0+',
          min_installs: Number(appData?.minInstalls) || 0,
          rating: resolvedRating,
          review_count: resolvedRatingsCount,
          ratings_count: resolvedRatingsCount,
          written_reviews_count: writtenReviewsCount,
          rating_histogram: ratingHistogram,
          sample_reviews: sampleReviews,
          original_release_date: originalRelDate,
          last_updated_date: lastUpdDate,
          short_description: ds5?.shortDescription || appData?.summary || '',
          description: ds5?.longDescription || appData?.description || '',
          screenshots: Array.isArray(appData?.screenshots) ? appData.screenshots.slice(0, 6).map(fixUrl) : [],
          content_rating: appData?.contentRating || null,
          ad_supported: Boolean(appData?.adSupported),
          offers_iap: Boolean(appData?.offersIAP),
          store_url: `https://play.google.com/store/apps/details?id=${encodeURIComponent(pkg)}`
        }
      });
    } catch (err) {
      console.error('[Play Lookup Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to look up package on Google Play.' });
    }
  });

  app.post('/api/play/lookup/save', async (req, res) => {
    try {
      if (!checkLookupRateLimit(req, 'lookup_save', 10)) {
        return res.status(429).json({ error: 'Rate limit exceeded for saving games. Please wait a minute.' });
      }
      const rawInput = String(req.body?.packageName || '').trim();
      const pkg = normalizePackageName(rawInput);
      if (!pkg) {
        return res.status(400).json({ error: 'Valid package name is required.' });
      }
      const listId = req.body?.listId == null || req.body.listId === '' ? null : Number(req.body.listId);
      if (!(await canSaveLookup(pool,req.user,listId))) {
        return res.status(403).json({error:'Choose a competitor you have permission to save to.'});
      }
      // Existing games outside the approved scope may not be modified.
      const scopedIds=allowedIds(req.user);
      if (scopedIds!==null) {
        const found=await pool.query('SELECT 1 FROM games WHERE package_name=$1 LIMIT 1',[pkg]);
        if(found.rows.length && !(await canReadGame(pool,req.user,{packageName:pkg}))) return res.status(403).json({error:'This game is outside your permitted competitors.'});
      }

      // Clear any deletion tombstone if this publisher is being deliberately saved
      const result = await scanAndSavePlayGame(pool, pkg, {scopeIds:scopedIds});
      if (!result?.success) {
        return res.status(result?.status === "forbidden" ? 403 : 404).json({ error: result?.error || 'Could not save game from Google Play.' });
      }
      if (req.user?.username) {
        await pool.query(`UPDATE games SET added_by = COALESCE(added_by, $2) WHERE package_name = $1`, [
          pkg,
          req.user.username
        ]).catch(() => {});
      }

      if (result.publisherId && listId && Number.isInteger(listId) && listId > 0) {
        await pool.query(
          `INSERT INTO play_list_publishers (list_id, publisher_id)
           VALUES ($1, $2)
           ON CONFLICT (publisher_id) DO NOTHING`,
          [listId, result.publisherId]
        ).catch(() => {});
        const compRes = await pool.query(`SELECT l.competitor_id FROM play_lists l JOIN play_list_publishers m ON m.list_id=l.id WHERE l.id=$1 AND m.publisher_id=$2 LIMIT 1`, [listId,result.publisherId]);
        if (compRes.rows[0]?.competitor_id) {
          await pool.query(`UPDATE accounts SET competitor_id = $2 WHERE id = $1`, [
            result.publisherId,
            compRes.rows[0].competitor_id
          ]).catch(() => {});
        }
      }

      invalidatePlayOverviewCache();
      res.json({
        status: 'saved',
        packageName: pkg,
        publisherId: result.publisherId,
        publisherName: result.publisherName
      });
    } catch (err) {
      console.error('[Play Lookup Save Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to save game to Atlas.' });
    }
  });

  app.get('/api/play/live-status', (_req, res) => {
    res.json({
      playScan: playScanStatus,
      countryQueue: {
        ...countryBatchQueue,
        pendingPackages: undefined
      },
      availabilityCheck: availabilityCheckStatus,
      catalogueVersion: playCatalogueVersion
    });
  });

  // 2. Full Play Store Intelligence Overview
  app.get('/api/play/publisher-search', require('./PublisherSearch').createPublisherSearch(pool, 'play'));

  app.get('/api/play/overview', async (req, res) => {
    try {
      const ids = allowedIds(req.user);
      const allowedCompIds = ids === null ? null : new Set(ids);

      const scopeKey = catalogueScopeKey(allowedCompIds);
      const paged = req.query?.paged === '1';
      const clientEtag = req.get('if-none-match');
      const currentEtag = `W/"play-${playCatalogueVersion}-${scopeKey}"`;
      if (!allowedCompIds && !paged) {
        res.set('ETag', currentEtag);
        res.set('Cache-Control', 'private, no-cache');
      } else {
        res.set('Cache-Control', 'private, no-store');
      }

      const forceFresh = req.query?.fresh === '1';
      if (!paged && !allowedCompIds && !forceFresh && clientEtag && clientEtag === currentEtag) {
        return res.status(304).end();
      }

      const snapshotEpoch = playSnapshots.epoch();
      if (paged && Number(req.query.offset) > 0) {
        const snapshot = playSnapshots.resolve(scopeKey, req.query.revision);
        if (!snapshot) return expiredCatalogue(res);
        return await sendCataloguePage(req, res, snapshot, 'play', playSnapshots, scopeKey, snapshotEpoch, pool);
      }
      const result = await playOverviewCache.read(scopeKey, async () => {
      const rawRows = await loadPlayOverviewRows(pool, forceFresh && req.query?.scanRefresh !== "1");
      const [pubsRes, listsRes, membershipsRes, gamesRes, snapsRes, countryLatestRes, titleChangesRes, sparklineRes, groupsRes] = rawRows.map(result => ({ ...result }));

      const sparklineByPkg = new Map();
      for (const r of sparklineRes?.rows || []) {
        if (Array.isArray(r.pts) && r.pts.length >= 2) {
          sparklineByPkg.set(r.package_name, r.pts.map(Number));
        }
      }

      const titleChangeByPkg = new Map(
        (titleChangesRes?.rows || []).map((r) => [r.package_name, r])
      );

      const countryByPkg = new Map(
        countryLatestRes.rows.map((c) => [
          c.package_name,
          {
            scanId: Number(c.scan_id),
            liveCount: Number(c.live_count) || 0,
            preRegisterCount: Number(c.preregister_count) || 0,
            earlyAccessCount: Number(c.early_access_count) || 0,
            unavailableCount: Number(c.unavailable_count) || 0,
            unknownCount: Number(c.unknown_count) || 0,
            completedAt: c.completed_at
          }
        ])
      );

      const scopedRows = scopeCatalogRows(allowedCompIds, listsRes.rows, membershipsRes.rows, pubsRes.rows, gamesRes.rows);
      // These query result objects are request-local (not the shared overview cache).
      listsRes.rows = scopedRows.lists; membershipsRes.rows = scopedRows.memberships;
      pubsRes.rows = scopedRows.publishers; gamesRes.rows = scopedRows.games;
      const listsById = new Map(listsRes.rows.map((l) => [l.id, { ...l, publisher_ids: [] }]));
      const listIdsByPub = new Map();

      for (const m of membershipsRes.rows) {
        if (listsById.has(m.list_id)) {
          listsById.get(m.list_id).publisher_ids.push(m.publisher_id);
        }
        if (!listIdsByPub.has(m.publisher_id)) listIdsByPub.set(m.publisher_id, []);
        listIdsByPub.get(m.publisher_id).push(m.list_id);
      }

      const suspendedGamesPerPublisher = new Map();
      for (const g of gamesRes.rows) {
        if (g.is_suspended || g.release_status === 'SUSPENDED') {
          suspendedGamesPerPublisher.set(g.publisher_id, (suspendedGamesPerPublisher.get(g.publisher_id) || 0) + 1);
        }
      }
      const publishers = pubsRes.rows.map((p) => {
        const lIds = listIdsByPub.get(p.id) || [];
        const compNames = lIds.map((lid) => listsById.get(lid)?.name).filter(Boolean);
        return {
          ...p,
          total_games: Number(p.total_games) || 0,
          game_count: Number(p.total_games) || 0,
          free_games: Number(p.free_games) || 0,
          paid_games: Number(p.paid_games) || 0,
          total_reviews: Number(p.total_reviews) || 0,
          total_installs: Number(p.total_installs) || 0,
          daily_installs_delta: Number(p.daily_installs_delta) || 0,
          is_suspended_account: Boolean(p.is_suspended_account),
          suspended_game_count: suspendedGamesPerPublisher.get(p.id) || 0,
          manual_unsuspended: Boolean(p.manual_unsuspended),
          effective_name: p.display_name && p.display_name.trim() ? p.display_name.trim() : p.publisher_name,
          list_ids: lIds,
          competitor_names: compNames,
          competitor_name: compNames[0] || null,
          has_competitor_conflict: compNames.length > 1,
          conflict_competitor_names: compNames.length > 1 ? compNames : []
        };
      });

      const pubById = new Map(publishers.map((p) => [p.id, p]));
      const publishersByPkg = new Map();
      const gamesByPubId = new Map();

      for (const g of gamesRes.rows) {
        if (!publishersByPkg.has(g.package_name)) publishersByPkg.set(g.package_name, []);
        const pubArr = publishersByPkg.get(g.package_name);
        if (!pubArr.includes(g.publisher_name)) pubArr.push(g.publisher_name);

        if (!gamesByPubId.has(g.publisher_id)) gamesByPubId.set(g.publisher_id, []);
        gamesByPubId.get(g.publisher_id).push(g);
      }

      const games = gamesRes.rows.map((g) => {
        const effective = resolveEffectivePricing(g);
        const countrySummary = countryByPkg.get(g.package_name) || null;
        const sharedPubs = publishersByPkg.get(g.package_name) || [g.publisher_name];
        const parsedRel = g.release_date || parseReleaseDateIso(g.released);
        const isSuspended = Boolean(g.is_suspended) || g.release_status === 'SUSPENDED';
        const relStatus = isSuspended
          ? 'SUSPENDED'
          : (g.release_status || (countrySummary?.preRegisterCount > 0 && countrySummary?.liveCount === 0 ? 'PRE_REGISTERED' : 'LIVE'));
        const originalRelDate = g.original_release_date || (relStatus !== 'PRE_REGISTERED' ? parsedRel : null);
        const lastUpdDate = storeUpdateDate(g);
        const titleChange = titleChangeByPkg.get(g.package_name) || null;
        const reskinCheck = detectPackageTitleMismatch(g.package_name, g.title);
        const pubEntry = pubById.get(g.publisher_id);
        const compNames = pubEntry?.competitor_names || [];
        const item = {
          ...g,
          is_suspended: isSuspended,
          card_status: normalizeCardStatusValue(g.card_status),
          competitor_name: compNames[0] || null,
          has_campaign: isSuspended ? false : (Boolean(g.campaign_active) || Number(g.ad_count) > 0),
          campaign_active: isSuspended ? false : Boolean(g.campaign_active),
          campaign_source: isSuspended ? null : (g.campaign_source || (Number(g.ad_count) > 0 ? 'transparency_center' : null)),
          pricing: effective.pricing, // 'paid' | 'free' | 'tba' | 'unknown'
          is_manual_price: effective.is_manual,
          release_status: relStatus,
          price_status: g.price_status || (effective.pricing === 'paid' ? 'PAID' : effective.pricing === 'free' ? 'FREE' : 'UNKNOWN'),
          price: g.price != null ? Number(g.price) : null,
          rating: g.rating != null ? Number(g.rating) : null,
          review_count: Number(g.ratings_count) || 0,
          real_installs: g.real_installs != null ? Number(g.real_installs) : null,
          min_installs: Number(g.min_installs) || 0,
          installs_delta_1d: Number(g.installs_delta_1d) || 0,
          release_date: parsedRel,
          original_release_date: originalRelDate,
          last_updated_date: lastUpdDate,
          country_scan: countrySummary,
          is_likely_reskin: Boolean(titleChange) || reskinCheck.isLikelyReskin,
          reskin_confirmed: Boolean(titleChange),
          reskin_reason: titleChange
            ? `Rebranded from "${titleChange.previous_title}"`
            : reskinCheck.reason,
          previous_title: titleChange?.previous_title || null,
          title_changed_at: titleChange?.changed_at || null,
          ...(sparklineByPkg.has(g.package_name) ? { sparkline: sparklineByPkg.get(g.package_name) } : {})
        };

        if (compNames.length > 1) {
          item.competitor_names = compNames;
          item.has_competitor_conflict = true;
        }
        if (sharedPubs.length > 1) {
          item.shared_publisher_count = sharedPubs.length;
          item.shared_publishers = sharedPubs;
        }
        if (!effective.is_manual && !g.manual_price_status) {
          delete item.manual_price_status;
          delete item.manual_price_note;
          delete item.manual_price_by;
        }
        if (!g.monetization_hint || g.monetization_hint === 'NONE') {
          delete item.monetization_hint;
          delete item.monetization_hint_evidence;
        }

        return item;
      });

      const lists = [...listsById.values()].map((l) => {
        const memberPubs = l.publisher_ids.map((id) => pubById.get(id)).filter(Boolean);
        const seenPkgs = new Map();
        for (const pubId of l.publisher_ids) {
          const pGames = gamesByPubId.get(pubId) || [];
          for (const g of pGames) {
            if (!seenPkgs.has(g.package_name)) seenPkgs.set(g.package_name, g);
          }
        }
        const uniqueListGames = [...seenPkgs.values()];
        const uniqueGamesCount = uniqueListGames.length;
        const uniqueFree = uniqueListGames.filter((g) => resolveEffectivePricing(g).pricing === 'free').length;
        const uniquePaid = uniqueListGames.filter((g) => resolveEffectivePricing(g).pricing === 'paid').length;
        const uniqueTba = uniqueListGames.filter((g) => resolveEffectivePricing(g).pricing === 'tba').length;
        const listInstalls = uniqueListGames.reduce(
          (s, g) => s + (Number(g.real_installs ?? g.min_installs) || 0),
          0
        );

        return {
          ...l,
          account_count: memberPubs.length,
          unique_games: uniqueGamesCount,
          total_games: uniqueGamesCount,
          free_games: uniqueFree,
          paid_games: uniquePaid,
          tba_games: uniqueTba,
          total_installs: listInstalls
        };
      });

      // Deduplicate portfolio-wide summary by package_name
      const uniqueByPkg = new Map();
      for (const g of games) {
        if (!uniqueByPkg.has(g.package_name)) uniqueByPkg.set(g.package_name, g);
      }
      const uniqueGamesArr = [...uniqueByPkg.values()];
      const uniqueGames = uniqueGamesArr.length;
      const freeGames = uniqueGamesArr.filter((g) => g.pricing === 'free').length;
      const paidGames = uniqueGamesArr.filter((g) => g.pricing === 'paid').length;
      const tbaGames = uniqueGamesArr.filter((g) => g.pricing === 'tba').length;
      const totalInstalls = uniqueGamesArr.reduce(
        (s, g) => s + (Number(g.real_installs ?? g.min_installs) || 0),
        0
      );
      const totalReviews = uniqueGamesArr.reduce((s, g) => s + (Number(g.review_count) || 0), 0);
      const countryScannedGames = uniqueGamesArr.filter((g) => Boolean(g.country_scan)).length;

      // Fetch competitor groups / batches (e.g. 'Bahria' containing Trenzy + Gaminator)
      let competitorGroups = [];
      try {
        competitorGroups = (groupsRes.rows || []).map(row => scopeGroup(row,allowedCompIds)).filter(row=>!allowedCompIds || row.competitor_ids.length).map((row) => {
          const matchedLists = lists.filter(
            (l) => l.competitor_id && (row.competitor_ids || []).includes(Number(l.competitor_id))
          );
          const pubIdSet = new Set();
          matchedLists.forEach((l) => (l.publisher_ids || []).forEach((pId) => pubIdSet.add(pId)));
          return {
            id: row.id,
            name: row.name,
            description: row.description || '',
            competitor_ids: row.competitor_ids || [],
            competitor_names: row.competitor_names || [],
            list_ids: matchedLists.map((l) => l.id),
            publisher_ids: Array.from(pubIdSet),
            account_count: pubIdSet.size
          };
        });
      } catch (_gErr) {
        // Table might not exist yet if not initialized
      }

      const payload = {
        summary: {
          publisherCount: publishers.length,
          listCount: lists.length,
          uniqueGames,
          totalListings: games.length,
          totalGames: uniqueGames,
          freeGames,
          paidGames,
          freeShare: uniqueGames ? freeGames / uniqueGames : 0,
          totalInstalls,
          totalReviews,
          countryScannedGames
        },
        lists,
        competitorGroups,
        publishers,
        games,
        snapshots: snapsRes.rows,
        catalogueLoadedAt: rawRows.loadedAt
      };
      if (allowedCompIds) {
        payload.snapshots = [];
        return payload;
      }
      return payload;
      }, { fresh: forceFresh, allowStale: paged && req.query.format !== 'csv' });
      if (snapshotEpoch !== playSnapshots.epoch()) return expiredCatalogue(res);
      if (paged) return await sendCataloguePage(req, res, result, 'play', playSnapshots, scopeKey, snapshotEpoch, pool);
      res.json(result);
    } catch (err) {
      return catalogueReadError(res, 'Play', pool, err);
    }
  });

  // 3. Google Sheet 'Competitor Analysis' Preview, Dedicated Status & New-Only Importer
  app.get('/api/play/sheet-preview', async (_req, res) => {
    try {
      const preview = await fetchSheetCompetitorAnalysis(pool);
      res.json(preview);
    } catch (err) {
      console.error('[Play Sheet Preview Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to read Google Sheet Competitor Analysis tab.' });
    }
  });

  app.get('/api/play/sheet-import-status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(sheetImportStatus);
  });

  app.post('/api/play/sheet-import-cancel', (_req, res) => {
    if (!sheetImportStatus.running) {
      return res.json({ status: 'idle', message: 'No Google Sheets import is currently running.' });
    }
    activeSheetImportCancelled = true;
    sheetImportStatus = {
      ...sheetImportStatus,
      state: 'cancelling',
      log: '> Abort requested. Finishing current account and preserving imported records...'
    };
    res.json({ status: 'success', message: 'Abort signal sent.', sheetImportStatus });
  });

  app.post('/api/play/sheet-import', async (req, res) => {
    if (sheetImportStatus.running) {
      return res.status(409).json({ error: 'A Google Sheets import is already running.' });
    }

    const selectedLists = Array.isArray(req.body?.listNames) ? new Set(req.body.listNames) : null;
    const autoScanNew = req.body?.autoScanNew !== false;
    const retryLinks = Array.isArray(req.body?.retryLinks) ? req.body.retryLinks.filter(Boolean) : null;

    if ((autoScanNew || (retryLinks && retryLinks.length > 0)) && playScanStatus.running) {
      return res.status(409).json({
        error: 'A Play Store publisher scan is currently running. Wait for it to finish or uncheck auto-scan.'
      });
    }

    let retryTargets = [];
    if (retryLinks && retryLinks.length > 0) {
      retryTargets = retryLinks
        .map((url) => validatePlayStoreUrl(url))
        .filter((v) => v.valid);
      if (retryTargets.length === 0) {
        return res.status(400).json({ error: 'No valid publisher links found to retry.' });
      }
    }

    activeSheetImportCancelled = false;
    sheetImportStatus = {
      running: true,
      state: retryTargets.length > 0 ? 'scanning' : 'reading_sheet',
      phase: retryTargets.length > 0 ? 'scanning' : 'reading_sheet',
      autoScanNew: retryTargets.length > 0 ? true : autoScanNew,
      totalColumnsChecked: 0,
      totalInSheet: retryTargets.length,
      skippedExisting: 0,
      totalNewAccounts: retryTargets.length,
      importedCount: retryTargets.length,
      scannedCount: 0,
      failedCount: 0,
      listsCreated: 0,
      membershipsAdded: 0,
      gamesDiscovered: 0,
      currentAccount: retryTargets[0]?.publisher || null,
      currentCompetitor: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      results: [],
      failedLinks: [],
      ambiguousPublishers: [],
      log:
        retryTargets.length > 0
          ? `> Retrying Play Store scan for ${retryTargets.length} failed imported account(s)...`
          : '> Reading "Competitor Analysis" tab from Google Sheets...'
    };

    res.status(202).json({
      status: 'initiated',
      sheetImportStatus
    });

    const ensureSheetListRecord = async (col) => {
      let listRes = await pool.query(
        `SELECT id, name, ads_id, competitor_id
         FROM play_lists
         WHERE ($2::text IS NOT NULL AND ads_id = $2)
            OR LOWER(TRIM(name)) = LOWER(TRIM($1))
         ORDER BY CASE WHEN ($2::text IS NOT NULL AND ads_id = $2) THEN 0 ELSE 1 END, id ASC
         LIMIT 1`,
        [col.listName, col.adsId]
      );
      let listId = listRes.rows[0]?.id || null;
      let competitorId = listRes.rows[0]?.competitor_id || null;

      if (listId && listRes.rows[0]?.name !== col.listName) {
        await pool.query(
          `UPDATE play_lists SET name = $2, ads_id = COALESCE($3, ads_id), updated_at = now() WHERE id = $1`,
          [listId, col.listName, col.adsId]
        );
        if (competitorId) {
          await pool.query(`UPDATE competitors SET name = $2 WHERE id = $1`, [competitorId, col.listName]);
        }
      }

      if (!listId) {
        let compRes = await pool.query(
          `SELECT id FROM competitors WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) OR ($2::text IS NOT NULL AND ads_id = $2) LIMIT 1`,
          [col.listName, col.adsId]
        );
        competitorId = compRes.rows[0]?.id || null;
        if (!competitorId) {
          const insComp = await pool.query(
            `INSERT INTO competitors (name, ads_id, country) VALUES ($1, $2, 'ALL') RETURNING id`,
            [col.listName, col.adsId]
          );
          competitorId = insComp.rows[0].id;
        }

        const insList = await pool.query(
          `INSERT INTO play_lists (name, ads_id, description, competitor_id)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [
            col.listName,
            col.adsId,
            col.adsId ? `Imported from Google Sheet [${col.adsId}]` : 'Imported from Google Sheet',
            competitorId
          ]
        );
        listId = insList.rows[0].id;
        sheetImportStatus = {
          ...sheetImportStatus,
          listsCreated: sheetImportStatus.listsCreated + 1
        };
      }

      return { listId, competitorId };
    };

    const runSheetTargetScans = async (scanTargets) => {
      for (let i = 0; i < scanTargets.length; i++) {
        if (activeSheetImportCancelled) break;
        const item = scanTargets[i];
        const target = item.validatedTarget || validatePlayStoreUrl(item.normalizedUrl || item.publisher);
        if (!target.valid) {
          sheetImportStatus = {
            ...sheetImportStatus,
            scannedCount: sheetImportStatus.scannedCount + 1,
            failedCount: sheetImportStatus.failedCount + 1,
            failedLinks: [...sheetImportStatus.failedLinks, item.normalizedUrl || item.raw].filter(Boolean)
          };
          continue;
        }
        if (item.pubId) target.publisherId = item.pubId;
        if (item.developerId && !target.developerId) target.developerId = item.developerId;

        sheetImportStatus = {
          ...sheetImportStatus,
          phase: 'scanning',
          state: activeSheetImportCancelled ? 'cancelling' : 'scanning',
          currentAccount: item.publisher || target.publisher,
          currentCompetitor: item.competitorName || null,
          log: `> [${i + 1}/${scanTargets.length}] Scanning Google Play catalogue for "${item.publisher || target.publisher}"...`
        };

        try {
          const result = await scanAndSavePlayPublisher(pool, target, {
            isCancelled: () => activeSheetImportCancelled,
            onProgress: (p) => {
              sheetImportStatus = {
                ...sheetImportStatus,
                currentAccount: p.publisher || item.publisher || target.publisher,
                log:
                  p.phase === 'enriching_games'
                    ? `> [${i + 1}/${scanTargets.length}] Enriching telemetry & release dates for "${p.publisher}" (${p.enriched}/${p.totalToEnrich})...`
                    : `> [${i + 1}/${scanTargets.length}] Fetching developer catalogue for "${p.publisher}"...`
              };
            }
          });

          const gamesFound = Number(result.totalGames) || 0;
          const isFailure = result.status === 'error' && gamesFound === 0;
          sheetImportStatus = {
            ...sheetImportStatus,
            scannedCount: sheetImportStatus.scannedCount + 1,
            failedCount: sheetImportStatus.failedCount + (isFailure ? 1 : 0),
            gamesDiscovered: sheetImportStatus.gamesDiscovered + gamesFound,
            failedLinks:
              isFailure && (result.sourceUrl || item.normalizedUrl)
                ? [...sheetImportStatus.failedLinks, result.sourceUrl || item.normalizedUrl]
                : sheetImportStatus.failedLinks,
            results: [
              ...sheetImportStatus.results,
              {
                publisher: result.publisher || item.publisher,
                competitor: item.competitorName || null,
                status: result.status,
                gamesFound
              }
            ].slice(-100),
            log: `${isFailure ? '[Warning] ' : ''}[${i + 1}/${scanTargets.length}] ${result.publisher || item.publisher}: ${gamesFound} games synced.`
          };
          refreshPlayPublisherCatalogue(null);
        } catch (scanErr) {
          sheetImportStatus = {
            ...sheetImportStatus,
            scannedCount: sheetImportStatus.scannedCount + 1,
            failedCount: sheetImportStatus.failedCount + 1,
            failedLinks: [...sheetImportStatus.failedLinks, item.normalizedUrl || item.raw].filter(Boolean),
            results: [
              ...sheetImportStatus.results,
              {
                publisher: item.publisher || target.publisher,
                competitor: item.competitorName || null,
                status: 'error',
                error: scanErr?.message || 'Scan failed',
                gamesFound: 0
              }
            ].slice(-100),
            log: `[${i + 1}/${scanTargets.length}] ${item.publisher || target.publisher} failed: ${scanErr?.message || 'Scan error'}`
          };
        }
      }
    };

    void runScanWithDatabaseRecovery({ isCancelled: () => activeSheetImportCancelled, onWait: () => { sheetImportStatus = { ...sheetImportStatus, log: "Database unavailable. Waiting to resume import…" }; } }, async () => {
      try {
        if (retryTargets.length > 0) {
          await runSheetTargetScans(
            retryTargets.map((t) => ({
              validatedTarget: t,
              publisher: t.publisher,
              developerId: t.developerId,
              normalizedUrl: t.normalizedUrl,
              raw: t.raw
            }))
          );

          invalidatePlayOverviewCache();
          const finalState = activeSheetImportCancelled
            ? 'cancelled'
            : sheetImportStatus.failedCount > 0 && sheetImportStatus.scannedCount === sheetImportStatus.failedCount
            ? 'error'
            : 'complete';
          sheetImportStatus = {
            ...sheetImportStatus,
            running: false,
            state: finalState,
            phase: finalState,
            currentAccount: null,
            finishedAt: new Date().toISOString(),
            log: activeSheetImportCancelled
              ? `> Retry aborted after scanning ${sheetImportStatus.scannedCount}/${retryTargets.length} account(s).`
              : `> Retry complete: ${sheetImportStatus.scannedCount - sheetImportStatus.failedCount}/${retryTargets.length} account(s) succeeded (${sheetImportStatus.gamesDiscovered} games synced).`
          };
          return;
        }

        const preview = await fetchSheetCompetitorAnalysis(pool);
        if (activeSheetImportCancelled) {
          sheetImportStatus = {
            ...sheetImportStatus,
            running: false,
            state: 'cancelled',
            phase: 'cancelled',
            finishedAt: new Date().toISOString(),
            log: '> Google Sheets import cancelled before importing accounts.'
          };
          return;
        }

        const scopedCols = preview.columns.filter((col) => !selectedLists || selectedLists.has(col.listName));
        let totalInSheet = 0;
        let skippedExisting = 0;
        const newAccountsToImport = [];
        const seenNewKeys = new Map();
        const ambiguousPublishers = [];

        for (const col of scopedCols) {
          for (const acc of col.accounts) {
            totalInSheet += 1;
            if (acc.alreadyInAtlas) {
              skippedExisting += 1;
              continue;
            }
            const firstOwner = seenNewKeys.get(acc.normalizedKey);
            if (firstOwner) {
              ambiguousPublishers.push({
                publisher: acc.publisher,
                existingCompetitor: firstOwner,
                conflictingCompetitor: col.listName
              });
              continue;
            }
            seenNewKeys.set(acc.normalizedKey, col.listName);
            newAccountsToImport.push({ col, acc });
          }
        }

        sheetImportStatus = {
          ...sheetImportStatus,
          totalColumnsChecked: scopedCols.length,
          totalInSheet,
          skippedExisting,
          totalNewAccounts: newAccountsToImport.length,
          ambiguousPublishers: ambiguousPublishers.slice(0, 50)
        };

        if (newAccountsToImport.length === 0) {
          sheetImportStatus = {
            ...sheetImportStatus,
            running: false,
            state: 'complete',
            phase: 'complete',
            finishedAt: new Date().toISOString(),
            log: `> All ${skippedExisting} account(s) in selected columns are already in Atlas. Nothing new to import.`
          };
          return;
        }

        sheetImportStatus = {
          ...sheetImportStatus,
          state: 'importing',
          phase: 'importing',
          log: `> Importing ${newAccountsToImport.length} new account(s) (skipping ${skippedExisting} already in Atlas)...`
        };

        const listCache = new Map();
        const importedTargets = [];

        for (let i = 0; i < newAccountsToImport.length; i++) {
          if (activeSheetImportCancelled) break;
          const { col, acc } = newAccountsToImport[i];

          sheetImportStatus = {
            ...sheetImportStatus,
            currentAccount: acc.publisher,
            currentCompetitor: col.listName,
            log: `> Importing new account ${i + 1}/${newAccountsToImport.length}: "${acc.publisher}" (${col.listName})...`
          };

          const dupCheck = await pool.query(
            `SELECT id FROM play_publishers
             WHERE normalized_name = $1
                OR ($2::text IS NOT NULL AND LOWER(TRIM(developer_id)) = LOWER(TRIM($2)))
             LIMIT 1`,
            [acc.normalizedKey, acc.developerId || null]
          );
          if (dupCheck.rows[0]) {
            sheetImportStatus = {
              ...sheetImportStatus,
              skippedExisting: sheetImportStatus.skippedExisting + 1,
              totalNewAccounts: Math.max(0, sheetImportStatus.totalNewAccounts - 1)
            };
            continue;
          }

          let listMeta = listCache.get(col.listName);
          if (!listMeta) {
            listMeta = await ensureSheetListRecord(col);
            listCache.set(col.listName, listMeta);
          }

          const alphaName = acc.publisher.toLowerCase().replace(/[^a-z0-9]/g, '');
          const unusedLegacy = await pool.query(
            `SELECT a.id
             FROM accounts a
             LEFT JOIN play_publishers pp ON pp.id = a.id
             WHERE pp.id IS NULL
               AND (LOWER(TRIM(a.publisher_name)) = $1 OR a.normalized_name = $2)
             ORDER BY a.id ASC
             LIMIT 1`,
            [acc.normalizedKey, alphaName]
          );

          let accountId = unusedLegacy.rows[0]?.id || null;
          if (!accountId) {
            const insAcc = await pool.query(
              `INSERT INTO accounts (competitor_id, publisher_name, normalized_name)
               VALUES ($1, $2, $3)
               RETURNING id`,
              [listMeta.competitorId, acc.publisher, alphaName]
            );
            accountId = insAcc.rows[0].id;
          }

          const insPub = await pool.query(
            `INSERT INTO play_publishers (
               id, publisher_name, normalized_name, developer_id, source_url, last_scan_status
             ) VALUES ($1, $2, $3, $4, $5, 'unscanned')
             ON CONFLICT (normalized_name) DO UPDATE SET
               source_url = COALESCE(play_publishers.source_url, EXCLUDED.source_url),
               developer_id = COALESCE(play_publishers.developer_id, EXCLUDED.developer_id)
             RETURNING id`,
            [accountId, acc.publisher, acc.normalizedKey, acc.developerId || null, acc.normalizedUrl]
          );
          const pubId = insPub.rows[0].id;

          const linkRes = await pool.query(
            `INSERT INTO play_list_publishers (list_id, publisher_id)
             VALUES ($1, $2)
             ON CONFLICT (publisher_id) DO NOTHING
             RETURNING list_id`,
            [listMeta.listId, pubId]
          );

          importedTargets.push({
            pubId,
            publisher: acc.publisher,
            developerId: acc.developerId || null,
            normalizedUrl: acc.normalizedUrl,
            competitorName: col.listName
          });

          sheetImportStatus = {
            ...sheetImportStatus,
            importedCount: sheetImportStatus.importedCount + 1,
            membershipsAdded: sheetImportStatus.membershipsAdded + (linkRes.rowCount > 0 ? 1 : 0)
          };
        }

        if (importedTargets.length > 0) {
          await pool.query(
            `SELECT setval(
               'play_publishers_id_seq',
               GREATEST(
                 (SELECT COALESCE(MAX(id), 1) FROM play_publishers),
                 (SELECT COALESCE(MAX(id), 1) FROM accounts)
               )
             )`
          );
        }

        invalidatePlayOverviewCache();

        if (autoScanNew && !activeSheetImportCancelled && importedTargets.length > 0) {
          sheetImportStatus = {
            ...sheetImportStatus,
            state: 'scanning',
            phase: 'scanning',
            log: `> Starting Play Store scan for ${importedTargets.length} newly imported account(s)...`
          };
          await runSheetTargetScans(importedTargets);
          invalidatePlayOverviewCache();
        }

        if (activeSheetImportCancelled) {
          sheetImportStatus = {
            ...sheetImportStatus,
            running: false,
            state: 'cancelled',
            phase: 'cancelled',
            currentAccount: null,
            finishedAt: new Date().toISOString(),
            log: `> Google Sheets import stopped: imported ${sheetImportStatus.importedCount} new account(s), scanned ${sheetImportStatus.scannedCount}.`
          };
        } else {
          const allFailed =
            autoScanNew &&
            importedTargets.length > 0 &&
            sheetImportStatus.failedCount > 0 &&
            sheetImportStatus.failedCount >= sheetImportStatus.scannedCount &&
            sheetImportStatus.gamesDiscovered === 0;
          sheetImportStatus = {
            ...sheetImportStatus,
            running: false,
            state: allFailed ? 'error' : 'complete',
            phase: sheetImportStatus.failedCount > 0 ? 'completed_with_warnings' : 'complete',
            currentAccount: null,
            finishedAt: new Date().toISOString(),
            log: autoScanNew
              ? `> Imported ${sheetImportStatus.importedCount} new account(s) (skipped ${sheetImportStatus.skippedExisting} existing); scanned ${sheetImportStatus.scannedCount - sheetImportStatus.failedCount}/${importedTargets.length} (${sheetImportStatus.gamesDiscovered} games synced).`
              : `> Imported ${sheetImportStatus.importedCount} new account(s) into Atlas (skipped ${sheetImportStatus.skippedExisting} existing).`
          };
        }
      } catch (err) {
        console.error('[Play Sheet Import Error]:', err);
        invalidatePlayOverviewCache();
        sheetImportStatus = {
          ...sheetImportStatus,
          running: false,
          state: 'error',
          phase: 'failed',
          error: err.message || 'Failed to import from Google Sheet.',
          finishedAt: new Date().toISOString(),
          log: `> Google Sheets import error: ${err.message || 'Unknown failure'}`
        };
      }
    });
  });

  // 3b. Sync Active Campaign flags from Google Sheet ("Sheet1" Transparency Centre rows)
  app.post('/api/play/sync-sheet-campaigns', async (_req, res) => {
    try {
      let authConfig = { scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] };
      if (process.env.GOOGLE_CREDENTIALS_JSON) {
        authConfig.credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS_JSON);
      } else {
        authConfig.keyFile = path.join(__dirname, 'google-credentials.json');
      }
      const auth = new google.auth.GoogleAuth(authConfig);
      const sheets = google.sheets({ version: 'v4', auth });
      const settingsQuery = await pool.query("SELECT value FROM settings WHERE key = 'google_sheet_id'");
      const sheetId = settingsQuery.rows[0]?.value || '1tQysvSfuGZ3p9sydcueagW4fS_h2PufqDN0nx3i7ohs';

      const sheetRes = await sheets.spreadsheets.values.get({
        spreadsheetId: sheetId,
        range: "'Sheet1'!E4:E"
      });

      const packagesInSheet = (sheetRes.data.values || [])
        .map(r => r[0] ? String(r[0]).trim().toLowerCase() : '')
        .filter(p => p.startsWith('com.'));

      const uniquePkgs = [...new Set(packagesInSheet)];
      if (uniquePkgs.length === 0) {
        return res.json({ status: 'ok', updatedCount: 0, totalFound: 0 });
      }

      const updateRes = await pool.query(`
        UPDATE games
        SET
          campaign_active = true,
          campaign_source = COALESCE(campaign_source, 'sheets_import'),
          first_campaign_seen_at = COALESCE(first_campaign_seen_at, last_campaign_seen_at, now()),
          last_campaign_seen_at = COALESCE(last_campaign_seen_at, now())
        WHERE LOWER(package_name) = ANY($1::text[])
          AND COALESCE(is_suspended, false) = false
          AND COALESCE(release_status, '') <> 'SUSPENDED'
        RETURNING id
      `, [uniquePkgs]);

      const matchedRes = await pool.query(`
        SELECT package_name FROM games WHERE LOWER(package_name) = ANY($1::text[])
      `, [uniquePkgs]);
      const matchedSet = new Set(matchedRes.rows.map(r => r.package_name.toLowerCase()));
      const unmatched = uniquePkgs.filter(p => !matchedSet.has(p));

      invalidatePlayOverviewCache();

      res.json({
        status: 'ok',
        totalRows: sheetRes.data.values?.length || 0,
        validCount: packagesInSheet.length,
        uniqueCount: uniquePkgs.length,
        updatedCount: updateRes.rowCount,
        matchedCount: matchedSet.size,
        unmatchedCount: unmatched.length,
        unmatchedSample: unmatched.slice(0, 5)
      });
    } catch (err) {
      console.error('[Sync Sheet Campaigns Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to sync campaign flags from Google Sheet.' });
    }
  });

  // 4. Play Store Scan Status & Cancel
  app.get('/api/play/scan-status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(playScanStatus);
  });

  app.post('/api/play/cancel-scan', (_req, res) => {
    if (!playScanStatus.running) {
      return res.json({ status: 'idle', message: 'No Play Store scan is currently running.' });
    }
    activePlayScanCancelled = true;
    playScanStatus = {
      ...playScanStatus,
      state: 'cancelling',
      log: 'Abort requested. Finishing current publisher and saving all Play Store games collected so far...'
    };
    res.json({ status: 'success', message: 'Abort signal sent.' });
  });

  app.locals.isPlayBulkScanRunning = () => Boolean(playScanStatus.running || availabilityCheckStatus.running);

  // 5. Start Play Store Publisher Scan (Single, List, Batch URLs, or "Update All" Daily Scan)
  app.post('/api/play/scan', async (req, res) => {
    if (playScanStatus.running || availabilityCheckStatus.running) {
      return res.status(409).json({ error: 'A Play Store publisher scan or availability check is already running.' });
    }
    if (typeof app.locals?.isAdsScanRunning === 'function' && app.locals.isAdsScanRunning()) {
      return res.status(409).json({
        error: 'An Ads Transparency scan is currently running. Wait for it to finish before starting a Play Store scan to avoid Google rate limits.'
      });
    }

    const mode = req.body?.mode || 'batch'; // 'batch' | 'update_all' | 'unscanned_only'
    const forceTelemetry = req.body?.forceTelemetry === true;
    let validTargets = [];

    if (Array.isArray(req.body?.publisherIds) && req.body.publisherIds.length > 0) {
      const ids = req.body.publisherIds.map(Number).filter((id) => Number.isInteger(id) && id > 0);
      const pubsRes = await pool.query(
        `SELECT id, publisher_name, source_url, developer_id
         FROM play_publishers
         WHERE id = ANY($1::int[])
           AND ($2::boolean = false OR COALESCE(is_suspended_account, false) = true)
         ORDER BY COALESCE(last_successful_scan_at, '1970-01-01'::timestamptz) ASC, id ASC`,
        [ids, mode === 'recheck_suspended']
      );
      validTargets = pubsRes.rows
        .map((p) => {
          let v = validatePlayStoreUrl(p.source_url || p.publisher_name);
          if (!v.valid || v.type === 'game') v = validatePlayStoreUrl(p.publisher_name);
          if (v.valid && v.type !== 'game') {
            v.publisherId = p.id;
            if (!v.developerId && p.developer_id) v.developerId = p.developer_id;
          }
          return v;
        })
        .filter((v) => v.valid);
    } else if (mode === 'list' && Number.isInteger(Number(req.body?.listId)) && Number(req.body.listId) > 0) {
      const pubsRes = await pool.query(
        `SELECT p.id, p.publisher_name, p.source_url, p.developer_id
         FROM play_publishers p
         JOIN play_list_publishers plp ON plp.publisher_id = p.id
         WHERE plp.list_id = $1
         ORDER BY COALESCE(p.last_successful_scan_at, '1970-01-01'::timestamptz) ASC, p.id ASC`,
        [Number(req.body.listId)]
      );
      validTargets = pubsRes.rows
        .map((p) => {
          let v = validatePlayStoreUrl(p.source_url || p.publisher_name);
          if (!v.valid || v.type === 'game') v = validatePlayStoreUrl(p.publisher_name);
          if (v.valid && v.type !== 'game') {
            v.publisherId = p.id;
            if (!v.developerId && p.developer_id) v.developerId = p.developer_id;
          }
          return v;
        })
        .filter((v) => v.valid);
    } else if (mode === 'group' && Number.isInteger(Number(req.body?.groupId)) && Number(req.body.groupId) > 0) {
      const pubsRes = await pool.query(
        `SELECT DISTINCT p.id, p.publisher_name, p.source_url, p.developer_id, p.last_successful_scan_at
         FROM play_publishers p
         JOIN play_list_publishers plp ON plp.publisher_id = p.id
         JOIN play_lists pl ON pl.id = plp.list_id
         JOIN competitor_group_members cgm ON cgm.competitor_id = pl.competitor_id
         WHERE cgm.group_id = $1
         ORDER BY COALESCE(p.last_successful_scan_at, '1970-01-01'::timestamptz) ASC, p.id ASC`,
        [Number(req.body.groupId)]
      );
      validTargets = pubsRes.rows
        .map((p) => {
          let v = validatePlayStoreUrl(p.source_url || p.publisher_name);
          if (!v.valid || v.type === 'game') v = validatePlayStoreUrl(p.publisher_name);
          if (v.valid && v.type !== 'game') {
            v.publisherId = p.id;
            if (!v.developerId && p.developer_id) v.developerId = p.developer_id;
          }
          return v;
        })
        .filter((v) => v.valid);
    } else if (
      mode === 'update_all' ||
      mode === 'update_active' ||
      mode === 'update_stale' ||
      mode === 'recheck_suspended' ||
      mode === 'unscanned_only'
    ) {
      const staleHours = Math.min(168, Math.max(1, Number(req.body?.staleHours) || 12));
      let whereClause = '';
      const queryParams = [];
      if (mode === 'recheck_suspended') {
        whereClause = 'WHERE COALESCE(is_suspended_account, false) = true';
      } else if (mode === 'unscanned_only') {
        whereClause = `WHERE last_scan_status = 'unscanned' OR last_scanned_at IS NULL`;
      } else if (mode === 'update_active') {
        whereClause = `WHERE COALESCE(is_suspended_account, false) = false`;
      } else if (mode === 'update_stale') {
        whereClause = `WHERE COALESCE(is_suspended_account, false) = false AND (last_successful_scan_at IS NULL OR last_successful_scan_at < now() - ($1::int * INTERVAL '1 hour'))`;
        queryParams.push(staleHours);
      }
      const pubsRes = await pool.query(
        `SELECT id, publisher_name, source_url, developer_id
         FROM play_publishers
         ${whereClause}
         ORDER BY COALESCE(last_successful_scan_at, '1970-01-01'::timestamptz) ASC, id ASC`,
        queryParams
      );
      validTargets = pubsRes.rows
        .map((p) => {
          let v = validatePlayStoreUrl(p.source_url || p.publisher_name);
          if (!v.valid || v.type === 'game') v = validatePlayStoreUrl(p.publisher_name);
          if (v.valid && v.type !== 'game') {
            v.publisherId = p.id;
            if (!v.developerId && p.developer_id) v.developerId = p.developer_id;
          }
          return v;
        })
        .filter((v) => v.valid);

      if (validTargets.length === 0 && mode === 'update_stale') {
        return res.json({
          status: 'up_to_date',
          mode,
          totalPublishers: 0,
          message: `All active Play Store accounts were already updated within the last ${staleHours} hours.`,
          scanStatus: playScanStatus
        });
      }
    } else {
      const links = parseInputLinks(req.body?.links || req.body?.urls || '');
      const batch = validatePlayBatch(links);
      validTargets = batch.filter((b) => b.valid && !b.duplicate);
    }

    if (validTargets.length === 0) {
      return res.status(400).json({
        error: 'No valid Play Store publisher links or accounts found to scan.'
      });
    }

    // Resolve target list(s) if requested
    const targetListIds = new Set(
      (Array.isArray(req.body?.listIds) ? req.body.listIds : req.body?.listId ? [req.body.listId] : [])
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0)
    );
    const newListName = String(req.body?.newListName || '').trim();
    let createdList = null;
    if (newListName) {
      try {
        const existingListRes = await pool.query(
          `SELECT * FROM play_lists WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1`,
          [newListName]
        );
        if (existingListRes.rows.length > 0) {
          createdList = existingListRes.rows[0];
        } else {
          const existingCompRes = await pool.query(
            `SELECT id FROM competitors WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1`,
            [newListName]
          );
          let compId = existingCompRes.rows[0]?.id || null;
          if (!compId) {
            const insComp = await pool.query(
              `INSERT INTO competitors (name, country) VALUES ($1, 'ALL') RETURNING id`,
              [newListName]
            );
            compId = insComp.rows[0]?.id || null;
          }
          const listRes = await pool.query(
            `INSERT INTO play_lists (name, description, competitor_id) VALUES ($1, $2, $3) RETURNING *`,
            [newListName, req.body?.newListDescription || null, compId]
          );
          createdList = listRes.rows[0];
        }
        if (createdList?.id) targetListIds.add(createdList.id);
      } catch (err) {
        console.error('[Play Scan Create List Error]:', err.message);
      }
    }

    activePlayScanCancelled = false;
    playScanStatus = {
      running: true,
      state: 'scanning',
      phase: 'scanning',
      mode,
      isCancelled: false,
      isComplete: false,
      isError: false,
      currentPublisher: validTargets[0].publisher,
      publisherIndex: 1,
      completedPublishers: 0,
      totalPublishers: validTargets.length,
      gamesFoundInCurrent: 0,
      totalGamesSaved: 0,
      newGamesDiscovered: 0,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      resultsSummary: [],
      failedLinks: [],
      failedDetails: [],
      log: `Starting Play Store catalogue scan for ${validTargets.length} publisher(s)...`
    };

    if (createdList) refreshPlayPublisherCatalogue(null);
    res.json({
      status: 'initiated',
      mode,
      totalPublishers: validTargets.length,
      createdList,
      targetListIds: [...targetListIds],
      scanStatus: playScanStatus
    });

    void runScanWithDatabaseRecovery({ isCancelled: () => activePlayScanCancelled, onWait: () => { playScanStatus = { ...playScanStatus, log: "Database unavailable. Waiting to resume scan…" }; } }, async () => {
      let savedGamesTotal = 0;
      let newGamesTotal = 0;
      let restoredGamesTotal = 0;
      let doneCount = 0;
      const resultsSummary = [];
      const failedLinks = [];

      const workerConcurrency = validTargets.length > 1 ? PLAY_SCAN_PUBLISHER_CONCURRENCY : 1;
      const fastMode = ['update_active', 'update_stale', 'update_all', 'recheck_suspended', 'list', 'group'].includes(mode);
      const activePublisherNames = new Set();
      const recoveryTargets = [];
      const dirtyPublishers = new Set();
      let needsFullRefresh = false;
      const notePublisher = id => { if (Number(id)>0) dirtyPublishers.add(Number(id)); else needsFullRefresh = true; };
      let lastCacheInvalidatedDone = 0;
      let lastCacheInvalidatedAt = Date.now();

      const maybeThrottleInvalidateCache = (final = false) => {
        const now = Date.now();
        if (final || doneCount - lastCacheInvalidatedDone >= 25 || now - lastCacheInvalidatedAt >= 30000) {
          lastCacheInvalidatedDone = doneCount;
          lastCacheInvalidatedAt = now;
          if (dirtyPublishers.size || needsFullRefresh) refreshPlayPublisherCatalogue(needsFullRefresh || targetListIds.size ? null : [...dirtyPublishers], { final });
          else if (final) { require('./WorkspaceSearch').invalidateWorkspaceSearch(); for (const fn of playCacheInvalidators) { try { fn({ cascade: false, dataOnly: true }); } catch {} } }
          dirtyPublishers.clear(); needsFullRefresh = false;
        }
      };

      try {
        await mapWithConcurrency(
          validTargets,
          workerConcurrency,
          async (target, i) => {
            if (activePlayScanCancelled) return;
            const pubLabel = target.publisher || target.packageName || target.raw;
            activePublisherNames.add(pubLabel);

            playScanStatus = {
              ...playScanStatus,
              phase: 'scanning',
              currentPublisher: pubLabel,
              publisherIndex: Math.min(validTargets.length, doneCount + 1),
              gamesFoundInCurrent: 0,
              log: `> [${doneCount + 1}/${validTargets.length}] (${activePublisherNames.size} active) Scanning "${pubLabel}"...`
            };

            try {
              if (target.type === 'game') {
                playScanStatus = {
                  ...playScanStatus,
                  phase: 'enriching_games',
                  currentPublisher: target.packageName,
                  publisherIndex: Math.min(validTargets.length, doneCount + 1),
                  gamesFoundInCurrent: 1,
                  log: `> [${doneCount + 1}/${validTargets.length}] Fetching Play Store telemetry & metadata for "${target.packageName}"...`
                };
                const gameRes = await scanAndSavePlayGame(pool, target, { forceTelemetry });
                notePublisher(gameRes.publisherId);
                doneCount += 1;
                if (gameRes.success) {
                  savedGamesTotal += 1;
                  newGamesTotal += gameRes.isNew ? 1 : 0;
                  restoredGamesTotal += gameRes.restoredGames || 0;
                  resultsSummary.push({
                    type: 'game',
                    publisher: gameRes.publisher,
                    packageName: gameRes.packageName,
                    title: gameRes.title,
                    status: 'complete',
                    gamesFound: 1,
                    newGames: gameRes.isNew ? 1 : 0,
                    restoredGames: gameRes.restoredGames || 0,
                    freeGames: gameRes.isPaid ? 0 : 1,
                    paidGames: gameRes.isPaid ? 1 : 0
                  });
                } else {
                  failedLinks.push(target.raw);
                  resultsSummary.push({
                    type: 'game',
                    publisher: target.packageName,
                    packageName: target.packageName,
                    status: 'error',
                    statusDetail: gameRes.error,
                    gamesFound: 0,
                    newGames: 0
                  });
                }
                maybeThrottleInvalidateCache();
                return;
              }

              const result = await scanAndSavePlayPublisher(pool, target, {
                forceTelemetry,
                fastMode,
                recheckSuspended: mode === 'recheck_suspended',
                isCancelled: () => activePlayScanCancelled,
                onProgress: (p) => {
                  if (workerConcurrency === 1) {
                    playScanStatus = {
                      ...playScanStatus,
                      phase: p.phase || 'scanning',
                      currentPublisher: p.publisher || target.publisher,
                      gamesFoundInCurrent: p.found || 0,
                      log:
                        p.phase === 'enriching_games'
                          ? `> [${p.publisher}] Enriching Play Store telemetry & release dates (${p.enriched}/${p.totalToEnrich})...`
                          : p.phase === 'checking_linked_games' ? `> [${p.publisher}] Rechecking tracked games (${p.checked}/${p.totalToCheck})...` : `> [${p.publisher}] Fetching developer catalogue...`
                    };
                  }
                }
              });

              doneCount += 1;
              notePublisher(result.publisherId || target.publisherId);
              const gamesCount = result.totalGames || 0;
              const newCount = result.addedPackages?.length || 0;
              savedGamesTotal += gamesCount;
              newGamesTotal += newCount;
              restoredGamesTotal += result.restoredGames || 0;

              resultsSummary.push({
                type: 'publisher',
                publisher: result.publisher,
                sourceUrl: result.sourceUrl,
                status: result.status,
                statusDetail: result.statusDetail || null,
                failureKind: result.failureKind || null,
                restoredGames: result.restoredGames || 0,
                gamesFound: gamesCount,
                newGames: newCount,
                freeGames: result.freeGames || 0,
                paidGames: result.paidGames || 0
              });

              if (result.status === 'error' && result.sourceUrl) {
                failedLinks.push(result.sourceUrl);
                if (result.retryable) recoveryTargets.push({ target, failedUrl: result.sourceUrl, summary: resultsSummary[resultsSummary.length-1] });
              }

              if (result.publisherId && targetListIds.size > 0) {
                for (const listId of targetListIds) {
                  await pool
                    .query(
                      `INSERT INTO play_list_publishers (list_id, publisher_id)
                       VALUES ($1, $2)
                       ON CONFLICT DO NOTHING`,
                      [listId, result.publisherId]
                    )
                    .catch(() => {});
                }
              }

              const nextActive = [...activePublisherNames].find((n) => n !== pubLabel) || result.publisher;
              playScanStatus = {
                ...playScanStatus,
                completedPublishers: doneCount,
                publisherIndex: Math.min(validTargets.length, doneCount + 1),
                currentPublisher: nextActive,
                totalGamesSaved: savedGamesTotal,
                newGamesDiscovered: newGamesTotal,
                restoredGames: restoredGamesTotal,
                resultsSummary: [...resultsSummary].slice(-100),
                failedLinks: [...failedLinks],
                log: `${result.status === 'complete' ? '' : '[Warning] '}[${doneCount}/${validTargets.length}] ${result.publisher}: ${gamesCount} games (${newCount} newly discovered).`
              };
              maybeThrottleInvalidateCache();
            } catch (itemErr) {
              console.error(`[Play Scan Target Error] ${target.publisher || target.raw}:`, itemErr);
              doneCount += 1;
              notePublisher(target.publisherId);
              if (target.normalizedUrl || target.raw) {
                failedLinks.push(target.normalizedUrl || target.raw);
              }
              resultsSummary.push({
                type: target.type || 'publisher',
                publisher: target.publisher || target.packageName || target.raw,
                sourceUrl: target.normalizedUrl || target.raw,
                status: 'error',
                statusDetail: itemErr?.message || 'Unexpected error during publisher scan',
                failureKind: isConnectivityError(itemErr) ? 'database' : 'other',
                gamesFound: 0,
                newGames: 0
              });
              playScanStatus = {
                ...playScanStatus,
                completedPublishers: doneCount,
                publisherIndex: Math.min(validTargets.length, doneCount + 1),
                resultsSummary: [...resultsSummary].slice(-100),
                failedLinks: [...failedLinks],
                log: `[${doneCount}/${validTargets.length}] ${target.publisher || target.raw} error: ${itemErr?.message || 'Scan failed'}`
              };
              maybeThrottleInvalidateCache();
            } finally {
              activePublisherNames.delete(pubLabel);
            }
          },
          () => activePlayScanCancelled
        );

        for (const [index, retry] of recoveryTargets.entries()) {
          if (activePlayScanCancelled) break;
          playScanStatus = { ...playScanStatus, phase: 'retrying', currentPublisher: retry.target.publisher,
            log: `Recovering temporary Google Play failures (${index + 1}/${recoveryTargets.length})…` };
          try {
            const result = await scanAndSavePlayPublisher(pool, retry.target, {
              forceTelemetry, fastMode, recheckSuspended: mode === 'recheck_suspended',
              recoveryPass: true, isCancelled: () => activePlayScanCancelled
            });
            notePublisher(result.publisherId || retry.target.publisherId);
            if (result.status === 'complete') {
              // The initial retryable result had no games/writes apart from scan accounting.
              const games = result.totalGames || 0, added = result.addedPackages?.length || 0;
              savedGamesTotal += games; newGamesTotal += added; restoredGamesTotal += result.restoredGames || 0;
              if (result.publisherId && targetListIds.size) {
                for (const listId of targetListIds) await pool.query(
                  'INSERT INTO play_list_publishers (list_id, publisher_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
                  [listId, result.publisherId]);
              }
              const failedIndex = failedLinks.indexOf(retry.failedUrl);
              if (failedIndex >= 0) failedLinks.splice(failedIndex, 1);
              Object.assign(retry.summary, { status: 'complete', statusDetail: 'Recovered automatically after a temporary Google Play failure.',
                gamesFound: games, newGames: added, freeGames: result.freeGames || 0, paidGames: result.paidGames || 0, restoredGames: result.restoredGames || 0 });
            } else if (result.status !== 'cancelled') {
              retry.summary.statusDetail = result.statusDetail || retry.summary.statusDetail;
              retry.summary.failureKind = result.failureKind || retry.summary.failureKind;
            }
          } catch (error) { retry.summary.statusDetail = error.message; retry.summary.failureKind = isConnectivityError(error) ? 'database' : 'other'; }
          playScanStatus = { ...playScanStatus, totalGamesSaved: savedGamesTotal, newGamesDiscovered: newGamesTotal,
            restoredGames: restoredGamesTotal, failedLinks: [...failedLinks],
            resultsSummary: [...resultsSummary].slice(-100) };
          maybeThrottleInvalidateCache();
        }
        maybeThrottleInvalidateCache(true);
        playScanStatus = { ...playScanStatus, failedDetails: resultsSummary.filter(r => r.status === 'error').map(r => ({publisher: r.publisher, failureKind: r.failureKind || 'other', statusDetail: String(r.statusDetail || 'Scan failed').slice(0,300)})) };
        if (activePlayScanCancelled) {
          playScanStatus = {
            ...playScanStatus,
            running: false,
            state: 'cancelled',
            phase: 'cancelled',
            isCancelled: true,
            finishedAt: new Date().toISOString(),
            log: `Scan stopped by user. Synchronized ${savedGamesTotal} games (${newGamesTotal} new) across ${doneCount}/${validTargets.length} publisher(s).`
          };
        } else {
          const failedCount = failedLinks.length;
          playScanStatus = {
            ...playScanStatus,
            running: false,
            state: failedCount === validTargets.length && savedGamesTotal === 0 ? 'error' : 'complete',
            phase: failedCount > 0 ? 'completed_with_warnings' : 'completed',
            isComplete: true,
            isError: failedCount === validTargets.length && savedGamesTotal === 0,
            finishedAt: new Date().toISOString(),
            log:
              failedCount > 0
                ? `Scan finished: ${validTargets.length - failedCount}/${validTargets.length} succeeded (${savedGamesTotal} games, ${newGamesTotal} newly discovered, ${failedCount} failed).`
                : `Play Store scan complete. Synchronized ${savedGamesTotal} games (${newGamesTotal} newly discovered, ${restoredGamesTotal} restored) across ${doneCount} publisher(s).`
          };
        }
      } catch (err) {
        console.error('[Play Batch Scan Error]:', err);
        refreshPlayPublisherCatalogue(null, { final: true });
        playScanStatus = {
          ...playScanStatus,
          running: false,
          state: 'error',
          phase: 'failed',
          isError: true,
          finishedAt: new Date().toISOString(),
          log: `Play Store scan error: ${err.message}`
        };
      }
    });
  });

  // 5.5 Admin Manual Monetization Override
  app.post('/api/play/games/:packageName/manual-pricing', async (req, res) => {
    try {
      const pkg = normalizePackageName(req.params.packageName);
      const { status, note } = req.body || {};
      const actor = req.user?.username || 'admin';
      const result = await setManualPriceOverride(pool, pkg, { status, note, actor });
      invalidatePlayOverviewCache();
      res.json({ success: true, ...result });
    } catch (err) {
      console.error('[Manual Pricing Error]:', err);
      res.status(err.statusCode || 500).json({ error: err.message || 'Failed to update manual price' });
    }
  });

  // 6. Refresh Single Game Telemetry & Metadata (1-Click Game Refresh)
  app.post('/api/play/games/:packageName/refresh', async (req, res) => {
    try {
      const pkg = normalizePackageName(req.params.packageName);
      // Run gplay.app + full telemetry pipeline
      try {
        const appData = await fetchScraper('app', { appId: pkg, country: 'us', lang: 'en' }, { timeoutMs: 8000, label: `gplay.app(${pkg})` });
        if (isVerifiedListing(appData, pkg)) {
          await restoreVerifiedPlayPackages(pool, [pkg], { source: 'single_game_refresh', preregister: Boolean(appData.preregister || appData.preRegister) });
          const curRes = await pool.query(`SELECT is_paid, price, currency, price_status FROM games WHERE package_name = $1 LIMIT 1`, [pkg]);
          const { isPaid, price: priceNum, currency: appCurrency, priceText } = resolveAppPricing(appData, curRes.rows[0]);
          const relIso = parseReleaseDateIso(appData.released);
          await pool.query(
            `UPDATE games
             SET title = COALESCE($2, title),
                 category = COALESCE($3, category),
                 rating = COALESCE($4, rating),
                 ratings_count = COALESCE($5, ratings_count),
                 icon = COALESCE($6, icon),
                 header_image = COALESCE($7, header_image),
                 installs = COALESCE($8, installs),
                 min_installs = COALESCE($9, min_installs),
                 released = CASE WHEN $10::text IS NOT NULL AND $10::text <> 'Unknown' THEN $10::text ELSE released END,
                 release_date = COALESCE($11::date, release_date),
                 last_updated_date = COALESCE($17::date, last_updated_date),
                 updated = COALESCE($12, updated),
                 is_paid = $13,
                 price = $14,
                 currency = $15,
                 price_text = $16,
                 last_seen_at = now(),
                 store_scanned_at = now()
             WHERE package_name = $1`,
            [
              pkg,
              appData.title || null,
              appData.genre || null,
              Number(appData.score) || 0,
              Number(appData.ratings) || 0,
              fixUrl(appData.icon),
              fixUrl(appData.headerImage),
              appData.installs || null,
              Number(appData.minInstalls) || 0,
              appData.released || null,
              relIso,
              appData.updated || null,
              isPaid,
              priceNum,
              appCurrency,
              priceText,
              storeUpdateDateFromEpoch(appData.updated)
            ]
          );
        }
      } catch (gpErr) {
        console.warn('[Play Game Refresh] Store lookup:', gpErr.message);
      }

      const result = await runFullTelemetryForPackage(pool, pkg, { forceRefresh: true });
      // Refresh is not a suspension check. Leave status untouched on
      // failure; the dedicated availability checker requires corroboration.
      invalidatePlayOverviewCache();
      res.json({ status: 'refreshed', packageName: pkg, game: result.game });
    } catch (err) {
      console.error('[Play Refresh Game Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to refresh game telemetry.' });
    }
  });

  // 7. Resumable Batch Country Scanner Queue Routes
  app.get('/api/play/country-queue/status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      running: countryBatchQueue.running,
      paused: countryBatchQueue.paused,
      cancelled: countryBatchQueue.cancelled,
      state: countryBatchQueue.state,
      scopeLabel: countryBatchQueue.scopeLabel,
      skipDays: countryBatchQueue.skipDays,
      updatedWithinDays: countryBatchQueue.updatedWithinDays || 0,
      releasedWithinDays: countryBatchQueue.updatedWithinDays || 0,
      totalPackages: countryBatchQueue.totalPackages,
      completedPackages: countryBatchQueue.completedPackages,
      skippedPackages: countryBatchQueue.skippedPackages,
      remainingPackages: countryBatchQueue.pendingPackages.length,
      failedCount: countryBatchQueue.failedPackages.length,
      failedPackages: countryBatchQueue.failedPackages.slice(-30),
      currentPackage: countryBatchQueue.currentPackage,
      currentAppTitle: countryBatchQueue.currentAppTitle,
      currentCountryChecked: countryBatchQueue.currentCountryChecked,
      currentCountryTotal: countryBatchQueue.currentCountryTotal,
      currentCountryCode: countryBatchQueue.currentCountryCode,
      startedAt: countryBatchQueue.startedAt,
      finishedAt: countryBatchQueue.finishedAt,
      log: countryBatchQueue.log
    });
  });

  app.post('/api/play/country-queue/start', async (req, res) => {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: Admin access required to manage country scans.' });
    }
    try {
      if (countryBatchQueue.running) {
        return res.status(409).json({ error: 'A batch country scan is already running.' });
      }

      const scope = req.body?.scope ?? 'all'; // explicit invalid scopes fail closed
      const skipDays = req.body?.skipDays !== undefined ? Math.max(0, Number(req.body.skipDays) || 0) : 7;

      const rawUpdated = req.body?.updatedWithinDays ?? req.body?.releasedWithinDays;
      let updatedWithinDays = 0;
      if (rawUpdated !== undefined && rawUpdated !== null && rawUpdated !== '' && rawUpdated !== 'all') {
        const parsedDays = Number(rawUpdated);
        if (!Number.isInteger(parsedDays) || parsedDays < 0 || parsedDays > 3650) {
          return res.status(400).json({ error: 'Invalid updatedWithinDays value.' });
        }
        updatedWithinDays = parsedDays;
      }

      let candidateRows = [];
      let baseScopeLabel = 'All Games in Atlas';

      if (scope === 'retry_failed') {
        candidateRows = (countryBatchQueue.failedPackages || []).map((f) => ({
          package_name: f.packageName,
          title: f.title
        }));
        baseScopeLabel = `Retry Failed Games (${candidateRows.length})`;
      } else if (scope === 'single') {
        if (!isAndroidPackageName(req.body?.packageName)) return res.status(400).json({ error: 'Invalid Android package name.' });
        const pkg = normalizePackageName(req.body.packageName);
        const gRes = await pool.query(`SELECT package_name, title FROM games WHERE package_name = $1 LIMIT 1`, [pkg]);
        candidateRows = gRes.rows.length > 0 ? gRes.rows : [{ package_name: pkg, title: pkg }];
        baseScopeLabel = `Game: ${candidateRows[0].title || pkg}`;
      } else {
        const candidates = await countryBatchCandidates(pool, scope, req.body || {});
        if (candidates.error) return res.status(candidates.status).json({error:candidates.error});
        candidateRows = candidates.rows;
        baseScopeLabel = candidates.label;
      }

      const effectiveUpdateFilter =
        updatedWithinDays > 0 && scope !== 'single' && scope !== 'retry_failed'
          ? updatedWithinDays
          : 0;

      candidateRows = cleanCountryCandidates(filterCandidatesByUpdateWindow(candidateRows, effectiveUpdateFilter));

      const scopeLabel =
        effectiveUpdateFilter > 0
          ? `${baseScopeLabel} · Updated last ${effectiveUpdateFilter}d`
          : baseScopeLabel;

      // Filter out games already scanned within `skipDays` (unless scope === 'single' or skipDays === 0)
      let skippedCount = 0;
      let queueItems = candidateRows.map((r) => ({
        packageName: r.package_name,
        title: r.title || r.package_name
      }));

      if (skipDays > 0 && scope !== 'single' && scope !== 'retry_failed' && queueItems.length > 0) {
        const recentRes = await pool.query(
          `SELECT DISTINCT package_name
           FROM package_country_scans
           WHERE status = 'complete'
             AND completed_at >= now() - ($1 * INTERVAL '1 day')`,
          [skipDays]
        );
        const recentSet = new Set(recentRes.rows.map((r) => r.package_name));
        const filtered = [];
        for (const item of queueItems) {
          if (recentSet.has(item.packageName)) {
            skippedCount += 1;
          } else {
            filtered.push(item);
          }
        }
        queueItems = filtered;
      }

      if (queueItems.length === 0) {
        return res.json({
          status: 'nothing_to_scan',
          skippedPackages: skippedCount,
          updatedWithinDays: effectiveUpdateFilter,
          releasedWithinDays: effectiveUpdateFilter,
          message:
            skippedCount > 0
              ? `All ${skippedCount} game(s) in "${scopeLabel}" were already scanned within the last ${skipDays} days.`
              : effectiveUpdateFilter > 0
              ? `No games updated in the last ${effectiveUpdateFilter} days found for "${baseScopeLabel}".`
              : `No games found for "${scopeLabel}".`
        });
      }

      countryBatchQueue = {
        running: false,
        paused: false,
        cancelled: false,
        state: 'running',
        scopeLabel,
        skipDays,
        updatedWithinDays: effectiveUpdateFilter,
        totalPackages: queueItems.length,
        completedPackages: 0,
        skippedPackages: skippedCount,
        failedPackages: [],
        currentPackage: queueItems[0].packageName,
        currentAppTitle: queueItems[0].title,
        currentCountryChecked: 0,
        currentCountryTotal: COUNTRY_CODES.length,
        currentCountryCode: null,
        pendingPackages: queueItems,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        log: `Queued ${queueItems.length} game(s) for ${scopeLabel} (${skippedCount} skipped as fresh)...`
      };

      void processCountryBatchLoop(pool);

      res.json({
        status: 'started',
        scopeLabel,
        updatedWithinDays: effectiveUpdateFilter,
        releasedWithinDays: effectiveUpdateFilter,
        totalPackages: queueItems.length,
        skippedPackages: skippedCount
      });
    } catch (err) {
      console.error('[Play Country Queue Start Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to start country batch queue.' });
    }
  });

  app.post('/api/play/country-queue/control', (req, res) => {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: Admin access required to manage country scans.' });
    }
    const action = req.body?.action; // 'pause' | 'resume' | 'cancel'
    if (action === 'pause') {
      countryBatchQueue.paused = true;
      countryBatchQueue.state = 'paused';
      return res.json({ status: 'paused' });
    }
    if (action === 'resume') {
      if (countryBatchQueue.running) return res.status(409).json({ error: 'Waiting for active country scan work to finish. Please retry shortly.' });
      if (countryBatchQueue.pendingPackages.length === 0) {
        return res.status(400).json({ error: 'No pending packages left to resume.' });
      }
      countryBatchQueue.paused = false;
      countryBatchQueue.cancelled = false;
      void processCountryBatchLoop(pool);
      return res.json({ status: 'resumed' });
    }
    if (action === 'cancel') {
      countryBatchQueue.cancelled = true;
      countryBatchQueue.paused = false;
      countryBatchQueue.pendingPackages = [];
      countryBatchQueue.state = 'cancelled';
      countryBatchQueue.finishedAt = new Date().toISOString();
      return res.json({ status: 'cancelled' });
    }
    res.status(400).json({ error: 'Unsupported action. Use pause, resume, or cancel.' });
  });

  // 8. Publisher & List Management CRUD (identical to Amazon Intelligence)
  app.patch('/api/play/publishers/:id', async (req, res) => {
    try {
      const pubId = Number(req.params.id);
      if (!Number.isInteger(pubId)) return res.status(400).json({ error: 'Invalid publisher ID.' });

      if (req.body?.displayName !== undefined) {
        const cleanDisplay = String(req.body.displayName || '').trim() || null;
        await pool.query(`UPDATE play_publishers SET display_name = $2 WHERE id = $1`, [pubId, cleanDisplay]);
      }

      if (Array.isArray(req.body?.listIds)) {
        // Enforce 1 Parent Competitor per Publisher Account
        const cleanListIds = req.body.listIds
          .map((id) => Number(id))
          .filter((id) => Number.isInteger(id) && id > 0)
          .slice(0, 1);

        const prevMemberships = await pool.query(
          `SELECT list_id, publisher_id, added_at FROM play_list_publishers WHERE publisher_id = $1`,
          [pubId]
        );
        for (const row of prevMemberships.rows) {
          if (!cleanListIds.includes(Number(row.list_id))) {
            await pool
              .query(
                `INSERT INTO hierarchy_relationship_backup (backup_type, table_name, record_json, reason)
                 VALUES ('admin_competitor_update', 'play_list_publishers', $1::jsonb, 'Updated parent competitor via PATCH /api/play/publishers/:id')`,
                [JSON.stringify(row)]
              )
              .catch(() => {});
          }
        }

        await pool.query(`DELETE FROM play_list_publishers WHERE publisher_id = $1`, [pubId]);
        if (cleanListIds.length > 0) {
          await pool.query(
            `INSERT INTO play_list_publishers (list_id, publisher_id)
             SELECT unnest($1::int[]), $2::int
             ON CONFLICT DO NOTHING`,
            [cleanListIds, pubId]
          );
        }
      }

      invalidatePlayOverviewCache();
      res.json({ status: 'updated' });
    } catch (err) {
      console.error('[Play Update Publisher Error]:', err);
      res.status(500).json({ error: 'Failed to update publisher.' });
    }
  });

  app.patch('/api/play/publishers/:id/suspension', async (req, res) => {
    try {
      if (req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Forbidden: Admin access required.' });
      }
      const pubId = Number(req.params.id);
      if (!Number.isInteger(pubId) || pubId <= 0) {
        return res.status(400).json({ error: 'Invalid publisher ID.' });
      }
      const action = String(req.body?.action || '').trim().toLowerCase();
      if (action !== 'unsuspend' && action !== 'suspend') {
        return res.status(400).json({ error: 'Action must be "unsuspend" or "suspend".' });
      }

      const result =
        action === 'unsuspend'
          ? await pool.query(
              `UPDATE play_publishers
               SET is_suspended_account = false,
                   account_suspended_at = NULL,
                   manual_unsuspended = true,
                   manual_unsuspended_at = now(),
                   manual_unsuspended_by = $2
               WHERE id = $1
               RETURNING *`,
              [pubId, req.user?.username || 'admin']
            )
          : await pool.query(
              `UPDATE play_publishers
               SET is_suspended_account = true,
                   account_suspended_at = COALESCE(account_suspended_at, now()),
                   manual_unsuspended = false,
                   manual_unsuspended_at = NULL,
                   manual_unsuspended_by = NULL
               WHERE id = $1
               RETURNING *`,
              [pubId]
            );

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Publisher not found.' });
      }
      invalidatePlayOverviewCache();
      res.json({ status: 'updated', publisher: result.rows[0] });
    } catch (err) {
      console.error('[Play Publisher Suspension Error]:', err);
      res.status(500).json({ error: 'Failed to update publisher suspension status.' });
    }
  });

  app.delete('/api/play/publishers/:id', async (req, res) => {
    const pubId = Number(req.params.id);
    if (!Number.isInteger(pubId) || pubId <= 0) {
      return res.status(400).json({ error: 'Invalid publisher ID.' });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const pubRes = await client.query(
        `SELECT id, publisher_name, normalized_name, developer_id
         FROM play_publishers WHERE id = $1 LIMIT 1`,
        [pubId]
      );
      const pub = pubRes.rows[0];
      if (!pub) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Publisher not found.' });
      }

      const normLower = String(pub.publisher_name || '').trim().toLowerCase();
      const normAlpha = normLower.replace(/[^a-z0-9]/g, '');
      for (const key of new Set([pub.normalized_name, normLower, normAlpha].filter(Boolean))) {
        await client.query(
          `INSERT INTO deleted_play_publishers (normalized_name, developer_id, original_name)
           VALUES ($1, $2, $3)
           ON CONFLICT (normalized_name) DO UPDATE SET
             deleted_at = now(),
             developer_id = COALESCE(EXCLUDED.developer_id, deleted_play_publishers.developer_id)`,
          [key, pub.developer_id || null, pub.publisher_name]
        );
      }

      await client.query(`DELETE FROM play_list_publishers WHERE publisher_id = $1`, [pubId]);
      await client.query(
        `DELETE FROM account_games
         WHERE account_id = $1
            OR account_id IN (SELECT id FROM accounts WHERE LOWER(TRIM(publisher_name)) = $2)`,
        [pubId, normLower]
      );
      await client.query(`DELETE FROM play_publishers WHERE id = $1`, [pubId]);
      await client.query(
        `DELETE FROM accounts
         WHERE id = $1
            OR LOWER(TRIM(publisher_name)) = $2`,
        [pubId, normLower]
      );

      await client.query('COMMIT');
      invalidatePlayOverviewCache();
      res.json({ status: 'deleted' });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[Play Delete Publisher Error]:', err);
      res.status(500).json({ error: 'Failed to delete publisher.' });
    } finally {
      client.release();
    }
  });

  app.post('/api/play/lists', async (req, res) => {
    try {
      const name = String(req.body?.name || '').trim();
      if (!name) return res.status(400).json({ error: 'List name is required.' });
      const description = String(req.body?.description || '').trim() || null;
      const adsId = String(req.body?.adsId || '').trim() || null;

      const duplicateRes = await pool.query(
        `SELECT id, name FROM play_lists
         WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))
            OR ($2::text IS NOT NULL AND ads_id IS NOT NULL AND LOWER(TRIM(ads_id)) = LOWER(TRIM($2)))
         LIMIT 1`,
        [name, adsId]
      );
      if (duplicateRes.rows.length > 0) {
        return res.status(409).json({
          error: `Competitor list "${duplicateRes.rows[0].name}" already exists.`
        });
      }

      let compRes = await pool.query(
        `SELECT id, name, ads_id FROM competitors
         WHERE ($2::text IS NOT NULL AND ads_id IS NOT NULL AND LOWER(TRIM(ads_id)) = LOWER(TRIM($2)))
            OR LOWER(TRIM(name)) = LOWER(TRIM($1))
         ORDER BY CASE WHEN ($2::text IS NOT NULL AND ads_id IS NOT NULL AND LOWER(TRIM(ads_id)) = LOWER(TRIM($2))) THEN 0 ELSE 1 END, id ASC
         LIMIT 1`,
        [name, adsId]
      );
      let competitorId = compRes.rows[0]?.id || null;
      if (!competitorId) {
        const insComp = await pool.query(
          `INSERT INTO competitors (name, ads_id, country) VALUES ($1, $2, 'ALL') RETURNING id`,
          [name, adsId]
        );
        competitorId = insComp.rows[0]?.id || null;
      } else if (
        isPlaceholderCompetitorName(compRes.rows[0].name, compRes.rows[0].ads_id || adsId) &&
        !isPlaceholderCompetitorName(name, adsId)
      ) {
        await pool.query(
          `UPDATE competitors SET name = $2, ads_id = COALESCE(ads_id, $3) WHERE id = $1`,
          [competitorId, name, adsId]
        );
      }

      const listRes = await pool.query(
        `INSERT INTO play_lists (name, ads_id, description, competitor_id) VALUES ($1, $2, $3, $4) RETURNING *`,
        [name, adsId, description, competitorId]
      );
      const list = listRes.rows[0];

      const pubIds = (Array.isArray(req.body?.publisherIds) ? req.body.publisherIds : [])
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0);

      if (pubIds.length > 0) {
        await pool.query(
          `INSERT INTO play_list_publishers (list_id, publisher_id)
           SELECT $1::int, unnest($2::int[])
           ON CONFLICT (publisher_id) DO UPDATE SET list_id = EXCLUDED.list_id`,
          [list.id, pubIds]
        );
        if (competitorId) {
          await pool.query(`UPDATE accounts SET competitor_id = $2 WHERE id = ANY($1::int[])`, [pubIds, competitorId]).catch(() => {});
        }
      }

      invalidatePlayOverviewCache();
      res.json({ status: 'created', list });
    } catch (err) {
      console.error('[Play Create List Error]:', err);
      res.status(500).json({ error: 'Failed to create list.' });
    }
  });

  app.patch('/api/play/lists/:id', async (req, res) => {
    try {
      const listId = Number(req.params.id);
      if (!Number.isInteger(listId) || listId <= 0) {
        return res.status(400).json({ error: 'Invalid list ID.' });
      }
      const name = String(req.body?.name || '').trim();
      if (!name) return res.status(400).json({ error: 'List name is required.' });
      const description =
        req.body?.description !== undefined ? String(req.body.description || '').trim() || null : undefined;

      const dupRes = await pool.query(
        `SELECT id, name FROM play_lists WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) AND id <> $2 LIMIT 1`,
        [name, listId]
      );
      if (dupRes.rows.length > 0) {
        return res.status(409).json({
          error: `Competitor list "${dupRes.rows[0].name}" already exists.`
        });
      }

      const updated = await pool.query(
        `UPDATE play_lists
         SET name = $2,
             description = COALESCE($3, description),
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [listId, name, description ?? null]
      );
      const updatedList = updated.rows[0];
      if (!updatedList) {
        return res.status(404).json({ error: 'List not found.' });
      }
      if (updatedList.competitor_id) {
        await pool.query(`UPDATE competitors SET name = $2 WHERE id = $1`, [
          updatedList.competitor_id,
          name
        ]);
      }
      invalidatePlayOverviewCache();
      res.json({ status: 'updated', list: updatedList });
    } catch (err) {
      console.error('[Play Rename List Error]:', err);
      res.status(500).json({ error: 'Failed to rename list.' });
    }
  });

  app.delete('/api/play/lists/:id', async (req, res) => {
    try {
      await pool.query(`DELETE FROM play_lists WHERE id = $1`, [req.params.id]);
      invalidatePlayOverviewCache();
      res.json({ status: 'deleted' });
    } catch (err) {
      res.status(500).json({ error: 'Failed to delete list.' });
    }
  });

  app.post('/api/play/lists/:id/publishers', async (req, res) => {
    try {
      const listId = Number(req.params.id);
      const action = req.body?.action || 'add'; // 'add' | 'remove' | 'set'
      const pubIds = (Array.isArray(req.body?.publisherIds) ? req.body.publisherIds : [])
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0);

      if (action === 'set') {
        await pool.query(`DELETE FROM play_list_publishers WHERE list_id = $1`, [listId]);
        if (pubIds.length > 0) {
          await pool.query(
            `INSERT INTO play_list_publishers (list_id, publisher_id)
             SELECT $1::int, unnest($2::int[])
             ON CONFLICT (publisher_id) DO UPDATE SET list_id = EXCLUDED.list_id`,
            [listId, pubIds]
          );
        }
      } else if (action === 'remove' && pubIds.length > 0) {
        await pool.query(
          `DELETE FROM play_list_publishers WHERE list_id = $1 AND publisher_id = ANY($2::int[])`,
          [listId, pubIds]
        );
      } else if (pubIds.length > 0) {
        await pool.query(
          `INSERT INTO play_list_publishers (list_id, publisher_id)
           SELECT $1::int, unnest($2::int[])
           ON CONFLICT (publisher_id) DO UPDATE SET list_id = EXCLUDED.list_id`,
          [listId, pubIds]
        );
      }

      invalidatePlayOverviewCache();
      res.json({ status: 'updated' });
    } catch (err) {
      console.error('[Play List Membership Error]:', err);
      res.status(500).json({ error: 'Failed to update list publishers.' });
    }
  });

  app.get('/api/play/availability-check-status', (_req, res) => {
    res.json(availabilityCheckStatus);
  });

  app.post('/api/play/availability-check', (req, res) => {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: Admin access required.' });
    }
    if (availabilityCheckStatus.running || playScanStatus.running) {
      return res.status(409).json({ error: 'An availability check or Play Store scan is already running.', availabilityCheckStatus });
    }
    if (app.locals.isAdsScanRunning?.()) return res.status(409).json({ error: 'An Ads Transparency scan is currently running.' });
    void runDailyAvailabilityCheck(pool, { source: 'manual_admin' });
    res.status(202).json({ status: 'started', availabilityCheckStatus });
  });

  async function isPackageAllowedForUser(req,pkg) { return canReadGame(pool,req.user,{packageName:pkg}); }

  // Keep potentially large artwork URLs out of the overview payload. Only a
  // single opened game requests its stored store banner; never scrape here.
  app.get('/api/play/games/:packageName/artwork', async (req, res) => {
    try {
      let pkg;
      try { pkg = normalizePackageName(req.params.packageName); }
      catch { return res.status(400).json({ error: 'Invalid package name.' }); }
      if (!(await isPackageAllowedForUser(req, pkg))) {
        return res.status(403).json({ error: 'Forbidden: Game is outside your permitted competitors.' });
      }
      const { rows } = await pool.query(
        'SELECT header_image FROM games WHERE package_name = $1 LIMIT 1', [pkg]
      );
      const url = rows[0]?.header_image;
      res.set('Cache-Control', 'private, no-store');
      return res.json({ header_image: typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null });
    } catch {
      return res.status(500).json({ error: 'Failed to load game artwork.' });
    }
  });

  // 9. Play Store Cards Open / Closed History & Manual / Live Verification Routes
  app.get('/api/play/games/:packageName/changes', async (req, res) => {
    try {
      const pkg = normalizePackageName(req.params.packageName);
      if (!pkg) return res.status(400).json({ error: 'Invalid package name.' });
      if (!(await isPackageAllowedForUser(req, pkg))) {
        return res.status(403).json({ error: 'Forbidden: Game is outside your permitted competitors.' });
      }
      const result = await pool.query(
        `SELECT id, field_name, old_value, new_value, changed_at
         FROM game_change_logs
         WHERE package_name = $1
         ORDER BY changed_at DESC
         LIMIT 30`,
        [pkg]
      );
      res.json({ changes: result.rows || [] });
    } catch (err) {
      res.status(500).json({ error: 'Failed to load game change history.' });
    }
  });

  app.get('/api/play/games/:packageName/card-history', async (req, res) => {
    try {
      const pkg = normalizePackageName(req.params.packageName);
      if (!pkg) return res.status(400).json({ error: 'Invalid package name.' });
      if (!(await isPackageAllowedForUser(req, pkg))) {
        return res.status(403).json({ error: 'Forbidden: Game is outside your permitted competitors.' });
      }
      const history = await getCardStatusHistory(pool, pkg, Number(req.query.limit) || 30);
      res.json(history);
    } catch (err) {
      console.error('[Play Card History Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to fetch card status history.' });
    }
  });

  app.post('/api/play/games/:packageName/card-status', async (req, res) => {
    try {
      const pkg = normalizePackageName(req.params.packageName);
      if (!pkg) return res.status(400).json({ error: 'Invalid package name.' });

      const action = String(req.body?.action || '').trim().toLowerCase();
      let result;
      if (action === 'scan') {
        return res.status(410).json({ error: 'Cards live checks are retired.' });
      } else {
        const status = req.body?.status || 'AUTO';
        const note = req.body?.note || null;
        const by = req.user?.username || req.user?.email || 'admin';
        result = await setManualCardStatusOverride(pool, pkg, { status, note, by });
      }
      playOverviewCache.expiresAt = 0;
      const history = await getCardStatusHistory(pool, pkg, 30);
      res.json({ status: 'updated', result, history });
    } catch (err) {
      console.error('[Play Card Status Update Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to update card status.' });
    }
  });

  // 10. Bulk Cards Refresh Queue Routes (Game / Publisher / Competitor / Catalog)
  app.get('/api/play/cards/batch-status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(cardBatchQueue);
  });

  app.post('/api/play/cards/batch-cancel', (_req, res) => {
    if (!cardBatchQueue.running) {
      return res.json({ status: 'idle', cardBatchQueue });
    }
    cardBatchQueue.cancelled = true;
    cardBatchQueue.state = 'cancelled';
    cardBatchQueue.running = false;
    cardBatchQueue.finishedAt = new Date().toISOString();
    invalidatePlayOverviewCache();
    return res.json({ status: 'cancelled', cardBatchQueue });
  });

  app.post('/api/play/cards/batch-scan', async (req, res) => {
    return res.status(410).json({ error: 'Cards bulk checks are retired.' });
    try {
      if (cardBatchQueue.running) {
        return res.status(409).json({ error: 'A cards refresh is already running.', cardBatchQueue });
      }

      const scope = String(req.body?.scope || 'all').trim().toLowerCase();
      let candidateRows = [];
      let scopeLabel = 'Active Catalog';

      if (scope === 'single' && req.body?.packageName) {
        const pkg = normalizePackageName(req.body.packageName);
        const gRes = await pool.query(`SELECT package_name, title FROM games WHERE package_name = $1 LIMIT 1`, [pkg]);
        candidateRows = gRes.rows.length > 0 ? gRes.rows : [{ package_name: pkg, title: pkg }];
        scopeLabel = candidateRows[0]?.title || pkg;
      } else if (scope === 'publisher' && (req.body?.publisherId || req.body?.publisherName)) {
        const pubId = req.body.publisherId ? Number(req.body.publisherId) : null;
        const pubName = req.body.publisherName ? String(req.body.publisherName).trim() : null;
        const pubRes = pubId
          ? await pool.query(`SELECT id, publisher_name, display_name FROM play_publishers WHERE id = $1 LIMIT 1`, [pubId])
          : await pool.query(
              `SELECT id, publisher_name, display_name FROM play_publishers
               WHERE LOWER(TRIM(publisher_name)) = LOWER(TRIM($1)) OR LOWER(TRIM(COALESCE(display_name, ''))) = LOWER(TRIM($1))
               LIMIT 1`,
              [pubName]
            );
        const resolvedPub = pubRes.rows[0];
        if (!resolvedPub) {
          return res.status(404).json({ error: 'Publisher account not found.' });
        }
        scopeLabel = resolvedPub.display_name || resolvedPub.publisher_name;
        const gRes = await pool.query(
          `SELECT DISTINCT g.package_name, g.title, COALESCE(g.real_installs, g.min_installs, 0) AS sort_installs
           FROM account_games ag
           JOIN games g ON g.id = ag.game_id
           WHERE ag.account_id = $1 AND COALESCE(g.is_suspended, false) = false
             AND COALESCE(g.release_status, 'LIVE') <> 'SUSPENDED'
           ORDER BY sort_installs DESC`,
          [resolvedPub.id]
        );
        candidateRows = gRes.rows;
      } else if (scope === 'list' && req.body?.listId) {
        const listId = Number(req.body.listId);
        const lRes = await pool.query(`SELECT name FROM play_lists WHERE id = $1 LIMIT 1`, [listId]);
        scopeLabel = lRes.rows[0]?.name || `Competitor #${listId}`;
        const gRes = await pool.query(
          `SELECT DISTINCT g.package_name, g.title, COALESCE(g.real_installs, g.min_installs, 0) AS sort_installs
           FROM play_list_publishers plp
           JOIN account_games ag ON ag.account_id = plp.publisher_id
           JOIN games g ON g.id = ag.game_id
           WHERE plp.list_id = $1 AND COALESCE(g.is_suspended, false) = false
             AND COALESCE(g.release_status, 'LIVE') <> 'SUSPENDED'
           ORDER BY sort_installs DESC`,
          [listId]
        );
        candidateRows = gRes.rows;
      } else if (scope === 'group' && req.body?.groupId) {
        const groupId = Number(req.body.groupId);
        const grpRes = await pool.query(`SELECT name FROM competitor_groups WHERE id = $1 LIMIT 1`, [groupId]);
        scopeLabel = grpRes.rows[0]?.name || `Group #${groupId}`;
        const gRes = await pool.query(
          `SELECT DISTINCT g.package_name, g.title, COALESCE(g.real_installs, g.min_installs, 0) AS sort_installs
           FROM competitor_group_members gm
           JOIN play_lists pl ON pl.competitor_id = gm.competitor_id
           JOIN play_list_publishers plp ON plp.list_id = pl.id
           JOIN account_games ag ON ag.account_id = plp.publisher_id
           JOIN games g ON g.id = ag.game_id
           WHERE gm.group_id = $1 AND COALESCE(g.is_suspended, false) = false
           ORDER BY sort_installs DESC`,
          [groupId]
        );
        candidateRows = gRes.rows;
      } else if (Array.isArray(req.body?.packageNames) && req.body.packageNames.length > 0) {
        const cleanPkgs = [...new Set(req.body.packageNames.map((p) => normalizePackageName(p)).filter(Boolean))];
        scopeLabel = req.body.scopeLabel ? String(req.body.scopeLabel).trim() : `Catalog Selection (${cleanPkgs.length})`;
        const gRes = await pool.query(
          `SELECT package_name, title, COALESCE(real_installs, min_installs, 0) AS sort_installs
           FROM games
           WHERE package_name = ANY($1::text[])
           ORDER BY sort_installs DESC`,
          [cleanPkgs]
        );
        candidateRows = gRes.rows;
      } else {
        scopeLabel = 'All Catalog Games';
        const gRes = await pool.query(
          `SELECT DISTINCT g.package_name, g.title, COALESCE(g.real_installs, g.min_installs, 0) AS sort_installs
           FROM account_games ag
           JOIN play_publishers p ON p.id = ag.account_id
           JOIN games g ON g.id = ag.game_id
           WHERE COALESCE(g.is_suspended, false) = false
           ORDER BY sort_installs DESC`
        );
        candidateRows = gRes.rows;
      }

      const seenPkgs = new Set();
      const queueItems = [];
      for (const r of candidateRows) {
        const pkg = String(r.package_name || '').trim();
        if (!pkg || seenPkgs.has(pkg)) continue;
        seenPkgs.add(pkg);
        queueItems.push({ packageName: pkg, title: r.title || pkg });
      }

      if (queueItems.length === 0) {
        return res.json({ status: 'nothing_to_scan', totalPackages: 0, scopeLabel });
      }

      cardBatchQueue = {
        running: true,
        cancelled: false,
        state: 'running',
        scope,
        scopeLabel,
        totalPackages: queueItems.length,
        completedPackages: 0,
        openCount: 0,
        closedCount: 0,
        unverifiedCount: 0,
        failedCount: 0,
        currentPackage: queueItems[0].packageName,
        currentAppTitle: queueItems[0].title,
        startedAt: new Date().toISOString(),
        finishedAt: null
      };

      res.json({
        status: 'started',
        scope,
        scopeLabel,
        totalPackages: queueItems.length,
        cardBatchQueue
      });

      // Run bounded rate-limited background loop (concurrency 2, 200ms spacing)
      (async () => {
        try {
          await mapWithConcurrency(
            queueItems,
            2,
            async (item) => {
              if (cardBatchQueue.cancelled) return;
              cardBatchQueue.currentPackage = item.packageName;
              cardBatchQueue.currentAppTitle = item.title;
              try {
                const checkRes = await runCardStatusPipeline(pool, item.packageName);
                const st = normalizeCardStatusValue(checkRes?.cardStatus);
                if (st === 'open') cardBatchQueue.openCount += 1;
                else if (st === 'closed') cardBatchQueue.closedCount += 1;
                else if (st === 'unverified') cardBatchQueue.unverifiedCount += 1;
                else cardBatchQueue.failedCount += 1;
              } catch {
                cardBatchQueue.failedCount += 1;
              } finally {
                cardBatchQueue.completedPackages += 1;
                invalidatePlayOverviewCache();
                await new Promise((r) => setTimeout(r, 200));
              }
            },
            () => cardBatchQueue.cancelled
          );

          cardBatchQueue.running = false;
          cardBatchQueue.currentPackage = null;
          cardBatchQueue.currentAppTitle = null;
          cardBatchQueue.state = cardBatchQueue.cancelled ? 'cancelled' : 'complete';
          cardBatchQueue.finishedAt = new Date().toISOString();
          invalidatePlayOverviewCache();
        } catch (err) {
          console.error('[Play Batch Card Scan Error]:', err);
          cardBatchQueue.running = false;
          cardBatchQueue.state = 'error';
          cardBatchQueue.finishedAt = new Date().toISOString();
          invalidatePlayOverviewCache();
        }
      })();
    } catch (err) {
      console.error('[Play Batch Card Scan Start Error]:', err);
      res.status(500).json({ error: err.message || 'Failed to start bulk cards refresh.' });
    }
  });
}

module.exports = {
  initializePlayStoreStorage,
  syncLegacyAccountsAndCompetitors,
  registerPlayStoreRoutes,
  invalidatePlayOverviewCache,
  refreshCountryCatalogue,
  refreshPlayPublisherCatalogue,
  warmPlayOverview: loadPlayOverviewRows,
  registerPlayCacheInvalidator,
  reconcileStuck404Publishers,
  validatePlayStoreUrl,
  validatePlayBatch,
  doesAppMatchPublisher,
  filterCandidatesByUpdateWindow,
  linkGameToCanonicalPublisher,
  scanAndSavePlayPublisher,
  scanAndSavePlayGame,
  fetchSheetCompetitorAnalysis
};

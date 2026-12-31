const express = require('express');
const { allowedIds } = require('./AccessPolicy');
const { catalogueScopeKey } = require('./VersionedReadCache');
const { getDatabasePool } = require('./DatabasePool');
const gplayRaw = require('google-play-scraper');
const gplay = gplayRaw.default || gplayRaw;
const {
  initializeIntelligenceFeatures,
  registerIntelligenceRoutes
} = require('./IntelligenceFeatures');
const {
  beginScan,
  mergeScanStatus
} = require('./ScanDiscoveryRegistry');
const {
  initializePlayTelemetryStorage,
  registerPlayTelemetryRoutes,
  registerTelemetryCacheInvalidator
} = require('./PlayStoreTelemetry');
const {
  initializeAmazonStorage,
  registerAmazonRoutes, warmAmazonOverview
} = require('./AmazonIntelligence');
const {
  initializePlayStoreStorage,
  registerPlayStoreRoutes,
  invalidatePlayOverviewCache,
  registerPlayCacheInvalidator, warmPlayOverview, refreshCountryCatalogue
} = require('./PlayStoreIntelligence');
const {
  initializeCompetitorGroupsStorage,
  registerCompetitorGroupRoutes
} = require('./CompetitorGroups');
const {
  initializeMarketSummaryIndexes,
  registerMarketSummaryRoutes,
  invalidateMarketSummaryCache
} = require('./MarketSummary');
const {
  initializeCollectionsStorage,
  registerCollectionsRoutes,
  invalidateCollectionsCache
} = require('./Collections');

const extensionPool = getDatabasePool();

let initialized = false;
let initializePromise = null;
let registered = false;

// server.js historically builds the Latest dashboard package list only from
// creatives that have one canonical owner. Scanner v6 deliberately discovers
// real secondary packages without assigning the ad to them. Because this module
// is loaded before server.js registers its Express routes, wrap just the scan
// start/status routes so the UI receives every validated discovered package
// while the legacy ad-counting loop still sees canonical results only.
const SCAN_STATUS_BRIDGE = Symbol.for('atlas.scanStatusDiscoveryBridge');
if (!express.application[SCAN_STATUS_BRIDGE]) {
  express.application[SCAN_STATUS_BRIDGE] = true;

  // Shared in-memory cache + coalesced fetcher for /api/trending, /api/competitors, and /api/stats
  // so initial parallel page loads and tab switches run a single slim query and return in <5ms.
  let directoryVersion = Date.now();
  let directoryCache = {
    stats: null,
    trending: null,
    competitors: null,
    etag: null,
    expiresAt: 0,
    inflight: null
  };

  function invalidateDirectoryCache(options = {}) {
    directoryVersion = Math.max(Date.now(), directoryVersion + 1);
    directoryCache = { stats: null, trending: null, competitors: null, etag: null, expiresAt: 0, inflight: null };
    if (options?.cascade !== false && typeof invalidatePlayOverviewCache === 'function') {
      invalidatePlayOverviewCache({ cascade: false });
    }
    if (typeof invalidateMarketSummaryCache === 'function') {
      invalidateMarketSummaryCache({dataOnly: options.dataOnly === true});
    }
    if (typeof invalidateCollectionsCache === 'function') {
      invalidateCollectionsCache({dataOnly: options.dataOnly === true});
    }
  }

  if (typeof registerPlayCacheInvalidator === 'function') {
    registerPlayCacheInvalidator(options => {
      invalidateDirectoryCache({ cascade: false, dataOnly: options?.dataOnly === true });
    });
  }
  if (typeof registerTelemetryCacheInvalidator === 'function') {
    registerTelemetryCacheInvalidator(packageName => refreshCountryCatalogue({ packages: packageName ? [packageName] : null, final: true }));
  }
  express.application[Symbol.for('atlas.invalidateDirectoryCache')] = invalidateDirectoryCache;

  async function ensureDirectoryDataLoaded() {
    if (directoryCache.trending && directoryCache.competitors && directoryCache.expiresAt > Date.now()) {
      return directoryCache;
    }
    if (directoryCache.inflight) {
      return directoryCache.inflight;
    }

    const cache = directoryCache;
    const version = directoryVersion;
    cache.inflight = (async () => {
      try {
        const [compRes, accRes, gamesRes, totalGamesRes] = await Promise.all([
          extensionPool.query('SELECT * FROM competitors ORDER BY id DESC'),
          extensionPool.query('SELECT * FROM accounts ORDER BY id ASC'),
          extensionPool.query(`
            SELECT
              ag.account_id,
              a.publisher_name,
              c.id AS competitor_id,
              c.name AS competitor_name,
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
              g.last_updated_date::text AS last_updated_date,
              g.updated,
              g.ad_count,
              g.is_paid,
              g.price,
              g.currency,
              g.price_text,
              g.is_suspended,
              g.suspended_at,
              g.developer_id,
              g.developer_name,
              g.store_scanned_at,
              g.first_seen_at,
              g.last_seen_at,
              CASE
                WHEN g.card_status IN ('open', 'active') THEN 'open'
                WHEN g.card_status = 'closed' THEN 'closed'
                ELSE 'unscanned'
              END AS card_status
            FROM games g
            LEFT JOIN account_games ag ON g.id = ag.game_id
            LEFT JOIN accounts a ON ag.account_id = a.id
            LEFT JOIN competitors c ON a.competitor_id = c.id
            ORDER BY g.ad_count DESC, g.id ASC
          `),
          extensionPool.query('SELECT COUNT(*)::int AS count FROM games')
        ]);

        const competitors = compRes.rows;
        const accounts = accRes.rows;
        const gameRows = gamesRes.rows;

        const gamesByAccount = {};
        for (const g of gameRows) {
          if (g.account_id) {
            if (!gamesByAccount[g.account_id]) gamesByAccount[g.account_id] = [];
            gamesByAccount[g.account_id].push(g);
          }
        }

        const compIdSet = new Set(competitors.map(c => c.id));
        const accountsByCompetitor = {};
        const unassignedAccounts = [];
        for (const acc of accounts) {
          const enrichedAcc = {
            ...acc,
            games: gamesByAccount[acc.id] || []
          };
          if (acc.competitor_id && compIdSet.has(acc.competitor_id)) {
            if (!accountsByCompetitor[acc.competitor_id]) accountsByCompetitor[acc.competitor_id] = [];
            accountsByCompetitor[acc.competitor_id].push(enrichedAcc);
          } else {
            unassignedAccounts.push(enrichedAcc);
          }
        }

        const tree = competitors.map(comp => ({
          ...comp,
          accounts: accountsByCompetitor[comp.id] || []
        }));

        const unlinkedGames = gameRows.filter(g => !g.account_id);
        if (unassignedAccounts.length > 0 || unlinkedGames.length > 0) {
          tree.push({
            id: 0,
            name: 'Direct / Unassigned Publishers',
            is_unassigned: true,
            accounts: [
              ...unassignedAccounts,
              ...(unlinkedGames.length > 0
                ? [{
                    id: 0,
                    competitor_id: 0,
                    publisher_name: 'Unlinked Games',
                    is_unassigned: true,
                    games: unlinkedGames
                  }]
                : [])
            ]
          });
        }

        cache.stats = {
          competitors: competitors.length,
          accounts: accounts.length,
          games: Number(totalGamesRes.rows[0]?.count) || 0
        };
        cache.trending = gameRows;
        cache.competitors = tree;
        cache.version = version;
        cache.etag = `W/"dir-${version}"`;
        cache.expiresAt = Date.now() + 90000;
        return cache;
      } finally {
        cache.inflight = null;
      }
    })();

    return cache.inflight;
  }

  function sendGzippedJson(req, res, body, customEtag = null) {
    try {
      if (customEtag) {
        res.setHeader('ETag', customEtag);
        res.setHeader('Cache-Control', 'private, no-cache');
        if (req.headers['if-none-match'] === customEtag) {
          return res.status(304).end();
        }
      }
    } catch {}
    return res.json(body);
  }

  // Wrap express.response.json for ETag 304 short-circuiting and post-mutation cache invalidation.
  // Response compression is handled asynchronously by Express's `compression` middleware.
  const originalResJson = express.response.json;
  express.response.json = function atlasCompressedJson(body) {
    try {
      const req = this.req;
      const method = String(req?.method || '').toUpperCase();
      const reqPath = String(req?.originalUrl || req?.path || '').split('?')[0];
      const isMutating = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
      const statusCode = Number(this.statusCode || 200);
      if (isMutating && statusCode < 400 && !reqPath.startsWith('/api/auth/')) {
        invalidateDirectoryCache();
      }
      const existingEtag = this.getHeader('ETag');
      if (
        existingEtag &&
        req?.method === 'GET' && req?.query?.fresh !== '1' && statusCode < 300 &&
        req?.headers?.['if-none-match'] === existingEtag &&
        !this.headersSent
      ) {
        return this.status(304).end();
      }
    } catch {}
    return originalResJson.call(this, body);
  };

  const originalPost = express.application.post;
  express.application.post = function atlasDiscoveryPost(path, ...handlers) {
    if (path === '/api/scan') {
      handlers = handlers.map(handler => {
        if (typeof handler !== 'function') return handler;
        return function atlasScanStartBridge(req, res, next) {
          const originalJson = res.json.bind(res);
          res.json = body => {
            if (body?.status === 'initiated' && body?.scanId) beginScan(body.scanId);
            res.json = originalJson;
            return originalJson(body);
          };
          return handler(req, res, next);
        };
      });
    }
    return originalPost.call(this, path, ...handlers);
  };

  let lastSyncedTerminalScanKey = null;
  function scopedDirectoryEtag(req, version) {
    const ids = allowedIds(req.user);
    return `W/"dir-${version}-${catalogueScopeKey(ids === null ? null : new Set(ids))}"`;
  }
  const originalGet = express.application.get;
  express.application.get = function atlasDiscoveryGet(path, ...handlers) {
    if (path === '/api/scan-status') {
      handlers = handlers.map(handler => {
        if (typeof handler !== 'function') return handler;
        return function atlasScanStatusBridge(req, res, next) {
          const originalJson = res.json.bind(res);
          res.json = body => {
            // The scan worker synchronizes the catalogue itself. Polling
            // must not trigger a second heavyweight legacy-account rebuild.
            const scanKey = `${body?.scanId || 'scan'}:${body?.finishedAt || ''}`;
            if (body?.isComplete && scanKey !== lastSyncedTerminalScanKey) {
              lastSyncedTerminalScanKey = scanKey;
              invalidateDirectoryCache();
            }
            res.json = originalJson;
            return originalJson(mergeScanStatus(body));
          };
          return handler(req, res, next);
        };
      });
    } else if (path === '/api/trending') {
      return originalGet.call(this, path, async (req, res) => {
        try {
          const expectedEtag = scopedDirectoryEtag(req, directoryVersion);
          if (req.headers['if-none-match'] === expectedEtag && directoryCache.trending && directoryCache.expiresAt > Date.now()) {
            res.setHeader('ETag', expectedEtag);
            res.setHeader('Cache-Control', 'private, no-cache');
            return res.status(304).end();
          }
          const data = await ensureDirectoryDataLoaded();
          const ids = allowedIds(req.user);
          const allowed = ids === null ? null : new Set(ids);
          const rows = allowed ? data.trending.filter(row => allowed.has(Number(row.competitor_id))) : data.trending;
          return sendGzippedJson(req, res, rows, scopedDirectoryEtag(req, data.version || directoryVersion));
        } catch (err) {
          console.error('[Fast Trending Error]:', err.message);
          return res.status(500).json({ error: 'Fail' });
        }
      });
    } else if (path === '/api/competitors') {
      return originalGet.call(this, path, async (req, res) => {
        try {
          const expectedEtag = scopedDirectoryEtag(req, directoryVersion);
          if (req.headers['if-none-match'] === expectedEtag && directoryCache.competitors && directoryCache.expiresAt > Date.now()) {
            res.setHeader('ETag', expectedEtag);
            res.setHeader('Cache-Control', 'private, no-cache');
            return res.status(304).end();
          }
          const data = await ensureDirectoryDataLoaded();
          const ids = allowedIds(req.user);
          const allowed = ids === null ? null : new Set(ids);
          const rows = allowed ? data.competitors.filter(row => !row.is_unassigned && allowed.has(Number(row.id))) : data.competitors;
          return sendGzippedJson(req, res, rows, scopedDirectoryEtag(req, data.version || directoryVersion));
        } catch (err) {
          console.error('[Fast Competitors Error]:', err.message);
          return res.status(500).json({ error: 'Fail' });
        }
      });
    } else if (path === '/api/stats') {
      return originalGet.call(this, path, async (req, res, next) => {
        if (allowedIds(req.user) !== null) return handlers[0](req, res, next);
        try {
          if (directoryCache.stats && directoryCache.expiresAt > Date.now()) {
            return res.json(directoryCache.stats);
          }
          const statsRes = await extensionPool.query(`
            SELECT
              (SELECT COUNT(*)::int FROM competitors) AS competitors,
              (SELECT COUNT(*)::int FROM accounts) AS accounts,
              (SELECT COUNT(*)::int FROM games) AS games
          `);
          const row = statsRes.rows[0] || {};
          const stats = {
            competitors: Number(row.competitors || 0),
            accounts: Number(row.accounts || 0),
            games: Number(row.games || 0)
          };
          directoryCache.stats = stats;
          return res.json(stats);
        } catch (err) {
          return res.status(500).json({ error: err.message });
        }
      });
    }
    return originalGet.call(this, path, ...handlers);
  };
}

async function initialize() {
  if (initialized) return;
  if (initializePromise) return initializePromise;

  initializePromise = (async () => {
    try {
      await initializeIntelligenceFeatures(extensionPool);
      await initializePlayTelemetryStorage(extensionPool);
      await initializeAmazonStorage(extensionPool);
      await initializePlayStoreStorage(extensionPool);
      await initializeCompetitorGroupsStorage(extensionPool);
      await initializeMarketSummaryIndexes(extensionPool);
      await initializeCollectionsStorage(extensionPool);
      initialized = true;
      // Start bounded warmup after storage exists. Stagger stores to avoid
      // competing with first-load authentication and startup DB connections.
      void warmPlayOverview(extensionPool).catch(e => console.warn('[Play warmup]', e.message))
        .then(() => warmAmazonOverview(extensionPool)).catch(e => console.warn('[Amazon warmup]', e.message));
      console.log('⚡ [Atlas Intelligence] Keyword intelligence + Play telemetry + Amazon + Play Store Intelligence + Competitor Groups + Collections storage ready.');
    } catch (error) {
      initialized = false;
      initializePromise = null;
      console.error('⚠️ [Atlas Intelligence] Initialization failed:', error.message);
    }
  })();

  return initializePromise;
}

const originalListen = express.application.listen;
express.application.listen = function atlasExtensionListen(...args) {
  if (!registered) {
    registered = true;
    this.get('/api/workspace-search', require('./WorkspaceSearch').createWorkspaceSearch(extensionPool));
    registerIntelligenceRoutes({ app: this, pool: extensionPool, gplay });
    registerPlayTelemetryRoutes({ app: this, pool: extensionPool });
    registerAmazonRoutes({ app: this, pool: extensionPool });
    registerPlayStoreRoutes({ app: this, pool: extensionPool });
    registerCompetitorGroupRoutes({ app: this, pool: extensionPool });
    registerMarketSummaryRoutes({ app: this, pool: extensionPool });
    registerCollectionsRoutes({ app: this, pool: extensionPool });
  }
  if (!initialized) void initialize();
  return originalListen.apply(this, args);
};

function invalidateDirectoryCache(options = {}) {
  const fn = express.application[Symbol.for('atlas.invalidateDirectoryCache')];
  if (typeof fn === 'function') fn(options);
}

module.exports = {
  extensionPool,
  invalidateDirectoryCache,
  initializeExtensions: initialize
};

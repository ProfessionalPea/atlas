const {
  analyzeGameKeywords,
  buildCorpusIndex,
  updateCorpusIndexForDoc
} = require('./KeywordAnalyzer');

const EXTRACTION_CACHE_VERSION = 3;

// Precomputed in-memory DF index + result cache for keyword analysis so clicking
// Keywords Intelligence responds in milliseconds instead of scanning every game.
const CORPUS_CACHE_TTL_MS = 15 * 60 * 1000;
const KEYWORD_RESULT_CACHE_TTL_MS = 10 * 60 * 1000;
let corpusIndexCache = { expiresAt: 0, index: null, inflight: null };
const keywordResultCache = new Map();

async function initializeIntelligenceFeatures(pool) {
  await pool.query(`
    ALTER TABLE games
      ADD COLUMN IF NOT EXISTS short_description TEXT;

    DROP TRIGGER IF EXISTS trg_atlas_cleanup_competitor_video_data ON competitors;
    DROP FUNCTION IF EXISTS atlas_cleanup_competitor_video_data();
    DROP TABLE IF EXISTS ad_video_links CASCADE;
    DROP TABLE IF EXISTS video_assets CASCADE;

    CREATE INDEX IF NOT EXISTS idx_games_lower_package_name
      ON games (LOWER(package_name));

    CREATE TABLE IF NOT EXISTS creative_extraction_cache (
      creative_id TEXT PRIMARY KEY,
      package_names JSONB NOT NULL DEFAULT '[]'::jsonb,
      video_checked_at TIMESTAMPTZ,
      last_deep_scanned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_video_count INTEGER NOT NULL DEFAULT 0,
      extraction_version INTEGER NOT NULL DEFAULT 0
    );

    ALTER TABLE creative_extraction_cache
      ADD COLUMN IF NOT EXISTS extraction_version INTEGER NOT NULL DEFAULT 0;

    CREATE INDEX IF NOT EXISTS idx_creative_extraction_cache_checked
      ON creative_extraction_cache(video_checked_at DESC);
  `);
}

async function getCreativeExtractionCache(pool, creativeIds) {
  const ids = Array.isArray(creativeIds)
    ? creativeIds.map(value => String(value || '').trim()).filter(Boolean)
    : [];
  if (!ids.length) return new Map();

  const { rows } = await pool.query(
    `SELECT creative_id, package_names, video_checked_at, last_deep_scanned_at,
            last_video_count, extraction_version
     FROM creative_extraction_cache
     WHERE creative_id = ANY($1::text[])`,
    [ids]
  );

  return new Map(rows.map(row => {
    const extractionVersion = Number(row.extraction_version) || 0;
    const isCurrent = extractionVersion === EXTRACTION_CACHE_VERSION;
    return [row.creative_id, {
      creativeId: row.creative_id,
      packageNames: Array.isArray(row.package_names) ? row.package_names.filter(Boolean) : [],
      videoCheckedAt: isCurrent ? (row.video_checked_at || null) : null,
      lastDeepScannedAt: row.last_deep_scanned_at || null,
      videoCount: Number(row.last_video_count) || 0,
      extractionVersion
    }];
  }));
}

async function persistCreativeExtractionCache(pool, {
  creativeId,
  packageNames = []
}) {
  const id = String(creativeId || '').trim();
  if (!id) return;

  const normalizedPackages = [...new Set(
    (Array.isArray(packageNames) ? packageNames : [])
      .map(value => String(value || '').trim().toLowerCase())
      .filter(Boolean)
  )];

  await pool.query(
    `INSERT INTO creative_extraction_cache (
       creative_id, package_names, video_checked_at, last_deep_scanned_at,
       last_video_count, extraction_version
     )
     VALUES ($1, $2::jsonb, now(), now(), 0, $3)
     ON CONFLICT (creative_id) DO UPDATE SET
       package_names = EXCLUDED.package_names,
       video_checked_at = now(),
       last_deep_scanned_at = now(),
       last_video_count = 0,
       extraction_version = EXCLUDED.extraction_version`,
    [id, JSON.stringify(normalizedPackages), EXTRACTION_CACHE_VERSION]
  );
}

async function loadKeywordGame(pool, selector, value) {
  const byId = selector === 'id';
  const query = byId
    ? `SELECT id, package_name, title, short_description, description FROM games WHERE id = $1 LIMIT 1`
    : `SELECT id, package_name, title, short_description, description FROM games WHERE package_name = $1 LIMIT 1`;
  const { rows } = await pool.query(query, [value]);
  return rows[0] || null;
}

async function buildFreshCorpusIndex(pool) {
  if (corpusIndexCache.inflight) return corpusIndexCache.inflight;
  corpusIndexCache.inflight = (async () => {
    try {
      const { rows } = await pool.query(
        `SELECT short_description, description
         FROM games
         WHERE COALESCE(short_description, '') <> '' OR COALESCE(description, '') <> ''`
      );
      const index = buildCorpusIndex(rows);
      corpusIndexCache.index = index;
      corpusIndexCache.expiresAt = Date.now() + CORPUS_CACHE_TTL_MS;
      return index;
    } finally {
      corpusIndexCache.inflight = null;
    }
  })();
  return corpusIndexCache.inflight;
}

async function getOrBuildCorpusIndex(pool) {
  if (corpusIndexCache.index && corpusIndexCache.expiresAt > Date.now()) {
    return corpusIndexCache.index;
  }
  if (corpusIndexCache.index) {
    // Stale-while-revalidate: return warm index immediately and refresh in background
    void buildFreshCorpusIndex(pool).catch(() => {});
    return corpusIndexCache.index;
  }
  return buildFreshCorpusIndex(pool);
}

async function warmKeywordCorpusIndex(pool) {
  try {
    await getOrBuildCorpusIndex(pool);
  } catch (err) {
    console.warn('⚠️ [Keywords] Warmup skipped:', err.message);
  }
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out')), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

async function refreshMissingGameDescriptions(pool, gplay, game) {
  const prevDoc = (game.short_description || game.description)
    ? { short_description: game.short_description, description: game.description }
    : null;
  const appData = await withTimeout(
    gplay.app({ appId: game.package_name, country: 'us', lang: 'en' }),
    3500
  );
  const nextShort = appData?.summary || game.short_description || '';
  const nextLong = appData?.description || game.description || '';
  if (!nextShort && !nextLong) return false;

  game.short_description = nextShort;
  game.description = nextLong;

  await pool.query(
    `UPDATE games
     SET short_description = COALESCE(NULLIF($2, ''), short_description),
         description = COALESCE(NULLIF($3, ''), description)
     WHERE id = $1`,
    [game.id, nextShort, nextLong]
  );

  if (corpusIndexCache.index) {
    updateCorpusIndexForDoc(corpusIndexCache.index, prevDoc, {
      short_description: nextShort,
      description: nextLong
    });
  }
  keywordResultCache.delete(`id:${String(game.id).toLowerCase()}`);
  keywordResultCache.delete(`package:${String(game.package_name).toLowerCase()}`);
  return true;
}

async function getGameKeywordAnalysis(pool, gplay, selector, value) {
  const cacheKey = `${selector}:${String(value).toLowerCase()}`;
  const cachedResult = keywordResultCache.get(cacheKey);
  if (cachedResult && cachedResult.expiresAt > Date.now()) {
    return cachedResult.data;
  }

  const game = await loadKeywordGame(pool, selector, value);
  if (!game) return null;

  if (!game.short_description && game.package_name) {
    if (game.description) {
      // Long description already exists: analyze immediately and refresh short_description in background
      void refreshMissingGameDescriptions(pool, gplay, { ...game }).catch(() => {});
    } else {
      try {
        await refreshMissingGameDescriptions(pool, gplay, game);
      } catch (error) {
        console.warn('Keyword metadata refresh failed:', game.package_name, error.message);
      }
    }
  }

  const corpusIndex = await getOrBuildCorpusIndex(pool);
  const analysis = analyzeGameKeywords({ game, corpusIndex, limit: 30 });

  if (keywordResultCache.size >= 200) {
    const oldest = keywordResultCache.keys().next().value;
    if (oldest !== undefined) keywordResultCache.delete(oldest);
  }
  keywordResultCache.set(cacheKey, {
    expiresAt: Date.now() + KEYWORD_RESULT_CACHE_TTL_MS,
    data: analysis
  });

  return analysis;
}

async function isGameAllowedForUser(pool, req, { gameId = null, packageName = null } = {}) {
  if (req.user?.role === 'admin') return true;
  const ids = req.user?.permissions?.allowedCompetitorIds;
  if (!Array.isArray(ids) || ids.length === 0) return true;
  const allowed = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (allowed.length === 0) return true;

  const { rows } = await pool.query(
    `SELECT 1
     FROM games g
     LEFT JOIN account_games ag ON ag.game_id = g.id
     LEFT JOIN accounts a ON a.id = ag.account_id
     LEFT JOIN play_list_publishers plp ON plp.publisher_id = ag.account_id
     LEFT JOIN play_lists pl ON pl.id = plp.list_id
     WHERE ($1::int IS NOT NULL AND g.id = $1 OR $2::text IS NOT NULL AND LOWER(g.package_name) = LOWER($2))
       AND (a.competitor_id = ANY($3::int[]) OR pl.competitor_id = ANY($3::int[]))
     LIMIT 1`,
    [gameId, packageName, allowed]
  );
  return rows.length > 0;
}

function registerIntelligenceRoutes({ app, pool, gplay }) {
  app.get('/api/games/:id/keywords', async (req, res) => {
    const gameId = Number(req.params.id);
    if (!Number.isInteger(gameId) || gameId <= 0) return res.status(400).json({ error: 'Invalid game ID.' });
    try {
      if (!(await isGameAllowedForUser(pool, req, { gameId }))) {
        return res.status(403).json({ error: 'Forbidden: Game is outside your permitted competitors.' });
      }
      const analysis = await getGameKeywordAnalysis(pool, gplay, 'id', gameId);
      if (!analysis) return res.status(404).json({ error: 'Game not found.' });
      res.set('Cache-Control', 'no-store');
      return res.json(analysis);
    } catch (error) {
      console.error('Keyword analysis failed:', error);
      return res.status(500).json({ error: 'Unable to analyze game descriptions.' });
    }
  });

  app.get('/api/game-keywords', async (req, res) => {
    const packageName = String(req.query.packageName || '').trim();
    if (!packageName) return res.status(400).json({ error: 'Package name is required.' });
    try {
      if (!(await isGameAllowedForUser(pool, req, { packageName }))) {
        return res.status(403).json({ error: 'Forbidden: Game is outside your permitted competitors.' });
      }
      const analysis = await getGameKeywordAnalysis(pool, gplay, 'package', packageName);
      if (!analysis) return res.status(404).json({ error: 'Game not found in Atlas.' });
      res.set('Cache-Control', 'no-store');
      return res.json(analysis);
    } catch (error) {
      console.error('Keyword analysis failed:', error);
      return res.status(500).json({ error: 'Unable to analyze game descriptions.' });
    }
  });
}

module.exports = {
  initializeIntelligenceFeatures,
  getCreativeExtractionCache,
  persistCreativeExtractionCache,
  registerIntelligenceRoutes,
  warmKeywordCorpusIndex
};
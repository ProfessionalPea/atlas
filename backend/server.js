const { storeUpdateDate, storeUpdateDateFromEpoch } = require('./GameUpdateDate');
require("dotenv").config();

const {
  getSessionSecret,
  hashPassword,
  verifyPassword,
  initializeAuthStorage,
  isProduction
} = require("./Security");
const { getDatabasePool, isConnectivityError, runScanWithDatabaseRecovery, runWithoutScanRecovery } = require("./DatabasePool");
const { persistCountryScan } = require("./CountryScanPersistence");
// Keep the existing production configuration guard; sessions are now opaque,
 // revocable random credentials rather than self-contained signed tokens.
getSessionSecret();
const { requireApiAccess, requireValidatedSession, validStoredPermissions, allowedIds, validIds, TABS, canonicalPath } = require('./AccessPolicy');
const { initializeSessions, createSessionStore, readToken, usingCookie, issueResponse, clearCookie, audit } = require('./SessionStore');
const { createLimiter, rejectLimit, createConcurrency } = require('./RequestLimits');
const loginIpLimit = createLimiter({windowMs:900000,max:100});
const loginAccountLimit = createLimiter({windowMs:900000,max:15});
const passwordConcurrency = createConcurrency(8);
const apiLimit = createLimiter({windowMs:60000,max:300});
const expensiveLimit = createLimiter({windowMs:60000,max:35});


const { generateAndSendReport } = require("./AutomatedReport");
const { scanCompetitor, isValidPackage, isAcceptedPackage } = require("./GoogleAdsScannerBroad");
const { resolveMaxAdsToInspect } = require("./ScanAccounting");
const { scanPackageCountries, normalizePackageName, COUNTRY_CODES } = require("./CountryAvailabilityScanner");
const { pushScanToSheets, syncPublisherLinksToSheets } = require("./GoogleSheetsSync"); 
const { runFullTelemetryForPackage, fetchPlayStoreDs5 } = require("./PlayStoreTelemetry");
const express = require("express");
const path = require("path");
const fs = require("fs");
const { invalidateDirectoryCache, initializeExtensions } = require("./AtlasExtensions");
const { invalidatePlayOverviewCache, syncLegacyAccountsAndCompetitors } = require("./PlayStoreIntelligence");
const { isVerifiedListing, restoreVerifiedPlayPackages, countryListingStatus } = require("./PlayAvailability");
const { warmDefaultMarketSummary } = require("./MarketSummary");
const { warmKeywordCorpusIndex } = require("./IntelligenceFeatures");
const {
  normalizeAdsId,
  normalizeAccountName,
  isPlaceholderCompetitorName,
  mergeCompetitorInto,
  syncCompetitorNameToPlayLists,
  reconcileCompetitorsByAdsId
} = require("./CompetitorReconciliation");
const cors = require("cors");
const crypto = require("crypto");

const pool = getDatabasePool();
const authInitialization = initializeAuthStorage(pool).then(() => initializeSessions(pool));
const sessions = createSessionStore(pool);

// Auto-initialize the ad_creatives table. It records every ad (creative) ID
// Atlas has ever seen so a re-scan can tell "still running" apart from "new",
// instead of re-counting the same ad every time it's scanned again.
const adCreativesInitialization = (async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ad_creatives (
        creative_id   TEXT PRIMARY KEY,
        game_id       INTEGER REFERENCES games(id) ON DELETE CASCADE,
        competitor_id INTEGER REFERENCES competitors(id) ON DELETE CASCADE,
        package_name  TEXT,
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      CREATE INDEX IF NOT EXISTS idx_ad_creatives_game_id ON ad_creatives(game_id);
      CREATE INDEX IF NOT EXISTS idx_ad_creatives_competitor_id ON ad_creatives(competitor_id);
      CREATE INDEX IF NOT EXISTS idx_ad_creatives_package_name ON ad_creatives(package_name);
      CREATE INDEX IF NOT EXISTS idx_account_games_account_id ON account_games(account_id);
      CREATE INDEX IF NOT EXISTS idx_account_games_game_id ON account_games(game_id);
      CREATE INDEX IF NOT EXISTS idx_accounts_competitor_id ON accounts(competitor_id);
      CREATE INDEX IF NOT EXISTS idx_accounts_norm_comp ON accounts(normalized_name, competitor_id);
      CREATE INDEX IF NOT EXISTS idx_games_ad_count_desc ON games(ad_count DESC);
    `);
  } catch (e) {
    console.error("⚠️ [DB] Failed to initialize ad_creatives table:", e.message);
  }
})();

// Country availability scans are keyed by package name, not by Atlas discovery.
// The package name is the durable identity, so standalone scans remain intact
// even if an Atlas game record is later deleted or the main dataset is reset.
const countryScansInitialization = (async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS package_country_scans (
        id BIGSERIAL PRIMARY KEY,
        package_name TEXT NOT NULL,
        app_title TEXT,
        developer TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        completed_at TIMESTAMPTZ,
        live_count INTEGER NOT NULL DEFAULT 0,
        preregister_count INTEGER NOT NULL DEFAULT 0,
        early_access_count INTEGER NOT NULL DEFAULT 0,
        unavailable_count INTEGER NOT NULL DEFAULT 0,
        unknown_count INTEGER NOT NULL DEFAULT 0,
        error_message TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_package_country_scans_package
        ON package_country_scans(package_name, id DESC);

      CREATE TABLE IF NOT EXISTS package_country_scan_results (
        scan_id BIGINT NOT NULL REFERENCES package_country_scans(id) ON DELETE CASCADE,
        country_code CHAR(2) NOT NULL,
        country_name TEXT NOT NULL,
        release_state TEXT NOT NULL,
        confidence TEXT,
        evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
        PRIMARY KEY (scan_id, country_code)
      );

      CREATE INDEX IF NOT EXISTS idx_package_country_scan_results_state
        ON package_country_scan_results(scan_id, release_state);

      ALTER TABLE package_country_scan_results
        ADD COLUMN IF NOT EXISTS play_rating NUMERIC(4,3),
        ADD COLUMN IF NOT EXISTS ratings_count BIGINT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS reviews_count BIGINT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS rating_histogram JSONB,
        ADD COLUMN IF NOT EXISTS positive_ratings BIGINT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS negative_ratings BIGINT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS positive_share NUMERIC(6,2),
        ADD COLUMN IF NOT EXISTS negative_share NUMERIC(6,2),
        ADD COLUMN IF NOT EXISTS atlas_market_score NUMERIC(6,2),
        ADD COLUMN IF NOT EXISTS performance_confidence TEXT,
        ADD COLUMN IF NOT EXISTS is_paid BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS price NUMERIC(12,4),
        ADD COLUMN IF NOT EXISTS currency TEXT,
        ADD COLUMN IF NOT EXISTS price_text TEXT;
    `);

    await pool.query(`
      UPDATE package_country_scans
      SET status = 'error',
          completed_at = COALESCE(completed_at, now()),
          error_message = COALESCE(error_message, 'Country scan interrupted by server restart.')
      WHERE status = 'running'
    `);
  } catch (e) {
    console.error("⚠️ [DB] Failed to initialize country scan tables:", e.message);
  }
})();

// Suspension state lives on games for fast directory filtering, while
// game_suspensions preserves a point-in-time snapshot so assets/stats remain
// available even if the Play listing later disappears or the game is deleted.
const suspensionsInitialization = (async () => {
  try {
    await pool.query(`
      ALTER TABLE games
        ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS developer_id TEXT,
        ADD COLUMN IF NOT EXISTS developer_url TEXT,
        ADD COLUMN IF NOT EXISTS is_paid BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS price NUMERIC(12,4),
        ADD COLUMN IF NOT EXISTS currency TEXT,
        ADD COLUMN IF NOT EXISTS price_text TEXT;

      CREATE TABLE IF NOT EXISTS game_suspensions (
        id BIGSERIAL PRIMARY KEY,
        game_id INTEGER REFERENCES games(id) ON DELETE SET NULL,
        package_name TEXT NOT NULL,
        app_title TEXT NOT NULL,
        publisher_name TEXT,
        publisher_url TEXT,
        game_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
        country_snapshot JSONB,
        note TEXT,
        marked_by TEXT,
        suspended_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        restored_at TIMESTAMPTZ,
        restored_by TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_game_suspensions_active
        ON game_suspensions(package_name, suspended_at DESC)
        WHERE restored_at IS NULL;
    `);
  } catch (e) {
    console.error("⚠️ [DB] Failed to initialize suspension tracking:", e.message);
  }
})();

function evictUserAuthCache(userId) { sessions.evictUser(userId); }

function buildUserPermissions(row) {
  if (row.role === "admin") {
    return { allowedTabs: null, allowedCompetitorIds: null, canLookupSave: true };
  }
  const allowedTabs =
    Array.isArray(row.allowed_tabs) && row.allowed_tabs.length > 0
      ? row.allowed_tabs.map((t) => String(t).trim()).filter(Boolean)
      : null;
  const allowedCompetitorIds =
    Array.isArray(row.allowed_competitor_ids) && row.allowed_competitor_ids.length > 0
      ? row.allowed_competitor_ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : null;
  return {
    allowedTabs,
    allowedCompetitorIds,
    canLookupSave: row.can_lookup_save !== false
  };
}

async function resolveActiveUser(req) {
  const token = readToken(req);
  if (!token) return null;
  const row = await sessions.resolve(token);
  if (!row || row.is_active === false || !['admin','view-only'].includes(row.role) || !validStoredPermissions(row)) return null;
  return {id:row.id,username:row.username,role:row.role,is_active:true,token_version:Number(row.token_version)||1,permissions:buildUserPermissions(row)};
}

const gplayRaw = require("google-play-scraper");
const gplay = gplayRaw.default || gplayRaw;

const INGESTION_METADATA_CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.ATLAS_INGESTION_CONCURRENCY) || 4));
const INTER_TARGET_DELAY_MS = Math.max(0, Math.min(60000, Number(process.env.ATLAS_INTER_TARGET_DELAY_MS) || 8500));

function runWithTimeout(operation, timeoutMs, label) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      const error = new Error(`${label} timed out after ${timeoutMs}ms`);
      error.code = "ATLAS_LOOKUP_TIMEOUT";
      reject(error);
    }, timeoutMs);
  });

  return Promise.race([
    Promise.resolve().then(() => runWithoutScanRecovery(operation)),
    timeout
  ]).finally(() => clearTimeout(timeoutId));
}

function createFallbackPlayAppData(pkg, targetDisplayName) {
  const cleanTitle = pkg.split(".").slice(-2).join(" ").replace(/_/g, " ").toUpperCase();
  return {
    title: cleanTitle,
    developer: targetDisplayName || "Unknown Developer",
    genre: "Game",
    score: 0,
    ratings: 0,
    icon: null,
    screenshots: [],
    description: "Captured directly via ad stream",
    installs: "0+",
    minInstalls: 0,
    released: "Unknown",
    updated: 0
  };
}

async function fetchPackageEnrichment(pkg, targetDisplayName) {
  let appData = null;
  let ds5 = null;
  let primaryTimedOut = false;

  const [appResult, ds5Result] = await Promise.allSettled([
    runWithTimeout(
      () => gplay.app({ appId: pkg, country: "us" }),
      6500,
      `Google Play app lookup for ${pkg}`
    ),
    runWithTimeout(
      () => fetchPlayStoreDs5(pkg, { timeoutMs: 6000 }),
      6500,
      `Google Play ds:5 lookup for ${pkg}`
    )
  ]);

  if (appResult.status === "fulfilled") {
    appData = appResult.value;
  } else {
    primaryTimedOut = appResult.reason?.code === "ATLAS_LOOKUP_TIMEOUT";
  }

  if (ds5Result.status === "fulfilled") {
    ds5 = ds5Result.value;
  }

  if (!appData && !primaryTimedOut) {
    try {
      appData = await runWithTimeout(
        () => gplay.app({ appId: pkg }),
        4500,
        `Google Play fallback lookup for ${pkg}`
      );
    } catch {}
  }

  const hasPlayData = isVerifiedListing(appData, pkg);
  const verifiedDs5 = isVerifiedListing(ds5, pkg);
  if (!hasPlayData) appData = createFallbackPlayAppData(pkg, targetDisplayName);

  // Merge Atlas's own ds:5 parser fields when google-play-scraper misses newer release-date/summary paths.
  if (verifiedDs5) {
    appData = { ...appData };
    if (!hasPlayData) {
      appData.title = ds5.title;
      appData.developer = ds5.developerName || appData.developer;
      appData.preregister = Boolean(ds5.preregister);
      if (ds5.icon) appData.icon = ds5.icon;
    }
    if ((!appData.released || appData.released === "Unknown") && (ds5.rawReleaseDate || ds5.releaseDate)) {
      appData.released = ds5.rawReleaseDate || ds5.releaseDate;
    }
    if (ds5.releaseDate) appData.releaseDateIso = ds5.releaseDate;
    if (ds5.updatedEpochMs) appData.updated = ds5.updatedEpochMs;
    if (ds5.lastUpdatedDate) appData.lastUpdatedDate = ds5.lastUpdatedDate;
    if (!appData.summary && ds5.shortDescription) appData.summary = ds5.shortDescription;
    if ((!appData.description || appData.description === "Captured directly via ad stream") && ds5.longDescription) {
      appData.description = ds5.longDescription;
    }
  }

  let similarApps = [];
  if (hasPlayData) {
    try {
      const rawSimilar = await runWithTimeout(
        () => gplay.similar({ appId: pkg, country: "us" }),
        3500,
        `Google Play similar-app lookup for ${pkg}`
      );
      similarApps = Array.isArray(rawSimilar) ? rawSimilar : [];
    } catch {}
  }

  return { appData, similarApps, ds5, verifiedListing: hasPlayData || verifiedDs5, preregister: Boolean(appData.preregister || appData.preRegister || ds5?.preregister) };
}

function parseReleaseDateIso(value) {
  if (!value || value === "Unknown") return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  const y = parsed.getFullYear();
  const m = String(parsed.getMonth() + 1).padStart(2, "0");
  const d = String(parsed.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

async function mapWithConcurrency(items, concurrency, worker, shouldStop = () => false) {
  const output = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, Number(concurrency) || 1), items.length);

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!shouldStop()) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        output[index] = await worker(items[index], index);
      } catch {
        output[index] = null;
      }
    }
  }));

  return output;
}

const compression = require("compression");
const app = express();
// Trust only the number of proxy hops explicitly configured by the operator.
// Direct connections default to untrusted forwarded addresses.
const proxyHops = Number(process.env.ATLAS_TRUST_PROXY_HOPS || 0);
if (Number.isInteger(proxyHops) && proxyHops > 0 && proxyHops <= 3) app.set('trust proxy', proxyHops);

function normalizeOrigin(origin) {
  return String(origin || "").trim().replace(/\/+$/, "");
}

const allowedCorsOrigins = new Set(
  [
    "http://localhost:5173",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://127.0.0.1:5173",
    process.env.FRONTEND_URL,
    ...String(process.env.ADDITIONAL_ALLOWED_ORIGINS || "").split(",")
  ]
    .map(normalizeOrigin)
    .filter(Boolean)
);

function isAllowedVercelPreviewOrigin(origin) {
  const norm = normalizeOrigin(origin);
  if (!norm) return false;
  return (
    norm === "https://atlas-aso.vercel.app" ||
    /^https:\/\/atlas(?:-[a-z0-9-]+)?-danish-8969\.vercel\.app$/i.test(norm)
  );
}

const corsOptions = {
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    const norm = normalizeOrigin(origin);
    return callback(null, allowedCorsOrigins.has(norm) || isAllowedVercelPreviewOrigin(norm));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  exposedHeaders: ["ETag", "Cache-Control", "Server-Timing", "Retry-After"],
  maxAge: 86400,
  allowedHeaders: [
    "Origin",
    "X-Requested-With",
    "Content-Type",
    "Accept",
    "Authorization",
    "x-atlas-token",
    "x-atlas-session-mode",
    "x-atlas-admin-key",
    "ngrok-skip-browser-warning",
    "Bypass-Tunnel-Reminder",
    "If-None-Match",
    "If-Modified-Since",
    "ETag"
  ]
};

app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (isProduction()) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});
app.use(cors(corsOptions));
app.use("/api", require("./PerformanceMetrics").workspaceTiming);
app.use(compression({ threshold: 1024, level: 6 }));
app.use(express.json({ limit: "1mb" }));
const trustedCookieOrigin = req => {
  const origin = normalizeOrigin(req.get('origin'));
  return Boolean(origin && (allowedCorsOrigins.has(origin) || isAllowedVercelPreviewOrigin(origin)));
};
app.use('/api', (req,res,next) => {
  res.set('Cache-Control','private, no-store');
  // Bearer clients retain the existing cross-origin transport. Cookies are
  // only accepted for unsafe methods with a trusted Origin.
  if (!['GET','HEAD','OPTIONS'].includes(req.method) && (usingCookie(req) || req.get('x-atlas-session-mode')==='cookie') && !trustedCookieOrigin(req)) {
    return res.status(403).json({error:'Untrusted request origin.'});
  }
  next();
});


const frontendDist = path.join(__dirname, "../frontend/dist");
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist, {
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
      const normalized = String(filePath || "").replace(/\\/g, "/");
      if (normalized.endsWith(".html")) res.setHeader("Content-Security-Policy-Report-Only", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; font-src 'self' data:; connect-src 'self' https: http://localhost:*; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
      if (/\/assets\/[^/]+\.(js|css)$/.test(normalized)) {
        // Vite content-hashed bundles: safe to cache for a year
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else if (
        normalized.includes("/assets/") ||
        normalized.includes("/fonts/") ||
        /\/(?:atlas-logo\.png|favicon\.svg|icons\.svg)$/i.test(normalized) ||
        /\.(png|svg|jpg|webp|woff2)$/i.test(normalized)
      ) {
        // Stable-URL public files (logos, icons, fonts): cache for 24h and revalidate via ETag
        res.setHeader("Cache-Control", "public, max-age=86400, must-revalidate");
      } else {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate, max-age=0");
        res.setHeader("Pragma", "no-cache");
        res.setHeader("Expires", "0");
      }
    }
  }));
}

// Public health check
app.get("/api/health", (_req, res) => {
  const { database, lastVerifiedAt } = pool.snapshot();
  res.set("Cache-Control", "no-store").json({ status: ["online", "busy"].includes(database) ? "ok" : "degraded", database, lastVerifiedAt });
});

// Login route (Public)
app.post("/api/auth/login", async (req, res) => {
  const username = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!username || !password || username.length>50 || Buffer.byteLength(password)>1024) {
    return res.status(400).json({ error: "Valid username and password are required." });
  }
  for (const [limiter,key] of [[loginIpLimit,req.ip || 'unknown'],[loginAccountLimit,username.toLowerCase()]]) {
    const limit=limiter.take(key);
    if (!limit.ok) return rejectLimit(res,limit);
  }
  try {
    const { rows } = await pool.query(
      `SELECT id, username, role, password_hash, is_active, token_version, allowed_tabs, allowed_competitor_ids, can_lookup_save
       FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1`,
      [username]
    );
    const user = rows[0];
    if (!user) {
      void audit(pool,null,"login_failed",null,401);
      return res.status(401).json({ error: "Invalid username or password." });
    }
    if (user.is_active === false) {
      return res.status(403).json({ error: "This account has been disabled by an administrator." });
    }

    const passwordResult = await passwordConcurrency(() => verifyPassword(password, user.password_hash));
    if (!passwordResult) return res.status(429).json({error:'Authentication busy. Please retry.'});
    if (!passwordResult.valid || !['admin','view-only'].includes(user.role) || !validStoredPermissions(user)) {
      void audit(pool,user.id,"login_failed",null,401);
      return res.status(401).json({ error: "Invalid username or password." });
    }
    if (passwordResult.needsUpgrade) {
      const upgradedHash = await hashPassword(password);
      await pool.query("UPDATE users SET password_hash = $2 WHERE id = $1", [user.id, upgradedHash]);
    }

    const session = await sessions.create(user);
    void audit(pool,user.id,'login',null,200);
    return res.json({
      status: "authenticated",
      ...issueResponse(res,session,req.get('x-atlas-session-mode')==='cookie' && trustedCookieOrigin(req)),
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        is_active: true,
        permissions: buildUserPermissions(user)
      }
    });
  } catch (err) {
    console.error("Login Error:", { code: err.code || "UNKNOWN", message: err.message, database: pool.snapshot() });
    if (err.code === "ATLAS_DB_UNAVAILABLE" || isConnectivityError(err)) {
      res.set("Retry-After", "5");
      return res.status(503).json({ code: "ATLAS_AUTH_TEMPORARILY_UNAVAILABLE", error: "Database connection temporarily unavailable. Please try again shortly." });
    }
    return res.status(500).json({ error: "Authentication service error." });
  }
});

// Session check route
app.get("/api/auth/me", async (req, res) => {
  const activeUser = await requireValidatedSession(resolveActiveUser, req, res);
  if (!activeUser) return;
  res.json({ user: activeUser, cacheScope:sessions.cacheScope(readToken(req)) });
});

app.post('/api/auth/logout', async (req,res) => {
  const user=await resolveActiveUser(req).catch(()=>null);
  try {
    await sessions.revoke(readToken(req));
    clearCookie(res);
    if(user) void audit(pool,user.id,'logout',null,200);
    return res.json({status:'logged_out'});
  } catch { return res.status(503).json({error:'Unable to revoke session. Retry when the server is available.'}); }
});

// Self-service password change (for all authenticated users)
app.post("/api/auth/change-password", async (req, res) => {
  const activeUser = await requireValidatedSession(resolveActiveUser, req, res);
  if (!activeUser) return;
  const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
  const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
  if (!currentPassword || newPassword.length < 8 || Buffer.byteLength(currentPassword)>1024 || Buffer.byteLength(newPassword)>1024) {
    return res.status(400).json({ error: "Current password and a new password (min 8 characters) are required." });
  }
  try {
    const { rows } = await pool.query("SELECT password_hash FROM users WHERE id = $1 LIMIT 1", [activeUser.id]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: "User not found." });
    const limit=loginAccountLimit.take(activeUser.username.toLowerCase());
    if (!limit.ok) return rejectLimit(res,limit);
    const check = await passwordConcurrency(() => verifyPassword(currentPassword,row.password_hash));
    if (!check) return res.status(429).json({error:'Authentication busy. Please retry.'});
    if (!check.valid) {
      return res.status(401).json({ error: "Current password is incorrect." });
    }
    const newHash = await hashPassword(newPassword);
    const upd = await pool.query(
      `UPDATE users
       SET password_hash = $2,
           token_version = COALESCE(token_version, 1) + 1,
           updated_at = now()
       WHERE id = $1
       RETURNING id, username, role, is_active, token_version, allowed_tabs, allowed_competitor_ids, can_lookup_save`,
      [activeUser.id, newHash]
    );
    const updatedUser = upd.rows[0];
    evictUserAuthCache(activeUser.id);
    const freshSession = await sessions.create(updatedUser);
    void audit(pool,activeUser.id,'password_change',null,200);
    return res.json({
      status: "updated",
      ...issueResponse(res,freshSession,usingCookie(req)),
      user: {
        id: updatedUser.id,
        username: updatedUser.username,
        role: updatedUser.role,
        is_active: updatedUser.is_active !== false,
        permissions: buildUserPermissions(updatedUser)
      }
    });
  } catch (err) {
    console.error("Change Password Error:", err);
    return res.status(500).json({ error: "Failed to update password." });
  }
});

// Explicit allowlist for readers; all administrative functions are denied
// unless the database-authenticated role is admin.
app.use('/api', requireApiAccess(resolveActiveUser));
app.use('/api', (req,res,next) => {
  const key=String(req.user?.id||req.ip||'anon');
  const limit=apiLimit.take(key);
  if (!limit.ok) return rejectLimit(res,limit);
  const p=canonicalPath(req.path);
  if (/(?:lookup|publisher-search|market-pulse|keywords|telemetry)/.test(p)) {
    const expensive=expensiveLimit.take(key);
    if(!expensive.ok)return rejectLimit(res,expensive);
  }
  if (req.user?.role==='admin' && !['GET','HEAD','OPTIONS'].includes(req.method)) {
    res.on('finish',()=>{void audit(pool,req.user.id,req.method,p,res.statusCode);});
  }
  next();
});
function getAllowedCompetitorIds(req) { return allowedIds(req.user); }

// Admin User & Session Management Routes
app.get("/api/admin/users", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, username, role, is_active, token_version, allowed_tabs, allowed_competitor_ids, can_lookup_save, created_at, updated_at
       FROM users
       ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, LOWER(username) ASC`
    );
    res.json({ users: rows });
  } catch (err) {
    res.status(500).json({ error: "Failed to load users." });
  }
});

app.post("/api/admin/users", async (req, res) => {
  try {
    if ((req.body?.allowedTabs != null && (!Array.isArray(req.body.allowedTabs) || !req.body.allowedTabs.every(t=>TABS.has(t)))) ||
        (req.body?.allowedCompetitorIds != null && !validIds(req.body.allowedCompetitorIds))) {
      return res.status(400).json({error:'Invalid access permissions.'});
    }

    const username = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");
    const role = req.body?.role === "admin" ? "admin" : "view-only";
    const allowedTabs = Array.isArray(req.body?.allowedTabs) && req.body.allowedTabs.length > 0
      ? req.body.allowedTabs.map((t) => String(t).trim()).filter(Boolean)
      : null;
    const allowedCompetitorIds = Array.isArray(req.body?.allowedCompetitorIds) && req.body.allowedCompetitorIds.length > 0
      ? req.body.allowedCompetitorIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : null;
    const canLookupSave = req.body?.canLookupSave !== false;

    if (!username || username.length > 50) {
      return res.status(400).json({ error: "Username is required (max 50 chars)." });
    }
    if (password.length < 8 || Buffer.byteLength(password)>1024) {
      return res.status(400).json({ error: "Password must be at least 8 characters." });
    }

    const dup = await pool.query("SELECT id FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1", [username]);
    if (dup.rows.length > 0) {
      return res.status(409).json({ error: `Username "${username}" already exists.` });
    }

    const passwordHash = await hashPassword(password);
    const ins = await pool.query(
      `INSERT INTO users (username, password_hash, role, is_active, token_version, allowed_tabs, allowed_competitor_ids, can_lookup_save)
       VALUES ($1, $2, $3, true, 1, $4::jsonb, $5::jsonb, $6)
       RETURNING id, username, role, is_active, token_version, allowed_tabs, allowed_competitor_ids, can_lookup_save, created_at, updated_at`,
      [
        username,
        passwordHash,
        role,
        allowedTabs ? JSON.stringify(allowedTabs) : null,
        allowedCompetitorIds ? JSON.stringify(allowedCompetitorIds) : null,
        canLookupSave
      ]
    );
    res.status(201).json({ status: "created", user: ins.rows[0] });
  } catch (err) {
    console.error("Create User Error:", err);
    res.status(500).json({ error: "Failed to create user." });
  }
});

app.patch("/api/admin/users/:id", async (req, res) => {
  try {
    if ((req.body?.allowedTabs != null && (!Array.isArray(req.body.allowedTabs) || !req.body.allowedTabs.every(t=>TABS.has(t)))) ||
        (req.body?.allowedCompetitorIds != null && !validIds(req.body.allowedCompetitorIds))) {
      return res.status(400).json({error:'Invalid access permissions.'});
    }

    const targetId = Number(req.params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return res.status(400).json({ error: "Invalid user ID." });
    }
    const existingRes = await pool.query("SELECT * FROM users WHERE id = $1 LIMIT 1", [targetId]);
    const existing = existingRes.rows[0];
    if (!existing) return res.status(404).json({ error: "User not found." });

    const nextUsername = req.body?.username !== undefined ? String(req.body.username || "").trim() : existing.username;
    if (!nextUsername || nextUsername.length > 50) {
      return res.status(400).json({ error: "Valid username (max 50 chars) is required." });
    }
    if (nextUsername.toLowerCase() !== String(existing.username).toLowerCase()) {
      const dup = await pool.query("SELECT id FROM users WHERE LOWER(username) = LOWER($1) AND id <> $2 LIMIT 1", [nextUsername, targetId]);
      if (dup.rows.length > 0) {
        return res.status(409).json({ error: `Username "${nextUsername}" already exists.` });
      }
    }

    const nextRole = req.body?.role !== undefined ? (req.body.role === "admin" ? "admin" : "view-only") : existing.role;
    const nextActive = req.body?.isActive !== undefined ? Boolean(req.body.isActive) : existing.is_active !== false;

    if (existing.role === "admin" && (nextRole !== "admin" || !nextActive)) {
      const adminCountRes = await pool.query(
        "SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin' AND is_active = true AND id <> $1",
        [targetId]
      );
      if (Number(adminCountRes.rows[0]?.cnt || 0) === 0) {
        return res.status(400).json({ error: "Cannot disable or demote the last active administrator." });
      }
    }

    const nextAllowedTabs = req.body?.allowedTabs !== undefined
      ? (Array.isArray(req.body.allowedTabs) && req.body.allowedTabs.length > 0 ? req.body.allowedTabs.map((t) => String(t).trim()).filter(Boolean) : null)
      : existing.allowed_tabs;
    const nextAllowedComps = req.body?.allowedCompetitorIds !== undefined
      ? (Array.isArray(req.body.allowedCompetitorIds) && req.body.allowedCompetitorIds.length > 0 ? req.body.allowedCompetitorIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null)
      : existing.allowed_competitor_ids;
    const nextCanLookupSave = req.body?.canLookupSave !== undefined ? Boolean(req.body.canLookupSave) : existing.can_lookup_save !== false;

    let nextHash = existing.password_hash;
    let bumpToken = !nextActive || nextRole !== existing.role || nextUsername !== existing.username || req.body?.allowedTabs !== undefined || req.body?.allowedCompetitorIds !== undefined || req.body?.canLookupSave !== undefined;
    if (typeof req.body?.password === "string" && req.body.password.length > 0) {
      if (req.body.password.length < 8 || Buffer.byteLength(req.body.password)>1024) {
        return res.status(400).json({ error: "New password must be at least 8 characters." });
      }
      nextHash = await hashPassword(req.body.password);
      bumpToken = true;
    }

    const upd = await pool.query(
      `UPDATE users
       SET username = $2,
           password_hash = $3,
           role = $4,
           is_active = $5,
           allowed_tabs = $6::jsonb,
           allowed_competitor_ids = $7::jsonb,
           can_lookup_save = $8,
           token_version = CASE WHEN $9 THEN COALESCE(token_version, 1) + 1 ELSE COALESCE(token_version, 1) END,
           updated_at = now()
       WHERE id = $1
       RETURNING id, username, role, is_active, token_version, allowed_tabs, allowed_competitor_ids, can_lookup_save, created_at, updated_at`,
      [
        targetId,
        nextUsername,
        nextHash,
        nextRole,
        nextActive,
        nextAllowedTabs ? JSON.stringify(nextAllowedTabs) : null,
        nextAllowedComps ? JSON.stringify(nextAllowedComps) : null,
        nextCanLookupSave,
        bumpToken
      ]
    );
    evictUserAuthCache(targetId);
    res.json({ status: "updated", user: upd.rows[0] });
  } catch (err) {
    console.error("Update User Error:", err);
    res.status(500).json({ error: "Failed to update user." });
  }
});

app.post("/api/admin/users/:id/revoke", async (req, res) => {
  try {
    const targetId = Number(req.params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return res.status(400).json({ error: "Invalid user ID." });
    }
    const upd = await pool.query(
      `UPDATE users SET token_version = COALESCE(token_version, 1) + 1, updated_at = now() WHERE id = $1 RETURNING id`,
      [targetId]
    );
    if (upd.rows.length === 0) return res.status(404).json({ error: "User not found." });
    evictUserAuthCache(targetId);
    res.json({ status: "revoked" });
  } catch (err) {
    res.status(500).json({ error: "Failed to revoke sessions." });
  }
});

app.delete("/api/admin/users/:id", async (req, res) => {
  try {
    const targetId = Number(req.params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return res.status(400).json({ error: "Invalid user ID." });
    }
    if (Number(req.user?.id) === targetId) {
      return res.status(400).json({ error: "You cannot delete your own active admin account." });
    }
    const existingRes = await pool.query("SELECT role FROM users WHERE id = $1 LIMIT 1", [targetId]);
    if (!existingRes.rows[0]) return res.status(404).json({ error: "User not found." });
    if (existingRes.rows[0].role === "admin") {
      const adminCountRes = await pool.query(
        "SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin' AND is_active = true AND id <> $1",
        [targetId]
      );
      if (Number(adminCountRes.rows[0]?.cnt || 0) === 0) {
        return res.status(400).json({ error: "Cannot delete the last active administrator." });
      }
    }
    await pool.query("DELETE FROM users WHERE id = $1", [targetId]);
    evictUserAuthCache(targetId);
    res.json({ status: "deleted" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete user." });
  }
});

let activeScanCancelled = false;
let isScanRunning = false;
let activeCountryScan = null;
const PLAY_COUNTRY_CODE_SET = new Set(COUNTRY_CODES);

function createIdleScanStatus() {
  return {
    scanId: null,
    state: "idle",
    running: false,
    isComplete: false,
    isCancelled: false,
    isError: false,
    fatalError: false,
    target: "",
    targetIndex: 0,
    totalTargets: 0,
    currentAd: 0,
    totalAds: resolveMaxAdsToInspect(),
    targetUniqueGames: 0,
    uniqueGamesFound: 0,
    adsInspected: 0,
    discoveredCreatives: 0,
    duplicateAds: 0,
    adsWithoutPackages: 0,
    maxAdsToInspect: resolveMaxAdsToInspect(),
    scanStopReason: null,
    timeRemaining: "00:00",
    logs: [],
    packages: [],
    adCounts: {},
    adCountsByCompetitor: {},
    competitorId: null,
    startedAt: null,
    finishedAt: null,
    updatedAt: new Date().toISOString()
  };
}

let scanStatus = createIdleScanStatus();

function updateScanStatus(patch = {}) {
  const nextLog = typeof patch.log === "string" && patch.log.trim()
    ? patch.log.trim()
    : null;

  const nextLogs = Array.isArray(patch.logs)
    ? patch.logs.filter(Boolean).slice(-5)
    : nextLog
      ? [...(scanStatus.logs || []), nextLog].filter(Boolean).slice(-5)
      : (scanStatus.logs || []);

  scanStatus = {
    ...scanStatus,
    ...patch,
    logs: nextLogs,
    updatedAt: new Date().toISOString()
  };

  return scanStatus;
}

function beginScanStatus(limit) {
  const targetUnique = Math.max(1, Number(limit) || 20);
  scanStatus = {
    ...createIdleScanStatus(),
    scanId: typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
    state: "starting",
    running: true,
    target: "Initializing...",
    targetIndex: 1,
    totalTargets: 1,
    currentAd: 0,
    totalAds: resolveMaxAdsToInspect(),
    targetUniqueGames: targetUnique,
    uniqueGamesFound: 0,
    adsInspected: 0,
    discoveredCreatives: 0,
    duplicateAds: 0,
    adsWithoutPackages: 0,
    maxAdsToInspect: resolveMaxAdsToInspect(),
    scanStopReason: null,
    timeRemaining: "Calculating...",
    logs: [`> Booting Intelligence Node (Target: ${targetUnique} unique games)...`],
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  return scanStatus;
}

app.get("/api/scan-status", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(scanStatus);
});

app.post("/api/cancel-scan", (_req, res) => {
  if (!isScanRunning) {
    return res.json({ status: "idle", message: "No scan is currently running." });
  }

  activeScanCancelled = true;
  updateScanStatus({
    state: "cancelling",
    log: "Abort requested. Finishing the current step, then saving everything collected so far..."
  });

  res.json({ status: "success", message: "Abort signal sent." });
});

function serializeCountryScan(scan) {
  if (!scan) return null;
  return {
    id: Number(scan.id),
    packageName: scan.package_name,
    appTitle: scan.app_title || null,
    developer: scan.developer || null,
    status: scan.status,
    startedAt: scan.started_at,
    completedAt: scan.completed_at,
    counts: {
      live: Number(scan.live_count) || 0,
      pre_register: Number(scan.preregister_count) || 0,
      early_access: Number(scan.early_access_count) || 0,
      unavailable: Number(scan.unavailable_count) || 0,
      unknown: Number(scan.unknown_count) || 0
    },
    error: scan.error_message || null
  };
}

async function getCountryScanPayload(packageName, scanId = null) {
  const params = [packageName];
  const idFilter = scanId ? "AND pcs.id = $2" : "";
  if (scanId) params.push(scanId);

  const { rows } = await pool.query(
    `
      WITH target AS (
        SELECT pcs.*
        FROM package_country_scans pcs
        WHERE pcs.package_name = $1
          AND pcs.status = 'complete'
          ${idFilter}
        ORDER BY pcs.id DESC
        LIMIT 1
      ),
      previous AS (
        SELECT pcs.id, pcs.completed_at
        FROM package_country_scans pcs
        JOIN target t ON pcs.package_name = t.package_name
        WHERE pcs.status = 'complete'
          AND pcs.id < t.id
        ORDER BY pcs.id DESC
        LIMIT 1
      )
      SELECT
        t.id AS scan_id,
        t.package_name,
        t.app_title,
        t.developer,
        t.status,
        t.started_at,
        t.completed_at,
        t.error_message,
        r.country_code,
        r.country_name,
        r.release_state,
        r.confidence,
        r.play_rating,
        r.ratings_count,
        r.reviews_count,
        r.rating_histogram,
        r.positive_ratings,
        r.negative_ratings,
        r.positive_share,
        r.negative_share,
        r.atlas_market_score,
        r.performance_confidence,
        r.is_paid,
        r.price,
        r.currency,
        r.price_text,
        r.evidence,
        p.id AS previous_scan_id,
        p.completed_at AS previous_completed_at,
        pr.release_state AS previous_release_state
      FROM target t
      LEFT JOIN package_country_scan_results r
        ON r.scan_id = t.id
      LEFT JOIN previous p
        ON TRUE
      LEFT JOIN package_country_scan_results pr
        ON pr.scan_id = p.id
       AND pr.country_code = r.country_code
      ORDER BY r.country_name ASC NULLS LAST
    `,
    params
  );

  if (rows.length === 0) return null;

  const first = rows[0];
  const visibleCounts = {
    live: 0,
    pre_register: 0,
    early_access: 0,
    unavailable: 0,
    unknown: 0
  };

  const results = rows
    .filter(row => row.country_code && PLAY_COUNTRY_CODE_SET.has(row.country_code))
    .map(row => {
      const state = Object.prototype.hasOwnProperty.call(visibleCounts, row.release_state)
        ? row.release_state
        : "unknown";
      visibleCounts[state] += 1;

      return {
        countryCode: row.country_code,
        countryName: row.country_name,
        state,
        confidence: row.confidence,
        playRating: row.play_rating == null ? null : Number(row.play_rating),
        ratingsCount: Number(row.ratings_count) || 0,
        reviewsCount: Number(row.reviews_count) || 0,
        histogram: row.rating_histogram || null,
        positiveRatings: Number(row.positive_ratings) || 0,
        negativeRatings: Number(row.negative_ratings) || 0,
        positiveShare: row.positive_share == null ? null : Number(row.positive_share),
        negativeShare: row.negative_share == null ? null : Number(row.negative_share),
        atlasMarketScore: row.atlas_market_score == null ? null : Number(row.atlas_market_score),
        performanceConfidence: row.performance_confidence || "none",
        isPaid: row.is_paid === true,
        price: row.price == null ? null : Number(row.price),
        currency: row.currency || null,
        priceText: row.price_text || null,
        evidence: row.evidence || {},
        previousState: row.previous_release_state || null
      };
    });

  const paidCountryCount = results.filter(row => row.isPaid).length;

  const changes = results
    .filter(row => row.previousState && row.previousState !== row.state)
    .map(row => ({
      countryCode: row.countryCode,
      countryName: row.countryName,
      from: row.previousState,
      to: row.state
    }));

  for (const row of results) {
    delete row.previousState;
  }

  return {
    scan: {
      id: Number(first.scan_id),
      packageName: first.package_name,
      appTitle: first.app_title || null,
      developer: first.developer || null,
      status: first.status,
      startedAt: first.started_at,
      completedAt: first.completed_at,
      counts: visibleCounts,
      isPaid: paidCountryCount > 0,
      paidCountryCount,
      error: first.error_message || null
    },
    previousScan: first.previous_scan_id ? {
      id: Number(first.previous_scan_id),
      completedAt: first.previous_completed_at
    } : null,
    results,
    changes
  };
}

app.get("/api/country-scans/active", (_req, res) => {
  res.set("Cache-Control", "no-store");

  const active = activeCountryScan &&
    ["starting", "running"].includes(activeCountryScan.state)
    ? activeCountryScan
    : null;

  return res.json({ activeScan: active });
});

app.get("/api/country-scans", async (_req, res) => {
  try {
    const { rows: latestRows } = await pool.query(`
      WITH latest AS (
        SELECT DISTINCT ON (package_name)
          id,
          package_name,
          app_title,
          developer,
          status,
          started_at,
          completed_at,
          error_message
        FROM package_country_scans
        WHERE status = 'complete'
        ORDER BY package_name, id DESC
      ),
      totals AS (
        SELECT package_name, COUNT(*)::int AS scan_count
        FROM package_country_scans
        WHERE status = 'complete'
        GROUP BY package_name
      )
      SELECT
        latest.*,
        totals.scan_count,
        COALESCE(atlas_link.competitor_names, ARRAY[]::text[]) AS competitor_names,
        COALESCE(atlas_link.in_atlas, FALSE) AS in_atlas
      FROM latest
      JOIN totals USING (package_name)
      LEFT JOIN LATERAL (
        SELECT
          ARRAY_AGG(DISTINCT c.name ORDER BY c.name)
            FILTER (WHERE c.id IS NOT NULL AND c.name IS NOT NULL) AS competitor_names,
          BOOL_OR(g.id IS NOT NULL) AS in_atlas
        FROM games g
        LEFT JOIN account_games ag ON ag.game_id = g.id
        LEFT JOIN accounts a ON a.id = ag.account_id
        LEFT JOIN competitors c ON c.id = a.competitor_id
        WHERE g.package_name = latest.package_name
      ) atlas_link ON TRUE
      ORDER BY latest.completed_at DESC NULLS LAST, latest.id DESC
    `);

    if (latestRows.length === 0) {
      res.set("Cache-Control", "no-store");
      return res.json([]);
    }

    const scanIds = latestRows.map(row => Number(row.id));
    const { rows: resultRows } = await pool.query(
      `SELECT scan_id, release_state, is_paid
       FROM package_country_scan_results
       WHERE scan_id = ANY($1::bigint[])
         AND country_code::text = ANY($2::text[])`,
      [scanIds, COUNTRY_CODES]
    );

    const countsByScan = new Map();

    for (const row of resultRows) {
      const scanId = Number(row.scan_id);
      if (!countsByScan.has(scanId)) {
        countsByScan.set(scanId, {
          live: 0,
          pre_register: 0,
          early_access: 0,
          unavailable: 0,
          unknown: 0,
          paidCountries: 0
        });
      }

      const counts = countsByScan.get(scanId);
      if (Object.prototype.hasOwnProperty.call(counts, row.release_state)) {
        counts[row.release_state] += 1;
      } else {
        counts.unknown += 1;
      }
      if (row.is_paid === true) counts.paidCountries += 1;
    }

    const items = latestRows.map(row => {
      const counts = countsByScan.get(Number(row.id)) || {
        live: 0,
        pre_register: 0,
        early_access: 0,
        unavailable: 0,
        unknown: 0,
        paidCountries: 0
      };

      return {
        scanId: Number(row.id),
        packageName: row.package_name,
        appTitle: row.app_title || null,
        developer: row.developer || null,
        completedAt: row.completed_at,
        startedAt: row.started_at,
        scanCount: Number(row.scan_count) || 1,
        totalCountries: ["live", "pre_register", "early_access", "unavailable", "unknown"]
          .reduce((sum, state) => sum + Number(counts[state] || 0), 0),
        isPaid: Number(counts.paidCountries || 0) > 0,
        paidCountryCount: Number(counts.paidCountries || 0),
        inAtlas: row.in_atlas === true,
        competitors: Array.isArray(row.competitor_names)
          ? row.competitor_names.filter(Boolean)
          : [],
        counts: {
          live: counts.live,
          pre_register: counts.pre_register,
          early_access: counts.early_access,
          unavailable: counts.unavailable,
          unknown: counts.unknown
        }
      };
    });

    res.set("Cache-Control", "no-store");
    return res.json(items);
  } catch (error) {
    console.error("Country scan library fetch failed:", error);
    return res.status(500).json({ error: "Unable to load saved country scans." });
  }
});

app.post("/api/country-scans", async (req, res) => {
  if (req.user?.role !== "admin") {
    return res.status(403).json({ error: "Forbidden: Admin access required to run country scans." });
  }
  let packageName;
  try {
    packageName = normalizePackageName(req.body?.packageName);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  if (activeCountryScan && ["starting", "running"].includes(activeCountryScan.state)) {
    return res.status(409).json({
      error: `A country scan is already running for ${activeCountryScan.packageName}.`,
      activeScan: activeCountryScan
    });
  }

  activeCountryScan = {
    scanId: null,
    packageName,
    state: "starting",
    checked: 0,
    total: COUNTRY_CODES.length,
    currentCountry: null,
    currentCountryName: null,
    updatedAt: new Date().toISOString()
  };

  try {
    const game = (await pool.query(
      "SELECT title FROM games WHERE package_name = $1 LIMIT 1",
      [packageName]
    )).rows[0];

    const { rows } = await pool.query(
      `INSERT INTO package_country_scans (package_name, app_title, status)
       VALUES ($1, $2, 'running')
       RETURNING *`,
      [packageName, game?.title || null]
    );

    const scan = rows[0];
    activeCountryScan = {
      scanId: Number(scan.id),
      packageName,
      state: "running",
      checked: 0,
      total: COUNTRY_CODES.length,
      currentCountry: null,
      currentCountryName: null,
      startedAt: scan.started_at,
      updatedAt: new Date().toISOString()
    };

    res.status(202).json(activeCountryScan);

    void runScanWithDatabaseRecovery({ onWait: () => { if (activeCountryScan) activeCountryScan = { ...activeCountryScan, log: "Database unavailable. Saving will resume after reconnect." }; } }, async () => {
      try {
        const countryResult = await scanPackageCountries(packageName, {
          onProgress(progress) {
            if (!activeCountryScan || activeCountryScan.scanId !== Number(scan.id)) return;
            activeCountryScan = {
              ...activeCountryScan,
              ...progress,
              state: "running",
              updatedAt: new Date().toISOString()
            };
          }
        });

        let appTitle = game?.title || null;
        let developer = null;

        const metadataCountry = countryResult.results.find(
          item => item.state === "live" || item.state === "pre_register" || item.state === "early_access"
        )?.countryCode;

        if (metadataCountry) {
          try {
            const appData = await gplay.app({
              appId: packageName,
              country: metadataCountry.toLowerCase()
            });
            appTitle = appData?.title || appTitle;
            developer = appData?.developer || null;
          } catch {}
        }

        await persistCountryScan(pool, scan.id, async client => {
          await client.query("DELETE FROM package_country_scan_results WHERE scan_id = $1", [scan.id]);

          if (countryResult.results.length > 0) {
            const payloadJson = JSON.stringify(countryResult.results.map(item => ({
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
              performance_confidence: item.performanceConfidence || "none",
              is_paid: item.isPaid === true,
              price: item.price ?? null,
              currency: item.currency || null,
              price_text: item.priceText || null,
              evidence: item.evidence || {}
            })));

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

          const paidResult = countryResult.results.find(item => item.isPaid);
          const pricedResult =
            countryResult.results.find(item =>
              item.countryCode === "US" &&
              item.isPaid &&
              (item.priceText || item.price != null)
            ) ||
            countryResult.results.find(item => item.isPaid && (item.priceText || item.price != null));
          const freeEvidence = countryResult.results.some(item => item?.evidence?.metadataFree === true);

          if (game && (paidResult || freeEvidence)) {
            await client.query(
              `UPDATE games
               SET is_paid = $2,
                   price = CASE WHEN $2 THEN COALESCE($3, price) ELSE NULL END,
                   currency = CASE WHEN $2 THEN COALESCE($4, currency) ELSE NULL END,
                   price_text = CASE WHEN $2 THEN COALESCE($5, price_text) ELSE NULL END
               WHERE package_name = $1`,
              [
                packageName,
                Boolean(paidResult),
                pricedResult?.price ?? null,
                pricedResult?.currency || null,
                pricedResult?.priceText || null
              ]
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
          if (game && listingStatus) await restoreVerifiedPlayPackages(client, [packageName], { source: 'country_scan', preregister: listingStatus === 'PRE_REGISTERED' });
        });

        activeCountryScan = {
          scanId: Number(scan.id),
          packageName,
          state: "complete",
          checked: countryResult.total,
          total: countryResult.total,
          currentCountry: null,
          currentCountryName: null,
          counts: countryResult.counts,
          completedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        invalidatePlayOverviewCache();
      } catch (error) {
        console.error("Country availability scan failed:", error);
        try {
          await pool.query(
            `UPDATE package_country_scans
             SET status = 'error', completed_at = now(), error_message = $2
             WHERE id = $1 AND status <> 'complete'`,
            [scan.id, String(error?.message || error).slice(0, 1000)]
          );
        } catch {}

        activeCountryScan = {
          scanId: Number(scan.id),
          packageName,
          state: "error",
          error: String(error?.message || error),
          updatedAt: new Date().toISOString()
        };
        invalidatePlayOverviewCache();
      }
    });
  } catch (error) {
    console.error("Country scan start failed:", error);
    activeCountryScan = null;
    return res.status(500).json({ error: "Unable to start country availability scan." });
  }
});

app.get("/api/country-scans/status/:scanId", async (req, res) => {
  const scanId = Number(req.params.scanId);
  if (!Number.isInteger(scanId) || scanId <= 0) {
    return res.status(400).json({ error: "Invalid country scan ID." });
  }

  if (activeCountryScan && activeCountryScan.scanId === scanId) {
    res.set("Cache-Control", "no-store");
    return res.json(activeCountryScan);
  }

  try {
    const scan = (await pool.query(
      "SELECT * FROM package_country_scans WHERE id = $1 LIMIT 1",
      [scanId]
    )).rows[0];

    if (!scan) return res.status(404).json({ error: "Country scan not found." });

    const serialized = serializeCountryScan(scan);
    const total = Object.values(serialized.counts).reduce((sum, value) => sum + Number(value || 0), 0);
    return res.json({
      scanId: serialized.id,
      packageName: serialized.packageName,
      state: serialized.status,
      checked: serialized.status === "complete" ? total : 0,
      total,
      counts: serialized.counts,
      error: serialized.error,
      completedAt: serialized.completedAt
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.get("/api/country-scans/latest", async (req, res) => {
  let packageName;
  try {
    packageName = normalizePackageName(req.query.packageName);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  try {
    const allowedIds = getAllowedCompetitorIds(req);
    if (allowedIds) {
      const accessCheck = await pool.query(
        `SELECT 1
         FROM games g
         LEFT JOIN account_games ag ON ag.game_id = g.id
         LEFT JOIN accounts a ON a.id = ag.account_id
         LEFT JOIN play_list_publishers plp ON plp.publisher_id = ag.account_id
         LEFT JOIN play_lists pl ON pl.id = plp.list_id
         WHERE LOWER(g.package_name) = LOWER($1)
           AND (a.competitor_id = ANY($2::int[]) OR pl.competitor_id = ANY($2::int[]))
         LIMIT 1`,
        [packageName, allowedIds]
      );
      if (accessCheck.rows.length === 0) {
        return res.status(403).json({ error: "Forbidden: Game is outside your permitted competitors." });
      }
    }

    const payload = await getCountryScanPayload(packageName);
    if (!payload) {
      return res.status(404).json({ error: "No completed country scan has been saved for this package." });
    }
    res.set("Cache-Control", "no-store");
    return res.json(payload);
  } catch (error) {
    console.error("Country scan fetch failed:", error);
    return res.status(500).json({ error: "Unable to load country scan." });
  }
});

app.get("/api/suspended-games", async (req, res) => {
  try {
    const allowedIds = getAllowedCompetitorIds(req);
    const { rows } = await pool.query(
      `SELECT
         gs.id AS suspension_id,
         gs.game_id,
         gs.package_name,
         gs.app_title,
         gs.publisher_name,
         gs.publisher_url,
         gs.game_snapshot,
         gs.country_snapshot,
         gs.note,
         gs.marked_by,
         gs.suspended_at
       FROM game_suspensions gs
       WHERE gs.restored_at IS NULL
         AND (
           $1::int[] IS NULL
           OR EXISTS (
             SELECT 1
             FROM games g
             JOIN account_games ag ON ag.game_id = g.id
             LEFT JOIN accounts a ON a.id = ag.account_id
             LEFT JOIN play_list_publishers plp ON plp.publisher_id = ag.account_id
             LEFT JOIN play_lists pl ON pl.id = plp.list_id
             WHERE (g.id = gs.game_id OR LOWER(g.package_name) = LOWER(gs.package_name))
               AND (a.competitor_id = ANY($1::int[]) OR pl.competitor_id = ANY($1::int[]))
           )
         )
       ORDER BY gs.suspended_at DESC, gs.id DESC`,
      [allowedIds]
    );

    res.set("Cache-Control", "no-store");
    return res.json(rows.map(row => ({
      suspensionId: Number(row.suspension_id),
      gameId: row.game_id == null ? null : Number(row.game_id),
      packageName: row.package_name,
      appTitle: row.app_title,
      publisherName: row.publisher_name || null,
      publisherUrl: row.publisher_url || null,
      game: row.game_snapshot || {},
      countryScan: row.country_snapshot || null,
      note: row.note || null,
      markedBy: row.marked_by || null,
      suspendedAt: row.suspended_at
    })));
  } catch (error) {
    console.error("Suspended games fetch failed:", error);
    return res.status(500).json({ error: "Unable to load suspended games." });
  }
});

app.patch("/api/games/:id/suspended", async (req, res) => {
  const gameId = Number(req.params.id);
  const suspended = req.body?.suspended === true;
  const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 1000) : null;

  if (!Number.isInteger(gameId) || gameId <= 0) {
    return res.status(400).json({ error: "Invalid game ID." });
  }

  try {
    const { rows } = await pool.query(`
      SELECT
        g.*,
        (
          SELECT a.publisher_name
          FROM account_games ag
          JOIN accounts a ON a.id = ag.account_id
          WHERE ag.game_id = g.id
          ORDER BY a.id ASC
          LIMIT 1
        ) AS publisher_name
      FROM games g
      WHERE g.id = $1
      LIMIT 1
    `, [gameId]);

    if (rows.length === 0) {
      return res.status(404).json({ error: "Game not found." });
    }

    const game = rows[0];

    if (suspended) {
      if (game.is_suspended) {
        return res.json({ status: "success", suspended: true, alreadySuspended: true });
      }

      let countrySnapshot = null;
      try {
        countrySnapshot = await getCountryScanPayload(game.package_name);
      } catch (error) {
        console.warn("Could not snapshot country scan while suspending game:", error.message);
      }

      let publisherName = game.publisher_name || "Unknown Publisher";
      let developerId = game.developer_id || null;
      let publisherUrl = game.developer_url || null;
      let isPaid = game.is_paid === true;
      let price = game.price == null ? null : Number(game.price);
      let currency = game.currency || null;
      let priceText = game.price_text || null;

      if (!publisherUrl || !developerId || (price == null && !priceText)) {
        try {
          const appData = await gplay.app({ appId: game.package_name, country: "us", lang: "en" });
          publisherName = appData?.developer || publisherName;
          developerId = appData?.developerId ? String(appData.developerId) : developerId;
          publisherUrl = developerId
            ? `https://play.google.com/store/apps/dev?id=${encodeURIComponent(developerId)}`
            : publisherUrl;

          const metadataPrice = Number(appData?.price);
          const metadataPaid =
            appData?.free === false &&
            Number.isFinite(metadataPrice) &&
            metadataPrice > 0;

          if (metadataPaid) {
            isPaid = true;
            price = metadataPrice;
            currency = appData?.currency || currency;
            priceText = appData?.priceText || priceText;
          }

          await pool.query(
            `UPDATE games
             SET developer_id = COALESCE($2, developer_id),
                 developer_url = COALESCE($3, developer_url),
                 is_paid = CASE WHEN $4 THEN TRUE ELSE is_paid END,
                 price = CASE WHEN $4 THEN COALESCE($5, price) ELSE price END,
                 currency = CASE WHEN $4 THEN COALESCE($6, currency) ELSE currency END,
                 price_text = CASE WHEN $4 THEN COALESCE($7, price_text) ELSE price_text END
             WHERE id = $1`,
            [game.id, developerId, publisherUrl, metadataPaid, price, currency, priceText]
          );
        } catch {}
      }

      publisherUrl = publisherUrl ||
        `https://play.google.com/store/search?q=${encodeURIComponent(publisherName)}&c=apps`;

      const gameSnapshot = {
        id: Number(game.id),
        package_name: game.package_name,
        title: game.title,
        category: game.category,
        rating: game.rating,
        ratings_count: game.ratings_count,
        icon: game.icon,
        screenshots: game.screenshots,
        description: game.description,
        installs: game.installs,
        min_installs: game.min_installs,
        released: game.released,
        last_updated_date: game.last_updated_date || null,
        updated: game.updated,
        similar_apps: game.similar_apps,
        ad_count: game.ad_count,
        header_image: game.header_image,
        video: game.video,
        video_image: game.video_image,
        developer_id: developerId,
        developer_url: publisherUrl,
        publisher_name: publisherName,
        is_paid: isPaid,
        price,
        currency,
        price_text: priceText
      };

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO game_suspensions
             (
               game_id, package_name, app_title, publisher_name, publisher_url,
               game_snapshot, country_snapshot, note, marked_by
             )
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)`,
          [
            game.id,
            game.package_name,
            game.title || game.package_name,
            publisherName,
            publisherUrl,
            JSON.stringify(gameSnapshot),
            countrySnapshot ? JSON.stringify(countrySnapshot) : null,
            note,
            req.user?.username || null
          ]
        );

        await client.query(
          "UPDATE games SET is_suspended = TRUE, suspended_at = now() WHERE id = $1",
          [game.id]
        );
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch {}
        throw error;
      } finally {
        client.release();
      }

      return res.json({
        status: "success",
        suspended: true,
        packageName: game.package_name,
        title: game.title
      });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE games SET is_suspended = FALSE, suspended_at = NULL WHERE id = $1",
        [game.id]
      );
      await client.query(
        `UPDATE game_suspensions
         SET restored_at = now(), restored_by = $2
         WHERE id = (
           SELECT id
           FROM game_suspensions
           WHERE package_name = $1 AND restored_at IS NULL
           ORDER BY suspended_at DESC, id DESC
           LIMIT 1
         )`,
        [game.package_name, req.user?.username || null]
      );
      await client.query("COMMIT");
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch {}
      throw error;
    } finally {
      client.release();
    }

    return res.json({
      status: "success",
      suspended: false,
      packageName: game.package_name,
      title: game.title
    });
  } catch (error) {
    console.error("Game suspension update failed:", error);
    return res.status(500).json({ error: "Unable to update game suspension state." });
  }
});

app.get("/api/stats", async (req, res) => {
  try {
    const allowedIds = getAllowedCompetitorIds(req);
    if (allowedIds) {
      const [compRes, accRes, gamesRes] = await Promise.all([
        pool.query("SELECT COUNT(*) FROM competitors WHERE id = ANY($1::int[])", [allowedIds]),
        pool.query("SELECT COUNT(*) FROM accounts WHERE competitor_id = ANY($1::int[])", [allowedIds]),
        pool.query(
          `SELECT COUNT(DISTINCT ag.game_id)
           FROM account_games ag
           JOIN accounts a ON a.id = ag.account_id
           WHERE a.competitor_id = ANY($1::int[])`,
          [allowedIds]
        )
      ]);
      return res.json({
        competitors: Number(compRes.rows[0].count),
        accounts: Number(accRes.rows[0].count),
        games: Number(gamesRes.rows[0].count)
      });
    }
    const competitors = (await pool.query("SELECT COUNT(*) FROM competitors")).rows[0].count;
    const accounts = (await pool.query("SELECT COUNT(*) FROM accounts")).rows[0].count;
    const games = (await pool.query("SELECT COUNT(*) FROM games")).rows[0].count;
    res.json({ competitors: Number(competitors), accounts: Number(accounts), games: Number(games) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/api/settings", async (_req, res) => {
  try {
    const { rows } = await pool.query("SELECT * FROM settings");
    const config = {};
    rows.forEach(r => { config[r.key] = r.value; });
    res.json(config);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/api/settings", async (req, res) => {
  try {
    const updates = req.body;
    for (const [k, v] of Object.entries(updates)) {
      await pool.query("INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [k, String(v)]);
    }
    res.json({ status: "success", settings: updates });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/api/reset", async (_req, res) => {
  try {
    await pool.query("TRUNCATE account_games, games, accounts, ad_history, competitor_history CASCADE");
    await pool.query("DELETE FROM competitors WHERE ads_id IS NULL OR name = ads_id");
    res.json({ status: "success" });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/api/trending", async (req, res) => {
  try { 
    const allowedIds = getAllowedCompetitorIds(req);
    const { rows } = await pool.query(`
      SELECT g.*, a.publisher_name, c.id AS competitor_id, c.name AS competitor_name,
             creative_meta.latest_creative_seen,
             creative_meta.total_creatives,
             CASE
               WHEN g.card_status IN ('open', 'active') THEN 'open'
               WHEN g.card_status = 'closed' THEN 'closed'
               ELSE 'unscanned'
             END AS card_status,
             COALESCE(
               (SELECT json_agg(
                  json_build_object(
                    'date', h.snapshot_date::text,
                    'realInstalls', h.real_installs,
                    'dailyDelta', h.daily_delta
                  ) ORDER BY h.snapshot_date ASC
                )
                FROM (
                  SELECT snapshot_date, real_installs, daily_delta
                  FROM app_install_history
                  WHERE package_name = g.package_name
                  ORDER BY snapshot_date DESC
                  LIMIT 14
                ) h),
               '[]'::json
             ) AS install_history
      FROM games g
      LEFT JOIN account_games ag ON g.id = ag.game_id
      LEFT JOIN accounts a ON ag.account_id = a.id
      LEFT JOIN competitors c ON a.competitor_id = c.id
      LEFT JOIN LATERAL (
        SELECT MAX(ac.last_seen_at) AS latest_creative_seen,
               COUNT(*)::int AS total_creatives
        FROM ad_creatives ac
        WHERE ac.package_name = g.package_name OR ac.game_id = g.id
      ) creative_meta ON TRUE
      WHERE ($1::int[] IS NULL OR c.id = ANY($1::int[]))
      ORDER BY g.ad_count DESC
    `, [allowedIds]);
    res.json(rows);
  } catch { res.status(500).json({ error: "Fail" }); }
});

app.get("/api/competitor-history", async (req, res) => {
  try { 
    const allowedIds = getAllowedCompetitorIds(req);
    const { rows } = await pool.query(
      `SELECT ch.*, c.name
       FROM competitor_history ch
       JOIN competitors c ON ch.competitor_id = c.id
       WHERE ($1::int[] IS NULL OR ch.competitor_id = ANY($1::int[]))
       ORDER BY ch.scan_date ASC`,
      [allowedIds]
    );
    res.json(rows);
  } catch { res.status(500).json({ error: "Fail" }); }
});

app.post("/api/dev/recalc-history", async (_req, res) => {
  try {
    const { rows: comps } = await pool.query("SELECT id FROM competitors");
    for (const c of comps) {
      const realCountRes = await pool.query(
        `SELECT COUNT(DISTINCT ag.game_id) as count 
         FROM account_games ag 
         JOIN accounts a ON ag.account_id = a.id 
         WHERE a.competitor_id = $1`, 
        [c.id]
      );
      const realGames = parseInt(realCountRes.rows[0]?.count || 0, 10);
      
      await pool.query(
        `INSERT INTO competitor_history (competitor_id, total_ads, scan_date) 
         VALUES ($1, $2, CURRENT_DATE) 
         ON CONFLICT (competitor_id, scan_date) 
         DO UPDATE SET total_ads = $2`, 
        [c.id, realGames]
      );
    }
    res.json({ success: true, message: "History synced with true game counts." });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/emails", async (_req, res) => { try { res.json((await pool.query("SELECT * FROM email_lists ORDER BY id DESC")).rows); } catch { res.status(500).json({ error: "Fail" }); } });
app.post("/api/emails", async (req, res) => { try { await pool.query("INSERT INTO email_lists (name, emails) VALUES ($1, $2)", [req.body.name, JSON.stringify(req.body.emails)]); res.json({ status: "success" }); } catch { res.status(500).json({ error: "Fail" }); } });
app.delete("/api/emails/:id", async (req, res) => { try { await pool.query("DELETE FROM email_lists WHERE id = $1", [req.params.id]); res.json({ status: "success" }); } catch { res.status(500).json({ error: "Fail" }); } });

app.get("/api/lists", async (req,res) => {
  try {
    const ids=getAllowedCompetitorIds(req);
    const {rows}=await pool.query("SELECT * FROM target_lists ORDER BY created_at DESC");
    let lists=rows.map(list=>({...list,targets:Array.isArray(list.targets)?list.targets:JSON.parse(list.targets)}));
    if(ids!==null){
      const permitted=await pool.query("SELECT name,ads_id FROM competitors WHERE id=ANY($1::int[])",[ids]);
      const names=new Set(permitted.rows.flatMap(c=>[c.name,c.ads_id]).filter(Boolean).map(v=>String(v).trim().toLowerCase()));
      lists=lists.map(l=>({...l,targets:l.targets.filter(t=>names.has(String(t).trim().toLowerCase()))})).filter(l=>l.targets.length);
    }
    res.json(lists);
  } catch {res.status(500).json({error:'Failed to load target lists.'});}
});
app.post("/api/lists", async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    const rawTargets = Array.isArray(req.body?.targets) ? req.body.targets : [];
    const seen = new Set();
    const targets = [];
    for (const item of rawTargets) {
      const clean = String(item || "").trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(clean);
    }
    if (!name || targets.length === 0) {
      return res.status(400).json({ error: "List name and at least one target are required." });
    }
    const result = await pool.query("INSERT INTO target_lists (name, targets) VALUES ($1, $2) RETURNING id", [name, JSON.stringify(targets)]);
    res.json({ id: result.rows[0].id, name, targets, is_active: 1 });
  } catch { res.status(500).json({ error: "Fail" }); }
});
app.patch("/api/lists/:id/toggle", async (req, res) => { try { await pool.query("UPDATE target_lists SET is_active = $1 WHERE id = $2", [req.body.is_active ? 1 : 0, req.params.id]); res.json({ status: "success" }); } catch { res.status(500).json({ error: "Fail" }); } });
app.delete("/api/lists/:id", async (req, res) => { try { await pool.query("DELETE FROM target_lists WHERE id = $1", [req.params.id]); res.json({ status: "success" }); } catch { res.status(500).json({ error: "Fail" }); } });

app.get("/api/saved-competitors", async (req, res) => {
  try {
    const allowedIds = getAllowedCompetitorIds(req);
    const { rows } = await pool.query(
      "SELECT * FROM competitors WHERE ads_id IS NOT NULL AND name != ads_id AND ($1::int[] IS NULL OR id = ANY($1::int[])) ORDER BY id DESC",
      [allowedIds]
    );
    res.json(rows);
  } catch { res.status(500).json({ error: "Fail" }); }
});

app.delete("/api/saved-competitors/:id", async (req, res) => {
  try {
    const { rows: accounts } = await pool.query("SELECT id FROM accounts WHERE competitor_id = $1", [req.params.id]);
    for (const acc of accounts) { await pool.query("DELETE FROM account_games WHERE account_id = $1", [acc.id]); }
    await pool.query("DELETE FROM accounts WHERE competitor_id = $1", [req.params.id]);
    await pool.query("DELETE FROM competitors WHERE id = $1", [req.params.id]);
    res.json({ status: "success" });
  } catch { res.status(500).json({ error: "Fail" }); }
});

app.delete("/api/competitors/:id/data", async (req, res) => {
  try {
    const compId = req.params.id;
    await pool.query("DELETE FROM competitor_history WHERE competitor_id = $1", [compId]);
    await pool.query("DELETE FROM account_games WHERE account_id IN (SELECT id FROM accounts WHERE competitor_id = $1)", [compId]);
    await pool.query("DELETE FROM accounts WHERE competitor_id = $1", [compId]);
    await pool.query("DELETE FROM competitors WHERE id = $1", [compId]);
    await pool.query("DELETE FROM games WHERE id NOT IN (SELECT game_id FROM account_games)");
    res.json({ status: "success" });
  } catch (err) {
    console.error("Delete Competitor Error:", err);
    res.status(500).json({ error: "Failed to delete competitor data" });
  }
});

app.delete("/api/publishers/:id/data", async (req, res) => {
  try {
    const pubId = req.params.id;
    await pool.query("DELETE FROM account_games WHERE account_id = $1", [pubId]);
    await pool.query("DELETE FROM accounts WHERE id = $1", [pubId]);
    await pool.query("DELETE FROM games WHERE id NOT IN (SELECT game_id FROM account_games)");
    res.json({ status: "success" });
  } catch (err) {
    console.error("Delete Publisher Error:", err);
    res.status(500).json({ error: "Failed to delete publisher data" });
  }
});

app.delete("/api/games/:id/data", async (req, res) => {
  if (isScanRunning) {
    return res.status(409).json({
      error: "Wait for the active scan to finish before deleting a game."
    });
  }

  const gameId = Number(req.params.id);
  if (!Number.isInteger(gameId) || gameId <= 0) {
    return res.status(400).json({ error: "Invalid game ID." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      "SELECT id, package_name, title FROM games WHERE id = $1 FOR UPDATE",
      [gameId]
    );

    if (rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Game not found." });
    }

    const game = rows[0];

    await client.query("DELETE FROM account_games WHERE game_id = $1", [gameId]);
    await client.query("DELETE FROM ad_history WHERE game_id = $1", [gameId]);
    await client.query("DELETE FROM games WHERE id = $1", [gameId]);

    await client.query("COMMIT");

    const packageName = game.package_name;
    if (packageName) {
      const nextAdCounts = { ...(scanStatus.adCounts || {}) };
      delete nextAdCounts[packageName];

      const nextAdCountsByCompetitor = {};
      for (const [competitorId, counts] of Object.entries(scanStatus.adCountsByCompetitor || {})) {
        const nextCounts = { ...(counts || {}) };
        delete nextCounts[packageName];
        if (Object.keys(nextCounts).length > 0) {
          nextAdCountsByCompetitor[competitorId] = nextCounts;
        }
      }

      updateScanStatus({
        packages: Array.isArray(scanStatus.packages)
          ? scanStatus.packages.filter(pkg => pkg !== packageName)
          : [],
        adCounts: nextAdCounts,
        adCountsByCompetitor: nextAdCountsByCompetitor
      });
    }

    res.json({
      status: "success",
      id: game.id,
      package_name: game.package_name,
      title: game.title
    });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("Delete Game Error:", err);
    res.status(500).json({ error: "Failed to delete game data" });
  } finally {
    client.release();
  }
});

app.post("/api/scan", async (req, res) => {
  const { searchQuery, scanType, targetId, targetCountry, limit, sendReport, emailListId, reportEmail } = req.body;
  const customReportEmail = typeof reportEmail === "string" ? reportEmail.trim() : "";

  if (sendReport === true && customReportEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customReportEmail)) {
    return res.status(400).json({ error: "Invalid report email address." });
  }
  
  app.locals.isAdsScanRunning = () => Boolean(isScanRunning);

  if (isScanRunning) {
    return res.status(409).json({ error: "A scan is already active. Please wait." });
  }
  if (typeof app.locals?.isPlayBulkScanRunning === "function" && app.locals.isPlayBulkScanRunning()) {
    return res.status(409).json({
      error: "A Play Store bulk scan is currently running. Wait for it to finish before starting an Ads Transparency scan to avoid Google rate limits."
    });
  }

  activeScanCancelled = false;
  isScanRunning = true;
  beginScanStatus(limit);

  res.json({
    status: "initiated",
    message: "Scan running in background.",
    scanId: scanStatus.scanId
  });

  void runScanWithDatabaseRecovery({ isCancelled: () => activeScanCancelled, onWait: () => updateScanStatus({ log: "Database unavailable. Waiting to resume scan…" }), onResume: () => updateScanStatus({ log: "Database connection restored. Resuming scan." }) }, async () => {
    try {
      let targets = []; 
      if (scanType === "list") {
        const list = (await pool.query("SELECT targets FROM target_lists WHERE id = $1", [targetId])).rows[0];
        if (list) targets = JSON.parse(list.targets).map(t => ({ query: t, name: t, adsId: t.startsWith("AR") ? t : null }));
      } else if (scanType === "competitor") {
        const comp = (await pool.query("SELECT name, ads_id FROM competitors WHERE id = $1", [targetId])).rows[0];
        if (comp) targets = [{ query: comp.ads_id || comp.name, name: comp.name, adsId: comp.ads_id }];
      } else {
        targets = [{ query: searchQuery, name: searchQuery, adsId: searchQuery.startsWith("AR") ? searchQuery : null }];
      }

      if (targets.length > 1) {
        const seenTargets = new Set();
        targets = targets.filter((t) => {
          const key = String(t.adsId || t.query || "").trim().toLowerCase();
          if (!key || seenTargets.has(key)) return false;
          seenTargets.add(key);
          return true;
        });
      }

      if (targets.length === 0) {
        isScanRunning = false;
        updateScanStatus({
          state: "error",
          running: false,
          isError: true,
          fatalError: true,
          finishedAt: new Date().toISOString(),
          timeRemaining: "00:00",
          log: "No scan targets specified."
        });
        return;
      }

      updateScanStatus({
        state: "running",
        totalTargets: targets.length,
        targetIndex: 1
      });

      const fixUrl = (url) => url && url.startsWith("//") ? "https:" + url : url;
      let allResults = [];
      let isolatedScanData = []; 
      const interceptedPackageSet = new Set();
      let lastResolvedCompetitorId = null;

      for (let tIndex = 0; tIndex < targets.length; tIndex++) {
        if (activeScanCancelled) break;
        
        const targetQuery = targets[tIndex].query;
        let targetAdsId = normalizeAdsId(targets[tIndex].adsId);
        let targetDisplayName = String(targets[tIndex].name || "").trim();

        let compQuery = null;
        if (targetAdsId) {
          compQuery = (await pool.query(
            `SELECT id, name, ads_id FROM competitors
             WHERE LOWER(TRIM(ads_id)) = LOWER(TRIM($1))
             ORDER BY CASE WHEN name IS NOT NULL AND LOWER(TRIM(name)) <> LOWER(TRIM(ads_id)) AND name NOT ILIKE 'Unsaved (%' THEN 0 ELSE 1 END, id DESC
             LIMIT 1`,
            [targetAdsId]
          )).rows[0];
        } else {
          compQuery = (await pool.query(
            "SELECT id, name, ads_id FROM competitors WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) ORDER BY id DESC LIMIT 1",
            [targetDisplayName]
          )).rows[0];
        }

        if (compQuery && !isPlaceholderCompetitorName(compQuery.name, compQuery.ads_id || targetAdsId)) {
          targetDisplayName = compQuery.name;
        } else if (targetAdsId) {
          let resolvedListName = null;
          try {
            const plRes = await pool.query(
              `SELECT name FROM play_lists
               WHERE ads_id IS NOT NULL AND LOWER(TRIM(ads_id)) = LOWER(TRIM($1))
               ORDER BY id ASC LIMIT 1`,
              [targetAdsId]
            );
            const candidate = String(plRes.rows[0]?.name || "").trim();
            if (candidate && !isPlaceholderCompetitorName(candidate, targetAdsId)) {
              resolvedListName = candidate;
            }
          } catch (_) {}
          targetDisplayName = resolvedListName || `Unsaved (${targetAdsId})`;
        }

        let competitorId;
        if (!compQuery) {
          const resComp = await pool.query("INSERT INTO competitors (name, ads_id, country) VALUES ($1, $2, $3) RETURNING id", [targetDisplayName, targetAdsId, targetCountry]);
          competitorId = resComp.rows[0].id;
        } else {
          competitorId = compQuery.id;
          if (
            isPlaceholderCompetitorName(compQuery.name, compQuery.ads_id || targetAdsId) &&
            !isPlaceholderCompetitorName(targetDisplayName, targetAdsId)
          ) {
            await pool.query("UPDATE competitors SET name = $1 WHERE id = $2", [targetDisplayName, competitorId]);
          }
        }

        lastResolvedCompetitorId = competitorId;
        const desiredUniqueGames = Math.max(1, Number(limit) || 20);

        updateScanStatus({
          state: "running",
          running: true,
          target: targetDisplayName,
          targetIndex: tIndex + 1,
          totalTargets: targets.length,
          currentAd: 0,
          totalAds: resolveMaxAdsToInspect(),
          targetUniqueGames: desiredUniqueGames,
          uniqueGamesFound: 0,
          adsInspected: 0,
          discoveredCreatives: 0,
          duplicateAds: 0,
          adsWithoutPackages: 0,
          maxAdsToInspect: resolveMaxAdsToInspect(),
          scanStopReason: null,
          timeRemaining: "Calculating...",
          log: `Starting target ${tIndex + 1}/${targets.length}: ${targetDisplayName} (Target: ${desiredUniqueGames} unique games)`
        });

        const scanResults = await scanCompetitor(
          targetQuery, 
          targetCountry, 
          desiredUniqueGames, 
          (progressData) => {
            updateScanStatus({
              ...progressData,
              running: true,
              target: targetDisplayName,
              targetIndex: tIndex + 1,
              totalTargets: targets.length
            });
          }, 
          async () => {},
          () => activeScanCancelled
        );

        // Abort keeps everything collected so far: fall through and ingest it.

        // Normalize return shape and validate Android package IDs
        const rawList = Array.isArray(scanResults)
          ? scanResults
          : Array.isArray(scanResults?.results)
            ? scanResults.results
            : Array.isArray(scanResults?.packages)
              ? scanResults.packages
              : [];

        const results = rawList
          .map((entry, idx) => {
            if (typeof entry === "string") {
              return { package: entry.trim().toLowerCase(), creativeId: `auto_${Date.now()}_${idx}` };
            }
            const pkg = entry?.package || entry?.packageName || entry?.appId || "";
            const creativeId = entry?.creativeId || entry?.adId || entry?.id || `auto_${Date.now()}_${idx}`;
            return {
              ...entry,
              package: String(pkg).trim().toLowerCase(),
              creativeId: String(creativeId)
            };
          })
          .filter(entry => isAcceptedPackage(entry.package));

        // Early exit: Target produced 0 Play Store packages/ads
        if (!results || results.length === 0) {
          console.log(`⚠️ [SCAN] No valid Play Store packages found for target: "${targetDisplayName}". Skipping downstream sync.`);
          const stopReason = scanStatus.scanStopReason;
          const emptyScanMessage = stopReason === "no_matching_advertiser"
            ? `> No registered advertiser matching "${targetDisplayName}" was found.`
            : stopReason === "discovery_error"
              ? `> Discovery encountered network errors for "${targetDisplayName}". Results may be incomplete; retry the scan.`
              : stopReason === "scan_error" || stopReason === "blocked"
                ? `> Scan could not complete for "${targetDisplayName}". Check the scan log and retry later.`
                : `> No valid mobile game packages were found for "${targetDisplayName}".`;
          updateScanStatus({
            target: targetDisplayName,
            targetIndex: tIndex + 1,
            totalTargets: targets.length,
            currentAd: scanStatus.adsInspected || 0,
            totalAds: scanStatus.maxAdsToInspect || 500,
            log: emptyScanMessage
          });
          continue;
        }

        const creativeIdsByPackage = {};
        for (const entry of results) {
          const pkg = entry.package;
          interceptedPackageSet.add(pkg);
          if (!creativeIdsByPackage[pkg]) creativeIdsByPackage[pkg] = new Set();
          creativeIdsByPackage[pkg].add(entry.creativeId);
        }

        const currentScanAdCounts = {};
        for (const [pkg, idsSet] of Object.entries(creativeIdsByPackage)) {
          currentScanAdCounts[pkg] = idsSet.size;
        }

        const mergedAdCounts = { ...(scanStatus.adCounts || {}) };
        for (const [pkg, count] of Object.entries(currentScanAdCounts)) {
          mergedAdCounts[pkg] = Math.max(Number(mergedAdCounts[pkg]) || 0, Number(count) || 0);
        }

        const mergedAdCountsByCompetitor = {
          ...(scanStatus.adCountsByCompetitor || {}),
          [String(competitorId)]: { ...currentScanAdCounts }
        };

        const uniqueDiscoveredCount = Object.keys(creativeIdsByPackage).length;

        updateScanStatus({
          target: targetDisplayName,
          targetIndex: tIndex + 1,
          totalTargets: targets.length,
          currentAd: uniqueDiscoveredCount,
          totalAds: desiredUniqueGames,
          uniqueGamesFound: uniqueDiscoveredCount,
          timeRemaining: "00:00",
          adCounts: mergedAdCounts,
          adCountsByCompetitor: mergedAdCountsByCompetitor,
          log: `Ingesting ${uniqueDiscoveredCount} unique games to Atlas database...`
        });

        const packageEntries = Object.entries(creativeIdsByPackage);
        const enrichmentByPackage = new Map();
        let metadataCompleted = 0;

        if (packageEntries.length > 0) {
          try {
            const pkgNames = packageEntries.map(([pkg]) => pkg);
            const { rows: freshRows } = await pool.query(
              `SELECT package_name, title, category, rating, ratings_count, icon, screenshots, description,
                      installs, min_installs, released, updated, similar_apps, header_image, video,
                      video_image, developer_id, developer_name, is_paid, price, currency, price_text,
                      short_description, release_date
               FROM games
               WHERE package_name = ANY($1::text[])
                 AND COALESCE(is_suspended, false) = false
                 AND COALESCE(release_status, 'LIVE') <> 'SUSPENDED'
                 AND NOT EXISTS (
                   SELECT 1 FROM account_games ag JOIN play_publishers p ON p.id = ag.account_id
                   WHERE ag.game_id = games.id AND COALESCE(p.is_suspended_account, false) = true
                 )
                 AND store_scanned_at >= now() - INTERVAL '12 hours'
                 AND title IS NOT NULL AND title <> ''`,
              [pkgNames]
            );
            for (const row of freshRows) {
              const parseJsonArr = (val) => {
                if (Array.isArray(val)) return val;
                if (typeof val === "string" && val.trim()) {
                  try {
                    const parsed = JSON.parse(val);
                    return Array.isArray(parsed) ? parsed : [];
                  } catch {
                    return [];
                  }
                }
                return [];
              };
              enrichmentByPackage.set(row.package_name, {
                appData: {
                  title: row.title,
                  genre: row.category || "Game",
                  score: Number(row.rating) || 0,
                  ratings: Number(row.ratings_count) || 0,
                  icon: row.icon,
                  screenshots: parseJsonArr(row.screenshots),
                  description: row.description || "",
                  installs: row.installs || "0+",
                  minInstalls: Number(row.min_installs) || 0,
                  released: row.released || "Unknown",
                  updated: Number(row.updated) || 0,
                  headerImage: row.header_image || null,
                  video: row.video || null,
                  videoImage: row.video_image || null,
                  developerId: row.developer_id || null,
                  developer: row.developer_name || targetDisplayName,
                  free: !row.is_paid,
                  price: row.price != null ? Number(row.price) : 0,
                  currency: row.currency || null,
                  priceText: row.price_text || (row.is_paid ? "" : "Free"),
                  summary: row.short_description || null,
                  releaseDateIso: row.release_date ? String(row.release_date).slice(0, 10) : null
                },
                similarApps: parseJsonArr(row.similar_apps)
              });
            }
          } catch (cacheErr) {
            console.warn("[Ingestion Cache Lookup Warning]:", cacheErr.message);
          }
        }

        const staleEntries = packageEntries.filter(([pkg]) => !enrichmentByPackage.has(pkg));
        const cachedCount = packageEntries.length - staleEntries.length;

        updateScanStatus({
          log: cachedCount > 0
            ? `Ingesting ${packageEntries.length} Android packages (${cachedCount} fresh in DB, fetching ${staleEntries.length} from Play Store)...`
            : `Ingesting ${packageEntries.length} Android packages; fetching Play Store metadata with bounded concurrency...`
        });

        await mapWithConcurrency(
          staleEntries,
          INGESTION_METADATA_CONCURRENCY,
          async ([pkg]) => {
            // Metadata fetch continues after abort so collected games are saved.
            const enrichment = await fetchPackageEnrichment(pkg, targetDisplayName);
            enrichmentByPackage.set(pkg, enrichment);
            metadataCompleted += 1;
            updateScanStatus({
              log: `Ingesting: Play Store metadata ${metadataCompleted}/${staleEntries.length} packages...`
            });
            return enrichment;
          },
          () => false
        );

        

        const allScanCreativeIds = [
          ...new Set(
            packageEntries.flatMap(([, set]) => [...set]).filter(Boolean)
          )
        ];
        const alreadySeenBeforeScan = new Set();
        if (allScanCreativeIds.length > 0) {
          try {
            const { rows: alreadySeenRows } = await pool.query(
              "SELECT creative_id FROM ad_creatives WHERE creative_id = ANY($1::text[])",
              [allScanCreativeIds]
            );
            for (const row of alreadySeenRows) {
              alreadySeenBeforeScan.add(row.creative_id);
            }
          } catch (e) {
            console.error("ad_creatives lookup failed, counting all as new:", e.message);
          }
        }

        let savedPackages = 0;
        for (const [pkg, creativeIdsSet] of packageEntries) {
          
          updateScanStatus({
            log: `> Saving package ${savedPackages + 1}/${packageEntries.length}: ${pkg}`
          });
          const creativeIds = [...creativeIdsSet];
          const scanAdCount = Math.max(1, creativeIds.length);
          const newAdCount = creativeIds.filter(id => !alreadySeenBeforeScan.has(id)).length;

          const enrichment = enrichmentByPackage.get(pkg) || {};
          const appData = enrichment.appData || createFallbackPlayAppData(pkg, targetDisplayName);

          const pubName = appData.developer || targetDisplayName || "Unknown Publisher";
          const normalizedPub = normalizeAccountName(pubName);
          const developerId = appData.developerId ? String(appData.developerId) : null;
          const developerUrl = developerId
            ? `https://play.google.com/store/apps/dev?id=${encodeURIComponent(developerId)}`
            : `https://play.google.com/store/search?q=${encodeURIComponent(pubName)}&c=apps`;

          const accQuery = (await pool.query(
            `SELECT a.id, a.competitor_id, c.name AS comp_name, c.ads_id AS comp_ads_id
             FROM accounts a
             LEFT JOIN competitors c ON c.id = a.competitor_id
             WHERE a.normalized_name = $1
             ORDER BY CASE WHEN a.competitor_id = $2 THEN 0 ELSE 1 END, a.id ASC
             LIMIT 1`,
            [normalizedPub, competitorId]
          )).rows[0];

          let accountId;
          if (!accQuery) {
            const accRes = await pool.query(
              "INSERT INTO accounts (competitor_id, publisher_name, normalized_name) VALUES ($1, $2, $3) RETURNING id",
              [competitorId, pubName, normalizedPub]
            );
            accountId = accRes.rows[0].id;
          } else {
            accountId = accQuery.id;
            const currentHasRealName = !isPlaceholderCompetitorName(targetDisplayName, targetAdsId);
            const existingIsPlaceholder = accQuery.competitor_id == null ||
              isPlaceholderCompetitorName(accQuery.comp_name, accQuery.comp_ads_id);
            if (
              Number(accQuery.competitor_id) !== Number(competitorId) &&
              existingIsPlaceholder &&
              currentHasRealName
            ) {
              await pool.query("UPDATE accounts SET competitor_id = $2 WHERE id = $1", [accountId, competitorId]);
            }
          }

          const similarApps = (enrichment.similarApps || [])
            .filter(sim => sim && sim.developer !== pubName)
            .slice(0, 6)
            .map(sim => ({
              title: sim.title,
              appId: sim.appId,
              developer: sim.developer,
              icon: fixUrl(sim.icon),
              score: sim.score || 0
            }));

          const insertGame = `
            INSERT INTO games (
              package_name, title, category, rating, ratings_count, icon,
              screenshots, description, installs, min_installs, released,
              updated, similar_apps, ad_count, header_image, video, video_image,
              developer_id, developer_url, is_paid, price, currency, price_text,
              short_description, release_date, last_updated_date, campaign_active, first_campaign_seen_at, last_campaign_seen_at, campaign_source
            )
            VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9,
              $10, $11, $12, $13, $14, $15, $16, $17,
              $18, $19, $20, $21, $22, $23, $24, $25::date, $26::date,
              true, now(), now(), 'transparency_center'
            )
            ON CONFLICT (package_name) DO UPDATE SET
              campaign_active = true,
              first_campaign_seen_at = COALESCE(games.first_campaign_seen_at, now()),
              last_campaign_seen_at = now(),
              campaign_source = 'transparency_center',
              title = EXCLUDED.title,
              category = EXCLUDED.category,
              rating = EXCLUDED.rating,
              ratings_count = EXCLUDED.ratings_count,
              icon = EXCLUDED.icon,
              screenshots = EXCLUDED.screenshots,
              description = CASE
                WHEN EXCLUDED.description IS NULL OR EXCLUDED.description = '' OR EXCLUDED.description = 'Captured directly via ad stream'
                  THEN COALESCE(NULLIF(games.description, ''), EXCLUDED.description)
                ELSE EXCLUDED.description
              END,
              installs = EXCLUDED.installs,
              min_installs = EXCLUDED.min_installs,
              -- Never overwrite a known release date with "Unknown"
              released = CASE
                WHEN EXCLUDED.released IS NULL OR EXCLUDED.released = '' OR EXCLUDED.released = 'Unknown'
                  THEN games.released
                ELSE EXCLUDED.released
              END,
              short_description = COALESCE(NULLIF(EXCLUDED.short_description, ''), games.short_description),
              release_date = COALESCE(EXCLUDED.release_date, games.release_date),
              last_updated_date = COALESCE(EXCLUDED.last_updated_date, games.last_updated_date),
              updated = COALESCE(NULLIF(EXCLUDED.updated, 0), games.updated),
              similar_apps = EXCLUDED.similar_apps,
              ad_count = games.ad_count + EXCLUDED.ad_count,
              header_image = EXCLUDED.header_image,
              video = EXCLUDED.video,
              video_image = EXCLUDED.video_image,
              developer_id = COALESCE(EXCLUDED.developer_id, games.developer_id),
              developer_url = COALESCE(EXCLUDED.developer_url, games.developer_url),
              is_paid = EXCLUDED.is_paid,
              price = EXCLUDED.price,
              currency = EXCLUDED.currency,
              price_text = EXCLUDED.price_text
            RETURNING id
          `;

          const gameRes = await pool.query(insertGame, [
            pkg,
            appData.title,
            appData.genre,
            appData.score || 0,
            appData.ratings || 0,
            fixUrl(appData.icon),
            JSON.stringify((appData.screenshots || []).map(fixUrl)),
            appData.description,
            appData.installs || "0+",
            appData.minInstalls || 0,
            appData.released || "Unknown",
            appData.updated || 0,
            JSON.stringify(similarApps),
            newAdCount,
            fixUrl(appData.headerImage) || null,
            appData.video || null,
            fixUrl(appData.videoImage) || null,
            developerId,
            developerUrl,
            (appData.free === false || (Number(appData.price) > 0) || (Number(appData.originalPrice) > 0) || (/^\s*[$€£¥₹Rs]?\s*0(?:[.,]00?)?\s*[$€£¥₹Rs]?\s*$/i.test(String(appData.priceText || '')))),
            (Number(appData.price) > 0 ? Number(appData.price) : (Number(appData.originalPrice) > 0 ? Number(appData.originalPrice) : ((appData.free === false || /^\s*[$€£¥₹Rs]?\s*0(?:[.,]00?)?\s*[$€£¥₹Rs]?\s*$/i.test(String(appData.priceText || ''))) ? 0 : null))),
            ((appData.free === false || Number(appData.price) > 0 || Number(appData.originalPrice) > 0) ? (appData.currency || 'USD') : null),
            ((appData.free === false || Number(appData.price) > 0 || Number(appData.originalPrice) > 0) ? (appData.priceText || '$0.00 (On Offer)') : 'Free'),
            appData.summary || null,
            appData.releaseDateIso || parseReleaseDateIso(appData.released),
            enrichment.verifiedListing ? (storeUpdateDate({ last_updated_date: appData.lastUpdatedDate }) || storeUpdateDateFromEpoch(appData.updated)) : null
          ]);

          const gameId = gameRes.rows[0].id;

          await pool.query(
            "INSERT INTO account_games (account_id, game_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
            [accountId, gameId]
          );

          // Ads alone may point to delisted apps. Only fresh store evidence
          // can clear suspension and reactivate a previously flagged account.
          if (enrichment.verifiedListing) {
            await restoreVerifiedPlayPackages(pool, [pkg], { source: 'transparency_center', preregister: enrichment.preregister });
          }

          try {
            await pool.query(
              `INSERT INTO ad_creatives (creative_id, game_id, competitor_id, package_name, first_seen_at, last_seen_at)
               SELECT incoming.creative_id, $2, $3, $4, now(), now()
               FROM unnest($1::text[]) AS incoming(creative_id)
               ON CONFLICT (creative_id) DO UPDATE SET
                 last_seen_at = now(),
                 game_id = EXCLUDED.game_id,
                 competitor_id = EXCLUDED.competitor_id,
                 package_name = EXCLUDED.package_name`,
              [creativeIds, gameId, competitorId, pkg]
            );
          } catch (e) {
            console.error("Failed to batch-record ad_creatives rows; falling back to individual writes:", e.message);
            for (const creativeId of creativeIds) {
              try {
                await pool.query(
                  `INSERT INTO ad_creatives (creative_id, game_id, competitor_id, package_name, first_seen_at, last_seen_at)
                   VALUES ($1, $2, $3, $4, now(), now())
                   ON CONFLICT (creative_id) DO UPDATE SET
                     last_seen_at = now(),
                     game_id = EXCLUDED.game_id,
                     competitor_id = EXCLUDED.competitor_id,
                     package_name = EXCLUDED.package_name`,
                  [creativeId, gameId, competitorId, pkg]
                );
              } catch (rowError) {
                console.error("Failed to record ad_creatives row:", creativeId, rowError.message);
              }
            }
          }

          await pool.query(
            `INSERT INTO ad_history (game_id, ad_count, scan_date)
             VALUES ($1, $2, CURRENT_DATE)
             ON CONFLICT (game_id, scan_date)
             DO UPDATE SET ad_count = ad_history.ad_count + EXCLUDED.ad_count`,
            [gameId, newAdCount]
          );

          isolatedScanData.push({
            title: appData.title,
            publisher_name: pubName,
            package_name: pkg,
            icon: fixUrl(appData.icon),
            category: appData.genre || "Game",
            rating: appData.score || 0,
            ratings_count: appData.ratings || 0,
            installs: appData.installs || "0+",
            min_installs: appData.minInstalls || 0,
            released: appData.released || "Unknown",
            updated: appData.updated || 0,
            scan_ads: scanAdCount,
            target_name: targetDisplayName,
            competitor_id: competitorId
          });
          savedPackages += 1;
        }

        if (!activeScanCancelled && packageEntries.length > 0) {
          let telemetryDone = 0;
          await mapWithConcurrency(
            packageEntries,
            INGESTION_METADATA_CONCURRENCY,
            async ([pkg]) => {
              if (activeScanCancelled) return;
              try {
                const prefetchedDs5 = enrichmentByPackage.get(pkg)?.ds5 || null;
                await runWithTimeout(
                  () => runFullTelemetryForPackage(pool, pkg, {
                    prefetchedDs5,
                    allowRemoteSellersFetch: false,
                    skipSuggestionsRpc: true,
                    skipNetworks: true,
                    skipCard: true
                  }),
                  8000,
                  `Play Store telemetry for ${pkg}`
                );
              } catch (telemetryErr) {
                console.warn(`Play telemetry warning for ${pkg}:`, telemetryErr.message);
              } finally {
                telemetryDone += 1;
                updateScanStatus({
                  log: `> Enriching Play Store telemetry ${telemetryDone}/${packageEntries.length}: ${pkg}`
                });
              }
            },
            () => activeScanCancelled
          );
        }

        

        try {
          const compGamesCountRes = await pool.query(
            `SELECT COUNT(DISTINCT ag.game_id) as count 
             FROM account_games ag 
             JOIN accounts a ON ag.account_id = a.id 
             WHERE a.competitor_id = $1`,
            [competitorId]
          );
          const totalGamesForCompetitor = parseInt(compGamesCountRes.rows[0]?.count || 0, 10);

          await pool.query(
            `INSERT INTO competitor_history (competitor_id, total_ads, scan_date) 
             VALUES ($1, $2, CURRENT_DATE) 
             ON CONFLICT (competitor_id, scan_date) 
             DO UPDATE SET total_ads = EXCLUDED.total_ads`, 
            [competitorId, totalGamesForCompetitor]
          );
        } catch (compHistErr) {
          console.warn("Competitor history count warning:", compHistErr.message);
        }

        updateScanStatus({
          log: `Syncing ${Object.keys(creativeIdsByPackage).length} Android packages to Google Sheets (with a 12-second limit per sync)...`
        });

        const sheetSyncResults = await Promise.allSettled([
          runWithTimeout(
            () => pushScanToSheets(pool, targetDisplayName, Object.keys(creativeIdsByPackage)),
            12000,
            "Google Sheets scan sync"
          ),
          runWithTimeout(
            () => syncPublisherLinksToSheets(pool, targetDisplayName, targetAdsId),
            12000,
            "Google Sheets publisher sync"
          )
        ]);
        for (const result of sheetSyncResults) {
          if (result.status === "rejected") {
            console.error("Sheets Sync Error:", result.reason?.message || result.reason);
          }
        }
        updateScanStatus({
          log: sheetSyncResults.some(result => result.status === "rejected")
            ? "Google Sheets sync timed out; Atlas database records were saved."
            : "Google Sheets sync finished."
        });
        
        allResults.push(...results);

        if (tIndex < targets.length - 1 && !activeScanCancelled && INTER_TARGET_DELAY_MS > 0) {
          const pauseMs = INTER_TARGET_DELAY_MS + Math.floor(Math.random() * 2000);
          updateScanStatus({
            log: `Cooling down ${(pauseMs / 1000).toFixed(1)}s before next target (${tIndex + 2}/${targets.length}) to avoid Google rate limits...`
          });
          let remaining = pauseMs;
          while (remaining > 0 && !activeScanCancelled) {
            const step = Math.min(500, remaining);
            await new Promise(resolve => setTimeout(resolve, step));
            remaining -= step;
          }
        }
      } 

      if (activeScanCancelled) {
        if (interceptedPackageSet.size > 0) await syncLegacyAccountsAndCompetitors(pool).catch(error => console.warn('[Ads scan catalogue sync]', error.message));
        invalidateDirectoryCache();
        invalidatePlayOverviewCache();
        isScanRunning = false;
        updateScanStatus({
          state: "cancelled",
          running: false,
          isCancelled: true,
          timeRemaining: "00:00",
          finishedAt: new Date().toISOString(),
          uniqueGamesFound: interceptedPackageSet.size,
          packages: Array.from(interceptedPackageSet),
          competitorId: lastResolvedCompetitorId,
          log: interceptedPackageSet.size > 0
            ? `Scan stopped by user. Saved ${interceptedPackageSet.size} games collected so far into Atlas.`
            : `Process cleanly terminated by user. No games had been collected yet.`
        });
        return;
      }

      if (sendReport === true && isolatedScanData.length > 0) {
        try {
          let recipients = "";

          if (customReportEmail) {
            recipients = customReportEmail;
          } else if (emailListId && emailListId !== "none") {
            const emailRow = (await pool.query("SELECT emails FROM email_lists WHERE id = $1", [emailListId])).rows[0];
            if (emailRow) {
              const savedEmails = JSON.parse(emailRow.emails);
              if (Array.isArray(savedEmails)) recipients = savedEmails.join(", ");
            }
          }

          if (recipients) {
            await generateAndSendReport(recipients, isolatedScanData);
          }
        } catch (err) {
          console.error("Report send error:", err);
        }
      }

      if (interceptedPackageSet.size > 0) {
        updateScanStatus({ log: "Synchronizing recovered games and publisher accounts..." });
        await syncLegacyAccountsAndCompetitors(pool).catch(error => console.warn('[Ads scan catalogue sync]', error.message));
      }
      invalidateDirectoryCache();
      invalidatePlayOverviewCache();
      isScanRunning = false;

      const totalPackages = interceptedPackageSet.size;

      updateScanStatus({
        state: "complete",
        running: false,
        isComplete: true,
        isCancelled: false,
        isError: false,
        fatalError: false,
        target: "Batch Completed",
        uniqueGamesFound: totalPackages,
        currentAd: totalPackages,
        timeRemaining: "00:00",
        packages: Array.from(interceptedPackageSet),
        competitorId: lastResolvedCompetitorId,
        finishedAt: new Date().toISOString(),
        log: totalPackages > 0
          ? `Ingest complete. Synchronized ${totalPackages} unique games (${allResults.length} total creative hits).`
          : `Scan finished. No mobile game ad campaigns found for this target.`
      });

    } catch (error) {
      console.error("Scan Execution Error:", error);
      isScanRunning = false;
      updateScanStatus({
        state: "error",
        running: false,
        isError: true,
        fatalError: true,
        timeRemaining: "00:00",
        finishedAt: new Date().toISOString(),
        log: `Scan failed: ${error.message}`
      });
      invalidatePlayOverviewCache();
    }
  });
});

app.post("/api/competitors", async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const adsId = normalizeAdsId(req.body?.adsId);
  const country = req.body?.country ? String(req.body.country).trim() : null;

  if (!name) {
    return res.status(400).json({ error: "Competitor name is required." });
  }
  if (isPlaceholderCompetitorName(name, adsId)) {
    return res.status(400).json({ error: "Enter a real competitor name." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    if (adsId) {
      const existingByAds = (await client.query(
        `SELECT id, name, ads_id, country
         FROM competitors
         WHERE LOWER(TRIM(ads_id)) = LOWER(TRIM($1))
         ORDER BY id ASC`,
        [adsId]
      )).rows;

      const savedMatch = existingByAds.find(
        (row) => !isPlaceholderCompetitorName(row.name, row.ads_id)
      );
      if (savedMatch) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: `Advertiser ID "${adsId}" is already saved as "${savedMatch.name}". Rename it instead.`
        });
      }

      if (existingByAds.length > 0) {
        const canonical = existingByAds[0];
        await client.query(
          `UPDATE competitors
           SET name = $1, ads_id = $2, country = COALESCE($3, country)
           WHERE id = $4`,
          [name, adsId, country, canonical.id]
        );
        for (let i = 1; i < existingByAds.length; i++) {
          await mergeCompetitorInto(client, existingByAds[i].id, canonical.id, name, adsId);
        }
        await syncCompetitorNameToPlayLists(client, canonical.id, name, adsId);
        await client.query("COMMIT");
        invalidateDirectoryCache();
        invalidatePlayOverviewCache();
        return res.json({ id: canonical.id, name, adsId, merged: true });
      }
    } else {
      const existingByName = (await client.query(
        `SELECT id, name FROM competitors WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1`,
        [name]
      )).rows[0];
      if (existingByName) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: `A competitor named "${existingByName.name}" already exists.`
        });
      }
    }

    const result = await client.query(
      "INSERT INTO competitors (name, ads_id, country) VALUES ($1, $2, $3) RETURNING id",
      [name, adsId, country]
    );
    const createdId = result.rows[0].id;
    await syncCompetitorNameToPlayLists(client, createdId, name, adsId);
    await client.query("COMMIT");
    invalidateDirectoryCache();
    invalidatePlayOverviewCache();
    res.json({ id: createdId, name, adsId });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("Create Competitor Error:", err);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.patch("/api/competitors/:id", async (req, res) => {
  const compId = Number(req.params.id);
  if (!Number.isInteger(compId) || compId <= 0) {
    return res.status(400).json({ error: "Invalid competitor ID." });
  }

  const name = String(req.body?.name || "").trim();
  const hasAdsId = req.body?.adsId !== undefined;
  const nextAdsId = hasAdsId ? normalizeAdsId(req.body.adsId) : undefined;

  if (!name) {
    return res.status(400).json({ error: "Competitor name is required." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const currentRes = await client.query(
      "SELECT id, name, ads_id, country FROM competitors WHERE id = $1 FOR UPDATE",
      [compId]
    );
    if (currentRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Competitor not found." });
    }
    const current = currentRes.rows[0];
    const finalAdsId = hasAdsId ? nextAdsId : normalizeAdsId(current.ads_id);

    if (isPlaceholderCompetitorName(name, finalAdsId)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Enter a real competitor name." });
    }

    if (finalAdsId) {
      const conflicts = (await client.query(
        `SELECT id, name, ads_id
         FROM competitors
         WHERE LOWER(TRIM(ads_id)) = LOWER(TRIM($1))
           AND id <> $2
         ORDER BY id ASC`,
        [finalAdsId, compId]
      )).rows;

      const realConflict = conflicts.find(
        (row) => !isPlaceholderCompetitorName(row.name, row.ads_id)
      );
      if (realConflict) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          error: `Advertiser ID "${finalAdsId}" is already assigned to "${realConflict.name}".`
        });
      }

      for (const placeholderRow of conflicts) {
        await mergeCompetitorInto(client, placeholderRow.id, compId, name, finalAdsId);
      }
    }

    await client.query(
      "UPDATE competitors SET name = $1, ads_id = $2 WHERE id = $3",
      [name, finalAdsId, compId]
    );
    await syncCompetitorNameToPlayLists(client, compId, name, finalAdsId);

    await client.query("COMMIT");
    invalidateDirectoryCache();
    invalidatePlayOverviewCache();
    res.json({ status: "updated", id: compId, name, adsId: finalAdsId });
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    console.error("Update Competitor Error:", err);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.post("/api/accounts", async (req, res) => {
  try {
    const publisherName = String(req.body?.publisherName || "").trim();
    if (!publisherName) {
      return res.status(400).json({ error: "Publisher name is required." });
    }
    const normalizedName = normalizeAccountName(publisherName);
    const existing = (await pool.query(
      `SELECT id, publisher_name
       FROM accounts
       WHERE normalized_name = $1 OR LOWER(TRIM(publisher_name)) = LOWER(TRIM($2))
       LIMIT 1`,
      [normalizedName, publisherName]
    )).rows[0];
    if (existing) {
      return res.status(409).json({
        error: `Publisher account "${existing.publisher_name}" already exists.`
      });
    }
    const result = await pool.query(
      "INSERT INTO accounts (competitor_id, publisher_name, normalized_name) VALUES ($1, $2, $3) RETURNING id",
      [req.body.competitorId || null, publisherName, normalizedName]
    );
    invalidateDirectoryCache();
    res.json({ id: result.rows[0].id });
  } catch (err) {
    console.error("Create Account Error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/games", (_req, res) => { res.json({ status: "ok" }); });

// Concurrent directory fetch route
app.get("/api/competitors", async (req, res) => {
  try {
    const allowedIds = getAllowedCompetitorIds(req);
    const [compRes, accRes, gamesRes] = await Promise.all([
      pool.query(
        "SELECT * FROM competitors WHERE ($1::int[] IS NULL OR id = ANY($1::int[])) ORDER BY id DESC",
        [allowedIds]
      ),
      pool.query(
        "SELECT * FROM accounts WHERE ($1::int[] IS NULL OR competitor_id = ANY($1::int[]))",
        [allowedIds]
      ),
      pool.query(`
        SELECT ag.account_id, g.*,
               creative_meta.latest_creative_seen,
               creative_meta.total_creatives,
               CASE
                 WHEN g.card_status IN ('open', 'active') THEN 'open'
                 WHEN g.card_status = 'closed' THEN 'closed'
                 ELSE 'unscanned'
               END AS card_status,
               COALESCE(
                 (SELECT json_agg(
                    json_build_object(
                      'date', h.snapshot_date::text,
                      'realInstalls', h.real_installs,
                      'dailyDelta', h.daily_delta
                    ) ORDER BY h.snapshot_date ASC
                  )
                  FROM (
                    SELECT snapshot_date, real_installs, daily_delta
                    FROM app_install_history
                    WHERE package_name = g.package_name
                    ORDER BY snapshot_date DESC
                    LIMIT 14
                  ) h),
                 '[]'::json
               ) AS install_history
        FROM account_games ag 
        JOIN games g ON ag.game_id = g.id
        JOIN accounts a ON a.id = ag.account_id
        LEFT JOIN LATERAL (
          SELECT MAX(ac.last_seen_at) AS latest_creative_seen,
                 COUNT(*)::int AS total_creatives
          FROM ad_creatives ac
          WHERE ac.package_name = g.package_name OR ac.game_id = g.id
        ) creative_meta ON TRUE
        WHERE ($1::int[] IS NULL OR a.competitor_id = ANY($1::int[]))
      `, [allowedIds])
    ]);

    const competitors = compRes.rows;
    const accounts = accRes.rows;
    const gameLinks = gamesRes.rows;

    const gamesByAccount = {};
    for (const game of gameLinks) {
      if (!gamesByAccount[game.account_id]) gamesByAccount[game.account_id] = [];
      gamesByAccount[game.account_id].push(game);
    }

    const accountsByCompetitor = {};
    for (const acc of accounts) {
      if (!accountsByCompetitor[acc.competitor_id]) accountsByCompetitor[acc.competitor_id] = [];
      accountsByCompetitor[acc.competitor_id].push({
        ...acc,
        games: gamesByAccount[acc.id] || []
      });
    }

    const tree = competitors.map(comp => ({
      ...comp,
      accounts: accountsByCompetitor[comp.id] || []
    }));

    res.json(tree);
  } catch (err) { 
    console.error("Tree Fetch Error:", err);
    res.status(500).json({ error: "Fail" }); 
  }
});

if (fs.existsSync(frontendDist)) {
  app.get("*", (req, res, next) => {
    if (req.path.toLowerCase().startsWith("/api")) return next();
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.sendFile(path.join(frontendDist, "index.html"));
  });
}

const PORT = process.env.PORT || 3000;

authInitialization
  .then(async () => {
    await Promise.all([
      adCreativesInitialization,
      countryScansInitialization,
      suspensionsInitialization
    ]);
    await initializeExtensions();
    await reconcileCompetitorsByAdsId(pool).catch((err) =>
      console.warn("⚠️ [Reconcile] Startup reconciliation warning:", err.message)
    );
    app.listen(PORT, () => {
      console.log("Atlas backend running on http://localhost:" + PORT);
      pool.startMonitor();
      setTimeout(() => {
        void warmDefaultMarketSummary(pool);
        void warmKeywordCorpusIndex(pool);
      }, 1500);
    });
  })
  .catch(async (error) => {
    console.error("[AUTH] Secure authentication initialization failed:", error.message);
    try { await pool.end(); } catch {}
    process.exit(1);
  });
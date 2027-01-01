const { Pool } = require('pg');
const { createDatabaseTraffic } = require('./DatabaseTraffic');
const { AsyncLocalStorage } = require('node:async_hooks');
const { createDatabaseConfig, isProduction } = require('./Security');

const scanContext = new AsyncLocalStorage();
const backgroundContext = new AsyncLocalStorage();
const runBackgroundDatabaseWork = fn => backgroundContext.run(true, fn);
const NETWORK_CODES = new Set(['ATLAS_DB_UNAVAILABLE','ETIMEDOUT','ECONNREFUSED','ECONNRESET','EPIPE','ENETUNREACH','EHOSTUNREACH','EAI_AGAIN','ENOTFOUND','57P01','57P02','57P03']);
function isConnectivityError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  return NETWORK_CODES.has(code) || /^08/.test(code) ||
    (Array.isArray(error.errors) && error.errors.length > 0 && error.errors.every(isConnectivityError)) ||
    /connection terminated|connection timeout|timeout exceeded when trying to connect|connection ended unexpectedly/i.test(String(error.message || ''));
}
function configurationForMode(config, mode) {
  const url = new URL(config.connectionString);
  url.port = mode === 'session' ? '5432' : '6543';
  return { ...config, connectionString: url.toString() };
}
function poolOptions(config, env = process.env) {
  let shared = false;
  try {
    const url = new URL(config.connectionString);
    shared = url.hostname.endsWith('.pooler.supabase.com') && (!url.port || ['5432','6543'].includes(url.port));
  } catch {}
  const requestedMode = String(env.ATLAS_DB_POOLER_MODE || 'auto').trim().toLowerCase();
  if (!['auto','session','transaction'].includes(requestedMode)) throw new Error('ATLAS_DB_POOLER_MODE must be auto, session or transaction.');
  const preferred = String(env.ATLAS_DB_POOLER_PREFERRED || 'session').trim().toLowerCase();
  if (!['session','transaction'].includes(preferred)) throw new Error('ATLAS_DB_POOLER_PREFERRED must be session or transaction.');
  const requested = Number(env.ATLAS_DB_POOL_MAX || 18);
  const max = Number.isInteger(requested) && requested >= 1 && requested <= 30 ? requested : 18;
  const modes = !shared ? ['direct'] : requestedMode === 'auto' ? [preferred, preferred === 'session' ? 'transaction' : 'session'] : [requestedMode];
  return modes.map(mode => ({
    mode,
    options: {
      ...(mode === 'direct' ? config : configurationForMode(config, mode)),
      max: mode === 'session' ? Math.min(max, 5) : max,
      connectionTimeoutMillis: 8000,
      idleTimeoutMillis: 30000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000
    }
  }));
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// Only waits BEFORE dispatching SQL. Never retries arbitrary SQL or a transaction.
function runScanWithDatabaseRecovery(options, fn) {
  return runBackgroundDatabaseWork(() => scanContext.run({ waitMs: 120000, ...options }, fn));
}
function runWithoutScanRecovery(fn) { return scanContext.exit(fn); }
function createResilientPool(configs, {
  makePool = options => new Pool(options), now = Date.now, sleep = delay,
  logger = console, cooldownMs = 5000
} = {}) {
  let active = null, selecting = null, nextAttempt = 0, closed = false, probing = null, monitor = null;
  let health = { database: 'checking', mode: null, lastVerifiedAt: null, latencyMs: null };
  const draining = new Set();
  const traffic = createDatabaseTraffic({ now });
  // Reserve capacity for interactive requests even when a scan fans out.
  const backgroundLimit = Math.max(1, Math.min(...configs.map(c => c.options.max || 5)) - 2);
  let backgroundCount = 0;
  const backgroundQueue = [];
  function drainBackground() {
    while (backgroundQueue.length && backgroundCount < backgroundLimit) {
      const waiter = backgroundQueue.shift();
      if (closed) { waiter.reject(new Error('Database pool is closed.')); continue; }
      backgroundCount++;
      waiter.resolve();
    }
  }
  async function backgroundLease() {
    if (closed) throw new Error('Database pool is closed.');
    await new Promise((resolve, reject) => { backgroundQueue.push({resolve,reject}); drainBackground(); });
    let released = false;
    return () => { if (!released) { released = true; backgroundCount--; drainBackground(); } };
  }
  function busy() {
    return Boolean(active && (active.pool.waitingCount > 0 || (active.pool.totalCount >= active.options.max && active.pool.idleCount === 0)));
  }
  function snapshot() {
    return { ...health, database: health.database === 'online' && busy() ? 'busy' : health.database };
  }
  const update = (database, extra = {}) => { health = { ...health, database, ...extra }; };
  function unavailable(error) {
    const result = new Error('Database connection temporarily unavailable. Please retry.');
    result.code = 'ATLAS_DB_UNAVAILABLE';
    result.cause = error;
    return result;
  }
  function retire(pool) {
    const p = Promise.resolve().then(() => pool.end()).catch(() => {}).finally(() => draining.delete(p));
    draining.add(p);
  }
  async function checkout(pool) {
    const client = await pool.connect();
    let broken;
    const onError = error => {
      broken = error;
      if (active?.pool === pool || !active) update('degraded');
    };
    // pg-pool only attaches its idle listener while a client is in the pool.
    // Cover checked-out transactions too, without prematurely releasing them.
    client.on?.('error', onError);
    const release = client.release;
    client.release = function(error) {
      client.removeListener?.('error', onError);
      return release.call(client, error || broken);
    };
    return client;
  }
  function select(exclude = null) {
    if (closed) return Promise.reject(new Error('Database pool is closed.'));
    if (selecting) return selecting;
    if (now() < nextAttempt) return Promise.reject(unavailable());
    selecting = (async () => {
      const choices = configs.filter(c => c.mode !== exclude);
      let last;
      for (const choice of choices) {
        const pool = makePool(choice.options);
        pool.on?.('error', error => {
          if (active?.pool === pool && isConnectivityError(error)) update('degraded');
          logger.warn?.('[Database] Idle connection error:', error?.code || 'UNKNOWN');
        });
        let client;
        const start = now();
        try {
          client = await checkout(pool);
          await client.query({ text: 'SELECT 1', query_timeout: 5000 });
          client.release(); client = null;
          if (closed) throw new Error('Database pool is closed.');
          const old = active;
          active = { pool, ...choice };
          nextAttempt = 0;
          update('online', { mode: choice.mode, lastVerifiedAt: new Date(now()).toISOString(), latencyMs: now() - start });
          logger.info?.('[Database] Connected', { mode: choice.mode, max: choice.options.max, latencyMs: health.latencyMs });
          if (old) retire(old.pool);
          return active;
        } catch (error) {
          if (client) client.release(error);
          retire(pool);
          last = error;
          if (!isConnectivityError(error) && !/query read timeout/i.test(String(error.message || ''))) {
            update('unavailable');
            throw error; // Never bypass auth, TLS or other configuration failures.
          }
          logger.warn?.('[Database] Connection attempt failed:', { mode: choice.mode, code: error.code || 'TIMEOUT' });
        }
      }
      nextAttempt = now() + cooldownMs;
      update('unavailable');
      throw unavailable(last);
    })().finally(() => { selecting = null; });
    return selecting;
  }
  async function acquireOnce() {
    if (closed) throw new Error('Database pool is closed.');
    if (selecting) await selecting;
    if (!active) await select();
    if (health.database === 'unavailable' && now() < nextAttempt && active.pool.idleCount === 0) throw unavailable();
    const chosen = active;
    const saturated = chosen.pool.totalCount >= chosen.options.max && chosen.pool.idleCount === 0;
    try {
      return await checkout(chosen.pool);
    } catch (error) {
      // A local queue timeout must not start a second pool and double its load.
      if (!isConnectivityError(error) || saturated) throw error;
      update('degraded');
      if (closed) throw error;
      if (chosen !== active) return checkout(active.pool);
      if (configs.length > 1 && now() >= nextAttempt) {
        await select(chosen.mode);
        return checkout(active.pool);
      }
      nextAttempt = now() + cooldownMs;
      update('unavailable');
      throw unavailable(error);
    }
  }
  async function connectRecovering() {
    const context = scanContext.getStore();
    const started = now();
    let notified = false;
    for (;;) {
      try {
        const client = await acquireOnce();
        if (notified) context?.onResume?.();
        return client;
      } catch (error) {
        const recoverable = error.code === 'ATLAS_DB_UNAVAILABLE' || isConnectivityError(error);
        if (!context || !recoverable || now() - started >= context.waitMs || context.isCancelled?.()) throw error;
        if (!notified) { notified = true; context.onWait?.(); }
        await sleep(Math.min(cooldownMs, Math.max(1, context.waitMs - (now() - started))));
        if (context.isCancelled?.()) throw error;
      }
    }
  }
  async function connect() {
    const releaseLease = backgroundContext.getStore() ? await backgroundLease() : null;
    try {
      const client = await connectRecovering();
      if (releaseLease) {
        const release = client.release;
        client.release = function(error) { try { return release.call(client, error); } finally { releaseLease(); } };
      }
      return client;
    } catch (error) { releaseLease?.(); throw error; }
  }
  async function query(...args) {
    const client = await connect();
    try {
      const result = await client.query(...args);
      traffic.record(result);
      update('online', { lastVerifiedAt: new Date(now()).toISOString() });
      client.release();
      return result;
    } catch (error) {
      if (isConnectivityError(error)) update('degraded');
      client.release(error);
      throw error; // The server may already have committed the write.
    }
  }
  function probe() {
    if (closed) return Promise.resolve(health);
    if (probing) return probing;
    probing = (async () => {
      // Do not compete with a busy pool merely to update the status indicator.
      if (busy()) {
        if (health.lastVerifiedAt && now() - Date.parse(health.lastVerifiedAt) < 60000) return snapshot();
        update('checking');
        return health;
      }
      const start = now();
      try {
        await query({ text: 'SELECT 1', query_timeout: 5000 });
        update('online', { latencyMs: now() - start });
      } catch { update('unavailable'); }
      return health;
    })().finally(() => { probing = null; });
    return probing;
  }
  return {
    connect, query, probe,
    snapshot,
    trafficSnapshot: traffic.snapshot,
    startMonitor() {
      if (monitor || closed) return;
      // The monitor is a single process-wide read, independent of browser polling.
      void probe();
      monitor = setInterval(() => void probe(), 15000);
      monitor.unref?.();
    },
    get totalCount() { return active?.pool.totalCount || 0; },
    get idleCount() { return active?.pool.idleCount || 0; },
    get waitingCount() { return active?.pool.waitingCount || 0; },
    async end() {
      closed = true;
      for (const waiter of backgroundQueue.splice(0)) waiter.reject(new Error('Database pool is closed.'));
      if (monitor) clearInterval(monitor);
      if (selecting) await selecting.catch(() => {});
      if (active) { retire(active.pool); active = null; }
      await Promise.all([...draining]);
    }
  };
}

let sharedPool;
function getDatabasePool() {
  if (!sharedPool) {
    const config = process.env.DATABASE_URL || isProduction() ? createDatabaseConfig() : {};
    sharedPool = createResilientPool(poolOptions(config));
  }
  return sharedPool;
}
module.exports = { getDatabasePool, createResilientPool, poolOptions, isConnectivityError, runScanWithDatabaseRecovery, runWithoutScanRecovery, runBackgroundDatabaseWork };

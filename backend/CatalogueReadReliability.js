// A failed Promise.all would abandon the other queries while they still occupy
// pool connections. Drain in-flight work and bound each catalogue read's fanout.
async function readCatalogueQueries(tasks, concurrency = 4) {
  const results = new Array(tasks.length);
  let cursor = 0, failure;
  async function worker() {
    while (!failure && cursor < tasks.length) {
      const index = cursor++;
      try { results[index] = await tasks[index](); }
      catch (error) { failure ||= error; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(tasks.length, concurrency) }, worker));
  if (failure) throw failure;
  return Object.assign(results, { loadedAt: Date.now() });
}

function isTransientCatalogueError(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  return /^08/.test(code) || ['ATLAS_DB_UNAVAILABLE','53300','53400','57P01','57P02','57P03','57014','55P03','40001','40P01',
    'ETIMEDOUT','ECONNRESET','ECONNREFUSED','EPIPE','ENETUNREACH','EHOSTUNREACH','EAI_AGAIN'].includes(code) ||
    /database connection temporarily unavailable|timeout exceeded when trying to connect|connection terminated|connection timeout|timeout acquiring a client|statement timeout|query read timeout|connection reset|too many clients/i.test(message);
}
function catalogueReadError(res, platform, pool, error) {
  const temporary = isTransientCatalogueError(error);
  // Useful diagnostics without exposing SQL, credentials, or data to clients.
  console.error(`[${platform} Overview Error]`, {
    code: error?.code || 'UNKNOWN', message: error?.message || String(error),
    pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }
  });
  res.set('Cache-Control', 'private, no-store');
  if (temporary) {
    res.set('Retry-After', '2');
    return res.status(503).json({ code: 'ATLAS_CATALOGUE_TEMPORARILY_UNAVAILABLE',
      error: 'Catalogue database is temporarily busy or unavailable. Please retry shortly.' });
  }
  return res.status(500).json({ code: 'ATLAS_CATALOGUE_READ_FAILED',
    error: 'Catalogue refresh failed. Please retry.' });
}
module.exports = { readCatalogueQueries, isTransientCatalogueError, catalogueReadError };

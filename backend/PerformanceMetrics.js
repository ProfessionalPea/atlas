// Lightweight timing instrumentation for the four expensive workspace reads.
// No query parameters, credentials, game titles, or user identifiers are logged.
const monitored = new Set(['/play/overview', '/amazon/overview', '/summary/market-pulse', '/collections', '/competitors', '/workspace-search']);
function workspaceTiming(req, res, next) {
  const route = String(req.path || '').toLowerCase().replace(/\/$/, '').replace(/^\/api/, '');
  if (req.method !== 'GET' || !monitored.has(route)) return next();
  const started = process.hrtime.bigint();
  const elapsed = () => Number(process.hrtime.bigint() - started) / 1e6;
  const original = res.writeHead;
  res.writeHead = function (...args) {
    if (!res.headersSent) res.setHeader('Server-Timing', 'atlas;dur=' + elapsed().toFixed(1));
    return original.apply(this, args);
  };
  if (process.env.ATLAS_PERF_LOG === '1') {
    res.once('finish', () => {
      console.info('[Atlas perf]', JSON.stringify({
        route, status: res.statusCode, durationMs: Math.round(elapsed()),
        contentLength: Number(res.getHeader('Content-Length')) || null,
        contentEncoding: res.getHeader('Content-Encoding') || 'identity'
      }));
    });
  }
  next();
}
module.exports = { workspaceTiming };

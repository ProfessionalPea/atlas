const http = require('node:http');
const https = require('node:https');
// Abort the actual HTTP request, including scraper pagination. Do not release
// the scanner slot until the underlying operation has settled.
function classifyStoreError(error) {
  const status = Number(error?.status || error?.statusCode || error?.response?.statusCode);
  const message = String(error?.message || '');
  if (error?.code === 'PLAY_SCAN_CANCELLED') return 'cancelled';
  if (status === 429 || /\b429\b|too many requests|rate.?limit/i.test(message)) return 'rate_limit';
  if (error?.code === 'PLAY_SCAN_TIMEOUT' || /timeout|timed out|ETIMEDOUT/i.test(message)) return 'timeout';
  if (status >= 500 || /\b(?:502|503|504)\b|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|network error/i.test(message)) return 'network';
  if (status === 404 || /\b404\b|app not found/i.test(message)) return 'not_found';
  return 'other';
}
const isRetryableStoreError = err => ['timeout','rate_limit','network'].includes(classifyStoreError(err));
async function runAbortableStoreRequest(operation, { timeoutMs = 18000, label = 'Google Play', isCancelled = () => false } = {}) {
  const controller = new AbortController();
  let reason;
  const stop = (code, message) => {
    if (controller.signal.aborted) return;
    reason = Object.assign(new Error(message), { code });
    controller.abort(reason);
  };
  if (isCancelled()) stop('PLAY_SCAN_CANCELLED', 'Scan cancelled.');
  const timer = setTimeout(() => stop('PLAY_SCAN_TIMEOUT', label + ' timed out after ' + timeoutMs + 'ms'), timeoutMs);
  const poll = setInterval(() => { if (isCancelled()) stop('PLAY_SCAN_CANCELLED', 'Scan cancelled.'); }, 250);
  try {
    if (reason) throw reason;
    // google-play-scraper uses got 11, which does not support a top-level
    // AbortSignal option. Its documented custom request hook uses Node's
    // native AbortSignal support on every paginated request.
    const request = (url, opts, callback) => {
      const transport = url.protocol === 'http:' ? http : https;
      return transport.request(url, { ...opts, signal: controller.signal }, callback);
    };
    const result = await operation({ request, timeout: { request: timeoutMs }, retry: { limit: 0 } }, controller.signal);
    if (reason) throw reason;
    return result;
  } catch (error) { throw reason || error; }
  finally { clearTimeout(timer); clearInterval(poll); }
}
function createStoreRequestPolicy(max) {
  let limit = max, timeout = 18000, streak = 0;
  return {
    get limit() { return limit; },
    get timeout() { return timeout; },
    success() { if (++streak >= 8) { streak = 0; limit = Math.min(max, limit + 1); timeout = Math.max(18000, timeout - 2000); } },
    failure(err) {
      const kind = classifyStoreError(err);
      if (!isRetryableStoreError(err)) return 0;
      streak = 0;
      limit = Math.max(Math.min(2, max), Math.floor(limit / 2));
      timeout = Math.min(30000, timeout + 4000);
      return kind === 'rate_limit' ? 2000 : 500;
    }
  };
}
module.exports = { classifyStoreError, isRetryableStoreError, runAbortableStoreRequest, createStoreRequestPolicy };

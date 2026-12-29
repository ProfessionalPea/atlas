// Retry a read at most once. Never retry authentication/permission errors or
// invalidated continuation offsets. Abort immediately on a changed query.
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    function abort() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(new DOMException('Aborted', 'AbortError'));
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}
export async function fetchCatalogueWithRetry(fetcher, url, options, { append = false, sleep = pause, random = Math.random } = {}) {
  const signal = options.signal;
  let response;
  try {
    response = await fetcher(url, options);
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError' || !(error instanceof TypeError)) throw error;
    await sleep(800 + random() * 400, signal);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    return fetcher(url, options);
  }
  if (![500, 502, 503, 504].includes(response.status) && !(response.status === 409 && !append)) return response;
  const retryAfter = Number(response.headers?.get('Retry-After') || 0);
  // Respect a longer server backoff rather than holding the UI open.
  if (retryAfter > 3) return response;
  try { await response.body?.cancel(); } catch {}
  await sleep(Math.max(retryAfter * 1000 || 0, 800) + random() * 400, signal);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  return fetcher(url, options);
}
export function catalogueErrorMessage(status, append, hasMatchingRows) {
  if (status === 409) return append
    ? 'Catalogue updated. Loaded titles are preserved; refresh to continue.'
    : 'Catalogue changed during refresh. Please retry.';
  if (status === 401 || status === 403) return 'Catalogue access could not be verified. Please retry or contact your administrator.';
  if (status === 429) return 'Too many catalogue requests. Please wait briefly and try again.';
  if (status === 500) return hasMatchingRows ? "Catalogue refresh failed on the server (HTTP 500). Showing the last loaded results." : "Catalogue refresh failed on the server (HTTP 500). Please retry.";
  if ([502, 503, 504].includes(status)) return hasMatchingRows
    ? 'Could not refresh the catalogue. Showing the last loaded results.'
    : 'Could not load the catalogue right now. Please retry.';
  return `Catalogue refresh failed (HTTP ${status}).`;
}

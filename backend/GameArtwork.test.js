const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerPlayStoreRoutes } = require('./PlayStoreIntelligence');

function routeWith({ allowed = true, header = 'https://play-lh.googleusercontent.com/banner', failure = false } = {}) {
  let handler;
  let queriedArtwork = false;
  const noop = () => {};
  const app = { locals: {}, use: noop, post: noop, put: noop, delete: noop, patch: noop,
    get(path, fn) { if (path === '/api/play/games/:packageName/artwork') handler = fn; } };
  registerPlayStoreRoutes({ app, pool: { async query(sql, params) {
    if (sql.includes('allowedCompetitorIds') || sql.includes('SELECT 1')) {
      assert.deepEqual(params, [null, 'com.example.game', [7]]);
      return { rows: allowed ? [{ one: 1 }] : [] };
    }
    assert.match(sql, /SELECT header_image FROM games/);
    assert.deepEqual(params, ['com.example.game']);
    queriedArtwork = true;
    if (failure) throw Error('database unavailable');
    return { rows: header === null ? [] : [{ header_image: header }] };
  } } });
  return { async call(user, packageName = 'com.example.game') {
    const result = { status: 200, headers: {} };
    const res = { status(code) { result.status = code; return this; },
      set(key, value) { result.headers[key] = value; return this; },
      json(payload) { result.body = payload; return this; } };
    await handler({ user, params: { packageName } }, res);
    return { ...result, queriedArtwork };
  } };
}
const restrictedUser = { role: 'view-only', permissions: { allowedCompetitorIds: [7] } };

test('stored artwork is fetched only for a permitted package', async () => {
  const result = await routeWith().call(restrictedUser);
  assert.equal(result.status, 200);
  assert.equal(result.body.header_image, 'https://play-lh.googleusercontent.com/banner');
  assert.equal(result.headers['Cache-Control'], 'private, no-store');
});
test('restricted users cannot fetch artwork from other competitors', async () => {
  const result = await routeWith({ allowed: false }).call(restrictedUser);
  assert.equal(result.status, 403);
  assert.equal(result.queriedArtwork, false);
});
test('invalid packages never query the artwork table', async () => {
  const result = await routeWith().call({ role: 'admin' }, 'invalid package');
  assert.equal(result.status, 400);
  assert.equal(result.queriedArtwork, false);
});
test('missing or invalid artwork safely falls back to null', async () => {
  for (const header of [null, 'not a URL', 'data:image/png;base64,abc']) {
    const result = await routeWith({ header }).call({ role: 'admin' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { header_image: null });
  }
});
test('storage failures return a generic error and do not expose internals', async () => {
  const result = await routeWith({ failure: true }).call({ role: 'admin' });
  assert.equal(result.status, 500);
  assert.deepEqual(result.body, { error: 'Failed to load game artwork.' });
});

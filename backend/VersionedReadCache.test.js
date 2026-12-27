const test = require('node:test');
const assert = require('node:assert/strict');
const { createVersionedReadCache, catalogueScopeKey } = require('./VersionedReadCache');
test('coalesces simultaneous requests, expires entries and honors forced refresh', async () => {
  let time = 0, calls = 0;
  const cache = createVersionedReadCache({ ttlMs: 10, now: () => time });
  const load = async () => ++calls;
  assert.deepEqual(await Promise.all([cache.read('all', load), cache.read('all', load)]), [1, 1]);
  assert.equal(await cache.read('all', load), 1);
  time = 11;
  assert.equal(await cache.read('all', load), 2);
  assert.equal(await cache.read('all', load, { fresh: true }), 3);
});
test('invalidation cannot repopulate a cache with old work', async () => {
  const cache = createVersionedReadCache();
  let resolve;
  const before = cache.read('all', () => new Promise(r => { resolve = r; }));
  await Promise.resolve();
  cache.invalidate();
  assert.equal(await cache.read('all', () => 'new'), 'new');
  resolve('old'); await before;
  assert.equal(await cache.read('all', () => 'unexpected'), 'new');
});
test('scope isolation, bounded entries and failure retry', async () => {
  const cache = createVersionedReadCache({ maxEntries: 2 });
  assert.equal(catalogueScopeKey(null), 'all');
  assert.notEqual(catalogueScopeKey(new Set()), 'all');
  assert.equal(catalogueScopeKey(new Set([9, 2])), catalogueScopeKey(new Set([2, 9])));
  await cache.read('all', () => 'admin');
  await cache.read('scope:2', () => 'reader 2');
  assert.equal(await cache.read('scope:9', () => 'reader 9'), 'reader 9');
  assert.equal(await cache.read('all', () => 'rebuilt'), 'rebuilt');
  await assert.rejects(cache.read('error', () => { throw Error('failed'); }));
  assert.equal(await cache.read('error', () => 'retry'), 'retry');
});

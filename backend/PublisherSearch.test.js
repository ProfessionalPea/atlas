const test = require('node:test');
const assert = require('node:assert/strict');
const { createPublisherSearch } = require('./PublisherSearch');

async function request(store, q, user) {
  let query;
  const pool = { query: async (sql, params) => { query = { sql, params }; return { rows: [{ id: 1, publisher_name: 'Example' }] }; } };
  const res = { code: 200, set(k, v) { this[k] = v; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await createPublisherSearch(pool, store)({ query: { q }, user }, res);
  return { query, res };
}
test('Play publisher typeahead uses the canonical competitor membership as overview', async () => {
  const { query, res } = await request('play', "  Acme'_%  ", { role: 'user', permissions: { allowedCompetitorIds: [42, '7', 'bad'] } });
  assert.deepEqual(query.params, ["acme'_%", [42, 7]]);
  assert.match(query.sql, /play_list_publishers/);
  assert.match(query.sql, /l.competitor_id = ANY/);
  assert.doesNotMatch(query.sql, /l.id = ANY/);
  assert.match(query.sql, /NOT COALESCE\(p.is_suspended_account, false\)/);
  assert.match(query.sql, /LIMIT 5/);
  assert.equal(res['Cache-Control'], 'private, no-store');
  assert.equal(res.body.length, 1);
});
test('Amazon applies only Amazon competitor membership, including fail-closed invalid scopes', async () => {
  const { query } = await request('amazon', 'acme', { role: 'user', permissions: { allowedCompetitorIds: ['bad'] } });
  assert.deepEqual(query.params, ['acme', []]);
  assert.match(query.sql, /amazon_list_publishers/);
  assert.doesNotMatch(query.sql, /l.id = ANY/);
});
test('admin searches are limited but not competitor scoped; short terms and unauthorized requests never query', async () => {
  assert.equal((await request('amazon', 'acme', { role: 'admin' })).query.params[1], null);
  assert.equal((await request('play', 'a', { role: 'admin' })).query, undefined);
  const { query, res } = await request('play', 'acme', null);
  assert.equal(query, undefined);
  assert.equal(res.code, 401);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { isConfirmedNotFound, isVerifiedListing, probePlayAvailability, restoreVerifiedPlayPackages, countryListingStatus } = require('./PlayAvailability');
const pkg = 'com.example.game';
const missing = () => { throw Object.assign(new Error('App not found (404)'), { status: 404 }); };
const fail = msg => { throw new Error(msg); };
const live = () => ({ title: 'Verified listing', appId: pkg });
test('only actual HTTP 404 evidence counts as not found', () => {
  assert.equal(isConfirmedNotFound({ status: 404 }), true);
  assert.equal(isConfirmedNotFound(new Error('Play Store HTTP 404 for com.example.game')), true);
  for (const message of ['Could not locate ds:5 block', '0 apps or 404', 'not found in cache', 'HTTP 429', 'Request timeout']) {
    assert.equal(isConfirmedNotFound(new Error(message)), false);
  }
  assert.equal(isConfirmedNotFound({ status: 429, message: 'App not found (404)' }), false);
  assert.equal(isVerifiedListing({ title: 'Other', appId: 'wrong' }, pkg), false);
  assert.equal(isVerifiedListing({ title: '' }, pkg), false);
});
test('positive evidence wins over false missing response; avoid unnecessary second lookup', async () => {
  let calls = 0;
  assert.deepEqual(await probePlayAvailability(pkg, { fetchDs5: live, fetchApp: () => { calls++; return live(); } }), { status: 'live', preregister: false });
  assert.equal(calls, 0);
  assert.equal((await probePlayAvailability(pkg, { fetchDs5: missing, fetchApp: live })).status, 'live');
});
test('corroborating missing responses are needed, and non-US listing rescues regional games', async () => {
  const regions = [];
  assert.equal((await probePlayAvailability(pkg, { fetchDs5: missing, fetchApp: (_, country) => { regions.push(country); if (country === 'us') missing(); return live(); } })).status, 'live');
  assert.deepEqual(regions, ['us','gb']);
  assert.equal((await probePlayAvailability(pkg, { fetchDs5: missing, fetchApp: missing })).status, 'not_found');
  assert.equal((await probePlayAvailability(pkg, { fetchDs5: missing, fetchApp: () => fail('timeout') })).status, 'unknown');
  assert.equal((await probePlayAvailability(pkg, { fetchDs5: () => fail('ds:5 block not found'), fetchApp: missing })).status, 'unknown');
  assert.equal((await probePlayAvailability(pkg, { fetchDs5: missing, fetchApp: (_, country) => country === 'us' ? missing() : fail('429') })).status, 'unknown');
});
test('pre-registration is available evidence, not mistakenly a launched title', async () => {
  assert.deepEqual(await probePlayAvailability(pkg, { fetchDs5: () => ({ title: 'Coming soon', preregister: true }), fetchApp: missing }), { status: 'live', preregister: true });
  assert.equal(countryListingStatus({ pre_register: 3, live: 0 }), 'PRE_REGISTERED');
  assert.equal(countryListingStatus({ early_access: 1 }), 'LIVE');
  assert.equal(countryListingStatus({ unknown: 176 }), null);
});
test('restoration targets a verified package only, retaining suspension history and repairing associated account', async () => {
  const queries = [];
  const pool = { query: async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes('WITH restored')) return { rows: [{ restored_games: 1, publisher_ids: [12] }] };
    return { rowCount: 1, rows: [{ id: 12 }] };
  } };
  assert.deepEqual(await restoreVerifiedPlayPackages(pool, [pkg, pkg], { source: 'publisher_scan' }), { restoredGames: 1, restoredPublishers: 1 });
  assert.deepEqual(queries[0].params, [[pkg], 'publisher_scan', false]);
  assert.match(queries[0].sql, /AND \(COALESCE\(is_suspended, false\) = true OR release_status = 'SUSPENDED'\)/);
  assert.match(queries[0].sql, /republish_count = COALESCE\(republish_count, 0\) \+ 1/);
  assert.match(queries[0].sql, /SELECT package_name, 'republished', \$2 FROM restored/);
  assert.match(queries[0].sql, /game_suspensions/);
  assert.doesNotMatch(queries[0].sql, /campaign_active\s*=/);
  assert.deepEqual(queries[1].params, [[12]]);
  assert.match(queries[1].sql, /c.total_games > 0/);
  assert.match(queries[1].sql, /COALESCE\(g.is_suspended, false\) = false/);
});
test('a previously live game can repair a falsely suspended account; active accounts need no aggregate write', async () => {
  let calls = 0;
  const pool = { query: async () => { calls++; return { rows: [{ restored_games: 0, publisher_ids: [] }] }; } };
  assert.deepEqual(await restoreVerifiedPlayPackages(pool, []), { restoredGames: 0, restoredPublishers: 0 });
  assert.equal(calls, 0);
  assert.deepEqual(await restoreVerifiedPlayPackages(pool, [pkg]), { restoredGames: 0, restoredPublishers: 0 });
  assert.equal(calls, 1);
  let step = 0;
  assert.deepEqual(await restoreVerifiedPlayPackages({ query: async () => ++step === 1 ? { rows: [{ restored_games: 0, publisher_ids: [7] }] } : { rows: [{ id: 7 }], rowCount: 1 } }, [pkg]), { restoredGames: 0, restoredPublishers: 1 });
});

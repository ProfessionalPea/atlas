const test = require('node:test');
const assert = require('node:assert/strict');

const {
  matchesCollectionRules,
  aggregateCollectionMetrics
} = require('./Collections');

test('matchesCollectionRules evaluates installs, velocity, update window, pricing, suspended, and country rules', () => {
  const nowMs = Date.parse('2026-12-07T00:00:00Z');
  const game = {
    store: 'play',
    category: 'Simulation',
    list_id: 7,
    competitor_id: 22,
    real_installs: 25000,
    installs_delta_1d: 1800,
    release_date: '2020-01-01',
    last_updated_date: '2026-11-20',
    first_seen_at: '2026-12-06T12:00:00Z',
    is_paid: false,
    is_suspended: false,
    campaign_active: true,
    title: 'Mountain Cargo Truck Simulator',
    package_name: 'com.studio.cargotruck',
    publisher_name: 'Studio Alpha',
    unavailableCountries: new Set(['IN', 'CN']),
    liveCountries: new Set(['US', 'GB'])
  };

  assert.equal(
    matchesCollectionRules(
      game,
      {
        store: 'play',
        appType: 'game',
        category: 'Simulation',
        minInstalls: 10000,
        minDailyVelocity: 1000,
        releasedWithinDays: 30,
        pricing: 'free',
        status: 'active',
        activeAdsOnly: true,
        titleQuery: 'cargo',
        unavailableCountry: 'IN',
        liveCountry: 'US'
      },
      nowMs
    ),
    true
  );

  assert.equal(matchesCollectionRules(game, { pricing: 'paid' }, nowMs), false);
  assert.equal(matchesCollectionRules(game, { unavailableCountry: 'DE' }, nowMs), false);
  assert.equal(matchesCollectionRules(game, { releasedWithinDays: 5 }, nowMs), false);
});

test('aggregateCollectionMetrics computes Play/Amazon counts, publishers, published/removed, and installs', () => {
  const metrics = aggregateCollectionMetrics([
    {
      store: 'play',
      publisher_name: 'Alpha Studio',
      is_suspended: false,
      real_installs: 120000,
      installs_delta_1d: 2500,
      icon: 'https://example.com/a.png'
    },
    {
      store: 'play',
      publisher_name: 'Alpha Studio',
      is_suspended: true,
      real_installs: 50000,
      installs_delta_1d: 0
    },
    {
      store: 'amazon',
      publisher_name: 'Beta Apps',
      is_suspended: false,
      real_installs: 0,
      installs_delta_1d: 0
    }
  ]);

  assert.deepEqual(metrics, {
    playApps: 2,
    amazonApps: 1,
    publishers: 2,
    published: 2,
    removed: 1,
    dailyInstalls: 2500,
    totalInstalls: 170000,
    totalItems: 3,
    previewIcon: 'https://example.com/a.png'
  });
});

test('matchesCollectionRules evaluates multi-group and multi-list membership arrays', () => {
  const multiItem = {
    store: 'play',
    package_name: 'com.multi.group.game',
    list_id: 10,
    competitor_id: 100,
    group_id: 1,
    list_ids: [10, 20],
    competitor_ids: [100, 200],
    group_ids: [1, 2],
    real_installs: 50000,
    installs_delta_1d: 500,
    is_suspended: false
  };

  assert.equal(matchesCollectionRules(multiItem, { competitorId: 'group_2' }), true);
  assert.equal(matchesCollectionRules(multiItem, { competitorId: '20' }), true);
  assert.equal(matchesCollectionRules(multiItem, { competitorId: '200' }), true);
  assert.equal(matchesCollectionRules(multiItem, { competitorId: 'group_3' }), false);
});

test('collections starts both optional reads together and tolerates a missing Amazon source', async () => {
  const { registerCollectionsRoutes, invalidateCollectionsCache } = require('./Collections');
  let list;
  const app = {
    get(path, handler) { if (path === '/api/collections') list = handler; },
    post() {}, patch() {}, delete() {}
  };
  let releaseAmazon;
  let countryStarted = false;
  const pool = {
    async query(sql) {
      if (sql.includes('WITH amz_memberships')) {
        await new Promise(resolve => { releaseAmazon = resolve; });
        throw new Error('Amazon unavailable');
      }
      if (sql.includes('WITH latest_cs')) countryStarted = true;
      return { rows: [] };
    }
  };
  registerCollectionsRoutes({ app, pool });
  const response = list({ query: { fresh: '1' }, user: { role: 'admin' } },
    { set() {}, json: payload => payload });
  await new Promise(resolve => setImmediate(resolve));
  const concurrent = countryStarted;
  releaseAmazon();
  const payload = await response;
  invalidateCollectionsCache();
  assert.equal(concurrent, true);
  assert.ok(Array.isArray(payload.collections));
});

test('legacy smart collection windows migrate to store update dates, including old games', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const game = { store:'play', release_date:'2020-01-01', last_updated_date:'2026-12-01' };
  assert.equal(matchesCollectionRules(game,{updatedWithinDays:7},now),true);
  assert.equal(matchesCollectionRules(game,{releasedWithinDays:7},now),true);
  assert.equal(matchesCollectionRules({...game, last_updated_date:null,release_date:'2026-12-07'}, {updatedWithinDays:7},now),false);
  assert.equal(matchesCollectionRules({...game,last_updated_date:'2026-12-08'}, {updatedWithinDays:7},now),false);
});

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  matchesCollectionRules,
  aggregateCollectionMetrics
} = require('./Collections');

test('matchesCollectionRules evaluates installs, velocity, release window, pricing, suspended, and country rules', () => {
  const nowMs = Date.parse('2026-12-07T00:00:00Z');
  const game = {
    store: 'play',
    category: 'Simulation',
    list_id: 7,
    competitor_id: 22,
    real_installs: 25000,
    installs_delta_1d: 1800,
    release_date: '2026-11-20',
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

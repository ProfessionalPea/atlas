const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildAmazonPublisherSearchUrl,
  resolveAmazonPublisherTarget,
  deduplicateAmazonTargets
} = require('./AmazonIntelligence');

test('builds normalized Amazon Appstore publisher search URL with %2B spaces', () => {
  const url = buildAmazonPublisherSearchUrl('Games World Studios', 'www.amazon.com');
  assert.equal(
    url,
    'https://www.amazon.com/s?i=mobile-apps&rh=p_4%3AGames%2BWorld%2BStudios&search-type=ss'
  );
});

test('resolves publisher target from stored source_url or falls back to publisher_name + host', () => {
  const fromStored = resolveAmazonPublisherTarget({
    id: 12,
    publisher_name: 'Kooapps',
    host: 'www.amazon.com',
    source_url: 'https://www.amazon.com/s?i=mobile-apps&rh=p_4%3AKooapps&search-type=ss'
  });
  assert.equal(fromStored.valid, true);
  assert.equal(fromStored.publisherId, 12);
  assert.equal(fromStored.publisher, 'Kooapps');

  const fromFallback = resolveAmazonPublisherTarget({
    id: 15,
    publisher_name: 'Origin Game Arena',
    host: 'www.amazon.co.uk',
    source_url: null
  });
  assert.equal(fromFallback.valid, true);
  assert.equal(fromFallback.publisherId, 15);
  assert.equal(fromFallback.host, 'www.amazon.co.uk');
  assert.equal(
    fromFallback.normalizedUrl,
    'https://www.amazon.co.uk/s?i=mobile-apps&rh=p_4%3AOrigin%2BGame%2BArena&search-type=ss'
  );
});

test('deduplicates resolved Amazon publisher targets by host and case-insensitive publisher name', () => {
  const t1 = resolveAmazonPublisherTarget({ id: 1, publisher_name: 'Games Ark', host: 'www.amazon.com' });
  const t2 = resolveAmazonPublisherTarget({ id: 2, publisher_name: 'games ark', host: 'www.amazon.com' });
  const t3 = resolveAmazonPublisherTarget({ id: 3, publisher_name: 'Games Ark', host: 'www.amazon.co.uk' });
  const deduped = deduplicateAmazonTargets([t1, t2, t3, null]);
  assert.equal(deduped.length, 2);
  assert.deepEqual(
    deduped.map((t) => `${t.host}|${t.publisher}`),
    ['www.amazon.com|Games Ark', 'www.amazon.co.uk|Games Ark']
  );
});

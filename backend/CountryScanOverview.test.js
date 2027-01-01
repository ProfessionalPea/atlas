const test = require('node:test');
const assert = require('node:assert/strict');
const { sql, countryCounts, emptyCounts, readCountryOverview, invalidateCountryOverview } = require('./CountryScanOverview');
test('country library aggregates in SQL, preserves null/unknown, whitelist, and paid counts',()=>{
  assert.match(sql,/GROUP BY scan_id/);
  assert.match(sql,/country_code::text = ANY/);
  assert.match(sql,/release_state IS NULL OR release_state NOT IN/);
  assert.match(sql,/is_paid IS TRUE/);
  assert.deepEqual(countryCounts([{scan_id:'27',live:12,unknown:1,paidCountries:3}]).get(27),
    {...emptyCounts(),live:12,unknown:1,paidCountries:3});
});
test('concurrent summary reads deduplicate and writes invalidate',async ()=>{
  invalidateCountryOverview();
  let calls=0;
  const loader=async()=>[++calls];
  assert.deepEqual(await Promise.all([readCountryOverview(loader),readCountryOverview(loader)]),[[1],[1]]);
  invalidateCountryOverview();
  assert.deepEqual(await readCountryOverview(loader),[2]);
});

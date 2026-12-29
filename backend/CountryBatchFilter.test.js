const test = require('node:test');
const assert = require('node:assert/strict');

const { filterCandidatesByUpdateWindow } = require('./PlayStoreIntelligence');

const NOW = new Date('2026-11-20T06:00:00Z'); // todayUtc = 2026-11-20

const SAMPLE_ROWS = [
  { package_name: 'com.today.game', title: 'Old Game Updated Today', release_date: '2020-01-01', last_updated_date: '2026-11-20' },
  { package_name: 'com.edge7.game', title: 'Day 7 Boundary', last_updated_date: '2026-11-14' },   // today - 6d -> included in 7d
  { package_name: 'com.out7.game', title: 'Day 8 Excluded 7d', last_updated_date: '2026-11-13' }, // today - 7d -> excluded in 7d, included in 14d
  { package_name: 'com.edge14.game', title: 'Day 14 Boundary', last_updated_date: '2026-11-07' },   // today - 13d -> included in 14d
  { package_name: 'com.out14.game', title: 'Day 15 Excluded 14d', last_updated_date: '2026-11-06' }, // included in 30d
  { package_name: 'com.edge30.game', title: 'Day 30 Boundary', last_updated_date: '2026-10-22' }, // today - 29d -> included in 30d
  { package_name: 'com.old31.game', title: 'Day 31 Too Old', last_updated_date: '2026-10-21' },   // excluded in 30d
  { package_name: 'com.unknown.game', title: 'Missing Date', last_updated_date: null, release_date: '2026-11-20', updated: Date.parse('2026-11-20'), released: 'Nov 20, 2026' },
  { package_name: 'com.today.game', title: 'Duplicate Today', last_updated_date: '2026-11-20' }
];

test('returns all deduplicated candidates including unknown dates when days is 0 or null', () => {
  const resZero = filterCandidatesByUpdateWindow(SAMPLE_ROWS, 0, NOW);
  assert.equal(resZero.length, 8);
  assert.deepEqual(
    resZero.map((r) => r.package_name),
    [
      'com.today.game',
      'com.edge7.game',
      'com.out7.game',
      'com.edge14.game',
      'com.out14.game',
      'com.edge30.game',
      'com.old31.game',
      'com.unknown.game'
    ]
  );

  const resNull = filterCandidatesByUpdateWindow(SAMPLE_ROWS, null, NOW);
  assert.equal(resNull.length, 8);
});

test('filters inclusively to the last 7 days', () => {
  const res = filterCandidatesByUpdateWindow(SAMPLE_ROWS, 7, NOW);
  assert.deepEqual(
    res.map((r) => r.package_name),
    ['com.today.game', 'com.edge7.game']
  );
});

test('filters inclusively to the last 14 days including the 14th calendar day', () => {
  const res = filterCandidatesByUpdateWindow(SAMPLE_ROWS, 14, NOW);
  assert.deepEqual(
    res.map((r) => r.package_name),
    ['com.today.game', 'com.edge7.game', 'com.out7.game', 'com.edge14.game']
  );
});

test('filters inclusively to the last 30 days and excludes missing/older dates', () => {
  const res = filterCandidatesByUpdateWindow(SAMPLE_ROWS, 30, NOW);
  assert.deepEqual(
    res.map((r) => r.package_name),
    [
      'com.today.game',
      'com.edge7.game',
      'com.out7.game',
      'com.edge14.game',
      'com.out14.game',
      'com.edge30.game'
    ]
  );
});

test('a recent release, scan timestamp, or discovery date is not evidence of a recent store update', () => {
  const rows = [
    { package_name: 'com.old.recent', original_release_date: '2020-01-01', last_updated_date: '2026-11-20' },
    { package_name: 'com.recent.old', release_date: '2026-11-20', last_updated_date: '2026-11-01' },
    { package_name: 'com.recent.unknown', release_date: '2026-11-20', first_seen_at: NOW, updated: NOW.getTime() },
    { package_name: 'com.future', last_updated_date: '2026-11-21' },
    { package_name: 'com.invalid', last_updated_date: '2026-11-31' }
  ];
  assert.deepEqual(filterCandidatesByUpdateWindow(rows, 7, NOW).map(row => row.package_name), ['com.old.recent']);
  assert.equal(filterCandidatesByUpdateWindow(rows, 0, NOW).length, rows.length);
});
test('country scanner scope rejects missing/invalid identifiers rather than scanning all',async()=>{
  const {countryBatchCandidates}=require('./CountryBatchScope');
  const pool={query:async()=>{throw Error('must not query');}};
  for(const [scope,body] of [['bad',{}],['group',{}],['group',{groupId:'5x'}],['list',{listId:0}],['publisher',{publisherId:'0'}]]) {
    assert.equal((await countryBatchCandidates(pool,scope,body)).status,400);
  }
  assert.equal((await countryBatchCandidates({query:async()=>({rows:[]})},'group',{groupId:5})).status,404);
});
test('country group SQL scopes through membership, and queue accepts all valid Android IDs',async()=>{
  const {countryBatchCandidates,cleanCountryCandidates,countAllCountryCandidates}=require('./CountryBatchScope');
  const samples=[{package_name:'org.studio.game'},{package_name:'game.other'},{package_name:'net.studio.game'},{package_name:'game.other'},{package_name:'invalid'}];
  const queries=[];const pool={query:async(sql,params)=>{queries.push({sql,params});return {rows:sql.includes('COUNT(')?[{count:3}]:sql.includes('SELECT name AS name')?[{name:'Batch'}]:samples};}};
  const result=await countryBatchCandidates(pool,'group',{groupId:5});
  assert.equal(result.label,'Competitor batch: Batch');assert.match(queries[1].sql,/competitor_group_members/);
  assert.match(queries[1].sql,/gm.group_id=\$1/);assert.deepEqual(queries[1].params,[5]);
  assert.deepEqual(cleanCountryCandidates(result.rows).map(r=>r.package_name),['org.studio.game','game.other','net.studio.game']);
  await countryBatchCandidates(pool,'all',{});
  assert.match(queries[2].sql,/FROM games g/);assert.doesNotMatch(queries[2].sql,/com\.%/);
  assert.equal(await countAllCountryCandidates(pool,7),3);
  assert.match(queries[3].sql,/last_updated_date BETWEEN/);
});

const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const { pageCatalogue } = require(process.env.ATLAS_CATALOGUE_MODULE || '../CataloguePage');
const { scopeCatalogRows, allowedIds, canAccess } = require('../AccessPolicy');

function fixture() {
  const publishers = Array.from({length: 600}, (_, i) => ({
    id: i + 1, publisher_name: 'Studio ' + i, display_name: 'Publisher ' + i,
    list_ids: [i % 6 + 1], total_games: 12
  }));
  const lists = Array.from({length: 6}, (_, i) => ({id: i + 1, competitor_id: i + 1, name: 'Competitor ' + i}));
  const memberships = publishers.map(p => ({publisher_id: p.id, list_id: p.list_ids[0]}));
  const games = Array.from({length: 6823}, (_, i) => {
    const publisher = publishers[i % publishers.length];
    return {
      id: i + 1, publisher_id: publisher.id, publisher_name: publisher.publisher_name,
      competitor_name: lists[publisher.list_ids[0] - 1].name,
      title: i === 6816 ? 'Rare Hidden Atlas Gem' : 'Game ' + i,
      package_name: 'com.atlas.fixture.g' + i, asin: 'ATLAS' + i,
      category: i % 11 === 0 ? 'Tools' : 'Game Puzzle',
      real_installs: 1000000 - i * 100, review_count: i, rating: 4.5,
      pricing: i % 10 === 0 ? 'paid' : 'free', price: i % 10 === 0 ? 2 : 0,
      release_status: 'LIVE', original_release_date: '2023-01-01',
      release_date: '2023-01-01', first_seen_at: '2026-11-01',
      last_updated_date: '2026-12-' + String(i % 28 + 1).padStart(2, '0'),
      installs_delta_1d: i % 120, installs_history: [10, 20, 30]
    };
  });
  return {publishers, lists, memberships, games, competitorGroups: [], summary: {}, snapshots: []};
}
function scopePayload(raw, user) {
  const ids = allowedIds(user);
  return {...raw, ...scopeCatalogRows(ids === null ? null : new Set(ids), raw.lists, raw.memberships, raw.publishers, raw.games)};
}
const roles = [
  {role:'view-only', permissions:{allowedCompetitorIds:[1, 2, 3, 4, 5], allowedTabs:['playStore', 'amazon']}},
  {role:'admin', permissions:{}}
];
function quantile(values, q) { return Number(values.slice().sort((a,b)=>a-b)[Math.ceil(values.length*q)-1].toFixed(2)); }
function stats(values) { return {medianMs:quantile(values, .5), p95Ms:quantile(values,.95)}; }
function benchmark() {
  const report = [];
  for (const user of roles) {
    assert.ok(canAccess(user,'GET','/play/overview'));
    assert.equal(canAccess(user,'POST','/play/scan'),user.role==='admin');
    const raw = fixture(), base = scopePayload(raw,user);
    for (const platform of ['play','amazon']) {
      const cold = [], warm = [], searches = [], dateSort = [];
      for (let n=0;n<10;n++) {
        const payload = {...base, games: base.games.slice()};
        let start = performance.now();
        const first = pageCatalogue(payload, platform, {limit:'100'}, user.role==='admin');
        cold.push(performance.now()-start);
        assert.equal(first.games.length,100);
        assert.equal(first.pagination.total,base.games.length);
        const revision = first.pagination.revision;
        for (const q of ['rare hidden atlas gem', platform==='play'?'com.atlas.fixture.g6816':'ATLAS6816', 'Studio 12', 'Competitor 0', 'missing title xyz']) {
          start = performance.now();
          const page = pageCatalogue(payload,platform,{q,limit:'100',revision}, user.role==='admin');
          searches.push(performance.now()-start);
          if (q.startsWith('rare') || q.endsWith('6816')) assert.equal(page.games[0].id,6817);
          if (q.startsWith('missing')) assert.equal(page.pagination.total,0);
          assert.ok(page.games.length<=100);
        }
        start = performance.now();
        const page = pageCatalogue(payload,platform,{limit:'100',revision}, user.role==='admin');
        warm.push(performance.now()-start);
        start = performance.now();
        pageCatalogue(payload,platform,{sort:'last_updated',dateActive:'1',startMs:String(Date.parse('2026-12-15')),revision},user.role==='admin');
        dateSort.push(performance.now()-start);
        if(user.role==='view-only') {
          const hidden = pageCatalogue(payload,platform,{q:platform==='play'?'com.atlas.fixture.g5':'ATLAS5',revision});
          assert.equal(hidden.games.some(g=>g.id===6),false);
        }
        const next = pageCatalogue(payload,platform,{limit:'150',offset:'100',revision},user.role==='admin');
        assert.equal(new Set([...first.games,...next.games].map(g=>g.id)).size,250);
      }
      const initial = pageCatalogue(base,platform,{limit:'100'});
      report.push({role:user.role, platform, scopedRows:base.games.length, firstPageRows:initial.games.length,
        firstPageBytes:Buffer.byteLength(JSON.stringify(initial)), cold:stats(cold), warm:stats(warm), search:stats(searches), dateSort:stats(dateSort)});
    }
  }
  console.log(JSON.stringify(report,null,2));
}
if (require.main === module) benchmark();
module.exports = {fixture, scopePayload, roles};

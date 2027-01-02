const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pageCatalogue, catalogueCsv, batchCounts, makeQuery } = require('./CataloguePage');
function fixture(platform='play') {
  const publishers=[{id:1,publisher_name:'Studio One',display_name:'Alias One',list_ids:[10],total_games:6201},{id:2,publisher_name:'Studio Two',list_ids:[20],total_games:1},{id:3,publisher_name:'Suspended Studio',list_ids:[],is_suspended_account:true,total_games:1}];
  const games=Array.from({length:6201},(_,i)=>({id:i+1,publisher_id:1,publisher_name:'Studio One',package_name:'com.game.'+i,asin:'ASIN'+i,title:i===6200?'Rare Hidden Gem':'Game '+i,category:i===1?'Tools':'Game Puzzle',competitor_name:'Competitor One',pricing:i===2?'paid':'free',price:i===2?2:0,real_installs:10000-i,review_count:10000-i,release_date:'2026-12-20',last_updated_date:'2026-12-22',release_status:'LIVE'}));
  games.push({...games[0],id:9000,publisher_id:2,publisher_name:'Studio Two',package_name:'com.game.secret',asin:'ASINSECRET',title:'Second scoped title',competitor_name:'Competitor Two',is_suspended:true,suspended_at:'2026-12-20',category:'Game'});
  games.push({...games[0],id:9001,publisher_id:3,publisher_name:'Suspended Studio',package_name:'com.game.suspended',asin:'ASINSUSP',title:'Suspended publisher title',is_suspended:true,suspended_at:'2026-12-21'});
  return {games,publishers,lists:[{id:10,name:'Competitor One'},{id:20,name:'Competitor Two'}],competitorGroups:[{id:5,list_ids:[10],publisher_ids:[1]}],summary:{},snapshots:[]};
}
test('first page bounds, complete catalogue search, total counts and continuation',()=>{
  const payload=fixture();
  const first=pageCatalogue(payload,'play',{limit:'100'});
  assert.equal(first.games.length,100);
  assert.equal(first.pagination.total,6202);
  assert.equal(first.pagination.appCounts.total,6203);
  assert.equal(first.pagination.scopedStats.allTimeUnique,6202);
  const next=pageCatalogue(payload,'play',{limit:'150',offset:'100',revision:first.pagination.revision});
  assert.equal(next.games.length,150);assert.equal(next.pagination.offset,100);
  assert.equal(next.publishers,undefined);
  assert.equal(new Set([...first.games,...next.games].map(g=>g.id)).size,250);
  for(const q of ['rare hidden gem','com.game.6200','Alias One','Competitor One']){
    const result=pageCatalogue(payload,'play',{q,limit:'100',revision:first.pagination.revision});
    assert.ok(result.pagination.total>0,q);
    if(q.startsWith('rare')||q.startsWith('com.')) assert.equal(result.games[0].package_name,'com.game.6200');
  }
  assert.equal(pageCatalogue(payload,'play',{q:'never exists'}).pagination.total,0);
});
test('date, price, account, category, status, sort and group filters precede pagination',()=>{
  const payload=fixture();
  assert.equal(pageCatalogue(payload,'play',{appType:'app'}).pagination.total,1);
  assert.equal(pageCatalogue(payload,'play',{pricing:'paid'}).games[0].package_name,'com.game.2');
  assert.equal(pageCatalogue(payload,'play',{list:'group_5',publisher:'Studio One'}).pagination.total,6201);
  assert.equal(pageCatalogue(payload,'play',{status:'suspended'}).pagination.total,1);
  assert.equal(pageCatalogue(payload,'play',{appType:'suspended_games'}).pagination.total,2);
  const dated=pageCatalogue(payload,'play',{dateBasis:'release_date',dateActive:'1',startMs:String(Date.parse('2026-12-21')),endMs:String(Date.parse('2026-12-30'))});
  assert.equal(dated.pagination.total,0);
  const updated=pageCatalogue(payload,'play',{dateBasis:'last_updated_date',dateActive:'1',startMs:String(Date.parse('2026-12-21'))});
  assert.equal(updated.pagination.total,6202);
  const amazon=pageCatalogue(payload,'amazon',{sort:'price_desc',limit:'1'});
  assert.equal(amazon.games[0].pricing,'paid');assert.equal(amazon.pagination.publisherStats.length,3);
  assert.equal(pageCatalogue(payload,'amazon',{q:'ASIN6200'}).games[0].title,'Rare Hidden Gem');
});
test('versions prevent mixing pages after mutation; explicit show all only includes matching rows',()=>{
  const old=fixture(), first=pageCatalogue(old,'play',{});
  const fresh=fixture();fresh.games.unshift({...fresh.games[0],id:77777,package_name:'com.new',real_installs:999999});
  const reset=pageCatalogue(fresh,'play',{revision:first.pagination.revision,offset:'100',limit:'150'});
  assert.equal(reset.pagination.offset,0);assert.ok(reset.publishers);assert.equal(reset.games[0].package_name,'com.new');
  const all=pageCatalogue(old,'play',{q:'Studio One',all:'1'});
  assert.equal(all.games.length,6201);assert.equal(all.pagination.hasMore,false);
});
test('export includes matches beyond first page and protects against spreadsheet formulas',()=>{
  const payload=fixture();payload.games[6200].title='=Rare Hidden Gem';
  const csv=catalogueCsv(payload,'play',{q:'studio one'});
  assert.equal(csv.split('\r\n').length,6202);
  assert.match(csv,/"'=Rare Hidden Gem"/);assert.match(csv,/com\.game\.6200/);
  assert.doesNotMatch(csv,/secret/);
});
test('admin-only country batch count uses full permitted data rather than loaded rows',()=>{
  const payload=fixture(), query={batch:'1',batchDays:'0',list:'10',publisher:'Studio One'};
  const admin=pageCatalogue(payload,'play',query,true);
  assert.equal(admin.pagination.batchCounts.list,6201);
  assert.equal(admin.pagination.batchCounts.publisher,6201);
  assert.equal(pageCatalogue(payload,'play',query,false).pagination.batchCounts,undefined);
});

test('country queue previews and catalogue date filters use store updates, not releases',()=>{
  const payload=fixture();
  const template=payload.games[0];
  payload.games=[
    {...template, package_name:'com.old.updated',release_date:'2020-01-01',last_updated_date:'2026-12-22'},
    {...template, package_name:'com.recent.old',release_date:'2026-12-22',last_updated_date:'2026-12-01'},
    {...template, package_name:'com.unknown',release_date:'2026-12-22',last_updated_date:null,updated:Date.parse('2026-12-22')},
    {...template, package_name:'com.future',release_date:'2026-12-22',last_updated_date:'2026-12-28'},
    {...template, package_name:'com.suspended',release_date:'2020-01-01',last_updated_date:'2026-12-22',is_suspended:true},
  ];
  const query={batch:'1',batchDays:'7',list:'10',publisher:'Studio One'};
  const counts=batchCounts(payload,makeQuery(payload,'play',query),query,new Date('2026-12-27T12:00Z'));
  assert.deepEqual(counts,{all:1,list:1,publisher:1});
  const window={dateActive:'1',startMs:String(Date.parse('2026-12-21')),endMs:String(Date.parse('2026-12-27T23:59:59.999Z'))};
  const defaultDate=pageCatalogue(payload,'play',window);
  assert.deepEqual(defaultDate.games.map(row=>row.package_name),['com.old.updated','com.suspended']);
  assert.equal(pageCatalogue(payload,'play',{...window,unknown:'1'}).pagination.total,3);
  assert.equal(pageCatalogue(payload,'play',{...window,dateBasis:'release_date'}).pagination.total,3);
});
test('group batch previews include non-com valid identifiers, exclude invalid names and deduplicate',()=>{
  const payload=fixture(), row=payload.games[0];
  payload.games=[{...row,package_name:'net.studio.game'},{...row,package_name:'org.studio.title'},
    {...row,package_name:'net.studio.game'},{...row,package_name:'invalid'},
    {...row,package_name:'game.valid',publisher_name:'Studio Two'},{...row,package_name:'net.suspended',is_suspended:true}];
  const q={list:'group_5',publisher:'Studio One',batch:'1'};
  assert.deepEqual(batchCounts(payload,makeQuery(payload,'play',q),q),{all:3,list:2,publisher:2});
});
test('CSV preserves original release and discovery, with separately named latest store update',()=>{
  const payload=fixture();
  payload.games=[{...payload.games[0],original_release_date:'2020-03-02',release_date:'2025-01-01',first_seen_at:'2026-11-20',last_updated_date:'2026-12-22'}];
  const lines=catalogueCsv(payload,'play',{}).split('\r\n');
  assert.match(lines[0],/"Last Updated Date"$/);assert.match(lines[1],/"2020-03-02","2026-11-20"/);
  assert.match(lines[1],/"2026-12-22"$/);
  assert.doesNotMatch(catalogueCsv(payload,'amazon',{}).split('\r\n')[0],/Last Updated Date/);
});

test('cached date keys preserve independent date bases and sort order across repeated queries',()=>{
  const payload=fixture();
  const template=payload.games[0];
  payload.games=[
    {...template,package_name:'com.date.one',last_updated_date:'2026-12-20',original_release_date:'2020-05-01',first_seen_at:'2026-12-10'},
    {...template,package_name:'com.date.two',last_updated_date:'2026-12-01',original_release_date:'2024-01-01',first_seen_at:'2026-12-22'},
    {...template,package_name:'com.date.unknown',last_updated_date:'2026-02-30',original_release_date:null,release_date:null,first_seen_at:null}
  ];
  const range={dateActive:'1',startMs:String(Date.parse('2026-12-15'))};
  const updated=pageCatalogue(payload,'play',{...range,sort:'last_updated'});
  assert.deepEqual(updated.games.map(row=>row.package_name),['com.date.one']);
  const revision=updated.pagination.revision;
  assert.deepEqual(pageCatalogue(payload,'play',{...range,dateBasis:'first_seen_at',revision}).games.map(row=>row.package_name),['com.date.two']);
  assert.deepEqual(pageCatalogue(payload,'play',{...range,unknown:'1',revision}).games.map(row=>row.package_name),['com.date.one','com.date.unknown']);
  assert.deepEqual(pageCatalogue(payload,'play',{dateBasis:'release_date',sort:'original_release',revision}).games.map(row=>row.package_name),['com.date.two','com.date.one','com.date.unknown']);
  assert.deepEqual(pageCatalogue(payload,'play',{...range,revision}).games.map(row=>row.package_name),['com.date.one']);
});

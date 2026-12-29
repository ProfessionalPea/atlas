const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createCatalogueSnapshots}=require('./CatalogueSnapshots');
const {pageCatalogue}=require('./CataloguePage');
const {createVersionedReadCache}=require('./VersionedReadCache');
const data = prefix => ({games:Array.from({length:400},(_,i)=>({id:i,publisher_name:'Studio',title:prefix+i,package_name:'net.studio.'+i,real_installs:400-i})),
  publishers:[{id:1,publisher_name:'Studio',list_ids:[]}],lists:[],competitorGroups:[],summary:{},snapshots:[]});
test('ordinary cache rotation preserves exact continuation, with no duplicates or missing rows',async()=>{
  let now=0;const cache=createVersionedReadCache({ttlMs:90,now:()=>now});
  const snapshots=createCatalogueSnapshots({ttlMs:300,now:()=>now});
  const old=await cache.read('scope:7',()=>data('Old'));
  const first=pageCatalogue(old,'play',{limit:'100'});
  snapshots.remember('scope:7',first.pagination.revision,old,snapshots.epoch());
  now=91;
  const fresh=await cache.read('scope:7',()=>data('New'));
  assert.notEqual(pageCatalogue(fresh,'play').pagination.revision,first.pagination.revision);
  const pinned=snapshots.resolve('scope:7',first.pagination.revision);
  const next=pageCatalogue(pinned,'play',{revision:first.pagination.revision,offset:'100',limit:'150'});
  assert.equal(next.games[0].title,'Old100');
  assert.equal(new Set([...first.games,...next.games].map(g=>g.id)).size,250);
  assert.equal(snapshots.resolve('scope:8',first.pagination.revision),undefined);
  now=301;assert.equal(snapshots.resolve('scope:7',first.pagination.revision),undefined);
});
test('snapshot invalidation and memory bounds fail closed',()=>{
  const snapshots=createCatalogueSnapshots({maxEntries:2,maxRows:800});
  const epoch=snapshots.epoch(), payload=data('');
  snapshots.remember('all','a',payload,epoch);
  snapshots.remember('all','b',payload,epoch);
  snapshots.remember('all','c',payload,epoch);
  assert.equal(snapshots.resolve('all','a'),undefined);
  assert.equal(snapshots.resolve('all','b'),payload);
  snapshots.invalidate();
  snapshots.remember('all','late',payload,epoch);
  assert.equal(snapshots.resolve('all','b'),undefined);
  assert.equal(snapshots.resolve('all','late'),undefined);
});

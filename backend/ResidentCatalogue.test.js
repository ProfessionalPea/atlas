const test = require('node:test');
const assert = require('node:assert/strict');
const {createResidentCatalogue,replaceRows} = require('./ResidentCatalogue');
test('warm reads coalesce and dirty publisher IDs merge without losing untouched games', async () => {
  let now = 1, full = 0, changes = 0;
  const c = createResidentCatalogue({now:()=>now,ttlMs:100,reconcileMs:1000});
  const loader = async (previous,ids) => {
    if (!previous) { full++; return {rows:[{id:1, title:'old'},{id:2,title:'still searchable'}]}; }
    changes++; assert.deepEqual(ids,[1]);
    return replaceRows(previous,{rows:[{id:1,title:'new'}]},ids,r=>r.id,(a,b)=>a.id-b.id);
  };
  await Promise.all(Array.from({length:8},()=>c.read(loader)));
  assert.equal(full,1);
  c.markDirty([1]); c.markDirty([1]);
  const result=await c.read(loader);
  assert.equal(changes,1); assert.equal(full,1);
  assert.deepEqual(result.rows.map(r=>r.title),['new','still searchable']);
  now=1200;
  await c.read(loader);
  assert.equal(full,2);
});
test('failed delta retained; hard invalidation does not republish outdated rows', async () => {
  const c=createResidentCatalogue();
  await c.read(async()=>({rows:[{id:1}]}));
  c.markDirty([1]);
  await assert.rejects(c.read(async()=>{throw new Error('offline');}),/offline/);
  let finish;
  const old=c.read(async (_,ids)=>{assert.deepEqual(ids,[1]);return new Promise(r=>finish=r);});
  await new Promise(r=>setImmediate(r));
  c.invalidate();
  const fresh=c.read(async(previous,ids)=>{assert.equal(previous,null);assert.equal(ids,null);return {rows:[{id:2}]}});
  finish({rows:[{id:1}]});
  await old;
  assert.deepEqual((await fresh).rows,[{id:2}]);
  assert.deepEqual(c.peek().rows,[{id:2}]);
});

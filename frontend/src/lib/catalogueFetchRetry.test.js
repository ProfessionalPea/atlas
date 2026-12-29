import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fetchCatalogueWithRetry,catalogueErrorMessage} from './catalogueFetchRetry.js';
const reply=(status,after=null)=>({status,headers:{get:()=>after}});
const immediate=async()=>{};
test('temporary read errors retry once, then return final result',async()=>{
  let attempts=0,delay=0;
  const result=await fetchCatalogueWithRetry(async()=>++attempts===1?reply(503,'2'):reply(200),'url',{}, {sleep:async ms=>{delay=ms;},random:()=>0});
  assert.equal(attempts,2);assert.equal(delay,2000);assert.equal(result.status,200);
  attempts=0;
  const failed=await fetchCatalogueWithRetry(async()=>{attempts++;return reply(500);},'url',{}, {sleep:immediate});
  assert.equal(attempts,2);assert.equal(failed.status,500);
});
test('never retry unauthorized, rate limited, or expired continuation requests',async()=>{
  for(const status of [401,403,429,409]) {
    let attempts=0;
    const result=await fetchCatalogueWithRetry(async()=>{attempts++;return reply(status);},'url',{}, {append:true,sleep:immediate});
    assert.equal(attempts,1);assert.equal(result.status,status);
  }
});
test('new query aborts pending retry; first-page revision conflict recovers',async()=>{
  let attempts=0;
  const controller=new AbortController();
  await assert.rejects(fetchCatalogueWithRetry(async()=>{attempts++;return reply(503);},'url',{signal:controller.signal},{sleep:async()=>controller.abort()}),{name:'AbortError'});
  assert.equal(attempts,1);
  attempts=0;
  const result=await fetchCatalogueWithRetry(async()=>++attempts===1?reply(409):reply(200),'url',{}, {sleep:immediate});
  assert.equal(result.status,200);assert.equal(attempts,2);
  assert.match(catalogueErrorMessage(503,false,true),/last loaded results/);
});

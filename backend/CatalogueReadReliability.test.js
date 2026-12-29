const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readCatalogueQueries,isTransientCatalogueError,catalogueReadError}=require('./CatalogueReadReliability');
test('catalogue read limits pool fanout and preserves query order', async()=>{
  let concurrent=0,max=0;
  const tasks=Array.from({length:9},(_,i)=>async()=>{
    concurrent++;max=Math.max(max,concurrent);
    await new Promise(r=>setTimeout(r,(9-i)*2));
    concurrent--;return i;
  });
  const result=await readCatalogueQueries(tasks);
  assert.equal(max,4);assert.deepEqual([...result],[0,1,2,3,4,5,6,7,8]);assert.ok(result.loadedAt>0);
});
test('failed query drains other started queries and stops admitting more',async()=>{
  let release, finished=false, started=0;
  const tasks=[()=>{started++;throw Error('db unavailable');},
    ()=>{started++;return new Promise(r=>{release=r;});},()=>{started++;return 3;}];
  // Let both workers enter before the first rejection arrives.
  tasks[0]=async()=>{started++;await Promise.resolve();throw Error('db unavailable');};
  const pending=readCatalogueQueries(tasks,2);
  const observed=pending.catch(e=>{finished=true;return e;});
  await new Promise(r=>setImmediate(r));
  assert.equal(finished,false);assert.equal(started,2);
  release(2);
  assert.match((await observed).message,/db unavailable/);assert.equal(started,2);
});
test('temporary DB outage receives 503, programming errors receive 500',()=>{
  for (const error of [{code:'57014'},{code:'ECONNRESET'},{code:'08006'},{message:'timeout exceeded when trying to connect'}]) assert.equal(isTransientCatalogueError(error),true);
  assert.equal(isTransientCatalogueError({code:'42703',message:'column not found'}),false);
  const response={headers:{},set(k,v){this.headers[k]=v;return this;},status(n){this.statusCode=n;return this;},json(body){this.body=body;return this;}};
  catalogueReadError(response,'Play',{totalCount:4,idleCount:0,waitingCount:2},{code:'57014',message:'canceling statement due to statement timeout'});
  assert.equal(response.statusCode,503);assert.equal(response.headers['Retry-After'],'2');
  assert.equal(response.body.code,'ATLAS_CATALOGUE_TEMPORARILY_UNAVAILABLE');
  catalogueReadError(response,'Amazon',{}, {code:'42703',message:'column not found'});
  assert.equal(response.statusCode,500);assert.equal(response.body.code,'ATLAS_CATALOGUE_READ_FAILED');
});

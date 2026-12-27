const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createSessionStore,readToken}=require('./SessionStore');
const {createLimiter,createConcurrency}=require('./RequestLimits');
const {decodeBase32,codeAt,verifyMfa}=require('./AdministratorMfa');
test('opaque sessions store hashes, cache briefly, and revoke on logout or version change',async()=>{
  let now=100000;let version=1;const rows=new Map();
  const pool={query:async(sql,args)=>{
    if(sql.startsWith('INSERT')){rows.set(args[0],{id:args[1],token_version:args[2],expires_at:args[3]});return {};}
    if(sql.startsWith('DELETE')){rows.delete(args[0]);return {};}
    const row=rows.get(args[0]);return {rows:row&&row.token_version===version&&row.expires_at.getTime()>now?[row]:[]};
  }};
  const store=createSessionStore(pool,{now:()=>now,cacheMs:5000});const first=await store.create({id:7,role:'admin',token_version:1});
  assert.equal(first.token.length,43);assert.equal(rows.has(first.token),false);assert.equal(rows.has(first.cacheScope),true);
  assert.equal((await store.resolve(first.token)).id,7);await store.revoke(first.token);assert.equal(await store.resolve(first.token),null);
  const second=await store.create({id:7,role:'view-only',token_version:1});assert.equal((await store.resolve(second.token)).id,7);
  version=2;now+=5001;assert.equal(await store.resolve(second.token),null);
  assert.equal(await store.resolve('old.signed.token'),null);
  assert.equal(readToken({headers:{cookie:'atlas_session='+second.token},get:()=> 'cookie'}),second.token);
});
test('rate and concurrency limits bound work and recover',async()=>{
  let now=0;const limiter=createLimiter({max:2,capacity:1,windowMs:1000,now:()=>now});
  assert.equal(limiter.take('a').ok,true);assert.equal(limiter.take('a').ok,true);assert.equal(limiter.take('a').ok,false);assert.equal(limiter.take('b').ok,false);
  now=1001;assert.equal(limiter.take('b').ok,true);assert.equal(limiter.size(),1);
  const gate=createConcurrency(1);let release;const started=gate(()=>new Promise(r=>{release=r;}));assert.equal(await gate(()=>1),null);release(2);assert.equal(await started,2);assert.equal(await gate(()=>3),3);
});
test('administrator TOTP rejects replay and invalid codes',async()=>{
  const secret=decodeBase32('A'.repeat(32));let last=-1;
  const pool={query:async(_sql,[id,counter])=>{if(counter<=last)return {rowCount:0};last=counter;return {rowCount:1};}};
  const time=3000000;const code=codeAt(secret,Math.floor(time/30000));
  assert.equal(await verifyMfa(pool,{id:1},secret,'invalid',time),false);
  assert.equal(await verifyMfa(pool,{id:1},secret,code,time),true);
  assert.equal(await verifyMfa(pool,{id:1},secret,code,time),false);
});

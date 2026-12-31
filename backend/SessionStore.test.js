const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createSessionStore,readToken,initializeSessions}=require('./SessionStore');
const {createLimiter,createConcurrency}=require('./RequestLimits');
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

test('session startup creates only session and audit security storage',async()=>{
  const statements=[];
  await initializeSessions({query: async sql=>{statements.push(sql);return {rows:[]};}});
  const ddl=statements.join('\n');
  assert.match(ddl,/CREATE TABLE IF NOT EXISTS atlas_sessions/);
  assert.match(ddl,/CREATE TABLE IF NOT EXISTS atlas_security_events/);
  assert.doesNotMatch(ddl,/atlas_mfa_counters|DROP TABLE/i);
});

test('an expired auth cache does not silently grant access on database failure',async()=>{
  let time=0, unavailable=false;
  const pool={query:async(sql)=>{if(sql.startsWith('INSERT'))return {};if(unavailable)throw new Error('database down');return {rows:[{id:7,expires_at:new Date(100000)}]};}};
  const store=createSessionStore(pool,{now:()=>time,cacheMs:5000});
  const {token}=await store.create({id:7,role:'admin'});
  assert.equal((await store.resolve(token)).id,7);
  time+=5001;unavailable=true;
  await assert.rejects(store.resolve(token),/database down/);
  unavailable=false;
  assert.equal((await store.resolve(token)).id,7);
});

test('concurrent expired cache checks share one database auth lookup without extending TTL',async()=>{
  let time=0,calls=0,resolveLookup;
  const pool={query:async sql=>{if(sql.startsWith('INSERT'))return {};calls++;return new Promise(r=>resolveLookup=r);}};
  const store=createSessionStore(pool,{now:()=>time});
  const {token}=await store.create({id:7,role:'admin'});
  const requests=Array.from({length:8},()=>store.resolve(token));
  await new Promise(r=>setImmediate(r));assert.equal(calls,1);
  resolveLookup({rows:[{id:7,expires_at:new Date(100000)}]});
  assert.deepEqual((await Promise.all(requests)).map(r=>r.id),Array(8).fill(7));
  time=5001;
  const next=store.resolve(token);await new Promise(r=>setImmediate(r));assert.equal(calls,2);
  resolveLookup({rows:[]});assert.equal(await next,null);
});

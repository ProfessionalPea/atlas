const {test}=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const {canAccess,requireApiAccess,allowedIds,scopeCatalogRows,scopeGroup,canSaveLookup,validStoredPermissions}=require('./AccessPolicy');
const reader={role:'view-only',permissions:{allowedTabs:['playStore'],allowedCompetitorIds:[7],canLookupSave:false}};
test('explicit API allowlist denies case and trailing-slash bypasses, unknown routes and writes',()=>{
  for(const path of ['/admin/users','/ADMIN/USERS/','/play/overview/../admin','/play/games/x/delete','/future-route','/amazon/overview','/summary/market-pulse']) assert.equal(canAccess(reader,'GET',path),false,path);
  assert.equal(canAccess(reader,'GET','/PLAY/OVERVIEW/'),true);
  assert.equal(canAccess(reader,'POST','/play/lookup/save/'),false);
  assert.equal(canAccess({...reader,permissions:{...reader.permissions,canLookupSave:true}},'POST','/PLAY/LOOKUP/SAVE/'),true);
  assert.equal(canAccess(reader,'POST','/play/overview'),false);
  assert.equal(canAccess(null,'GET','/play/overview'),false);
  assert.equal(canAccess({role:'unexpected'},'GET','/play/overview'),false);
  assert.equal(canAccess({role:'admin'},'DELETE','/admin/users/1'),true);
});
test('real Express requests cannot bypass restricted routes using route spelling',async()=>{
  const app=express(); app.use('/api',requireApiAccess(async req=>req.get('x-test')==='admin'?{role:'admin'}:req.get('x-test')==='reader'?reader:null));
  app.get('/api/admin/users',(_req,res)=>res.json({secret:true})); app.get('/api/play/overview',(_req,res)=>res.json({catalog:true}));
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  try{const url='http://127.0.0.1:'+server.address().port;for(const [path,identity,status] of [['/api/admin/users','',401],['/api/ADMIN/USERS/','reader',403],['/api/play/overview','reader',200],['/api/admin/users','admin',200]]){const response=await fetch(url+path,{headers:{'x-test':identity}});assert.equal(response.status,status);await response.text();}}finally{server.closeAllConnections();server.close();}
});
test('scopes use competitor membership, not colliding list IDs, and filter group names',()=>{
  const scoped=scopeCatalogRows(new Set([7]),[{id:7,competitor_id:9},{id:15,competitor_id:7}],[{list_id:7,publisher_id:1},{list_id:15,publisher_id:2}],[{id:1},{id:2}],[{publisher_id:1},{publisher_id:2}]);
  assert.deepEqual(scoped.games,[{publisher_id:2}]);assert.deepEqual(scoped.lists,[{id:15,competitor_id:7}]);
  assert.deepEqual(scopeGroup({competitor_ids:[9,7],competitor_names:['hidden','visible']},new Set([7])),{competitor_ids:[7],competitor_names:['visible']});
  assert.deepEqual(allowedIds({permissions:{allowedCompetitorIds:['bad']}}),[]);
  assert.equal(validStoredPermissions({allowed_tabs:['typo']}),false);
});
test('restricted lookup requires a permitted destination before any write',async()=>{
  const pool={query:async(sql,params)=>{assert.match(sql,/competitor_id=ANY/);assert.deepEqual(params[1],[7]);return {rows:params[0]===15?[{}]:[]};}};
  assert.equal(await canSaveLookup(pool,reader,null),false);
  assert.equal(await canSaveLookup(pool,reader,7),false);
  assert.equal(await canSaveLookup(pool,reader,15),true);
});

test('session store outage returns 503 without authorizing or claiming expiration; recovery and revocation are distinct',async()=>{
  let state='outage', protectedReads=0;
  const {requireValidatedSession}=require('./AccessPolicy');
  const resolve=async()=>{if(state==='outage')throw Object.assign(new Error('database connection failed'),{code:'ETIMEDOUT'});return state==='active'?reader:null;};
  const app=express();
  app.get('/api/auth/me',async(req,res)=>{const user=await requireValidatedSession(resolve,req,res);if(user)res.json({user});});
  app.use('/api',requireApiAccess(resolve));
  app.get('/api/play/overview',(_req,res)=>{protectedReads++;res.json({catalog:true});});
  const server=app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  try {
    const base='http://127.0.0.1:'+server.address().port;
    for(const path of ['/api/auth/me','/api/play/overview']){
      const response=await fetch(base+path);
      assert.equal(response.status,503);assert.equal(response.headers.get('Retry-After'),'5');assert.equal((await response.json()).code,'ATLAS_SESSION_UNAVAILABLE');
    }
    assert.equal(protectedReads,0);
    state='active';
    for(const path of ['/api/auth/me','/api/play/overview'])assert.equal((await fetch(base+path)).status,200);
    assert.equal(protectedReads,1);
    state='revoked';
    for(const path of ['/api/auth/me','/api/play/overview']){
      const response=await fetch(base+path);
      assert.equal(response.status,401);assert.equal((await response.json()).code,'ATLAS_SESSION_INVALID');
    }
    assert.equal(protectedReads,1);
  } finally { server.closeAllConnections();server.close(); }
});

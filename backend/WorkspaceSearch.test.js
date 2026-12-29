const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createWorkspaceSearch,invalidateWorkspaceSearch}=require('./WorkspaceSearch');
const {canAccess}=require('./AccessPolicy');
function caller(handler) {
  return async (user,q) => {
    const result={status:200};
    const res={set(){return this;},status(code){result.status=code;return this;},json(body){result.body=body;return this;}};
    await handler({user,query:{q}},res);return result;
  };
}
test('global search scopes database query by allowed stores and competitor IDs, caches repeated queries only within scope',async()=>{
  invalidateWorkspaceSearch();
  const calls=[];
  const handler=createWorkspaceSearch({query:async(sql,params)=>{
    calls.push({sql,params});
    return {rows:[{play_games:sql.includes('play_scoped')?[{package_name:'net.example.game',title:'Hidden title'}]:[],
      amazon_games:sql.includes('amazon_scoped')?[{asin:'B01',title:'Amazon title'}]:[],
      play_publishers:[],amazon_publishers:[],competitors:[]}]};
  }});
  const call=caller(handler);
  const play={role:'view-only',permissions:{allowedTabs:['playStore'],allowedCompetitorIds:[7]}};
  const amazon={role:'view-only',permissions:{allowedTabs:['amazon'],allowedCompetitorIds:[9]}};
  const [reader, repeat]=await Promise.all([call(play,'Hidden'),call(play,'Hidden')]);
  assert.deepEqual(reader,repeat);assert.equal(calls.length,1);
  assert.equal(reader.body.games[0].package_name,'net.example.game');
  assert.deepEqual(calls[0].params,['hidden',[7]]);
  assert.match(calls[0].sql,/competitor_id=ANY\(\$2::int\[\]\)/);assert.doesNotMatch(calls[0].sql,/amazon_scoped/);
  assert.match(calls[0].sql,/JOIN games g/);assert.match(calls[0].sql,/LIMIT 5/);
  const other=await call(amazon,'Hidden');
  assert.deepEqual(other.body.games.map(g=>g.asin),['B01']);assert.doesNotMatch(calls[1].sql,/play_scoped/);
  assert.deepEqual(calls[1].params,['hidden',[9]]);
  const admin=await call({role:'admin'},'Hidden');
  assert.equal(admin.body.games.length,2);assert.equal(calls[2].params[1],null);
  invalidateWorkspaceSearch();await call(play,'Hidden');assert.equal(calls.length,4);
  assert.equal(canAccess(play,'GET','/workspace-search'),true);
  assert.equal(canAccess(play,'POST','/workspace-search'),false);
});
test('global search fails closed for invalid scope, unrelated tabs, unauthenticated requests and short/oversized terms',async()=>{
  const call=caller(createWorkspaceSearch({query:async()=>{throw Error('must not query');}}));
  assert.equal((await call(null,'game')).status,401);
  for(const [user,term] of [[{role:'view-only',permissions:{allowedCompetitorIds:['invalid']}},'game'],
    [{role:'view-only',permissions:{allowedTabs:['collections']}},'game'],[{role:'admin'},'x'],[{role:'admin'},'x'.repeat(161)]]) {
    const result=await call(user,term);assert.deepEqual(result.body,{games:[],publishers:[],competitors:[]});
  }
});

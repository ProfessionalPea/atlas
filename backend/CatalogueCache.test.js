const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerPlayStoreRoutes, invalidatePlayOverviewCache, refreshCountryCatalogue, refreshPlayPublisherCatalogue } = require('./PlayStoreIntelligence');
const { registerAmazonRoutes, invalidateAmazonOverviewCache } = require('./AmazonIntelligence');

for (const [platform, register, invalidate, expectedQueries] of [
  ['play', registerPlayStoreRoutes, invalidatePlayOverviewCache, 9],
  ['amazon', registerAmazonRoutes, invalidateAmazonOverviewCache, 6]
]) {
  test(platform + ': concurrent admin and scoped catalogues share raw reads, never scope-specific results', async () => {
    invalidate();
    let handler, calls = 0, fullGameReads = 0, deltaGameReads = 0;
    const noop = () => {};
    const app = { locals: {}, use: noop, post: noop, put: noop, delete: noop, patch: noop,
      get(path, fn) { if (path === '/api/' + platform + '/overview') handler = fn; } };
    const pubs = [{id: 11, publisher_name: 'One', total_games: 1}, {id: 22, publisher_name: 'Two', total_games: 1}];
    const lists = [{id: 111, competitor_id: 7, name: 'First'}, {id: 222, competitor_id: 9, name: 'Second'}];
    const memberships = [{list_id: 111, publisher_id: 11}, {list_id: 222, publisher_id: 22}];
    const games = pubs.map(p => ({id: p.id, publisher_id: p.id, publisher_name: p.publisher_name,
      title: 'Example ' + p.id, package_name: 'com.example.game' + p.id, asin: 'asin' + p.id}));
    const groups = [{id: 123, name: 'Group', competitor_ids: [7,9], competitor_names: ['First','Second']}];
    const pool = {async query(sql, args = []) {
      calls++;
      if (sql.includes('FROM competitor_groups')) return {rows: groups};
      if (sql.includes('FROM account_games') || sql.includes('FROM amazon_games')) {
        if (args.length) { deltaGameReads++; return {rows: games.filter(g => args[0].includes(g.publisher_id))}; }
        fullGameReads++; return {rows: games};
      }
      if (sql.includes('FROM ' + platform + '_list_publishers')) return {rows: memberships};
      if (sql.includes('FROM ' + platform + '_publishers')) return {rows: pubs};
      if (sql.includes('FROM ' + platform + '_lists')) return {rows: lists};
      if (sql.includes('FROM ' + platform + '_scan_snapshots')) return {rows: [{publisher_id: 11},{publisher_id: 22}]};
      return {rows: []};
    }};
    register({app,pool});
    async function call(user, query = {}, etag, expectedStatus = 200) {
      const result = {status: 200, headers: {}};
      const res = {set(k,v){result.headers[k]=v;return this;},status(s){result.status=s;return this;},
        json(body){result.body=body;return this;},end(){return this;}};
      await handler({user,query,get(){return etag;}},res);
      assert.equal(result.status, expectedStatus, JSON.stringify(result.body));
      return result;
    }
    const reader = ids => ({role:'view-only',permissions:{allowedCompetitorIds:ids}});
    const admin = {role:'admin'};
    const [one, all, two, invalid] = await Promise.all([call(reader([7])),call(admin),call(reader([9])),call(reader(['bad']))]);
    assert.equal(calls,expectedQueries);
    for (const [result, expected] of [[one,[11]],[two,[22]],[all,[11,22]],[invalid,[]]]) {
      assert.deepEqual(result.body.publishers.map(p=>p.id),expected);
      assert.deepEqual(result.body.games.map(g=>g.publisher_id),expected);
      assert.equal(result.body.summary.totalGames,expected.length);
    }
    assert.deepEqual(one.body.competitorGroups[0].competitor_ids,[7]);
    assert.deepEqual(two.body.competitorGroups[0].competitor_names,['Second']);
    assert.equal((await call(admin)).body.games.length,2);
    assert.equal(calls,expectedQueries);
    const [adminPage, readerPage, otherPage] = await Promise.all([
      call(admin,{paged:'1',limit:'1'}),
      call(reader([7]),{paged:'1',q:'Example 22'}),
      call(reader([9]),{paged:'1',q:'Example 22'})
    ]);
    assert.equal(adminPage.body.pagination.total,2);
    assert.equal(adminPage.body.games.length,1);
    assert.equal(readerPage.body.pagination.total,0);
    assert.equal(otherPage.body.pagination.total,1);
    assert.equal(otherPage.body.games[0].publisher_id,22);
    assert.equal(calls,expectedQueries);
    const continuation = {paged:'1',offset:'1',limit:'1',revision:adminPage.body.pagination.revision};
    assert.equal((await call(admin,continuation)).body.pagination.offset,1);
    assert.equal(calls,expectedQueries);
    if (platform === 'play') {
      refreshCountryCatalogue();
      assert.equal((await call(admin,continuation)).body.pagination.offset,1);
      assert.equal(calls,expectedQueries, 'country scan does not discard the prior snapshot');
    }
    assert.equal((await call(reader([7]),continuation,undefined,409)).body.code,'ATLAS_CATALOGUE_EXPIRED');
    assert.equal((await call(admin,{fresh:'1'},all.headers.ETag)).body.games.length,2);
    assert.equal(calls,expectedQueries*2);
    invalidate();
    assert.equal((await call(admin,continuation,undefined,409)).body.code,'ATLAS_CATALOGUE_EXPIRED');
    assert.equal((await call(reader([9]))).body.games.length,1);
    assert.equal(calls,expectedQueries*3);
    if (platform === 'play') {
      games.push({id: 33, publisher_id: 11, publisher_name: 'One', title:'New game', package_name:'org.new.game'});
      refreshPlayPublisherCatalogue([11]);
      const beforeFull = fullGameReads;
      const next = await call(admin,{paged:'1',fresh:'1',scanRefresh:'1',q:'org.new.game'});
      assert.equal(next.body.pagination.total,1);
      assert.equal(next.body.games[0].package_name,'org.new.game');
      assert.equal(fullGameReads,beforeFull);
      assert.equal(deltaGameReads,1);
      const untouched = await call(reader([9]),{paged:'1',fresh:'1',scanRefresh:'1',q:'Example 22'});
      assert.equal(untouched.body.pagination.total,1);
    }
  });
}

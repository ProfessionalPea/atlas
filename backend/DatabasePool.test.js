const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { poolOptions, createResilientPool, runScanWithDatabaseRecovery, runWithoutScanRecovery, isConnectivityError } = require('./DatabasePool');
const { persistCountryScan } = require('./CountryScanPersistence');

const url = 'postgresql://example:example@aws-0-us-east-2.pooler.supabase.com:6543/postgres';
const config = { connectionString: url, ssl: { rejectUnauthorized: true } };
const failure = code => Object.assign(new Error(code), { code });
const quiet = { info() {}, warn() {} };
function fixture(env = {}) {
  const configs = poolOptions(config, env), attempts = [], statements = [], pools = [];
  let clock = 10000;
  const blocked = new Set(), queryFailure = new Map();
  const makePool = opts => {
    const port = new URL(opts.connectionString).port;
    const pool = new EventEmitter();
    Object.assign(pool, {
      totalCount: 1, idleCount: 1, waitingCount: 0, ended: false,
      async connect() {
        attempts.push(port);
        if (blocked.has(port)) throw failure('ETIMEDOUT');
        let released = false;
        return {
          async query(q) {
            const text = typeof q === 'string' ? q : q.text;
            statements.push([port, text]);
            if (queryFailure.get(text)) throw queryFailure.get(text);
            return { rows: [{ ok: 1 }] };
          },
          release() { assert.equal(released, false); released = true; }
        };
      },
      async end() { pool.ended = true; }
    });
    pools.push(pool);
    return pool;
  };
  const pool = createResilientPool(configs, { makePool, now: () => clock, sleep: async ms => { clock += ms; }, logger: quiet, cooldownMs: 100 });
  return { pool, configs, attempts, statements, pools, blocked, queryFailure, advance: ms => { clock += ms; } };
}
test('auto prefers 5432, never rewrites direct host, caps only session mode and preserves TLS', () => {
  const c = poolOptions(config, { ATLAS_DB_POOL_MAX: '30' });
  assert.deepEqual(c.map(x => [x.mode, new URL(x.options.connectionString).port, x.options.max]), [['session','5432',5],['transaction','6543',30]]);
  assert.equal(c[0].options.ssl.rejectUnauthorized, true);
  assert.deepEqual(poolOptions(config, { ATLAS_DB_POOLER_MODE: 'transaction' }).map(x=>x.mode), ['transaction']);
  const direct = poolOptions({connectionString:'postgresql://localhost:5432/db'}, { ATLAS_DB_POOLER_MODE:'session' });
  assert.equal(direct[0].options.connectionString, 'postgresql://localhost:5432/db');
  assert.throws(() => poolOptions(config,{ ATLAS_DB_POOLER_MODE:'oops' }), /ATLAS_DB_POOLER_MODE/);
});
test('initial transaction port outage switches once, concurrent requests share the replacement', async () => {
  const f = fixture({ATLAS_DB_POOLER_PREFERRED:'transaction'});
  f.blocked.add('6543');
  await Promise.all([f.pool.query('SELECT alpha'),f.pool.query('SELECT beta'),f.pool.query('SELECT gamma')]);
  assert.equal(f.pool.snapshot().mode,'session');
  assert.equal(f.pool.snapshot().database,'online');
  assert.equal(f.attempts.filter(p=>p==='6543').length,1);
  assert.equal(f.pools.length,2);
  assert.equal(f.statements.filter(([p,q])=>q==='SELECT 1').length,1);
  await f.pool.end();
});
test('runtime outage fails over before dispatch and drains old pool', async () => {
  const f=fixture();
  await f.pool.query('SELECT warm');
  f.blocked.add('5432');
  await Promise.all([f.pool.query('INSERT item'), f.pool.query('INSERT other')]);
  assert.equal(f.pool.snapshot().mode,'transaction');
  assert.equal(f.pools.length,2);
  assert.equal(f.pools[0].ended,true);
  assert.deepEqual(f.statements.filter(([,q])=>q.startsWith('INSERT')).map(([p])=>p),['6543','6543']);
  await f.pool.end();
});
test('ambiguous write is never replayed after dispatch', async () => {
  const f=fixture();
  await f.pool.query('SELECT warm');
  f.queryFailure.set('INSERT item',failure('ECONNRESET'));
  await assert.rejects(runScanWithDatabaseRecovery({},()=>f.pool.query('INSERT item')),/ECONNRESET/);
  assert.equal(f.statements.filter(([,q])=>q==='INSERT item').length,1);
  assert.equal(f.pools.length,1);
  await f.pool.end();
});
test('both ports down: foreground fails, background resumes on acquisition within budget', async () => {
  const f=fixture();
  f.blocked.add('5432'); f.blocked.add('6543');
  await assert.rejects(f.pool.query('INSERT item'),{code:'ATLAS_DB_UNAVAILABLE'});
  assert.equal(f.pool.snapshot().database,'unavailable');
  let waiting=0,resumed=0;
  await runScanWithDatabaseRecovery({
    waitMs:1000,onWait:()=>{ waiting++; f.blocked.delete('5432'); },onResume:()=>resumed++
  },()=>f.pool.query('INSERT item'));
  assert.equal(waiting,1);assert.equal(resumed,1);
  assert.equal(f.statements.filter(([,q])=>q==='INSERT item').length,1);
  await f.pool.end();
});
test('local saturation and auth/TLS errors never trigger alternate listeners', async () => {
  const f=fixture();
  await f.pool.query('SELECT warm');
  f.pools[0].totalCount=5;f.pools[0].idleCount=0;f.blocked.add('5432');
  await assert.rejects(f.pool.query('SELECT next'),/ETIMEDOUT/);
  assert.equal(f.pools.length,1);
  await f.pool.end();
  let calls=0;
  const p=createResilientPool(poolOptions(config),{ logger:quiet, makePool:()=>({connect:async()=>{calls++;throw failure('28P01');},end:async()=>{}}) });
  await assert.rejects(p.query('SELECT 1'),{code:'28P01'});
  assert.equal(calls,1);
  await p.end();
});
test('database health probes coalesce; cancelled recovery stops before dispatch', async () => {
  const f=fixture();
  await Promise.all([f.pool.probe(), f.pool.probe()]);
  assert.equal(f.statements.filter(([,q])=>q==='SELECT 1').length,2); // initialization + shared probe
  f.blocked.add('5432');f.blocked.add('6543');
  let cancel=false;
  await assert.rejects(runScanWithDatabaseRecovery({onWait:()=>cancel=true,isCancelled:()=>cancel},()=>f.pool.query('INSERT cancelled')));
  assert.equal(f.statements.some(([,q])=>q==='INSERT cancelled'),false);
  await f.pool.end();
});
test('country save checks existing checkpoint after uncertain commit; never repeats committed writes', async () => {
  let status='running', commits=0,writes=0,releases=0;
  const pool={async connect(){return {async query(q){
    if(q.includes('FOR UPDATE'))return {rows:[{status}]};
    if(q==='COMMIT'){commits++;status='complete';if(commits===1)throw failure('ECONNRESET');}
    return {rows:[]};
  },release(){releases++;}};}};
  await persistCountryScan(pool,42,async()=>{writes++;},{sleep:async()=>{}});
  assert.equal(writes,1);assert.equal(commits,2);assert.equal(releases,2);
});
test('country save retries rolled back network failure but not SQL errors', async () => {
  let writes=0;
  const pool={connect:async()=>({query:async q=>q.includes('FOR UPDATE')?{rows:[{status:'running'}]}:{rows:[]},release(){}})};
  await persistCountryScan(pool,1,async()=>{if(++writes===1)throw failure('ECONNRESET');},{sleep:async()=>{}});
  assert.equal(writes,2);
  writes=0;
  await assert.rejects(persistCountryScan(pool,1,async()=>{writes++;throw failure('42703');},{sleep:async()=>{}}),{code:'42703'});
  assert.equal(writes,1);
  assert.equal(isConnectivityError(failure('42703')),false);
});

test('shared reads and timed optional operations do not inherit background scan waits', async () => {
  const f=fixture();
  f.blocked.add('5432'); f.blocked.add('6543');
  let waiting=0;
  await assert.rejects(runScanWithDatabaseRecovery({onWait:()=>waiting++},()=>runWithoutScanRecovery(()=>f.pool.query('SELECT foreground'))),{code:'ATLAS_DB_UNAVAILABLE'});
  assert.equal(waiting,0);
  await f.pool.end();
});

test('background scan checkouts leave two foreground slots available', async () => {
  const {runBackgroundDatabaseWork}=require('./DatabasePool');
  const f=fixture();
  await f.pool.query('SELECT warm');
  const clients=await Promise.all(Array.from({length:3},()=>runBackgroundDatabaseWork(()=>f.pool.connect())));
  let queued=false;
  const fourth=runBackgroundDatabaseWork(()=>f.pool.connect()).then(c=>{queued=true;return c;});
  await new Promise(r=>setImmediate(r));
  assert.equal(queued,false);
  const foreground=await f.pool.connect();
  foreground.release();
  clients[0].release();
  (await fourth).release();
  clients.slice(1).forEach(c=>c.release());
  await f.pool.end();
});

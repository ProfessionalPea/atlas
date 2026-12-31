const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const {runAbortableStoreRequest,createStoreRequestPolicy,classifyStoreError,isRetryableStoreError} = require('./PlayScanReliability');
test('actual got 11 HTTP socket is aborted; timeout does not leave a request in flight',async()=>{
  const got = require(require.resolve('got',{paths:[path.dirname(require.resolve('google-play-scraper'))]}));
  let closedResolve, receivedResolve;
  const closed=new Promise(r=>closedResolve=r), received=new Promise(r=>receivedResolve=r);
  const server=http.createServer((_req,res)=>{receivedResolve();res.once('close',closedResolve);});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try {
    const work=runAbortableStoreRequest(opts=>got('http://127.0.0.1:'+server.address().port,opts),{timeoutMs:300,label:'publisher'});
    await received;
    await assert.rejects(work,{code:'PLAY_SCAN_TIMEOUT'});
    await Promise.race([closed,new Promise((_,reject)=>setTimeout(()=>reject(new Error('socket did not close')),1000))]);
  } finally {server.closeAllConnections?.();await new Promise(r=>server.close(r));}
});
test('cancellation stops before dispatch and adaptive limits recover gradually',async()=>{
  let called=false;
  await assert.rejects(runAbortableStoreRequest(()=>{called=true},{isCancelled:()=>true}),{code:'PLAY_SCAN_CANCELLED'});
  assert.equal(called,false);
  const policy=createStoreRequestPolicy(8);
  assert.equal(policy.limit,8);
  const timeout=Object.assign(new Error('timed out'),{code:'PLAY_SCAN_TIMEOUT'});
  assert.equal(policy.failure(timeout),500); assert.equal(policy.limit,4); assert.equal(policy.timeout,22000);
  assert.equal(policy.failure({status:429}),2000); assert.equal(policy.limit,2);
  for(let i=0;i<8;i++)policy.success();
  assert.equal(policy.limit,3);
  assert.equal(classifyStoreError({status:404}), 'not_found');
  assert.equal(isRetryableStoreError({status:404}),false);
  assert.equal(isRetryableStoreError({message:'ECONNRESET'}),true);
});

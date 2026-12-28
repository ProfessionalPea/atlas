import test from "node:test";
import assert from "node:assert/strict";
import { atlasFetch, isInvalidSession } from "../src/lib/atlasFetch.js";

test("only the explicit invalid-session status and code establish invalid credentials",async()=>{
  for (const response of [
    new Response('{"code":"ATLAS_SESSION_UNAVAILABLE"}',{status:503}),
    new Response('{"error":"Unauthorized"}',{status:401}),
    new Response('<html>Proxy error</html>',{status:401}),
    new Response('{"code":"ATLAS_SESSION_INVALID"}',{status:403})
  ]) assert.equal(await isInvalidSession(response),false);
  const response=new Response('{"code":"ATLAS_SESSION_INVALID"}',{status:401});
  assert.equal(await isInvalidSession(response),true);
  assert.equal((await response.json()).code,"ATLAS_SESSION_INVALID");
});
test("temporary failure and rejected fetch retain the session; confirmed current-session revocation dispatches once",async()=>{
  const saved={fetch:globalThis.fetch,localStorage:globalThis.localStorage,window:globalThis.window,CustomEvent:globalThis.CustomEvent};
  let token="session-a", events=[];
  Object.defineProperty(globalThis,"localStorage",{value:{getItem:()=>token},configurable:true});
  globalThis.window={dispatchEvent:e=>events.push(e.type)};
  globalThis.CustomEvent=class{constructor(type){this.type=type;}};
  try{
    globalThis.fetch=async()=>new Response('{"code":"ATLAS_SESSION_UNAVAILABLE"}',{status:503});
    assert.equal((await atlasFetch('/api/play/overview')).status,503);
    globalThis.fetch=async()=>{throw new Error("network down")};
    await assert.rejects(atlasFetch('/api/auth/me'),/network down/);
    globalThis.fetch=async()=>new Response('{"error":"Unauthorized"}',{status:401});
    await atlasFetch('/api/play/overview');
    assert.equal(events.length,0);assert.equal(token,"session-a");
    globalThis.fetch=async()=>new Response('{"code":"ATLAS_SESSION_INVALID"}',{status:401});
    await atlasFetch('/api/auth/change-password');assert.equal(events.length,0);
    await atlasFetch('/api/auth/me');assert.deepEqual(events,["atlas:unauthorized"]);
    globalThis.fetch=async()=>{token="session-b";return new Response('{"code":"ATLAS_SESSION_INVALID"}',{status:401});};
    await assert.rejects(atlasFetch('/api/play/overview'),{name:"AbortError"});
    assert.equal(events.length,1);
  } finally {
    for(const [key,value] of Object.entries(saved))Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
  }
});

const crypto=require('crypto');
const TOKEN_RE=/^[A-Za-z0-9_-]{43}$/;
const COOKIE_NAME='atlas_session';
const sha=token=>crypto.createHash('sha256').update(token).digest('hex');
const sessionToken=()=>crypto.randomBytes(32).toString('base64url');
const cookieSettings=()=>({httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'strict',path:'/api'});
function cookieValue(req){
  for(const item of String(req.headers.cookie||'').split(';')){
    const [key,...rest]=item.trim().split('=');
    if(key===COOKIE_NAME)return rest.join('=');
  }
  return '';
}
function readToken(req){
  const header=req.get('x-atlas-token');
  const cookie=cookieValue(req);
  // Explicit bearer mode takes precedence; a sentinel carries no credential.
  const value=header && header!=='cookie' ? header : cookie;
  return TOKEN_RE.test(value||'')?value:null;
}
function usingCookie(req){const h=req.get('x-atlas-token');return (!h||h==='cookie')&&Boolean(cookieValue(req));}
async function initializeSessions(pool){
  await pool.query("UPDATE users SET role='view-only' WHERE LOWER(TRIM(role)) IN ('user','viewer','view only','view_only','view-only','read-only')");
  await pool.query(`CREATE TABLE IF NOT EXISTS atlas_sessions (
    token_hash CHAR(64) PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_version INTEGER NOT NULL, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  ); CREATE INDEX IF NOT EXISTS atlas_sessions_expiry ON atlas_sessions(expires_at);
  CREATE TABLE IF NOT EXISTS atlas_security_events (
    id BIGSERIAL PRIMARY KEY, user_id INTEGER, action TEXT NOT NULL, target TEXT,
    status INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  ); CREATE INDEX IF NOT EXISTS atlas_security_events_created ON atlas_security_events(created_at);
  ALTER TABLE atlas_sessions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE atlas_security_events ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON atlas_sessions,atlas_security_events FROM PUBLIC;
  DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
      REVOKE ALL ON atlas_sessions,atlas_security_events FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
      REVOKE ALL ON atlas_sessions,atlas_security_events FROM authenticated;
    END IF;
  END $$;`);
  await pool.query('DELETE FROM atlas_sessions WHERE expires_at <= now()');
}
function createSessionStore(pool,{now=Date.now,cacheMs=5000,capacity=1000}={}){
  const cache=new Map(), pending=new Map();
  let generation=0;
  function evictUser(id){
    generation++; pending.clear();
    for(const [key,e] of cache)if(Number(e.row.id)===Number(id))cache.delete(key);
  }
  async function create(user){
    const token=sessionToken(), hash=sha(token);
    const ttl=user.role==='admin'?24*60*60*1000:7*24*60*60*1000;
    await pool.query('INSERT INTO atlas_sessions (token_hash,user_id,token_version,expires_at) VALUES ($1,$2,$3,$4)',[hash,user.id,Number(user.token_version)||1,new Date(now()+ttl)]);
    return {token,cacheScope:hash,ttl};
  }
  async function resolve(token){
    if(!TOKEN_RE.test(token||''))return null;
    const hash=sha(token), hit=cache.get(hash), time=now();
    if(hit&&hit.until>time)return hit.row;
    const existing=pending.get(hash);
    if(existing)return existing;
    const epoch=generation;
    const work=(async()=>{
      const {rows}=await pool.query(`SELECT u.id,u.username,u.role,u.is_active,u.token_version,u.allowed_tabs,u.allowed_competitor_ids,u.can_lookup_save,
        s.expires_at FROM atlas_sessions s JOIN users u ON u.id=s.user_id
        WHERE s.token_hash=$1 AND s.expires_at>now() AND u.is_active AND u.token_version=s.token_version`,[hash]);
      // Do not publish an in-flight authorization result after revocation.
      if(epoch!==generation){ if(pending.get(hash)===work)pending.delete(hash); return resolve(token); }
      const row=rows[0]; if(!row){cache.delete(hash);return null;}
      if(cache.size>=capacity)cache.delete(cache.keys().next().value);
      cache.set(hash,{row,until:Math.min(time+cacheMs,new Date(row.expires_at).getTime())});
      return row;
    })().finally(()=>{if(pending.get(hash)===work)pending.delete(hash);});
    pending.set(hash,work);
    return work;
  }
  async function revoke(token){
    if(!TOKEN_RE.test(token||''))return;
    const hash=sha(token);
    cache.delete(hash); generation++; pending.clear();
    await pool.query('DELETE FROM atlas_sessions WHERE token_hash=$1',[hash]);
    cache.delete(hash); generation++; pending.clear();
  }
  return {create,resolve,revoke,evictUser,cacheScope:sha};
}
function issueResponse(res,session,cookie){
  if(cookie)res.cookie(COOKIE_NAME,session.token,{...cookieSettings(),maxAge:session.ttl});
  return {token:cookie?'cookie':session.token,cacheScope:session.cacheScope};
}
function clearCookie(res){res.clearCookie(COOKIE_NAME,cookieSettings());}
async function audit(pool,userId,action,target,status){
  // Don't store headers, query strings, tokens, passwords, or request bodies.
  try{await pool.query('INSERT INTO atlas_security_events (user_id,action,target,status) VALUES ($1,$2,$3,$4)',[userId||null,action,String(target||'').slice(0,180),status||null]);}catch(err){console.warn('[Security] Audit write failed:',err.code||'database error');}
}
module.exports={initializeSessions,createSessionStore,readToken,usingCookie,issueResponse,clearCookie,audit,COOKIE_NAME};

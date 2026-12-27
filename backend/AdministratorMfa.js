// Optional TOTP authenticators configured outside the repository. A database
// compare-and-set prevents reuse even across backend processes.
const crypto=require('crypto');
function decodeBase32(value){
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean=String(value||'').toUpperCase().replace(/=+$/,'');
  if(!/^[A-Z2-7]{32,128}$/.test(clean))throw new Error('Invalid administrator TOTP secret');
  let bits=0,acc=0;const bytes=[];
  for(const c of clean){acc=(acc<<5)|alphabet.indexOf(c);bits+=5;if(bits>=8){bits-=8;bytes.push((acc>>bits)&255);}}
  return Buffer.from(bytes);
}
function loadMfaSecrets(raw=process.env.ATLAS_ADMIN_TOTP_SECRETS){
  const result=new Map();if(!raw)return result;
  const values=JSON.parse(raw);if(!values||Array.isArray(values)||typeof values!=='object')throw new Error('Invalid administrator TOTP configuration');
  for(const [username,secret] of Object.entries(values))result.set(username.trim().toLowerCase(),decodeBase32(secret));
  return result;
}
function codeAt(secret,counter){
  const input=Buffer.alloc(8);input.writeBigUInt64BE(BigInt(counter));
  const h=crypto.createHmac('sha1',secret).update(input).digest(),offset=h[h.length-1]&15;
  return String((h.readUInt32BE(offset)&0x7fffffff)%1000000).padStart(6,'0');
}
async function verifyMfa(pool,user,secret,code,now=Date.now()){
  if(!/^\d{6}$/.test(String(code||'')))return false;
  const c=Math.floor(now/30000);
  for(const counter of [c,c-1,c+1]){
    if(!crypto.timingSafeEqual(Buffer.from(codeAt(secret,counter)),Buffer.from(String(code))))continue;
    const result=await pool.query(`INSERT INTO atlas_mfa_counters(user_id,last_counter) VALUES ($1,$2)
      ON CONFLICT(user_id) DO UPDATE SET last_counter=EXCLUDED.last_counter
      WHERE atlas_mfa_counters.last_counter<EXCLUDED.last_counter RETURNING user_id`,[user.id,counter]);
    return Boolean(result.rowCount);
  }
  return false;
}
module.exports={loadMfaSecrets,verifyMfa,codeAt,decodeBase32};

// Bounded process-local throttles. Express req.ip is only proxy-aware when
// explicitly configured by the operator; never trust raw X-Forwarded-For.
function createLimiter({windowMs=60000,max=60,capacity=10000,now=Date.now}={}) {
  const entries=new Map();
  return {
    take(key) {
      const time=now();
      let entry=entries.get(key);
      if (!entry || entry.end<=time) {
        if (entries.size>=capacity) {
          for (const [k,v] of entries) if(v.end<=time) entries.delete(k);
          if (entries.size>=capacity && !entries.has(key)) return {ok:false,retryAfter:Math.ceil(windowMs/1000)};
        }
        entry={count:0,end:time+windowMs};entries.set(key,entry);
      }
      if (entry.count>=max) return {ok:false,retryAfter:Math.max(1,Math.ceil((entry.end-time)/1000))};
      entry.count++;
      return {ok:true};
    },
    size:()=>entries.size
  };
}
function rejectLimit(res,limit) {
  res.set('Retry-After',String(limit.retryAfter));
  return res.status(429).json({error:'Too many requests. Please try again shortly.'});
}
function createConcurrency(limit) {
  let active=0;
  return async (work)=>{
    if(active>=limit) return null;
    active++;
    try{return await work();}finally{active--;}
  };
}
module.exports={createLimiter,rejectLimit,createConcurrency};

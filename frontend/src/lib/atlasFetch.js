// An HTTP error is not necessarily an authentication verdict. Only an explicit
// session-invalid response from Atlas itself invalidates a current credential.
export async function isInvalidSession(response) {
  if (response.status !== 401) return false;
  try { return (await response.clone().json()).code === 'ATLAS_SESSION_INVALID'; }
  catch { return false; }
}

export async function atlasFetch(url, options={}) {
  const before=localStorage.getItem('atlas_auth_token');
  const authRoute=/\/api\/auth\/(?:login|logout|change-password)(?:\?|$)/.test(String(url));
  const response=await fetch(url,{credentials:'same-origin',...options});
  const sameSession=()=>before===localStorage.getItem('atlas_auth_token');
  if(!authRoute && !sameSession())throw new DOMException('Session changed','AbortError');
  if(!authRoute && before && response.status===401 && await isInvalidSession(response)) {
    if(!sameSession())throw new DOMException('Session changed','AbortError');
    window.dispatchEvent(new CustomEvent('atlas:unauthorized'));
  }
  return response;
}

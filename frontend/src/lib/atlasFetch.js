// All Atlas API requests use the same session boundary. Cookies are used on
// same-origin deployments; direct cross-origin installations retain the
// existing token header until the operator enables the same-origin proxy.
export async function atlasFetch(url, options={}) {
  const before=localStorage.getItem('atlas_auth_token');
  const authRoute=/\/api\/auth\/(?:login|logout|change-password)(?:\?|$)/.test(String(url));
  const response=await fetch(url,{credentials:'same-origin',...options});
  const after=localStorage.getItem('atlas_auth_token');
  if(!authRoute && before!==after)throw new DOMException('Session changed','AbortError');
  if(response.status===401 && !authRoute && before)window.dispatchEvent(new CustomEvent('atlas:unauthorized'));
  return response;
}

import { API_BASE, SAME_ORIGIN_API } from "../apiConfig.js";
import { atlasFetch } from "./atlasFetch.js";
import { setCacheScope, setPreferenceOwner } from "./atlasCache.js";

// The login and recovery screens use one credential exchange. Only a verified
// response from the backend can establish the cache's permission scope.
export async function signIn(username, password) {
  const user = username.trim(), pass = password.trim();
  if (!user || !pass) throw new Error("Please enter both username and password.");
  const response = await atlasFetch(`${API_BASE}/api/auth/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "ngrok-skip-browser-warning": "true",
      ...(SAME_ORIGIN_API ? { "x-atlas-session-mode": "cookie" } : {})
    },
    body: JSON.stringify({ username: user, password: pass })
  });
  let result;
  try { result = await response.json(); } catch { throw new Error("Invalid server response."); }
  if (!response.ok) throw new Error(result?.error || `Error ${response.status}`);
  if (!result?.token || !result.user) throw new Error("Invalid session response.");
  setCacheScope(result.cacheScope || crypto.randomUUID());
  setPreferenceOwner(result.user);
  localStorage.setItem("atlas_auth_token", result.token);
  localStorage.setItem("atlas_auth_user", JSON.stringify(result.user));
  return result;
}

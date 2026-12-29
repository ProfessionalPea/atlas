import { atlasFetch } from "./atlasFetch.js";
import { useEffect, useState } from "react";
import { API_BASE } from "../apiConfig.js";

const EMPTY = { games: [], publishers: [], competitors: [] };
export function useWorkspaceSearch(value, enabled, canPlay, canAmazon, userScope) {
  const term = value.trim();
  const key = JSON.stringify([term, canPlay, canAmazon, userScope]);
  const shouldSearch = enabled && term.length >= 2 && term.length <= 160 && (canPlay || canAmazon);
  const [state, setState] = useState({ key: "", results: EMPTY, failed: false });
  useEffect(() => {
    if (!shouldSearch) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const token = localStorage.getItem("atlas_auth_token");
        const response = await atlasFetch(`${API_BASE}/api/workspace-search?q=${encodeURIComponent(term)}`, {
          signal: controller.signal,
          headers: { "x-atlas-token": token || "", "ngrok-skip-browser-warning": "true" }
        });
        if (!response.ok) throw new Error("Search unavailable");
        const results = await response.json();
        if (!controller.signal.aborted) setState({ key, results, failed: false });
      } catch {
        if (!controller.signal.aborted) setState({ key, results: EMPTY, failed: true });
      }
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key, shouldSearch, term]);
  return { results: shouldSearch && state.key === key ? state.results : EMPTY,
    loading: shouldSearch && state.key !== key,
    failed: shouldSearch && state.key === key && state.failed };
}

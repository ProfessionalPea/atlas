import { atlasFetch } from "./atlasFetch.js";
import { useEffect, useState } from "react";
import { API_BASE } from "../apiConfig.js";

const EMPTY_RESULTS = [];

// Searches only on explicit typing; no prefetch, large catalogue download, or
// persistent cross-session results. Cancel obsolete queries on change/logout.
export function usePublisherSearch(value, enabled, canPlay, canAmazon, userScope) {
  const term = value.trim();
  const [state, setState] = useState({ key: "", results: [], failed: false });
  const key = JSON.stringify([term, canPlay, canAmazon, userScope]);
  const shouldSearch = enabled && term.length >= 2 && term.length <= 160 && (canPlay || canAmazon);
  useEffect(() => {
    if (!shouldSearch) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const token = localStorage.getItem("atlas_auth_token");
      const stores = [canPlay && "play", canAmazon && "amazon"].filter(Boolean);
      const responses = await Promise.allSettled(stores.map(async store => {
        const response = await atlasFetch(`${API_BASE}/api/${store}/publisher-search?q=${encodeURIComponent(term)}`, {
          signal: controller.signal,
          headers: { "x-atlas-token": token || "", "ngrok-skip-browser-warning": "true" }
        });
        if (!response.ok) throw new Error("Search unavailable");
        const rows = await response.json();
        return (Array.isArray(rows) ? rows : []).map(row => ({ ...row, store }));
      }));
      if (controller.signal.aborted) return;
      setState({ key, results: responses.flatMap(r => r.status === "fulfilled" ? r.value : []),
        failed: responses.some(r => r.status === "rejected") });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key, shouldSearch, term, canPlay, canAmazon]);
  return {
    results: shouldSearch && state.key === key ? state.results : EMPTY_RESULTS,
    loading: shouldSearch && state.key !== key,
    failed: shouldSearch && state.key === key && state.failed
  };
}

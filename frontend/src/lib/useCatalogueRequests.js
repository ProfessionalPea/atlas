import { useCallback, useEffect, useRef, useState } from "react";
import { fetchCatalogueWithRetry, catalogueErrorMessage } from "./catalogueFetchRetry.js";
import { API_BASE } from "../apiConfig";
import { getCachedCatalogue, setCachedCatalogue, onCatalogueUpdate, broadcastCatalogueUpdate, getRecentCataloguePage, clearRecentCataloguePages, rememberRecentCataloguePage } from "./atlasCache";

// Query strings are deterministic: the same server-side search/filter set
// is used for paging and CSV. Date boundaries come from the existing UI.
export function catalogueQueryKey({ appTypeFilter, selectedListId, selectedPublisher, selectedPricing,
  selectedStatus, searchQuery, sortBy, dateBasis, dateWindow, includeUnknownDates,
  statusSearch, statusComp, statusTime, statusSince, batch, batchDays }) {
  const q = new URLSearchParams({
    appType: appTypeFilter || "all", list: String(selectedListId ?? "all"),
    publisher: selectedPublisher || "all", pricing: selectedPricing || "all",
    status: selectedStatus || "all", q: searchQuery?.trim() || "", sort: sortBy || "",
    dateBasis: dateBasis || "last_updated_date", dateActive: dateWindow?.active ? "1" : "0",
    startMs: dateWindow?.startMs ?? "", endMs: dateWindow?.endMs ?? "", unknown: includeUnknownDates ? "1" : "0"
  });
  if (statusSearch !== undefined) {
    q.set("statusQ", statusSearch.trim()); q.set("statusComp", statusComp || "all"); q.set("statusTime", statusTime || "all");
    if (statusSince) q.set("statusSince", String(statusSince));
  }
  if (batch) { q.set("batch", "1"); q.set("batchDays", String(batchDays || 0)); }
  return q.toString();
}

// Database snapshots are permission scoped by the existing overview route.
// Only one first page per platform is cached on disk; page requests are
// versioned, cancellable and never allowed to overwrite a newer query.
export function useCatalogueRequests({ platform, queryKey, initialLimit, fetcher, overview, setOverview,
  setLoading, setRefreshing, lastSyncedAtRef, onRows }) {
  const cacheKey = platform + "_paged_v2";
  const current = useRef({});
  current.current = { queryKey, initialLimit, fetcher, setOverview, setLoading, setRefreshing, lastSyncedAtRef, onRows };
  const dataRef = useRef(overview);
  // Keep in-place refresh patches visible to the next page request.
  dataRef.current = overview;
  const active = useRef(null);
  const mounted = useRef(true);
  const lastRequestKey = useRef(null);
  const legacy = useRef(Boolean(overview.requestKey && !overview.pagination));
  const lastSync = useRef(0);
  const [requestState, setRequestState] = useState({ key: null, pending: false, error: null, append: false });

  const request = useCallback(async ({ fresh = false, scanRefresh = false, append = false, count, all = false, broadcast = false } = {}) => {
    const cfg = current.current;
    const key = cfg.queryKey;
    if (fresh) clearRecentCataloguePages(platform);
    const previous = dataRef.current;
    if (append && (active.current || previous.requestKey !== key || !previous.pagination?.hasMore)) return false;
    if (active.current) active.current.abort();
    const controller = new AbortController();
    active.current = controller;
    const stillCurrent = () => mounted.current && !controller.signal.aborted && active.current === controller && current.current.queryKey === key;
    const params = new URLSearchParams(key);
    params.set("paged", "1");
    params.set("limit", String(count || cfg.initialLimit));
    if (previous.pagination?.revision) params.set("revision", previous.pagination.revision);
    if (append) params.set("offset", String(previous.games.length));
    if (all) params.set("all", "1");
    if (fresh) params.set("fresh", "1");
    if (scanRefresh) params.set("scanRefresh", "1");
    setRequestState({ key, pending: true, error: null, append });
    cfg.setRefreshing(Boolean(previous.requestKey));
    try {
      const res = await fetchCatalogueWithRetry(cfg.fetcher, `${API_BASE}/api/${platform}/overview?${params}`, { signal: controller.signal, cache: "no-store" }, { append });
      if (!res.ok) {
        if ([401,403].includes(res.status)) clearRecentCataloguePages(platform);
        throw new Error(catalogueErrorMessage(res.status, append, previous.requestKey === key && Array.isArray(previous.games)));
      }
      const nextPage = await res.json();
      if (!stillCurrent()) return false;
      if (!Array.isArray(nextPage.games)) throw new Error("Atlas returned an invalid catalogue response.");
      const page = nextPage.pagination;
      const appendValid = append && page && page.offset === previous.games.length && page.revision === previous.pagination?.revision;
      if (append && !appendValid) throw new Error("Catalogue updated. Loaded titles are preserved; refresh to continue.");
      // With an older backend, the legacy response still contains every game.
      // The original browser filters continue to work during rolling deployment.
      legacy.current = !page;
      const next = {
        ...previous, ...nextPage,
        games: appendValid ? previous.games.concat(nextPage.games) : nextPage.games,
        pagination: page || null, requestKey: key
      };
      dataRef.current = next;
      cfg.setOverview(next);
      cfg.onRows?.(next.games);
      lastSync.current = Date.now();
      if (cfg.lastSyncedAtRef) cfg.lastSyncedAtRef.current = Number(page?.loadedAt) || lastSync.current;
      // Never cache a full "Show All" download or the next 150 rows on disk.
      if (!append && !all) {
        rememberRecentCataloguePage(platform, key, next);
        void setCachedCatalogue(cacheKey, next, null);
      }
      if (broadcast || fresh) broadcastCatalogueUpdate(platform, page?.revision || null);
      setRequestState({ key, pending: false, error: null, append: false });
      return true;
    } catch (err) {
      if (!stillCurrent()) return false;
      const message = err instanceof TypeError ? (previous.requestKey === key ? "Could not reach Atlas. Showing the last loaded results." : "Could not reach Atlas. Please retry.") : err?.message || "Could not reach Atlas.";
      setRequestState({ key, pending: false, error: message, append: false });
      return false;
    } finally {
      if (active.current === controller) {
        active.current = null;
        if (mounted.current && current.current.queryKey === key) {
          cfg.setLoading(false);
          cfg.setRefreshing(false);
        }
      }
    }
  }, [platform, cacheKey]);

  const loadOverview = useCallback((options = {}) => request(options), [request]);
  const loadMore = useCallback((count, all = false) => request({ append: true, count, all }), [request]);

  useEffect(() => {
    mounted.current = true;
    let alive = true;
    // Hydration and the initial network request run concurrently.
    if (!dataRef.current.requestKey) {
      getCachedCatalogue(cacheKey).then(cached => {
        if (!alive || !mounted.current || dataRef.current.requestKey || !cached?.data?.requestKey) return;
        const c = current.current;
        if (cached.data.requestKey !== c.queryKey && cached.data.pagination) return;
        dataRef.current = cached.data;
        legacy.current = !cached.data.pagination;
        c.setOverview(cached.data);
        c.setLoading(false);
        if (c.lastSyncedAtRef) c.lastSyncedAtRef.current = Number(cached.data.pagination?.loadedAt) || cached.updatedAt || 0;
      });
    }
    const unsubscribe = onCatalogueUpdate(msg => {
      if (msg.platform !== platform) return;
      clearRecentCataloguePages(platform, msg.etag);
      if (msg.etag && msg.etag === dataRef.current.pagination?.revision) return;
      if ((dataRef.current.games?.length || 0) > current.current.initialLimit && dataRef.current.requestKey === current.current.queryKey) {
        setRequestState(prev => prev.pending ? prev : { key: current.current.queryKey, pending: false, error: "Catalogue updated. Loaded titles are preserved; refresh to see the latest.", append: false });
      } else if (!active.current) void request();
    });
    const onVisibility = () => {
      if (document.visibilityState === "visible" && !active.current && (dataRef.current.games?.length || 0) <= current.current.initialLimit && Date.now() - lastSync.current > 60000) void request();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false; mounted.current = false; active.current?.abort(); active.current = null;
      unsubscribe(); document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [cacheKey, platform, request]);

  useEffect(() => {
    const isFirst = lastRequestKey.current === null;
    lastRequestKey.current = queryKey;
    active.current?.abort();
    active.current = null;
    if (!isFirst && legacy.current && dataRef.current.requestKey) {
      current.current.setLoading(false);
      current.current.setRefreshing(false);
      setRequestState({ key: queryKey, pending: false, error: null, append: false });
      return undefined;
    }
    // Reuse only an exact, recently validated query for the current session.
    // New queries always go to the server and cover the entire catalogue.
    const cached = getRecentCataloguePage(platform, queryKey);
    if (cached && dataRef.current.requestKey !== queryKey) {
      dataRef.current = cached;
      current.current.setOverview(cached);
      current.current.setLoading(false);
    }
    setRequestState({ key: queryKey, pending: true, error: null, append: false });
    const timer = setTimeout(() => void request(), isFirst ? 0 : 180);
    return () => clearTimeout(timer);
  }, [queryKey, request, platform]);

  const matchesQuery = !overview.pagination || overview.requestKey === queryKey;
  const pending = (requestState.key === queryKey && requestState.pending) ||
    (!matchesQuery && !(requestState.key === queryKey && requestState.error));
  const error = requestState.key === queryKey ? requestState.error : null;
  const downloadCsv = useCallback(async () => {
    const cfg = current.current;
    const params = new URLSearchParams(cfg.queryKey);
    params.set("paged", "1"); params.set("format", "csv");
    const res = await cfg.fetcher(`${API_BASE}/api/${platform}/overview?${params}`, { cache: "no-store" });
    if (!res.ok || !res.headers.get("Content-Type")?.includes("text/csv")) throw new Error("CSV export is temporarily unavailable. Please retry.");
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = `atlas-${platform === "play" ? "playstore" : "amazon"}-games.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, [platform]);
  return { loadOverview, loadMore, downloadCsv, matchesQuery, pending, error, appending: requestState.append && requestState.pending };
}

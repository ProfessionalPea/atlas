import { atlasFetch } from "./lib/atlasFetch.js";
import { SyncLine } from "./components/ui/InspectionTools.jsx";
import { GameIcon } from "./components/ui/GameArtwork.jsx";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { API_BASE } from "./apiConfig.js";
import AtlasFeedback from "./AtlasFeedback.jsx";
import AtlasIcon from "./components/ui/AtlasIcon.jsx";
import {
  Badge,
  EmptyState,
  KpiStrip,
  PageHeader,
  TableSkeleton
} from "./components/ui/UiPrimitives.jsx";
import InlineGameInspector, { InlineInspectionRow } from "./InlineGameInspector.jsx";
import { isInspected, toggleInspection, inspectionRowProps } from "./lib/inlineInspection.js";
import {
  getCachedCatalogue,
  getMemoryCatalogue,
  markCatalogueValidated,
  setCachedCatalogue
} from "./lib/atlasCache.js";
import {
  COLLECTIONS_FILTER_TO_PATH,
  getCollectionDetailPath,
  resolveCollectionsRoute,
  isPlainLeftClick,
  pushAtlasPath
} from "./lib/atlasRouting.js";

const COLLECTIONS_CACHE_KEY = "collections_index";

const ICON_OPTIONS = [
  { id: "layers", label: "Layers" },
  { id: "trending_up", label: "Trending" },
  { id: "sports_esports", label: "Games" },
  { id: "public", label: "Global" },
  { id: "payments", label: "Paid" },
  { id: "storefront", label: "Store" },
  { id: "folder_special", label: "Curated" },
  { id: "radar", label: "Discovery" },
  { id: "star", label: "Featured" },
  { id: "tune", label: "Rules" }
];

const EMPTY_RULES = {
  store: "all",
  appType: "all",
  category: "",
  competitorId: "all",
  minInstalls: "",
  minDailyVelocity: "",
  updatedWithinDays: "",
  pricing: "all",
  status: "all",
  activeAdsOnly: false,
  titleQuery: "",
  unavailableCountry: "",
  liveCountry: ""
};

function formatCompact(num) {
  const n = Number(num);
  if (!Number.isFinite(n) || n === 0) return "0";
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1_000_000_000) return `${sign}${(abs / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return `${sign}${Math.round(abs).toLocaleString()}`;
}

function getKindBadge(col) {
  if (col.kind === "manual") return { tone: "accent", label: "Manual" };
  if (col.kind === "smart_rule") return { tone: "success", label: "Custom Rule" };
  if (col.kind === "smart_category") return { tone: "neutral", label: "Category" };
  return { tone: "warning", label: "Smart" };
}

export default function CollectionsView({ isAdmin = false, onOpenCountryScan = null, onScanCountry, countryScanning = false, onRefreshTelemetry, telemetryRefreshingPkg }) {
  const memSnap = getMemoryCatalogue(COLLECTIONS_CACHE_KEY);
  const [collections, setCollections] = useState(() => memSnap?.data?.collections || []);
  const [filterOptions, setFilterOptions] = useState(
    () => memSnap?.data?.filterOptions || { categories: [], competitors: [] }
  );
  const [loading, setLoading] = useState(!memSnap?.data);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  const initialRoute = typeof window !== "undefined" ? resolveCollectionsRoute(window.location.pathname) : null;

  // List controls
  const [searchQuery, setSearchQuery] = useState("");
  const [typeFilter, setTypeFilter] = useState(() => initialRoute?.typeFilter || "all"); // all | smart | custom | category
  const [sortBy, setSortBy] = useState("name"); // name | playApps | amazonApps | publishers | published | removed | dailyInstalls | totalInstalls
  const [sortDir, setSortDir] = useState("asc");
  const [rowsPerPage, setRowsPerPage] = useState(10);
  const [page, setPage] = useState(1);

  // Detail view state
  const [selectedCollectionId, setSelectedCollectionId] = useState(() => initialRoute?.selectedCollectionId || null);
  const [detailData, setDetailData] = useState(null); // { collection, items }
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailSearch, setDetailSearch] = useState("");
  const [detailSort, setDetailSort] = useState("daily"); // daily | installs | rating | release | title
  const [activeGameDrawer, setActiveGameDrawer] = useState(null);

  // Create / Edit modal state
  const [collectionModal, setCollectionModal] = useState(null); // { mode: 'create'|'edit', id?, name, description, kind, icon, rules, manualItemsText, error }
  const [isSavingModal, setIsSavingModal] = useState(false);
  const [addItemsModal, setAddItemsModal] = useState(null); // { collectionId, name, text, error }
  const [isAddingItems, setIsAddingItems] = useState(false);

  const etagRef = useRef(memSnap?.etag || null);

  const fetcher = useCallback(async (url, options = {}) => {
    const token = localStorage.getItem("atlas_auth_token");
    return atlasFetch(url, {
      ...options,
      headers: {
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        "ngrok-skip-browser-warning": "true",
        ...(token ? { "x-atlas-token": token } : {}),
        ...options.headers
      }
    });
  }, []);

  const loadCollections = useCallback(
    async ({ fresh = false } = {}) => {
      if (fresh || getMemoryCatalogue(COLLECTIONS_CACHE_KEY)?.data) setRefreshing(true);
      try {
        const headers = {};
        if (!fresh && etagRef.current) {
          headers["If-None-Match"] = etagRef.current;
        }
        const res = await fetcher(
          `${API_BASE}/api/collections${fresh ? "?fresh=1" : ""}`,
          { headers }
        );
        if (res.status === 304) {
          markCatalogueValidated(COLLECTIONS_CACHE_KEY);
          setError("");
          setLoading(false);
          setRefreshing(false);
          return;
        }
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          throw new Error(errBody.error || `Request failed (${res.status})`);
        }
        const payload = await res.json();
        const nextEtag = res.headers.get("etag") || null;
        if (nextEtag) etagRef.current = nextEtag;
        setCollections(Array.isArray(payload.collections) ? payload.collections : []);
        setFilterOptions(payload.filterOptions || { categories: [], competitors: [] });
        setError("");
        void setCachedCatalogue(COLLECTIONS_CACHE_KEY, payload, nextEtag);
      } catch (err) {
        setError(err?.message || "Failed to load collections.");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [fetcher]
  );

  useEffect(() => {
    let mounted = true;
    (async () => {
      if (!memSnap?.data) {
        const idbSnap = await getCachedCatalogue(COLLECTIONS_CACHE_KEY);
        if (mounted && idbSnap?.data) {
          setCollections(idbSnap.data.collections || []);
          setFilterOptions(idbSnap.data.filterOptions || { categories: [], competitors: [] });
          if (idbSnap.etag) etagRef.current = idbSnap.etag;
          setLoading(false);
        }
      }
      const cached = getMemoryCatalogue(COLLECTIONS_CACHE_KEY);
      if (mounted && (!cached?.lastValidatedAt || Date.now() - cached.lastValidatedAt > 20_000)) void loadCollections({ fresh: false });
    })();
    return () => {
      mounted = false;
    };
  }, [loadCollections]);

  const detailRequest = useRef(0);
  const loadCollectionDetail = useCallback(
    async (colId, { fresh = false } = {}) => {
      if (!colId) return;
      const requestId = ++detailRequest.current;
      setDetailLoading(true);
      try {
        const res = await fetcher(
          `${API_BASE}/api/collections/${encodeURIComponent(colId)}${fresh ? "?fresh=1" : ""}`
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Failed to load collection.");
        if (requestId === detailRequest.current) setDetailData(data);
      } catch (err) {
        if (requestId === detailRequest.current) AtlasFeedback.toast(err?.message || "Failed to load collection.", { tone: "danger" });
      } finally {
        if (requestId === detailRequest.current) setDetailLoading(false);
      }
    },
    [fetcher]
  );

  useEffect(() => {
    if (!selectedCollectionId) {
      detailRequest.current += 1;
      setDetailData(null);
      setDetailLoading(false);
      return;
    }
    void loadCollectionDetail(selectedCollectionId);
  }, [selectedCollectionId, loadCollectionDetail]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (resolveCollectionsRoute(window.location.pathname) === null) return;
    const target = selectedCollectionId
      ? getCollectionDetailPath(selectedCollectionId)
      : (COLLECTIONS_FILTER_TO_PATH[typeFilter] || "/collections");
    pushAtlasPath(target, { tab: "collections", typeFilter, selectedCollectionId });
  }, [typeFilter, selectedCollectionId]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const route = resolveCollectionsRoute(window.location.pathname);
      if (!route) return;
      if (route.selectedCollectionId) {
        setSelectedCollectionId(route.selectedCollectionId);
      } else {
        setSelectedCollectionId(null);
        setDetailData(null);
        if (route.typeFilter) setTypeFilter(route.typeFilter);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const openCollectionDetail = useCallback(
    (col) => {
      setSelectedCollectionId(col.id);
      setDetailSearch("");
      setDetailSort("daily");
    },
    []
  );

  const handleSortColumn = useCallback(
    (colKey) => {
      if (sortBy === colKey) {
        setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
      } else {
        setSortBy(colKey);
        setSortDir(colKey === "name" ? "asc" : "desc");
      }
      setPage(1);
    },
    [sortBy]
  );

  const filteredCollections = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = (collections || []).filter((col) => {
      if (typeFilter === "smart" && col.categoryGroup !== "smart") return false;
      if (typeFilter === "custom" && !col.isCustom) return false;
      if (typeFilter === "category" && col.categoryGroup !== "category") return false;
      if (q) {
        const hay = `${col.name || ""} ${col.description || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const mult = sortDir === "asc" ? 1 : -1;
    list.sort((a, b) => {
      if (sortBy === "name") {
        return mult * String(a.name || "").localeCompare(String(b.name || ""));
      }
      const av = Number(a?.metrics?.[sortBy] || 0);
      const bv = Number(b?.metrics?.[sortBy] || 0);
      if (av !== bv) return mult * (av - bv);
      return String(a.name || "").localeCompare(String(b.name || ""));
    });

    return list;
  }, [collections, searchQuery, typeFilter, sortBy, sortDir]);

  const totalPages = Math.max(1, Math.ceil(filteredCollections.length / rowsPerPage));
  const safePage = Math.min(page, totalPages);
  const paginatedCollections = useMemo(() => {
    const start = (safePage - 1) * rowsPerPage;
    return filteredCollections.slice(start, start + rowsPerPage);
  }, [filteredCollections, safePage, rowsPerPage]);

  const detailItemsFiltered = useMemo(() => {
    const items = detailData?.items || [];
    const q = detailSearch.trim().toLowerCase();
    const filtered = q
      ? items.filter((item) =>
          `${item.title || ""} ${item.package_name || ""} ${item.asin || ""} ${item.publisher_name || ""} ${item.competitor_name || ""} ${item.category || ""}`
            .toLowerCase()
            .includes(q)
        )
      : [...items];

    filtered.sort((a, b) => {
      if (detailSort === "title") {
        return String(a.title || "").localeCompare(String(b.title || ""));
      }
      if (detailSort === "rating") {
        return Number(b.rating || 0) - Number(a.rating || 0);
      }
      if (detailSort === "updated") {
        return String(b.last_updated_date || "").localeCompare(String(a.last_updated_date || ""));
      }
      if (detailSort === "release") {
        const ar = String(a.release_date || a.released || "");
        const br = String(b.release_date || b.released || "");
        return br.localeCompare(ar);
      }
      if (detailSort === "installs") {
        return Number(b.real_installs || 0) - Number(a.real_installs || 0);
      }
      const ad = Number(a.installs_delta_1d || 0);
      const bd = Number(b.installs_delta_1d || 0);
      if (bd !== ad) return bd - ad;
      return Number(b.real_installs || 0) - Number(a.real_installs || 0);
    });

    return filtered;
  }, [detailData, detailSearch, detailSort]);

  const openCreateModal = useCallback(() => {
    if (!isAdmin) return;
    setCollectionModal({
      mode: "create",
      name: "",
      description: "",
      kind: "smart_rule",
      icon: "layers",
      rules: { ...EMPTY_RULES },
      manualItemsText: "",
      error: null
    });
  }, [isAdmin]);

  const openEditModal = useCallback(
    (col, e = null) => {
      if (e) e.stopPropagation();
      if (!isAdmin || !col?.isCustom) return;
      setCollectionModal({
        mode: "edit",
        id: col.numericId || col.id,
        name: col.name || "",
        description: col.description || "",
        kind: col.kind || "manual",
        icon: col.icon || "layers",
        rules: { ...EMPTY_RULES, ...(col.rules || {}), updatedWithinDays: col.rules?.updatedWithinDays ?? col.rules?.releasedWithinDays ?? "" },
        manualItemsText: "",
        error: null
      });
    },
    [isAdmin]
  );

  const handleSaveCollectionModal = async (e) => {
    e.preventDefault();
    if (!isAdmin || !collectionModal || isSavingModal) return;
    const name = String(collectionModal.name || "").trim();
    if (!name) {
      setCollectionModal((prev) => (prev ? { ...prev, error: "Collection name is required." } : null));
      return;
    }

    setIsSavingModal(true);
    setCollectionModal((prev) => (prev ? { ...prev, error: null } : null));
    try {
      const cleanedRules = {};
      if (collectionModal.kind === "smart_rule") {
        const r = collectionModal.rules || {};
        if (r.store && r.store !== "all") cleanedRules.store = r.store;
        if (r.appType && r.appType !== "all") cleanedRules.appType = r.appType;
        if (r.category) cleanedRules.category = r.category;
        if (r.competitorId && r.competitorId !== "all") cleanedRules.competitorId = r.competitorId;
        if (r.minInstalls !== "" && r.minInstalls != null) cleanedRules.minInstalls = Number(r.minInstalls);
        if (r.minDailyVelocity !== "" && r.minDailyVelocity != null) {
          cleanedRules.minDailyVelocity = Number(r.minDailyVelocity);
        }
        if (r.updatedWithinDays !== "" && r.updatedWithinDays != null) {
          cleanedRules.updatedWithinDays = Number(r.updatedWithinDays);
        }
        if (r.pricing && r.pricing !== "all") cleanedRules.pricing = r.pricing;
        if (r.status && r.status !== "all") cleanedRules.status = r.status;
        if (r.activeAdsOnly) cleanedRules.activeAdsOnly = true;
        if (r.titleQuery && String(r.titleQuery).trim()) cleanedRules.titleQuery = String(r.titleQuery).trim();
        if (r.unavailableCountry && String(r.unavailableCountry).trim()) {
          cleanedRules.unavailableCountry = String(r.unavailableCountry).trim().toUpperCase();
        }
        if (r.liveCountry && String(r.liveCountry).trim()) {
          cleanedRules.liveCountry = String(r.liveCountry).trim().toUpperCase();
        }
      }

      if (collectionModal.mode === "create") {
        const initialItems =
          collectionModal.kind === "manual"
            ? String(collectionModal.manualItemsText || "")
                .split(/[\n,\s]+/)
                .map((s) => s.trim())
                .filter(Boolean)
                .map((key) => ({
                  store: /^B[0-9A-Z]{9}$/i.test(key) ? "amazon" : "play",
                  itemKey: key
                }))
            : [];

        const res = await fetcher(`${API_BASE}/api/collections`, {
          method: "POST",
          body: JSON.stringify({
            name,
            description: collectionModal.description.trim() || null,
            kind: collectionModal.kind,
            icon: collectionModal.icon,
            rules: cleanedRules,
            items: initialItems
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Failed to create collection.");
        AtlasFeedback.toast(`Created collection "${name}".`, { tone: "success" });
        setCollectionModal(null);
        await loadCollections({ fresh: true });
      } else {
        const res = await fetcher(`${API_BASE}/api/collections/${collectionModal.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            name,
            description: collectionModal.description.trim() || null,
            icon: collectionModal.icon,
            ...(collectionModal.kind === "smart_rule" ? { rules: cleanedRules } : {})
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Failed to update collection.");
        AtlasFeedback.toast(`Updated collection "${name}".`, { tone: "success" });
        setCollectionModal(null);
        await loadCollections({ fresh: true });
        if (selectedCollectionId && String(selectedCollectionId) === String(collectionModal.id)) {
          void loadCollectionDetail(selectedCollectionId, { fresh: true });
        }
      }
    } catch (err) {
      setCollectionModal((prev) =>
        prev ? { ...prev, error: err?.message || "Failed to save collection." } : null
      );
    } finally {
      setIsSavingModal(false);
    }
  };

  const handleDeleteCollection = async (col, e = null) => {
    if (e) e.stopPropagation();
    if (!isAdmin || !col?.isCustom) return;
    const confirmed = await AtlasFeedback.confirm(
      `Delete collection "${col.name}"? Tracked games and publishers will not be affected.`,
      { title: "Delete Collection?", confirmLabel: "Delete", destructive: true }
    );
    if (!confirmed) return;
    try {
      const targetId = col.numericId || col.id;
      const res = await fetcher(`${API_BASE}/api/collections/${targetId}`, { method: "DELETE" });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || "Failed to delete collection.");
      }
      AtlasFeedback.toast(`Deleted collection "${col.name}".`, { tone: "success" });
      if (String(selectedCollectionId) === String(targetId)) {
        setSelectedCollectionId(null);
        setDetailData(null);
      }
      await loadCollections({ fresh: true });
    } catch (err) {
      AtlasFeedback.toast(err?.message || "Failed to delete collection.", { tone: "danger" });
    }
  };

  const handleModifyManualItems = async (colId, action, rawItems) => {
    if (!isAdmin || !colId || !Array.isArray(rawItems) || rawItems.length === 0) return;
    try {
      const res = await fetcher(`${API_BASE}/api/collections/${colId}/items`, {
        method: "POST",
        body: JSON.stringify({ action, items: rawItems })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to update items.");
      AtlasFeedback.toast(
        action === "remove" ? "Removed from collection." : "Added to collection.",
        { tone: "success" }
      );
      await Promise.all([
        loadCollections({ fresh: true }),
        loadCollectionDetail(colId, { fresh: true })
      ]);
    } catch (err) {
      AtlasFeedback.toast(err?.message || "Failed to update collection items.", { tone: "danger" });
    }
  };

  const handleSubmitAddItems = async (e) => {
    e.preventDefault();
    if (!addItemsModal || isAddingItems) return;
    const keys = String(addItemsModal.text || "")
      .split(/[\n,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (keys.length === 0) {
      setAddItemsModal((prev) =>
        prev ? { ...prev, error: "Enter at least one package name or ASIN." } : null
      );
      return;
    }
    setIsAddingItems(true);
    try {
      const items = keys.map((key) => ({
        store: /^B[0-9A-Z]{9}$/i.test(key) ? "amazon" : "play",
        itemKey: key
      }));
      await handleModifyManualItems(addItemsModal.collectionId, "add", items);
      setAddItemsModal(null);
    } finally {
      setIsAddingItems(false);
    }
  };

  const exportDetailCsv = () => {
    if (!detailData?.items?.length) return;
    const headers = [
      "Store",
      "Title",
      "Package / ASIN",
      "Publisher",
      "Competitor",
      "Category",
      "Pricing",
      "Installs",
      "Daily Velocity",
      "Rating",
      "Release Date",
      "Last Updated Date",
      "Status"
    ];
    const escapeCsv = (val) => `"${String(val ?? "").replace(/"/g, '""')}"`;
    const rows = detailItemsFiltered.map((g) => [
      g.store,
      g.title,
      g.package_name || g.asin,
      g.publisher_name,
      g.competitor_name || "",
      g.category || "",
      g.is_paid ? g.price_text || "Paid" : "Free",
      g.real_installs || 0,
      g.installs_delta_1d || 0,
      g.rating ?? "",
      g.release_date || g.released || "",
      g.last_updated_date || "",
      g.is_suspended ? "Removed/Suspended" : "Published"
    ]);
    const csv = [headers, ...rows].map((r) => r.map(escapeCsv).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${(detailData.collection?.name || "collection").replace(/[^a-z0-9_-]+/gi, "_")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderSortHeader = (colKey, label, align = "right") => {
    const active = sortBy === colKey;
    return (
      <th
        key={colKey}
        onClick={() => handleSortColumn(colKey)}
        className={`px-3 py-2.5 text-[11px] font-medium uppercase tracking-wider text-text-muted cursor-pointer select-none hover:text-text-main transition-colors whitespace-nowrap ${
          align === "left" ? "text-left" : "text-right"
        }`}
      >
        <span className={`inline-flex items-center gap-1 ${align === "right" ? "justify-end" : ""}`}>
          <span>{label}</span>
          {active && (
            <AtlasIcon
              name={sortDir === "asc" ? "arrow_upward" : "arrow_downward"}
              size={12}
              className="text-accent"
            />
          )}
        </span>
      </th>
    );
  };

  useEffect(() => {
    if (!collectionModal) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape" && !isSavingModal) setCollectionModal(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [collectionModal, isSavingModal]);

  const collectionModalPortal = createPortal(
    <AnimatePresence>
      {isAdmin && collectionModal && (
        <div
          key="collection-modal-backdrop"
          className="fixed inset-0 z-[120] bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => !isSavingModal && setCollectionModal(null)}
        >
          <motion.form
            key="collection-modal-form"
            initial={{ opacity: 0, scale: 0.985, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.985, y: 8 }}
            transition={{ duration: 0.16 }}
            onSubmit={handleSaveCollectionModal}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl max-h-[90vh] overflow-y-auto custom-scrollbar bg-surface-solid border border-border-subtle rounded-xl p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-text-main">
                  {collectionModal.mode === "create" ? "Create a Collection" : "Edit Collection"}
                </h3>
                <p className="text-xs text-text-muted mt-0.5">
                  Build a dynamic rule-based collection or manually curate titles.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCollectionModal(null)}
                className="p-1 rounded-lg hover:bg-input-bg text-text-muted"
              >
                <AtlasIcon name="close" size={18} />
              </button>
            </div>

            {collectionModal.mode === "create" && (
              <div className="grid grid-cols-2 gap-2 p-1 rounded-lg bg-input-bg border border-border-subtle">
                {[
                  { id: "smart_rule", label: "Smart Rule (Auto-updating)" },
                  { id: "manual", label: "Manual (Hand-picked)" }
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() =>
                      setCollectionModal((prev) => (prev ? { ...prev, kind: opt.id } : null))
                    }
                    className={`h-8 rounded-md text-xs font-medium transition-colors ${
                      collectionModal.kind === opt.id
                        ? "bg-surface-solid text-text-main shadow-sm border border-border-subtle"
                        : "text-text-muted hover:text-text-main"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="text-xs font-medium text-text-muted block mb-1">
                  Collection Name
                </label>
                <input
                  autoFocus
                  type="text"
                  value={collectionModal.name}
                  onChange={(e) =>
                    setCollectionModal((prev) =>
                      prev ? { ...prev, name: e.target.value, error: null } : null
                    )
                  }
                  placeholder="e.g. Fast-Growing Simulation Games"
                  className="w-full h-9 rounded-lg bg-input-bg border border-border-subtle px-3 text-[13px] text-text-main outline-none focus:border-accent"
                />
              </div>
              <div>
                <label className="text-xs font-medium text-text-muted block mb-1">Icon</label>
                <select
                  value={collectionModal.icon}
                  onChange={(e) =>
                    setCollectionModal((prev) => (prev ? { ...prev, icon: e.target.value } : null))
                  }
                  className="w-full h-9 rounded-lg bg-input-bg border border-border-subtle px-2.5 text-xs text-text-main outline-none focus:border-accent"
                >
                  {ICON_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="text-xs font-medium text-text-muted block mb-1">
                Description (optional)
              </label>
              <input
                type="text"
                value={collectionModal.description}
                onChange={(e) =>
                  setCollectionModal((prev) =>
                    prev ? { ...prev, description: e.target.value } : null
                  )
                }
                placeholder="What makes titles belong in this collection?"
                className="w-full h-9 rounded-lg bg-input-bg border border-border-subtle px-3 text-[13px] text-text-main outline-none focus:border-accent"
              />
            </div>

            {collectionModal.kind === "smart_rule" ? (
              <div className="border border-border-subtle rounded-xl p-4 bg-input-bg/35 space-y-3">
                <div className="text-xs font-semibold text-text-main flex items-center gap-1.5">
                  <AtlasIcon name="tune" size={14} className="text-text-muted" />
                  Matching Rules
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Store</label>
                    <select
                      value={collectionModal.rules.store}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, store: e.target.value }
                        }))
                      }
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 text-text-main"
                    >
                      <option value="all">All Stores</option>
                      <option value="play">Google Play Only</option>
                      <option value="amazon">Amazon Only</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Segment</label>
                    <select
                      value={collectionModal.rules.appType}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, appType: e.target.value }
                        }))
                      }
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 text-text-main"
                    >
                      <option value="all">All</option>
                      <option value="game">Games</option>
                      <option value="app">Apps</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Pricing</label>
                    <select
                      value={collectionModal.rules.pricing}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, pricing: e.target.value }
                        }))
                      }
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 text-text-main"
                    >
                      <option value="all">All</option>
                      <option value="free">Free</option>
                      <option value="paid">Paid</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Category</label>
                    <select
                      value={collectionModal.rules.category}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, category: e.target.value }
                        }))
                      }
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 text-text-main"
                    >
                      <option value="">Any Category</option>
                      {(filterOptions.categories || []).map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Competitor / Batch</label>
                    <select
                      value={collectionModal.rules.competitorId}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, competitorId: e.target.value }
                        }))
                      }
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 text-text-main"
                    >
                      <option value="all">All Competitors</option>
                      {(filterOptions.competitors || []).map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Status</label>
                    <select
                      value={collectionModal.rules.status}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, status: e.target.value }
                        }))
                      }
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 text-text-main"
                    >
                      <option value="all">All</option>
                      <option value="active">Published Only</option>
                      <option value="suspended">Removed / Suspended Only</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Min Total Installs</label>
                    <input
                      type="number"
                      min="0"
                      value={collectionModal.rules.minInstalls}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, minInstalls: e.target.value }
                        }))
                      }
                      placeholder="e.g. 10000"
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 text-text-main"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Min Daily Installs</label>
                    <input
                      type="number"
                      min="0"
                      value={collectionModal.rules.minDailyVelocity}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, minDailyVelocity: e.target.value }
                        }))
                      }
                      placeholder="e.g. 1000"
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 text-text-main"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Updated Within (days, Play Store)</label>
                    <input
                      type="number"
                      min="1"
                      value={collectionModal.rules.updatedWithinDays}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, updatedWithinDays: e.target.value }
                        }))
                      }
                      placeholder="e.g. 30"
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 text-text-main"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Title / Keyword</label>
                    <input
                      type="text"
                      value={collectionModal.rules.titleQuery}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, titleQuery: e.target.value }
                        }))
                      }
                      placeholder="e.g. Simulator"
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 text-text-main"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Unavailable in Country</label>
                    <input
                      type="text"
                      maxLength={2}
                      value={collectionModal.rules.unavailableCountry}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, unavailableCountry: e.target.value.toUpperCase() }
                        }))
                      }
                      placeholder="e.g. IN or US"
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 font-mono uppercase text-text-main"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] text-text-muted block mb-1">Live in Country</label>
                    <input
                      type="text"
                      maxLength={2}
                      value={collectionModal.rules.liveCountry}
                      onChange={(e) =>
                        setCollectionModal((prev) => ({
                          ...prev,
                          rules: { ...prev.rules, liveCountry: e.target.value.toUpperCase() }
                        }))
                      }
                      placeholder="e.g. US"
                      className="w-full h-8 rounded-lg bg-surface-solid border border-border-subtle px-2.5 font-mono uppercase text-text-main"
                    />
                  </div>
                </div>
                <label className="inline-flex items-center gap-2 text-xs text-text-main cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={Boolean(collectionModal.rules.activeAdsOnly)}
                    onChange={(e) =>
                      setCollectionModal((prev) => ({
                        ...prev,
                        rules: { ...prev.rules, activeAdsOnly: e.target.checked }
                      }))
                    }
                  />
                  <span>Only titles with active tracked ad campaigns</span>
                </label>
              </div>
            ) : (
              collectionModal.mode === "create" && (
                <div>
                  <label className="text-xs font-medium text-text-muted block mb-1">
                    Initial Package Names or ASINs (optional)
                  </label>
                  <textarea
                    rows={4}
                    value={collectionModal.manualItemsText}
                    onChange={(e) =>
                      setCollectionModal((prev) =>
                        prev ? { ...prev, manualItemsText: e.target.value } : null
                      )
                    }
                    placeholder={"com.example.game\nYou can also add games directly from any game detail drawer."}
                    className="w-full rounded-lg bg-input-bg border border-border-subtle p-3 font-mono text-xs text-text-main outline-none focus:border-accent"
                  />
                </div>
              )
            )}

            {collectionModal.error && (
              <div className="text-xs text-sem-danger bg-sem-danger/10 border border-sem-danger/25 rounded-lg px-3 py-2">
                {collectionModal.error}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={isSavingModal}
                onClick={() => setCollectionModal(null)}
                className="h-9 px-3.5 rounded-lg border border-border-subtle bg-surface-solid hover:bg-input-bg text-xs font-medium text-text-main"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSavingModal}
                className="h-9 px-4 rounded-lg bg-btn-primary hover:bg-btn-primary-hover text-btn-primary-fg text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                {isSavingModal && (
                  <AtlasIcon name="progress_activity" size={14} className="animate-spin" />
                )}
                {isSavingModal ? "Saving..." : collectionModal.mode === "create" ? "Create Collection" : "Save Changes"}
              </button>
            </div>
          </motion.form>
        </div>
      )}
    </AnimatePresence>,
    document.body
  );

  /* -------------------------------------------------------------------------- */
  /* DETAIL VIEW                                                                 */
  /* -------------------------------------------------------------------------- */
  if (selectedCollectionId) {
    const activeCol =
      detailData?.collection ||
      collections.find((c) => String(c.id) === String(selectedCollectionId));
    const badge = activeCol ? getKindBadge(activeCol) : { tone: "neutral", label: "Collection" };
    const m = activeCol?.metrics || {};

    return (
      <div className="atlas-page-enter flex flex-col gap-5 max-w-[1440px] mx-auto w-full">
      <SyncLine active={refreshing} />
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <a
              href={COLLECTIONS_FILTER_TO_PATH[typeFilter] || "/collections"}
              onClick={(e) => {
                if (!isPlainLeftClick(e)) return;
                e.preventDefault();
                setSelectedCollectionId(null);
                setDetailData(null);
              }}
              className="h-9 px-3 rounded-lg bg-surface-solid border border-border-subtle hover:bg-input-bg text-text-main text-xs font-medium inline-flex items-center gap-1.5 shrink-0"
            >
              <AtlasIcon name="arrow_forward" size={14} className="rotate-180 text-text-muted" />
              Collections
            </a>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-text-main truncate">
                  {activeCol?.name || "Collection"}
                </h1>
                <Badge tone={badge.tone}>{badge.label}</Badge>
              </div>
              {activeCol?.description && (
                <p className="text-[13px] text-text-muted mt-0.5">{activeCol.description}</p>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {isAdmin && activeCol?.isCustom && activeCol.kind === "manual" && (
              <button
                type="button"
                onClick={() =>
                  setAddItemsModal({
                    collectionId: activeCol.numericId || activeCol.id,
                    name: activeCol.name,
                    text: "",
                    error: null
                  })
                }
                className="h-9 px-3 rounded-lg bg-btn-primary hover:bg-btn-primary-hover text-btn-primary-fg text-xs font-medium inline-flex items-center gap-1.5"
              >
                <AtlasIcon name="playlist_add" size={15} />
                Add Titles
              </button>
            )}
            {isAdmin && activeCol?.isCustom && (
              <>
                <button
                  type="button"
                  onClick={() => openEditModal(activeCol)}
                  className="h-9 px-3 rounded-lg bg-surface-solid border border-border-subtle hover:bg-input-bg text-text-main text-xs font-medium inline-flex items-center gap-1.5"
                >
                  <AtlasIcon name="edit" size={14} className="text-text-muted" />
                  Edit
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteCollection(activeCol)}
                  className="h-9 px-3 rounded-lg atlas-badge-danger border text-xs font-medium inline-flex items-center gap-1.5 hover:opacity-90"
                >
                  <AtlasIcon name="delete" size={14} />
                  Delete
                </button>
              </>
            )}
            <button
              type="button"
              onClick={exportDetailCsv}
              disabled={!detailData?.items?.length}
              className="h-9 px-3 rounded-lg bg-surface-solid border border-border-subtle hover:bg-input-bg text-text-main text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-40"
            >
              <AtlasIcon name="download" size={14} className="text-text-muted" />
              Export CSV
            </button>
          </div>
        </div>

        <KpiStrip
          items={[
            {
              key: "titles",
              label: "Total Titles",
              value: (m.totalItems ?? detailItemsFiltered.length).toLocaleString(),
              note: `${m.playApps || 0} Play · ${m.amazonApps || 0} Amazon`
            },
            {
              key: "publishers",
              label: "Publishers",
              value: (m.publishers || 0).toLocaleString(),
              note: "Distinct developer accounts"
            },
            {
              key: "published-removed",
              label: "Published / Removed",
              value: (m.published || 0).toLocaleString(),
              suffix: `/ ${m.removed || 0} removed`,
              note: "Active vs suspended titles"
            },
            {
              key: "installs",
              label: "Daily / Total Installs",
              value: formatCompact(m.dailyInstalls || 0),
              suffix: "/ day",
              note: `${formatCompact(m.totalInstalls || 0)} cumulative installs`,
              noteClass: "text-sem-success font-mono"
            }
          ]}
        />

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="relative flex-1 min-w-[220px] max-w-md">
            <AtlasIcon
              name="search"
              size={15}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-text-muted"
            />
            <input
              type="text"
              value={detailSearch}
              onChange={(e) => setDetailSearch(e.target.value)}
              placeholder="Filter games, packages, or publishers..."
              className="w-full h-9 pl-9 pr-3 rounded-lg bg-surface-solid border border-border-subtle text-xs text-text-main outline-none focus:border-accent"
            />
          </div>

          <div className="flex items-center gap-2">
            <span className="text-xs text-text-muted">Sort:</span>
            <select
              value={detailSort}
              onChange={(e) => setDetailSort(e.target.value)}
              className="h-9 px-3 rounded-lg bg-surface-solid border border-border-subtle text-xs text-text-main outline-none focus:border-accent"
            >
              <option value="daily">Daily Installs</option>
              <option value="installs">Total Installs</option>
              <option value="rating">Rating</option>
              <option value="updated">Last Updated</option>
              <option value="title">Title (A–Z)</option>
            </select>
          </div>
        </div>

        {detailLoading ? (
          <TableSkeleton rows={8} cols={7} />
        ) : detailItemsFiltered.length === 0 ? (
          <EmptyState
            icon="search_off"
            title="No matching titles in this collection"
            description="Adjust your search filter or add titles to this collection."
          />
        ) : (
          <div className="bg-surface-solid border border-border-subtle rounded-xl overflow-hidden">
            <div className="overflow-x-auto custom-scrollbar inline-inspection-scroll">
              <table className="mobile-card-table mobile-collection-detail w-full text-left border-collapse">
                <thead className="border-b border-border-subtle bg-input-bg/35">
                  <tr>
                    <th className="px-4 py-2.5 text-[11px] font-medium uppercase tracking-wider text-text-muted">
                      Title
                    </th>
                    <th className="px-3 py-2.5 text-[11px] font-medium uppercase tracking-wider text-text-muted">
                      Store / Status
                    </th>
                    <th className="px-3 py-2.5 text-[11px] font-medium uppercase tracking-wider text-text-muted">
                      Publisher
                    </th>
                    <th className="px-3 py-2.5 text-[11px] font-medium uppercase tracking-wider text-text-muted">
                      Competitor
                    </th>
                    <th className="px-3 py-2.5 text-[11px] font-medium uppercase tracking-wider text-text-muted text-right">
                      Daily Installs
                    </th>
                    <th className="px-3 py-2.5 text-[11px] font-medium uppercase tracking-wider text-text-muted text-right">
                      Total Installs
                    </th>
                    <th className="px-3 py-2.5 text-[11px] font-medium uppercase tracking-wider text-text-muted text-right">
                      Rating
                    </th>
                    <th className="px-3 py-2.5 text-[11px] font-medium uppercase tracking-wider text-text-muted text-right">
                      Last Updated
                    </th>
                    {isAdmin && activeCol?.isCustom && activeCol.kind === "manual" && (
                      <th className="px-3 py-2.5 w-10" />
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle text-xs">
                  {detailItemsFiltered.slice(0, 250).map((item) => (
                    <React.Fragment key={`${item.store}:${item.itemKey}`}>
                    <tr
                      {...inspectionRowProps(isInspected(activeGameDrawer, item), () => setActiveGameDrawer(prev => toggleInspection(prev, item)))}
                      className="hover:bg-input-bg/45 cursor-pointer transition-colors"
                    >
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3 min-w-0 max-w-[340px]">
                          {item.icon ? (
                            <GameIcon game={item}
                              src={item.icon}
                              alt=""
                              loading="lazy"
                              className="w-9 h-9 rounded-lg object-cover border border-border-subtle shrink-0"
                            />
                          ) : (
                            <div className="w-9 h-9 rounded-lg bg-input-bg border border-border-subtle flex items-center justify-center text-text-muted shrink-0">
                              <AtlasIcon name="sports_esports" size={16} />
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="text-[13px] font-medium text-text-main truncate">
                              {item.title}
                            </div>
                            <div className="text-[11px] font-mono text-text-muted truncate">
                              {item.package_name || item.asin}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          <Badge tone={item.store === "amazon" ? "warning" : "neutral"}>
                            {item.store === "amazon" ? "Amazon" : "Play"}
                          </Badge>
                          {item.is_suspended && <Badge tone="danger">Removed</Badge>}
                          {item.is_paid && <Badge tone="warning">Paid</Badge>}
                        </div>
                      </td>
                      <td className="px-3 py-3 text-text-muted max-w-[200px] truncate">
                        {item.publisher_name}
                      </td>
                      <td className="px-3 py-3 max-w-[180px] truncate">
                        {item.competitor_name ? (
                          <Badge tone="accent">{item.competitor_name}</Badge>
                        ) : (
                          <span className="text-text-muted">—</span>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-sem-success">
                        {item.installs_delta_1d > 0 ? `+${formatCompact(item.installs_delta_1d)}` : "0"}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-text-main font-medium">
                        {item.store === "amazon" ? "—" : formatCompact(item.real_installs)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-text-muted">
                        {item.rating ? Number(item.rating).toFixed(1) : "—"}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-text-muted whitespace-nowrap">
                        {item.last_updated_date ? String(item.last_updated_date).slice(0, 10) : "—"}
                      </td>
                      {isAdmin && activeCol?.isCustom && activeCol.kind === "manual" && (
                        <td className="px-3 py-3 text-right">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleModifyManualItems(activeCol.numericId || activeCol.id, "remove", [
                                { store: item.store, itemKey: item.itemKey }
                              ]);
                            }}
                            title="Remove from collection"
                            className="p-1.5 rounded-md text-text-muted hover:text-sem-danger hover:bg-sem-danger/10"
                          >
                            <AtlasIcon name="close" size={14} />
                          </button>
                        </td>
                      )}
                    </tr>
                    {isInspected(activeGameDrawer, item) && <InlineInspectionRow columns={isAdmin && activeCol?.isCustom && activeCol.kind === "manual" ? 9 : 8}>
                      <InlineGameInspector game={item} onClose={() => setActiveGameDrawer(null)} isAdmin={isAdmin}
                        onOpenCountryScan={onOpenCountryScan} onScanCountry={onScanCountry} countryScanning={countryScanning}
                        onRefreshTelemetry={onRefreshTelemetry} isRefreshing={telemetryRefreshingPkg === item.package_name}
                        onCollectionChanged={() => { void loadCollections({ fresh: true }); void loadCollectionDetail(selectedCollectionId, { fresh: true }); }}
                        showHistoryControl />
                    </InlineInspectionRow>}
                    </React.Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            {detailItemsFiltered.length > 250 && (
              <div className="px-4 py-2.5 border-t border-border-subtle text-xs text-text-muted">
                Showing top 250 of {detailItemsFiltered.length.toLocaleString()} titles. Use search or Export CSV for the full set.
              </div>
            )}
          </div>
        )}

        {addItemsModal &&
          createPortal(
            <div
              className="fixed inset-0 z-[120] bg-black/55 backdrop-blur-xs flex items-center justify-center p-4"
              onClick={() => !isAddingItems && setAddItemsModal(null)}
            >
              <form
                onSubmit={handleSubmitAddItems}
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-md bg-surface-solid border border-border-subtle rounded-xl p-5 space-y-4 shadow-2xl"
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="text-[15px] font-semibold text-text-main">
                      Add Titles to "{addItemsModal.name}"
                    </h3>
                    <p className="text-xs text-text-muted mt-0.5">
                      Paste Android package IDs or Amazon ASINs (one per line or comma-separated).
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAddItemsModal(null)}
                    className="p-1 rounded-lg hover:bg-input-bg text-text-muted"
                  >
                    <AtlasIcon name="close" size={16} />
                  </button>
                </div>

                <textarea
                  autoFocus
                  rows={5}
                  value={addItemsModal.text}
                  onChange={(e) =>
                    setAddItemsModal((prev) => (prev ? { ...prev, text: e.target.value, error: null } : null))
                  }
                  placeholder={"com.example.game1\ncom.example.game2\nB0EXAMPLE1"}
                  className="w-full rounded-lg bg-input-bg border border-border-subtle p-3 font-mono text-xs text-text-main outline-none focus:border-accent"
                />

                {addItemsModal.error && (
                  <div className="text-xs text-sem-danger">{addItemsModal.error}</div>
                )}

                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setAddItemsModal(null)}
                    className="h-9 px-3.5 rounded-lg border border-border-subtle bg-surface-solid text-xs font-medium text-text-main hover:bg-input-bg"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isAddingItems}
                    className="h-9 px-4 rounded-lg bg-btn-primary hover:bg-btn-primary-hover text-btn-primary-fg text-xs font-medium disabled:opacity-50"
                  >
                    {isAddingItems ? "Adding..." : "Add Titles"}
                  </button>
                </div>
              </form>
            </div>,
            document.body
          )}
        {collectionModalPortal}
      </div>
    );
  }

  /* -------------------------------------------------------------------------- */
  /* MAIN COLLECTIONS TABLE VIEW                                                 */
  /* -------------------------------------------------------------------------- */
  const startIdx = filteredCollections.length === 0 ? 0 : (safePage - 1) * rowsPerPage + 1;
  const endIdx = Math.min(filteredCollections.length, safePage * rowsPerPage);

  return (
    <div className="atlas-page-enter flex flex-col gap-5 max-w-[1440px] mx-auto w-full">
      <PageHeader
        title="Collections"
        subtitle="Curated and auto-updating market collections across Google Play and Amazon Appstore."
        actions={
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadCollections({ fresh: true })}
              disabled={refreshing}
              className="h-9 px-3 rounded-lg bg-surface-solid border border-border-subtle hover:bg-input-bg text-text-main text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <AtlasIcon name="refresh" size={14} className={refreshing ? "animate-spin" : "text-text-muted"} />
              Refresh
            </button>
            {isAdmin && (
              <button
                type="button"
                onClick={openCreateModal}
                className="h-9 px-3.5 rounded-lg bg-btn-primary hover:bg-btn-primary-hover text-btn-primary-fg text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <AtlasIcon name="add" size={15} />
                Create a collection
              </button>
            )}
          </div>
        }
      />

      {/* Filter Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-xl">
          <AtlasIcon
            name="search"
            size={15}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-text-muted"
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setPage(1);
            }}
            placeholder="Filter collections by name, description, or category..."
            className="w-full h-9 pl-9 pr-3 rounded-lg bg-surface-solid border border-border-subtle text-xs text-text-main outline-none focus:border-accent"
          />
        </div>

        <div className="inline-flex items-center p-0.5 rounded-lg bg-input-bg border border-border-subtle shrink-0 self-start sm:self-auto">
          {[
            { id: "all", label: "All" },
            { id: "smart", label: "Smart" },
            { id: "custom", label: "Custom" },
            { id: "category", label: "Categories" }
          ].map((pill) => (
            <a
              key={pill.id}
              href={COLLECTIONS_FILTER_TO_PATH[pill.id]}
              onClick={(e) => {
                if (!isPlainLeftClick(e)) return;
                e.preventDefault();
                setTypeFilter(pill.id);
                setPage(1);
              }}
              className={`px-3 h-7 rounded-md text-xs font-medium inline-flex items-center transition-colors ${
                typeFilter === pill.id
                  ? "bg-surface-solid text-text-main shadow-sm border border-border-subtle"
                  : "text-text-muted hover:text-text-main border border-transparent"
              }`}
            >
              {pill.label}
            </a>
          ))}
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-sem-danger/30 bg-sem-danger/10 px-4 py-3 text-xs text-sem-danger">
          {error}
        </div>
      )}

      {loading ? (
        <TableSkeleton rows={8} cols={8} />
      ) : filteredCollections.length === 0 ? (
        <EmptyState
          icon="layers"
          title="No collections match your filter"
          description={
            isAdmin
              ? "Try clearing your search or create a custom collection."
              : "Try clearing your search filter."
          }
          actions={
            searchQuery || typeFilter !== "all" ? (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  setTypeFilter("all");
                  setPage(1);
                }}
                className="h-8 px-3 rounded-lg bg-surface-solid border border-border-subtle text-xs font-medium text-text-main hover:bg-input-bg"
              >
                Reset filters
              </button>
            ) : null
          }
        />
      ) : (
        <div className="bg-surface-solid border border-border-subtle rounded-xl overflow-hidden">
          <div className="overflow-x-auto custom-scrollbar">
            <table className="mobile-card-table mobile-collection-overview w-full text-left border-collapse">
              <thead className="border-b border-border-subtle bg-input-bg/35">
                <tr>
                  {renderSortHeader("name", "Name", "left")}
                  {renderSortHeader("playApps", "Play Apps")}
                  {renderSortHeader("amazonApps", "Amazon Apps")}
                  {renderSortHeader("publishers", "Publishers")}
                  {renderSortHeader("published", "Published")}
                  {renderSortHeader("removed", "Removed")}
                  {renderSortHeader("dailyInstalls", "Daily Installs")}
                  {renderSortHeader("totalInstalls", "Total Installs")}
                  {isAdmin && <th className="px-3 py-2.5 w-16" />}
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle text-xs">
                {paginatedCollections.map((col) => {
                  const m = col.metrics || {};
                  const badge = getKindBadge(col);
                  return (
                    <tr
                      key={col.id}
                      onClick={(e) => {
                        if (!isPlainLeftClick(e)) return;
                        if (e.target.closest("a, button")) return;
                        openCollectionDetail(col);
                      }}
                      className="hover:bg-input-bg/45 cursor-pointer transition-colors group"
                    >
                      <td className="px-4 py-3 min-w-[280px] max-w-[420px]">
                        <div className="flex items-center gap-3 min-w-0">
                          {m.previewIcon ? (
                            <img
                              src={m.previewIcon}
                              alt=""
                              loading="lazy"
                              className="w-10 h-10 rounded-lg object-cover border border-border-subtle shrink-0"
                            />
                          ) : (
                            <div className="w-10 h-10 rounded-lg bg-input-bg border border-border-subtle flex items-center justify-center text-text-muted shrink-0">
                              <AtlasIcon name={col.icon || "layers"} size={18} />
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 min-w-0">
                              <a
                                href={getCollectionDetailPath(col.id)}
                                onClick={(e) => {
                                  if (!isPlainLeftClick(e)) {
                                    e.stopPropagation();
                                    return;
                                  }
                                  e.preventDefault();
                                  e.stopPropagation();
                                  openCollectionDetail(col);
                                }}
                                className="text-[13px] font-semibold text-text-main truncate group-hover:text-link transition-colors"
                              >
                                {col.name}
                              </a>
                              <Badge tone={badge.tone} className="shrink-0">
                                {badge.label}
                              </Badge>
                            </div>
                            {col.description && (
                              <p className="text-xs text-text-muted truncate mt-0.5">{col.description}</p>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-text-main font-medium">
                        {(m.playApps || 0).toLocaleString()}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-text-muted">
                        {(m.amazonApps || 0).toLocaleString()}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-text-main">
                        {(m.publishers || 0).toLocaleString()}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-text-main">
                        {(m.published || 0).toLocaleString()}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-text-muted">
                        {m.removed > 0 ? (
                          <span className="text-sem-danger font-medium">{m.removed.toLocaleString()}</span>
                        ) : (
                          "0"
                        )}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-sem-success font-medium">
                        {formatCompact(m.dailyInstalls || 0)}
                      </td>
                      <td className="px-3 py-3 text-right font-mono tabular-nums text-text-main font-semibold">
                        {formatCompact(m.totalInstalls || 0)}
                      </td>
                      {isAdmin && (
                        <td className="px-3 py-3 text-right whitespace-nowrap">
                          {col.isCustom && (
                            <div className="inline-flex items-center gap-1 opacity-65 group-hover:opacity-100">
                              <button
                                type="button"
                                onClick={(e) => openEditModal(col, e)}
                                title="Edit collection"
                                className="p-1.5 rounded-md text-text-muted hover:text-text-main hover:bg-input-bg"
                              >
                                <AtlasIcon name="edit" size={14} />
                              </button>
                              <button
                                type="button"
                                onClick={(e) => void handleDeleteCollection(col, e)}
                                title="Delete collection"
                                className="p-1.5 rounded-md text-text-muted hover:text-sem-danger hover:bg-sem-danger/10"
                              >
                                <AtlasIcon name="delete" size={14} />
                              </button>
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Pagination Footer */}
          <div className="px-4 py-3 border-t border-border-subtle flex flex-wrap items-center justify-between gap-3 text-xs text-text-muted">
            <div className="flex items-center gap-2">
              <span>Rows per page:</span>
              <select
                value={rowsPerPage}
                onChange={(e) => {
                  setRowsPerPage(Number(e.target.value));
                  setPage(1);
                }}
                className="h-7 px-2 rounded-md bg-input-bg border border-border-subtle text-text-main outline-none"
              >
                <option value={10}>10</option>
                <option value={25}>25</option>
                <option value={50}>50</option>
              </select>
            </div>

            <div className="flex items-center gap-3 tabular-nums">
              <span>
                {startIdx}–{endIdx} of {filteredCollections.length}
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  aria-label="Previous page"
                  className="w-7 h-7 rounded-md border border-border-subtle bg-surface-solid hover:bg-input-bg flex items-center justify-center disabled:opacity-40"
                >
                  <AtlasIcon name="chevron_right" size={14} className="rotate-180" />
                </button>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  aria-label="Next page"
                  className="w-7 h-7 rounded-md border border-border-subtle bg-surface-solid hover:bg-input-bg flex items-center justify-center disabled:opacity-40"
                >
                  <AtlasIcon name="chevron_right" size={14} />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {collectionModalPortal}
    </div>
  );
}

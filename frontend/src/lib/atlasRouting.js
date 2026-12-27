export function normalizePathname(pathname) {
  return String(pathname || "/").toLowerCase().replace(/\/+$/, "") || "/";
}

export function isPlainLeftClick(e) {
  return Boolean(e && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey);
}

export function pushAtlasPath(path, state = {}, { replace = false } = {}) {
  if (typeof window === "undefined") return;
  const curTrimmed = String(window.location.pathname || "/").replace(/\/+$/, "") || "/";
  const nextTrimmed = String(path || "/").replace(/\/+$/, "") || "/";
  if (curTrimmed !== nextTrimmed) {
    window.history[replace ? "replaceState" : "pushState"](state, "", path);
  }
}

export const TAB_TO_PATH = {
  summary: "/summary",
  collections: "/collections",
  playStore: "/playstore",
  amazon: "/amazon",
  automated: "/targets",
  dashboard: "/dashboard",
  countryScans: "/country-scans",
  settings: "/settings"
};

export function resolveTabFromPath(pathname) {
  const p = normalizePathname(pathname);
  if (p === "/summary" || p.startsWith("/summary/")) return "summary";
  if (p === "/collections" || p.startsWith("/collections/")) return "collections";
  if (p === "/playstore" || p.startsWith("/playstore/")) return "playStore";
  if (p === "/amazon" || p.startsWith("/amazon/")) return "amazon";
  if (p === "/targets" || p.startsWith("/targets/")) return "automated";
  if (p === "/dashboard" || p.startsWith("/dashboard/")) return "dashboard";
  if (p === "/country-scans" || p.startsWith("/country-scans/")) return "countryScans";
  if (p === "/settings" || p.startsWith("/settings/")) return "settings";
  return null;
}

export function isPathWithinTab(tabId, pathname) {
  return resolveTabFromPath(pathname) === tabId;
}

export const PLAY_SUBTAB_TO_PATH = {
  all: "/playstore",
  game: "/playstore/games",
  app: "/playstore/apps",
  suspended_accounts: "/playstore/suspended-accounts",
  suspended_games: "/playstore/suspended-games",
  republished_games: "/playstore/republished"
};

export function resolvePlayStoreSubTab(pathname) {
  const p = normalizePathname(pathname);
  if (p === "/playstore") return "all";
  if (p === "/playstore/games") return "game";
  if (p === "/playstore/apps") return "app";
  if (p === "/playstore/suspended-accounts") return "suspended_accounts";
  if (p === "/playstore/suspended-games") return "suspended_games";
  if (p === "/playstore/republished") return "republished_games";
  return null;
}

export const SUMMARY_SUBTAB_TO_PATH = {
  overview: "/summary/overview",
  trends: "/summary",
  genres: "/summary/genres",
  competitors: "/summary/competitors",
  newcomers: "/summary/newcomers",
  reskins: "/summary/reskins"
};

export function resolveSummarySubTab(pathname) {
  const p = normalizePathname(pathname);
  if (p === "/summary") return "trends";
  if (p === "/summary/overview") return "overview";
  if (p === "/summary/trends") return "trends";
  if (p === "/summary/genres") return "genres";
  if (p === "/summary/competitors") return "competitors";
  if (p === "/summary/newcomers") return "newcomers";
  if (p === "/summary/reskins") return "reskins";
  return null;
}

export const AMAZON_SUBTAB_TO_PATH = {
  all: "/amazon",
  game: "/amazon/games",
  app: "/amazon/apps"
};

export function resolveAmazonSubTab(pathname) {
  const p = normalizePathname(pathname);
  if (p === "/amazon") return "all";
  if (p === "/amazon/games") return "game";
  if (p === "/amazon/apps") return "app";
  return null;
}

export const COLLECTIONS_FILTER_TO_PATH = {
  all: "/collections",
  smart: "/collections/smart",
  custom: "/collections/custom",
  category: "/collections/categories"
};

export function getCollectionDetailPath(id) {
  return `/collections/view/${encodeURIComponent(String(id))}`;
}

export function resolveCollectionsRoute(pathname) {
  const trimmed = String(pathname || "/").replace(/\/+$/, "") || "/";
  const viewMatch = trimmed.match(/^\/collections\/view\/(.+)$/i);
  if (viewMatch && viewMatch[1]) {
    try {
      return { typeFilter: null, selectedCollectionId: decodeURIComponent(viewMatch[1]) };
    } catch {
      return { typeFilter: null, selectedCollectionId: viewMatch[1] };
    }
  }
  const p = trimmed.toLowerCase();
  if (p === "/collections/smart") return { typeFilter: "smart", selectedCollectionId: null };
  if (p === "/collections/custom") return { typeFilter: "custom", selectedCollectionId: null };
  if (p === "/collections/categories") return { typeFilter: "category", selectedCollectionId: null };
  if (p === "/collections") return { typeFilter: "all", selectedCollectionId: null };
  return null;
}

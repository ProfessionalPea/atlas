import MobileSheet from "./components/ui/MobileSheet.jsx";
import useMobileLayout from "./lib/useMobileLayout.js";
import { useState, useEffect, useContext, useRef } from "react";
import { atlasFetch } from "./lib/atlasFetch.js";
import { API_BASE } from "./apiConfig.js";
import AtlasFeedback from "./AtlasFeedback.jsx";
import AtlasIcon from "./components/ui/AtlasIcon.jsx";
import { Badge } from "./components/ui/UiPrimitives.jsx";
import { RecentContext } from "./components/ui/StudioContext";
import { HistoryPanel } from "./components/ui/InspectionTools.jsx";
import { KeywordPanel } from "./KeywordPanel.jsx";
import { inspectionKey } from "./lib/inlineInspection.js";

export function InlineInspectionRow({ columns, children }) {
  return <tr className="inline-inspection-row"><td className="inline-inspection-cell" colSpan={columns}>
    <div className="inline-inspection-viewport">{children}</div>
  </td></tr>;
}

function Fact({ label, children }) {
  return <div className="inline-game-fact"><dt>{label}</dt><dd>{children}</dd></div>;
}

export default function InlineGameInspector(props) {
  const mobile = useMobileLayout();
  if (!props.game) return null;
  const inspector = <GameInspector key={inspectionKey(props.game)} {...props}
    showMobileDetails={mobile} showStats={mobile || props.showStats} showHistoryControl={mobile || props.showHistoryControl} />;
  if (mobile) return <MobileSheet title="Game details" className="mobile-inspection-sheet" onClose={props.onClose}>{inspector}</MobileSheet>;
  return inspector;
}

function GameInspector({
  game: sourceGame, onClose, onRefreshTelemetry, isRefreshing = false,
  onOpenCountryScan, onScanCountry, onQueueCountry, countryScanning = false, isAdmin = false,
  publisherName, showStats = false, showMobileDetails = false, showHistory = false, showHistoryControl = false,
  reveal = false, onCollectionChanged
}) {
  const [refreshed, setRefreshed] = useState(null);
  const game = refreshed ? { ...sourceGame, ...refreshed } : sourceGame;
  const refresh = async (event) => {
    const updated = await onRefreshTelemetry?.(game, event);
    if (updated && typeof updated === "object" && updated.package_name === game.package_name) setRefreshed(updated);
  };
  const [keywordTarget, setKeywordTarget] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [managementOpen, setManagementOpen] = useState(false);
  const [countryInfoOpen, setCountryInfoOpen] = useState(false);
  const root = useRef(null);
  const recent = useContext(RecentContext);
  const amazon = Boolean(game.asin || game.store === "amazon");
  const identifier = amazon ? game.asin || game.itemKey : game.package_name || game.itemKey;
  useEffect(() => {
    if (!recent || !identifier) return;
    recent.current = [game, ...recent.current.filter(item => (amazon ? item.asin : item.package_name) !== identifier)].slice(0, 4);
  }, [recent, game, amazon, identifier]);
  useEffect(() => {
    const node = root.current;
    const rect = node?.getBoundingClientRect();
    const scroll = node?.closest(".catalog-scroll");
    if (!rect) return;
    // Only adjust vertically, and only when necessary. Preserve the
    // horizontal scroll position and user-resized column widths.
    if (scroll) {
      const viewport = scroll.getBoundingClientRect();
      if (rect.bottom > viewport.bottom) scroll.scrollTop += Math.min(rect.bottom - viewport.bottom + 8, Math.max(0, rect.top - viewport.top - 40));
    }
    if (reveal && (rect.top < 64 || rect.bottom > window.innerHeight)) node.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  }, [reveal]);
  const close = () => {
    const row = root.current?.closest("tr.inline-inspection-row")?.previousElementSibling;
    onClose?.();
    row?.focus({ preventScroll: true });
  };
  // Escape only when focus is inside the inspector; nested dialogs retain
  // their own Escape handlers and never collapse the underlying game.
  const onKeyDown = event => {
    if (event.key !== "Escape" || keywordTarget || event.defaultPrevented || !event.currentTarget.contains(event.target)) return;
    event.stopPropagation();
    if (managementOpen) setManagementOpen(false);
    else if (historyOpen) setHistoryOpen(false);
    else if (countryInfoOpen) setCountryInfoOpen(false);
    else close();
  };
  const [manualOverrideStatus, setManualOverrideStatus] = useState(game?.manual_price_status || "AUTO");
  const [manualOverrideNote, setManualOverrideNote] = useState(game?.manual_price_note || "");
  const [isSavingManual, setIsSavingManual] = useState(false);
  const [manualMessage, setManualMessage] = useState(null);
  const [showMonetizationEditor, setShowMonetizationEditor] = useState(false);
  const [collectionsMenuOpen, setCollectionsMenuOpen] = useState(false);
  const [manualCollections, setManualCollections] = useState([]);
  const [collectionsLoading, setCollectionsLoading] = useState(false);
  const [togglingCollectionId, setTogglingCollectionId] = useState(null);

  useEffect(() => {
    setManualOverrideStatus(game?.manual_price_status || "AUTO");
    setManualOverrideNote(game?.manual_price_note || "");
    setManualMessage(null);
    setShowMonetizationEditor(false);
    setCollectionsMenuOpen(false);
  }, [game?.package_name, game?.manual_price_status, game?.manual_price_note]);

  const handleOpenCollectionsMenu = async () => {
    if (!isAdmin) return;
    const nextOpen = !collectionsMenuOpen;
    setCollectionsMenuOpen(nextOpen);
    if (!nextOpen) return;
    setCollectionsLoading(true);
    try {
      const token = localStorage.getItem("atlas_auth_token") || "";
      const res = await atlasFetch(`${API_BASE}/api/collections`, {
        headers: token ? { "x-atlas-token": token } : {}
      });
      if (!res.ok) throw new Error("Failed to load collections.");
      const data = await res.json().catch(() => ({}));
      const manuals = (Array.isArray(data?.collections) ? data.collections : []).filter(
        (c) => c.kind === "manual"
      );
      setManualCollections(manuals);
    } catch {
      AtlasFeedback.toast("Failed to load collections.", { tone: "danger" });
    } finally {
      setCollectionsLoading(false);
    }
  };

  const handleToggleCollectionItem = async (col) => {
    if (!isAdmin || !game?.package_name || togglingCollectionId) return;
    const colId = col.numericId || col.id;
    const itemKey = `play:${String(game.package_name).toLowerCase()}`;
    const alreadyIn = Array.isArray(col.itemKeys) && col.itemKeys.includes(itemKey);
    const action = alreadyIn ? "remove" : "add";
    setTogglingCollectionId(colId);
    try {
      const token = localStorage.getItem("atlas_auth_token") || "";
      const res = await atlasFetch(`${API_BASE}/api/collections/${colId}/items`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { "x-atlas-token": token } : {})
        },
        body: JSON.stringify({
          action,
          items: [{ store: "play", itemKey: game.package_name }]
        })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Failed to update collection.");
      }
      setManualCollections((prev) =>
        prev.map((c) => {
          if (String(c.numericId || c.id) !== String(colId)) return c;
          const prevKeys = Array.isArray(c.itemKeys) ? c.itemKeys : [];
          return {
            ...c,
            itemKeys:
              action === "add"
                ? [...new Set([...prevKeys, itemKey])]
                : prevKeys.filter((k) => k !== itemKey)
          };
        })
      );
      onCollectionChanged?.();
      AtlasFeedback.toast(
        action === "add" ? `Added to "${col.name}".` : `Removed from "${col.name}".`,
        { tone: "success" }
      );
    } catch (err) {
      AtlasFeedback.toast(err?.message || "Failed to update collection.", { tone: "danger" });
    } finally {
      setTogglingCollectionId(null);
    }
  };

  const handleSaveManualPricing = async () => {
    if (!isAdmin || !game?.package_name) return;
    setIsSavingManual(true);
    setManualMessage(null);
    try {
      const res = await atlasFetch(
        `${API_BASE}/api/play/games/${encodeURIComponent(game.package_name)}/manual-pricing`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-atlas-token": localStorage.getItem("atlas_auth_token") || ""
          },
          body: JSON.stringify({
            status: manualOverrideStatus === "AUTO" ? "CLEAR" : manualOverrideStatus,
            note: manualOverrideNote.trim() || undefined
          })
        }
      );
      const data = await res.json();
      if (res.ok) {
        setManualMessage({ type: "success", text: "Monetization override updated." });
        AtlasFeedback.toast("Monetization override updated.", { tone: "success" });
        if (onRefreshTelemetry) {
          await refresh();
        }
      } else {
        setManualMessage({ type: "error", text: data.error || "Failed to save override." });
      }
    } catch (e) {
      setManualMessage({ type: "error", text: e.message });
    } finally {
      setIsSavingManual(false);
    }
  };

  const canEditPricing = game.release_status === "PRE_REGISTERED" || game.pricing === "tba" ||
    game.price_status === "PRICE_TBA" || game.is_manual_price || game.monetization_hint === "LIKELY_PAID";
  const monetizationEditor = isAdmin && canEditPricing && showMonetizationEditor && (
                  <div className="bg-input-bg/50 border border-border-subtle rounded-xl p-3.5 flex flex-col gap-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-text-main flex items-center gap-1.5">
                        <AtlasIcon name="tune" size={15} className="text-text-muted" />
                        Monetization Override
                      </span>
                      {game.is_manual_price && (
                        <Badge tone="warning">
                          Manual ({game.manual_price_by || "admin"})
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label="Pricing override"
                        value={manualOverrideStatus}
                        onChange={(e) => setManualOverrideStatus(e.target.value)}
                        className="h-9 px-2.5 rounded-lg bg-surface-solid border border-border-subtle text-xs font-medium text-text-main focus:border-accent focus:outline-none min-w-[130px] flex-1"
                      >
                        <option value="AUTO">Auto</option>
                        <option value="PAID">Paid</option>
                        <option value="FREE">Free</option>
                      </select>
                      <input
                        type="text"
                        aria-label="Pricing override note"
                        value={manualOverrideNote}
                        onChange={(e) => setManualOverrideNote(e.target.value)}
                        placeholder="Note (optional)..."
                        className="h-9 px-2.5 rounded-lg bg-surface-solid border border-border-subtle text-xs text-text-main focus:border-accent focus:outline-none min-w-[130px] flex-1"
                      />
                      <button
                        type="button"
                        disabled={isSavingManual}
                        onClick={handleSaveManualPricing}
                        className="h-9 px-3.5 rounded-lg bg-btn-primary hover:bg-btn-primary-hover text-btn-primary-fg font-medium text-xs transition-colors disabled:opacity-50 shrink-0"
                      >
                        {isSavingManual ? "Saving..." : "Apply"}
                      </button>
                    </div>
                    {manualMessage && (
                      <div
                        className={`text-xs font-medium ${
                          manualMessage.type === "success" ? "text-sem-success" : "text-sem-danger"
                        }`}
                      >
                        {manualMessage.text}
                      </div>
                    )}
                  </div>
                );
  const collectionAction = isAdmin && game.package_name && (
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => void handleOpenCollectionsMenu()}
                      className="w-full h-9 px-3 rounded-lg bg-surface-solid border border-border-subtle hover:bg-input-bg text-text-main text-xs font-medium transition-colors flex items-center justify-center gap-1.5"
                    >
                      <AtlasIcon name="playlist_add" size={15} className="text-text-muted" />
                      Add to Collection
                    </button>

                    {collectionsMenuOpen && (
                      <div className="bg-surface-solid border border-border-subtle rounded-lg p-2 space-y-1 mt-2 max-h-52 overflow-y-auto">
                        <div className="px-2 py-1 text-[11px] font-medium text-text-muted uppercase tracking-wider border-b border-border-subtle">
                          Manual Collections
                        </div>
                        {collectionsLoading ? (
                          <div className="py-3 text-center text-xs text-text-muted">Loading...</div>
                        ) : manualCollections.length === 0 ? (
                          <div className="px-2 py-2.5 text-xs text-text-muted">
                            No manual collections yet. Create one in the Collections tab.
                          </div>
                        ) : (
                          manualCollections.map((col) => {
                            const colId = col.numericId || col.id;
                            const inCollection =
                              Array.isArray(col.itemKeys) &&
                              col.itemKeys.includes(`play:${String(game.package_name).toLowerCase()}`);
                            return (
                              <button
                                key={col.id}
                                type="button"
                                disabled={togglingCollectionId === colId}
                                onClick={() => void handleToggleCollectionItem(col)}
                                className="w-full px-2.5 py-1.5 rounded-lg hover:bg-input-bg text-left text-xs text-text-main flex items-center justify-between gap-2 disabled:opacity-50"
                              >
                                <span className="truncate">{col.name}</span>
                                {inCollection && (
                                  <AtlasIcon name="check" size={14} className="text-sem-success shrink-0" />
                                )}
                              </button>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>
                );
  const countryLiveCount = game.country_scan?.liveCount ?? game.country_scan?.counts?.live ?? game.suspension_country_scan?.liveCount ?? game.suspension_country_scan?.counts?.live;
  const countryLabel = countryLiveCount != null ? `${countryLiveCount} of 176 countries live` : Object.hasOwn(game, "country_scan") ? "Not yet scanned" : "View saved scan";
  const publisher = publisherName || game.publisher_name || game.developer_name || "Unknown publisher";
  const date = value => value ? String(value).slice(0, 10) : "Unknown";
  const velocity = game.installs_delta_1d != null ? Number(game.installs_delta_1d).toLocaleString(undefined, { signDisplay: "exceptZero" }) + "/day" : "—";
  const storeUrl = /^https?:\/\//i.test(game.url || "") ? game.url : (amazon ? `https://www.amazon.com/dp/${encodeURIComponent(identifier || "")}` : `https://play.google.com/store/apps/details?id=${encodeURIComponent(identifier || "")}`);
  const storeLink = identifier && <a href={storeUrl} target="_blank" rel="noopener noreferrer" className="inspection-store-link inline-game-store">
    {amazon ? <AtlasIcon name="storefront" size={19} /> : <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round" aria-hidden="true"><path d="M4.5 3.2 20 12 4.5 20.8Z"/><path d="m4.5 3.2 11.1 11.3M4.5 20.8 15.6 9.5"/></svg>}
    <span>{amazon ? "Open on Amazon Appstore" : "Open on Play Store"}</span>
    <AtlasIcon name="open_in_new" size={15} className="store-link-arrow" />
  </a>;
  return <>
    <section ref={root} className="inline-game-inspector" aria-label={`Details for ${game.title || identifier}`} onKeyDown={onKeyDown}>
      <div className="inline-game-layout">
        <div className="inline-game-identity">
          {game.icon ? <img src={game.icon} alt="" loading="lazy" decoding="async" className="inline-game-icon" /> : <div className="inline-game-icon inline-game-placeholder"><AtlasIcon name="sports_esports" size={28}/></div>}
          <div className="min-w-0">
            <h3>{game.title || identifier}</h3>
            <p>{publisher}</p>
            {game.competitor_name && <span className="inline-game-competitor">{game.competitor_name}</span>}
          </div>
        </div>
        <div className="inline-game-data">
          <dl className="inline-game-facts">
            {amazon ? <>
              <Fact label="Launch date">{date(game.release_date)}</Fact>
              <Fact label="Pricing">{game.pricing === "free" ? "Free" : game.price != null ? `$${Number(game.price).toFixed(2)}` : "—"}</Fact>
              {showStats && <Fact label="Rating">{game.rating ?? "—"} · {Number(game.review_count || 0).toLocaleString()} reviews</Fact>}
            </> : <>
              <Fact label="First seen">{date(game.first_seen_at)}</Fact>
              <Fact label="Daily change">{velocity}</Fact>
              {showStats && <>
                <Fact label="Real installs">{game.real_installs != null ? Number(game.real_installs).toLocaleString() : game.installs || (game.min_installs != null ? Number(game.min_installs).toLocaleString() : "—")}</Fact>
                <Fact label="Rating & reviews">{game.rating || "—"} · {Number(game.review_count ?? game.ratings_count ?? 0).toLocaleString()} reviews</Fact>
                <Fact label="Original release">{date(game.original_release_date || game.release_date)}</Fact>
                {showMobileDetails && <Fact label="Last updated">{date(game.last_updated_date)}</Fact>}
              </>}
            </>}
          </dl>
          {identifier && <div className="inline-game-identifier">
            <div className="min-w-0"><span>{amazon ? "ASIN" : "Package ID"}</span><code>{identifier}</code></div>
            <button type="button" className="inline-game-icon-button" title={`Copy ${amazon ? "ASIN" : "package ID"}`} aria-label={`Copy ${identifier}`} onClick={() => AtlasFeedback.copy(identifier, amazon ? "ASIN" : "Package ID")}><AtlasIcon name="content_copy" size={15}/></button>
          </div>}
          {!amazon && showHistoryControl && Array.isArray(game.sparkline) && game.sparkline.length >= 2 && <button type="button" className="inline-game-text-button" aria-expanded={historyOpen} onClick={() => setHistoryOpen(v => !v)}>Install history <AtlasIcon name="expand_more" size={14}/></button>}
        </div>
        <div className="inline-game-actions">
          {storeLink}
          {!amazon && identifier && <div className="inline-game-action-pair">
            <button type="button" className="inline-game-secondary" onClick={() => setKeywordTarget({ packageName: identifier, title: game.title || identifier })}><AtlasIcon name="key" size={16}/> Keywords</button>
            <button type="button" className="inline-game-secondary inline-game-country" onClick={() => onOpenCountryScan ? onOpenCountryScan(identifier) : setCountryInfoOpen(v => !v)}><AtlasIcon name="public" size={17}/><span>Country availability<small>{countryLabel}</small></span></button>
          </div>}
          {isAdmin && !amazon && identifier && <button type="button" className="inline-game-text-button inline-game-manage" aria-expanded={managementOpen} onClick={() => setManagementOpen(v => !v)}><AtlasIcon name="settings" size={15}/> Management <AtlasIcon name="expand_more" size={14}/></button>}
        </div>
        <button type="button" className="inline-game-icon-button inline-game-close" onClick={close} title="Collapse details" aria-label="Collapse game details"><AtlasIcon name="expand_less" size={19}/></button>
      </div>
      {countryInfoOpen && <p className="inline-game-note">{countryLiveCount != null ? countryLabel : "No country scan data is available in this view."}</p>}
      {!amazon && (showHistory || historyOpen) && <div className="inline-game-history"><HistoryPanel points={game.sparkline}/></div>}
      {isAdmin && !amazon && managementOpen && <div className="inline-game-management">
        <div className="inline-game-management-actions">
          {onRefreshTelemetry && <button type="button" className="inline-game-secondary" disabled={isRefreshing} onClick={refresh}><AtlasIcon name="refresh" size={15} className={isRefreshing ? "animate-spin" : ""}/>{isRefreshing ? "Refreshing…" : "Refresh telemetry"}</button>}
          {onScanCountry && <button type="button" className="inline-game-secondary" disabled={countryScanning} onClick={() => onScanCountry(identifier)}><AtlasIcon name="public" size={15}/>{countryScanning ? "Scanning…" : "Scan 176 countries"}</button>}
          {showMobileDetails && onQueueCountry && <button type="button" className="inline-game-secondary" disabled={countryScanning} onClick={() => onQueueCountry(identifier)}><AtlasIcon name="public" size={15}/> Queue country scan</button>}
          {collectionAction}
          {canEditPricing && <button type="button" className="inline-game-secondary" aria-expanded={showMonetizationEditor} onClick={() => setShowMonetizationEditor(v => !v)}><AtlasIcon name="tune" size={15}/> Edit pricing</button>}
        </div>
        {monetizationEditor}
      </div>}
    </section>
    {keywordTarget && <KeywordPanel packageName={keywordTarget.packageName} title={keywordTarget.title} onClose={() => setKeywordTarget(null)}/>}
  </>;
}

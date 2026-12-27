import { atlasFetch } from "./lib/atlasFetch.js";
import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { API_BASE } from "./apiConfig";
import AtlasSelect from "./AtlasSelect";
import { AtlasFeedback } from "./AtlasFeedback.jsx";
import AtlasIcon from "./components/ui/AtlasIcon.jsx";
import { Badge } from "./components/ui/UiPrimitives.jsx";

export default function QuickGameLookupModal({
  isOpen,
  onClose,
  lists = [],
  onSaved
}) {
  let currentUser = null;
  try { currentUser = JSON.parse(localStorage.getItem("atlas_auth_user") || "null"); } catch {}
  const restricted = currentUser?.role !== "admin" && Boolean(currentUser?.permissions?.allowedCompetitorIds?.length);
  const canSave = currentUser?.role === "admin" || currentUser?.permissions?.canLookupSave !== false;
  const [inputVal, setInputVal] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [lookupData, setLookupData] = useState(null);
  const [selectedListId, setSelectedListId] = useState("");
  const [savedDone, setSavedDone] = useState(false);
  const [showFullDesc, setShowFullDesc] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => {
      if (e.key === "Escape") handleDiscardClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen]);

  const handleDiscardClose = () => {
    setInputVal("");
    setError(null);
    setLookupData(null);
    setSelectedListId("");
    setSavedDone(false);
    setShowFullDesc(false);
    onClose?.();
  };

  const buildHeaders = (extra = {}) => {
    const token = localStorage.getItem("atlas_auth_token") || localStorage.getItem("atlas_token") || "";
    return {
      Accept: "application/json",
      "ngrok-skip-browser-warning": "true",
      ...(token ? { "x-atlas-token": token, Authorization: `Bearer ${token}` } : {}),
      ...extra
    };
  };

  const handleLookup = async (e) => {
    if (e) e.preventDefault();
    const q = inputVal.trim();
    if (!q) {
      setError("Enter an Android package name (e.g. com.example.game) or Google Play URL.");
      return;
    }
    setLoading(true);
    setError(null);
    setLookupData(null);
    setSavedDone(false);
    setShowFullDesc(false);
    try {
      const res = await atlasFetch(`${API_BASE}/api/play/lookup?packageName=${encodeURIComponent(q)}`, {
        headers: buildHeaders()
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to look up package.");
      setLookupData(data);
    } catch (err) {
      setError(err.message || "Failed to look up package on Google Play.");
    } finally {
      setLoading(false);
    }
  };

  const handleSaveToAtlas = async () => {
    const pkg = lookupData?.game?.package_name;
    if (!pkg || saving || !canSave || (restricted && !selectedListId)) return;
    setSaving(true);
    setError(null);
    try {
      const res = await atlasFetch(`${API_BASE}/api/play/lookup/save`, {
        method: "POST",
        headers: buildHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          packageName: pkg,
          listId: selectedListId ? Number(selectedListId) : null
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to save game to Atlas.");
      setSavedDone(true);
      AtlasFeedback.toast(`Saved "${lookupData.game.title}" & publisher account to Atlas.`, { tone: "success" });
      if (onSaved) await onSaved(data);
    } catch (err) {
      setError(err.message || "Failed to save game to Atlas.");
    } finally {
      setSaving(false);
    }
  };

  if (!isOpen) return null;

  const g = lookupData?.game || null;
  const listOptions = [
    ...(restricted ? [] : [{ value: "", label: "No Competitor (Optional)", icon: "folder_open" }]),
    ...(lists || []).map((l) => ({
      value: String(l.id),
      label: l.name,
      icon: "folder"
    }))
  ];

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
      <div
        onClick={handleDiscardClose}
        className="fixed inset-0 bg-black/55 backdrop-blur-[2px]"
      />
      <div className="atlas-modal-card relative z-10 w-full max-w-2xl max-h-[90vh] bg-surface-solid border border-border-subtle rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-border-subtle flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AtlasIcon name="travel_explore" size={18} className="text-link" />
            <h3 className="text-sm font-semibold text-text-main">Quick Play Store Game Lookup</h3>
            <Badge tone="neutral">Temporary Preview</Badge>
          </div>
          <button
            type="button"
            onClick={handleDiscardClose}
            className="p-1.5 rounded-lg text-text-muted hover:text-text-main hover:bg-input-bg transition"
            aria-label="Close"
          >
            <AtlasIcon name="close" size={16} />
          </button>
        </div>

        {/* Search Input */}
        <form onSubmit={handleLookup} className="px-5 py-3.5 border-b border-border-subtle bg-input-bg/40 flex gap-2">
          <input
            type="text"
            value={inputVal}
            onChange={(e) => setInputVal(e.target.value)}
            placeholder="Enter package name (e.g. com.supercell.clashroyale) or Play Store URL..."
            autoFocus
            className="flex-1 h-9 px-3 rounded-lg bg-surface-solid border border-border-subtle text-xs text-text-main placeholder:text-text-muted focus:border-accent outline-none"
          />
          <button
            type="submit"
            disabled={loading}
            className="h-9 px-4 rounded-lg bg-btn-primary hover:bg-btn-primary-hover text-btn-primary-fg text-xs font-semibold transition disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            {loading && <AtlasIcon name="progress_activity" size={14} className="animate-spin" />}
            {loading ? "Fetching..." : "Inspect"}
          </button>
        </form>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {error && (
            <div className="p-3 rounded-xl bg-sem-danger/10 border border-sem-danger/30 text-xs text-sem-danger">
              {error}
            </div>
          )}

          {!g && !loading && !error && (
            <div className="py-12 text-center text-xs text-text-muted">
              Enter any Google Play package name to inspect live stats temporarily without saving to Atlas.
            </div>
          )}

          {g && (
            <>
              {/* App Identity */}
              <div className="flex items-start gap-3.5">
                {g.icon && (
                  <img
                    src={g.icon}
                    alt=""
                    className="w-14 h-14 rounded-xl object-cover border border-border-subtle shrink-0"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-base font-bold text-text-main truncate">{g.title}</h4>
                    {g.release_status === "PRE_REGISTERED" ? (
                      <Badge tone="accent">Pre-Reg</Badge>
                    ) : (
                      <Badge tone="success">Live</Badge>
                    )}
                    {g.pricing === "paid" && Number(g.price) > 0 && (
                      <Badge tone="warning">${Number(g.price).toFixed(2)}</Badge>
                    )}
                    {g.pricing === "tba" && <Badge tone="neutral">Price TBA</Badge>}
                    {g.pricing === "free" && <Badge tone="neutral">Free</Badge>}
                    {lookupData?.alreadyInAtlas || savedDone ? (
                      <Badge tone="success">In Atlas</Badge>
                    ) : (
                      <Badge tone="neutral">Not Saved</Badge>
                    )}
                  </div>
                  <div className="text-xs font-mono text-text-muted mt-0.5 flex items-center gap-2">
                    <span>{g.package_name}</span>
                    <a
                      href={g.store_url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-link hover:underline inline-flex items-center gap-0.5 font-sans"
                    >
                      Play Store <AtlasIcon name="open_in_new" size={11} />
                    </a>
                  </div>
                  <div className="text-xs text-text-muted mt-1">
                    Developer:{" "}
                    <a
                      href={g.developer_url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-text-main font-medium hover:text-link hover:underline"
                    >
                      {g.developer_name}
                    </a>
                    {g.category ? ` · ${g.category}` : ""}
                  </div>
                </div>
              </div>

              {/* KPI Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="p-3 rounded-xl bg-input-bg/60 border border-border-subtle">
                  <div className="text-[11px] text-text-muted uppercase">Real Installs</div>
                  <div className="text-sm font-bold font-mono text-text-main mt-0.5">
                    {g.real_installs != null ? Number(g.real_installs).toLocaleString() : g.installs || "—"}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-input-bg/60 border border-border-subtle">
                  <div className="text-[11px] text-text-muted uppercase">Rating & Reviews</div>
                  <div className="text-sm font-bold font-mono text-text-main mt-0.5">
                    {g.rating ? `${Number(g.rating).toFixed(1)} ★` : "—"} ({Number(g.review_count || 0).toLocaleString()})
                  </div>
                  {Number(g.written_reviews_count || 0) > 0 && (
                    <div className="text-[10px] text-text-muted mt-0.5">
                      {Number(g.written_reviews_count).toLocaleString()} written reviews
                    </div>
                  )}
                </div>
                <div className="p-3 rounded-xl bg-input-bg/60 border border-border-subtle">
                  <div className="text-[11px] text-text-muted uppercase">Original Release</div>
                  <div className="text-sm font-bold font-mono text-text-main mt-0.5">
                    {g.original_release_date || "—"}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-input-bg/60 border border-border-subtle">
                  <div className="text-[11px] text-text-muted uppercase">Last Updated</div>
                  <div className="text-sm font-bold font-mono text-text-main mt-0.5">
                    {g.last_updated_date || "—"}
                  </div>
                </div>
              </div>

              {/* Extra Metadata */}
              <div className="flex flex-wrap gap-2 text-xs text-text-muted">
                {g.content_rating && <Badge tone="neutral">{g.content_rating}</Badge>}
                {g.ad_supported && <Badge tone="neutral">Contains Ads</Badge>}
                {g.offers_iap && <Badge tone="neutral">In-App Purchases</Badge>}
                {g.developer_website && (
                  <a
                    href={g.developer_website}
                    target="_blank"
                    rel="noreferrer"
                    className="text-link hover:underline inline-flex items-center gap-1"
                  >
                    Website <AtlasIcon name="open_in_new" size={11} />
                  </a>
                )}
              </div>

              {/* Description */}
              {(g.short_description || g.description) && (
                <div className="p-3.5 rounded-xl bg-input-bg/40 border border-border-subtle text-xs text-text-main space-y-1.5">
                  {g.short_description && <div className="font-medium">{g.short_description}</div>}
                  {g.description && (
                    <>
                      <div className={`text-text-muted whitespace-pre-line ${showFullDesc ? "" : "line-clamp-3"}`}>
                        {g.description}
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowFullDesc((v) => !v)}
                        className="text-link hover:underline font-medium"
                      >
                        {showFullDesc ? "Show less" : "Show full description"}
                      </button>
                    </>
                  )}
                </div>
              )}

              {/* Rating Histogram & Top Reviews */}
              {g.rating_histogram && (
                <div className="p-3.5 rounded-xl bg-input-bg/40 border border-border-subtle space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">Rating Breakdown</div>
                  {[5, 4, 3, 2, 1].map((star) => {
                    const count = Number(g.rating_histogram[star] || 0);
                    const total = [5, 4, 3, 2, 1].reduce((s, k) => s + Number(g.rating_histogram[k] || 0), 0);
                    const pct = total > 0 ? Math.round((count / total) * 100) : 0;
                    return (
                      <div key={star} className="flex items-center gap-2 text-[11px]">
                        <span className="w-6 font-mono text-text-muted shrink-0">{star}★</span>
                        <div className="flex-1 h-1.5 rounded-full bg-surface-solid overflow-hidden border border-border-subtle">
                          <div className="h-full bg-sem-warning" style={{ width: `${pct}%` }} />
                        </div>
                        <span className="w-12 text-right font-mono text-text-muted tabular-nums">{count.toLocaleString()}</span>
                      </div>
                    );
                  })}
                </div>
              )}

              {Array.isArray(g.sample_reviews) && g.sample_reviews.length > 0 && (
                <div className="p-3.5 rounded-xl bg-input-bg/40 border border-border-subtle space-y-2.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                    Top Play Store Reviews ({g.sample_reviews.length})
                  </div>
                  <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                    {g.sample_reviews.map((rev, idx) => (
                      <div key={rev.id || idx} className="p-2.5 rounded-lg bg-surface-solid border border-border-subtle text-xs space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-text-main truncate">{rev.userName}</span>
                          <span className="font-mono text-[11px] text-sem-warning shrink-0">
                            {rev.score}★{rev.date ? ` · ${String(rev.date).slice(0, 10)}` : ""}
                          </span>
                        </div>
                        <p className="text-text-muted leading-relaxed">{rev.text}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Screenshots */}
              {Array.isArray(g.screenshots) && g.screenshots.length > 0 && (
                <div className="flex gap-2 overflow-x-auto pb-1">
                  {g.screenshots.map((src, idx) => (
                    <img
                      key={idx}
                      src={src}
                      alt=""
                      className="h-32 rounded-lg border border-border-subtle object-cover shrink-0"
                      loading="lazy"
                    />
                  ))}
                </div>
              )}

              {/* Optional Competitor Assignment */}
              {canSave && (!lookupData?.alreadyInAtlas || restricted) && !savedDone && (
                <div className="pt-2 border-t border-border-subtle flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <span className="text-xs text-text-muted">Assign developer to competitor{restricted ? ":" : " (optional):"}</span>
                  <div className="w-full sm:w-64">
                    <AtlasSelect
                      value={selectedListId}
                      onChange={(val) => setSelectedListId(val)}
                      options={listOptions}
                      ariaLabel="Assign competitor"
                      placeholder={restricted ? "Select a permitted competitor" : "No Competitor (Optional)"}
                    />
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-border-subtle flex items-center justify-end gap-2 bg-input-bg/30">
          <button
            type="button"
            onClick={handleDiscardClose}
            className="h-9 px-4 rounded-lg bg-surface-solid border border-border-subtle text-text-main text-xs font-medium hover:border-border-strong transition"
          >
            {savedDone ? "Close" : "Close & Discard"}
          </button>
          {g && !savedDone && canSave && (
            <button
              type="button"
              disabled={saving || (restricted && !selectedListId)}
              onClick={handleSaveToAtlas}
              className="h-9 px-4 rounded-lg bg-btn-primary hover:bg-btn-primary-hover text-btn-primary-fg text-xs font-semibold transition disabled:opacity-50 inline-flex items-center gap-1.5"
            >
              {saving && <AtlasIcon name="progress_activity" size={14} className="animate-spin" />}
              {saving ? "Saving..." : lookupData?.alreadyInAtlas ? "Update in Atlas" : "Save to Atlas"}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

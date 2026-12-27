import { atlasFetch } from "./lib/atlasFetch.js";
import React, { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { API_BASE } from "./apiConfig";
import { AtlasFeedback } from "./AtlasFeedback.jsx";
import AtlasIcon from "./components/ui/AtlasIcon.jsx";
import { Badge } from "./components/ui/UiPrimitives.jsx";

const TAB_CHOICES = [
  { id: "summary", label: "Summary" },
  { id: "collections", label: "Collections" },
  { id: "playStore", label: "Play Store" },
  { id: "amazon", label: "Amazon" },
  { id: "automated", label: "Targets" }
];

export default function UserManagementPanel({ currentUserId }) {
  const [users, setUsers] = useState([]);
  const [competitorLists, setCompetitorLists] = useState([]);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState(null);
  const [saving, setSaving] = useState(false);
  const [compSearch, setCompSearch] = useState("");

  const authHeaders = useCallback((extra = {}) => {
    const token = localStorage.getItem("atlas_auth_token") || "";
    return {
      Accept: "application/json",
      "ngrok-skip-browser-warning": "true",
      ...(token ? { "x-atlas-token": token } : {}),
      ...extra
    };
  }, []);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [uRes, pRes] = await Promise.all([
        atlasFetch(`${API_BASE}/api/admin/users`, { headers: authHeaders() }),
        atlasFetch(`${API_BASE}/api/play/overview?paged=1&limit=0`, { headers: authHeaders() })
      ]);
      if (uRes.ok) {
        const uData = await uRes.json();
        setUsers(Array.isArray(uData.users) ? uData.users : []);
      }
      if (pRes.ok) {
        const pData = await pRes.json();
        setCompetitorLists(Array.isArray(pData.lists) ? pData.lists : []);
      }
    } catch {
      AtlasFeedback.toast("Failed to load user accounts.", { tone: "danger" });
    } finally {
      setLoading(false);
    }
  }, [authHeaders]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const openCreate = () => {
    setCompSearch("");
    setModal({
      mode: "create",
      username: "",
      password: "",
      role: "view-only",
      isActive: true,
      allowedTabs: [],
      allowedCompetitorIds: [],
      canLookupSave: true,
      error: null
    });
  };

  const openEdit = (u) => {
    setCompSearch("");
    setModal({
      mode: "edit",
      id: u.id,
      username: u.username || "",
      password: "",
      role: u.role || "view-only",
      isActive: u.is_active !== false,
      allowedTabs: Array.isArray(u.allowed_tabs) ? u.allowed_tabs : [],
      allowedCompetitorIds: Array.isArray(u.allowed_competitor_ids) ? u.allowed_competitor_ids.map(Number) : [],
      canLookupSave: u.can_lookup_save !== false,
      error: null
    });
  };

  const handleSaveModal = async (e) => {
    e.preventDefault();
    if (!modal || saving) return;
    const username = modal.username.trim();
    if (!username) {
      return setModal((m) => ({ ...m, error: "Username is required." }));
    }
    if (modal.mode === "create" && modal.password.length < 8) {
      return setModal((m) => ({ ...m, error: "Initial password must be at least 8 characters." }));
    }
    if (modal.mode === "edit" && modal.password && modal.password.length < 8) {
      return setModal((m) => ({ ...m, error: "New password must be at least 8 characters." }));
    }

    setSaving(true);
    setModal((m) => ({ ...m, error: null }));
    try {
      const payload = {
        username,
        role: modal.role,
        isActive: modal.isActive,
        allowedTabs: modal.role === "admin" ? null : (modal.allowedTabs.length > 0 ? modal.allowedTabs : null),
        allowedCompetitorIds:
          modal.role === "admin"
            ? null
            : (modal.allowedCompetitorIds.length > 0 ? modal.allowedCompetitorIds : null),
        canLookupSave: modal.canLookupSave,
        ...(modal.password ? { password: modal.password } : {})
      };
      const url = modal.mode === "create" ? `${API_BASE}/api/admin/users` : `${API_BASE}/api/admin/users/${modal.id}`;
      const res = await atlasFetch(url, {
        method: modal.mode === "create" ? "POST" : "PATCH",
        headers: authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save user.");
      AtlasFeedback.toast(modal.mode === "create" ? `Created user "${username}".` : `Updated user "${username}".`, {
        tone: "success"
      });
      setModal(null);
      await loadData();
    } catch (err) {
      setModal((m) => ({ ...m, error: err.message || "Failed to save user." }));
    } finally {
      setSaving(false);
    }
  };

  const handleRevoke = async (u) => {
    const ok = await AtlasFeedback.confirm(`Sign out all active sessions for "${u.username}"?`, {
      title: "Revoke Sessions?",
      confirmLabel: "Revoke"
    });
    if (!ok) return;
    try {
      const res = await atlasFetch(`${API_BASE}/api/admin/users/${u.id}/revoke`, {
        method: "POST",
        headers: authHeaders()
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to revoke sessions.");
      AtlasFeedback.toast(`Revoked active sessions for "${u.username}".`, { tone: "success" });
    } catch (err) {
      AtlasFeedback.toast(err.message, { tone: "danger" });
    }
  };

  const handleDelete = async (u) => {
    const ok = await AtlasFeedback.confirm(
      `Permanently delete user "${u.username}"? Their access to Atlas will be revoked immediately.`,
      { title: "Delete User?", confirmLabel: "Delete", destructive: true }
    );
    if (!ok) return;
    try {
      const res = await atlasFetch(`${API_BASE}/api/admin/users/${u.id}`, {
        method: "DELETE",
        headers: authHeaders()
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to delete user.");
      AtlasFeedback.toast(`Deleted user "${u.username}".`, { tone: "success" });
      await loadData();
    } catch (err) {
      AtlasFeedback.toast(err.message, { tone: "danger" });
    }
  };

  return (
    <div className="bg-surface-solid border border-border-subtle rounded-xl p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 className="text-[15px] font-semibold text-text-main flex items-center gap-2">
            <AtlasIcon name="group" size={18} className="text-link" />
            Users &amp; Access Management
          </h3>
          <p className="text-xs text-text-muted mt-0.5">
            Create custom accounts, restrict access to specific tabs or competitors, edit usernames, or revoke sessions.
          </p>
        </div>
        <button
          type="button"
          onClick={openCreate}
          className="h-9 px-3.5 rounded-lg bg-btn-primary hover:bg-btn-primary-hover text-btn-primary-fg text-xs font-semibold inline-flex items-center gap-1.5 shrink-0"
        >
          <AtlasIcon name="person_add" size={15} />
          Create User
        </button>
      </div>

      {loading ? (
        <div className="py-8 text-center text-xs text-text-muted">Loading users...</div>
      ) : (
        <div className="divide-y divide-border-subtle border border-border-subtle rounded-xl overflow-hidden">
          {users.map((u) => {
            const tabs = Array.isArray(u.allowed_tabs) && u.allowed_tabs.length > 0 ? u.allowed_tabs : null;
            const comps = Array.isArray(u.allowed_competitor_ids) && u.allowed_competitor_ids.length > 0 ? u.allowed_competitor_ids : null;
            return (
              <div key={u.id} className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-surface-solid hover:bg-input-bg/30">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-text-main">{u.username}</span>
                    <Badge tone={u.role === "admin" ? "accent" : "neutral"}>
                      {u.role === "admin" ? "Admin" : "Custom / View-Only"}
                    </Badge>
                    {u.is_active === false && <Badge tone="danger">Disabled</Badge>}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-text-muted">
                    <span>Tabs: {u.role === "admin" || !tabs ? "All" : tabs.join(", ")}</span>
                    <span>·</span>
                    <span>Competitors: {u.role === "admin" || !comps ? "All" : `${comps.length} selected`}</span>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => openEdit(u)}
                    className="h-8 px-2.5 rounded-lg bg-input-bg border border-border-subtle text-xs font-medium text-text-main hover:border-border-strong"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRevoke(u)}
                    title="Force sign-out on all devices"
                    className="h-8 px-2.5 rounded-lg bg-input-bg border border-border-subtle text-xs font-medium text-text-muted hover:text-text-main"
                  >
                    Revoke
                  </button>
                  {Number(u.id) !== Number(currentUserId) && (
                    <button
                      type="button"
                      onClick={() => void handleDelete(u)}
                      className="h-8 px-2.5 rounded-lg atlas-badge-danger border text-xs font-medium hover:opacity-90"
                    >
                      Delete
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {modal &&
        createPortal(
          <div
            className="fixed inset-0 z-[120] bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => !saving && setModal(null)}
          >
            <form
              onSubmit={handleSaveModal}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-lg max-h-[90vh] overflow-y-auto custom-scrollbar bg-surface-solid border border-border-subtle rounded-2xl p-6 space-y-4 shadow-2xl text-xs"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-text-main">
                  {modal.mode === "create" ? "Create User Account" : `Edit "${modal.username}"`}
                </h3>
                <button type="button" onClick={() => !saving && setModal(null)} className="p-1 text-text-muted hover:text-text-main">
                  <AtlasIcon name="close" size={16} />
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-text-muted font-medium mb-1">Username</label>
                  <input
                    type="text"
                    value={modal.username}
                    onChange={(e) => setModal((m) => ({ ...m, username: e.target.value }))}
                    className="w-full h-9 px-3 rounded-lg bg-input-bg border border-border-subtle text-text-main outline-none focus:border-accent"
                  />
                </div>
                <div>
                  <label className="block text-text-muted font-medium mb-1">
                    {modal.mode === "create" ? "Password (min 8 chars)" : "Reset Password (optional)"}
                  </label>
                  <input
                    type="password"
                    value={modal.password}
                    onChange={(e) => setModal((m) => ({ ...m, password: e.target.value }))}
                    placeholder={modal.mode === "edit" ? "Leave blank to keep current" : ""}
                    className="w-full h-9 px-3 rounded-lg bg-input-bg border border-border-subtle text-text-main outline-none focus:border-accent"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-text-muted font-medium mb-1">Role</label>
                  <select
                    value={modal.role}
                    onChange={(e) => setModal((m) => ({ ...m, role: e.target.value }))}
                    className="w-full h-9 px-2.5 rounded-lg bg-input-bg border border-border-subtle text-text-main outline-none"
                  >
                    <option value="view-only">Custom / View-Only</option>
                    <option value="admin">Administrator (Full Access)</option>
                  </select>
                </div>
                <div className="flex flex-col justify-end gap-1.5 pb-1">
                  <label className="inline-flex items-center gap-2 cursor-pointer text-text-main">
                    <input
                      type="checkbox"
                      checked={modal.isActive}
                      onChange={(e) => setModal((m) => ({ ...m, isActive: e.target.checked }))}
                    />
                    <span>Account Active</span>
                  </label>
                  {modal.role !== "admin" && (
                    <label className="inline-flex items-center gap-2 cursor-pointer text-text-main">
                      <input
                        type="checkbox"
                        checked={modal.canLookupSave}
                        onChange={(e) => setModal((m) => ({ ...m, canLookupSave: e.target.checked }))}
                      />
                      <span>Can Save from Lookup</span>
                    </label>
                  )}
                </div>
              </div>

              {modal.role !== "admin" && (
                <>
                  <div className="p-3 rounded-xl bg-input-bg/40 border border-border-subtle space-y-2">
                    <div className="font-semibold text-text-main">Allowed Tabs (leave all unchecked for all tabs)</div>
                    <div className="flex flex-wrap gap-3">
                      {TAB_CHOICES.map((t) => {
                        const checked = modal.allowedTabs.includes(t.id);
                        return (
                          <label key={t.id} className="inline-flex items-center gap-1.5 cursor-pointer text-text-main">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setModal((m) => ({
                                  ...m,
                                  allowedTabs: e.target.checked
                                    ? [...m.allowedTabs, t.id]
                                    : m.allowedTabs.filter((x) => x !== t.id)
                                }))
                              }
                            />
                            <span>{t.label}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <div className="p-3 rounded-xl bg-input-bg/40 border border-border-subtle space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-text-main">
                        Allowed Competitors ({modal.allowedCompetitorIds.length === 0 ? "All" : `${modal.allowedCompetitorIds.length} selected`})
                      </span>
                      {modal.allowedCompetitorIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setModal((m) => ({ ...m, allowedCompetitorIds: [] }))}
                          className="text-link hover:underline"
                        >
                          Allow All
                        </button>
                      )}
                    </div>
                    <input
                      type="text"
                      value={compSearch}
                      onChange={(e) => setCompSearch(e.target.value)}
                      placeholder="Filter competitors..."
                      className="w-full h-8 px-2.5 rounded-lg bg-surface-solid border border-border-subtle text-text-main outline-none"
                    />
                    <div className="max-h-36 overflow-y-auto space-y-1 pr-1">
                      {competitorLists
                        .filter((c) => !compSearch.trim() || String(c.name || "").toLowerCase().includes(compSearch.trim().toLowerCase()))
                        .map((c) => {
                          const cid = Number(c.id);
                          const checked = modal.allowedCompetitorIds.includes(cid);
                          return (
                            <label key={cid} className="flex items-center gap-2 py-0.5 cursor-pointer text-text-main">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) =>
                                  setModal((m) => ({
                                    ...m,
                                    allowedCompetitorIds: e.target.checked
                                      ? [...m.allowedCompetitorIds, cid]
                                      : m.allowedCompetitorIds.filter((x) => x !== cid)
                                  }))
                                }
                              />
                              <span className="truncate">{c.name}</span>
                            </label>
                          );
                        })}
                    </div>
                  </div>
                </>
              )}

              {modal.error && (
                <div className="text-xs text-sem-danger bg-sem-danger/10 border border-sem-danger/25 rounded-lg px-3 py-2">
                  {modal.error}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setModal(null)}
                  className="h-9 px-3.5 rounded-lg border border-border-subtle bg-surface-solid text-text-main font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="h-9 px-4 rounded-lg bg-btn-primary hover:bg-btn-primary-hover text-btn-primary-fg font-semibold disabled:opacity-50"
                >
                  {saving ? "Saving..." : modal.mode === "create" ? "Create User" : "Save Changes"}
                </button>
              </div>
            </form>
          </div>,
          document.body
        )}
    </div>
  );
}

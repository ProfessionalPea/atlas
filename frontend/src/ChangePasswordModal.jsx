import { atlasFetch } from "./lib/atlasFetch.js";
import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { API_BASE } from "./apiConfig";
import { AtlasFeedback } from "./AtlasFeedback.jsx";
import AtlasIcon from "./components/ui/AtlasIcon.jsx";
import { Badge } from "./components/ui/UiPrimitives.jsx";

export default function ChangePasswordModal({ isOpen, onClose, onTokenUpdated }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => {
      if (e.key === "Escape" && !saving) onClose?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, saving, onClose]);

  if (!isOpen) return null;

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError(null);
    if (!currentPassword) return setError("Current password is required.");
    if (newPassword.length < 8) return setError("New password must be at least 8 characters.");
    if (newPassword !== confirmPassword) return setError("New passwords do not match.");

    setSaving(true);
    try {
      const token = localStorage.getItem("atlas_auth_token") || "";
      const res = await atlasFetch(`${API_BASE}/api/auth/change-password`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "ngrok-skip-browser-warning": "true",
          ...(token ? { "x-atlas-token": token } : {})
        },
        body: JSON.stringify({ currentPassword, newPassword })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to update password.");
      if (data.token) {
        localStorage.setItem("atlas_auth_token", data.token);
        onTokenUpdated?.(data.token, data.user, data.cacheScope);
      }
      AtlasFeedback.toast("Password updated successfully.", { tone: "success" });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      onClose?.();
    } catch (err) {
      setError(err.message || "Failed to update password.");
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[120] bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={() => !saving && onClose?.()}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-surface-solid border border-border-subtle rounded-2xl p-6 space-y-4 shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-base font-semibold text-text-main flex items-center gap-2">
            <AtlasIcon name="lock" size={18} className="text-link" />
            Change Password
          </h3>
          <button
            type="button"
            onClick={() => !saving && onClose?.()}
            className="p-1 rounded-lg text-text-muted hover:text-text-main hover:bg-input-bg"
          >
            <AtlasIcon name="close" size={16} />
          </button>
        </div>

        <div className="space-y-3 text-xs">
          <div>
            <label className="block text-text-muted font-medium mb-1">Current Password</label>
            <input
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              autoFocus
              className="w-full h-9 px-3 rounded-lg bg-input-bg border border-border-subtle text-text-main outline-none focus:border-accent"
            />
          </div>
          <div>
            <label className="block text-text-muted font-medium mb-1">New Password (min 8 chars)</label>
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full h-9 px-3 rounded-lg bg-input-bg border border-border-subtle text-text-main outline-none focus:border-accent"
            />
          </div>
          <div>
            <label className="block text-text-muted font-medium mb-1">Confirm New Password</label>
            <input
              type="password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="w-full h-9 px-3 rounded-lg bg-input-bg border border-border-subtle text-text-main outline-none focus:border-accent"
            />
          </div>
        </div>

        {error && (
          <div className="text-xs text-sem-danger bg-sem-danger/10 border border-sem-danger/25 rounded-lg px-3 py-2">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={saving}
            onClick={() => onClose?.()}
            className="h-9 px-3.5 rounded-lg border border-border-subtle bg-surface-solid text-xs font-medium text-text-main hover:bg-input-bg"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="h-9 px-4 rounded-lg bg-btn-primary hover:bg-btn-primary-hover text-btn-primary-fg text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50"
          >
            {saving && <AtlasIcon name="progress_activity" size={14} className="animate-spin" />}
            {saving ? "Updating..." : "Update Password"}
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
}

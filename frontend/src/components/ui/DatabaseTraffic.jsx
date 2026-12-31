import { useCallback, useEffect, useState } from "react";

export default function DatabaseTraffic({ load }) {
  const [stats, setStats] = useState(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const refresh = useCallback(async (signal) => {
    setLoading(true);
    setError(false);
    try {
      const value = await load(signal);
      if (!signal?.aborted) setStats(value);
    } catch { if (!signal?.aborted) setError(true); }
    finally { if (!signal?.aborted) setLoading(false); }
  }, [load]);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);
  const mb = stats ? (stats.estimatedBytes / 1e6).toFixed(2) : "—";
  return <section className="bg-surface-solid border border-border-subtle rounded-xl p-5 space-y-3">
    <div className="flex items-start justify-between gap-3">
      <div><h3 className="font-semibold text-text-main">Database traffic</h3>
        <p className="text-xs text-text-muted mt-1">Estimated query response volume in the last 24 hours (or since backend restart).</p></div>
      <button type="button" disabled={loading} onClick={() => refresh()} className="h-9 px-3 rounded-lg border border-border-subtle text-sm shrink-0">Refresh</button>
    </div>
    <div className="grid grid-cols-2 gap-3">
      <div><p className="text-xs text-text-muted">Estimated response size</p><strong className="text-xl tabular-nums">{mb} MB</strong></div>
      <div><p className="text-xs text-text-muted">Rows returned</p><strong className="text-xl tabular-nums">{stats?.rows?.toLocaleString() ?? "—"}</strong></div>
    </div>
    {error && <p role="alert" className="text-sm text-sem-warning">Unable to load traffic estimate.</p>}
    <p className="text-xs text-text-muted">This is a sampled backend diagnostic, not billable egress. It excludes direct transaction traffic, other services and other instances. Check Supabase usage for the actual monthly total; aim below 2.5 GB and investigate at 3.5 GB.</p>
    <a href="https://supabase.com/dashboard" target="_blank" rel="noopener noreferrer" className="text-sm font-medium text-link underline">Open Supabase usage dashboard</a>
  </section>;
}

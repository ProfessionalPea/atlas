import { Scene } from "./StudioFlow.jsx";
import AtlasIcon from "./AtlasIcon.jsx";

export function Badge({ tone = "neutral", children, className = "", title }) {
  const toneClass = {
    neutral: "atlas-badge-neutral",
    accent: "atlas-badge-accent",
    success: "atlas-badge-success",
    warning: "atlas-badge-warning",
    danger: "atlas-badge-danger"
  }[tone] || "atlas-badge-neutral";

  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-xs font-medium whitespace-nowrap ${toneClass} ${className}`}
    >
      {children}
    </span>
  );
}

export function PageHeader({ title, subtitle, badge = null, actions = null, className = "" }) {
  return (
    <div className={`workspace-heading flex flex-col md:flex-row md:items-end justify-between gap-4 ${className}`}>
      <div className="workspace-title min-w-0">
        <Scene />
        <div className="flex items-center gap-2.5 flex-wrap">
          <h1 className="text-[20px] sm:text-[22px] font-semibold tracking-[-0.02em] text-text-main">
            {title}
          </h1>
          {badge}
        </div>
        {subtitle && (
          <p className="text-[13px] text-text-muted mt-1">{subtitle}</p>
        )}
      </div>
      {actions && (
        <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>
      )}
    </div>
  );
}

export function KpiStrip({ items = [], className = "" }) {
  if (!Array.isArray(items) || items.length === 0) return null;

  return (
    <div
      className={`bg-surface-solid border border-border-subtle rounded-xl overflow-hidden ${className}`}
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-border-subtle">
        {items.map((item) => {
          const isInteractive = typeof item.onClick === "function";
          const Tag = isInteractive ? "button" : "div";
          return (
            <Tag
              key={item.key || item.label}
              type={isInteractive ? "button" : undefined}
              onClick={item.onClick}
              className={`px-4 py-3.5 text-left flex flex-col justify-between min-w-0 ${
                isInteractive ? "hover:bg-input-bg/60 transition-colors cursor-pointer" : ""
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-text-muted truncate">
                  {item.label}
                </span>
                {item.badge}
              </div>
              <div className="mt-1.5 flex items-baseline gap-2 min-w-0">
                <span className="text-[22px] sm:text-[24px] font-semibold tracking-[-0.02em] text-text-main tabular-nums truncate">
                  {item.value}
                </span>
                {item.suffix && (
                  <span className="text-xs text-text-muted tabular-nums shrink-0">
                    {item.suffix}
                  </span>
                )}
              </div>
              {item.note && (
                <div className={`mt-1 text-xs truncate ${item.noteClass || "text-text-muted"}`}>
                  {item.note}
                </div>
              )}
            </Tag>
          );
        })}
      </div>
    </div>
  );
}

export function ScanProgressBanner({
  running = false,
  state = "idle",
  title,
  phase = "",
  meta = null,
  log = "",
  progressPct = 0,
  onCancel = null,
  cancelLabel = "Abort",
  onRetryFailed = null,
  failedCount = 0,
  failedDetails = [],
  retryDisabled = false,
  onDismiss = null,
  actionsExtra = null
}) {
  const knownProgress = progressPct != null && Number.isFinite(Number(progressPct));
  const clampedPct = Math.min(100, Math.max(0, Number(progressPct) || 0));
  const paused = state === "paused";
  const ongoing = running || paused;
  const tone = state === "error" ? "danger" : paused || failedCount > 0 ? "warning" : state === "cancelled" ? "neutral" : running ? "running" : state === "complete" ? "success" : "neutral";
  const icon = tone === "danger" ? "warning" : paused ? "pause_circle" : state === "cancelled" ? "stop_circle" : running ? "refresh" : tone === "warning" ? "warning" : "check_circle";
  const metrics = typeof meta === "string" ? meta.split(" · ") : null;

  return (
    <section className="atlas-scan-activity" data-tone={tone} data-running={ongoing}>
      <div className="atlas-scan-heading">
        <div className="atlas-scan-icon" aria-hidden="true"><AtlasIcon name={icon} size={21} /></div>
        <div className="min-w-0 flex-1">
          <div className="atlas-scan-title">{title}
            {phase && ongoing && <Badge tone={paused ? "warning" : "neutral"}>{String(phase).replace(/_/g, " ")}</Badge>}
          </div>
          {meta && <div className="atlas-scan-meta">{metrics ? metrics.map((metric, i) => <span key={i}>{metric}</span>) : meta}</div>}
        </div>
        {ongoing && <span className="atlas-scan-percent tabular-nums">{knownProgress ? Math.round(clampedPct) + "%" : paused ? "Paused" : "Working…"}</span>}
        <div className="atlas-scan-actions">
          {actionsExtra}
          {!running && failedCount > 0 && typeof onRetryFailed === "function" && (
            <button type="button" disabled={retryDisabled} onClick={onRetryFailed} className="h-8 px-3 rounded-lg atlas-badge-warning border text-xs font-medium inline-flex items-center gap-1.5 hover:opacity-90 disabled:opacity-50">
              <AtlasIcon name="refresh" size={14} /> Retry Failed ({failedCount})
            </button>
          )}
          {running && typeof onCancel === "function" && (
            <button type="button" onClick={onCancel} className="h-8 px-3 rounded-lg atlas-badge-danger border text-xs font-medium hover:opacity-90">{cancelLabel}</button>
          )}
          {!ongoing && typeof onDismiss === "function" && (
            <button type="button" onClick={onDismiss} aria-label="Dismiss banner" className="h-8 w-8 rounded-lg hover:bg-input-bg text-text-muted hover:text-text-main flex items-center justify-center">
              <AtlasIcon name="close" size={15} />
            </button>
          )}
        </div>
      </div>
      {ongoing && <div className="atlas-scan-track" role="progressbar" aria-label={title || "Scan progress"} aria-valuemin={0} aria-valuemax={100} {...(knownProgress ? { "aria-valuenow": Math.round(clampedPct) } : {})}>
        <div className="atlas-scan-fill" style={{ transform: `scaleX(${knownProgress ? clampedPct / 100 : 0})` }} />
      </div>}
      {log && <details className="atlas-scan-details" open={tone === "danger" ? true : undefined}>
        <summary><AtlasIcon name="expand_more" size={14} /> Scan details</summary>
        <p className="break-words">{log}</p>
        {!running && failedDetails.length > 0 && (
          <ul className="mt-2 max-h-48 overflow-y-auto divide-y divide-border-subtle">
            {failedDetails.map((failure, index) => (
              <li key={index} className="py-2 break-words">
                <span className="font-medium text-text-main">{failure.publisher}</span>
                <span className="block text-text-muted">{({timeout:"Google Play timed out",rate_limit:"Google Play rate limit",network:"Google Play connectivity",database:"Database connectivity"})[failure.failureKind] || "Scan could not complete"} · {failure.statusDetail}</span>
              </li>
            ))}
          </ul>
        )}
      </details>}
    </section>
  );
}

export function TableSkeleton({ rows = 6, cols = 6 }) {
  return (
    <div className="atlas-skeleton bg-surface-solid border border-border-subtle rounded-xl overflow-hidden" aria-hidden="true">
      <div className="divide-y divide-border-subtle">
        {Array.from({ length: rows }).map((_, rIdx) => (
          <div key={rIdx} className="px-4 py-3.5 flex items-center gap-4">
            <div className="w-9 h-9 rounded-lg bg-input-bg shrink-0" />
            <div className="flex-1 grid gap-3" style={{ gridTemplateColumns: `repeat(${Math.max(2, cols - 1)}, minmax(0, 1fr))` }}>
              {Array.from({ length: Math.max(2, cols - 1) }).map((__, cIdx) => (
                <div
                  key={cIdx}
                  className="h-3.5 rounded bg-input-bg"
                  style={{ width: cIdx === 0 ? "78%" : cIdx === 1 ? "62%" : "48%" }}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function EmptyState({ icon = "search_off", title, description, actions = null }) {
  return (
    <div className="atlas-empty-state bg-surface-solid border border-border-subtle rounded-xl py-12 px-6 flex flex-col items-center justify-center text-center">
      <div className="w-10 h-10 rounded-lg bg-input-bg border border-border-subtle text-text-muted flex items-center justify-center mb-3">
        <AtlasIcon name={icon} size={18} />
      </div>
      <h3 className="text-sm font-semibold text-text-main">{title}</h3>
      {description && (
        <p className="text-[13px] text-text-muted mt-1 max-w-md">{description}</p>
      )}
      {actions && <div className="mt-4 flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function SummarySkeleton({ trends = false }) {
  return (
    <div className="space-y-4" role="status" aria-label="Loading market summary">
      {!trends && <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="rounded-xl border border-border-subtle bg-surface-solid p-4 motion-safe:animate-pulse">
            <div className="h-3 w-2/3 rounded bg-input-bg" />
            <div className="h-7 w-1/2 rounded bg-input-bg my-3" />
            <div className="h-3 w-4/5 rounded bg-input-bg" />
          </div>
        ))}
      </div>}
      <TableSkeleton rows={trends ? 8 : 5} cols={trends ? 6 : 4} />
    </div>
  );
}

export function WorkspaceSkeleton({ title }) {
  return (
    <div className="space-y-5">
      <PageHeader title={title} />
      <div className="flex gap-3 motion-safe:animate-pulse" aria-hidden="true">
        <div className="bg-input-bg rounded-lg h-9 w-2/5" />
        <div className="bg-input-bg rounded-lg h-9 w-32" />
      </div>
      {["Summary", "Market Trends"].includes(title) ? <SummarySkeleton trends={title === "Market Trends"} /> : (
        <div role="status" aria-label={`Loading ${title}`}>
          <TableSkeleton rows={8} cols={title === "Collections" ? 8 : 7} />
        </div>
      )}
    </div>
  );
}

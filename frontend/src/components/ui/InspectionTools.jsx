import useMobileLayout from "../../lib/useMobileLayout.js";
import MobileSheet from "./MobileSheet.jsx";
import SlidingTabs from "./SlidingTabs.jsx";
import { createPortal } from "react-dom";
import { useContext, useEffect, useRef, useState } from "react";
import { StudioContext } from "./StudioContext";
import AtlasIcon from "./AtlasIcon";

export function MenuGroup({ label, children, className = "" }) {
  const ref = useRef(null);
  useEffect(() => {
    const close = e => {
      if (e.defaultPrevented || e.target?.closest?.(".mobile-sheet-layer")) return;
      if ((e.type === "keydown" && e.key === "Escape") ||
          (e.type === "pointerdown" && !ref.current?.contains(e.target))) {
        if (ref.current) ref.current.open = false;
      }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, []);
  return <details ref={ref} className={"inspection-menu relative " + className}>
    <summary>{label}<AtlasIcon name="expand_more" size={14} /></summary>
    <div className="inspection-menu-panel">{children}</div>
  </details>;
}

export function SecondaryFilters({ children }) {
  const studio = useContext(StudioContext);
  const mobile = useMobileLayout();
  const [open, setOpen] = useState(false);
  if (mobile) return <>
    <button type="button" className="mobile-filter-trigger" aria-expanded={open} onClick={() => setOpen(true)}><AtlasIcon name="tune" size={17}/> Filters</button>
    {open && <MobileSheet title="Filters" className="mobile-filter-sheet" onClose={() => setOpen(false)}>
      <div className="mobile-filter-fields">{children}</div>
      <button type="button" className="mobile-filter-done" onClick={() => setOpen(false)}>Done</button>
    </MobileSheet>}
  </>;
  return studio ? <MenuGroup label="Filters">{children}</MenuGroup> : children;
}

export function ExportAction({ children, run, isAdmin }) {
  const studio = useContext(StudioContext);
  return studio && !isAdmin ? <MenuGroup label="More">
    <button type="button" onClick={e => {
      run();
      e.currentTarget.closest("details").open = false;
    }} className="inspection-export"><AtlasIcon name="download" size={15} /> Export CSV</button>
  </MenuGroup> : children;
}

export function FilterChips({ filters }) {
  const studio = useContext(StudioContext);
  if (!studio) return null;
  return filters.filter(Boolean).map(({ label, clear }) => <button type="button" key={label}
    className="filter-chip" onClick={clear} aria-label={"Remove filter " + label}>
    {label}<AtlasIcon name="close" size={12} />
  </button>);
}

export function ColumnMenu({ columns, hidden, change, resetWidths }) {
  const studio = useContext(StudioContext);
  const mobile = useMobileLayout();
  if (!studio || mobile) return null;
  return <MenuGroup label="Columns">
    <div className="flex flex-col gap-2 min-w-[175px]">
      {columns.map(label => <label key={label} className="flex gap-2 items-center text-xs whitespace-nowrap">
        <input type="checkbox" checked={!hidden.includes(label)}
          onChange={e => change(e.target.checked ? hidden.filter(x => x !== label) : [...hidden, label])} />
        {label}
      </label>)}
      <button type="button" className="text-xs text-link text-left" onClick={() => change([])}>Show all columns</button>
      {resetWidths && <button type="button" className="text-xs font-medium text-text-main text-left pt-2 border-t border-border-subtle" onClick={resetWidths}>Reset column widths</button>}
    </div>
  </MenuGroup>;
}

const compactFormatter = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
export function CompactNumber({ value, fallback }) {
  const studio = useContext(StudioContext);
  const n = Number(value);
  if (value == null || !Number.isFinite(n)) return fallback;
  const exact = n.toLocaleString();
  return <span title={exact} aria-label={exact}>{studio ? compactFormatter.format(n) : exact}</span>;
}

export function InspectionNav({ tabs, active, select, idPrefix }) {
  return <SlidingTabs active={active} className="inspection-nav" role="tablist" aria-label="Game inspection">
    {tabs.map(tab => <button type="button" key={tab} role="tab" id={idPrefix + "-tab-" + tab} aria-controls={idPrefix + "-" + tab} aria-selected={tab === active}
      tabIndex={tab === active ? 0 : -1} onClick={() => select(tab)}
      onKeyDown={e => {
        if (!["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) return;
        e.preventDefault();
        const i = tabs.indexOf(tab);
        const next = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : (i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
        select(tabs[next]);
        e.currentTarget.parentElement.children[next]?.focus();
      }}>{tab}</button>)}
  </SlidingTabs>;
}

export function HistoryPanel({ points }) {
  const nums = Array.isArray(points) ? points.filter(v => v != null && Number.isFinite(Number(v))).map(Number) : [];
  if (nums.length < 2) return <div className="inspection-metric">No recent install history is available for this title.</div>;
  const min = Math.min(...nums), max = Math.max(...nums), range = max - min || 1;
  const coords = nums.map((v, i) => [8 + i * 284 / (nums.length - 1), max === min ? 54 : 94 - (v - min) / range * 80]);
  const line = coords.map(x => x.join(",")).join(" ");
  return <div className="inspection-metric">
    <div className="flex items-start justify-between gap-3">
      <div><div className="text-xs text-text-muted">Install snapshots · last 7 days</div>
        <div className="text-2xl font-semibold tabular-nums mt-1">{nums.at(-1).toLocaleString()}</div></div>
      <div className="text-xs tabular-nums text-text-muted">{(nums.at(-1) - nums[0]).toLocaleString(undefined, { signDisplay: "exceptZero" })} net change</div>
    </div>
    <svg viewBox="0 0 300 108" className="history-chart w-full mt-3" role="img" aria-label={`Installs from ${nums[0]} to ${nums.at(-1)} across ${nums.length} snapshots`}>
      <path d="M8 14H292M8 54H292M8 94H292" stroke="currentColor" opacity=".12" strokeDasharray="3 4" />
      <polygon points={`8,100 ${line} 292,100`} fill="rgb(var(--accent) / .12)" />
      <polyline points={line} fill="none" stroke="rgb(var(--accent))" strokeWidth="2.2" strokeLinejoin="round" strokeLinecap="round" />
      {coords.map(([x,y],i) => <circle key={i} cx={x} cy={y} r="2.5" fill="rgb(var(--accent))"><title>{nums[i].toLocaleString()} installs</title></circle>)}
    </svg>
    <div className="flex justify-between text-xs text-text-muted tabular-nums"><span>{nums[0].toLocaleString()}</span><span>{nums.at(-1).toLocaleString()}</span></div>
  </div>;
}


export function SyncLine({ active }) {
  const [target, setTarget] = useState(null);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setTarget(document.getElementById("atlas-workspace-header")), 140);
    return () => { clearTimeout(timer); setTarget(null); };
  }, [active]);
  return active && target ? createPortal(
    <div role="status" className="sync-line"><span className="sr-only">Updating results</span></div>, target
  ) : null;
}

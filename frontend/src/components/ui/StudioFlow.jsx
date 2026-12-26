import { useEffect, useLayoutEffect, useRef, useState } from "react";
import AtlasIcon from "./AtlasIcon";

// Scroll and pointer effects never update React state or resize the document.
export function StudioBar({ title, motion }) {
  const bar = useRef(null);
  useLayoutEffect(() => {
    const root = bar.current.closest('[data-layout]');
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    function sync() {
      frame = 0;
      const progress = Math.min(1, Math.max(0, window.scrollY / 150));
      root.toggleAttribute("data-condensed", progress >= .85);
      const fold = String(motion && !reduced.matches ? progress : 0);
      if (root.style.getPropertyValue("--fold") !== fold) root.style.setProperty("--fold", fold);
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync); };
    sync();
    window.addEventListener("scroll", schedule, { passive: true });
    reduced.addEventListener("change", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      reduced.removeEventListener("change", schedule);
      root.removeAttribute("data-condensed");
      root.style.removeProperty("--fold");
    };
  }, [motion]);
  return <button type="button" className="studio-bar" ref={bar} title="Back to top"
    onClick={() => window.scrollTo({ top: 0, behavior: motion && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "instant" })}>
    {title} ↑
  </button>;
}

export function Scene() {
  function move(event) {
    if (event.pointerType !== "mouse") return;
    const el = event.currentTarget;
    const rect = el.getBoundingClientRect();
    el.style.setProperty("--pan-x", (event.clientX - rect.left) / rect.width * 6 - 3 + "px");
    el.style.setProperty("--pan-y", (event.clientY - rect.top) / rect.height * 4 - 2 + "px");
  }
  return <span className="studio-frame" aria-hidden="true" onPointerMove={move}
    onPointerLeave={e => {
      e.currentTarget.style.removeProperty("--pan-x");
      e.currentTarget.style.removeProperty("--pan-y");
    }} />;
}

export function CommandPalette({ close, actions, search, openGame, openSearch, recent, canPlay }) {
  const dialog = useRef(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const term = query.trim();
  const options = [];
  for (const game of recent) {
    const label = game.title || game.package_name || game.asin;
    if (label.toLowerCase().includes(term.toLowerCase())) options.push({ label,
      kind: game.asin ? "Recent · Amazon" : "Recent · Play", run: () => openGame(game) });
  }
  if (canPlay && term.length >= 2) {
    const hits = search(term);
    for (const game of hits.games) if (!recent.some(item => item.package_name === game.package_name && item.title === game.title)) options.push({ label: game.title || game.package_name, kind: "Game", run: () => openGame(game) });
    for (const item of hits.publishers) options.push({ label: item.publisher_name, kind: "Publisher", run: () => openSearch(item.publisher_name) });
    for (const item of hits.competitors) options.push({ label: item.name, kind: "Competitor", run: () => openSearch(item.name) });
  }
  options.push(...actions.filter(a => a.label.toLowerCase().includes(term.toLowerCase())));
  if (canPlay && term) options.push({ label: "Search Play Store for “" + term + "”", kind: "Catalog", run: () => openSearch(term) });
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    dialog.current.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [index, query]);
  function choose(action) {
    if (!action) return;
    close();
    action.run();
  }
  return (
    <dialog className="atlas-commands" ref={dialog} aria-label="Atlas command palette"
      onCancel={close} onClick={e => { if (e.target === dialog.current) close(); }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter" && e.target.tagName === "INPUT") { e.preventDefault(); choose(options[index]); }
        if (options.length && ["ArrowUp","ArrowDown"].includes(e.key)) {
          e.preventDefault();
          setIndex(i => (i + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
        }
      }}>
      <div>
        <div className="flex items-center gap-3 px-4 py-3 border-b border-border-subtle">
          <AtlasIcon name="search" size={18} />
          <input autoFocus role="combobox" aria-label="Search Atlas" aria-controls="atlas-options"
            aria-expanded="true" aria-activedescendant={options[index] ? 'option-'+index : undefined}
            placeholder="Search or jump to…" className="bg-transparent flex-1 min-w-0 py-1"
            value={query} onChange={e => { setQuery(e.target.value); setIndex(0); }} />
          <button onClick={close} aria-label="Close palette" className="text-xs text-text-muted p-1">Esc</button>
        </div>
        <div id="atlas-options" role="listbox" aria-label="Results">
          {options.map((item,i) => (
            <div key={i} role="option" id={'option-'+i} aria-selected={index === i}
              onClick={() => choose(item)} onMouseMove={() => setIndex(i)}>
              <span className="truncate">{item.label}</span><small>{item.kind}</small>
            </div>
          ))}
          {!options.length && <p className="p-3 text-text-muted">No matching commands</p>}
        </div>
      </div>
    </dialog>
  );
}

export function CatalogRow({ game, ...props }) {
  const row = useRef(null);
  const previous = useRef(game);
  useEffect(() => {
    const old = previous.current;
    previous.current = game;
    if (old === game || !row.current.closest('[data-layout="studio"][data-motion="true"]')) return;
    if (["title","rating","real_installs","review_count","price","pricing","is_suspended","last_updated_date","release_status"]
      .some(key => old[key] !== game[key]) && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      row.current.animate([{ backgroundColor: "rgba(255,125,98,.28)" }, { backgroundColor: "transparent" }], 850);
    }
  }, [game]);
  return <tr ref={row} {...props} />;
}

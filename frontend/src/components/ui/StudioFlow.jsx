import { usePublisherSearch } from "../../lib/usePublisherSearch.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import AtlasIcon from "./AtlasIcon";

// Keep the scroll-linked artwork local to two small composited layers. Read layout
// only when the active scene mounts or resizes; no per-scroll root style writes.
export function StudioBar({ title, motion, section }) {
  const bar = useRef(null);
  const strip = useRef(null);
  const stripImage = useRef(null);
  useLayoutEffect(() => {
    const button = bar.current;
    const header = button.closest("header");
    const root = header.closest("[data-layout]");
    const clip = strip.current;
    const image = stripImage.current;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let source = null;
    let geometry = null;
    let frame = 0;
    let measurePending = true;
    let lastY = -1;
    let lastProgress = -1;
    let lastPaused = null;

    const write = (node, prop, value) => {
      if (node.style[prop] !== value) node.style[prop] = value;
    };
    function restoreSource() {
      if (!source) return;
      source.style.removeProperty("opacity");
      source.removeAttribute("data-scene-paused");
    }
    function sync() {
      frame = 0;
      const y = Math.max(0, window.scrollY);
      if (measurePending) {
        measurePending = false;
        const next = root.querySelector("main .studio-frame");
        if (next !== source) {
          if (source) observer.unobserve(source);
          restoreSource();
          source = next;
          if (source) observer.observe(source);
        }
        const rect = source?.getBoundingClientRect();
        const head = header.getBoundingClientRect();
        geometry = rect?.width > 0 && rect.height > 0 ? {
          height: rect.height,
          top: rect.top + y,
          barHeight: head.height,
          travel: head.height + Math.max(0, (rect.height - head.height) * .58),
        } : null;
        if (geometry) {
          // The thumbnail is a fixed, reserved header slot. No per-frame layout changes.
        }
        lastY = -1;
        lastProgress = -1;
        lastPaused = null;
      }
      if (y === lastY) return;
      lastY = y;
      if (!geometry) {
        write(clip, "opacity", "0");
        header.removeAttribute("data-scene-folded");
        return;
      }
      const { top, barHeight, travel } = geometry;
      const start = Math.max(0, top - barHeight);
      const p = Math.max(0, Math.min(1, (y - start) / travel));
      const paused = y > 0;
      if (source && paused !== lastPaused) {
        lastPaused = paused;
        source.toggleAttribute("data-scene-paused", paused);
      }
      // Scrolling deep in a catalog must not keep writing identical styles.
      if (p === lastProgress) return;
      lastProgress = p;
      const animated = motion && !reduced.matches;
      const folded = p >= .84;
      const show = animated ? Math.min(1, p * 2.5) : folded ? 1 : 0;
      // Reveal the complete cached scene in miniature. Start close, then zoom
      // out smoothly into the bounded thumbnail; never reduce it to a thin crop.
      const eased = animated ? p * p * (3 - 2 * p) : 1;
      write(image, "transform", `translate3d(0,0,0) scale(${(1 + .8 * (1 - eased)).toFixed(3)})`);
      write(clip, "opacity", show.toFixed(3));
      header.toggleAttribute("data-scene-folded", folded);
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync); };
    const measure = () => { measurePending = true; schedule(); };
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    // The scene may be inside a lazily loaded route.
    const entrance = e => {
      if (e.animationName === "atlasPageEnter" && e.target.contains(source)) measure();
    };
    sync();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", measure, { passive: true });
    document.addEventListener("atlas-scene-change", measure);
    document.addEventListener("animationend", entrance);
    reduced.addEventListener("change", measure);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", measure);
      document.removeEventListener("atlas-scene-change", measure);
      document.removeEventListener("animationend", entrance);
      reduced.removeEventListener("change", measure);
      restoreSource();
      header.removeAttribute("data-scene-folded");
      clip.style.removeProperty("opacity");
    };
  }, [motion, section]);
  return <>
    <span className="studio-header-scene" ref={strip} aria-hidden="true">
      <span className="studio-header-image" ref={stripImage} />
    </span>
    <button type="button" className="studio-bar" ref={bar} title="Back to top"
      onClick={() => window.scrollTo({ top: 0, behavior: motion && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "instant" })}>
      <span>{title}</span><span aria-hidden="true" className="studio-top-arrow">↑</span>
    </button>
  </>;
}

export function Scene() {
  const scene = useRef(null);
  const pointer = useRef({ frame: 0, rect: null, scroll: 0, x: 0, y: 0 });
  useLayoutEffect(() => {
    document.dispatchEvent(new Event("atlas-scene-change"));
    const state = pointer.current;
    return () => {
      cancelAnimationFrame(state.frame);
      document.dispatchEvent(new Event("atlas-scene-change"));
    };
  }, []);
  function enter(event) {
    if (event.pointerType !== "mouse") return;
    const state = pointer.current;
    state.rect = event.currentTarget.getBoundingClientRect();
    state.scroll = window.scrollY;
  }
  function move(event) {
    if (event.pointerType !== "mouse" || event.currentTarget.hasAttribute("data-scene-paused")) return;
    const state = pointer.current;
    if (!state.rect) enter(event);
    state.x = event.clientX;
    state.y = event.clientY;
    if (state.frame) return;
    state.frame = requestAnimationFrame(() => {
      state.frame = 0;
      const el = scene.current;
      if (!el || el.hasAttribute("data-scene-paused") || !state.rect) return;
      const { left, top, width, height } = state.rect;
      const clamp = n => Math.max(-1, Math.min(1, n));
      el.style.setProperty("--pan-x", clamp((state.x - left) / width * 2 - 1) * 3 + "px");
      el.style.setProperty("--pan-y", clamp((state.y - top + window.scrollY - state.scroll) / height * 2 - 1) * 2 + "px");
    });
  }
  function leave(event) {
    const state = pointer.current;
    cancelAnimationFrame(state.frame);
    state.frame = 0;
    state.rect = null;
    event.currentTarget.style.removeProperty("--pan-x");
    event.currentTarget.style.removeProperty("--pan-y");
  }
  return <span ref={scene} className="studio-frame" aria-hidden="true" onPointerEnter={enter}
    onPointerMove={move} onPointerLeave={leave} onPointerCancel={leave} />;
}

export function CommandPalette({ close, actions, search, openGame, openSearch, recent, canPlay, canAmazon, userScope, openPublisher }) {
  const dialog = useRef(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const term = query.trim();
  const accountSearch = usePublisherSearch(term, true, canPlay, canAmazon, userScope);
  const options = [];
  for (const game of recent) {
    const label = game.title || game.package_name || game.asin;
    if (label.toLowerCase().includes(term.toLowerCase())) options.push({ label,
      kind: game.asin ? "Recent · Amazon" : "Recent · Play", run: () => openGame(game) });
  }
  if (canPlay && term.length >= 2) {
    const hits = search(term);
    for (const game of hits.games) if (!recent.some(item => item.package_name === game.package_name && item.title === game.title)) options.push({ label: game.title || game.package_name, kind: "Game", run: () => openGame(game) });
    for (const item of hits.publishers) if (!accountSearch.results.some(r => r.store === "play" && r.publisher_name === item.publisher_name)) options.push({ label: item.publisher_name, kind: "Publisher · Play", run: () => openSearch(item.publisher_name) });
    for (const item of hits.competitors) options.push({ label: item.name, kind: "Competitor", run: () => openSearch(item.name) });
  }
  for (const item of accountSearch.results) options.push({ label: item.display_name || item.publisher_name, kind: item.store === "amazon" ? "Publisher · Amazon" : "Publisher · Play", run: () => openPublisher(item) });
  options.push(...actions.filter(a => a.label.toLowerCase().includes(term.toLowerCase())));
  if (canPlay && term) options.push({ label: "Search Play Store for “" + term + "”", kind: "Catalog", run: () => openSearch(term) });
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  const activeIndex = Math.min(index, Math.max(0, options.length - 1));
  useEffect(() => {
    dialog.current.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, query]);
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
        if (e.key === "Enter" && e.target.tagName === "INPUT") { e.preventDefault(); choose(options[activeIndex]); }
        if (options.length && ["ArrowUp","ArrowDown"].includes(e.key)) {
          e.preventDefault();
          setIndex(i => (i + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
        }
      }}>
      <div>
        <div className="flex items-center gap-3 px-4 py-3 border-b border-border-subtle">
          <AtlasIcon name="search" size={18} />
          <input autoFocus role="combobox" aria-label="Search Atlas" aria-controls="atlas-options"
            aria-expanded="true" aria-activedescendant={options[activeIndex] ? 'option-'+activeIndex : undefined}
            placeholder="Search or jump to…" className="bg-transparent flex-1 min-w-0 py-1"
            value={query} onChange={e => { setQuery(e.target.value); setIndex(0); }} />
          <button onClick={close} aria-label="Close palette" className="text-xs text-text-muted p-1">Esc</button>
        </div>
        <div id="atlas-options" role="listbox" aria-label="Results">
          {options.map((item,i) => (
            <div key={i} role="option" id={'option-'+i} aria-selected={activeIndex === i}
              onClick={() => choose(item)} onMouseMove={() => setIndex(i)}>
              <span className="truncate">{item.label}</span><small>{item.kind}</small>
            </div>
          ))}
          {accountSearch.loading && <p className="p-3 text-text-muted">Searching publisher accounts…</p>}
          {!options.length && !accountSearch.loading && <p className="p-3 text-text-muted">{accountSearch.failed ? "Account search unavailable" : "No matching commands"}</p>}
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

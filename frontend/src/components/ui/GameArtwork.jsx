import { atlasFetch } from "../../lib/atlasFetch.js";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { StudioContext, RecentContext } from "./StudioContext";
import { API_BASE } from "../../apiConfig";

// Draw only decoded pixels. No second fetch or cross-origin pixel readback.
function paint(canvas, image) {
  if (!canvas || !image?.complete || !image.naturalWidth) return;
  const size = Math.min(image.naturalWidth, image.naturalHeight);
  canvas.getContext("2d")?.drawImage(image,
    (image.naturalWidth - size) / 2, (image.naturalHeight - size) / 2, size, size,
    0, 0, canvas.width, canvas.height);
}

export function DetailHeader({ children, game, className }) {
  const icon = game.icon;
  const recentRef = useContext(RecentContext);
  useEffect(() => {
    if (!recentRef || !(game.asin || game.package_name)) return;
    recentRef.current = [game, ...recentRef.current.filter(item =>
      game.asin ? item.asin !== game.asin : item.package_name !== game.package_name
    )].slice(0, 4);
  }, [recentRef, game]);
  const studio = useContext(StudioContext);
  const [artworkPreference, setArtworkPreference] = useState(null);
  const [failedArtwork, setFailedArtwork] = useState(null);
  const [storedArtwork, setStoredArtwork] = useState(null);
  const pkg = game.package_name;
  const suppliedArtwork = typeof game.header_image === "string" && game.header_image.trim() ? game.header_image : null;
  useEffect(() => {
    if (!studio || !pkg || suppliedArtwork) return;
    const controller = new AbortController();
    const token = localStorage.getItem("atlas_auth_token");
    atlasFetch(`${API_BASE}/api/play/games/${encodeURIComponent(pkg)}/artwork`, {
      signal: controller.signal,
      headers: { "ngrok-skip-browser-warning": "true", ...(token ? { "x-atlas-token": token } : {}) }
    }).then(res => res.ok ? res.json() : null).then(data => {
      if (!controller.signal.aborted && typeof data?.header_image === "string") {
        setStoredArtwork({ pkg, url: data.header_image });
      }
    }).catch(() => {}); // The icon treatment is the instant, failure-safe default.
    return () => controller.abort();
  }, [studio, pkg, suppliedArtwork]);
  const artworkUrl = suppliedArtwork || (storedArtwork?.pkg === pkg ? storedArtwork?.url : null);
  const artworkKey = artworkUrl ? `${pkg || game.asin}:${artworkUrl}` : null;
  // Only request stored artwork after opening the drawer. On metered/slow
  // connections the same one-click reveal remains available.
  const connection = typeof navigator !== "undefined" ? navigator.connection : null;
  const conserveData = connection?.saveData || /(^|slow-)2g$/.test(connection?.effectiveType || "");
  const artworkVisible = !!artworkKey && failedArtwork !== artworkKey &&
    (artworkPreference?.key === artworkKey ? artworkPreference.visible : !conserveData);
  const header = useRef(null);
  const canvas = useRef(null);
  useLayoutEffect(() => {
    if (!studio || !icon) return;
    const image = header.current.querySelector(".dossier-identity img");
    const draw = () => paint(canvas.current, image);
    if (image?.complete) draw();
    else image?.addEventListener("load", draw);
    return () => image?.removeEventListener("load", draw);
  }, [studio, icon]);
  const toggleArtwork = () => {
    setFailedArtwork(null);
    setArtworkPreference({ key: artworkKey, visible: !artworkVisible });
  };
  return (
    <div ref={header} className={studio ? "game-cinema game-dossier-hero " + className : className}>
      {studio && <canvas className="dossier-icon-art" key={icon} ref={canvas} width="192" height="192" aria-hidden="true" />}
      {studio && artworkVisible && <img key={artworkKey} src={artworkUrl} alt="" className="inspection-feature" decoding="async" fetchPriority="low" onError={() => setFailedArtwork(artworkKey)} />}
      {children}
      {studio && artworkKey && <button type="button" className="inspection-art-toggle" aria-pressed={artworkVisible} onClick={toggleArtwork}>{artworkVisible ? "Use icon artwork" : "Show store artwork"}</button>}
    </div>
  );
}

function Preview({ game, image, dismiss }) {
  const card = useRef(null);
  useLayoutEffect(() => {
    const el = card.current;
    paint(el.querySelector("canvas"), image);
    const rect = image.getBoundingClientRect();
    const left = rect.right + 12 + el.offsetWidth <= innerWidth - 8
      ? rect.right + 12 : rect.left - el.offsetWidth - 12;
    el.style.left = Math.max(8, left) + "px";
    el.style.top = Math.max(8, Math.min(rect.top - 24, innerHeight - el.offsetHeight - 8)) + "px";
  }, [image]);
  useEffect(() => {
    const close = () => dismiss(null);
    const key = e => { if (e.key === "Escape") close(); };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", key);
    };
  }, [dismiss]);
  const installs = game.real_installs ?? game.min_installs;
  return createPortal(
    <div ref={card} className="game-preview" aria-hidden="true">
      <canvas width="180" height="180" />
      <div className="min-w-0">
        <strong>{game.title || game.package_name || game.asin}</strong>
        <div className="truncate">{game.publisher_name || game.competitor_name || game.category}</div>
        <div className="mt-2 flex gap-3 flex-wrap text-xs text-text-main">
          {installs != null && Number.isFinite(Number(installs)) && <span>{Number(installs).toLocaleString()} installs</span>}
          {Number(game.rating) > 0 && <span>★ {Number(game.rating).toFixed(1)}</span>}
        </div>
      </div>
    </div>, document.body
  );
}

export function GameIcon({ game, ...props }) {
  const studio = useContext(StudioContext);
  const [image, setImage] = useState(null);
  const timer = useRef(null);
  function cancel() {
    clearTimeout(timer.current);
    setImage(null);
  }
  function queue(event) {
    const img = event.currentTarget;
    if (event.pointerType !== "mouse" || !matchMedia("(hover:hover)").matches) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (img.isConnected && img.matches(":hover") && img.naturalWidth) setImage(img);
    }, 240);
  }
  return <>
    <img {...props} onPointerEnter={studio ? queue : undefined}
      onPointerLeave={cancel} onPointerDown={cancel} onPointerCancel={cancel} />
    {studio && image && <Preview game={game} image={image} dismiss={setImage} />}
  </>;
}

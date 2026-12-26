import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { StudioContext, RecentContext } from "./StudioContext";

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
  const tint = useRef(null);
  const studio = useContext(StudioContext);
  const [artworkFor, setArtworkFor] = useState(null);
  const artworkKey = game.header_image ? `${game.package_name || game.asin}:${game.header_image}` : null;
  const artworkVisible = !!artworkKey && artworkFor === artworkKey;
  const header = useRef(null);
  const canvas = useRef(null);
  useLayoutEffect(() => {
    if (!studio || !icon) return;
    const image = header.current.querySelector("img");
    const draw = () => {
      paint(canvas.current, image);
      // Downsample in the browser. Even cross-origin art can be drawn without reading pixels.
      paint(tint.current, image);
    };
    if (image?.complete) draw();
    else image?.addEventListener("load", draw);
    return () => image?.removeEventListener("load", draw);
  }, [studio, icon]);
  return (
    <div ref={header} className={studio ? "game-cinema " + className : className}>
      {studio && <canvas key={icon} ref={canvas} width="96" height="96" aria-hidden="true" />}
      {studio && icon && <canvas className="game-tint" ref={tint} key={"accent-"+icon} width="6" height="1" aria-hidden="true" />}
      {children}
      {studio && artworkVisible && <img src={game.header_image} alt="" className="inspection-feature" decoding="async" onError={() => setArtworkFor(null)} />}
      {studio && artworkKey && <button type="button" className="inspection-art-toggle" aria-pressed={artworkVisible} onClick={() => setArtworkFor(artworkVisible ? null : artworkKey)}>{artworkVisible ? "Use icon artwork" : "Show store artwork"}</button>}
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

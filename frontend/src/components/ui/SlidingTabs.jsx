import { useLayoutEffect, useRef } from "react";

// Measure only on selection or size changes; the indicator moves on the
// compositor, not by continuously reading layout while the user scrolls.
export default function SlidingTabs({ active, className = "", children, ...props }) {
  const ref = useRef(null);
  const indicator = useRef(null);
  const initialized = useRef(false);
  useLayoutEffect(() => {
    const root = ref.current, bar = indicator.current;
    if (!root || !bar) return;
    const measure = () => {
      const item = root.querySelector(':scope > [aria-current="page"], :scope > [aria-selected="true"]');
      if (!item) { bar.style.opacity = "0"; return; }
      if (!initialized.current) bar.style.transition = "none";
      bar.style.transform = `translate3d(${item.offsetLeft}px,0,0) scaleX(${item.offsetWidth})`;
      bar.style.opacity = "1";
      if (!initialized.current) { initialized.current = true; requestAnimationFrame(() => { if (bar.isConnected) bar.style.transition = ""; }); }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    for (const item of root.children) if (item !== bar) observer.observe(item);
    return () => observer.disconnect();
  }, [active]);
  return <div {...props} ref={ref} className={`atlas-sliding-tabs ${className}`}>{children}<span ref={indicator} className="atlas-tab-indicator" aria-hidden="true" /></div>;
}

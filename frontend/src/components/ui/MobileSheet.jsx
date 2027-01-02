import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import AtlasIcon from "./AtlasIcon.jsx";

let locks = 0;
let originalOverflow = "";

export default function MobileSheet({ title, onClose, children, className = "" }) {
  const ref = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const prior = document.activeElement;
    if (locks++ === 0) { originalOverflow = document.body.style.overflow; document.body.style.overflow = "hidden"; }
    ref.current?.focus({preventScroll:true});
    return () => {
      if (--locks === 0) document.body.style.overflow = originalOverflow;
      if (prior?.isConnected) prior.focus({preventScroll:true});
    };
  }, []);
  return createPortal(<div className={`mobile-sheet-layer ${className}-layer`} onClick={event => event.stopPropagation()}>
    <button className="mobile-sheet-backdrop" type="button" aria-label="Dismiss panel" tabIndex={-1} onClick={onClose}/>
    <section ref={ref} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}
      className={`mobile-sheet ${className}`}
      onKeyDown={event => {
        if (event.key === "Escape" && !event.defaultPrevented && event.currentTarget.contains(event.target)) {
          event.stopPropagation(); closeRef.current?.();
        }
        if (event.key === "Tab" && event.currentTarget.contains(event.target)) {
          const nodes = Array.from(event.currentTarget.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]')).filter(element => element.getClientRects().length);
          if (!nodes.length) return;
          const first=nodes[0],last=nodes.at(-1);
          if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) {event.preventDefault();last.focus();}
          else if (!event.shiftKey && document.activeElement === last) {event.preventDefault();first.focus();}
        }
      }}>
      <header className="mobile-sheet-header"><span className="mobile-sheet-grip" aria-hidden="true"/><strong>{title}</strong>
        <button type="button" className="mobile-sheet-close" aria-label="Close panel" onClick={onClose}><AtlasIcon name="close" size={20}/></button></header>
      <div className="mobile-sheet-content">{children}</div>
    </section>
  </div>, document.body);
}

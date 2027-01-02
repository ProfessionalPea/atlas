import { useState } from "react";
import AtlasIcon from "./AtlasIcon.jsx";
import { GameIcon } from "./GameArtwork.jsx";
import { CompactNumber } from "./InspectionTools.jsx";
import { isInspected } from "../../lib/inlineInspection.js";

const labels = { LIVE: "Live", PRE_REGISTERED: "Pre-reg", EARLY_ACCESS: "Early access", SUSPENDED: "Suspended" };

export default function MobileCatalogue({ games, active, onInspect, store, publisherName, statusFor, competitorFor, selected, onSelect, onSelectAll, selectionDisabled, inspector }) {
  const [selectionMode, setSelectionMode] = useState(false);
  const amazon = store === "amazon";
  const selecting = Boolean(onSelect && (selectionMode || selected?.size));
  return <div className="mobile-catalogue">
    {onSelect && <div className="mobile-selection-controls">
      <button type="button" aria-pressed={selecting} disabled={selectionDisabled || (selected?.size > 0 && selecting)} onClick={() => setSelectionMode(v => !v)}>{selecting ? "Selection mode" : "Select titles"}</button>
      {selecting && <button type="button" disabled={selectionDisabled} onClick={onSelectAll}>{games.length && games.every(game => selected.has(game.package_name)) ? "Deselect loaded" : "Select loaded"}</button>}
    </div>}
    <ul className="mobile-game-list" aria-label={amazon ? "Amazon catalogue" : "Play Store catalogue"}>
      {games.map(game => {
        const identifier = amazon ? game.asin : game.package_name;
        const state = statusFor?.(game);
        const selectedGame = selected?.has(identifier);
        const isOpen = isInspected(active, game);
        const publisher = publisherName?.(game.publisher_name) || game.publisher_name || "Unknown publisher";
        const competitor = competitorFor?.(game);
        return <li key={identifier + ":" + (game.publisher_id || game.publisher_name)} data-selected={selectedGame || undefined}>
          {selecting && <label className="mobile-select-box" aria-label={`Select ${game.title}`}><input type="checkbox" checked={Boolean(selectedGame)} disabled={selectionDisabled} onChange={event => onSelect(identifier, event)} /></label>}
          <button type="button" className="mobile-game-row" onClick={() => onInspect(game)} aria-expanded={isOpen}>
            {game.icon ? <GameIcon game={game} src={game.icon} alt="" className="mobile-game-icon" loading="lazy" decoding="async" /> : <span className="mobile-game-icon mobile-icon-placeholder"><AtlasIcon name="sports_esports" size={24}/></span>}
            <span className="mobile-game-copy">
              <strong>{game.title || identifier}</strong>
              <span className="mobile-game-publisher">{publisher}{competitor && competitor !== publisher ? ` · ${competitor}` : ""}</span>
              <span className="mobile-game-flags">
                {state && <span className={state === "LIVE" ? "mobile-live" : state === "SUSPENDED" ? "mobile-suspended" : "mobile-flag"}>{labels[state] || state}</span>}
                {game.pricing === "paid" && <span className="mobile-flag">{Number(game.price)>0 ? "$"+Number(game.price).toFixed(2) : "Paid"}</span>}
                {game.pricing === "tba" && <span className="mobile-flag">Price TBA</span>}
                {(game.reskin_confirmed || game.is_likely_reskin) && <span className="mobile-flag">{game.reskin_confirmed ? "Rebrand" : "Possible reskin"}</span>}
                {(game.campaign_active || game.has_campaign) && state !== "SUSPENDED" && <span className="mobile-flag">Ads</span>}
                {(game.was_previously_suspended || game.republished_at) && <span className="mobile-flag">Republished</span>}
                {amazon && game.pricing === "free" && <span className="mobile-flag">Free</span>}
              </span>
            </span>
            <span className="mobile-game-value">
              {amazon ? <strong>{game.rating ? Number(game.rating).toFixed(1) + " ★" : "—"}</strong> : <strong>{state === "PRE_REGISTERED" && !game.real_installs ? "Pre-reg" : <CompactNumber value={game.real_installs ?? game.min_installs} fallback={game.installs || "—"}/>}</strong>}
              <small>{amazon ? `${Number(game.review_count || 0).toLocaleString()} reviews` : game.last_updated_date ? String(game.last_updated_date).slice(0,10) : "Installs"}</small>
              <AtlasIcon name="chevron_right" size={16}/>
            </span>
          </button>
          {isOpen && inspector?.(game)}
        </li>;
      })}
    </ul>
  </div>;
}

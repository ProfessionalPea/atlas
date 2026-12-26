import { useContext, useState } from "react";
import { StudioContext } from "./StudioContext";

export const PLAY_COLUMNS = ["Account", "Competitor", "Status", "Installs", "Rating & reviews", "Countries", "Original release", "Last updated"];
export const AMAZON_COLUMNS = ["Account", "Pricing", "Price", "Rating", "Reviews", "Launch date"];

export function useColumnPreferences(store) {
  const studio = useContext(StudioContext);
  const [hidden, setHidden] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("atlas_columns_" + store));
      return Array.isArray(saved) ? saved.filter(x => typeof x === "string") : [];
    } catch { return []; }
  });
  const change = next => {
    setHidden(next);
    try { localStorage.setItem("atlas_columns_" + store, JSON.stringify(next)); } catch { /* session only */ }
  };
  return { hidden, change, attribute: studio ? "|" + hidden.join("|") + "|" : "" };
}

import { useContext, useState } from "react";
import { StudioContext } from "./StudioContext";
import { validWidths, visibleSpecs, widthStyle } from "./catalogueWidths.js";

export const PLAY_COLUMNS = ["Account", "Competitor", "Status", "Installs", "Rating & reviews", "Countries", "Original release", "Last updated"];
export const AMAZON_COLUMNS = ["Account", "Pricing", "Price", "Rating", "Reviews", "Launch date"];

export function useColumnPreferences(store, admin = false) {
  const studio = useContext(StudioContext);
  const optionalColumns = store === "play" ? PLAY_COLUMNS : AMAZON_COLUMNS;
  const [hidden, setHidden] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("atlas_columns_" + store));
      return Array.isArray(saved) ? saved.filter(x => optionalColumns.includes(x)) : [];
    } catch { return []; }
  });
  const change = next => {
    const allowed = next.filter(x => optionalColumns.includes(x));
    setHidden(allowed);
    try { localStorage.setItem("atlas_columns_" + store, JSON.stringify(allowed)); } catch { /* session only */ }
  };
  const [widths, setSavedWidths] = useState(() => {
    try { return validWidths(store, JSON.parse(localStorage.getItem("atlas_column_widths_" + store))); }
    catch { return {}; }
  });
  const setWidths = next => {
    const validated=validWidths(store,next);
    setSavedWidths(validated);
    try { localStorage.setItem("atlas_column_widths_" + store,JSON.stringify(validated)); } catch { /* session only */ }
  };
  const specs=visibleSpecs(store,studio?hidden:[],admin);
  const sizing={specs,widths,setWidths,style:widthStyle(specs,widths)};
  return { hidden, change, sizing, resetWidths:()=>setWidths({}), attribute: studio ? "|" + hidden.join("|") + "|" : "" };
}

// Store identity and account are separate: the same package can be listed by
// more than one publisher. Never expand multiple rows for one click.
export function inspectionKey(game) {
  if (!game) return "";
  const store = game.asin || game.store === "amazon" ? "amazon" : "play";
  const identifier = game.asin || game.package_name || game.itemKey || game.id;
  if (!identifier) return "";
  return JSON.stringify([store, String(identifier), String(game.publisher_id ?? game.publisher_name ?? "")]);
}
export function isInspected(selected, game) {
  const key = inspectionKey(game);
  return Boolean(key && inspectionKey(selected) === key);
}
export function toggleInspection(current, game) {
  return isInspected(current, game) ? null : game;
}
export function inspectionRowProps(expanded, toggle) {
  return {
    "data-inspection-open": expanded ? "true" : undefined,
    "aria-expanded": expanded,
    tabIndex: 0,
    onClick: event => {
      // Rows contain selection, copy, external-link and scan actions. A
      // nested control must never accidentally toggle the inspector.
      if (event.defaultPrevented || event.target?.closest?.("button, a, input, select, textarea, [role=button]")) return;
      toggle();
    },
    onKeyDown: event => {
      if (event.target !== event.currentTarget || !["Enter", " ", ...(expanded ? ["Escape"] : [])].includes(event.key)) return;
      event.preventDefault();
      toggle();
    }
  };
}

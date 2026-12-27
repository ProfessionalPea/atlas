// Legacy warm/crisp/unspecified preferences all resolve to warm paper.
export const THEME_KEY = "atlas_theme";
export function normalizeTheme(value) {
  return value === "dark" ? "dark" : "light-warm";
}
export function readTheme(storage) {
  try { return normalizeTheme((storage ?? window.localStorage).getItem(THEME_KEY)); }
  catch { return normalizeTheme(null); }
}
export function applyTheme(root, value, storage) {
  const theme = normalizeTheme(value);
  root.dataset.theme = theme;
  delete root.dataset.accent;
  root.classList.toggle("dark", theme === "dark");
  try {
    const preferences = storage ?? window.localStorage;
    preferences.setItem(THEME_KEY, theme);
    preferences.removeItem("atlas_accent");
  } catch { /* Private browsing or blocked storage: the session still works. */ }
  return theme;
}

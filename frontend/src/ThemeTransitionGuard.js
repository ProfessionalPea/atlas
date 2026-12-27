import { applyTheme, readTheme } from "./themePreferences.js";
const ROOT = document.documentElement;
applyTheme(ROOT, readTheme());

let lastSignature = `${ROOT.dataset.theme || ""}`;
let settleTimer = null;

function markThemeSwitch() {
  ROOT.classList.add("atlas-theme-switching");
  if (settleTimer) window.clearTimeout(settleTimer);
  settleTimer = window.setTimeout(() => {
    ROOT.classList.remove("atlas-theme-switching");
    settleTimer = null;
  }, 140);
}

const observer = new MutationObserver(() => {
  const nextSignature = `${ROOT.dataset.theme || ""}`;
  if (nextSignature === lastSignature) return;
  lastSignature = nextSignature;
  markThemeSwitch();
});

observer.observe(ROOT, { attributes: true, attributeFilter: ["class", "data-theme"] });

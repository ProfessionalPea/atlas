import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { normalizeTheme, readTheme, applyTheme } from "../src/themePreferences.js";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const html = read("../index.html");
const css = read("../src/index.css");
const studio = read("../src/studio.css");
const toggle = read("../src/components/ui/ThemeToggle.jsx");
const boot = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function fakeStorage(values = {}) {
  const map = new Map(Object.entries(values));
  return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) };
}
function fakeRoot() {
  return { dataset: { accent: "mono" }, dark: false, classList: { toggle(name, force) { assert.equal(name, "dark"); this.dark = force; } } };
}

test("default and retired preferences migrate to warm paper, saved dark survives", () => {
  for (const saved of [null, undefined, "light", "light-warm", "light-crisp", "garbage"]) {
    assert.equal(normalizeTheme(saved), "light-warm");
    assert.equal(readTheme(fakeStorage(saved ? { atlas_theme: saved } : {})), "light-warm");
  }
  assert.equal(readTheme(fakeStorage({ atlas_theme: "dark" })), "dark");
});
test("the before-paint boot script and React agree, including blocked storage", () => {
  for (const saved of [null, "light-crisp", "light-warm", "dark", "bad"]) {
    const storage = fakeStorage(saved ? { atlas_theme: saved } : {});
    const root = fakeRoot();
    const meta = {};
    vm.runInNewContext(boot, { localStorage: storage, document: { documentElement: root, getElementById: () => meta } });
    assert.equal(root.dataset.theme, readTheme(storage));
    assert.equal(root.classList.dark, saved === "dark");
    assert.equal(meta.content, saved === "dark" ? "#10121e" : "#faf4eb");
  }
  const blocked = { getItem() { throw new Error("blocked"); } };
  const root = fakeRoot();
  vm.runInNewContext(boot, { localStorage: blocked, document: { documentElement: root, getElementById: () => ({}) } });
  assert.equal(root.dataset.theme, readTheme(blocked));
});
test("switching persists only the chosen theme, retires monochrome, and works without storage", () => {
  const root = fakeRoot(), storage = fakeStorage({ atlas_theme: "light-crisp", atlas_accent: "mono" });
  applyTheme(root, readTheme(storage), storage);
  assert.equal(root.dataset.theme, "light-warm");
  assert.equal(root.dataset.accent, undefined);
  assert.equal(storage.getItem("atlas_accent"), null);
  assert.equal(root.classList.dark, false);
  applyTheme(root, "dark", storage);
  assert.equal(root.classList.dark, true);
  assert.equal(readTheme(storage), "dark");
  applyTheme(root, "light-warm", { setItem() { throw new Error("blocked"); } });
  assert.equal(root.classList.dark, false);
  assert.equal(root.dataset.theme, "light-warm");
});
test("one accessible toggle; route scenes remain independent from the shared coral accent", () => {
  assert.match(toggle, /aria-pressed=\{dark\}/);
  assert.match(toggle, /dark \? "light-warm" : "dark"/);
  assert.doesNotMatch(toggle, /aria-haspopup|menuitem|ChevronDown/);
  assert.doesNotMatch(css + studio, /\[data-accent=|\[data-theme="light-crisp"\]/);
  assert.doesNotMatch(studio, /\[data-section="[^"]+"\][^{]*\{[^}]*--page-(?:tone|ink):/);
  assert.match(studio, /--page-tone: 250 124 104/);
  for (const route of ["playStore", "amazon", "summary", "collections", "automated", "dashboard", "countryScans", "settings"]) {
    assert.match(studio, new RegExp(`\\[data-section="${route}"\\] \\{ --scene: url\\(`));
  }
});
test("both palettes have accessible primary buttons, links and secondary text", () => {
  const light = css.match(/html\[data-theme="light-warm"\]\s*\{([^}]+)\}/)[1];
  const dark = css.match(/html\[data-theme="dark"\]\s*\{([^}]+)\}/)[1];
  function rgb(vars, name) {
    return vars.match(new RegExp(`--${name}: (\\d+ \\d+ \\d+)`))[1].split(" ").map(Number);
  }
  function luminance(color) {
    const c = color.map(x => x / 255).map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4);
    return c[0] * .2126 + c[1] * .7152 + c[2] * .0722;
  }
  for (const vars of [light,dark]) {
    for (const [a,b] of [["btn-primary-fg","btn-primary"],["btn-primary-fg","btn-primary-hover"],["text-muted","surface-solid"],["accent","surface-solid"],["text-main","input-bg"]]) {
      const [lo,hi] = [luminance(rgb(vars,a)),luminance(rgb(vars,b))].sort((x,y) => x-y);
      assert.ok((hi+.05)/(lo+.05) >= 4.5, `${a} against ${b}`);
    }
  }
});

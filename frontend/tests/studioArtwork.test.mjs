import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/studio.css", import.meta.url), "utf8");

test("Studio artwork never uses the sweeping white reflection animation", () => {
  assert.doesNotMatch(css, /studio-reflection|studio-frame::after\s*\{[^}]*animation\s*:/i);
  assert.doesNotMatch(css, /@keyframes\s+studio-reflection/);
});

test("the original artwork movement and pause behavior remain", () => {
  assert.match(css, /studio-frame::before\s*\{[^}]*translate:\s*var\(--pan-x/s);
  assert.match(css, /studio-frame\[data-scene-paused\]::before\s*\{[^}]*transition:\s*none/s);
});

test("route ambience paints the full-width workspace, not the centered content column", () => {
  assert.match(css, /\[data-layout="studio"\]\s*\{[^}]*background-image:\s*linear-gradient\([^;]*var\(--page-tone\)/s);
  assert.doesNotMatch(css, /\[data-layout="studio"\]\s+main\s*\{[^}]*background(?:-image)?\s*:/s);
});

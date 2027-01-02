import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
const login = read("../src/components/ui/SignalLogin.jsx");
const css = read("../src/components/ui/signal-login.css");
const app = read("../src/App.jsx");
const entry = read("../src/AuthEntry.jsx");
const signIn = read("../src/lib/signIn.js");

test("Signal has no ineffective theme picker, but workspace appearance controls remain", () => {
  const loginGate = app.slice(app.indexOf("return <SignalLogin"), app.indexOf("return <SignalLogin") + 600);
  assert.match(loginGate, /onSubmit=\{handleLoginSubmit\}/);
  assert.doesNotMatch(loginGate, /appearance=|AppearanceMenu/);
  assert.doesNotMatch(login, /signal-appearance|AppearanceMenu/);
  assert.match(app, /<ThemeToggle\s/);
});

test("responsive artwork illumination starts on load (including cached artwork), and the form remains usable", () => {
  assert.match(login, /node\?\.complete && node\.naturalWidth > 0/);
  assert.match(login, /onLoad=\{\(\) => setReady\(true\)\}/);
  assert.match(login, /<SignalArtwork animated\s*\/>/);
  assert.match(css, /\[data-art-ready="true"\] \.signal-shade\s*\{[^}]*animation:\s*signal-illuminate 1800ms/s);
  assert.match(css, /signal-art-enter 2200ms/);
  assert.match(css, /signal-form-enter 1050ms 260ms/);
  assert.match(login, /<form onSubmit=\{onSubmit\}/);
  assert.match(login, /required autoFocus=\{!mobile\}\s+disabled=\{busy\}/);
  assert.doesNotMatch(css, /signal-reflection|will-change:\s*filter|backdrop-filter/);
});

test("authenticated handoff reuses the same artwork, never blocks interaction, and respects reduced motion", () => {
  assert.match(login, /className="signal-entry-veil"[\s\S]*?<SignalArtwork\s*\/>/);
  assert.match(login, /event\.target === event\.currentTarget\) onComplete\(\)/);
  assert.match(css, /\.signal-entry-veil\s*\{[^}]*pointer-events:\s*none[^}]*signal-dissolve 800ms/s);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.signal-entry-veil\s*\{\s*display:\s*none/);
  assert.match(app, /setSignalEntry\(true\);\s*setAuthToken\(res\.token\);\s*setCurrentUser\(res\.user\);/);
  assert.match(entry, /const verified = await signIn\(username, password\);\s*setSession\(verified\);/);
  assert.match(signIn, /if \(!result\?\.token \|\| !result\.user\) throw/);
  assert.match(app, /<SignalEntryVeil onComplete=\{\(\) => setSignalEntry\(false\)\}/);
});

test("workspace code and authenticated routes are not downloaded by anonymous entry", () => {
  assert.match(entry, /const loadWorkspace = \(\) => import\("\.\/WorkspaceEntry\.jsx"\)/);
  assert.match(entry, /if \(!hasSession\) return <SignalLogin/);
  assert.match(app, /const PlayStoreIntelligenceView = lazy\(loadPlay\)/);
  assert.match(app, /const activeTabRef = useRef\(activeTab\)/);
  assert.doesNotMatch(app.slice(app.indexOf("const [activeTab, setActiveTab]"), app.indexOf("const activeTabRef")), /useRef\(activeTab\)|useEffect\(/);
});

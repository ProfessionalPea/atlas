import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { pageCatalogue } = require("../../backend/CataloguePage.js");
const read = path => readFileSync(new URL("../src/" + path, import.meta.url), "utf8");

test("phone catalogue uses bounded pages; the server searches the full snapshot before slicing", () => {
  const games = Array.from({length:100}, (_,i) => ({
    package_name: "org.example." + i, asin:"B000" + i, title: i === 99 ? "Distant match" : "Game " + i,
    publisher_name:"Studio", real_installs:1000-i, review_count:1000-i, category:"Action"
  }));
  const payload = {games, publishers:[{publisher_name:"Studio",list_ids:[]}],lists:[],competitorGroups:[]};
  for (const [platform,file,desktop] of [["play","PlayStoreIntelligenceView.jsx",100],["amazon","AmazonIntelligenceView.jsx",150]]) {
    assert.match(read(file), new RegExp("initialLimit: mobile \\? 40 : " + desktop));
    const first = pageCatalogue(payload, platform, {limit:"40"});
    assert.equal(first.games.length,40);
    assert.equal(first.pagination.total,100);
    assert.ok(!first.games.some(g=>g.title==="Distant match"));
    const found = pageCatalogue(payload, platform, {limit:"40", q:"Distant match"});
    assert.equal(found.pagination.total,1);
    assert.equal(found.games[0].title,"Distant match");
    assert.match(read(file),/mobile \? <MobileCatalogue/);
    assert.match(read(file),/catalogue-resizable/);
  }
});
test("mobile shares inspector actions; the desktop inline inspector is still available", () => {
  const inspector=read("InlineGameInspector.jsx");
  assert.match(inspector,/if \(mobile\) return <MobileSheet/);
  assert.match(inspector,/return inspector;/);
  assert.match(inspector,/Open on Play Store/);
  assert.match(inspector,/Keywords/);
  assert.match(inspector,/Country availability/);
  assert.match(inspector,/isAdmin && !amazon && managementOpen/);
  assert.match(read("components/ui/MobileCatalogue.jsx"),/isOpen && inspector/);
  assert.match(read("PlayStoreIntelligenceView.jsx"),/onSelect=\{isAdmin \? togglePkgSelect : undefined\}/);
});
test("mobile navigation filters existing permissions; sheets have accessible closure and high stacking", () => {
  assert.match(read("App.jsx"),/<MobileNavigation tabs=\{\[[\s\S]*?workspaceTabs\.filter\(tab => isTabAllowedForUser\(tab\.id\)\)/);
  const sheet=read("components/ui/MobileSheet.jsx");
  assert.match(sheet,/role="dialog" aria-modal="true"/);
  assert.match(sheet,/event\.key === "Escape"/);
  assert.match(sheet,/prior\?\.isConnected/);
  assert.match(read("mobile.css"),/\.mobile-select-sheet-layer \{ z-index:1000;/);
  assert.match(read("components/ui/StudioFlow.jsx"),/if \(mobile\) return;/);
});

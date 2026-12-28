import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspectionKey, isInspected, toggleInspection, inspectionRowProps } from "../src/lib/inlineInspection.js";
import { visibleSpecs } from "../src/components/ui/catalogueWidths.js";

const a = { package_name: "com.example.game", publisher_id: 1 };
const b = { package_name: a.package_name, publisher_id: 2 };
const other = { package_name: "com.example.other", publisher_id: 1 };
test("inspection expands exactly one store/account identity, including duplicate packages", () => {
  assert.notEqual(inspectionKey(a), inspectionKey(b));
  assert.notEqual(inspectionKey(a), inspectionKey({ asin: a.package_name, publisher_id: 1 }));
  assert.equal(isInspected(null, a), false);
  assert.equal(toggleInspection(null, a), a);
  assert.equal(toggleInspection(a, { ...a, title: "Updated" }), null);
  assert.equal(toggleInspection(a, b), b);
  assert.equal(toggleInspection(b, other), other);
});
test("row disclosure respects interactive controls and supports keyboard navigation", () => {
  let toggles = 0;
  let prevented = 0;
  const props = inspectionRowProps(true, () => toggles++);
  const row = {};
  const nested = { closest: () => ({}) };
  props.onClick({ target: nested });
  props.onClick({ target: row, defaultPrevented: true });
  props.onKeyDown({ target: nested, currentTarget: row, key: "Enter" });
  assert.equal(toggles, 0);
  props.onClick({ target: row });
  for (const key of ["Enter", " ", "Escape"]) props.onKeyDown({ target: row, currentTarget: row, key, preventDefault: () => prevented++ });
  assert.equal(toggles, 4);
  assert.equal(prevented, 3);
  assert.equal(props["aria-expanded"], true);
  assert.equal(inspectionRowProps(false, () => {}).tabIndex, 0);
});
test("catalogue inspection follows the visible column schema in each role", () => {
  for (const [store, hidden] of [["play", ["Installs", "Countries"]], ["amazon", ["Reviews", "Price"]]]) {
    for (const admin of [true, false]) {
      assert.equal(visibleSpecs(store, hidden, admin).length, visibleSpecs(store, [], admin).length - 2);
    }
  }
  for (const view of ["PlayStoreIntelligenceView", "AmazonIntelligenceView"]) {
    const source = readFileSync(new URL(`../src/${view}.jsx`, import.meta.url), "utf8");
    assert.match(source, /columns\.sizing\.specs\.length/);
    assert.doesNotMatch(source, /UniversalGameDetailDrawer/);
  }
});
test("inspection has explicit, role-gated management and does not eagerly mount keyword/history tools", () => {
  const source = readFileSync(new URL("../src/InlineGameInspector.jsx", import.meta.url), "utf8");
  assert.match(source, /isAdmin && !amazon && managementOpen/);
  assert.match(source, /keywordTarget && <KeywordPanel/);
  assert.match(source, /\(showHistory \|\| historyOpen\)/);
  assert.doesNotMatch(source, /DetailHeader|createPortal|document\.body\.style\.overflow/);
  assert.match(source, /Country availability/);
  assert.match(source, /Open on Play Store/);
});

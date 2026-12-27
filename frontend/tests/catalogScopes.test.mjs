import test from "node:test";
import assert from "node:assert/strict";
import { scopedCompetitorOptions } from "../src/lib/catalogScopes.js";
import { resolveSummarySubTab, SUMMARY_SUBTAB_TO_PATH } from "../src/lib/atlasRouting.js";

test("only actual store publisher memberships appear in competitor filters", () => {
  const result = scopedCompetitorOptions({
    publishers: [{ id: "11", list_ids: ["2"] }, { id: 12, list_ids: [] }],
    lists: [{ id: 1, name: "Other store" }, { id: 2, name: "Store account" }],
    competitorGroups: [{ id: 1, name: "Other store batch", publisher_ids: [99], list_ids: [1] },
      { id: 2, name: "Mixed batch", publisher_ids: [11, 99], list_ids: [1, 2] }]
  });
  assert.deepEqual(result.map(item => item.value), ["all", "group_2", 2, "ungrouped"]);
  assert.equal(result[1].badge, "1 accounts");
});
test("market trends is the default, all previous analysis routes remain accessible", () => {
  assert.equal(resolveSummarySubTab("/summary"), "trends");
  assert.equal(resolveSummarySubTab("/summary/trends"), "trends");
  for (const [subtab, path] of Object.entries(SUMMARY_SUBTAB_TO_PATH)) assert.equal(resolveSummarySubTab(path), subtab);
});

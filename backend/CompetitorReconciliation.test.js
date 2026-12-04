const test = require("node:test");
const assert = require("node:assert/strict");

const {
  normalizeAdsId,
  normalizeAccountName,
  isPlaceholderCompetitorName,
  pickCanonicalCompetitor,
  reconcileCompetitorsByAdsId
} = require("./CompetitorReconciliation");

test("normalizeAdsId trims non-empty strings and returns null for empty values", () => {
  assert.equal(normalizeAdsId("  AR12345  "), "AR12345");
  assert.equal(normalizeAdsId("   "), null);
  assert.equal(normalizeAdsId(null), null);
});

test("normalizeAccountName strips non-alphanumeric characters and lowercases", () => {
  assert.equal(normalizeAccountName("Gamivision Studio!"), "gamivisionstudio");
  assert.equal(normalizeAccountName("  Lion_Gamez  "), "liongamez");
});

test("isPlaceholderCompetitorName detects Unsaved(...) and bare ads_id placeholders", () => {
  assert.equal(isPlaceholderCompetitorName("Unsaved (AR12345)", "AR12345"), true);
  assert.equal(isPlaceholderCompetitorName("AR12345", "AR12345"), true);
  assert.equal(isPlaceholderCompetitorName("ar12345", "AR12345"), true);
  assert.equal(isPlaceholderCompetitorName("", "AR12345"), true);
  assert.equal(isPlaceholderCompetitorName("Gamivision", "AR12345"), false);
});

test("pickCanonicalCompetitor prefers saved names over placeholders", () => {
  const canonical = pickCanonicalCompetitor([
    { id: 10, name: "Unsaved (AR999)", ads_id: "AR999", account_count: 5 },
    { id: 12, name: "Gamivision", ads_id: "AR999", account_count: 0 }
  ]);
  assert.equal(canonical.id, 12);
  assert.equal(canonical.name, "Gamivision");
});

test("reconcileCompetitorsByAdsId merges duplicate competitors sharing an ads_id into the saved entity", async () => {
  const queries = [];
  const fakeClient = {
    async query(sql, params) {
      queries.push({ sql: String(sql).trim(), params });
      if (/FROM competitors c\s+WHERE LOWER\(TRIM\(c\.ads_id\)\)/i.test(sql)) {
        return {
          rows: [
            { id: 1, name: "Unsaved (AR123)", ads_id: "AR123", country: "Any", account_count: 2 },
            { id: 2, name: "Gamivision", ads_id: "AR123", country: "Any", account_count: 0 }
          ]
        };
      }
      if (/FROM accounts\s+WHERE competitor_id = \$1/i.test(sql)) {
        return { rows: [{ id: 101, publisher_name: "Gami Pub", normalized_name: "gamipub" }] };
      }
      return { rows: [] };
    },
    release() {}
  };

  const fakePool = {
    async query(sql) {
      if (/HAVING COUNT\(\*\) > 1/i.test(sql) && /FROM competitors/i.test(sql)) {
        return { rows: [{ norm_ads_id: "ar123" }] };
      }
      if (/to_regclass/i.test(sql)) {
        return { rows: [{ reg: null }] };
      }
      return { rows: [] };
    },
    async connect() {
      return fakeClient;
    }
  };

  const result = await reconcileCompetitorsByAdsId(fakePool);
  assert.equal(result.mergedCompetitors, 1);
  assert.ok(
    queries.some((q) => /DELETE FROM competitors WHERE id = \$1/i.test(q.sql) && q.params?.[0] === 1),
    "Expected secondary placeholder competitor (id=1) to be deleted after merging into Gamivision (id=2)"
  );
  assert.ok(
    queries.some(
      (q) =>
        /UPDATE accounts SET competitor_id = \$2 WHERE id = \$1/i.test(q.sql) &&
        q.params?.[0] === 101 &&
        q.params?.[1] === 2
    ),
    "Expected account 101 to be reassigned to canonical competitor id=2"
  );
});

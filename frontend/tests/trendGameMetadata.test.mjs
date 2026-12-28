import test from "node:test";
import assert from "node:assert/strict";
import { trendGameMetadata } from "../src/lib/trendGameMetadata.js";

test("Market Trends shows publisher account independently of competitor and category", () => {
  const metadata = trendGameMetadata({
    title: "Gilla: Multiplayer Horror Game",
    publisher_name: " Wath.Tech ",
    competitor_name: "Playmax FZCO",
    primaryGenre: "Simulation",
    release_date: "2020-01-01",
    last_updated_date: "2026-12-23T00:00:00.000Z"
  });
  assert.equal(metadata.publisher, "Wath.Tech");
  assert.equal(metadata.context, "Playmax FZCO · Simulation · 2026-12-23");
  assert.equal(metadata.tooltip, "Gilla: Multiplayer Horror Game · Publisher: Wath.Tech · Playmax FZCO · Simulation · 2026-12-23");
});

test("missing publisher is not inferred from the competitor", () => {
  const metadata = trendGameMetadata({ package_name: "com.example.game", competitor_name: "Playmax" });
  assert.equal(metadata.publisher, "Unknown publisher");
  assert.equal(metadata.context, "Playmax");
});

test("publisher remains visible for ungrouped games and missing dates", () => {
  const metadata = trendGameMetadata({ title: "Game", publisher_name: "Account", primaryGenre: "Action" });
  assert.equal(metadata.publisher, "Account");
  assert.equal(metadata.context, "Action");
});

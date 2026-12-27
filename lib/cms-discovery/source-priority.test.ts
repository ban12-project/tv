import assert from "node:assert/strict";
import { test } from "node:test";
import type { Video } from "../adapters/types";
import {
  bySourceRank,
  mergeSearchResults,
  rankSources,
  sortVideos,
} from "../source-priority";

function video(sourceId: string, sourceRank?: number): Video {
  return {
    id: sourceId,
    sourceId,
    sourceName: sourceId,
    sourceRank,
    title: "Test movie",
    year: "2026",
    type: "movie",
    uniqueKey: "Testmovie-2026-movie",
    genre: [],
    image: "",
    description: "",
    episodes: [{ name: "Main", url: "https://media.fixture.org/main.m3u8" }],
  };
}

test("source ranking ignores blank and duplicate IDs and preserves fallback order", () => {
  const sources = ["fallback", "c", "other", "b", "a"].map((id) => ({ id }));
  const ordered = rankSources(sources, "  a, a, b, , c, missing ");
  assert.deepEqual(
    ordered.map((s) => s.id),
    ["a", "b", "c", "fallback", "other"],
  );
  assert.deepEqual(
    ordered.map((s) => s.sourceRank),
    [1, 2, 3, undefined, undefined],
  );
  assert.deepEqual(
    rankSources(sources, undefined).map((s) => s.id),
    sources.map((s) => s.id),
  );
  assert.deepEqual(
    [...ordered]
      .reverse()
      .sort(bySourceRank)
      .slice(0, 3)
      .map((s) => s.id),
    ["a", "b", "c"],
  );
});

test("a late preferred match wins without hiding distinct years, types or playable backups", () => {
  const fallback = video("fallback");
  const matches = mergeSearchResults(new Map(), [
    fallback,
    video("other"),
    { ...video("a", 1), episodes: [] },
  ]);
  assert.deepEqual([...matches.values()], [fallback]);
  mergeSearchResults(matches, [
    video("c", 3),
    video("b", 2),
    video("a", 1),
    video("late"),
    video("c", 3),
  ]);
  mergeSearchResults(matches, [
    { ...fallback, year: "2024" },
    { ...fallback, type: "tv" },
  ]);
  assert.deepEqual(
    [...matches.values()].map((m) => m.sourceId),
    ["a", "fallback", "fallback"],
  );
  assert.equal(
    sortVideos(
      [{ ...video("b", 2), title: "Test movie trailer" }, fallback],
      "Test movie",
    )[0],
    fallback,
  );
});

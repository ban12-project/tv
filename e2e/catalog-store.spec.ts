import { expect, test } from "@playwright/test";
import { catalogShardRange, normalizeCatalogPage } from "@/lib/db/catalog-page";

test("catalog shards have stable non-overlapping PostgreSQL identity ranges", () => {
  expect(catalogShardRange(0)).toEqual({ after: 0, through: 10_000 });
  expect(catalogShardRange(1)).toEqual({ after: 10_000, through: 20_000 });
  expect(catalogShardRange(214_748)?.through).toBe(2_147_483_647);
  for (const shard of [-1, 1.5, Number.NaN, 214_749]) {
    expect(catalogShardRange(shard)).toBeNull();
  }
});

test("a catalog page keeps only public fields and the longest duplicate", () => {
  const video = { id: "1", title: " Fixture ", count: 2, media: "private" };
  expect(normalizeCatalogPage("cms", [video, { ...video, count: 1 }])).toEqual([
    { id: "1", title: "Fixture", count: 2 },
  ]);
  expect(normalizeCatalogPage("cms", [], 3)).toEqual([]);
});

test("a malformed page cannot retire episodes or advance the cursor", () => {
  const good = { id: "1", title: "Fixture", count: 2 };
  for (const value of [
    { count: 0 },
    { count: 2_001 },
    { count: 1.5 },
    { title: " " },
    { title: "abc\0def" },
    { id: "2/3" },
  ]) {
    expect(() =>
      normalizeCatalogPage("cms", [good, { ...good, ...value }], 2),
    ).toThrow();
  }
  expect(() => normalizeCatalogPage("../cms", [good])).toThrow();
  expect(() => normalizeCatalogPage("cms", [good], 0)).toThrow();
  expect(() => normalizeCatalogPage("cms", [], 0)).toThrow();
});

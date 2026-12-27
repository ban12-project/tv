import assert from "node:assert/strict";
import { test } from "node:test";
import { createContentFilter } from "../adapters/content-filter";
import { MacCMSAdapter } from "../adapters/mac-cms-adapter";

const categories = [
  { type_id: 1, type_name: "电影" },
  { type_id: 2, type_name: "成 人 专 区" },
  { type_id: 3, type_name: "剧情片", type_pid: "2" },
  { type_id: "4", type_name: "电视剧", type_pid: 3 },
  { type_id: 5, type_name: "其他" },
];
const base = {
  vod_id: 1,
  type_id: "1",
  type_name: "电影",
  vod_name: "Fixture",
  vod_year: "2020",
  vod_play_url: "Main$https://cdn.fixture.org/video.m3u8",
};

test("category rules are scoped to a source, follow descendants and tolerate cycles", () => {
  const filter = createContentFilter([
    ...categories,
    { type_id: "6", type_pid: 7, type_name: "电视剧" },
    { type_id: "7", type_pid: 6, type_name: "伦理" },
  ]);
  assert.ok(filter.allows(base));
  assert.ok(filter.allows({ type_id: 1 }));
  for (const type_id of [2, "3", 4, 5, 6, "7", 99])
    assert.equal(filter.allows({ ...base, type_id }), false);
  assert.equal(filter.allows({ ...base, type_id_1: 2 }), false);
  assert.equal(filter.allows({ ...base, type_pid: 2 }), false);
  assert.equal(filter.allows({ ...base, type_name: "理論片" }), false);
  assert.equal(filter.allows({ ...base, vod_class: "R１８" }), false);
  assert.equal(filter.allows({ ...base, vod_name: "成\u200b人专区" }), false);
  assert.equal(filter.allows({}), false);
  assert.ok(
    createContentFilter([{ type_id: 2, type_name: "电影" }]).allows({
      ...base,
      type_id: 2,
    }),
  );
});

test("all MacCMS read paths exclude restricted categories, tags and direct IDs", async (context) => {
  const records = [
    base,
    { ...base, vod_id: 2, type_id: "2" },
    { ...base, vod_id: 3, type_id: "4" },
    { ...base, vod_id: 4, vod_tag: "伦理" },
    { ...base, vod_id: 5, type_id: "5", type_name: "其他" },
    { ...base, vod_id: 6, vod_name: "成人影片" },
  ];
  let lookups = 0;
  context.mock.method(globalThis, "fetch", async (input: string) => {
    const url = new URL(input);
    if (url.searchParams.get("ac") === "list") {
      lookups++;
      return Response.json({ code: 1, class: categories, list: [] });
    }
    const page = Number(url.searchParams.get("pg") ?? 1);
    const list = page === 2 ? records.slice(1) : records;
    return Response.json({
      code: 1,
      total: list.length,
      page,
      pagecount: 2,
      limit: 20,
      list,
    });
  });
  const cms = new MacCMSAdapter(
    "https://mixed.fixture.org/api.php/provide/vod/",
  );
  const [results, counts, details, latest] = await Promise.all([
    cms.search("Fixture"),
    cms.getEpisodeCounts(),
    cms.getDetails("2"),
    cms.getCatalogPage(1),
  ]);
  assert.deepEqual(
    results.videos.map((v) => v.id),
    ["1"],
  );
  assert.equal(details, null);
  assert.equal((await cms.getDetails("1"))?.title, "Fixture");
  assert.equal(await cms.getDetails("3"), null);
  assert.equal(await cms.getDetails("4"), null);
  assert.deepEqual(counts, [{ id: "1", title: "Fixture", count: 1 }]);
  assert.deepEqual(latest?.items, counts);
  assert.deepEqual(await cms.getCatalogPage(2), { pageCount: 2, items: [] });
  const streamed = [];
  for await (const page of cms.searchStream("Fixture"))
    streamed.push(...page.videos.map((v) => v.id));
  assert.deepEqual(streamed, ["1"]);
  assert.equal(lookups, 1);
});

test("an unavailable classification table is retried and cannot expose a hidden ID", async (context) => {
  let failed = true;
  context.mock.method(globalThis, "fetch", async (input: string) => {
    if (new URL(input).searchParams.get("ac") === "list") {
      return Response.json(
        failed ? { code: 0 } : { code: 1, class: categories },
      );
    }
    return Response.json({ code: 1, page: 1, pagecount: 1, list: [base] });
  });
  const adapter = new MacCMSAdapter(
    "https://retry.fixture.org/api.php/provide/vod/",
  );
  assert.equal(await adapter.getDetails("1"), null);
  assert.equal(await adapter.getCatalogPage(1), null);
  failed = false;
  assert.equal((await adapter.getDetails("1"))?.id, "1");
});

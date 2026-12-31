import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import catalog from "@/dictionaries/catalog.zh.json" with { type: "json" };
import { catalogMetadata } from "@/lib/adapters/catalog-metadata";
import { MacCMSAdapter } from "@/lib/adapters/mac-cms-adapter";
import type { MacCMSVideo } from "@/lib/adapters/types";
import { verifyVideo } from "@/lib/video-sitemap";

const item = {
  vod_id: 1,
  vod_name: "联赛 甲队VS乙队20260215",
  vod_pic: "http://images.example.org/cover.jpg",
  vod_content: "",
  vod_year: "2026",
  type_name: "足球",
  vod_play_url: "Main$https://media.example.org/stream.m3u8",
} as MacCMSVideo;

test("prefers the synopsis, then the blurb, before describing a fixture", () => {
  const raw = { ...item, vod_blurb: "<i>赛前报道</i>" };
  expect(
    catalogMetadata({ ...raw, vod_content: "<p>甲&amp;nbsp;队</p>" })
      .description,
  ).toBe("甲 队");
  for (const content of ["<p>&nbsp;</p>", item.vod_name, "暂无简介"]) {
    expect(catalogMetadata({ ...raw, vod_content: content }).description).toBe(
      "赛前报道",
    );
  }
  expect(catalogMetadata(item)).toMatchObject({
    description: "2026年2月15日，联赛的这场足球比赛由甲队对阵乙队。",
    image: "https://images.example.org/cover.jpg",
  });
  expect(
    catalogMetadata({
      ...item,
      type_name: "篮球",
      vod_name: "常规赛 甲 vs 乙20240229",
    }).description,
  ).toContain("篮球");
  for (const vod_name of [
    "联赛 甲VS乙20260229",
    "联赛 甲VS乙",
    "联赛 甲20260215",
  ]) {
    expect(catalogMetadata({ ...item, vod_name }).description).toBe("");
  }
  expect(catalogMetadata({ ...item, type_name: "电影" }).description).toBe("");
});

test("editorial descriptions require the exact title, year and category", () => {
  const drama = { ...item, type_name: "AI漫剧", vod_name: "糕落春迟" };
  expect(catalogMetadata(drama).description).toContain("糕落春迟");
  expect(catalogMetadata({ ...drama, vod_content: "新简介" }).description).toBe(
    "新简介",
  );
  for (const change of [
    { type_name: "电影" },
    { vod_year: "2025" },
    { vod_name: "糕落春迟第二季" },
    { vod_name: "constructor" },
  ]) {
    expect(catalogMetadata({ ...drama, ...change }).description).toBe("");
  }
});

test("only reviewed poster URLs for the matching work are changed", () => {
  for (const { title, doubanId, original, replacement } of catalog.posters) {
    const work = {
      ...item,
      vod_name: title,
      vod_douban_id: Number(doubanId),
      vod_pic: original,
    };
    expect(catalogMetadata(work).image).toBe(replacement);
    expect(catalogMetadata({ ...work, vod_douban_id: 0 }).image).toBe(original);
    expect(
      catalogMetadata({ ...work, vod_name: `${title}[电影解说]` }).image,
    ).toBe(original);
    const updated = "https://images.example.org/new.jpg";
    expect(catalogMetadata({ ...work, vod_pic: updated }).image).toBe(updated);
  }
});

test("the page and video verifier use the same corrections without bypassing host or HTTP checks", async () => {
  const entry = catalog.posters.find((p) => p.description);
  if (!entry) throw Error("Missing poster with a reviewed synopsis");
  const work = {
    ...item,
    vod_name: entry.title,
    vod_content: entry.title,
    vod_douban_id: entry.doubanId,
    vod_pic: entry.original,
  };
  const cms = new MacCMSAdapter("https://cms.example.org/");
  const fetchMock = mock.method(globalThis, "fetch", async () =>
    Response.json({ list: [work] }),
  );
  try {
    const video = await cms.getDetails("1");
    if (!video) throw Error("Missing video");
    expect(video.description).toBe(entry.description);
    expect(video.image).toBe(entry.replacement);
    expect(video.episodes?.[0].url).toBe(
      "https://media.example.org/stream.m3u8",
    );
    expect(await verifyVideo(video, [])).toBeNull();
    expect(fetchMock.mock.callCount()).toBe(1);
    const hosts = [new URL(entry.replacement).hostname];
    fetchMock.mock.mockImplementation(
      async () => new Response(null, { status: 500 }),
    );
    await expect(verifyVideo(video, hosts)).rejects.toThrow(
      "Temporary thumbnail failure",
    );
    fetchMock.mock.mockImplementation(
      async () => new Response(null, { status: 404 }),
    );
    expect(await verifyVideo(video, hosts)).toBeNull();
    fetchMock.mock.mockImplementation(
      async () =>
        new Response(null, { headers: { "content-type": "image/jpeg" } }),
    );
    expect(await verifyVideo(video, hosts)).toMatchObject({
      thumbnail: video.image,
      description: video.description,
      episodeCount: 1,
    });
  } finally {
    fetchMock.mock.restore();
  }
});

test("completed short series use only explicit facts after all synopsis sources", () => {
  const work = {
    ...item,
    type_name: "短剧",
    vod_name: "山海之间",
    vod_remarks: "已完结",
  };
  for (const type_name of ["短剧", "AI漫剧"]) {
    const drama = { ...work, type_name };
    expect(catalogMetadata(drama).description).toBe(
      `《山海之间》是 2026 年的${type_name}，片源标注已完结。`,
    );
    expect(catalogMetadata({ ...drama, vod_blurb: "源简介" }).description).toBe(
      "源简介",
    );
  }
  for (const change of [
    { type_name: "电影" },
    { vod_year: "2026年" },
    { vod_remarks: "更新至第2集" },
    { vod_name: "  " },
  ]) {
    expect(catalogMetadata({ ...work, ...change }).description).toBe("");
  }
  const series = {
    ...work,
    type_name: "国产剧",
    vod_area: "中国大陆",
    vod_lang: "汉语普通话",
    vod_content: "暂无剧情简介",
  };
  expect(catalogMetadata(series).description).toContain("汉语普通话");
  expect(catalogMetadata({ ...series, vod_lang: "" }).description).toBe("");
  const edited = {
    ...work,
    type_name: "AI漫剧",
    vod_name: "烽火硝烟，百兽同护归乡路4",
  } as const;
  expect(catalogMetadata(edited).description).toBe(
    catalog.dramas["2026"][edited.vod_name],
  );
});

test("repeated CMS error markers are accepted only on the reviewed poster", () => {
  const entry = catalog.posters.find((p) => p.doubanId === "38394537");
  if (!entry) throw new Error("Missing reviewed poster");
  const work = {
    ...item,
    vod_name: entry.title,
    vod_douban_id: entry.doubanId,
  };
  expect(
    catalogMetadata({ ...work, vod_pic: `${entry.original}#err#err` }).image,
  ).toBe(entry.replacement);
  for (const suffix of ["?token=example", "#different", "#errOther"]) {
    const vod_pic = entry.original + suffix;
    expect(catalogMetadata({ ...work, vod_pic }).image).toBe(vod_pic);
  }
});

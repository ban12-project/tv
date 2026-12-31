import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import en from "@/dictionaries/en.json" with { type: "json" };
import zh from "@/dictionaries/zh.json" with { type: "json" };
import { MacCMSAdapter } from "@/lib/adapters/mac-cms-adapter";
import type { Video } from "@/lib/adapters/types";
import { syncVideoMetadata } from "@/lib/sync-video";
import {
  durationSeconds,
  thumbnailHosts,
  verifyVideo,
  videoIndex,
  videoUrls,
} from "@/lib/video-sitemap";

const poster = "https://images.example.org/cover.jpg";
const video = {
  image: poster,
  description: "A & B < C",
  episodes: [{ name: "Main", url: "https://media.example.org/stream.m3u8" }],
  duration: "01:20:37",
} as Video;

test("video maps use distinct localized player URLs, valid XML and no media URLs", () => {
  const xml = videoUrls(
    [
      {
        path: "/watch/fixture/12/2",
        title: "<A & B>\u0001",
        description: video.description,
        thumbnail: poster,
        episodeCount: 2,
        duration: null,
      },
      {
        path: "/watch/fixture/13/1",
        title: "Movie",
        description: "A movie",
        thumbnail: poster,
        episodeCount: 1,
        duration: 4837,
      },
    ],
    { zh, en },
  );
  expect(xml.match(/<video:video>/g)).toHaveLength(4);
  expect(xml).toContain("&lt;A &amp; B&gt; · 第 2 集");
  expect(xml).toContain("&lt;A &amp; B&gt; · Episode 2");
  expect(xml).toContain("A &amp; B &lt; C");
  expect(xml).toContain("/zh/player/fixture/12/2</video:player_loc>");
  expect(xml).toContain("/zh/watch/fixture/12/2</loc>");
  expect(xml.match(/<video:duration>4837<\/video:duration>/g)).toHaveLength(2);
  expect(xml).not.toContain(".m3u8");
  expect(videoIndex([0, 9])).toContain("/video-sitemap.xml?part=9</loc>");
});

test("only explicitly approved HTTPS images are fetched, without following redirects", async () => {
  const env = process.env;
  const fetchMock = mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(null, { headers: { "Content-Type": "image/jpeg" } }),
  );
  try {
    process.env = {
      ...env,
      HOST_URL: "https://tv.example.org",
      ACCESS_MODE: "private",
      VIDEO_SITEMAP_IMAGE_HOSTS: "images.example.org,127.0.0.1,internal.local",
    };
    expect(thumbnailHosts()).toEqual([]);
    process.env.ACCESS_MODE = "public";
    const hosts = thumbnailHosts();
    expect(hosts).toEqual(["images.example.org"]);
    for (const image of [
      "http://images.example.org/cover.png",
      "https://127.0.0.1/",
      "https://images.example.org.bad.org/",
      "https://user@images.example.org/cover.jpg",
      poster + "?signature=abc",
    ]) {
      expect(await verifyVideo({ ...video, image }, hosts)).toBeNull();
    }
    expect(await verifyVideo({ ...video, description: "" }, hosts)).toBeNull();
    expect(fetchMock.mock.callCount()).toBe(0);
    expect(await verifyVideo(video, hosts)).toEqual({
      description: video.description,
      thumbnail: poster,
      duration: 4837,
      episodeCount: 1,
    });
    expect(fetchMock.mock.calls[0].arguments[1]).toMatchObject({
      redirect: "error",
      cache: "no-store",
    });
    expect(
      (
        await verifyVideo(
          {
            ...video,
            episodes: [...(video.episodes ?? []), ...(video.episodes ?? [])],
          },
          hosts,
        )
      )?.duration,
    ).toBeNull();
    fetchMock.mock.mockImplementation(
      async () => new Response("Access denied", { status: 403 }),
    );
    expect(await verifyVideo(video, hosts)).toBeNull();
  } finally {
    fetchMock.mock.restore();
    process.env = env;
  }
  for (const bad of ["99", "00:00:00", "02:79:00", "08:00:01", "unknown"])
    expect(durationSeconds(bad)).toBeNull();
});

test("bulk enrichment checks exact IDs and titles and preserves only transient failures", async () => {
  const env = process.env;
  const requestBatches: string[] = [];
  const sourceId = "fixture";
  const adapter = new MacCMSAdapter(
    "https://cms.example.org",
    sourceId,
    "Test",
    0,
    async (url) => {
      const ids = new URL(url).searchParams.get("ids") ?? "";
      requestBatches.push(ids);
      const results = (ids.includes(",") ? [7, 6, 5, 4, 3, 2, 1, 99] : [8]).map(
        (id) => ({
          vod_id: id,
          vod_name: id === 4 ? "Different" : `Test ${id}`,
          vod_content: "Synopsis",
          type_name: id === 7 ? "成人电影" : "电影",
          vod_pic: `https://images.example.org/${id}.jpg`,
          vod_play_url: "Main$https://media.example.org/file.m3u8",
        }),
      );
      return Response.json({ code: 1, list: results });
    },
  );
  const due = Array.from({ length: 8 }, (_, i) => ({
    sourceId,
    videoId: String(i + 1),
    title: `Test ${i + 1}`,
    previousCount: i === 5 ? null : 1,
  }));
  const rows: { videoId: string; episodeCount: number }[] = [];
  const store = {
    dueVideos: async (retry?: boolean) => {
      expect(retry).toBe(true);
      return due;
    },
    saveVerifiedVideos: async (values: typeof rows) => {
      rows.push(...values);
    },
  };
  const fetchMock = mock.method(globalThis, "fetch", async (url: URL) => {
    const status =
      (
        {
          "/2.jpg": 503,
          "/3.jpg": 403,
          "/5.jpg": 429,
          "/6.jpg": 500,
        } as Record<string, number>
      )[url.pathname] ?? 200;
    return new Response(null, {
      status,
      headers: { "content-type": "image/webp" },
    });
  });
  try {
    process.env = {
      ...env,
      HOST_URL: "https://tv.example.org",
      ACCESS_MODE: "public",
      VIDEO_SITEMAP_IMAGE_HOSTS: "images.example.org",
    };
    const result = await syncVideoMetadata(
      store,
      [{ id: sourceId, adapter }],
      true,
    );
    expect(requestBatches).toEqual(["1,2,3,4,5,6,7,8", "8"]);
    expect(result).toEqual({
      checked: 8,
      eligible: 2,
      errors: 3,
      preserved: 2,
      deferred: 0,
    });
    expect(
      Object.fromEntries(rows.map((row) => [row.videoId, row.episodeCount])),
    ).toEqual({
      "1": 1,
      "3": 0,
      "4": 0,
      "6": 0,
      "7": 0,
      "8": 1,
    });
    expect(JSON.stringify(rows)).not.toContain(".m3u8");
    rows.length = 0;
    await syncVideoMetadata(
      store,
      [
        {
          id: sourceId,
          adapter: {
            getCatalogDetails: async () => {
              throw new Error("Unavailable");
            },
          },
        },
      ],
      true,
    );
    expect(rows.map((row) => row.videoId)).toEqual(["6"]);
    process.env.ACCESS_MODE = "private";
    expect(
      await syncVideoMetadata(store, [{ id: sourceId, adapter }], true),
    ).toBeNull();
    expect(requestBatches).toHaveLength(2);
  } finally {
    process.env = env;
    fetchMock.mock.restore();
  }
});

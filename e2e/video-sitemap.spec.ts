import { expect, test } from "@playwright/test";
import { mock } from "node:test";
import en from "@/dictionaries/en.json" with { type: "json" };
import zh from "@/dictionaries/zh.json" with { type: "json" };
import type { Video } from "@/lib/adapters/types";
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

import { createHash } from "node:crypto";
import { z } from "zod";
import { parseEpisodes } from "../adapters/util";
import type { Candidate } from "./catalog";
import { errorCode, ProbeError, type Read } from "./http";
import { measurePlayback } from "./playback";

const count = z
  .union([z.number(), z.string().regex(/^\d+$/)])
  .transform(Number)
  .pipe(z.number().int().nonnegative());
const video = z.object({
  vod_id: z
    .union([z.number().int().positive(), z.string().regex(/^[1-9]\d{0,19}$/)])
    .transform(String),
  vod_name: z.string().trim().min(1),
  type_name: z.string().nullish(),
  vod_class: z.string().nullish(),
  vod_tag: z.string().nullish(),
  vod_year: z.union([z.string(), z.number()]).nullish(),
  vod_actor: z.string().nullish(),
  vod_play_url: z
    .string()
    .max(128 * 1024)
    .nullish(),
});
const page = z.object({
  code: z.union([z.literal(1), z.literal("1")]),
  total: count.optional(),
  pagecount: count.optional(),
  list: z.array(video).max(500),
  class: z
    .array(z.object({ type_name: z.string() }))
    .max(1000)
    .optional(),
});
type Page = z.infer<typeof page>;

async function fetchPage(
  read: Read,
  url: string,
  ac: "list" | "detail",
  pg: number,
) {
  const response = await read(`${url}?ac=${ac}&pg=${pg}&pagesize=20`, "api");
  try {
    return page.parse(JSON.parse(response.body.toString()));
  } catch {
    throw new ProbeError("invalid");
  }
}

function assessContent(pages: Page[], complete: boolean) {
  const hits = new Set<"category" | "title" | "tag">();
  let strong = false;
  const inspect = (
    field: "category" | "title" | "tag",
    value?: string | null,
  ) => {
    if (!value) return;
    const text = value
      .normalize("NFKC")
      .replace(/<[^<>]*>/g, "")
      .replace(/[\s·_\u200b]+/g, "");
    if (
      /色情|成人视频|成人影片|成人电影|成人片|成人专区|成人动漫|成人情色|无码|無碼|有码|有碼|三级片|三級片|里番|AV女优|AV女優|女优系列|国产AV|日本AV|日韩AV|歐美AV|成人電影|成人專區|成人動畫|成人向|porn|hentai|xxx|javhd/i.test(
        text,
      )
    ) {
      strong = true;
      hits.add(field);
    } else if (
      /伦理|倫理|情色|福利姬|写真|寫真|裸聊|18禁|18\+|R-?18|限制级|限制級|adult|^AV$|^成人$|^成人類$|^三级$|^三級$/i.test(
        text,
      )
    ) {
      hits.add(field);
    }
  };
  for (const data of pages) {
    for (const item of data.class ?? []) inspect("category", item.type_name);
    for (const item of data.list) {
      inspect("category", item.type_name);
      inspect("title", item.vod_name);
      inspect("tag", item.vod_class);
      inspect("tag", item.vod_tag);
    }
  }
  const hasCategories = pages.some(
    (p) =>
      p.class?.some((c) => c.type_name.trim()) ||
      p.list.some((v) => v.type_name?.trim()),
  );
  const risk = strong
    ? "detected"
    : hits.size
      ? "suspected"
      : complete && hasCategories
        ? "notSeen"
        : "unknown";
  return { risk, signals: [...hits] } as const;
}

export async function probe(
  candidate: Candidate,
  read: Read,
  recordSample?: (id: string) => void,
) {
  const start = performance.now();
  const pages: Page[] = [];
  let partial = false;
  try {
    try {
      pages.push(await fetchPage(read, candidate.url, "list", 1));
    } catch (error) {
      if (error instanceof ProbeError && error.code === "blocked") throw error;
      partial = true;
    }
    const detailStart = performance.now();
    const first = await fetchPage(read, candidate.url, "detail", 1);
    const apiMs = Math.round(performance.now() - detailStart);
    pages.push(first);
    if (!first.list.length) throw new ProbeError("invalid");
    const details = [...first.list];
    if (first.pagecount && first.pagecount > 1) {
      try {
        const more = await fetchPage(
          read,
          candidate.url,
          "detail",
          Math.floor(first.pagecount / 2) + 1,
        );
        pages.push(more);
        if (
          !more.list.some((v) => !first.list.some((w) => w.vod_id === v.vod_id))
        )
          partial = true;
        details.push(...more.list);
      } catch {
        partial = true;
      }
    }
    const content = assessContent(pages, !partial);
    const videos = [...new Map(details.map((v) => [v.vod_id, v])).values()];
    const categories = new Set(
      pages
        .flatMap((p) => (p.class ?? []).map((c) => c.type_name.trim()))
        .filter(Boolean),
    );
    const titles = new Set<string>();
    const years = new Set<number>();
    const streams = new Set<string>();
    let hlsTitles = 0;
    for (const item of videos) {
      if (item.type_name?.trim()) categories.add(item.type_name.trim());
      titles.add(
        item.vod_name.normalize("NFKC").replace(/\s/g, "").toLowerCase(),
      );
      const year = Number(item.vod_year);
      if (
        Number.isInteger(year) &&
        year >= 1888 &&
        year <= new Date().getFullYear() + 1
      )
        years.add(year);
      const url = parseEpisodes(item.vod_play_url ?? "")[0]?.url;
      if (url && /\.m3u8(?:\?|$)/i.test(url)) {
        streams.add(url);
        hlsTitles++;
      }
    }
    const urls = [...streams];
    const sample =
      urls.length <= 3
        ? urls
        : [urls[0], urls[Math.floor(urls.length / 2)], urls[urls.length - 1]];
    const playback = await measurePlayback(
      read,
      content.risk === "notSeen" ? sample : [],
    );
    const catalog = {
      reportedTotal: first.total ?? pages[0]?.total ?? null,
      sampled: videos.length,
      uniqueTitles: titles.size,
      categories: categories.size,
      years: years.size,
      hlsTitles,
      partial,
    };
    // The adapter calls .replace() on every detail row, including non-HLS rows.
    const compatible = details.every((v) => typeof v.vod_play_url === "string");
    const eligible =
      compatible &&
      playback.successful > 0 &&
      playback.corsPassed > 0 &&
      content.risk === "notSeen";
    // Compare exact samples in this run only. Do not surface titles, media
    // URLs or sample fingerprints, and don't assume tiny catalogs are mirrors.
    if (eligible && recordSample && videos.length >= 5) {
      const digest = createHash("sha256");
      for (const item of videos.toSorted((a, b) =>
        a.vod_id.localeCompare(b.vod_id),
      )) {
        digest.update(
          JSON.stringify([item.vod_id, item.vod_name, item.vod_play_url]),
        );
      }
      recordSample(digest.digest("hex"));
    }
    const score = Math.round(
      (30 * playback.corsPassed) / Math.max(1, playback.attempted) +
        (playback.startupMs === null
          ? 0
          : 20 / (1 + playback.startupMs / 1500)) +
        (15 * hlsTitles) / videos.length +
        10 * Math.min(1, titles.size / 30) +
        10 * Math.min(1, categories.size / 15) +
        5 * Math.min(1, years.size / 5) +
        5 * Math.min(1, Math.log10((catalog.reportedTotal ?? 0) + 1) / 5) +
        5 / (1 + apiMs / 800),
    );
    return {
      ...candidate,
      apiMs,
      catalog,
      playback,
      content,
      score,
      eligible,
      compatible,
      error: null,
    };
  } catch (error) {
    return {
      ...candidate,
      error: errorCode(error),
      eligible: false,
      score: 0,
      content: assessContent(pages, false),
      elapsedMs: Math.round(performance.now() - start),
    };
  }
}

export type Measurement = Awaited<ReturnType<typeof probe>>;

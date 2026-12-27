import { createHash } from "node:crypto";
import { z } from "zod";
import { createContentFilter } from "../adapters/content-filter";
import { parseEpisodes } from "../adapters/util";
import type { Candidate } from "./catalog";
import { errorCode, ProbeError, type Read } from "./http";
import { measurePlayback } from "./playback";

const count = z
  .union([z.number(), z.string().regex(/^\d+$/)])
  .transform(Number)
  .pipe(z.number().int().nonnegative());
const category = z.object({
  type_id: count.nullish(),
  type_pid: count.nullish(),
  type_name: z.string().nullish(),
});
const video = category.extend({
  type_id_1: count.nullish(),
  vod_id: z
    .union([z.number().int().positive(), z.string().regex(/^[1-9]\d{0,19}$/)])
    .transform(String),
  vod_name: z.string().trim().min(1),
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
    .array(category.extend({ type_name: z.string() }))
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

function inspect(pages: Page[], complete: boolean) {
  const categories = pages.flatMap((p) => p.class ?? []);
  const rows = pages.flatMap((p) => p.list);
  const filter = createContentFilter(categories);
  const content = filter.summarize(rows, complete);
  return { categories, rows, filter, content };
}

// Compare only opaque row digests in memory. Never store or send titles and
// media links in the import report. A partial overlap can catch rolling feeds.
function rowDigests(rows: Page["list"]) {
  const digests = new Set<string>();
  for (const { vod_id, vod_name, vod_play_url } of rows) {
    if (!vod_play_url) continue;
    digests.add(
      createHash("sha256")
        .update(JSON.stringify([vod_id, vod_name, vod_play_url]))
        .digest("hex"),
    );
  }
  return digests;
}

export async function readComparisonPage(url: string, read: Read) {
  return rowDigests((await fetchPage(read, url, "detail", 1)).list);
}

export async function probe(
  candidate: Candidate,
  read: Read,
  recordSample?: (id: string) => void,
  comparisons?: Map<string, Set<string>>,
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
    // ID-bearing feeds need the same category table used by the adapter.
    if (
      details.some((v) => v.type_id || v.type_id_1 || v.type_pid) &&
      !pages.some((p) => p.class?.length)
    )
      partial = true;
    const {
      categories: classes,
      rows,
      filter,
      content,
    } = inspect(pages, !partial);
    const unique = new Map(details.map((v) => [v.vod_id, v]));
    // An excluded listing must not return under a friendlier label in detail.
    const rejected = new Set(
      rows.filter((v) => !filter.allows(v)).map((v) => v.vod_id),
    );
    const videos = [...unique.values()].filter((v) => !rejected.has(v.vod_id));
    const categories = new Set(
      classes.filter(filter.allows).map((c) => c.type_name.trim()),
    );
    const excludedCategories = new Set(
      classes.filter((c) => !filter.allows(c)).map((c) => c.type_name.trim()),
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
    const playback = await measurePlayback(read, partial ? [] : sample);
    const catalog = {
      reportedTotal: first.total ?? pages[0]?.total ?? null,
      reviewed: unique.size,
      excluded: unique.size - videos.length,
      excludedCategories: excludedCategories.size,
      sampled: videos.length,
      uniqueTitles: titles.size,
      categories: categories.size,
      years: years.size,
      hlsTitles,
      partial,
    };
    // The adapter calls .replace() on every detail row, including non-HLS rows.
    const compatible = videos.every((v) => typeof v.vod_play_url === "string");
    const eligible =
      compatible &&
      playback.successful > 0 &&
      playback.corsPassed > 0 &&
      !partial;
    if (eligible && comparisons)
      comparisons.set(candidate.url, rowDigests(videos));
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
    const score = !videos.length
      ? 0
      : Math.round(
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
      content: inspect(pages, false).content,
      elapsedMs: Math.round(performance.now() - start),
    };
  }
}

export type Measurement = Awaited<ReturnType<typeof probe>>;

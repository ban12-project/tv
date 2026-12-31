import { timingSafeEqual } from "node:crypto";
import { revalidateTag } from "next/cache";
import { getRecommendations } from "@/lib/actions/recommendations";
import { flushNotifications, syncSource } from "@/lib/catalog-sync";
import * as store from "@/lib/db/public-catalog";
import * as videoStore from "@/lib/db/video-sitemap";
import { groupRecommendations } from "@/lib/episode-catalog";
import { getAccessMode, hasDatabase } from "@/lib/features";
import { getIndexNowConfig, notifyIndexNow } from "@/lib/indexnow";
import { sourceProvider } from "@/lib/source-provider";
import { syncVideoMetadata } from "@/lib/sync-video";

export async function POST(request: Request) {
  const secret = process.env.CATALOG_SYNC_SECRET;
  if (
    getAccessMode() !== "public" ||
    !hasDatabase() ||
    !secret ||
    secret.length < 32 ||
    secret === process.env.INDEXNOW_KEY
  ) {
    return new Response(null, { status: 404 });
  }
  const expected = Buffer.from(`Bearer ${secret}`);
  const provided = Buffer.from(request.headers.get("authorization") ?? "");
  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  ) {
    return new Response(null, { status: 401 });
  }

  try {
    const params = new URL(request.url).searchParams;
    const phase = params.get("phase");
    if (phase && phase !== "catalog" && phase !== "videos")
      return Response.json({ error: "invalid_phase" }, { status: 400 });
    const sources = await sourceProvider.getAdapters();
    // The scheduled requests have separate edge timeout budgets. Existing
    // authenticated callers can still run both phases in one POST.
    if (phase === "videos") {
      const videos = await syncVideoMetadata(
        videoStore,
        sources,
        params.get("retryRejected") === "1",
      );
      return Response.json(
        { videos },
        {
          status:
            videos?.errors && videos.errors === videos.checked ? 503 : 200,
        },
      );
    }
    const recommendations = await getRecommendations(20);
    const selected = groupRecommendations(recommendations);
    const expanded = new Set(
      process.env.CATALOG_SOURCE_IDS?.split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    );
    const feeds = sources.filter(
      ({ id }) => selected.has(id) || expanded.has(id),
    );
    let changed = 0;
    const missing = [...expanded].filter(
      (id) => !sources.some((source) => source.id === id),
    ).length;
    const failures = {
      missing,
      recommendations: 0,
      latest: 0,
      backfill: 0,
      sync: 0,
    };
    for (let start = 0; start < feeds.length; start += 3) {
      const results = await Promise.allSettled(
        feeds.slice(start, start + 3).map((source) =>
          syncSource(
            store,
            source,
            selected.get(source.id),
            expanded.has(source.id),
            // Refresh touched pages without evicting unrelated titles and
            // search results that share the global API configuration tag.
            (sourceId, videoId) =>
              revalidateTag(`video-${videoId}-${sourceId}`, { expire: 0 }),
          ),
        ),
      );
      for (const result of results) {
        if (result.status === "rejected") {
          failures.sync++;
          continue;
        }
        changed += result.value.changed;
        if (result.value.failure) failures[result.value.failure]++;
      }
    }
    const failed = Object.values(failures).reduce((sum, n) => sum + n, 0);
    if (changed) {
      revalidateTag("public-catalog", { expire: 0 });
    }
    const notifications = getIndexNowConfig()
      ? await flushNotifications(store, notifyIndexNow)
      : null;
    const videos =
      phase === "catalog"
        ? null
        : await syncVideoMetadata(videoStore, sources).catch(() => ({
            error: "video_sync_failed",
          }));
    const retry =
      failed > 0 || notifications?.retry || (videos && "error" in videos);
    return Response.json(
      {
        sources: feeds.length,
        changed,
        failed,
        failures,
        notifications,
        videos,
      },
      { status: retry ? 503 : 200 },
    );
  } catch {
    return Response.json({ error: "catalog_sync_failed" }, { status: 503 });
  }
}

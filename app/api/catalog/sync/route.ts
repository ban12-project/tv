import { timingSafeEqual } from "node:crypto";
import { revalidateTag } from "next/cache";
import { getRecommendations } from "@/lib/actions/recommendations";
import { flushNotifications, syncSource } from "@/lib/catalog-sync";
import * as store from "@/lib/db/public-catalog";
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
    const [sources, recommendations] = await Promise.all([
      sourceProvider.getAdapters(),
      getRecommendations(20),
    ]);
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
    let failed = [...expanded].filter(
      (id) => !sources.some((source) => source.id === id),
    ).length;
    for (let start = 0; start < feeds.length; start += 3) {
      const results = await Promise.allSettled(
        feeds
          .slice(start, start + 3)
          .map((source) =>
            syncSource(
              store,
              source,
              selected.get(source.id),
              expanded.has(source.id),
            ),
          ),
      );
      for (const result of results) {
        if (result.status === "rejected") {
          failed++;
          continue;
        }
        changed += result.value.changed;
        if (result.value.incomplete) failed++;
      }
    }
    if (changed || failed) {
      revalidateTag("public-catalog", { expire: 0 });
      revalidateTag("api-sources", { expire: 0 });
    }
    const notifications = getIndexNowConfig()
      ? await flushNotifications(store, notifyIndexNow)
      : null;
    const videos = await syncVideoMetadata(sources).catch(() => ({
      error: "video_sync_failed",
    }));
    const retry =
      failed > 0 || notifications?.retry || (videos && "error" in videos);
    return Response.json(
      { sources: feeds.length, changed, failed, notifications, videos },
      { status: retry ? 503 : 200 },
    );
  } catch {
    return Response.json({ error: "catalog_sync_failed" }, { status: 503 });
  }
}

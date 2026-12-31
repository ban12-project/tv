import type { MacCMSAdapter } from "@/lib/adapters/mac-cms-adapter";
import type * as VideoDB from "@/lib/db/video-sitemap";
import { thumbnailHosts, verifyVideo } from "@/lib/video-sitemap";

type Store = Pick<typeof VideoDB, "dueVideos" | "saveVerifiedVideos">;
type Source = { id: string; adapter: Pick<MacCMSAdapter, "getCatalogDetails"> };

export async function syncVideoMetadata(
  store: Store,
  sources: Source[],
  retryRejected = false,
) {
  const hosts = thumbnailHosts();
  if (!hosts.length) return null;
  const deadline = performance.now() + 35_000;
  const due = await store.dueVideos(retryRejected);
  const adapters = new Map(sources.map(({ id, adapter }) => [id, adapter]));
  const rows: Parameters<Store["saveVerifiedVideos"]>[0] = [];
  let checked = 0;
  let errors = 0;
  let preserved = 0;

  // Never match by position. The source may reorder or omit requested IDs.
  batches: for (const [sourceId, titles] of Map.groupBy(
    due,
    (row) => row.sourceId,
  )) {
    if (!sourceId) continue;
    const adapter = adapters.get(sourceId);
    if (!adapter) continue;
    for (let i = 0; i < titles.length; i += 12) {
      if (performance.now() >= deadline) break batches;
      const batch = titles.slice(i, i + 12);
      const details = await adapter
        .getCatalogDetails(batch.map((row) => row.videoId))
        .catch(() => null);
      for (let j = 0; j < batch.length; j += 4) {
        if (performance.now() >= deadline) break batches;
        await Promise.all(
          batch
            .slice(j, j + 4)
            .map(async ({ videoId, title, previousCount }) => {
              checked++;
              const row = { sourceId, videoId, title, episodeCount: 0 };
              try {
                let video = details?.get(videoId);
                // Some providers cap a successful IDs response at one page.
                if (details && video === undefined && batch.length > 1)
                  video = (await adapter.getCatalogDetails([videoId])).get(
                    videoId,
                  );
                if (video === undefined)
                  throw new Error("Missing catalog details");
                const verified =
                  video &&
                  video.id === videoId &&
                  video.sourceId === sourceId &&
                  video.title.trim() === title
                    ? await verifyVideo(video, hosts)
                    : null;
                rows.push({ ...row, ...verified });
              } catch {
                errors++;
                // Do not erase verified data or renew its 14-day lifetime on a
                // network failure. New failures still take a turn at the back.
                if (previousCount) preserved++;
                else rows.push(row);
              }
            }),
        );
      }
    }
  }
  await store.saveVerifiedVideos(rows);
  return {
    checked,
    eligible: rows.filter((row) => row.episodeCount > 0).length,
    errors,
    preserved,
    deferred: due.length - checked,
  };
}

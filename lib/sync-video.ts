import "server-only";
import { dueVideos, saveVerifiedVideos } from "@/lib/db/video-sitemap";
import type { sourceProvider } from "@/lib/source-provider";
import { thumbnailHosts, verifyVideo } from "@/lib/video-sitemap";

export async function syncVideoMetadata(
  sources: Awaited<ReturnType<typeof sourceProvider.getAdapters>>,
) {
  const hosts = thumbnailHosts();
  if (!hosts.length) return null;
  const due = await dueVideos();
  const adapters = new Map(
    sources.map((source) => [source.id, source.adapter]),
  );
  const checked = [];
  let errors = 0;
  for (let i = 0; i < due.length; i += 4) {
    const rows = await Promise.all(
      due.slice(i, i + 4).map(async ({ sourceId, videoId, title }) => {
        if (!sourceId) return null;
        const row = { sourceId, videoId, title, episodeCount: 0 };
        try {
          const video = await adapters
            .get(sourceId)
            ?.getDetails(videoId, sourceId, AbortSignal.timeout(4000));
          if (!video || video.id !== videoId || video.title.trim() !== title) {
            errors++;
            return row;
          }
          const verified = await verifyVideo(video, hosts);
          return { ...row, ...verified };
        } catch {
          errors++;
          return row;
        }
      }),
    );
    for (const row of rows) if (row) checked.push(row);
  }
  await saveVerifiedVideos(checked);
  return {
    checked: checked.length,
    eligible: checked.filter((row) => row.episodeCount > 0).length,
    errors,
  };
}

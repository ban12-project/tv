import { i18n } from "@/i18n-config";
import type { MacCMSAdapter } from "@/lib/adapters/mac-cms-adapter";
import type { SelectRecommendation } from "@/lib/db/schema";

type Feed = { id: string; adapter: Pick<MacCMSAdapter, "getEpisodeCounts"> };
type Selection = Pick<SelectRecommendation, "sourceId" | "videoId">;

// An empty recommendation list must not fall back to uncurated CMS feeds.
export async function episodePaths(
  sources: Feed[],
  recommendations?: Selection[],
) {
  const selected = new Map<string, Set<string>>();
  for (const { sourceId, videoId } of recommendations ?? []) {
    if (!sourceId || !videoId || !/^[1-9]\d*$/.test(videoId)) continue;
    const ids = selected.get(sourceId) ?? new Set<string>();
    ids.add(videoId);
    selected.set(sourceId, ids);
  }

  const feeds = sources.filter(
    ({ id }) =>
      /^[\w-]+$/.test(id) &&
      (recommendations === undefined || selected.has(id)),
  );
  const results = await Promise.allSettled(
    feeds.map(({ adapter, id }) => adapter.getEpisodeCounts(selected.get(id))),
  );

  const paths = new Set<string>();
  // Reserve a home URL for each locale within the sitemap's 50,000 URL limit.
  const limit = Math.floor(50000 / i18n.locales.length) - 1;
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") continue;
    for (const { id, count } of result.value) {
      for (let ep = 1; ep <= count; ep++) {
        paths.add(`/watch/${feeds[index].id}/${id}/${ep}`);
        if (paths.size >= limit) return [...paths];
      }
    }
  }
  return [...paths];
}

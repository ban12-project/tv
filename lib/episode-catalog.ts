import type { MacCMSAdapter } from "@/lib/adapters/mac-cms-adapter";
import type { SelectRecommendation } from "@/lib/db/schema";

type Feed = { id: string; adapter: Pick<MacCMSAdapter, "getEpisodeCounts"> };
type Selection = Pick<SelectRecommendation, "sourceId" | "videoId">;

export function groupRecommendations(recommendations: Selection[]) {
  const selected = new Map<string, Set<string>>();
  for (const { sourceId, videoId } of recommendations) {
    if (!sourceId || !videoId || !/^[1-9]\d*$/.test(videoId)) continue;
    const ids = selected.get(sourceId) ?? new Set<string>();
    ids.add(videoId);
    selected.set(sourceId, ids);
  }

  return selected;
}

// An empty recommendation list must not fall back to uncurated CMS feeds.
export async function episodeCatalog(
  sources: Feed[],
  recommendations?: Selection[],
) {
  const selected = groupRecommendations(recommendations ?? []);
  const feeds = sources.filter(
    ({ id }) =>
      /^[\w-]+$/.test(id) &&
      (recommendations === undefined || selected.has(id)),
  );
  const results = await Promise.allSettled(
    feeds.map(({ adapter, id }) => adapter.getEpisodeCounts(selected.get(id))),
  );

  const catalog = new Map<
    string,
    { path: string; title: string; count: number }
  >();
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") continue;
    for (const { id, title, count } of result.value) {
      const path = `/watch/${feeds[index].id}/${id}`;
      catalog.set(path, { path, title, count });
    }
  }
  return [...catalog.values()];
}

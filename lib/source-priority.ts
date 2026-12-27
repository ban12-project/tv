import type { Video } from "./adapters/types";
import { getVideoUniqueKey } from "./adapters/util";

type Ranked = { sourceRank?: number };

export function bySourceRank(a: Ranked, b: Ranked) {
  return (
    (a.sourceRank ?? Number.MAX_SAFE_INTEGER) -
    (b.sourceRank ?? Number.MAX_SAFE_INTEGER)
  );
}

// Only known IDs are ranked. Preserve creation/configuration order for the rest.
export function rankSources<T extends { id: string }>(
  sources: readonly T[],
  preferred: string | undefined,
) {
  const order = new Map<string, number>();
  for (const value of preferred?.split(",") ?? []) {
    const id = value.trim();
    if (id && !order.has(id)) order.set(id, order.size + 1);
  }
  return sources
    .map((source) => ({ ...source, sourceRank: order.get(source.id) }))
    .sort(bySourceRank);
}

// Streams can arrive in any order. A later preferred copy can replace a
// fallback, but an empty episode list would lead straight to a 404.
export function mergeSearchResults(
  found: Map<string, Video>,
  videos: readonly Video[],
) {
  for (const video of videos) {
    if (!video.episodes?.length) continue;
    const key = getVideoUniqueKey(video);
    const current = found.get(key);
    if (!current || bySourceRank(video, current) < 0) found.set(key, video);
  }
  return found;
}

/**
 * Helper to calculate relevance score
 */
function getRelevanceScore(video: Video, query: string) {
  const title = video.title?.toLowerCase() || "";
  const q = query.toLowerCase().trim();

  if (title === q) return 100;
  if (title.startsWith(q)) return 80;
  if (title.includes(` ${q}`)) return 60; // Word boundary
  if (title.includes(q)) return 40;
  return 0;
}

/**
 * Re-sort based on relevance
 */
export function sortVideos(videos: Video[], query: string) {
  return videos.toSorted((a, b) => {
    const scoreA = getRelevanceScore(a, query);
    const scoreB = getRelevanceScore(b, query);
    if (scoreA !== scoreB) return scoreB - scoreA;
    return (
      Number.parseInt(b.year || "0", 10) - Number.parseInt(a.year || "0", 10) ||
      bySourceRank(a, b)
    );
  });
}

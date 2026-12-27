import "server-only";
import { cacheLife, cacheTag } from "next/cache";
import { connection } from "next/server";
import { getRecommendations } from "@/lib/actions/recommendations";
import { getRecentCatalogTitles } from "@/lib/db/public-catalog";
import { episodeCatalog } from "@/lib/episode-catalog";
import { hasDatabase, isAuthRequired } from "@/lib/features";
import { sourceProvider } from "@/lib/source-provider";

export async function getPublicCatalog() {
  await connection();
  if (isAuthRequired()) return null;
  // Keep the localized home pages available on a transient database failure.
  // Catch outside the cache so a failed lookup can be retried.
  try {
    return await cachedCatalog();
  } catch {
    console.error("Could not load the public episode catalog.");
    return [];
  }
}

async function cachedCatalog() {
  "use cache";
  cacheLife("hours");
  cacheTag("recommendations", "api-sources", "public-catalog");

  // The database may still be at the pre-catalog schema during rollout.
  const recent = hasDatabase()
    ? await getRecentCatalogTitles(20).catch(() => [])
    : [];
  if (recent.length) return recent;

  // DB deployments publish recommendations. A minimal public installation
  // has no recommendation system, so use the first page of each CMS feed.
  const [sources, recommendations] = await Promise.all([
    sourceProvider.getAdapters(),
    hasDatabase() ? getRecommendations(20) : undefined,
  ]);
  return episodeCatalog(sources, recommendations);
}

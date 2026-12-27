import "server-only";
import { cacheLife, cacheTag } from "next/cache";
import { connection } from "next/server";
import { getRecommendations } from "@/lib/actions/recommendations";
import { episodeCatalog } from "@/lib/episode-catalog";
import { hasDatabase, isAuthRequired } from "@/lib/features";
import { sourceProvider } from "@/lib/source-provider";

export async function getPublicCatalog() {
  await connection();
  if (isAuthRequired()) return null;
  return cachedCatalog();
}

async function cachedCatalog() {
  "use cache";
  cacheLife("hours");
  cacheTag("recommendations", "api-sources");

  // DB deployments publish recommendations. A minimal public installation
  // has no recommendation system, so use the first page of each CMS feed.
  const [sources, recommendations] = await Promise.all([
    sourceProvider.getAdapters(),
    hasDatabase() ? getRecommendations(20) : undefined,
  ]);
  return episodeCatalog(sources, recommendations);
}

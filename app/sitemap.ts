import type { MetadataRoute } from "next";
import { cacheLife, cacheTag } from "next/cache";
import { connection } from "next/server";
import { i18n } from "@/i18n-config";
import { getRecommendations } from "@/lib/actions/recommendations";
import { episodePaths } from "@/lib/episode-sitemap";
import { hasDatabase, isAuthRequired } from "@/lib/features";
import { absoluteUrl, localeAlternates } from "@/lib/seo";
import { sourceProvider } from "@/lib/source-provider";

async function publicEpisodePaths() {
  "use cache";
  cacheLife("hours");
  cacheTag("recommendations", "api-sources");

  // DB deployments publish recommendations. A minimal public installation
  // has no recommendation system, so use the first page of each CMS feed.
  const [sources, recommendations] = await Promise.all([
    sourceProvider.getAdapters(),
    hasDatabase() ? getRecommendations(20) : undefined,
  ]);
  return episodePaths(sources, recommendations);
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  await connection();
  if (isAuthRequired()) return [];

  const paths = await publicEpisodePaths();
  return ["", ...paths].flatMap((path) =>
    i18n.locales.map((lang): MetadataRoute.Sitemap[number] => ({
      url: absoluteUrl(`/${lang}${path}`),
      changeFrequency: path ? "weekly" : "daily",
      priority: path ? 0.7 : 1,
      alternates: { languages: localeAlternates(path) },
    })),
  );
}

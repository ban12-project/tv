import type { MetadataRoute } from "next";
import { i18n } from "@/i18n-config";
import { getPublicCatalog } from "@/lib/public-catalog";
import { absoluteUrl, localeAlternates } from "@/lib/seo";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const catalog = await getPublicCatalog();
  if (!catalog) return [];

  // Count both languages and reserve a home URL for each.
  const limit = Math.floor(50000 / i18n.locales.length);
  const paths = [""];
  for (const { path, count } of catalog) {
    for (let ep = 1; ep <= count && paths.length < limit; ep++) {
      paths.push(`${path}/${ep}`);
    }
  }

  return paths.flatMap((path) =>
    i18n.locales.map((lang): MetadataRoute.Sitemap[number] => ({
      url: absoluteUrl(`/${lang}${path}`),
      changeFrequency: path ? "weekly" : "daily",
      priority: path ? 0.7 : 1,
      alternates: { languages: localeAlternates(path) },
    })),
  );
}

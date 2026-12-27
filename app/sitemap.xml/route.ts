import { connection } from "next/server";
import { i18n } from "@/i18n-config";
import { sitemapIndex, sitemapUrls } from "@/lib/catalog-sitemap";
import { getCatalogShard, listCatalogShards } from "@/lib/db/public-catalog";
import { getAccessMode, hasDatabase } from "@/lib/features";
import { getPublicCatalog } from "@/lib/public-catalog";

function xml(body: string) {
  return new Response(body, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(request: Request) {
  await connection();
  if (getAccessMode() !== "public") return xml(sitemapUrls([]));

  const part = new URL(request.url).searchParams.get("part");
  const home = { path: "" };
  if (part === "home") return xml(sitemapUrls([home]));
  if (part !== null) {
    if (!hasDatabase() || !/^(0|[1-9]\d{0,5})$/.test(part))
      return new Response(null, { status: 404 });
    try {
      const entries = await getCatalogShard(Number(part));
      return entries.length
        ? xml(
            sitemapUrls(
              entries.flatMap((entry) =>
                entry.path.endsWith("/1")
                  ? [{ path: entry.path.slice(0, -2) }, entry]
                  : [entry],
              ),
            ),
          )
        : new Response(null, { status: 404 });
    } catch {
      // Do not report an existing shard as removed during a database outage.
      return new Response(null, {
        status: 503,
        headers: { "Retry-After": "300" },
      });
    }
  }

  if (hasDatabase()) {
    const shards = await listCatalogShards().catch(() => []);
    if (shards.length) return xml(sitemapIndex(shards));
  }

  // Preserve the existing sitemap until the first successful sync, including
  // installations without database tables or with only environment feeds.
  const paths = [home];
  const limit = Math.floor(50000 / i18n.locales.length);
  for (const { path, count } of (await getPublicCatalog()) ?? []) {
    if (paths.length >= limit) break;
    paths.push({ path });
    for (let ep = 1; ep <= count && paths.length < limit; ep++)
      paths.push({ path: `${path}/${ep}` });
  }
  return xml(sitemapUrls(paths));
}

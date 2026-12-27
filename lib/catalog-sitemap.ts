import { i18n } from "@/i18n-config";
import { absoluteUrl } from "@/lib/seo";

export const xmlHeader = '<?xml version="1.0" encoding="UTF-8"?>';
export const namespace = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"';

export function escapeXml(text: string) {
  return text
    .toWellFormed()
    .replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

type Location = { path: string; updatedAt?: Date | null };

function loc(path: string, date?: Date | null) {
  const lastmod = date ? `<lastmod>${date.toISOString()}</lastmod>` : "";
  return `<loc>${escapeXml(absoluteUrl(path))}</loc>${lastmod}`;
}

export function sitemapIndex(
  shards: { shard: number; updatedAt: Date | null }[],
) {
  const maps = [
    loc("/sitemap.xml?part=home"),
    ...shards.map(({ shard, updatedAt }) =>
      loc(`/sitemap.xml?part=${shard}`, updatedAt),
    ),
  ];
  if (maps.length > 50000) throw new Error("Too many sitemap parts");
  return `${xmlHeader}<sitemapindex ${namespace}>${maps.map((entry) => `<sitemap>${entry}</sitemap>`).join("")}</sitemapindex>`;
}

export function sitemapUrls(entries: Location[]) {
  const urls = entries.map(({ path, updatedAt }) => {
    const links = i18n.locales
      .map(
        (lang) =>
          `<xhtml:link rel="alternate" hreflang="${lang}" href="${escapeXml(absoluteUrl(`/${lang}${path}`))}"/>`,
      )
      .join("");
    return i18n.locales
      .map((lang) => `<url>${loc(`/${lang}${path}`, updatedAt)}${links}</url>`)
      .join("");
  });
  return `${xmlHeader}<urlset ${namespace} xmlns:xhtml="http://www.w3.org/1999/xhtml">${urls.join("")}</urlset>`;
}

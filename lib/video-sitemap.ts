import { isIP } from "node:net";
import type { Messages } from "@/get-dictionary";
import { i18n, type Locale } from "@/i18n-config";
import type { Video } from "@/lib/adapters/types";
import { escapeXml, namespace, xmlHeader } from "@/lib/catalog-sitemap";
import { getAccessMode } from "@/lib/features";
import { absoluteUrl, getPublicHostUrl } from "@/lib/seo";

// Only an operator can approve an origin. A CMS response cannot opt itself in.
export function thumbnailHosts() {
  const site = URL.parse(getPublicHostUrl());
  if (
    getAccessMode() !== "public" ||
    !site ||
    site.protocol !== "https:" ||
    !site.hostname.includes(".") ||
    isIP(site.hostname) ||
    site.href !== `${site.origin}/`
  )
    return [];
  return (process.env.VIDEO_SITEMAP_IMAGE_HOSTS ?? "")
    .toLowerCase()
    .split(",")
    .map((s) => s.trim())
    .filter(
      (host) =>
        /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) &&
        !isIP(host) &&
        !/[.](local|internal|localhost)$/.test(host) &&
        URL.parse(`https://${host}`)?.hostname === host,
    );
}

export function durationSeconds(value?: string) {
  const match = value?.trim().match(/^(\d{1,2}):([0-5]\d):([0-5]\d)$/);
  if (!match) return null;
  const seconds =
    Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return seconds > 0 && seconds <= 28800 ? seconds : null;
}

export async function verifyVideo(video: Video, hosts: string[]) {
  const thumb = URL.parse(video.image);
  const description = video.description?.trim();
  const episodes = video.episodes;
  if (
    !description ||
    description.includes("\0") ||
    !episodes?.length ||
    episodes.length > 2000 ||
    !episodes.every((ep) => {
      const url = URL.parse(
        ep.url.startsWith("//") ? `https:${ep.url}` : ep.url,
      );
      return (
        url?.protocol === "https:" &&
        url.hostname.includes(".") &&
        !isIP(url.hostname) &&
        !url.username &&
        !url.password &&
        /\.m3u8$/i.test(url.pathname)
      );
    }) ||
    !thumb ||
    thumb.protocol !== "https:" ||
    !hosts.includes(thumb.host) ||
    thumb.port ||
    thumb.username ||
    thumb.password ||
    thumb.search ||
    thumb.hash ||
    thumb.href.length > 1024
  )
    return null;
  const response = await fetch(thumb, {
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(3000),
  });
  await response.body?.cancel();
  if (
    response.status === 408 ||
    response.status === 429 ||
    response.status >= 500
  )
    throw new Error("Temporary thumbnail failure");
  if (
    response.status !== 200 ||
    response.headers.get("content-length") === "0" ||
    !/^image\/(?:png|jpeg|webp|avif|gif)(?:;|$)/i.test(
      response.headers.get("content-type") ?? "",
    ) ||
    /noindex/i.test(response.headers.get("x-robots-tag") ?? "")
  )
    return null;
  return {
    thumbnail: thumb.href,
    description: Array.from(description).slice(0, 2048).join(""),
    duration: episodes.length === 1 ? durationSeconds(video.duration) : null,
    episodeCount: episodes.length,
  };
}

export const VIDEO_SHARD_SIZE = 500;
export type VideoEntry = {
  path: string;
  title: string;
  description: string | null;
  thumbnail: string | null;
  episodeCount: number;
  duration: number | null;
};

export function videoIndex(shards: number[]) {
  if (shards.length > 50000) throw new Error("Too many video sitemap parts");
  const parts = shards.map((shard) => {
    const url = absoluteUrl(`/video-sitemap.xml?part=${shard}`);
    return `<sitemap><loc>${escapeXml(url)}</loc></sitemap>`;
  });
  return `${xmlHeader}<sitemapindex ${namespace}>${parts.join("")}</sitemapindex>`;
}

export function videoUrls(
  entries: VideoEntry[],
  messages: Record<Locale, Messages>,
) {
  const urls = entries.flatMap(
    ({ path, title, description, thumbnail, episodeCount, duration }) => {
      if (!thumbnail || !description) return [];
      const ep = path.slice(path.lastIndexOf("/") + 1);
      return i18n.locales.map((lang) => {
        const label = messages[lang].watch["episode-number"].replace(
          "{number}",
          ep,
        );
        const name = episodeCount > 1 ? `${title} · ${label}` : title;
        const page = absoluteUrl(`/${lang}${path}`);
        const player = absoluteUrl(
          `/${lang}${path.replace(/^\/watch\//, "/player/")}`,
        );
        return [
          `<url><loc>${escapeXml(page)}</loc><video:video>`,
          `<video:thumbnail_loc>${escapeXml(thumbnail)}</video:thumbnail_loc>`,
          `<video:title>${escapeXml(name)}</video:title>`,
          `<video:description>${escapeXml(description)}</video:description>`,
          `<video:player_loc>${escapeXml(player)}</video:player_loc>`,
          duration ? `<video:duration>${duration}</video:duration>` : "",
          "</video:video></url>",
        ].join("");
      });
    },
  );
  return `${xmlHeader}<urlset ${namespace} xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">${urls.join("")}</urlset>`;
}

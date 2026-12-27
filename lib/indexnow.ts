import { isIP } from "node:net";
import { i18n } from "@/i18n-config";
import { getAccessMode } from "@/lib/features";
import { getPublicHostUrl } from "@/lib/seo";

const episodePath = /^\/watch\/[\w-]+\/[1-9]\d*\/[1-9]\d*$/;
const maxUrls = 10_000;

export function getIndexNowConfig() {
  const key = process.env.INDEXNOW_KEY;
  if (
    getAccessMode() !== "public" ||
    !key ||
    key === process.env.CATALOG_SYNC_SECRET ||
    !/^[a-zA-Z0-9-]{8,128}$/.test(key)
  ) {
    return null;
  }

  // Use only the configured public origin, never a request's Host header.
  const site = URL.parse(getPublicHostUrl());
  if (
    !site ||
    site.protocol !== "https:" ||
    site.href !== `${site.origin}/` ||
    site.port ||
    !site.hostname.includes(".") ||
    isIP(site.hostname) ||
    /\.(localhost|local|internal)\.?$/.test(site.hostname)
  ) {
    return null;
  }

  return { key, host: site.hostname, origin: site.origin };
}

// Acknowledge one complete batch or leave the whole batch pending for retry.
export async function notifyIndexNow(paths: string[]): Promise<boolean> {
  const config = getIndexNowConfig();
  if (!config || paths.length === 0) return false;

  const unique = [...new Set(paths)];
  if (
    unique.length * i18n.locales.length > maxUrls ||
    !unique.every((path) => episodePath.test(path))
  ) {
    return false;
  }

  const { key, host, origin } = config;
  const titles = new Set(
    unique.map((path) => path.slice(0, path.lastIndexOf("/"))),
  );
  if ((unique.length + titles.size) * i18n.locales.length > maxUrls)
    return false;
  const urlList = [...unique, ...titles].flatMap((path) =>
    i18n.locales.map((lang) => `${origin}/${lang}${path}`),
  );
  try {
    const response = await fetch("https://www.bing.com/indexnow", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        host,
        key,
        keyLocation: `${origin}/indexnow-key.txt`,
        urlList,
      }),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    // 202 means received with key verification pending, not indexed.
    return response.status === 200 || response.status === 202;
  } catch {
    return false;
  }
}

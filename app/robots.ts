import type { MetadataRoute } from "next";
import { connection } from "next/server";
import { videoShards } from "@/lib/db/video-sitemap";
import { getAccessMode, hasDatabase } from "@/lib/features";
import { absoluteUrl, getPublicHostUrl } from "@/lib/seo";
import { thumbnailHosts } from "@/lib/video-sitemap";

export default async function robots(): Promise<MetadataRoute.Robots> {
  // The same image can run with public or private access.
  await connection();
  if (getAccessMode() !== "public") {
    return {
      rules: { userAgent: "*", disallow: "/" },
      host: getPublicHostUrl(),
    };
  }

  const hosts = thumbnailHosts();
  const sitemap = [absoluteUrl("/sitemap.xml")];
  if (
    hosts.length &&
    hasDatabase() &&
    (await videoShards(hosts).catch(() => [])).length
  )
    sitemap.push(absoluteUrl("/video-sitemap.xml"));
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: [
        "/api/",
        "/en/sign-in",
        "/en/sign-up",
        "/zh/sign-in",
        "/zh/sign-up",
        "/en/verify-cms",
        "/zh/verify-cms",
      ],
    },
    sitemap,
    host: getPublicHostUrl(),
  };
}

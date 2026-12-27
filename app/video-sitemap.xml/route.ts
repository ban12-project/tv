import { connection } from "next/server";
import { getDictionary } from "@/get-dictionary";
import { videoShard, videoShards } from "@/lib/db/video-sitemap";
import { hasDatabase } from "@/lib/features";
import {
  thumbnailHosts,
  VIDEO_SHARD_SIZE,
  videoIndex,
  videoUrls,
} from "@/lib/video-sitemap";

export async function GET(request: Request) {
  await connection();
  const hosts = thumbnailHosts();
  if (!hosts.length || !hasDatabase())
    return new Response(null, { status: 404 });
  const part = new URL(request.url).searchParams.get("part");
  const headers = {
    "Content-Type": "application/xml; charset=utf-8",
    "Cache-Control": "no-store",
  };
  try {
    if (part === null) {
      const shards = await videoShards(hosts);
      return shards.length
        ? new Response(videoIndex(shards), { headers })
        : new Response(null, { status: 404 });
    }
    if (
      !/^(0|[1-9]\d{0,6})$/.test(part) ||
      Number(part) * VIDEO_SHARD_SIZE >= 2147483647
    )
      return new Response(null, { status: 404 });
    const entries = await videoShard(Number(part), hosts);
    if (!entries.length) return new Response(null, { status: 404 });
    const [zh, en] = await Promise.all([
      getDictionary("zh"),
      getDictionary("en"),
    ]);
    return new Response(videoUrls(entries, { zh, en }), { headers });
  } catch {
    return new Response(null, {
      status: 503,
      headers: { "Retry-After": "300" },
    });
  }
}

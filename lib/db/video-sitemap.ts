import "server-only";
import { and, eq, gt, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import { VIDEO_SHARD_SIZE } from "@/lib/video-sitemap";
import { getDb } from "./client";
import { catalogEpisode as episode, catalogVideo as video } from "./schema";

const sameTitle = and(
  eq(episode.sourceId, video.sourceId),
  eq(episode.videoId, video.videoId),
);

// Never let old, rejected covers hold up newly released episodes. Operator
// retries can recheck rejected rows immediately after metadata corrections.
export async function dueVideos(retryRejected = false) {
  const changed = sql`exists (select 1 from public_catalog_episode as recent
    where recent.source_id=${episode.sourceId} and recent.video_id=${episode.videoId}
    and recent.updated_at > ${video.checkedAt})`;
  return getDb()
    .select({
      sourceId: episode.sourceId,
      videoId: episode.videoId,
      title: episode.title,
      previousCount: video.episodeCount,
    })
    .from(episode)
    .leftJoin(video, sameTitle)
    .where(
      and(
        episode.active,
        isNotNull(episode.sourceId),
        eq(episode.episode, 1),
        or(
          sql`${video.checkedAt} is null`,
          sql`${video.checkedAt} < now() - interval '7 days'`,
          and(
            eq(video.episodeCount, 0),
            retryRejected
              ? undefined
              : sql`${video.checkedAt}<now()-interval '1 day'`,
          ),
          changed,
        ),
      ),
    )
    .orderBy(
      sql`case when ${video.checkedAt} is null or ${changed} then 0 else 1 end`,
      sql`${video.checkedAt} asc nulls first`,
      episode.id,
    )
    .limit(200);
}

export async function saveVerifiedVideos(rows: (typeof video.$inferInsert)[]) {
  if (!rows.length) return;
  await getDb()
    .insert(video)
    .values(rows)
    .onConflictDoUpdate({
      target: [video.sourceId, video.videoId],
      set: {
        title: sql`excluded.title`,
        checkedAt: sql`now()`,
        episodeCount: sql`excluded.episode_count`,
        duration: sql`excluded.duration`,
        description: sql`excluded.description`,
        thumbnail: sql`excluded.thumbnail`,
      },
    });
}

function eligible(hosts: string[]) {
  return and(
    episode.active,
    eq(episode.title, video.title),
    lte(episode.episode, video.episodeCount),
    isNotNull(video.description),
    sql`${video.checkedAt}>now()-interval '14 days'`,
    inArray(sql`split_part(${video.thumbnail}, '/', 3)`, hosts),
  );
}

export async function videoShards(hosts: string[]) {
  const rows = await getDb()
    .select({ shard: sql<number>`(${episode.id}-1)/${VIDEO_SHARD_SIZE}::int` })
    .from(episode)
    .innerJoin(video, sameTitle)
    .where(eligible(hosts))
    .groupBy(sql`1`)
    .orderBy(sql`1`);
  return rows.map((row) => row.shard);
}

export async function videoShard(shard: number, hosts: string[]) {
  const after = shard * VIDEO_SHARD_SIZE;
  return getDb()
    .select({
      path: episode.path,
      title: video.title,
      episodeCount: video.episodeCount,
      description: video.description,
      thumbnail: video.thumbnail,
      duration: video.duration,
    })
    .from(episode)
    .innerJoin(video, sameTitle)
    .where(
      and(
        eligible(hosts),
        gt(episode.id, after),
        lte(episode.id, Math.min(2147483647, after + VIDEO_SHARD_SIZE)),
      ),
    )
    .orderBy(episode.id);
}

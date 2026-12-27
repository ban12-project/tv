import "server-only";
import { and, desc, eq, gt, isNotNull, lte, max, sql } from "drizzle-orm";
import {
  type CatalogVideo,
  catalogShardRange,
  normalizeCatalogPage,
  SHARD_SIZE,
} from "./catalog-page";
import { getDb } from "./client";
import { apiSource, catalogCursor, catalogEpisode as episode } from "./schema";

const visible = and(episode.active, isNotNull(episode.sourceId));
const fields = {
  id: episode.id,
  path: episode.path,
  title: episode.title,
  updatedAt: episode.updatedAt,
  active: episode.active,
  revision: episode.revision,
};
export type CatalogEntry = Pick<
  typeof episode.$inferSelect,
  keyof typeof fields
>;

export async function getCatalogPage(sourceId: string) {
  const [cursor] = await getDb()
    .select()
    .from(catalogCursor)
    .where(eq(catalogCursor.sourceId, sourceId));
  return cursor?.nextPage ?? 1;
}

export async function saveCatalogPage(
  sourceId: string,
  videos: readonly CatalogVideo[],
  nextPage?: number,
) {
  const items = normalizeCatalogPage(sourceId, videos, nextPage);
  // A valid, fully filtered page still advances the cursor, without writing titles.
  if (!items.length && nextPage === undefined) return 0;

  // One parameter per page, even for long series. Do not consume identity
  // values on repeated scans of unchanged episodes.
  const page = sql`jsonb_to_recordset(${JSON.stringify(items)}::jsonb)
    AS v(id text, title text, count int)`;
  const db = getDb();
  const upsert = db.execute(sql`
    INSERT INTO ${episode} AS old (source_id, video_id, episode, title, path, updated_at)
    SELECT ${sourceId}, v.id, n, v.title, link.path, statement_timestamp()
    FROM ${page}
    CROSS JOIN LATERAL generate_series(1, v.count) AS number(n)
    CROSS JOIN LATERAL (SELECT '/watch/' || ${sourceId} || '/' || v.id || '/' || n AS path) AS link
    LEFT JOIN ${episode} AS existing ON existing.path = link.path
    WHERE existing.id IS NULL OR NOT existing.active OR existing.title <> v.title OR existing.source_id IS NULL
    ON CONFLICT (path) DO UPDATE SET
      source_id = excluded.source_id, title = excluded.title, active = true,
      updated_at = statement_timestamp(), pending = true, revision = old.revision + 1
  `);
  // Only an explicitly refreshed title with a positive count may retire rows.
  // Missing titles can simply have moved to a different CMS page.
  const retire = db.execute(sql`
    UPDATE ${episode} AS e SET active = false, updated_at = statement_timestamp(),
      pending = true, revision = e.revision + 1
    FROM ${page}
    WHERE e.source_id = ${sourceId} AND e.video_id = v.id
      AND e.active AND e.episode > v.count
  `);
  // Neon HTTP executes a batch as a single transaction. Serialize writers
  // per source and only advance the cursor when the whole page commits.
  const lock = db
    .select({ id: apiSource.id })
    .from(apiSource)
    .where(eq(apiSource.id, sourceId))
    .for("update");
  const cursor =
    nextPage === undefined
      ? []
      : [
          db
            .insert(catalogCursor)
            .values({ sourceId, nextPage })
            .onConflictDoUpdate({
              target: catalogCursor.sourceId,
              set: { nextPage },
            }),
        ];
  const [, changed, removed] = await db.batch([
    lock,
    upsert,
    retire,
    ...cursor,
  ]);
  return changed.rowCount + removed.rowCount;
}

export async function listCatalogShards() {
  // Include tombstones in the modification time while a shard still has URLs.
  return getDb()
    .select({
      shard: sql<number>`(${episode.id} - 1) / ${SHARD_SIZE}::int`,
      updatedAt: max(episode.updatedAt).mapWith(episode.updatedAt),
    })
    .from(episode)
    .groupBy(sql`1`)
    .having(sql`bool_or(${visible})`)
    .orderBy(sql`1`);
}

export async function getCatalogShard(shard: number): Promise<CatalogEntry[]> {
  const range = catalogShardRange(shard);
  if (!range) return [];
  return getDb()
    .select(fields)
    .from(episode)
    .where(
      and(visible, gt(episode.id, range.after), lte(episode.id, range.through)),
    )
    .orderBy(episode.id);
}

export async function getRecentCatalogTitles(limit: number) {
  return getDb()
    .select({
      path: sql<string>`'/watch/' || ${episode.sourceId} || '/' || ${episode.videoId}`,
      title: episode.title,
      count: max(episode.episode).mapWith(Number),
    })
    .from(episode)
    .where(visible)
    .groupBy(episode.sourceId, episode.videoId, episode.title)
    .orderBy(desc(max(episode.updatedAt)), episode.sourceId, episode.videoId)
    .limit(limit);
}

export async function getPendingCatalogEntries(
  limit: number,
): Promise<CatalogEntry[]> {
  return getDb()
    .select(fields)
    .from(episode)
    .where(eq(episode.pending, true))
    .orderBy(episode.updatedAt, episode.id)
    .limit(limit);
}

export async function acknowledgeCatalogEntries(
  entries: readonly Pick<CatalogEntry, "id" | "revision">[],
) {
  if (!entries.length) return 0;
  // An update while IndexNow is in flight belongs to the next submission.
  const versions = entries.map(({ id, revision }) => ({ id, revision }));
  const result = await getDb().execute(sql`
    UPDATE ${episode} AS e SET pending = false
    FROM jsonb_to_recordset(${JSON.stringify(versions)}::jsonb) AS ack(id int, revision int)
    WHERE e.pending AND e.id = ack.id AND e.revision = ack.revision
  `);
  return result.rowCount;
}

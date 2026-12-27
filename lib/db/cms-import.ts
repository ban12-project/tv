import "server-only";

import { sql } from "drizzle-orm";
import type { SourceInsert } from "@/lib/cms-discovery/auto-import";
import { getDb } from "./client";
import { apiSource } from "./schema";

export async function readSourceUrls() {
  const rows = await getDb().select({ url: apiSource.url }).from(apiSource);
  return rows.map(({ url }) => url);
}

export async function insertDiscoveredSources(
  rows: SourceInsert[],
  snapshot: string[],
) {
  if (!rows.length) return [];
  const db = getDb();
  // All network work is finished before this short transaction. Serialize
  // writers, then compare the freshly locked list with the one we checked.
  const [, result] = await db.batch([
    db.execute(sql`LOCK TABLE ${apiSource} IN SHARE ROW EXCLUSIVE MODE NOWAIT`),
    db.execute<{ url: string }>(sql`
      WITH expected AS (
        SELECT jsonb_array_elements_text(${JSON.stringify(snapshot)}::jsonb) AS url
      )
      INSERT INTO ${apiSource} (id, name, url, type)
      SELECT item.id, item.name, item.url, 'json'
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS item(id text, name text, url text)
      WHERE (SELECT count(*) FROM ${apiSource}) = (SELECT count(*) FROM expected)
      AND NOT EXISTS (SELECT url FROM ${apiSource} EXCEPT ALL SELECT url FROM expected)
      AND NOT EXISTS (
        SELECT 1 FROM ${apiSource} current_source
        WHERE lower(split_part(current_source.url, '/', 3)) = lower(split_part(item.url, '/', 3))
      )
      RETURNING url
    `),
  ]);
  return result.rows.map((row) => row.url);
}

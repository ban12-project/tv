import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { apiSource } from "./schema";

// A path survives source removal long enough to notify search engines.
// Neither the CMS endpoint nor the media URL belongs in this table.
export const catalogEpisode = pgTable(
  "public_catalog_episode",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    path: text("path").notNull().unique(),
    sourceId: text("source_id").references(() => apiSource.id, {
      onDelete: "set null",
    }),
    videoId: text("video_id").notNull(),
    episode: integer("episode").notNull(),
    title: text("title").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 })
      .notNull()
      .defaultNow(),
    revision: integer("revision").notNull().default(1),
    active: boolean("active").notNull().default(true),
    pending: boolean("pending").notNull().default(true),
  },
  (t) => [
    index("catalog_video_idx").on(t.sourceId, t.videoId, t.episode),
    index("catalog_pending_idx").on(t.updatedAt, t.id).where(sql`${t.pending}`),
  ],
);

export const catalogCursor = pgTable("public_catalog_cursor", {
  sourceId: text("source_id")
    .primaryKey()
    .references(() => apiSource.id, { onDelete: "cascade" }),
  nextPage: integer("next_page").notNull(),
});

// One verified poster and synopsis per title, never a stream or CMS URL.
export const catalogVideo = pgTable(
  "public_catalog_video",
  {
    sourceId: text("source_id")
      .notNull()
      .references(() => apiSource.id, { onDelete: "cascade" }),
    videoId: text("video_id").notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    title: text("title").notNull(),
    episodeCount: integer("episode_count").notNull(),
    thumbnail: text("thumbnail"),
    description: text("description"),
    duration: integer("duration"),
  },
  (t) => [primaryKey({ columns: [t.sourceId, t.videoId] })],
);

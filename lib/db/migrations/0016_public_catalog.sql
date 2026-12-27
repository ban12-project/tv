CREATE TABLE "public_catalog_cursor" (
	"source_id" text PRIMARY KEY NOT NULL,
	"next_page" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "public_catalog_episode" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "public_catalog_episode_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"path" text NOT NULL,
	"source_id" text,
	"video_id" text NOT NULL,
	"episode" integer NOT NULL,
	"title" text NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"pending" boolean DEFAULT true NOT NULL,
	CONSTRAINT "public_catalog_episode_path_unique" UNIQUE("path")
);
--> statement-breakpoint
ALTER TABLE "public_catalog_cursor" ADD CONSTRAINT "public_catalog_cursor_source_id_api_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."api_source"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "public_catalog_episode" ADD CONSTRAINT "public_catalog_episode_source_id_api_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."api_source"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "catalog_video_idx" ON "public_catalog_episode" USING btree ("source_id","video_id","episode");--> statement-breakpoint
CREATE INDEX "catalog_pending_idx" ON "public_catalog_episode" USING btree ("updated_at","id") WHERE "public_catalog_episode"."pending";
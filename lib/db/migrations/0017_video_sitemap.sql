CREATE TABLE "public_catalog_video" (
	"source_id" text NOT NULL,
	"video_id" text NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"title" text NOT NULL,
	"episode_count" integer NOT NULL,
	"thumbnail" text,
	"description" text,
	"duration" integer,
	CONSTRAINT "public_catalog_video_source_id_video_id_pk" PRIMARY KEY("source_id","video_id")
);
--> statement-breakpoint
ALTER TABLE "public_catalog_video" ADD CONSTRAINT "public_catalog_video_source_id_api_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."api_source"("id") ON DELETE cascade ON UPDATE no action;
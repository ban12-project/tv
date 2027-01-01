import { Film, Play } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { CMSImage } from "@/components/cms-image";
import { buttonVariants } from "@/components/ui/button";
import { getDictionary } from "@/get-dictionary";
import type { Locale } from "@/i18n-config";
import { getAccessMode } from "@/lib/features";
import { posterPath } from "@/lib/poster";
import {
  absoluteUrl,
  getPublicHostUrl,
  JsonLdScript,
  localeAlternates,
} from "@/lib/seo";
import { getTitle } from "@/lib/title";

type Props = {
  params: Promise<{ lang: Locale; sourceId: string; id: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { lang, sourceId, id } = await params;
  const video = await getTitle(sourceId, id);
  const path = `/watch/${sourceId}/${id}`;
  const title = [video.title, video.year].filter(Boolean).join(" · ");
  const description = video.description || video.blurb;
  const poster = posterPath(video.image);
  return {
    metadataBase: new URL(getPublicHostUrl()),
    title,
    description,
    robots:
      getAccessMode() === "private"
        ? { index: false, follow: false }
        : undefined,
    alternates: {
      canonical: `/${lang}${path}`,
      languages: localeAlternates(path),
    },
    openGraph: {
      // This page lists episodes. Only the watch URLs host a player.
      type: "website",
      title,
      description,
      url: absoluteUrl(`/${lang}${path}`),
      images: poster ? [absoluteUrl(poster)] : undefined,
    },
  };
}

export default async function TitlePage({ params }: Props) {
  const { lang, sourceId, id } = await params;
  const [video, dict] = await Promise.all([
    getTitle(sourceId, id),
    getDictionary(lang),
  ]);
  const path = `/watch/${sourceId}/${id}`;
  const url = absoluteUrl(`/${lang}${path}`);
  const isSeries = video.type === "tv";
  const cast = [
    ...new Set(video.cast?.map((name) => name.trim()).filter(Boolean)),
  ];
  const description = video.description || video.blurb;
  const count = video.episodes.length;
  const label = (number: number) =>
    dict.watch["episode-number"].replace("{number}", String(number));
  const image = posterPath(video.image);
  return (
    <main className="mx-auto w-full max-w-5xl px-5 py-8 sm:px-8 sm:py-14">
      <JsonLdScript
        data={{
          "@context": "https://schema.org",
          "@type": isSeries ? "TVSeries" : "Movie",
          "@id": url + (isSeries ? "#series" : "#movie"),
          url,
          name: video.title,
          description,
          image: image ? absoluteUrl(image) : undefined,
          datePublished: video.releaseDate || video.year || undefined,
          genre: video.genre,
          actor: cast.map((name) => ({ "@type": "Person", name })),
          director: video.director
            ? { "@type": "Person", name: video.director }
            : undefined,
          numberOfEpisodes: isSeries ? count : undefined,
        }}
      />
      <article className="grid grid-cols-[minmax(0,32%)_1fr] items-start gap-x-5 gap-y-6 sm:grid-cols-[15rem_1fr] sm:gap-x-10">
        <div className="relative aspect-2/3 overflow-hidden rounded-xl bg-muted shadow-lg sm:row-span-2">
          {image ? (
            <CMSImage
              src={image}
              alt={video.title}
              fill
              sizes="(min-width:640px) 240px, 32vw"
              className="object-cover"
            />
          ) : (
            <Film className="absolute inset-0 m-auto text-muted-foreground" />
          )}
        </div>
        <div className="min-w-0 space-y-4 self-center sm:self-end">
          <p className="flex flex-wrap gap-x-3 text-sm font-medium text-muted-foreground">
            {[video.year, ...video.genre].filter(Boolean).map((value) => (
              <span key={value}>{value}</span>
            ))}
          </p>
          <h1 className="typography-heading text-balance wrap-anywhere text-2xl font-bold tracking-tight sm:text-5xl">
            {video.title}
          </h1>
          <Link
            prefetch={false}
            href={`/${lang}${path}/1`}
            className={buttonVariants({ size: "lg" })}
          >
            <Play fill="currentColor" />
            {count > 1 ? dict.watch["start-series"] : dict.watch["play-title"]}
          </Link>
        </div>
        <div className="col-span-full min-w-0 space-y-5 sm:col-span-1">
          {description && (
            <p className="whitespace-pre-line wrap-anywhere text-pretty leading-relaxed">
              {description}
            </p>
          )}
          <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 text-sm leading-6">
            {video.director && (
              <>
                <dt className="text-muted-foreground">{dict.watch.director}</dt>
                <dd className="wrap-anywhere">{video.director}</dd>
              </>
            )}
            {!!cast.length && (
              <>
                <dt className="text-muted-foreground">{dict.watch.cast}</dt>
                <dd className="wrap-anywhere">{cast.join(" · ")}</dd>
              </>
            )}
          </dl>
        </div>
      </article>
      {count > 1 && (
        <nav
          aria-labelledby="episodes"
          className="mt-10 space-y-5 border-t pt-7"
        >
          <h2 id="episodes" className="text-xl font-semibold">
            {dict.watch["all-episodes"]}{" "}
            <span className="ml-2 text-base font-normal tabular-nums text-muted-foreground">
              {count}
            </span>
          </h2>
          <ol className="grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-2">
            {video.episodes.map((_, index) => (
              <li key={label(index + 1)}>
                <Link
                  prefetch={false}
                  href={`/${lang}${path}/${index + 1}`}
                  className={buttonVariants({
                    variant: "secondary",
                    className: "w-full tabular-nums",
                  })}
                >
                  {label(index + 1)}
                </Link>
              </li>
            ))}
          </ol>
        </nav>
      )}
    </main>
  );
}

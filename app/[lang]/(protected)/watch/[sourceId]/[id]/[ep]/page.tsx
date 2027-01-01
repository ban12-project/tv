import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { type ComponentProps, Suspense, ViewTransition } from "react";
import { RecommendationDialog } from "@/components/recommendation-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import WatchClient from "@/components/watch-client";
import { getDictionary, type Messages } from "@/get-dictionary";
import type { Locale } from "@/i18n-config";
import {
  fetchVideoDetails,
  getContentProfile,
  getEpisodeLayoutMetadata,
} from "@/lib/actions/content";
import {
  checkIsRecommended,
  getRecommendedVideoTitle,
} from "@/lib/actions/recommendations";
import type { ContentProfile, Episode, Video } from "@/lib/adapters/types";
import { getCurrentSession } from "@/lib/auth-utils";
import {
  inferContentProfile,
  mergeContentProfiles,
} from "@/lib/content-profile";
import { getAccessMode, hasCmsAdmin } from "@/lib/features";
import { posterUrl } from "@/lib/poster";
import {
  absoluteUrl,
  getPublicHostUrl,
  JsonLdScript,
  localeAlternates,
} from "@/lib/seo";
import { MissingApiSourcesError } from "@/lib/source-provider";

type Props = Readonly<{
  params: Promise<{
    lang: Locale;
    sourceId: string;
    id: string;
    ep: string;
  }>;
}>;

function episodeMetadata(video: Video, ep: string, dictionary: Messages) {
  const count = video.episodes?.length ?? 0;
  if (!/^[1-9]\d*$/.test(ep) || Number(ep) > count) notFound();

  const description = video.description || dictionary["root-description"];
  if (count === 1) return { title: video.title, description };

  const label = dictionary.watch["episode-number"].replace("{number}", ep);
  const title = `${video.title} · ${label}`;
  return { title, description: `${title} — ${description}` };
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { lang, sourceId, id, ep } = await params;
  const decodedSourceId = decodeURIComponent(sourceId);
  const dictionary = await getDictionary(lang);
  const video = await fetchVideoDetails(id, decodedSourceId).catch((error) => {
    if (error instanceof MissingApiSourcesError) return null;
    throw error;
  });

  // A removed source may fall back to another provider with the same ID.
  if (!video || video.sourceId !== decodedSourceId || video.id !== id) {
    return {
      metadataBase: new URL(getPublicHostUrl()),
      robots: { index: false },
      alternates: null,
      title: dictionary["brand-name"],
      description: dictionary["root-description"],
    };
  }

  const path = `/watch/${sourceId}/${id}/${ep}`;
  const { title, description } = episodeMetadata(video, ep, dictionary);
  const poster = posterUrl(video.image);
  const images = poster ? [absoluteUrl(poster)] : undefined;
  const openGraphType =
    video.type === "movie" ? "video.movie" : "video.tv_show";

  return {
    metadataBase: new URL(getPublicHostUrl()),
    title,
    description,
    alternates: {
      canonical: `/${lang}${path}`,
      languages: localeAlternates(path),
    },
    openGraph: {
      type: openGraphType,
      url: absoluteUrl(`/${lang}${path}`),
      siteName: dictionary["brand-name"],
      title,
      description,
      images,
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images,
    },
  };
}

export default async function WatchPage({ params }: Props) {
  const { lang, sourceId, id, ep } = await params;

  // Clean sourceId if needed (decoder?) - usually Next.js handles decoding
  const decodedSourceId = decodeURIComponent(sourceId);
  const dictionaryPromise = getDictionary(lang);

  let dictionary: Awaited<ReturnType<typeof getDictionary>>;
  let video: Awaited<ReturnType<typeof fetchVideoDetails>>;
  let initialLayoutMetadata: Awaited<
    ReturnType<typeof getEpisodeLayoutMetadata>
  >;
  let cachedContentProfile: Awaited<ReturnType<typeof getContentProfile>>;

  try {
    [dictionary, video, initialLayoutMetadata, cachedContentProfile] =
      await Promise.all([
        dictionaryPromise,
        fetchVideoDetails(id, decodedSourceId),
        getEpisodeLayoutMetadata({
          sourceId: decodedSourceId,
          videoId: id,
        }),
        getContentProfile({
          sourceId: decodedSourceId,
          videoId: id,
        }),
      ]);
  } catch (error) {
    if (error instanceof MissingApiSourcesError) {
      if (hasCmsAdmin()) {
        redirect(`/${lang}/verify-cms`);
      }
      notFound();
    }
    throw error;
  }

  if (!video) {
    const title = await getRecommendedVideoTitle(decodedSourceId, id);
    if (title) {
      redirect(`/${lang}?q=${encodeURIComponent(title)}`);
    }
    notFound();
  }

  const initialAspectRatio = initialLayoutMetadata?.aspectRatio ?? null;
  const initialContentProfile = mergeContentProfiles(
    cachedContentProfile,
    inferContentProfile(video, { aspectRatio: initialAspectRatio }),
  );

  const { title, description } = episodeMetadata(video, ep, dictionary);

  // Matches are now fetched client-side in WatchClient via streaming
  const sourceGroups: {
    name: string;
    sourceId: string;
    sourceRank?: number;
    videoId: string;
    episodes: Episode[];
    contentProfile?: ContentProfile;
  }[] = [];

  // Add current video as first source
  sourceGroups.push({
    name: video.sourceName,
    sourceId: decodedSourceId,
    sourceRank: video.sourceRank,
    videoId: id,
    episodes: video.episodes || [],
    contentProfile: initialContentProfile,
  });

  const path = `/watch/${sourceId}/${id}/${ep}`;
  const pageUrl = absoluteUrl(`/${lang}${path}`);
  const isSeries = video.type === "tv";
  const titlePath = `/watch/${sourceId}/${id}`;
  const titleUrl = absoluteUrl(`/${lang}${titlePath}`);
  const seriesId = `${titleUrl}#series`;
  const poster = posterUrl(video.image);
  const playerUrl =
    getAccessMode() === "public" &&
    video.sourceId === decodedSourceId &&
    video.id === id &&
    poster
      ? absoluteUrl(`/${lang}/player/${sourceId}/${id}/${ep}`)
      : null;

  return (
    <main className="space-y-8">
      {playerUrl && (
        <>
          <meta property="og:video" content={playerUrl} />
          <meta property="og:video:type" content="text/html" />
          <meta property="og:video:image" content={absoluteUrl(poster)} />
        </>
      )}
      <JsonLdScript
        data={{
          "@context": "https://schema.org",
          "@graph": [
            {
              "@type": "WebPage",
              "@id": `${pageUrl}#webpage`,
              url: pageUrl,
              name: title,
              description,
              inLanguage: lang,
              mainEntity: { "@id": `${pageUrl}#video` },
              isPartOf: { "@id": absoluteUrl("/#website") },
            },
            {
              "@type": "BreadcrumbList",
              "@id": `${pageUrl}#breadcrumb`,
              itemListElement: [
                {
                  "@type": "ListItem",
                  position: 1,
                  name: dictionary["brand-name"],
                  item: absoluteUrl(`/${lang}`),
                },
                {
                  "@type": "ListItem",
                  position: 2,
                  name: video.title,
                  item: titleUrl,
                },
                {
                  "@type": "ListItem",
                  position: 3,
                  name: title,
                  item: pageUrl,
                },
              ],
            },
            {
              "@type": isSeries ? "TVEpisode" : "Movie",
              "@id": `${pageUrl}#video`,
              url: pageUrl,
              name: title,
              description,
              ...(isSeries && {
                episodeNumber: Number(ep),
                partOfSeries: {
                  "@type": "TVSeries",
                  "@id": seriesId,
                  name: video.title,
                  url: titleUrl,
                  numberOfEpisodes: video.episodes?.length,
                },
              }),
              image: poster ? absoluteUrl(poster) : undefined,
              datePublished: video.releaseDate || video.year || undefined,
              genre: video.genre,
              director: video.director,
              actor: video.cast,
            },
          ],
        }}
      />
      <WatchClient
        video={{ ...video, image: poster }}
        sources={sourceGroups}
        dictionary={dictionary}
        initialEpisodeIndex={Number(ep) - 1}
        initialSourceId={decodedSourceId}
        initialAspectRatio={initialAspectRatio}
        initialContentProfile={initialContentProfile}
      />

      <section className="w-full max-w-7xl mx-auto px-2 sm:px-4 lg:px-6">
        <div className="w-full max-w-3xl space-y-6">
          <div className="flex items-end gap-4">
            <h1 className="typography-heading min-w-0 text-4xl md:text-6xl font-bold tracking-tight">
              {video.title}
            </h1>
            <ViewTransition>
              <Suspense fallback={<Skeleton className="h-4 w-4" />}>
                <Recommendation
                  video={{
                    title: video.title,
                    description: video.description,
                    image: video.image,
                    sourceId: decodedSourceId,
                    id: id,
                    ep: ep,
                  }}
                  dictionary={dictionary}
                  sourceId={decodedSourceId}
                  id={id}
                />
              </Suspense>
            </ViewTransition>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm md:text-base text-muted-foreground font-medium tabular-nums">
            <Link
              href={`/${lang}${titlePath}`}
              prefetch={false}
              className="font-semibold text-primary hover:underline"
            >
              {dictionary.watch["title-details"]}
            </Link>
            {video.year && <span>{video.year}</span>}
            <span>•</span>
            <span>{video.genre.join(", ")}</span>
            {video.duration && (
              <>
                <span>•</span>
                <span>{video.duration}</span>
              </>
            )}
          </div>

          <p className="text-lg text-foreground/90 leading-8 text-pretty wrap-anywhere line-clamp-4">
            {video.description}
          </p>
        </div>
      </section>

      {/* Additional Details */}
      <section className="w-full max-w-7xl mx-auto px-2 sm:px-4 lg:px-6 pb-12">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-12">
          <div className="md:col-span-2 space-y-8">
            {/* Cast */}
            {video.cast && video.cast.length > 0 && (
              <>
                <h3 className="text-xl font-semibold mb-4 text-foreground/90">
                  {dictionary.watch.cast}
                </h3>
                <div className="flex flex-wrap gap-2 text-muted-foreground">
                  {video.cast.map((c) => (
                    <span
                      key={c}
                      className="bg-secondary px-3 py-1 rounded-full border border-border"
                    >
                      {c}
                    </span>
                  ))}
                </div>
              </>
            )}
          </div>

          <div className="space-y-6 text-sm text-muted-foreground">
            {video.director && (
              <div>
                <span className="block text-muted-foreground/60 mb-1">
                  {dictionary.watch.director}
                </span>
                <span className="text-foreground">{video.director}</span>
              </div>
            )}
            {video.releaseDate && (
              <div>
                <span className="block text-muted-foreground/60 mb-1">
                  {dictionary.watch.released}
                </span>
                <span className="text-foreground">{video.releaseDate}</span>
              </div>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}

async function Recommendation({
  video,
  dictionary,
  sourceId,
  id,
}: {
  video: ComponentProps<typeof RecommendationDialog>["video"];
  dictionary: Awaited<ReturnType<typeof getDictionary>>;
  sourceId: string;
  id: string;
}) {
  const session = await getCurrentSession().catch(() => null);
  if (!session || session.user.isAnonymous) return null;

  const isRecommended = await checkIsRecommended(sourceId, id);
  if (!isRecommended) {
    return (
      <RecommendationDialog
        video={video}
        dictionary={dictionary}
        isRecommended={Promise.resolve(false)}
      />
    );
  }

  return (
    <RecommendationDialog
      video={video}
      dictionary={dictionary}
      isRecommended={Promise.resolve(true)}
    />
  );
}

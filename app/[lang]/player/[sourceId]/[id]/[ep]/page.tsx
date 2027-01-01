import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import StandalonePlayer from "@/components/standalone-player";
import { getDictionary } from "@/get-dictionary";
import { i18n, type Locale } from "@/i18n-config";
import { getAccessMode } from "@/lib/features";
import { posterUrl } from "@/lib/poster";
import { getTitle } from "@/lib/title";

type Props = {
  params: Promise<{ lang: Locale; sourceId: string; id: string; ep: string }>;
};

export async function generateMetadata({ params }: Props) {
  const { lang, sourceId, id, ep } = await params;
  return {
    alternates: { canonical: `/${lang}/watch/${sourceId}/${id}/${ep}` },
  };
}

export default function PlayerPage(props: Props) {
  return (
    <Suspense fallback={null}>
      <Player {...props} />
    </Suspense>
  );
}

async function Player({ params }: Props) {
  await connection();
  const { lang, sourceId, id, ep } = await params;
  if (
    getAccessMode() !== "public" ||
    !i18n.locales.includes(lang) ||
    !/^[1-9]\d*$/.test(ep)
  )
    notFound();
  const video = await getTitle(sourceId, id);
  const episode = video.episodes[Number(ep) - 1];
  if (!episode) notFound();
  return (
    <StandalonePlayer
      videoUrl={episode.url}
      poster={posterUrl(video.image)}
      dictionary={await getDictionary(lang)}
    />
  );
}

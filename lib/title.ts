import "server-only";
import { cacheLife, cacheTag } from "next/cache";
import { notFound } from "next/navigation";
import { cache } from "react";
import { getCurrentSession } from "@/lib/auth-utils";
import { getAccessMode } from "@/lib/features";
import { sourceProvider } from "@/lib/source-provider";

// Never fall back to the same numeric ID from a different provider.
async function exactVideo(sourceId: string, id: string) {
  "use cache";
  cacheLife("hours");
  cacheTag("api-sources", `video-${id}-${sourceId}`);
  const adapter = await sourceProvider.getAdapter(sourceId);
  return adapter?.getDetails(id);
}

export const getTitle = cache(async (sourceId: string, id: string) => {
  if (!/^[\w-]+$/.test(sourceId) || !/^[1-9]\d{0,19}$/.test(id)) notFound();
  if (getAccessMode() === "private") {
    const session = await getCurrentSession();
    if (!session?.user || session.user.isAnonymous) notFound();
  }
  const video = await exactVideo(sourceId, id);
  if (
    !video ||
    video.sourceId !== sourceId ||
    video.id !== id ||
    !video.episodes?.length
  )
    notFound();
  return { ...video, episodes: video.episodes };
});

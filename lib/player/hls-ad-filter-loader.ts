import type {
  HlsConfig,
  Loader,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderContext,
  PlaylistLoaderContext,
} from "hls.js";
import { rewritePlaylistWithoutAdsInWorker } from "@/lib/player/ad-skip-worker-client";
import {
  type PlaylistRewriteResult,
  parseAdSkipRangesFromPlaylistText,
  type SkipRange,
  stripSkipRangesFromPlaylistText,
} from "@/lib/player/ad-tag-parser";

const PLOADER_PROBE_WINDOW_SECONDS = 120;
const PLOADER_PROBE_LOOKBACK_SECONDS = 15;
const PLOADER_MAX_PROBE_DURATION_MS = 1_800;

export interface AdFilteringPlaylistLoaderHooks {
  isAutoSkipEnabled: () => boolean;
  getPlaybackTime: () => number;
  onOriginalPlaylistLoaded: (playlistText: string, playlistUrl: string) => void;
  onPlaylistProcessed: (
    result: PlaylistRewriteResult,
    playlistUrl: string,
  ) => void;
}

function hasExternalAudioRenditionPlaylist(
  masterPlaylistText: string,
): boolean {
  const lines = masterPlaylistText.split(/\r\n|\r|\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("#EXT-X-MEDIA:")) continue;
    const upper = line.toUpperCase();
    if (upper.includes("TYPE=AUDIO") && upper.includes("URI=")) {
      return true;
    }
  }
  return false;
}

export function createAdFilteringPlaylistLoader(
  BaseLoader: new (config: HlsConfig) => Loader<LoaderContext>,
  hooks: AdFilteringPlaylistLoaderHooks,
): new (
  config: HlsConfig,
) => Loader<PlaylistLoaderContext> {
  let hasExternalAudioRenditions = false;
  let canonicalStrippedOriginalRanges: SkipRange[] | null = null;
  let canonicalHasUnprobedCandidates = false;

  return class AdFilteringPlaylistLoader
    implements Loader<PlaylistLoaderContext>
  {
    private readonly inner: Loader<LoaderContext>;
    private rewriteAbortController: AbortController | null = null;
    private disposed = false;

    constructor(config: HlsConfig) {
      this.inner = new BaseLoader(config);
    }

    get stats() {
      return this.inner.stats;
    }

    get context(): PlaylistLoaderContext | null {
      return this.inner.context as PlaylistLoaderContext | null;
    }

    getCacheAge() {
      return this.inner.getCacheAge?.() ?? null;
    }

    getResponseHeader(name: string) {
      return this.inner.getResponseHeader?.(name) ?? null;
    }

    abort() {
      this.disposed = true;
      this.rewriteAbortController?.abort();
      this.rewriteAbortController = null;
      this.inner.abort();
    }

    destroy() {
      this.disposed = true;
      this.rewriteAbortController?.abort();
      this.rewriteAbortController = null;
      this.inner.destroy();
    }

    load(
      context: PlaylistLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<PlaylistLoaderContext>,
    ) {
      this.disposed = false;
      this.rewriteAbortController?.abort();
      const abortController = new AbortController();
      this.rewriteAbortController = abortController;

      const wrappedCallbacks: LoaderCallbacks<LoaderContext> = {
        ...callbacks,
        onAbort: callbacks.onAbort
          ? (stats, ctx, networkDetails) =>
              callbacks.onAbort?.(
                stats,
                ctx as PlaylistLoaderContext,
                networkDetails,
              )
          : undefined,
        onError: (error, ctx, networkDetails, stats) =>
          callbacks.onError(
            error,
            ctx as PlaylistLoaderContext,
            networkDetails,
            stats,
          ),
        onProgress: callbacks.onProgress
          ? (stats, ctx, data, networkDetails) =>
              callbacks.onProgress?.(
                stats,
                ctx as PlaylistLoaderContext,
                data,
                networkDetails,
              )
          : undefined,
        onTimeout: (stats, ctx, networkDetails) =>
          callbacks.onTimeout(
            stats,
            ctx as PlaylistLoaderContext,
            networkDetails,
          ),
        onSuccess: (response, stats, ctx, networkDetails) => {
          if (this.disposed || abortController.signal.aborted) {
            return;
          }

          const playlistContext = ctx as PlaylistLoaderContext;
          if (typeof response.data !== "string") {
            callbacks.onSuccess(
              response,
              stats,
              playlistContext,
              networkDetails,
            );
            return;
          }

          const rawText = response.data;
          const isManifest = playlistContext.type === "manifest";
          const isLevel = playlistContext.type === "level";

          if (!isManifest && !isLevel) {
            callbacks.onSuccess(
              response,
              stats,
              playlistContext,
              networkDetails,
            );
            return;
          }

          if (isManifest && rawText.includes("#EXT-X-STREAM-INF")) {
            hasExternalAudioRenditions =
              hasExternalAudioRenditionPlaylist(rawText);
            callbacks.onSuccess(
              response,
              stats,
              playlistContext,
              networkDetails,
            );
            return;
          }

          const isMediaPlaylist = isLevel || rawText.includes("#EXTINF");
          if (!isMediaPlaylist) {
            callbacks.onSuccess(
              response,
              stats,
              playlistContext,
              networkDetails,
            );
            return;
          }

          const playlistUrl = response.url || playlistContext.url;
          hooks.onOriginalPlaylistLoaded(rawText, playlistUrl);

          const canStrip =
            hooks.isAutoSkipEnabled() &&
            !hasExternalAudioRenditions &&
            rawText.includes("#EXT-X-ENDLIST");

          if (!canStrip) {
            callbacks.onSuccess(
              response,
              stats,
              playlistContext,
              networkDetails,
            );
            return;
          }

          // On subsequent ABR variant switches within the same playback session,
          // strip the canonical original ranges deterministically so all levels
          // share the exact same stripped timeline without re-probing.
          if (canonicalStrippedOriginalRanges !== null) {
            const syncRanges = parseAdSkipRangesFromPlaylistText(rawText, {
              playlistUrl,
              timelineStart: 0,
            });
            const merged = [...canonicalStrippedOriginalRanges, ...syncRanges];
            const stripped = stripSkipRangesFromPlaylistText(rawText, merged, {
              playlistUrl,
              timelineStart: 0,
            });
            const result: PlaylistRewriteResult = {
              ...stripped,
              rawRanges: merged,
              hasUnprobedCandidates: canonicalHasUnprobedCandidates,
            };
            hooks.onPlaylistProcessed(result, playlistUrl);
            callbacks.onSuccess(
              result.stripped
                ? { ...response, data: result.playlistText }
                : response,
              stats,
              playlistContext,
              networkDetails,
            );
            return;
          }

          void rewritePlaylistWithoutAdsInWorker(rawText, {
            playlistUrl,
            timelineStart: 0,
            playbackTime: hooks.getPlaybackTime(),
            enableMediaFingerprintProbe: true,
            probeWindowSeconds: PLOADER_PROBE_WINDOW_SECONDS,
            probeLookbackSeconds: PLOADER_PROBE_LOOKBACK_SECONDS,
            maxTotalProbeDurationMs: PLOADER_MAX_PROBE_DURATION_MS,
            stripAds: true,
            signal: abortController.signal,
          })
            .then((result) => {
              if (this.disposed || abortController.signal.aborted) {
                return;
              }
              canonicalStrippedOriginalRanges = result.strippedRanges.map(
                (range) => ({
                  start: range.originalStart,
                  end: range.originalEnd,
                }),
              );
              canonicalHasUnprobedCandidates = result.hasUnprobedCandidates;
              hooks.onPlaylistProcessed(result, playlistUrl);
              callbacks.onSuccess(
                result.stripped
                  ? { ...response, data: result.playlistText }
                  : response,
                stats,
                playlistContext,
                networkDetails,
              );
            })
            .catch((error: unknown) => {
              if (
                this.disposed ||
                abortController.signal.aborted ||
                (error instanceof DOMException && error.name === "AbortError")
              ) {
                return;
              }
              console.warn(
                "[hls-ad-filter-loader] Failed to rewrite playlist; using original:",
                error,
              );
              callbacks.onSuccess(
                response,
                stats,
                playlistContext,
                networkDetails,
              );
            });
        },
      };

      this.inner.load(context, config, wrappedCallbacks);
    }
  };
}

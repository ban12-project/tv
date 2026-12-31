"use client";

import IntlMessageFormat from "intl-messageformat";
import { Play, RotateCcw } from "lucide-react";
import * as React from "react";
import { toast } from "@/components/ui/toast";
import type { Messages } from "@/get-dictionary";
import type { ContentKind } from "@/lib/adapters/types";
import type {
  AdSkipDebugSnapshot,
  AdSkipRuntimeEvent,
} from "@/lib/player/ad-feedback";
import {
  parseManifestSkipRangesInWorker,
  parsePlaylistSkipRangesInWorker,
} from "@/lib/player/ad-skip-worker-client";
import {
  mapOriginalTimeToStrippedTime,
  mapStrippedTimeToOriginalTime,
  type PlaylistRewriteResult,
  parseAdSkipRangesFromPlaylistText,
  type StrippedAdSegmentRange,
  stripSkipRangesFromPlaylistText,
} from "@/lib/player/ad-tag-parser";
import { createAdFilteringPlaylistLoader } from "@/lib/player/hls-ad-filter-loader";
import { isRemotePlaybackActive } from "@/lib/player/remote-playback";
import {
  buildTimelineSampleIndex,
  cleanupTimelineSamples,
  type FragmentTimelineSample,
  getFragmentTimelineKey,
  getMediaBoundsFromFragment,
  getPlaylistBoundsFromFragment,
  type HlsFragmentLike,
  isFiniteNumber,
  mapSkipRangesToMediaTime,
  type TimelineMappedRange,
  type TimelineSampleIndex,
  upsertFragmentTimelineSample,
} from "@/lib/player/timeline-mapper";
import { cn, formatTime } from "@/lib/utils";

const SKIP_RANGE_REFRESH_INTERVAL_MS = 5_000;
const SKIP_RANGE_PRE_MUTE_SECONDS = 0.28;
const SKIP_RANGE_PRE_ROLL_SECONDS = 0.16;
const SKIP_END_EPSILON_SECONDS = 0.05;
const SKIP_PROBE_RECHECK_DISTANCE_SECONDS = 45;
const AD_MUTE_RESTORE_FALLBACK_MS = 1_500;
const NATIVE_INITIAL_SKIP_WAIT_MS = 250;
const AD_DEBUG_PLAYLIST_EXCERPT_LIMIT = 12_000;
const AD_DEBUG_PLAYLIST_CONTEXT_MARGIN = 3000;
const AD_DEBUG_RECENT_EVENT_LIMIT = 50;
const AD_DEBUG_TIMELINE_SAMPLE_LIMIT = 80;
const AD_DEBUG_PLAYLIST_MARKERS = [
  "#EXT-X-ASSET",
  "#EXT-X-CUE",
  "#EXT-X-DATERANGE",
  "#EXT-X-SPLICEPOINT-SCTE35",
  "CUE-IN",
  "CUE-OUT",
  "SCTE35",
];

type VideoFrameCallback = (now: number, metadata: unknown) => void;
type VideoWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: VideoFrameCallback) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};
type PlayerStatus =
  | "idle"
  | "loading"
  | "ready"
  | "autoplay-blocked"
  | "fatal-error"
  | "unsupported";

function findUnquotedComma(value: string, start: number) {
  let inQuote = false;
  let escaped = false;

  for (let index = start; index < value.length; index += 1) {
    const char = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === "\\") {
      escaped = true;
      continue;
    }

    if (char === '"') {
      inQuote = !inQuote;
      continue;
    }

    if (char === "," && !inQuote) {
      return index;
    }
  }

  return -1;
}

function findPlaylistTimeIndex(playlistText: string, currentTime: number) {
  if (!Number.isFinite(currentTime) || currentTime < 0) return null;

  let elapsed = 0;
  let currentLineStart = 0;
  let pendingDuration: number | null = null;
  let nextLineStart = 0;

  while (nextLineStart <= playlistText.length) {
    const lineStart = nextLineStart;
    const lineEnd = playlistText.indexOf("\n", lineStart);
    const normalizedLineEnd = lineEnd === -1 ? playlistText.length : lineEnd;
    nextLineStart = normalizedLineEnd + 1;

    const line = playlistText.slice(lineStart, normalizedLineEnd);
    if (line.startsWith("#EXTINF:")) {
      const durationEnd = findUnquotedComma(line, "#EXTINF:".length);
      const durationText = line.slice(
        "#EXTINF:".length,
        durationEnd === -1 ? undefined : durationEnd,
      );
      const duration = Number.parseFloat(durationText);
      pendingDuration = Number.isFinite(duration) ? duration : null;
    } else if (pendingDuration !== null && line && !line.startsWith("#")) {
      const nextElapsed = elapsed + pendingDuration;
      if (currentTime >= elapsed && currentTime <= nextElapsed) {
        return currentLineStart;
      }
      elapsed = nextElapsed;
      pendingDuration = null;
    }

    currentLineStart = nextLineStart;
    if (lineEnd === -1) break;
  }

  return null;
}

function getPlaylistDebugExcerpt(
  playlistText: string | undefined,
  currentTime: number,
) {
  if (!playlistText || playlistText.length <= AD_DEBUG_PLAYLIST_EXCERPT_LIMIT) {
    return playlistText;
  }

  let centerIndex = findPlaylistTimeIndex(playlistText, currentTime);
  if (centerIndex === null) {
    centerIndex =
      AD_DEBUG_PLAYLIST_MARKERS.map((marker) => playlistText.indexOf(marker))
        .filter((index) => index >= 0)
        .sort((a, b) => a - b)[0] ?? null;
  }

  if (centerIndex === null) {
    return playlistText.slice(0, AD_DEBUG_PLAYLIST_EXCERPT_LIMIT);
  }

  const start = Math.max(0, centerIndex - AD_DEBUG_PLAYLIST_CONTEXT_MARGIN);
  return playlistText.slice(start, start + AD_DEBUG_PLAYLIST_EXCERPT_LIMIT);
}

function mergeRawSkipRanges(
  existing: { start: number; end: number }[],
  incoming: { start: number; end: number }[],
) {
  const combined = [...existing, ...incoming]
    .filter((range) => range.end > range.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: { start: number; end: number }[] = [];

  for (const range of combined) {
    const last = merged[merged.length - 1];
    if (!last) {
      merged.push({ ...range });
      continue;
    }
    if (range.start <= last.end + SKIP_END_EPSILON_SECONDS) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }

  return merged;
}

function parseAspectRatio(value?: string | null) {
  if (!value) return null;

  const [rawWidth, rawHeight] = value
    .split("/")
    .map((part) => Number.parseFloat(part.trim()));
  if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight)) return null;
  if (rawWidth <= 0 || rawHeight <= 0) return null;

  return rawWidth / rawHeight;
}

interface VideoPlayerProps extends React.ComponentProps<"div"> {
  videoUrl: string;
  poster?: string;
  playbackReady?: boolean;
  layoutAspectRatio?: string | null;
  mediaAspectRatio?: string | null;
  autoPlay?: boolean;
  autoSkip?: boolean;
  hlsResourcePromise: Promise<typeof import("hls.js").default>;
  initialProgress?: number;
  onProgressSync?: (time: number, duration: number, isBeacon?: boolean) => void;
  onVideoMetadata?: (metadata: { width: number; height: number }) => void;
  playbackProfile?: ContentKind;
  nextVideoUrl?: string;
  onEndedAdvance?: () => void;
  onAdSkip?: (snapshot: AdSkipDebugSnapshot) => void;
  dictionary: Messages;
}

export default function VideoPlayer({
  videoUrl,
  poster,
  playbackReady = true,
  layoutAspectRatio,
  mediaAspectRatio,
  autoPlay = false,
  autoSkip = true,
  hlsResourcePromise,
  initialProgress = 0,
  onProgressSync,
  onVideoMetadata,
  playbackProfile = "standard",
  nextVideoUrl,
  onEndedAdvance,
  onAdSkip,
  dictionary,
  ...props
}: VideoPlayerProps) {
  // Suspend until hls.js is loaded
  const Hls = React.use(hlsResourcePromise);

  const videoRef = React.useRef<HTMLVideoElement>(null);
  const skipRangesRef = React.useRef<{ start: number; end: number }[]>([]);
  const strippedRangesRef = React.useRef<StrippedAdSegmentRange[]>([]);
  const reportedStrippedRangeKeysRef = React.useRef<Set<string>>(new Set());
  const hasUnprobedCandidatesRef = React.useRef<boolean>(true);
  const hlsSessionAutoSkipRef = React.useRef<boolean | null>(null);
  const hlsPlaylistReadyRef = React.useRef<boolean>(false);
  const pendingOriginalRestoreRef = React.useRef<number | null>(null);
  const useNativeRef = React.useRef<boolean>(false);
  const resumeOverrideRef = React.useRef<{
    time: number;
    originalTime: number;
    shouldPlay: boolean;
  } | null>(null);
  const adMuteGuardActiveRef = React.useRef<boolean>(false);
  const userMutedBeforeGuardRef = React.useRef<boolean>(false);
  const pendingInternalMuteEventsRef = React.useRef<number>(0);
  const lastInternalMutedValueRef = React.useRef<boolean | null>(null);
  const adMuteRestoreTimeoutRef = React.useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const adMuteSettleRafRef = React.useRef<number | null>(null);
  const timelineSamplesRef = React.useRef<Map<string, FragmentTimelineSample>>(
    new Map(),
  );
  const timelineSampleIndexRef = React.useRef<TimelineSampleIndex>([]);
  const mappedSkipRangesRef = React.useRef<TimelineMappedRange[]>([]);
  const hlsEventsRef = React.useRef<AdSkipRuntimeEvent[]>([]);
  const hlsErrorsRef = React.useRef<AdSkipRuntimeEvent[]>([]);
  const isSeekingRef = React.useRef<boolean>(false);
  const isAutoSkippingRef = React.useRef<boolean>(false);
  const lastProbedPlaybackTimeRef = React.useRef<number | null>(null);
  const latestPlaylistTextRef = React.useRef<string | undefined>(undefined);
  const latestPlaylistUrlRef = React.useRef<string | undefined>(undefined);
  const seekTimeoutRef = React.useRef<NodeJS.Timeout | null>(null);
  const wakeLockRef = React.useRef<WakeLockSentinel | null>(null);
  const lastSaveTimeRef = React.useRef<number>(0);
  const restoredProgressKeyRef = React.useRef<string | null>(null);
  const refreshSkipPlaybackRef = React.useRef<(() => void) | null>(null);
  const [playerStatus, setPlayerStatus] = React.useState<PlayerStatus>("idle");
  const [retryNonce, setRetryNonce] = React.useState(0);
  const containerRatio = parseAspectRatio(layoutAspectRatio) ?? 16 / 9;
  const mediaRatio = parseAspectRatio(mediaAspectRatio);
  const mediaBoxStyle = React.useMemo<React.CSSProperties>(() => {
    if (!mediaRatio) {
      return {
        height: "100%",
        width: "100%",
      };
    }

    if (mediaRatio > containerRatio) {
      return {
        height: `${(containerRatio / mediaRatio) * 100}%`,
        width: "100%",
      };
    }

    return {
      height: "100%",
      width: `${(mediaRatio / containerRatio) * 100}%`,
    };
  }, [containerRatio, mediaRatio]);

  const recordHlsEvent = React.useCallback(
    (name: string, details?: Record<string, unknown>) => {
      hlsEventsRef.current.push({
        at: new Date().toISOString(),
        details,
        name,
      });
      if (hlsEventsRef.current.length > AD_DEBUG_RECENT_EVENT_LIMIT) {
        hlsEventsRef.current.shift();
      }
    },
    [],
  );

  const recordHlsError = React.useCallback(
    (name: string, details?: Record<string, unknown>) => {
      hlsErrorsRef.current.push({
        at: new Date().toISOString(),
        details,
        name,
      });
      if (hlsErrorsRef.current.length > AD_DEBUG_RECENT_EVENT_LIMIT) {
        hlsErrorsRef.current.shift();
      }
    },
    [],
  );

  const getRecentTimelineSamples = React.useCallback(() => {
    return Array.from(timelineSamplesRef.current.values())
      .slice(-AD_DEBUG_TIMELINE_SAMPLE_LIMIT)
      .map((sample) => ({
        cc: sample.cc,
        key: sample.key,
        mediaEnd: sample.mediaEnd,
        mediaStart: sample.mediaStart,
        playlistEnd: sample.playlistEnd,
        playlistStart: sample.playlistStart,
      }));
  }, []);

  const clearAdMuteTimers = React.useCallback(() => {
    if (adMuteRestoreTimeoutRef.current !== null) {
      clearTimeout(adMuteRestoreTimeoutRef.current);
      adMuteRestoreTimeoutRef.current = null;
    }
    if (adMuteSettleRafRef.current !== null) {
      cancelAnimationFrame(adMuteSettleRafRef.current);
      adMuteSettleRafRef.current = null;
    }
  }, []);

  const setInternalVideoMuted = React.useCallback(
    (video: HTMLVideoElement, nextMuted: boolean) => {
      if (video.muted === nextMuted) return;
      pendingInternalMuteEventsRef.current += 1;
      lastInternalMutedValueRef.current = nextMuted;
      video.muted = nextMuted;
    },
    [],
  );

  const releaseAdMuteGuard = React.useCallback(
    (video: HTMLVideoElement | null) => {
      clearAdMuteTimers();
      if (!adMuteGuardActiveRef.current) return;
      adMuteGuardActiveRef.current = false;
      if (!video) return;

      setInternalVideoMuted(video, userMutedBeforeGuardRef.current);
    },
    [clearAdMuteTimers, setInternalVideoMuted],
  );

  const engageAdMuteGuard = React.useEffectEvent((video: HTMLVideoElement) => {
    if (!autoSkip || isRemotePlaybackActive(video)) return;

    if (adMuteSettleRafRef.current !== null) {
      cancelAnimationFrame(adMuteSettleRafRef.current);
      adMuteSettleRafRef.current = null;
    }

    if (!adMuteGuardActiveRef.current) {
      pendingInternalMuteEventsRef.current = 0;
      lastInternalMutedValueRef.current = null;
      userMutedBeforeGuardRef.current = video.muted;
      adMuteGuardActiveRef.current = true;
    }

    if (!video.muted && !userMutedBeforeGuardRef.current) {
      setInternalVideoMuted(video, true);
    }

    if (adMuteRestoreTimeoutRef.current !== null) {
      clearTimeout(adMuteRestoreTimeoutRef.current);
    }
    adMuteRestoreTimeoutRef.current = setTimeout(() => {
      adMuteRestoreTimeoutRef.current = null;
      releaseAdMuteGuard(videoRef.current);
    }, AD_MUTE_RESTORE_FALLBACK_MS);
  });

  const isTimeNearAnySkipRange = React.useCallback(
    (currentTime: number, duration: number) => {
      if (!Number.isFinite(currentTime)) return false;
      const mappedRanges = mappedSkipRangesRef.current;
      for (const range of mappedRanges) {
        const effectiveEnd =
          Number.isFinite(duration) && duration > 0
            ? Math.min(range.end, duration)
            : range.end;
        const muteStart = Math.max(
          0,
          range.start - SKIP_RANGE_PRE_MUTE_SECONDS,
        );
        if (
          currentTime >= muteStart &&
          currentTime < effectiveEnd - SKIP_END_EPSILON_SECONDS
        ) {
          return true;
        }
      }
      return false;
    },
    [],
  );

  const handleVolumeChange = React.useEffectEvent(() => {
    const video = videoRef.current;
    if (!video) return;
    if (pendingInternalMuteEventsRef.current > 0) {
      pendingInternalMuteEventsRef.current -= 1;
      if (video.muted === lastInternalMutedValueRef.current) {
        return;
      }
    }
    if (adMuteGuardActiveRef.current) {
      userMutedBeforeGuardRef.current = video.muted;
    }
  });

  // Stable event-handler refs via useEffectEvent (React 19).
  // These always call the latest closure without appearing in
  // dependency arrays, so effects never re-subscribe on change.
  const isAutoSkipEnabled = React.useEffectEvent(() => autoSkip);
  const getPlaybackSettings = React.useEffectEvent(() => ({
    autoPlay,
    initialProgress,
    playbackProfile,
  }));

  const getPersistedOriginalTimelineMetrics = React.useCallback(
    (rawTime: number, rawDuration: number) => {
      const strippedRanges = strippedRangesRef.current;
      if (strippedRanges.length === 0) {
        return { time: rawTime, duration: rawDuration };
      }

      const strippedTotalDuration = strippedRanges.reduce(
        (sum, range) => sum + range.duration,
        0,
      );
      const time = mapStrippedTimeToOriginalTime(rawTime, strippedRanges);
      const duration =
        Number.isFinite(rawDuration) && rawDuration > 0
          ? rawDuration + strippedTotalDuration
          : rawDuration;
      return { time, duration };
    },
    [],
  );

  const saveProgress = React.useEffectEvent(() => {
    const video = videoRef.current;
    if (!video || !onProgressSync) return;

    try {
      const rawTime = video.currentTime;
      const rawDuration = video.duration;
      if (!Number.isNaN(rawTime) && !Number.isNaN(rawDuration)) {
        const { time, duration } = getPersistedOriginalTimelineMetrics(
          rawTime,
          rawDuration,
        );
        onProgressSync(time, duration, false);
      }
    } catch (err) {
      console.warn("[VideoPlayer] Failed to save progress:", err);
    }
  });

  const reportCrossedStrippedRanges = React.useEffectEvent(
    (options?: { latestPlaylistText?: string; latestPlaylistUrl?: string }) => {
      const video = videoRef.current;
      if (
        !video ||
        !onAdSkip ||
        !autoSkip ||
        isRemotePlaybackActive(video) ||
        strippedRangesRef.current.length === 0
      ) {
        return;
      }

      const currentTime = video.currentTime;
      if (!Number.isFinite(currentTime)) return;
      if (video.paused && currentTime <= 0) return;

      const resolvedPlaylistText =
        options?.latestPlaylistText ?? latestPlaylistTextRef.current;
      const resolvedPlaylistUrl =
        options?.latestPlaylistUrl ?? latestPlaylistUrlRef.current;
      const strippedOriginalRanges = strippedRangesRef.current.map((range) => ({
        start: range.originalStart,
        end: range.originalEnd,
      }));

      for (const range of strippedRangesRef.current) {
        const key = `${range.originalStart}:${range.originalEnd}`;
        if (reportedStrippedRangeKeysRef.current.has(key)) continue;
        if (currentTime < Math.max(0, range.strippedCutTime - 0.1)) continue;

        reportedStrippedRangeKeysRef.current.add(key);
        onAdSkip({
          autoSkip,
          createdAt: new Date().toISOString(),
          duration: Number.isFinite(video.duration) ? video.duration : null,
          hlsErrors: hlsErrorsRef.current.slice(),
          hlsEvents: hlsEventsRef.current.slice(),
          latestPlaylistTextExcerpt: getPlaylistDebugExcerpt(
            resolvedPlaylistText,
            range.originalStart,
          ),
          latestPlaylistUrl: resolvedPlaylistUrl,
          mappedRange: {
            start: range.originalStart,
            end: range.originalEnd,
            calibrated: true,
          },
          mappedSkipRanges: [
            ...strippedOriginalRanges.map((item) => ({
              ...item,
              calibrated: true,
            })),
            ...mappedSkipRangesRef.current,
          ],
          pageUrl: window.location.href,
          paused: video.paused,
          playbackProfile,
          playbackRate: video.playbackRate,
          rawSkipRanges: [...strippedOriginalRanges, ...skipRangesRef.current],
          readyState: video.readyState,
          seek: {
            from: range.strippedCutTime,
            to: range.strippedCutTime,
          },
          timelineSamples: getRecentTimelineSamples(),
          userAgent:
            typeof navigator !== "undefined" ? navigator.userAgent : undefined,
          video: {
            currentSrc: video.currentSrc,
            height: video.videoHeight,
            src: video.src,
            width: video.videoWidth,
          },
          videoUrl,
        });
      }
    },
  );

  const performSkip = React.useEffectEvent(
    (options?: { latestPlaylistText?: string; latestPlaylistUrl?: string }) => {
      const video = videoRef.current;
      if (!video) return false;

      if (!autoSkip || isRemotePlaybackActive(video)) {
        releaseAdMuteGuard(video);
        return false;
      }

      reportCrossedStrippedRanges(options);

      const currentTime = video.currentTime;
      if (!Number.isFinite(currentTime)) return false;

      if (isSeekingRef.current) {
        if (
          !video.paused &&
          isTimeNearAnySkipRange(currentTime, video.duration)
        ) {
          engageAdMuteGuard(video);
        }
        return false;
      }

      const mappedRanges = mappedSkipRangesRef.current;
      let nearAnySkipRange = false;
      for (let index = 0; index < mappedRanges.length; index++) {
        const firstRange = mappedRanges[index];

        // Chain back-to-back or overlapping ad ranges into a single jump
        let targetEnd = firstRange.end;
        let calibrated = firstRange.calibrated;
        while (index + 1 < mappedRanges.length) {
          const nextRange = mappedRanges[index + 1];
          if (nextRange.start <= targetEnd + SKIP_RANGE_PRE_MUTE_SECONDS) {
            targetEnd = Math.max(targetEnd, nextRange.end);
            calibrated = calibrated && nextRange.calibrated;
            index += 1;
          } else {
            break;
          }
        }

        const effectiveEnd =
          Number.isFinite(video.duration) && video.duration > 0
            ? Math.min(targetEnd, video.duration)
            : targetEnd;

        if (currentTime >= effectiveEnd - SKIP_END_EPSILON_SECONDS) {
          continue;
        }

        const preMuteStart = Math.max(
          0,
          firstRange.start - SKIP_RANGE_PRE_MUTE_SECONDS,
        );
        if (!video.paused && currentTime >= preMuteStart) {
          nearAnySkipRange = true;
          engageAdMuteGuard(video);
        }

        const skipStart = video.paused
          ? firstRange.start
          : Math.max(0, firstRange.start - SKIP_RANGE_PRE_ROLL_SECONDS);
        if (currentTime < skipStart) continue;

        const mappedRange: TimelineMappedRange = {
          start: firstRange.start,
          end: targetEnd,
          calibrated,
        };
        console.log(
          `[VideoPlayer] Skipping ad range: ${mappedRange.start.toFixed(1)} - ${mappedRange.end.toFixed(1)}${
            mappedRange.calibrated ? " (calibrated)" : ""
          }`,
        );
        if (!video.paused) {
          engageAdMuteGuard(video);
        }
        isAutoSkippingRef.current = true;
        const nextTime = effectiveEnd;
        const resolvedPlaylistText =
          options?.latestPlaylistText ?? latestPlaylistTextRef.current;
        const resolvedPlaylistUrl =
          options?.latestPlaylistUrl ?? latestPlaylistUrlRef.current;
        onAdSkip?.({
          autoSkip,
          createdAt: new Date().toISOString(),
          duration: Number.isFinite(video.duration) ? video.duration : null,
          hlsErrors: hlsErrorsRef.current.slice(),
          hlsEvents: hlsEventsRef.current.slice(),
          latestPlaylistTextExcerpt: getPlaylistDebugExcerpt(
            resolvedPlaylistText,
            currentTime,
          ),
          latestPlaylistUrl: resolvedPlaylistUrl,
          mappedRange,
          mappedSkipRanges: mappedSkipRangesRef.current.slice(),
          pageUrl: window.location.href,
          paused: video.paused,
          playbackProfile,
          playbackRate: video.playbackRate,
          rawSkipRanges: skipRangesRef.current.slice(),
          readyState: video.readyState,
          seek: {
            from: currentTime,
            to: nextTime,
          },
          timelineSamples: getRecentTimelineSamples(),
          userAgent:
            typeof navigator !== "undefined" ? navigator.userAgent : undefined,
          video: {
            currentSrc: video.currentSrc,
            height: video.videoHeight,
            src: video.src,
            width: video.videoWidth,
          },
          videoUrl,
        });
        video.currentTime = nextTime;
        return true;
      }

      if (!nearAnySkipRange && adMuteGuardActiveRef.current && !video.seeking) {
        releaseAdMuteGuard(video);
      }

      return false;
    },
  );

  const applyOriginalProgressToVideo = React.useEffectEvent(
    (originalProgress: number) => {
      const video = videoRef.current;
      if (!video || isRemotePlaybackActive(video)) return;

      const activeTimelineProgress =
        strippedRangesRef.current.length > 0
          ? mapOriginalTimeToStrippedTime(
              originalProgress,
              strippedRangesRef.current,
            )
          : originalProgress;
      const targetProgress =
        Number.isFinite(video.duration) && video.duration > 1
          ? Math.min(activeTimelineProgress, video.duration - 1)
          : activeTimelineProgress;
      video.currentTime = targetProgress;
      performSkip();
    },
  );

  const handleSeeking = React.useEffectEvent(() => {
    const video = videoRef.current;
    // If this seek was triggered by our auto-skip, don't block
    if (isAutoSkippingRef.current) {
      isAutoSkippingRef.current = false;
      return;
    }

    isSeekingRef.current = true;
    if (
      video &&
      !video.paused &&
      autoSkip &&
      !isRemotePlaybackActive(video) &&
      isTimeNearAnySkipRange(video.currentTime, video.duration)
    ) {
      engageAdMuteGuard(video);
    }
    if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);

    seekTimeoutRef.current = setTimeout(() => {
      isSeekingRef.current = false;
      // Check if we seeked into an ad and skip it immediately
      performSkip();
      const currentVideo = videoRef.current;
      const lastProbed = lastProbedPlaybackTimeRef.current;
      if (
        currentVideo &&
        hasUnprobedCandidatesRef.current &&
        (lastProbed === null ||
          Math.abs(currentVideo.currentTime - lastProbed) >
            SKIP_PROBE_RECHECK_DISTANCE_SECONDS)
      ) {
        refreshSkipPlaybackRef.current?.();
      }
    }, 200);
  });

  const handleSeeked = React.useEffectEvent(() => {
    const video = videoRef.current;
    if (!video) return;

    if (seekTimeoutRef.current) {
      clearTimeout(seekTimeoutRef.current);
      seekTimeoutRef.current = null;
    }
    isSeekingRef.current = false;

    const skipped = performSkip();
    if (!skipped && adMuteGuardActiveRef.current) {
      if (isTimeNearAnySkipRange(video.currentTime, video.duration)) {
        engageAdMuteGuard(video);
      } else {
        if (adMuteSettleRafRef.current !== null) {
          cancelAnimationFrame(adMuteSettleRafRef.current);
        }
        adMuteSettleRafRef.current = requestAnimationFrame(() => {
          adMuteSettleRafRef.current = null;
          const currentVideo = videoRef.current;
          if (
            currentVideo &&
            !currentVideo.seeking &&
            !isTimeNearAnySkipRange(
              currentVideo.currentTime,
              currentVideo.duration,
            )
          ) {
            releaseAdMuteGuard(currentVideo);
          }
        });
      }
    }

    const lastProbed = lastProbedPlaybackTimeRef.current;
    if (
      hasUnprobedCandidatesRef.current &&
      (lastProbed === null ||
        Math.abs(video.currentTime - lastProbed) >
          SKIP_PROBE_RECHECK_DISTANCE_SECONDS)
    ) {
      refreshSkipPlaybackRef.current?.();
    }
  });

  const reportVideoMetadata = React.useEffectEvent(() => {
    const video = videoRef.current;
    if (!video || !onVideoMetadata) return;

    const width = video.videoWidth;
    const height = video.videoHeight;
    if (width > 0 && height > 0) {
      onVideoMetadata({ width, height });
    }
  });

  const handleEndedAdvance = React.useEffectEvent(() => {
    onEndedAdvance?.();
  });

  const attemptPlay = React.useCallback(async () => {
    const video = videoRef.current;
    if (!video) return false;

    try {
      await video.play();
      setPlayerStatus((status) =>
        status === "autoplay-blocked" || status === "loading"
          ? "ready"
          : status,
      );
      return true;
    } catch (err) {
      const errorName =
        err && typeof err === "object" && "name" in err ? err.name : undefined;
      if (errorName === "NotAllowedError") {
        setPlayerStatus("autoplay-blocked");
      } else {
        console.warn("[VideoPlayer] Failed to start playback:", err);
      }
      return false;
    }
  }, []);

  React.useEffect(() => {
    if (playbackProfile !== "short-drama" || !nextVideoUrl) return;

    const controller = new AbortController();
    const warmManifest = () => {
      fetch(nextVideoUrl, {
        cache: "force-cache",
        mode: "no-cors",
        signal: controller.signal,
      }).catch(() => {});
    };

    const warmManifestTimeout = window.setTimeout(warmManifest, 2500);

    return () => {
      controller.abort();
      window.clearTimeout(warmManifestTimeout);
    };
  }, [nextVideoUrl, playbackProfile]);

  // ── HLS setup ──────────────────────────────────────────────────────
  // Only a source change or explicit retry starts a new playback session.
  // Preferences and inferred metadata must not tear down an AirPlay route.
  // biome-ignore lint/correctness/useExhaustiveDependencies: retryNonce intentionally restarts playback after an explicit retry.
  React.useEffect(() => {
    const video = videoRef.current;
    // Render the poster on the server, but wait for local preferences before
    // choosing the playback mode and starting the first media request.
    if (!video || !playbackReady) return;

    let hls: InstanceType<typeof Hls> | null = null;

    const {
      autoPlay: defaultAutoplayRequested,
      initialProgress: defaultStartingProgress,
      playbackProfile: sessionProfile,
    } = getPlaybackSettings();
    const resumeOverride = resumeOverrideRef.current;
    resumeOverrideRef.current = null;
    const autoplayRequested =
      resumeOverride !== null
        ? resumeOverride.shouldPlay
        : defaultAutoplayRequested;
    const startingProgress =
      resumeOverride !== null ? resumeOverride.time : defaultStartingProgress;
    const startingOriginalProgress =
      resumeOverride !== null
        ? resumeOverride.originalTime
        : defaultStartingProgress;
    const initialPositionNeedsStripMapping =
      resumeOverride === null && defaultStartingProgress > 0;
    let mappedInitialPositionApplied = false;
    // Native HLS provides a receiver-accessible URL without a MediaSource
    // handoff, and keeps Safari in charge of background AirPlay playback.
    // Restrict native HLS to WebKit AirPlay environments (or browsers without
    // MSE/hls.js support) because modern Chromium on macOS reports "maybe" for
    // application/vnd.apple.mpegurl without supporting WebKit AirPlay handoff.
    const supportsWebkitAirPlay =
      "webkitCurrentPlaybackTargetIsWireless" in (video as object);
    const canPlayNativeHls = Boolean(
      video.canPlayType("application/vnd.apple.mpegurl"),
    );
    const useNative =
      canPlayNativeHls && (supportsWebkitAirPlay || !Hls.isSupported());
    useNativeRef.current = useNative;
    hlsSessionAutoSkipRef.current = useNative ? null : isAutoSkipEnabled();

    const attachHls = () => {
      if (!hls) return;
      hls.attachMedia(video);
    };

    let nativeSkipRefreshInterval: ReturnType<typeof setInterval> | undefined;
    let hlsSkipRefreshInterval: ReturnType<typeof setInterval> | undefined;
    let nativeLoadedMetadataListener: (() => void) | undefined;
    let deferredMetadataRestoreListener: (() => void) | undefined;
    let latestSkipRangeRequestId = 0;
    let latestPlaylistText: string | undefined;
    let latestPlaylistUrl: string | undefined;
    let latestPlaylistTimelineStart = 0;
    let previousTimelineStart: number | undefined;
    let pLoaderProcessedMediaPlaylist = false;
    const manifestParseController = new AbortController();
    hlsPlaylistReadyRef.current = false;
    skipRangesRef.current = [];
    strippedRangesRef.current = [];
    reportedStrippedRangeKeysRef.current.clear();
    hasUnprobedCandidatesRef.current = true;
    timelineSamplesRef.current.clear();
    timelineSampleIndexRef.current = [];
    mappedSkipRangesRef.current = [];
    hlsEventsRef.current = [];
    hlsErrorsRef.current = [];
    isSeekingRef.current = false;
    isAutoSkippingRef.current = false;
    lastProbedPlaybackTimeRef.current = null;
    latestPlaylistTextRef.current = undefined;
    latestPlaylistUrlRef.current = undefined;
    releaseAdMuteGuard(video);
    setPlayerStatus("loading");

    const getNativeTimelineStart = () => {
      const seekable = video.seekable;
      if (seekable.length === 0) return 0;

      const start = seekable.start(0);
      return Number.isFinite(start) ? start : 0;
    };

    let skipWatchVideoFrameId: number | undefined;
    let skipWatchRafId: number | undefined;

    const clearHlsSkipRefreshInterval = () => {
      if (hlsSkipRefreshInterval) {
        clearInterval(hlsSkipRefreshInterval);
        hlsSkipRefreshInterval = undefined;
      }
    };

    const deferDestroyHls = () => {
      const currentHls = hls;
      hls = null;
      setTimeout(() => {
        currentHls?.destroy();
      }, 0);
    };

    const cancelSkipWatch = () => {
      const videoWithFrameCallback = video as VideoWithFrameCallback;
      if (skipWatchVideoFrameId !== undefined) {
        videoWithFrameCallback.cancelVideoFrameCallback?.(
          skipWatchVideoFrameId,
        );
        skipWatchVideoFrameId = undefined;
      }
      if (skipWatchRafId !== undefined) {
        cancelAnimationFrame(skipWatchRafId);
        skipWatchRafId = undefined;
      }
    };

    const queueSkipWatch = () => {
      if (
        !isAutoSkipEnabled() ||
        isRemotePlaybackActive(video) ||
        video.paused ||
        video.ended ||
        skipWatchVideoFrameId !== undefined ||
        skipWatchRafId !== undefined
      ) {
        return;
      }

      const tick = () => {
        skipWatchVideoFrameId = undefined;
        skipWatchRafId = undefined;
        performSkip({
          latestPlaylistText,
          latestPlaylistUrl,
        });
        queueSkipWatch();
      };

      const videoWithFrameCallback = video as VideoWithFrameCallback;
      if (videoWithFrameCallback.requestVideoFrameCallback) {
        skipWatchVideoFrameId =
          videoWithFrameCallback.requestVideoFrameCallback(tick);
      } else {
        skipWatchRafId = requestAnimationFrame(tick);
      }
    };

    const refreshMappedSkipRanges = (options?: { rebuildIndex?: boolean }) => {
      if (options?.rebuildIndex ?? true) {
        timelineSampleIndexRef.current = buildTimelineSampleIndex(
          timelineSamplesRef.current,
        );
      } else {
        timelineSampleIndexRef.current = timelineSampleIndexRef.current.flatMap(
          (sample) => timelineSamplesRef.current.get(sample.key) ?? [],
        );
      }
      mappedSkipRangesRef.current = mapSkipRangesToMediaTime(
        timelineSampleIndexRef.current,
        skipRangesRef.current,
      );
    };

    const mapIncomingOriginalRangesToActiveTimeline = (
      incomingRanges: { start: number; end: number }[],
    ) => {
      const strippedRanges = strippedRangesRef.current;
      if (strippedRanges.length === 0) {
        return incomingRanges;
      }

      const unstripped: { start: number; end: number }[] = [];
      for (const range of incomingRanges) {
        const coveredByStripped = strippedRanges.some(
          (stripped) =>
            range.start >= stripped.originalStart - SKIP_END_EPSILON_SECONDS &&
            range.end <= stripped.originalEnd + SKIP_END_EPSILON_SECONDS,
        );
        if (coveredByStripped) continue;

        const mappedStart = mapOriginalTimeToStrippedTime(
          range.start,
          strippedRanges,
        );
        const mappedEnd = mapOriginalTimeToStrippedTime(
          range.end,
          strippedRanges,
        );
        if (mappedEnd - mappedStart > SKIP_END_EPSILON_SECONDS) {
          unstripped.push({ start: mappedStart, end: mappedEnd });
        }
      }
      return unstripped;
    };

    const updateSkipRanges = async (options?: {
      playlistText?: string;
      playlistUrl?: string;
      timelineStart?: number;
      enableMediaFingerprintProbe?: boolean;
    }) => {
      if (!isAutoSkipEnabled() || isRemotePlaybackActive(video)) return;
      const requestId = ++latestSkipRangeRequestId;
      try {
        const timelineStart = options?.timelineStart;
        const currentMediaTime =
          video.currentTime > 0 ? video.currentTime : startingProgress;
        const playbackTime =
          strippedRangesRef.current.length > 0
            ? mapStrippedTimeToOriginalTime(
                currentMediaTime,
                strippedRangesRef.current,
              )
            : currentMediaTime;
        const enableMediaFingerprintProbe =
          options?.enableMediaFingerprintProbe ?? true;
        if (enableMediaFingerprintProbe) {
          lastProbedPlaybackTimeRef.current = currentMediaTime;
        }

        let ranges: { start: number; end: number }[];
        if (options?.playlistText) {
          const result = await parsePlaylistSkipRangesInWorker(
            options.playlistText,
            {
              timelineStart,
              playlistUrl: options.playlistUrl ?? videoUrl,
              signal: manifestParseController.signal,
              playbackTime,
              enableMediaFingerprintProbe,
            },
          );
          if (
            manifestParseController.signal.aborted ||
            requestId !== latestSkipRangeRequestId
          ) {
            return;
          }
          hasUnprobedCandidatesRef.current = result.hasUnprobedCandidates;
          ranges = mapIncomingOriginalRangesToActiveTimeline(result.ranges);
        } else {
          ranges = await parseManifestSkipRangesInWorker(videoUrl, {
            signal: manifestParseController.signal,
            timelineStart,
            playbackTime,
            enableMediaFingerprintProbe,
          });
          if (
            manifestParseController.signal.aborted ||
            requestId !== latestSkipRangeRequestId
          ) {
            return;
          }
        }

        const normalizedTimelineStart = isFiniteNumber(timelineStart)
          ? timelineStart
          : 0;
        const sameTimeline =
          previousTimelineStart === undefined ||
          Math.abs(normalizedTimelineStart - previousTimelineStart) <=
            SKIP_END_EPSILON_SECONDS;
        previousTimelineStart = normalizedTimelineStart;

        skipRangesRef.current = sameTimeline
          ? mergeRawSkipRanges(skipRangesRef.current, ranges)
          : ranges;
        refreshMappedSkipRanges();

        performSkip({
          latestPlaylistText,
          latestPlaylistUrl,
        });
        queueSkipWatch();
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        console.warn("[VideoPlayer] Failed to parse ad tags:", err);
      }
    };

    const updateFragmentTimelineFromPlaylist = (
      fragments: HlsFragmentLike[],
    ) => {
      let changed = false;
      let indexChanged = false;
      for (const frag of fragments) {
        const bounds = getPlaylistBoundsFromFragment(frag);
        if (!bounds) continue;

        const result = upsertFragmentTimelineSample(
          timelineSamplesRef.current,
          {
            key: getFragmentTimelineKey(frag),
            cc: isFiniteNumber(frag.cc) ? frag.cc : 0,
            playlistStart: bounds.playlistStart,
            playlistEnd: bounds.playlistEnd,
          },
        );
        changed = result.changed || changed;
        indexChanged = result.indexChanged || indexChanged;
      }

      if (cleanupTimelineSamples(timelineSamplesRef.current)) {
        changed = true;
        indexChanged = true;
      }

      if (changed) {
        refreshMappedSkipRanges({ rebuildIndex: indexChanged });
      }
    };

    const updateFragmentTimelineFromMedia = (
      fragments: HlsFragmentLike | HlsFragmentLike[] | null | undefined,
    ) => {
      if (!fragments) return;

      const frags = Array.isArray(fragments) ? fragments : [fragments];
      let changed = false;
      let indexChanged = false;

      for (const frag of frags) {
        const mediaBounds = getMediaBoundsFromFragment(frag);
        if (!mediaBounds) continue;

        const key = getFragmentTimelineKey(frag);
        const existing = timelineSamplesRef.current.get(key);
        if (!existing) continue;

        const result = upsertFragmentTimelineSample(
          timelineSamplesRef.current,
          {
            key,
            cc: isFiniteNumber(frag.cc) ? frag.cc : 0,
            playlistStart: existing.playlistStart,
            playlistEnd: existing.playlistEnd,
            mediaStart: mediaBounds.mediaStart,
            mediaEnd: mediaBounds.mediaEnd,
            mediaSafeEnd: mediaBounds.mediaSafeEnd,
          },
        );
        changed = result.changed || changed;
        indexChanged = result.indexChanged || indexChanged;
      }

      const cleanupChanged = cleanupTimelineSamples(timelineSamplesRef.current);
      if (changed || cleanupChanged) {
        refreshMappedSkipRanges({
          rebuildIndex: indexChanged || cleanupChanged,
        });
      }
    };

    let networkRecoveryAttempts = 0;
    let mediaRecoveryAttempts = 0;
    const resetRecoveryAttempts = () => {
      networkRecoveryAttempts = 0;
      mediaRecoveryAttempts = 0;
    };

    const initHls = () => {
      const initialTime = startingProgress;

      if (useNative) {
        const initialNativeSkipPromise = updateSkipRanges({
          timelineStart: 0,
        });
        video.src = videoUrl;

        const onLoadedMetadata = () => {
          setPlayerStatus("ready");
          if (initialTime > 0 && !isRemotePlaybackActive(video)) {
            video.currentTime = initialTime;
          }
          const timelineStart = getNativeTimelineStart();
          const readySkipPromise =
            timelineStart > 0
              ? updateSkipRanges({ timelineStart })
              : initialNativeSkipPromise;

          nativeSkipRefreshInterval = setInterval(() => {
            void updateSkipRanges({
              timelineStart: getNativeTimelineStart(),
            });
          }, SKIP_RANGE_REFRESH_INTERVAL_MS);

          const startPlayback = () => {
            if (manifestParseController.signal.aborted) return;
            performSkip({
              latestPlaylistText,
              latestPlaylistUrl,
            });
            if (autoplayRequested) void attemptPlay();
          };

          if (isAutoSkipEnabled() && !isRemotePlaybackActive(video)) {
            let settled = false;
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              startPlayback();
            }, NATIVE_INITIAL_SKIP_WAIT_MS);
            void readySkipPromise.finally(() => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              startPlayback();
            });
          } else {
            startPlayback();
          }
        };

        nativeLoadedMetadataListener = onLoadedMetadata;
        video.addEventListener("loadedmetadata", onLoadedMetadata, {
          once: true,
        });
        video.load();
        return;
      }

      if (!Hls.isSupported()) {
        setPlayerStatus("unsupported");
        return;
      }

      const flushPendingOrInitialOriginalProgress = () => {
        const pendingOriginal =
          pendingOriginalRestoreRef.current ??
          (initialPositionNeedsStripMapping && !mappedInitialPositionApplied
            ? initialTime
            : null);
        if (pendingOriginal === null || pendingOriginal <= 0) return;

        pendingOriginalRestoreRef.current = null;
        mappedInitialPositionApplied = true;
        const mappedStartTime =
          strippedRangesRef.current.length > 0
            ? mapOriginalTimeToStrippedTime(
                pendingOriginal,
                strippedRangesRef.current,
              )
            : pendingOriginal;
        if (hls) {
          hls.config.startPosition = mappedStartTime;
          if (hls.loadingEnabled) {
            hls.startLoad(mappedStartTime);
          }
        }
        if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
          applyOriginalProgressToVideo(pendingOriginal);
        } else {
          if (deferredMetadataRestoreListener) {
            video.removeEventListener(
              "loadedmetadata",
              deferredMetadataRestoreListener,
            );
          }
          deferredMetadataRestoreListener = () => {
            deferredMetadataRestoreListener = undefined;
            applyOriginalProgressToVideo(pendingOriginal);
          };
          video.addEventListener(
            "loadedmetadata",
            deferredMetadataRestoreListener,
            { once: true },
          );
        }
      };

      const adFilteringPlaylistLoader = createAdFilteringPlaylistLoader(
        Hls.DefaultConfig.loader,
        {
          isAutoSkipEnabled: () =>
            isAutoSkipEnabled() && !isRemotePlaybackActive(video),
          getPlaybackTime: () => {
            if (video.currentTime > 0) {
              return strippedRangesRef.current.length > 0
                ? mapStrippedTimeToOriginalTime(
                    video.currentTime,
                    strippedRangesRef.current,
                  )
                : video.currentTime;
            }
            return (
              pendingOriginalRestoreRef.current ?? startingOriginalProgress
            );
          },
          onOriginalPlaylistLoaded: (rawText, url) => {
            latestPlaylistText = rawText;
            latestPlaylistUrl = url;
            latestPlaylistTextRef.current = rawText;
            latestPlaylistUrlRef.current = url;
          },
          onPlaylistProcessed: (result: PlaylistRewriteResult, url: string) => {
            pLoaderProcessedMediaPlaylist = true;
            hlsPlaylistReadyRef.current = true;
            latestPlaylistUrl = url;
            latestPlaylistUrlRef.current = url;
            strippedRangesRef.current = result.strippedRanges;
            hasUnprobedCandidatesRef.current = result.hasUnprobedCandidates;
            if (result.strippedRanges.length > 0) {
              recordHlsEvent("ad-segments-stripped", {
                rangeCount: result.strippedRanges.length,
                totalDuration: result.strippedRanges.reduce(
                  (sum, range) => sum + range.duration,
                  0,
                ),
              });
            }
            skipRangesRef.current = result.remainingRawRanges;
            refreshMappedSkipRanges();
            flushPendingOrInitialOriginalProgress();
          },
        },
      );

      hls = new Hls({
        backBufferLength: sessionProfile === "short-drama" ? 15 : 60,
        capLevelOnFPSDrop: true,
        capLevelToPlayerSize: true,
        pLoader: adFilteringPlaylistLoader,
        startPosition: initialTime,
        ...(sessionProfile === "short-drama"
          ? {
              fragLoadingMaxRetry: 2,
              manifestLoadingMaxRetry: 2,
              maxBufferLength: 12,
              maxMaxBufferLength: 30,
              startFragPrefetch: true,
            }
          : {}),
      });
      hls.on(Hls.Events.FRAG_CHANGED, (_event, data) => {
        resetRecoveryAttempts();
        updateFragmentTimelineFromMedia(data.frag);
        recordHlsEvent(Hls.Events.FRAG_CHANGED, {
          cc: data.frag?.cc,
          end: data.frag?.end,
          level: data.frag?.level,
          sn: data.frag?.sn,
          start: data.frag?.start,
          url: data.frag?.url,
        });
        performSkip({
          latestPlaylistText,
          latestPlaylistUrl,
        });
      });

      hls.on(Hls.Events.FRAG_BUFFERED, (_event, data) => {
        resetRecoveryAttempts();
        updateFragmentTimelineFromMedia(data.frag);
        recordHlsEvent(Hls.Events.FRAG_BUFFERED, {
          cc: data.frag?.cc,
          end: data.frag?.end,
          level: data.frag?.level,
          sn: data.frag?.sn,
          start: data.frag?.start,
          url: data.frag?.url,
        });
        performSkip({
          latestPlaylistText,
          latestPlaylistUrl,
        });
      });

      hls.on(Hls.Events.LEVEL_PTS_UPDATED, (_event, data) => {
        const fragments = Array.isArray(data.details?.fragments)
          ? data.details.fragments
          : data.frag
            ? [data.frag]
            : [];
        updateFragmentTimelineFromMedia(fragments);
        recordHlsEvent(Hls.Events.LEVEL_PTS_UPDATED, {
          fragmentCount: fragments.length,
        });
        performSkip({
          latestPlaylistText,
          latestPlaylistUrl,
        });
      });

      hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
        resetRecoveryAttempts();
        hlsPlaylistReadyRef.current = true;
        flushPendingOrInitialOriginalProgress();

        const timelineStart = data.details.fragmentStart;
        if (!latestPlaylistText || strippedRangesRef.current.length === 0) {
          latestPlaylistText = data.details.m3u8;
          latestPlaylistTextRef.current = latestPlaylistText;
        }
        latestPlaylistUrl = data.details.url;
        latestPlaylistUrlRef.current = latestPlaylistUrl;
        latestPlaylistTimelineStart = Number.isFinite(timelineStart)
          ? timelineStart
          : 0;
        recordHlsEvent(Hls.Events.LEVEL_LOADED, {
          fragmentCount: data.details.fragments.length,
          timelineStart: latestPlaylistTimelineStart,
          url: latestPlaylistUrl,
        });
        updateFragmentTimelineFromPlaylist(data.details.fragments);
        hlsSkipRefreshInterval ??= setInterval(() => {
          if (!latestPlaylistText || !isAutoSkipEnabled()) return;
          if (
            !hasUnprobedCandidatesRef.current &&
            latestPlaylistText.includes("#EXT-X-ENDLIST")
          ) {
            return;
          }
          void updateSkipRanges({
            playlistText: latestPlaylistText,
            playlistUrl: latestPlaylistUrl,
            timelineStart: latestPlaylistTimelineStart,
          });
        }, SKIP_RANGE_REFRESH_INTERVAL_MS);
        if (!isAutoSkipEnabled() || isRemotePlaybackActive(video)) return;

        // Apply synchronous tag/structural ranges immediately for non-stripped
        // streams (e.g. live playlists or external-audio streams) so pre-roll
        // skips happen before first frame playback.
        if (strippedRangesRef.current.length === 0 && latestPlaylistText) {
          const syncRanges = parseAdSkipRangesFromPlaylistText(
            latestPlaylistText,
            {
              timelineStart: latestPlaylistTimelineStart,
              playlistUrl: latestPlaylistUrl,
            },
          );
          if (syncRanges.length > 0) {
            skipRangesRef.current = mergeRawSkipRanges(
              skipRangesRef.current,
              syncRanges,
            );
            refreshMappedSkipRanges();
            performSkip({
              latestPlaylistText,
              latestPlaylistUrl,
            });
          }
        }

        if (
          !pLoaderProcessedMediaPlaylist ||
          hasUnprobedCandidatesRef.current
        ) {
          void updateSkipRanges({
            playlistText: latestPlaylistText,
            playlistUrl: latestPlaylistUrl,
            timelineStart: latestPlaylistTimelineStart,
          });
        } else {
          performSkip({
            latestPlaylistText,
            latestPlaylistUrl,
          });
          queueSkipWatch();
        }
      });

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        resetRecoveryAttempts();
        recordHlsEvent(Hls.Events.MANIFEST_PARSED);
        setPlayerStatus("ready");
        if (autoplayRequested) void attemptPlay();
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        recordHlsError(Hls.Events.ERROR, {
          details: data.details,
          error: data.error?.message,
          fatal: data.fatal,
          type: data.type,
        });
        if (isRemotePlaybackActive(video)) return;
        if (data.fatal) {
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR:
              networkRecoveryAttempts += 1;
              if (networkRecoveryAttempts <= 2) {
                setPlayerStatus("loading");
                hls?.startLoad();
              } else {
                setPlayerStatus("fatal-error");
                hls?.stopLoad();
                clearHlsSkipRefreshInterval();
              }
              break;
            case Hls.ErrorTypes.MEDIA_ERROR:
              mediaRecoveryAttempts += 1;
              if (mediaRecoveryAttempts <= 1) {
                setPlayerStatus("loading");
                hls?.recoverMediaError();
              } else {
                setPlayerStatus("fatal-error");
                deferDestroyHls();
                clearHlsSkipRefreshInterval();
              }
              break;
            default:
              setPlayerStatus("fatal-error");
              deferDestroyHls();
              clearHlsSkipRefreshInterval();
              break;
          }
        }
      });

      hls.loadSource(videoUrl);

      attachHls();
    };

    const refreshSkipPlayback = () => {
      cancelSkipWatch();
      if (!isAutoSkipEnabled() || isRemotePlaybackActive(video)) return;

      if (useNative && video.readyState >= HTMLMediaElement.HAVE_METADATA) {
        void updateSkipRanges({ timelineStart: getNativeTimelineStart() });
      } else if (latestPlaylistText) {
        void updateSkipRanges({
          playlistText: latestPlaylistText,
          playlistUrl: latestPlaylistUrl,
          timelineStart: latestPlaylistTimelineStart,
        });
      }
      queueSkipWatch();
    };
    refreshSkipPlaybackRef.current = refreshSkipPlayback;

    const handleRemotePlaybackChange = () => {
      const remoteActive = isRemotePlaybackActive(video);
      recordHlsEvent("remote-playback-change", {
        remote: remoteActive,
        state: video.remote?.state,
      });
      if (remoteActive) {
        releaseAdMuteGuard(video);
      }
      refreshSkipPlayback();
    };
    const handlePauseOrEnded = () => {
      cancelSkipWatch();
      releaseAdMuteGuard(video);
      pendingInternalMuteEventsRef.current = 0;
      lastInternalMutedValueRef.current = null;
    };
    const handleMediaError = () => {
      setPlayerStatus("fatal-error");
      releaseAdMuteGuard(video);
      if (nativeSkipRefreshInterval) {
        clearInterval(nativeSkipRefreshInterval);
        nativeSkipRefreshInterval = undefined;
      }
      clearHlsSkipRefreshInterval();
      deferDestroyHls();
    };
    const handlePlaying = () => {
      resetRecoveryAttempts();
      setPlayerStatus("ready");
      performSkip({
        latestPlaylistText,
        latestPlaylistUrl,
      });
    };

    video.addEventListener("seeking", handleSeeking, { passive: true });
    video.addEventListener("seeked", handleSeeked, { passive: true });
    video.addEventListener("volumechange", handleVolumeChange, {
      passive: true,
    });
    video.addEventListener("loadedmetadata", reportVideoMetadata);
    video.addEventListener("play", queueSkipWatch, { passive: true });
    video.addEventListener("playing", handlePlaying, { passive: true });
    video.addEventListener("pause", handlePauseOrEnded);
    video.addEventListener("ended", handlePauseOrEnded);
    video.addEventListener("error", handleMediaError);
    video.addEventListener(
      "webkitcurrentplaybacktargetiswirelesschanged",
      handleRemotePlaybackChange,
    );
    video.remote?.addEventListener("connecting", handleRemotePlaybackChange);
    video.remote?.addEventListener("connect", handleRemotePlaybackChange);
    video.remote?.addEventListener("disconnect", handleRemotePlaybackChange);
    initHls();

    // Use timeupdate event (~4 fires/sec) alongside requestVideoFrameCallback
    // so skip & pre-mute checks keep running even in backgrounded tabs.
    const handleTimeUpdate = () => {
      if (isAutoSkipEnabled() && !isRemotePlaybackActive(video)) {
        performSkip({
          latestPlaylistText,
          latestPlaylistUrl,
        });
      }

      const now = Date.now();
      if (now - lastSaveTimeRef.current > 5000) {
        lastSaveTimeRef.current = now;
        saveProgress();
      }
    };
    video.addEventListener("timeupdate", handleTimeUpdate, { passive: true });

    return () => {
      video.removeEventListener("timeupdate", handleTimeUpdate);
      video.removeEventListener("seeking", handleSeeking);
      video.removeEventListener("seeked", handleSeeked);
      video.removeEventListener("volumechange", handleVolumeChange);
      video.removeEventListener("loadedmetadata", reportVideoMetadata);
      video.removeEventListener("play", queueSkipWatch);
      video.removeEventListener("playing", handlePlaying);
      video.removeEventListener("pause", handlePauseOrEnded);
      video.removeEventListener("ended", handlePauseOrEnded);
      video.removeEventListener("error", handleMediaError);
      video.removeEventListener(
        "webkitcurrentplaybacktargetiswirelesschanged",
        handleRemotePlaybackChange,
      );
      video.remote?.removeEventListener(
        "connecting",
        handleRemotePlaybackChange,
      );
      video.remote?.removeEventListener("connect", handleRemotePlaybackChange);
      video.remote?.removeEventListener(
        "disconnect",
        handleRemotePlaybackChange,
      );
      if (nativeLoadedMetadataListener) {
        video.removeEventListener(
          "loadedmetadata",
          nativeLoadedMetadataListener,
        );
      }
      if (deferredMetadataRestoreListener) {
        video.removeEventListener(
          "loadedmetadata",
          deferredMetadataRestoreListener,
        );
      }
      pendingOriginalRestoreRef.current = null;
      hlsPlaylistReadyRef.current = false;
      cancelSkipWatch();
      releaseAdMuteGuard(video);
      pendingInternalMuteEventsRef.current = 0;
      lastInternalMutedValueRef.current = null;
      refreshSkipPlaybackRef.current = null;
      clearInterval(nativeSkipRefreshInterval);
      clearInterval(hlsSkipRefreshInterval);
      if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);
      manifestParseController.abort();
      hls?.destroy();
      hls = null;
      for (const source of Array.from(video.querySelectorAll("source"))) {
        source.remove();
      }
      video.removeAttribute("src");
      video.load();
    };
  }, [
    Hls,
    playbackReady,
    videoUrl,
    retryNonce,
    attemptPlay,
    recordHlsEvent,
    recordHlsError,
    releaseAdMuteGuard,
  ]);

  React.useEffect(() => {
    const video = videoRef.current;
    if (!autoSkip) {
      releaseAdMuteGuard(video);
    }

    if (
      useNativeRef.current ||
      !video ||
      isRemotePlaybackActive(video) ||
      hlsSessionAutoSkipRef.current === null ||
      hlsSessionAutoSkipRef.current === autoSkip
    ) {
      refreshSkipPlaybackRef.current?.();
      return;
    }

    const currentTime = Number.isFinite(video.currentTime)
      ? video.currentTime
      : 0;

    if (!autoSkip) {
      if (strippedRangesRef.current.length > 0) {
        const originalTime = mapStrippedTimeToOriginalTime(
          currentTime,
          strippedRangesRef.current,
        );
        resumeOverrideRef.current = {
          time: originalTime,
          originalTime,
          shouldPlay: !video.paused,
        };
        setRetryNonce((nonce) => nonce + 1);
      } else {
        hlsSessionAutoSkipRef.current = false;
        refreshSkipPlaybackRef.current?.();
      }
      return;
    }

    const rawPlaylistText = latestPlaylistTextRef.current;
    const rawPlaylistUrl = latestPlaylistUrlRef.current;
    const hasVodPlaylist = Boolean(rawPlaylistText?.includes("#EXT-X-ENDLIST"));
    const syncRanges = rawPlaylistText
      ? parseAdSkipRangesFromPlaylistText(rawPlaylistText, {
          playlistUrl: rawPlaylistUrl,
          timelineStart: 0,
        })
      : [];
    const hasPotentialAds =
      syncRanges.length > 0 ||
      Boolean(rawPlaylistText?.includes("#EXT-X-DISCONTINUITY"));

    if (hasVodPlaylist && hasPotentialAds && rawPlaylistText) {
      const strippedPreview =
        syncRanges.length > 0
          ? stripSkipRangesFromPlaylistText(rawPlaylistText, syncRanges, {
              playlistUrl: rawPlaylistUrl,
              timelineStart: 0,
            })
          : null;
      const targetTime =
        strippedPreview && strippedPreview.strippedRanges.length > 0
          ? mapOriginalTimeToStrippedTime(
              currentTime,
              strippedPreview.strippedRanges,
            )
          : currentTime;
      resumeOverrideRef.current = {
        time: targetTime,
        originalTime: currentTime,
        shouldPlay: !video.paused,
      };
      setRetryNonce((nonce) => nonce + 1);
    } else {
      hlsSessionAutoSkipRef.current = true;
      refreshSkipPlaybackRef.current?.();
    }
  }, [autoSkip, releaseAdMuteGuard]);

  React.useEffect(() => {
    const video = videoRef.current;
    if (initialProgress <= 0) {
      restoredProgressKeyRef.current = null;
      pendingOriginalRestoreRef.current = null;
      return;
    }
    if (!video) return;
    const restoreKey = `${videoUrl}:${initialProgress}`;
    if (restoredProgressKeyRef.current === restoreKey) return;

    const restorePlaybackPosition = () => {
      applyOriginalProgressToVideo(initialProgress);
    };

    restoredProgressKeyRef.current = restoreKey;
    toast.info(
      new IntlMessageFormat(dictionary.watch["progress-restored"]).format({
        time: formatTime(initialProgress),
      }),
    );

    if (
      !useNativeRef.current &&
      isAutoSkipEnabled() &&
      !hlsPlaylistReadyRef.current
    ) {
      pendingOriginalRestoreRef.current = initialProgress;
      return () => {
        if (pendingOriginalRestoreRef.current === initialProgress) {
          pendingOriginalRestoreRef.current = null;
        }
      };
    }

    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      restorePlaybackPosition();
      return;
    }

    video.addEventListener("loadedmetadata", restorePlaybackPosition, {
      once: true,
    });

    return () => {
      video.removeEventListener("loadedmetadata", restorePlaybackPosition);
    };
  }, [videoUrl, initialProgress, dictionary]);

  // ── Keyboard shortcuts ─────────────────────────────────────────────
  React.useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;

      // Ignore if user is typing in an input
      if (
        document.activeElement instanceof HTMLInputElement ||
        document.activeElement instanceof HTMLTextAreaElement ||
        (document.activeElement as HTMLElement)?.isContentEditable
      ) {
        return;
      }

      switch (e.key.toLowerCase()) {
        case " ":
        case "k": // Play/Pause
          e.preventDefault();
          if (e.repeat) return;
          if (video.paused) {
            void attemptPlay();
          } else {
            video.pause();
          }
          break;
        case "arrowleft": // Seek backward 5s
          e.preventDefault();
          video.currentTime = Math.max(0, video.currentTime - 5);
          break;
        case "arrowright": // Seek forward 5s
          e.preventDefault();
          video.currentTime = Math.min(video.duration, video.currentTime + 5);
          break;
        case "j": // Seek backward 10s
          e.preventDefault();
          video.currentTime = Math.max(0, video.currentTime - 10);
          break;
        case "l": // Seek forward 10s
          e.preventDefault();
          video.currentTime = Math.min(video.duration, video.currentTime + 10);
          break;
        case "arrowup": // Volume up
          e.preventDefault();
          video.volume = Math.min(1, video.volume + 0.1);
          break;
        case "arrowdown": // Volume down
          e.preventDefault();
          video.volume = Math.max(0, video.volume - 0.1);
          break;
        case "f": // Fullscreen
          e.preventDefault();
          if (!document.fullscreenElement) {
            video.requestFullscreen().catch(() => {});
          } else {
            document.exitFullscreen().catch(() => {});
          }
          break;
        case "m": // Mute
          e.preventDefault();
          if (adMuteGuardActiveRef.current) {
            userMutedBeforeGuardRef.current = !userMutedBeforeGuardRef.current;
          } else {
            video.muted = !video.muted;
          }
          break;
      }
    };

    // Handle Space before native controls can queue a second toggle on keyup.
    const handleVideoSpace = (e: KeyboardEvent) => {
      if (e.key !== " ") return;
      e.stopPropagation();
      handleKeyDown(e);
    };

    video.addEventListener("keydown", handleVideoSpace, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      video.removeEventListener("keydown", handleVideoSpace, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [attemptPlay]);

  const handleRetryPlayback = React.useCallback(() => {
    setRetryNonce((nonce) => nonce + 1);
  }, []);

  // ── Wake Lock & Visibility Changes ──────────────────────────────────────────────
  React.useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let disposed = false;
    let wakeLockPending = false;
    const requestWakeLock = async () => {
      if (
        disposed ||
        wakeLockPending ||
        document.visibilityState !== "visible" ||
        video.paused ||
        video.ended ||
        isRemotePlaybackActive(video)
      ) {
        return;
      }
      if (typeof navigator !== "undefined" && "wakeLock" in navigator) {
        try {
          if (!wakeLockRef.current) {
            wakeLockPending = true;
            const wakeLock = await navigator.wakeLock.request("screen");
            if (
              disposed ||
              document.visibilityState !== "visible" ||
              video.paused ||
              video.ended ||
              isRemotePlaybackActive(video)
            ) {
              await wakeLock.release();
              return;
            }
            wakeLockRef.current = wakeLock;
            wakeLock.addEventListener(
              "release",
              () => {
                if (wakeLockRef.current === wakeLock) {
                  wakeLockRef.current = null;
                }
              },
              { once: true },
            );
          }
        } catch (err) {
          console.warn("Failed to request Wake Lock:", err);
        } finally {
          wakeLockPending = false;
        }
      }
    };

    const releaseWakeLock = async () => {
      const wakeLock = wakeLockRef.current;
      wakeLockRef.current = null;
      if (wakeLock) {
        try {
          await wakeLock.release();
        } catch (err) {
          console.warn("Failed to release Wake Lock:", err);
        }
      }
    };

    // sendBeacon for pagehide / visibilitychange
    const beaconProgress = () => {
      const video = videoRef.current;
      if (!video || !onProgressSync) return;
      const rawTime = video.currentTime;
      const rawDuration = video.duration;
      if (!Number.isNaN(rawTime) && !Number.isNaN(rawDuration)) {
        const { time, duration } = getPersistedOriginalTimelineMetrics(
          rawTime,
          rawDuration,
        );
        onProgressSync(time, duration, true);
      }
    };

    const handlePlay = () => requestWakeLock();
    const handlePause = () => {
      releaseWakeLock();
      saveProgress();
    };
    const handleEnded = () => {
      releaseWakeLock();
      beaconProgress();
      handleEndedAdvance();
    };

    const handleVisibilityChange = async () => {
      if (
        document.visibilityState === "visible" &&
        !video.paused &&
        !video.ended
      ) {
        await requestWakeLock();
      } else if (document.visibilityState === "hidden") {
        saveProgress();
        beaconProgress();
      }
    };

    const handlePageHide = () => {
      beaconProgress();
    };

    const handleRemotePlaybackChange = () => {
      if (isRemotePlaybackActive(video)) {
        void releaseWakeLock();
      } else {
        void requestWakeLock();
      }
    };

    video.addEventListener("play", handlePlay);
    video.addEventListener("pause", handlePause);
    video.addEventListener("ended", handleEnded);
    video.addEventListener(
      "webkitcurrentplaybacktargetiswirelesschanged",
      handleRemotePlaybackChange,
    );
    video.remote?.addEventListener("connecting", handleRemotePlaybackChange);
    video.remote?.addEventListener("connect", handleRemotePlaybackChange);
    video.remote?.addEventListener("disconnect", handleRemotePlaybackChange);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);

    return () => {
      disposed = true;
      video.removeEventListener("play", handlePlay);
      video.removeEventListener("pause", handlePause);
      video.removeEventListener("ended", handleEnded);
      video.removeEventListener(
        "webkitcurrentplaybacktargetiswirelesschanged",
        handleRemotePlaybackChange,
      );
      video.remote?.removeEventListener(
        "connecting",
        handleRemotePlaybackChange,
      );
      video.remote?.removeEventListener("connect", handleRemotePlaybackChange);
      video.remote?.removeEventListener(
        "disconnect",
        handleRemotePlaybackChange,
      );
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
      releaseWakeLock();
    };
  }, [onProgressSync, getPersistedOriginalTimelineMetrics]);

  return (
    <div
      {...props}
      className={cn(
        "relative rounded-lg overflow-hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
        props.className,
      )}
    >
      <div
        className="absolute inset-0 m-auto max-h-full max-w-full transition-[width,height] duration-300 ease-out"
        style={mediaBoxStyle}
      >
        <video
          ref={videoRef}
          className="block size-full object-contain object-center transition-opacity duration-500 [&:fullscreen]:outline-none"
          poster={poster}
          playsInline
          disableRemotePlayback={false}
          x-webkit-airplay="allow"
          preload="metadata"
          controls
          autoPlay={autoPlay}
        >
          <track kind="captions" srcLang="en" />
          <p className="text-zinc-400 p-4">
            {dictionary.watch["browser-no-video"]}
            <a
              href={playbackReady ? videoUrl : undefined}
              className="text-primary underline ml-1"
            >
              {dictionary.watch["download-video"]}
            </a>
          </p>
        </video>
      </div>
      {playerStatus !== "idle" && playerStatus !== "ready" && (
        <div className="absolute inset-0 flex items-center justify-center bg-background/80 p-4 text-center backdrop-blur-sm">
          {playerStatus === "loading" && (
            <div className="text-sm font-medium text-muted-foreground">
              {dictionary.watch["player-loading"]}
            </div>
          )}
          {playerStatus === "autoplay-blocked" && (
            <button
              type="button"
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => void attemptPlay()}
            >
              <Play className="size-4" />
              {dictionary.watch["player-click-to-play"]}
            </button>
          )}
          {(playerStatus === "fatal-error" ||
            playerStatus === "unsupported") && (
            <div className="flex max-w-sm flex-col items-center gap-3">
              <p className="text-sm font-medium text-foreground">
                {playerStatus === "unsupported"
                  ? dictionary.watch["player-unsupported"]
                  : dictionary.watch["player-error"]}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {playerStatus === "fatal-error" && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground shadow-sm transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={handleRetryPlayback}
                  >
                    <RotateCcw className="size-4" />
                    {dictionary.watch["player-retry"]}
                  </button>
                )}
                <a
                  href={videoUrl}
                  className="rounded-md border border-border bg-secondary px-3 py-2 text-sm font-medium text-secondary-foreground transition-colors hover:bg-secondary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {dictionary.watch["download-video"]}
                </a>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

import type {
  AdSkipWorkerRequest,
  AdSkipWorkerResponse,
  AdSkipWorkerResult,
} from "./ad-skip.worker";
import {
  fetchResolvedMediaPlaylist,
  type ParseManifestOptions,
  type ParsePlaylistTextOptions,
  type PlaylistRewriteResult,
  parseAdSkipRangesFromPlaylistTextWithStatus,
  rewritePlaylistWithoutAds,
  type SkipRange,
  type SkipRangeParseStatusResult,
} from "./ad-tag-parser";

interface PendingRequest {
  resolve: (value: AdSkipWorkerResult) => void;
  reject: (reason: unknown) => void;
  cleanup: () => void;
}

let sharedWorker: Worker | null = null;
let workerDisabled = false;
let nextRequestId = 1;
const pendingRequests = new Map<number, PendingRequest>();

function rejectAllPending(reason: unknown) {
  for (const [id, pending] of pendingRequests) {
    pendingRequests.delete(id);
    pending.cleanup();
    pending.reject(reason);
  }
}

function getAdSkipWorker(): Worker | null {
  if (
    workerDisabled ||
    typeof window === "undefined" ||
    typeof Worker === "undefined"
  ) {
    return null;
  }

  if (sharedWorker) {
    return sharedWorker;
  }

  try {
    const worker = new Worker(new URL("./ad-skip.worker.ts", import.meta.url), {
      type: "module",
    });

    worker.addEventListener(
      "message",
      (event: MessageEvent<AdSkipWorkerResponse>) => {
        const response = event.data;
        if (!response) return;

        const pending = pendingRequests.get(response.id);
        if (!pending) return;

        pendingRequests.delete(response.id);
        pending.cleanup();

        if (response.ok) {
          pending.resolve(response.result);
        } else if (response.aborted) {
          pending.reject(new DOMException("Aborted", "AbortError"));
        } else {
          pending.reject(new Error(response.message));
        }
      },
    );

    worker.addEventListener("error", (event) => {
      console.warn(
        "[ad-skip-worker] Worker failed; falling back to inline parsing:",
        event.message,
      );
      workerDisabled = true;
      sharedWorker = null;
      worker.terminate();
      rejectAllPending(new Error("Ad skip worker failed"));
    });

    sharedWorker = worker;
    return worker;
  } catch (err) {
    console.warn(
      "[ad-skip-worker] Unable to start Worker; falling back to inline parsing:",
      err,
    );
    workerDisabled = true;
    return null;
  }
}

function runWorkerRequest<T extends AdSkipWorkerResult>(
  createRequest: (id: number) => AdSkipWorkerRequest,
  signal: AbortSignal | undefined,
  fallback: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }

  const worker = getAdSkipWorker();
  if (!worker) {
    return fallback();
  }

  return new Promise<T>((resolve, reject) => {
    const id = nextRequestId++;

    const onAbort = () => {
      const pending = pendingRequests.get(id);
      if (!pending) return;
      pendingRequests.delete(id);
      pending.cleanup();
      worker.postMessage({ type: "abort", id } satisfies AdSkipWorkerRequest);
      reject(new DOMException("Aborted", "AbortError"));
    };

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    pendingRequests.set(id, {
      resolve: (value) => resolve(value as T),
      reject: (reason) => {
        if (
          workerDisabled &&
          !(reason instanceof DOMException && reason.name === "AbortError")
        ) {
          void fallback().then(resolve, reject);
          return;
        }
        reject(reason);
      },
      cleanup,
    });

    try {
      worker.postMessage(createRequest(id));
    } catch {
      pendingRequests.delete(id);
      cleanup();
      workerDisabled = true;
      if (sharedWorker === worker) {
        sharedWorker = null;
      }
      worker.terminate();
      void fallback().then(resolve, reject);
    }
  });
}

export async function parseManifestSkipRangesInWorker(
  manifestUrl: string,
  options: ParseManifestOptions = {},
): Promise<SkipRange[]> {
  const resolved = await fetchResolvedMediaPlaylist(
    manifestUrl,
    options.signal,
  );
  if (!resolved) return [];

  const result = await parsePlaylistSkipRangesInWorker(resolved.playlistText, {
    ...options,
    playlistUrl: resolved.playlistUrl,
  });
  return result.ranges;
}

export function parsePlaylistSkipRangesInWorker(
  playlistText: string,
  options: ParsePlaylistTextOptions = {},
): Promise<SkipRangeParseStatusResult> {
  const { signal, ...serializableOptions } = options;
  return runWorkerRequest<SkipRangeParseStatusResult>(
    (id) => ({
      type: "parse-playlist",
      id,
      playlistText,
      options: serializableOptions,
    }),
    signal,
    () => parseAdSkipRangesFromPlaylistTextWithStatus(playlistText, options),
  );
}

export function rewritePlaylistWithoutAdsInWorker(
  playlistText: string,
  options: ParsePlaylistTextOptions & { stripAds?: boolean } = {},
): Promise<PlaylistRewriteResult> {
  const { signal, ...serializableOptions } = options;
  return runWorkerRequest<PlaylistRewriteResult>(
    (id) => ({
      type: "rewrite-playlist",
      id,
      playlistText,
      options: serializableOptions,
    }),
    signal,
    () => rewritePlaylistWithoutAds(playlistText, options),
  );
}

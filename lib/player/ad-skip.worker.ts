import {
  type ParseManifestOptions,
  type ParsePlaylistTextOptions,
  type PlaylistRewriteResult,
  parseAdSkipRangesFromManifest,
  parseAdSkipRangesFromPlaylistTextWithStatus,
  rewritePlaylistWithoutAds,
  type SkipRange,
  type SkipRangeParseStatusResult,
} from "./ad-tag-parser";

export type AdSkipWorkerRequest =
  | {
      type: "parse-manifest";
      id: number;
      manifestUrl: string;
      options: Omit<ParseManifestOptions, "signal">;
    }
  | {
      type: "parse-playlist";
      id: number;
      playlistText: string;
      options: Omit<ParsePlaylistTextOptions, "signal">;
    }
  | {
      type: "rewrite-playlist";
      id: number;
      playlistText: string;
      options: Omit<ParsePlaylistTextOptions, "signal"> & {
        stripAds?: boolean;
      };
    }
  | {
      type: "abort";
      id: number;
    };

export type AdSkipWorkerResult =
  | SkipRange[]
  | SkipRangeParseStatusResult
  | PlaylistRewriteResult;

export type AdSkipWorkerResponse =
  | {
      id: number;
      ok: true;
      result: AdSkipWorkerResult;
    }
  | {
      id: number;
      ok: false;
      aborted: boolean;
      message: string;
    };

interface DedicatedWorkerScope {
  addEventListener: (
    type: "message",
    listener: (event: MessageEvent<AdSkipWorkerRequest>) => void,
  ) => void;
  postMessage: (message: AdSkipWorkerResponse) => void;
}

const workerScope = globalThis as unknown as DedicatedWorkerScope;
const activeControllers = new Map<number, AbortController>();

workerScope.addEventListener("message", (event) => {
  const request = event.data;
  if (!request) return;

  if (request.type === "abort") {
    const controller = activeControllers.get(request.id);
    if (controller) {
      activeControllers.delete(request.id);
      controller.abort();
    }
    return;
  }

  const controller = new AbortController();
  activeControllers.set(request.id, controller);

  const run = async (): Promise<AdSkipWorkerResult> => {
    switch (request.type) {
      case "parse-manifest":
        return parseAdSkipRangesFromManifest(request.manifestUrl, {
          ...request.options,
          signal: controller.signal,
        });
      case "parse-playlist":
        return parseAdSkipRangesFromPlaylistTextWithStatus(
          request.playlistText,
          {
            ...request.options,
            signal: controller.signal,
          },
        );
      case "rewrite-playlist":
        return rewritePlaylistWithoutAds(request.playlistText, {
          ...request.options,
          signal: controller.signal,
        });
    }
  };

  void run()
    .then((result) => {
      activeControllers.delete(request.id);
      if (controller.signal.aborted) return;
      workerScope.postMessage({
        id: request.id,
        ok: true,
        result,
      });
    })
    .catch((error: unknown) => {
      activeControllers.delete(request.id);
      const aborted =
        controller.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError");
      workerScope.postMessage({
        id: request.id,
        ok: false,
        aborted,
        message: error instanceof Error ? error.message : String(error),
      });
    });
});

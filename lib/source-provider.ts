import { getApiSources } from "@/lib/actions/cms";
import { posterPath } from "@/lib/poster";
import { MacCMSAdapter } from "./adapters/mac-cms-adapter";
import type { SearchResult, Video, VideoSourceAdapter } from "./adapters/types";
import { getVideoUniqueKey } from "./adapters/util";
import { endpoint } from "./cms-discovery/catalog";
import { fetchPublicCms } from "./cms-discovery/http";

function adapterFor(source: Awaited<ReturnType<typeof getApiSources>>[number]) {
  // A discovered host can change DNS or redirects after admission. Recheck
  // every request to a published endpoint, including category lookups.
  return new MacCMSAdapter(
    source.url,
    source.id,
    source.name,
    source.sourceRank,
    endpoint(source.url) ? fetchPublicCms : undefined,
  );
}

export class MissingApiSourcesError extends Error {
  constructor() {
    super("No API sources configured.");
    this.name = "MissingApiSourcesError";
  }
}

export class MultiSourceProvider implements VideoSourceAdapter {
  async getAdapters(): Promise<
    { id: string; name: string; adapter: MacCMSAdapter }[]
  > {
    const sources = await getApiSources();
    return sources.map((source) => ({
      id: source.id,
      name: source.name,
      adapter: adapterFor(source),
    }));
  }

  // Ensure adapters exist, otherwise redirect to source config
  // Used by page-critical methods
  private async ensureAdapters() {
    const adapters = await this.getAdapters();
    if (adapters.length === 0) {
      throw new MissingApiSourcesError();
    }
    return adapters;
  }

  async getAdapter(sourceId: string): Promise<MacCMSAdapter | null> {
    const sources = await getApiSources();
    const source = sources.find((s) => s.id === sourceId);
    if (!source) return null;
    return adapterFor(source);
  }

  async getDetails(id: string, sourceId?: string): Promise<Video | null> {
    const adapters = await this.ensureAdapters();

    if (sourceId) {
      const source = adapters.find((s) => s.id === sourceId);
      if (source) {
        try {
          const video = await source.adapter.getDetails(id);
          if (video) {
            return { ...video, sourceId: source.id, sourceName: source.name };
          }
        } catch (e) {
          console.error(`Failed to get details from source ${sourceId}`, e);
        }
        return null;
      }
    }

    // Removed sources use a legacy fallback. Bound the entire search, not
    // each source separately: a single stale page may have dozens of feeds.
    const deadline = AbortSignal.timeout(5000);
    for (const { id: sId, name, adapter } of adapters) {
      if (deadline.aborted) break;
      try {
        const video = await adapter.getDetails(id, sId, deadline);
        if (video) {
          return { ...video, sourceId: sId, sourceName: name };
        }
      } catch (_) {
        // ignore
      }
    }
    return null;
  }

  /**
   * Merges multiple AsyncGenerators into one, yielding values as they arrive.
   */
  private async *mergeGenerators<T>(
    generators: AsyncGenerator<T>[],
    stop: () => boolean,
  ): AsyncGenerator<T> {
    const nextPromises = generators.map(async (g, index) => {
      try {
        const result = await g.next();
        return { result, index };
      } catch {
        return { result: { done: true as const, value: undefined }, index };
      }
    });

    const activeIndices = new Set(generators.keys());

    while (activeIndices.size > 0 && !stop()) {
      const { result, index } = await Promise.race(
        Array.from(activeIndices).map((i) => nextPromises[i]),
      );

      if (result.done) {
        activeIndices.delete(index);
      } else {
        yield result.value;
        // Schedule next pull from this generator
        nextPromises[index] = generators[index]
          .next()
          .then((res) => ({
            result: res,
            index,
          }))
          .catch(() => ({
            result: { done: true as const, value: undefined },
            index,
          }));
      }
    }
  }

  /**
   * Helper to stream results from adapters as they complete.
   * Keeps compatibility with Promise-based adapter calls.
   */
  private async *streamAdapters<T>(
    adapterPromises: Promise<{ id: string; name: string; result: T | null }>[],
  ): AsyncGenerator<{ id: string; name: string; result: T }> {
    const promises = adapterPromises.map((p, index) =>
      p.then((res) => ({ res, index })),
    );
    const pool = new Map(promises.map((p, i) => [i, p]));

    while (pool.size > 0) {
      const { res, index } = await Promise.race(pool.values());
      pool.delete(index);

      if (res && res.result !== null) {
        yield { id: res.id, name: res.name, result: res.result };
      }
    }
  }

  async *searchStream(
    query: string,
    page?: number,
    pageFull?: () => boolean,
  ): AsyncGenerator<SearchResult> {
    const adapters = await this.ensureAdapters();
    const controller = new AbortController();
    // A full page of fast fallbacks must not lock out preferred feeds.
    const pending = new Set(
      adapters
        .filter(({ adapter }) => adapter.sourceRank !== undefined)
        .map(({ id }) => id),
    );
    const generators = adapters.map(({ id, name, adapter }) => {
      const g = (async function* () {
        try {
          for await (const result of adapter.searchStream(
            query,
            page,
            controller.signal,
          )) {
            yield {
              ...result,
              videos: result.videos.map((v) => ({
                ...v,
                image: posterPath(v.image || v.backgroundImage || ""),
                backgroundImage: undefined,
                sourceId: id,
                sourceName: name,
              })),
            };
          }
        } catch (e) {
          console.error(`Failed to stream search from source ${id}`, e);
        } finally {
          pending.delete(id);
        }
      })();
      return g;
    });

    try {
      yield* this.mergeGenerators(
        generators,
        () => !pending.size && !!pageFull?.(),
      );
    } finally {
      controller.abort();
    }
  }

  async *findMatchesStream(
    video: Pick<Video, "title" | "year" | "type">,
  ): AsyncGenerator<{ sourceId: string; sourceName: string; video: Video }[]> {
    const adapters = await this.ensureAdapters();
    const simpleKey = getVideoUniqueKey(video);

    const promises = adapters.map(async ({ id, name, adapter }) => {
      try {
        const res = await adapter.search(video.title);
        const matches = res.videos
          .filter(
            (v) => v.episodes?.length && getVideoUniqueKey(v) === simpleKey,
          )
          .map((v) => ({
            sourceId: id,
            sourceName: name,
            video: v,
          }));
        return { id, name, result: matches };
      } catch (_) {
        return { id, name, result: null };
      }
    });

    for await (const { result } of this.streamAdapters(promises)) {
      if (result && result.length > 0) {
        yield result;
      }
    }
  }
}

export const sourceProvider = new MultiSourceProvider();

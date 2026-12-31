import { inferContentProfile } from "@/lib/content-profile";
import { catalogMetadata } from "./catalog-metadata";
import { createContentFilter, type SourceCategory } from "./content-filter";
import type {
  MacCMSListParams,
  MacCMSVideo,
  SearchResult,
  Video,
  VideoSourceAdapter,
} from "./types";
import { getType, getVideoUniqueKey, parseEpisodes } from "./util";

/**
 * Response structure from MacCMS V10 API.
 * Corresponds to the standard JSON return format.
 */
interface MacCMSResponse {
  code: number;
  msg: string;
  page: number | string;
  pagecount: number | string;
  limit: number | string;
  total: number | string;
  list: MacCMSVideo[];
  class?: SourceCategory[];
}

const CATALOG_PAGE_SIZE = 20;
const MAX_EPISODES = 2000;
const namedTypes = createContentFilter([]);
type Filter = ReturnType<typeof createContentFilter>;
const categoryCache = new Map<
  string,
  { expires: number; filter: Promise<Filter | null> }
>();

function pageNumber(value: unknown) {
  const n =
    typeof value === "string" && /^[1-9]\d*$/.test(value)
      ? Number(value)
      : value;
  return typeof n === "number" &&
    Number.isInteger(n) &&
    n > 0 &&
    n <= 2_147_483_647
    ? n
    : null;
}

type CatalogItem = { id: string; title: string; count: number };

function catalogItems(list: MacCMSVideo[], ids?: Set<string>): CatalogItem[] {
  const items = new Map<string, CatalogItem>();
  for (const item of list) {
    if (typeof item?.vod_id !== "string" && !Number.isSafeInteger(item?.vod_id))
      continue;
    const id = String(item.vod_id);
    if (!/^[1-9]\d{0,19}$/.test(id) || (ids && !ids.has(id))) continue;

    const title = typeof item.vod_name === "string" && item.vod_name.trim();
    const urls = item.vod_play_url;
    if (!title || title.length > 500 || title.includes("\0")) continue;
    if (typeof urls !== "string" || urls.length > 1_000_000) continue;

    if (
      !urls.includes("$$$") &&
      urls.split("#", MAX_EPISODES + 1).length > MAX_EPISODES
    )
      continue;
    const count = parseEpisodes(urls).length;
    // Reject rather than truncate anomalous feeds: a truncated count could
    // incorrectly withdraw existing episodes from the persistent catalog.
    if (count > 0 && count <= MAX_EPISODES) items.set(id, { id, title, count });
  }
  return [...items.values()];
}

/**
 * Video Category Data
 */
export interface MacCMSCategory {
  type_id: number;
  type_name: string;
  type_pid?: number;
}

/**
 * Adapter for MacCMS V10 based APIs.
 * Supports standard Provide API interactions.
 */
export class MacCMSAdapter implements VideoSourceAdapter {
  private baseUrl: string;
  private id: string;
  private name: string;

  /**
   * @param baseUrl The full URL to the API endpoint (e.g., https://example.com/api.php/provide/vod/)
   * @param id The source ID
   * @param name The source name
   */
  constructor(
    baseUrl: string,
    id: string = "unknown",
    name: string = "Unknown Source",
    readonly sourceRank?: number,
    private readonly request: (
      url: string,
      signal?: AbortSignal,
    ) => Promise<Response> = (url, signal) => fetch(url, { signal }),
  ) {
    this.baseUrl = baseUrl;
    this.id = id;
    this.name = name;
  }

  // Category IDs and their parents are specific to each CMS. Share a short
  // lookup across concurrent searches, detail pages and catalog syncs.
  private async categoryFilter(
    rows: MacCMSVideo[],
    categories?: SourceCategory[],
  ) {
    if (Array.isArray(categories) && categories.length)
      return createContentFilter(categories);
    if (!rows.some((row) => row?.type_id || row?.type_id_1 || row?.type_pid))
      return namedTypes;
    const cached = categoryCache.get(this.baseUrl);
    if (cached && cached.expires > Date.now()) return cached.filter;
    const filter = this.fetchAPI(
      { ac: "list", pg: "1", pagesize: "1" },
      AbortSignal.timeout(4000),
    ).then((response) => {
      if (
        Number(response?.code) !== 1 ||
        !Array.isArray(response.class) ||
        !response.class.length
      )
        return null;
      return createContentFilter(response.class);
    });
    if (categoryCache.size >= 128) {
      const oldest = categoryCache.keys().next().value;
      if (oldest) categoryCache.delete(oldest);
    }
    categoryCache.set(this.baseUrl, { expires: Date.now() + 300_000, filter });
    const result = await filter;
    if (!result && categoryCache.get(this.baseUrl)?.filter === filter)
      categoryCache.delete(this.baseUrl);
    return result;
  }

  /**
   * Generic fetcher for MacCMS API.
   * @param params Query parameters
   */
  private async fetchAPI(
    params: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<MacCMSResponse> {
    const searchParams = new URLSearchParams(params);
    const url = `${this.baseUrl}?${searchParams.toString()}`;

    try {
      const res = await this.request(url, signal);
      if (!res.ok) {
        throw new Error(`Failed to fetch from MacCMS: ${res.statusText}`);
      }
      return await res.json();
    } catch (error) {
      console.warn(
        "MacCMS request failed",
        error instanceof Error ? error.name : "Error",
      );
      return {
        code: 500,
        msg: "Error",
        page: 1,
        pagecount: 0,
        limit: 20,
        total: 0,
        list: [],
      };
    }
  }

  /**
   * Maps MacCMS video object to internal Video interface.
   * @param item MacCMSVideo object
   */
  private mapToVideo = (item: MacCMSVideo): Video => {
    const episodes = parseEpisodes(item.vod_play_url);
    const type = getType(item);
    const { description, blurb, image } = catalogMetadata(item);
    const contentProfile = inferContentProfile({
      title: item.vod_name,
      genre: [item.type_name],
      description,
      episodes,
      remarks: item.vod_remarks,
      blurb,
    });

    return {
      id: item.vod_id.toString(),
      sourceId: this.id,
      sourceName: this.name,
      sourceRank: this.sourceRank,
      uniqueKey: getVideoUniqueKey({
        title: item.vod_name,
        year: item.vod_year,
        type,
      }), // Generates a composite key for de-duplication.
      title: item.vod_name,
      type,
      genre: [item.type_name],
      year: item.vod_year,
      duration:
        typeof item.vod_duration === "string" ? item.vod_duration : undefined,
      description,
      image,
      backgroundImage: image,
      director: item.vod_director,
      cast: item.vod_actor ? item.vod_actor.split(",") : [],
      vod_play_url: item.vod_play_url.replace(/^http:\/\//i, "https://"),
      vod_play_from: item.vod_play_from,
      episodes,
      remarks: item.vod_remarks,
      blurb,
      contentKind: contentProfile.kind,
      contentConfidence: contentProfile.confidence,
      contentSignals: contentProfile.signals,
    };
  };

  /**
   * Fetches videos with advanced filtering.
   * @param params MacCMSListParams
   */
  private async getVideos(params: MacCMSListParams): Promise<SearchResult> {
    const apiParams: Record<string, string> = {
      ac: params.ac || "detail",
    };

    if (params.t) apiParams.t = params.t.toString();
    if (params.pg) apiParams.pg = params.pg.toString();
    if (params.wd) apiParams.wd = params.wd;
    if (params.h) apiParams.h = params.h.toString();
    if (params.ids) apiParams.ids = params.ids;
    if (params.year) apiParams.year = params.year;
    if (params.area) apiParams.area = params.area;
    if (params.lang) apiParams.lang = params.lang;
    if (params.isend) apiParams.isend = params.isend.toString();
    if (params.pagesize) apiParams.pagesize = params.pagesize.toString();
    else if (params.limit) apiParams.pagesize = params.limit.toString();

    const response = await this.fetchAPI(apiParams, AbortSignal.timeout(5000));

    if (!Array.isArray(response?.list)) {
      return {
        videos: [],
        total: 0,
        page: 1,
        limit: 20,
      };
    }

    const filter = await this.categoryFilter(response.list, response.class);
    return {
      videos: filter
        ? response.list.filter(filter.allows).map(this.mapToVideo)
        : [],
      total: Number(response.total),
      page: Number(response.page),
      limit: Number(response.limit),
    };
  }

  // Only return the fields needed for discovery. Never cache stream URLs in the sitemap.
  async getEpisodeCounts(ids?: Set<string>) {
    if (ids?.size === 0) return [];
    const response = await this.fetchAPI(
      {
        ac: "detail",
        pg: "1",
        pagesize: String(ids?.size ?? CATALOG_PAGE_SIZE),
        ...(ids && { ids: [...ids].join(",") }),
      },
      AbortSignal.timeout(5000),
    );

    if (!Array.isArray(response?.list)) return [];
    const filter = await this.categoryFilter(response.list, response.class);
    if (!filter) return [];
    return catalogItems(
      response.list
        .slice(0, ids?.size ?? CATALOG_PAGE_SIZE)
        .filter(filter.allows),
      ids,
    );
  }

  // A failed or mismatched page must not move the persisted cursor.
  async getCatalogPage(page: number): Promise<{
    items: CatalogItem[];
    pageCount: number;
  } | null> {
    if (pageNumber(page) !== page) return null;
    const response = await this.fetchAPI(
      { ac: "detail", pg: String(page), pagesize: String(CATALOG_PAGE_SIZE) },
      AbortSignal.timeout(5000),
    );
    const pageCount = pageNumber(response?.pagecount);
    if (
      !pageCount ||
      pageCount < page ||
      pageNumber(response.code) !== 1 ||
      pageNumber(response.page) !== page ||
      !Array.isArray(response.list) ||
      response.list.length > CATALOG_PAGE_SIZE
    ) {
      return null;
    }

    const filter = await this.categoryFilter(response.list, response.class);
    if (!filter) return null;
    const visible = response.list.filter(filter.allows);
    const items = catalogItems(visible);
    // Advance past valid pages consisting entirely of excluded rows. Empty,
    // malformed or unavailable pages must still be retried at the same cursor.
    if (
      !items.length &&
      (visible.length ||
        !response.list.length ||
        response.list.some((row) => !row?.type_id && !row?.type_name) ||
        catalogItems(response.list).length !== response.list.length)
    )
      return null;
    return { items, pageCount };
  }

  // Use the feed's IDs filter to avoid one round trip per catalog title.
  // A missing response is distinct from an explicit category exclusion.
  async getCatalogDetails(ids: string[]) {
    if (
      !ids.length ||
      ids.length > CATALOG_PAGE_SIZE ||
      !ids.every((id) => /^[1-9]\d{0,19}$/.test(id))
    )
      throw new Error("Invalid catalog detail batch");
    const response = await this.fetchAPI(
      { ac: "detail", ids: ids.join(","), pagesize: String(ids.length) },
      AbortSignal.timeout(5000),
    );
    if (Number(response?.code) !== 1 || !Array.isArray(response.list))
      throw new Error("Catalog details unavailable");
    const filter = await this.categoryFilter(response.list, response.class);
    if (!filter) throw new Error("Catalog categories unavailable");
    const results = new Map<string, Video | null>();
    for (const row of response.list) {
      const id = String(row?.vod_id);
      if (
        !ids.includes(id) ||
        typeof row.vod_name !== "string" ||
        typeof row.vod_play_url !== "string"
      )
        continue;
      results.set(id, filter.allows(row) ? this.mapToVideo(row) : null);
    }
    return results;
  }

  /**
   * Fetches details for a specific video ID.
   * @param id The video ID
   */
  async getDetails(
    id: string,
    _sourceId?: string,
    signal?: AbortSignal,
  ): Promise<Video | null> {
    const response = await this.fetchAPI(
      { ac: "detail", ids: id },
      signal ?? AbortSignal.timeout(5000),
    );
    if (Array.isArray(response?.list) && response.list.length > 0) {
      const filter = await this.categoryFilter(response.list, response.class);
      const item = response.list.find((row) => String(row?.vod_id) === id);
      if (item && filter?.allows(item)) return this.mapToVideo(item);
    }
    return null;
  }

  /**
   * Searches for videos by keyword.
   * @param query Search query
   * @param page Page number
   */
  async search(query: string, page = 1): Promise<SearchResult> {
    return this.getVideos({
      wd: query,
      pg: page,
      ac: "detail",
    });
  }

  /**
   * Searches for videos by keyword with streaming results.
   * @param query Search query
   * @param page Page number
   */
  async *searchStream(
    query: string,
    page = 1,
    signal?: AbortSignal,
  ): AsyncGenerator<SearchResult> {
    yield* this.getVideosStream(
      {
        wd: query,
        pg: page,
        ac: "detail",
      },
      signal,
    );
  }

  /**
   * Fetches videos using a streaming response parser to yield items as they arrive.
   */
  private async *getVideosStream(
    params: MacCMSListParams,
    parent?: AbortSignal,
  ): AsyncGenerator<SearchResult> {
    const apiParams: Record<string, string> = {
      ac: params.ac || "detail",
    };

    if (params.t) apiParams.t = params.t.toString();
    if (params.pg) apiParams.pg = params.pg.toString();
    if (params.wd) apiParams.wd = params.wd;
    if (params.ids) apiParams.ids = params.ids;
    if (params.pagesize) apiParams.pagesize = params.pagesize.toString();
    else if (params.limit) apiParams.pagesize = params.limit.toString();

    const url = `${this.baseUrl}?${new URLSearchParams(apiParams).toString()}`;

    const timeout = AbortSignal.timeout(5000);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    try {
      const res = await this.request(url, signal);

      if (!res.ok || !res.body) {
        return;
      }

      const reader = res.body.getReader();

      let total = 0;
      let page = 1;
      let limit = 20;

      for await (const event of parseMacCMSResponse(decodeStream(reader))) {
        if (event.kind === "metadata") {
          total = event.total;
          page = event.page;
          limit = event.limit;
        } else if (event.kind === "item") {
          const filter = await this.categoryFilter([event.value]);
          if (!filter) return;
          if (!filter.allows(event.value)) continue;
          yield {
            videos: [this.mapToVideo(event.value)],
            total,
            page,
            limit,
          };
        }
      }
    } catch (e) {
      if (parent?.aborted) return;
      if (signal.aborted) {
        console.warn(`Streaming fetch timeout for ${this.name}`);
      } else {
        console.error(`Streaming fetch error for ${this.name}:`, e);
      }
    }
  }
}

type ParseEvent =
  | { kind: "metadata"; total: number; page: number; limit: number }
  | { kind: "item"; value: MacCMSVideo };

/**
 * Decodes a byte stream into a string stream.
 */
async function* decodeStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        yield decoder.decode(value, { stream: true });
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Standalone generator to parse MacCMS JSON stream.
 * Yields metadata events and item events.
 */
async function* parseMacCMSResponse(
  stream: AsyncIterable<string>,
): AsyncGenerator<ParseEvent> {
  // State machine variables global to the stream
  let buffer = "";
  let inList = false;
  let metadataParsed = false;

  // Track metadata to yield it once
  let total = 0;
  let page = 1;
  let limit = 20;

  for await (const chunk of stream) {
    buffer += chunk;

    // Try to find the "list" array start if not yet found
    if (!inList) {
      const listMatch = buffer.match(/"list"\s*:\s*\[/);
      if (listMatch) {
        inList = true;
        // Capture metadata before the list using a simpler regex fallback
        if (!metadataParsed) {
          const preList = buffer.substring(0, listMatch.index);
          const totalMatch = preList.match(/"total":\s*(\d+)/);
          if (totalMatch) total = Number.parseInt(totalMatch[1], 10);
          const pageMatch = preList.match(/"page":\s*(\d+)/);
          if (pageMatch) page = Number.parseInt(pageMatch[1], 10);
          const limitMatch = preList.match(/"limit":\s*(\d+)/);
          if (limitMatch) limit = Number.parseInt(limitMatch[1], 10);

          metadataParsed = true;
          yield { kind: "metadata", total, page, limit };
        }

        // Advance buffer to start of the first item inside the list
        const startIndex = (listMatch.index || 0) + listMatch[0].length;
        buffer = buffer.substring(startIndex);
      } else {
        // Keep a sliding window for metadata and list tag
        // But don't discard too much if we haven't found list yet
        if (buffer.length > 1024) {
          // Prevent infinite buffer growth if "list" is never found
          // Keep last 512 chars for potential split match
          buffer = buffer.slice(-512);
        }
      }
    }

    if (inList) {
      let processedIndex = 0;

      // State machine variables local to the current buffer scan
      // Must be reset because we re-scan the buffer from the start
      let depth = 0;
      let inString = false;
      let escaped = false;
      let startIndex = -1;

      for (let i = 0; i < buffer.length; i++) {
        const char = buffer[i];

        if (escaped) {
          escaped = false;
          continue;
        }

        if (char === "\\") {
          escaped = true;
          continue;
        }

        if (char === '"') {
          inString = !inString;
          continue;
        }

        if (!inString) {
          if (char === "{") {
            if (depth === 0) {
              startIndex = i;
            }
            depth++;
          } else if (char === "}") {
            depth--;
            if (depth === 0 && startIndex !== -1) {
              // End of an object
              const jsonStr = buffer.substring(startIndex, i + 1);
              try {
                const item = JSON.parse(jsonStr) as MacCMSVideo;
                yield { kind: "item", value: item };
              } catch {
                // Unfiltered rows may contain private stream URLs.
                console.warn("Stream JSON parse error");
              }

              // Advance processedIndex to verify we are done with this segment
              processedIndex = i + 1;
              startIndex = -1;
            }
          } else if (char === "]" && depth === 0) {
            // End of "list" array
            return;
          }
        }
      }

      // Trim buffer to remove processed objects
      if (processedIndex > 0) {
        buffer = buffer.substring(processedIndex);
      }
    }
  }
}

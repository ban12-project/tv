import { z } from "zod";
import { publicUrl, type Read } from "./http";

export type Candidate = { url: string; origin: string };
export const strategies = ["relevance", "updated", "stars"] as const;
export type Strategy = (typeof strategies)[number];
export const maxCatalogEntries = 80;

export function endpoint(value: string) {
  try {
    const url = publicUrl(value);
    if (
      !/^(?:\/[\w.-]+)*\/api\.php\/provide\/vod(?:\/at\/json)?\/?$/i.test(
        url.pathname,
      ) ||
      url.href.includes("?") ||
      url.href.includes("#")
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

export function key(url: string) {
  const href = URL.canParse(url) ? new URL(url).href : url;
  return href
    .replace(/\/$/, "")
    .replace(/(\/api\.php\/provide\/vod)\/at\/json$/i, "$1");
}

// A previous report is input, not an instruction to fetch arbitrary pages.
// Discard its scores, origin strings, proposed IDs and all other metadata.
export function recheckEndpoints(input: unknown) {
  const { results } = z
    .object({
      results: z
        .array(z.object({ url: z.string().refine((url) => !!endpoint(url)) }))
        .min(1)
        .max(maxCatalogEntries),
    })
    .parse(input);
  return results.map((row) => row.url);
}

// Only consume literal published V10 endpoints, never infer a path from a host.
// Works with README links, plain text and JSON catalogs with escaped slashes.
export function extract(text: string, origin: string) {
  const matches = text
    .replaceAll("\\/", "/")
    .matchAll(
      /https:\/\/[\w.-]+(?::443)?(?:\/[\w.-]+)*\/api\.php\/provide\/vod(?:\/at\/json)?\/?(?=$|[\s"'<>),，。\]}`|])/gi,
    );
  const result = new Map<string, Candidate>();
  for (const [match] of matches) {
    const url = endpoint(match);
    if (url) result.set(key(url), { url, origin });
    if (result.size >= maxCatalogEntries) break;
  }
  return Array.from(result.values());
}

const searchResult = z.object({
  items: z.array(
    z.object({ full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
  ),
});

export async function discover(
  read: Read,
  catalogs: string[],
  strategy: Strategy,
  visited: Set<string>,
) {
  const sources: { url: string; origin: string }[] = [];
  const found: Candidate[] = [];
  if (catalogs.length) {
    for (const catalog of catalogs) {
      const url = publicUrl(catalog);
      if (endpoint(catalog))
        found.push({ url: url.href, origin: url.hostname });
      else sources.push({ url: url.href, origin: url.hostname });
    }
  } else {
    const search = new URL("https://api.github.com/search/repositories");
    search.searchParams.set(
      "q",
      '"/api.php/provide/vod" in:readme archived:false',
    );
    search.searchParams.set("per_page", "10");
    if (strategy !== "relevance") search.searchParams.set("sort", strategy);
    const response = await read(search.href, "github");
    const { items } = searchResult.parse(JSON.parse(response.body.toString()));
    // Published source collections often contain many more feeds than app READMEs.
    const collection = (name: string) =>
      Number(
        /(?:sources?|config|feeds?|catalog)(?:[-_.]|$)/i.test(
          name.split("/")[1],
        ),
      );
    items.sort((a, b) => collection(b.full_name) - collection(a.full_name));
    for (const { full_name } of items) {
      if (full_name.split("/").some((part) => part === "." || part === ".."))
        continue;
      if (visited.has(full_name)) continue;
      visited.add(full_name);
      sources.push({
        url: `https://raw.githubusercontent.com/${full_name}/HEAD/README.md`,
        origin: `github.com/${full_name}`,
      });
      if (sources.length === 4) break;
    }
  }
  const feeds = await Promise.allSettled(
    sources.map(async ({ url, origin }) => {
      const { body } = await read(url, catalogs.length ? "catalog" : "github");
      return extract(body.toString(), origin);
    }),
  );
  // Interleave catalogs so one large collection cannot fill every probe slot.
  for (let i = 0; i < maxCatalogEntries; i++) {
    for (const feed of feeds) {
      if (feed.status === "fulfilled" && feed.value[i])
        found.push(feed.value[i]);
    }
  }
  return {
    found,
    failed: feeds.filter((feed) => feed.status === "rejected").length,
  };
}

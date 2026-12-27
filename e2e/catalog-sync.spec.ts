import { expect, test } from "@playwright/test";
import { sitemapIndex, sitemapUrls } from "@/lib/catalog-sitemap";
import { flushNotifications, syncSource } from "@/lib/catalog-sync";
import { getPublicHostUrl } from "@/lib/seo";

const item = { id: "1", title: "Series", count: 2 };
const episode = {
  id: 1,
  title: item.title,
  path: "/watch/fixture/1/1",
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  revision: 3,
  active: true,
};

function mockStore() {
  let nextPage = 1;
  let acknowledged = false;
  const writes: string[][] = [];
  return {
    writes,
    getCatalogPage: async () => nextPage,
    saveCatalogPage: async (
      _sourceId: string,
      rows: readonly (typeof item)[],
      next?: number,
    ) => {
      writes.push(rows.map((row) => row.id));
      nextPage = next ?? nextPage;
      return rows.length;
    },
    getPendingCatalogEntries: async () => (acknowledged ? [] : [episode]),
    acknowledgeCatalogEntries: async (
      rows: readonly { id: number; revision: number }[],
    ) => {
      expect(rows).toEqual([episode]);
      acknowledged = true;
      return rows.length;
    },
  };
}

test("refreshes the newest page, retries an unavailable page, then wraps", async () => {
  const store = mockStore();
  const pages: number[] = [];
  let offline = false;
  const source = {
    id: "fixture",
    adapter: {
      getEpisodeCounts: async () => [item],
      getCatalogPage: async (page: number) => {
        pages.push(page);
        if (page === 2 && offline) return null;
        return { items: [{ ...item, id: String(page) }], pageCount: 2 };
      },
    },
  };
  await syncSource(store, source, new Set(["1"]), false);
  expect(pages).toEqual([]);
  await syncSource(store, source, undefined, true);
  expect(await store.getCatalogPage()).toBe(2);
  offline = true;
  expect((await syncSource(store, source, undefined, true)).incomplete).toBe(
    true,
  );
  expect(await store.getCatalogPage()).toBe(2);
  offline = false;
  await syncSource(store, source, undefined, true);
  expect(pages).toEqual([1, 1, 2, 1, 2]);
  expect(await store.getCatalogPage()).toBe(1);
  expect(store.writes).toEqual([["1"], ["1"], ["1"], ["1"], ["2"]]);
});

test("failed notifications remain pending until a batch is accepted", async () => {
  const store = mockStore();
  expect(await flushNotifications(store, async () => false)).toEqual({
    acknowledged: 0,
    retry: true,
  });
  expect(
    await flushNotifications(store, async (paths) => {
      expect(paths).toEqual([episode.path]);
      return true;
    }),
  ).toEqual({ acknowledged: 1, retry: false });
  expect(
    await flushNotifications(store, async () => {
      throw new Error("empty queue");
    }),
  ).toEqual({ acknowledged: 0, retry: false });
});

test("shard indexes use actual timestamps, stable part URLs and localized alternates", () => {
  const index = sitemapIndex([
    { shard: 0, updatedAt: episode.updatedAt },
    { shard: 9, updatedAt: episode.updatedAt },
  ]);
  for (const part of ["home", "0", "9"])
    expect(index).toContain(
      `<loc>${getPublicHostUrl()}/sitemap.xml?part=${part}</loc>`,
    );
  const urls = sitemapUrls([episode]);
  for (const lang of ["en", "zh"]) {
    expect(urls).toContain(
      `<loc>${getPublicHostUrl()}/${lang}${episode.path}</loc>`,
    );
    expect(urls).toContain(`hreflang="${lang}"`);
  }
  for (const xml of [index, urls])
    expect(
      xml.match(/<lastmod>2026-01-01T00:00:00.000Z<\/lastmod>/g),
    ).toHaveLength(2);
  expect(urls).not.toContain("Series");
});

test("no scheduled writes without configuration, no public key or episode shards in private mode", async ({
  request,
}) => {
  expect((await request.post("/api/catalog/sync")).status()).toBe(404);
  expect((await request.get("/indexnow-key.txt")).status()).toBe(404);
  const response = await request.get("/sitemap.xml?part=0");
  const home = await request.get("/sitemap.xml?part=home");
  if (process.env.ACCESS_MODE === "public") {
    expect(response.status()).toBe(404);
    expect((await home.text()).match(/<loc>/g)).toHaveLength(2);
  } else {
    expect(await response.text()).not.toContain("<loc>");
    expect(await home.text()).not.toContain("<loc>");
  }
});

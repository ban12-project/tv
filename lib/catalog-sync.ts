import type { MacCMSAdapter } from "@/lib/adapters/mac-cms-adapter";
import type * as CatalogDB from "@/lib/db/public-catalog";
import type { notifyIndexNow } from "@/lib/indexnow";

type Store = Pick<
  typeof CatalogDB,
  | "saveCatalogPage"
  | "getCatalogPage"
  | "getPendingCatalogEntries"
  | "acknowledgeCatalogEntries"
>;
type Source = {
  id: string;
  adapter: Pick<MacCMSAdapter, "getEpisodeCounts" | "getCatalogPage">;
};

// A transient empty response is common on busy feeds. Retry the read once,
// never the database transaction or a successfully fetched page.
async function readFeed<T>(read: () => Promise<T>, usable: (v: T) => boolean) {
  const first = await read();
  if (usable(first)) return first;
  await new Promise((resolve) => setTimeout(resolve, 250));
  return read();
}

// Refresh new releases every run and walk one older page per opted-in source.
// A missing or bad page is retried at the same cursor on the next run.
export async function syncSource(
  store: Store,
  source: Source,
  recommended: Set<string> | undefined,
  expand: boolean,
  onChange?: (sourceId: string, videoId: string) => void,
) {
  const { id, adapter } = source;
  let changed = 0;
  async function save(
    items: Parameters<Store["saveCatalogPage"]>[1],
    next?: number,
  ) {
    const count = await store.saveCatalogPage(id, items, next);
    changed += count;
    if (count) for (const item of items) onChange?.(id, item.id);
  }
  let failure: "recommendations" | "latest" | "backfill" | undefined;
  const result = () => ({ changed, incomplete: Boolean(failure), failure });
  const pageAt = (page: number) =>
    readFeed(() => adapter.getCatalogPage(page), Boolean);
  if (recommended?.size) {
    const items = await readFeed(
      () => adapter.getEpisodeCounts(recommended),
      (rows) => rows.length > 0,
    );
    if (items.length) await save(items);
    else failure = "recommendations";
  }
  if (expand) {
    const latest = await pageAt(1);
    if (!latest) {
      failure = "latest";
      return result();
    }
    const cursor = await store.getCatalogPage(id);
    const page = cursor > latest.pageCount ? 1 : cursor;
    if (page === 1) {
      await save(latest.items, latest.pageCount > 1 ? 2 : 1);
    } else {
      await save(latest.items);
      const older = await pageAt(page);
      if (!older) {
        failure = "backfill";
        return result();
      }
      // New releases can move page boundaries while requests are in flight.
      const fresh = new Map(latest.items.map((item) => [item.id, item]));
      const items = older.items.map((item) => fresh.get(item.id) ?? item);
      await save(items, page >= older.pageCount ? 1 : page + 1);
    }
  }
  return result();
}

export async function flushNotifications(
  store: Store,
  send: typeof notifyIndexNow,
) {
  // Even if every episode is a different title, two locales × two URLs
  // per entry stays below IndexNow's 10,000-URL cap. Limit calls per run.
  const batchSize = 2000;
  let acknowledged = 0;
  for (let batch = 0; batch < 4; batch++) {
    const pending = await store.getPendingCatalogEntries(batchSize);
    if (!pending.length) break;
    if (!(await send(pending.map((row) => row.path))))
      return { acknowledged, retry: true };
    const count = await store.acknowledgeCatalogEntries(pending);
    acknowledged += count;
    // A newer revision arrived in flight. Leave it for the next sync.
    if (count < pending.length || pending.length < batchSize) break;
  }
  return { acknowledged, retry: false };
}

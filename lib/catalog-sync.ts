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

// Refresh new releases every run and walk one older page per opted-in source.
// A missing or bad page is retried at the same cursor on the next run.
export async function syncSource(
  store: Store,
  source: Source,
  recommended: Set<string> | undefined,
  expand: boolean,
) {
  const { id, adapter } = source;
  let changed = 0;
  let incomplete = false;
  if (recommended?.size) {
    const items = await adapter.getEpisodeCounts(recommended);
    if (items.length) changed += await store.saveCatalogPage(id, items);
    else incomplete = true;
  }
  if (expand) {
    const latest = await adapter.getCatalogPage(1);
    if (!latest) return { changed, incomplete: true };
    const cursor = await store.getCatalogPage(id);
    const page = cursor > latest.pageCount ? 1 : cursor;
    if (page === 1) {
      changed += await store.saveCatalogPage(
        id,
        latest.items,
        latest.pageCount > 1 ? 2 : 1,
      );
    } else {
      changed += await store.saveCatalogPage(id, latest.items);
      const older = await adapter.getCatalogPage(page);
      if (!older) return { changed, incomplete: true };
      // New releases can move page boundaries while requests are in flight.
      const fresh = new Map(latest.items.map((item) => [item.id, item]));
      const items = older.items.map((item) => fresh.get(item.id) ?? item);
      changed += await store.saveCatalogPage(
        id,
        items,
        page >= older.pageCount ? 1 : page + 1,
      );
    }
  }
  return { changed, incomplete };
}

export async function flushNotifications(
  store: Store,
  send: typeof notifyIndexNow,
) {
  const pending = await store.getPendingCatalogEntries(500);
  if (!pending.length) return { acknowledged: 0, retry: false };
  if (!(await send(pending.map((row) => row.path))))
    return { acknowledged: 0, retry: true };
  const acknowledged = await store.acknowledgeCatalogEntries(pending);
  return { acknowledged, retry: false };
}

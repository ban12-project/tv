export const SHARD_SIZE = 10_000;
const MAX_INT = 2_147_483_647;

export type CatalogVideo = { id: string; title: string; count: number };

// Use fixed identity ranges, so a removed episode cannot relocate later pages.
export function catalogShardRange(shard: number) {
  const after = shard * SHARD_SIZE;
  if (!Number.isSafeInteger(shard) || shard < 0 || after >= MAX_INT)
    return null;
  return { after, through: Math.min(MAX_INT, after + SHARD_SIZE) };
}

export function normalizeCatalogPage(
  sourceId: string,
  videos: readonly CatalogVideo[],
  nextPage?: number,
) {
  if (!videos.length) return [];
  if (
    !/^[\w-]+$/.test(sourceId) ||
    (nextPage !== undefined &&
      (!Number.isSafeInteger(nextPage) || nextPage < 1 || nextPage > MAX_INT))
  ) {
    throw new Error("Invalid catalog source or cursor");
  }
  const byId = new Map<string, CatalogVideo>();
  for (const { id, title, count } of videos) {
    if (
      !/^[1-9]\d{0,19}$/.test(id) ||
      !title.trim() ||
      title.includes("\0") ||
      title.length > 500 ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 2000
    ) {
      throw new Error("Invalid catalog title");
    }
    const previous = byId.get(id);
    if (!previous || previous.count < count) {
      byId.set(id, { id, title: title.trim(), count });
    }
  }
  return [...byId.values()];
}

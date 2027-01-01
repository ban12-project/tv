"use server";

import { cacheLife, cacheTag } from "next/cache";
import { posterPath } from "@/lib/poster";

export interface DoubanItem {
  id: string;
  title: string;
  description: string;
  cover_url: string;
  rating: {
    value: number;
    max: number;
    star_count: number;
    count: number;
  };
  card_subtitle: string;
  url: string;
}

export interface DoubanTop250Response {
  count: number;
  subject_collection_items: DoubanItem[];
}

export async function getDoubanTop250(
  start = 0,
  count = 12,
): Promise<DoubanItem[]> {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(count) ||
    start < 0 ||
    count < 1 ||
    count > 50 ||
    start + count > 250
  )
    return [];

  // Catch outside the cache so a failed request can be retried on demand.
  try {
    return (await loadRankings(start, count)).map((item) => ({
      ...item,
      cover_url: posterPath(item.cover_url),
    }));
  } catch {
    console.warn("Douban rankings unavailable.");
    return [];
  }
}

async function loadRankings(start: number, count: number) {
  "use cache";
  cacheLife("hours");
  cacheTag("douban-top250");
  const endpoint = process.env.SUPABASE_ENDPOINT;
  const anonKey = process.env.SUPABASE_ANON_KEY;
  if (!endpoint || !anonKey) return [];

  const url = new URL(`${endpoint}/functions/v1/douban/top250`);
  url.searchParams.set("start", String(start));
  url.searchParams.set("count", String(count));
  const response = await fetch(url, {
    signal: AbortSignal.timeout(3500),
    headers: { Authorization: `Bearer ${anonKey}` },
  });
  if (!response.ok) throw new Error("Ranking request failed");
  const data: DoubanTop250Response = await response.json();
  if (
    !Array.isArray(data.subject_collection_items) ||
    !data.subject_collection_items.length
  )
    throw new Error("Empty ranking response");
  return data.subject_collection_items;
}

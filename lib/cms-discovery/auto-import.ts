import { randomUUID } from "node:crypto";
import type { DiscoveryReport } from "./agent";
import { endpoint } from "./catalog";
import type { Read } from "./http";
import { readComparisonPage } from "./probe";

type Result = DiscoveryReport["results"][number];
export type SourceInsert = {
  id: string;
  name: string;
  url: string;
  type: "json";
};
export type ImportSummary = {
  inserted: string[];
  duplicates: string[];
  rejected: string[];
  comparisonFailures: number;
  failed: boolean;
};

export function passesAutoImport(item: Result) {
  return (
    item.error === null &&
    item.eligible &&
    item.compatible &&
    !item.catalog.partial &&
    item.catalog.sampled >= 5 &&
    item.playback.attempted === 3 &&
    item.playback.successful === 3 &&
    item.playback.corsPassed === 3 &&
    item.playback.failures.length === 0 &&
    !!endpoint(item.url)
  );
}

function overlaps(sample: Set<string>, known: Set<string>) {
  let count = 0;
  for (const digest of sample) {
    if (known.has(digest) && ++count >= 5) return true;
  }
  return false;
}

export async function importMeasuredSources({
  report,
  existing,
  comparisons,
  read,
  insert,
}: {
  report: DiscoveryReport;
  existing: string[];
  comparisons: Map<string, Set<string>>;
  read: Read;
  insert: (rows: SourceInsert[], snapshot: string[]) => Promise<string[]>;
}): Promise<ImportSummary> {
  const summary: ImportSummary = {
    inserted: [],
    duplicates: [],
    rejected: [],
    comparisonFailures: 0,
    failed: false,
  };
  const hosts = new Set(
    existing.flatMap((url) =>
      URL.canParse(url) ? [new URL(url).hostname] : [],
    ),
  );
  const candidates = report.results.filter((item) => {
    if (!passesAutoImport(item) || (comparisons.get(item.url)?.size ?? 0) < 5) {
      summary.rejected.push(item.url);
      return false;
    }
    if (hosts.has(new URL(item.url).hostname)) {
      summary.duplicates.push(item.url);
      return false;
    }
    return true;
  });
  if (!candidates.length) return summary;

  // Match retained rows against existing first pages. One metadata request
  // per public source, with no media fetches and at most four in flight.
  const samples: Set<string>[] = [];
  const urls = [...new Set(existing.filter((url) => endpoint(url)))];
  async function compare() {
    for (let url = urls.pop(); url; url = urls.pop()) {
      try {
        const sample = await readComparisonPage(url, read);
        if (sample.size >= 5) samples.push(sample);
        else summary.comparisonFailures++;
      } catch {
        summary.comparisonFailures++;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, urls.length) }, compare));
  if (summary.comparisonFailures && !samples.length) {
    // A wholesale outage would bypass every cross-domain mirror check.
    summary.failed = true;
    return summary;
  }

  const rows: SourceInsert[] = [];
  for (const item of candidates) {
    const url = item.url;
    const sample = comparisons.get(url);
    if (!sample) continue;
    const host = new URL(url).hostname;
    if (hosts.has(host) || samples.some((known) => overlaps(sample, known))) {
      summary.duplicates.push(url);
      continue;
    }
    hosts.add(host);
    samples.push(sample);
    rows.push({ id: randomUUID(), name: host, url, type: "json" });
  }
  if (rows.length) {
    try {
      summary.inserted = await insert(rows, existing);
      // A concurrent change to the source list must be re-evaluated.
      summary.failed = summary.inserted.length !== rows.length;
    } catch {
      summary.failed = true;
    }
  }
  return summary;
}

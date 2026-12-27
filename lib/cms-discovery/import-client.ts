import { z } from "zod";
import type { DiscoveryReport } from "./agent";
import { passesAutoImport } from "./auto-import";
import { publicUrl } from "./http";
import { endpointDigest, maxImportBatch } from "./import-protocol";

const inventory = z.object({
  known: z.array(z.string().regex(/^[a-f0-9]{64}$/)),
});
const receipt = z.object({
  inserted: z.array(z.string()),
  duplicates: z.array(z.string()),
  rejected: z.array(z.string()),
  comparisonFailures: z.number().int().nonnegative(),
  failed: z.boolean(),
  measured: z.number().int().nonnegative(),
  skippedExisting: z.number().int().nonnegative(),
  timedOut: z.boolean(),
});

export type ImportReceipt = z.infer<typeof receipt>;

export function createImportClient(
  origin: string,
  token: string,
  send = fetch,
) {
  const site = publicUrl(origin);
  if (site.href !== `${site.origin}/` || !/^[0-9a-f]{64}$/.test(token))
    throw new Error("Invalid CMS import configuration");
  const address = new URL("/api/cms/import", site);
  async function request(urls?: string[]) {
    const response = await send(address, {
      method: urls ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(urls ? 100_000 : 15_000),
      body: urls ? JSON.stringify({ urls }) : undefined,
    });
    // Preserve a structured failure receipt for an aborted transaction.
    if (!response.ok && !(urls && response.status === 503))
      throw new Error("CMS import unavailable");
    return response.json();
  }
  async function known() {
    return new Set(inventory.parse(await request()).known);
  }
  return {
    origin: site.origin,
    known,
    async submit(report: DiscoveryReport, batches: ImportReceipt[]) {
      const candidates = report.results.filter(passesAutoImport);
      const urls = new Set(candidates.map((row) => row.url));
      const queue = candidates
        .filter((row) => !row.mirrorOf || !urls.has(row.mirrorOf))
        .map((row) => row.url);
      while (queue.length) {
        const chunk = queue.splice(0, maxImportBatch);
        const summary = receipt.parse(await request(chunk));
        if (
          [
            ...summary.inserted,
            ...summary.duplicates,
            ...summary.rejected,
          ].some((url) => !chunk.includes(url))
        )
          throw new Error("Inconsistent import response");
        batches.push(summary);
        if (summary.failed) break;
      }
      const added = batches.flatMap((batch) => batch.inserted);
      if (!added.length) return 0;
      const current = await known();
      if (!added.every((url) => current.has(endpointDigest(url))))
        throw new Error("CMS insert missing from inventory");
      return added.length;
    },
  };
}

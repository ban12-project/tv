import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import env from "@next/env";
import { z } from "zod";
import {
  defaultSources,
  discoverySettings,
  discoveryTimeout,
  runDiscovery,
} from "../lib/cms-discovery/agent";
import {
  maxCatalogEntries,
  recheckEndpoints,
} from "../lib/cms-discovery/catalog";
import { publicUrl } from "../lib/cms-discovery/http";
import { createImportClient } from "../lib/cms-discovery/import-client";
import {
  discoverySummary,
  type ImportReport,
} from "../lib/cms-discovery/summary";
import { parseEnvCmsSources } from "../lib/features";

env.loadEnvConfig(process.cwd());
try {
  const { values } = parseArgs({
    options: {
      "no-ai": { type: "boolean" },
      "dry-run": { type: "boolean" },
      summary: { type: "boolean" },
      limit: { type: "string" },
      recheck: { type: "string" },
    },
  });
  const previous =
    values.recheck === undefined
      ? undefined
      : recheckEndpoints(JSON.parse(readFileSync(values.recheck, "utf8")));
  const maxSources = z.coerce
    .number()
    .int()
    .min(1)
    .max(maxCatalogEntries)
    .parse(values.limit ?? previous?.length ?? defaultSources);
  const settings = discoverySettings();
  // Retests are always read-only, even with automatic imports enabled.
  const configured = process.env.CMS_DISCOVERY_AUTO_IMPORT === "1";
  const automatic = configured && !previous && !values["dry-run"];
  const origin =
    configured && process.env.CMS_IMPORT_ORIGIN
      ? publicUrl(process.env.CMS_IMPORT_ORIGIN).origin
      : settings.origin;
  let client: ReturnType<typeof createImportClient> | undefined;
  let existingDigests: Set<string> | undefined;
  let importFailed = false;
  if (automatic) {
    try {
      client = createImportClient(
        process.env.CMS_IMPORT_ORIGIN ?? "",
        process.env.CMS_IMPORT_TOKEN ?? "",
      );
      existingDigests = await client.known();
    } catch {
      importFailed = true;
    }
  }
  const report = await runDiscovery({
    ...settings,
    existingDigests,
    origin,
    catalogs: previous ?? settings.catalogs,
    model: values["no-ai"] || previous ? undefined : settings.model,
    maxSources,
    signal: AbortSignal.timeout(
      Math.ceil(maxSources / defaultSources) * discoveryTimeout,
    ),
    existing: previous ? [] : parseEnvCmsSources().map((source) => source.url),
  });
  const imports: ImportReport | undefined = automatic
    ? {
        batches: [],
        verified: 0,
        failed: importFailed,
      }
    : undefined;
  if (client && imports && !imports.failed) {
    try {
      imports.verified = await client.submit(report, imports.batches);
      imports.failed = imports.batches.some((b) => b.failed || b.timedOut);
    } catch {
      imports.failed = true;
    }
  }
  const handled = new Set(
    imports?.batches.flatMap((batch) => [
      ...batch.inserted,
      ...batch.duplicates,
    ]),
  );
  const proposals = report.results
    .filter(
      ({ url, eligible, mirrorOf }) =>
        eligible && !mirrorOf && !handled.has(url),
    )
    .map(({ url }) => ({
      id: randomUUID(),
      name: new URL(url).hostname,
      type: "json",
      url,
    }));
  const output = values.summary
    ? discoverySummary(report, imports)
    : { ...report, proposals, imports };
  console.log(JSON.stringify(output, null, 2));
  if (imports?.failed) {
    console.error(JSON.stringify({ error: "CMS_IMPORT_INCOMPLETE" }));
    process.exitCode = 1;
  }
  if (
    !report.results.some((result) => !result.error) &&
    !(automatic && report.skippedExisting && !report.discovered)
  )
    process.exitCode = 1;
} catch {
  console.error(JSON.stringify({ error: "CMS_DISCOVERY_FAILED" }));
  process.exitCode = 1;
}

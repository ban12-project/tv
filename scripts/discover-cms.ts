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
import { maxCatalogEntries, recheckEndpoints } from "../lib/cms-discovery/catalog";
import { parseEnvCmsSources } from "../lib/features";

env.loadEnvConfig(process.cwd());
try {
  const { values } = parseArgs({
    options: {
      "no-ai": { type: "boolean" },
      limit: { type: "string" },
      recheck: { type: "string" },
    },
  });
  const previous = values.recheck === undefined
    ? undefined
    : recheckEndpoints(JSON.parse(readFileSync(values.recheck, "utf8")));
  const maxSources = z.coerce
    .number()
    .int()
    .min(1)
    .max(maxCatalogEntries)
    .parse(values.limit ?? previous?.length ?? defaultSources);
  const settings = discoverySettings();
  const report = await runDiscovery({
    ...settings,
    catalogs: previous ?? settings.catalogs,
    model: values["no-ai"] || previous ? undefined : settings.model,
    maxSources,
    signal: AbortSignal.timeout(
      Math.ceil(maxSources / defaultSources) * discoveryTimeout,
    ),
    existing: previous ? [] : parseEnvCmsSources().map((source) => source.url),
  });
  const proposals = report.results
    .filter(({ eligible, mirrorOf }) => eligible && !mirrorOf)
    .map(({ url }) => ({
      id: randomUUID(),
      name: new URL(url).hostname,
      type: "json",
      url,
    }));
  console.log(JSON.stringify({ ...report, proposals }, null, 2));
  if (!report.results.some((result) => !result.error)) process.exitCode = 1;
} catch {
  console.error(JSON.stringify({ error: "CMS_DISCOVERY_FAILED" }));
  process.exitCode = 1;
}

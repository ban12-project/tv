import "server-only";
import { insertDiscoveredSources, readSourceUrls } from "@/lib/db/cms-import";
import { discoverySettings, runDiscovery } from "./agent";
import { importMeasuredSources } from "./auto-import";
import { createReader, publicUrl } from "./http";

// Both entry points measure on this server. A CLI submission cannot change
// the probe headers, perform a web search or spend the server's model budget.
export async function discoverAndImport(urls?: string[]) {
  const existing = await readSourceUrls();
  const settings = discoverySettings();
  // Keep the existing deployment check local to the import operation.
  const host = process.env.HOST_URL || process.env.NEXT_PUBLIC_HOST_URL;
  if (!host) throw new Error("Missing CMS site origin");
  publicUrl(new URL(host).origin);
  const comparisons = new Map<string, Set<string>>();
  const report = await runDiscovery({
    ...(urls ? { catalogs: urls } : settings),
    existing,
    comparisons,
  });
  const imports = await importMeasuredSources({
    report,
    existing,
    comparisons,
    read: createReader(AbortSignal.timeout(35_000)),
    insert: insertDiscoveredSources,
  });
  return { report, imports };
}

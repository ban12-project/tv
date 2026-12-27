import "server-only";
import { insertDiscoveredSources, readSourceUrls } from "@/lib/db/cms-import";
import { discoverySettings, runDiscovery } from "./agent";
import { importMeasuredSources } from "./auto-import";
import { createReader, publicUrl } from "./http";

// Both entry points measure on this server. A CLI submission cannot change
// the origin, perform a web search or spend the server's model budget.
export async function discoverAndImport(urls?: string[]) {
  const existing = await readSourceUrls();
  const settings = discoverySettings();
  if (!settings.origin) throw new Error("Missing CMS site origin");
  const origin = publicUrl(settings.origin).origin;
  const comparisons = new Map<string, Set<string>>();
  const report = await runDiscovery({
    ...(urls ? { catalogs: urls, origin } : settings),
    existing,
    comparisons,
  });
  const imports = await importMeasuredSources({
    report,
    existing,
    comparisons,
    read: createReader(AbortSignal.timeout(35_000), origin),
    insert: insertDiscoveredSources,
  });
  return { report, imports };
}

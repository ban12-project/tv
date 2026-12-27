"use server";

import { updateTag } from "next/cache";
import { getApiSources } from "@/lib/actions/cms";
import { requireRegisteredUser } from "@/lib/auth-utils";
import {
  type DiscoveryReport,
  discoverySettings,
  runDiscovery,
} from "@/lib/cms-discovery/agent";
import type { ImportSummary } from "@/lib/cms-discovery/auto-import";
import { discoverAndImport } from "@/lib/cms-discovery/server";
import { hasCmsAutoImport, hasCmsDiscovery } from "@/lib/features";

type Result =
  | { report: DiscoveryReport; imports?: ImportSummary }
  | { error: "unauthorized" | "busy" | "failed" };

// Limit concurrent work and API spending on this server instance. The browser
// cannot supply catalogs, URLs, credentials, instructions, or budget overrides.
let nextRun = 0;
export async function discoverCmsSources(): Promise<Result> {
  if (!hasCmsDiscovery()) return { error: "unauthorized" };
  try {
    await requireRegisteredUser();
  } catch {
    return { error: "unauthorized" };
  }
  if (Date.now() < nextRun) return { error: "busy" };
  nextRun = Date.now() + 60_000;
  try {
    if (hasCmsAutoImport()) {
      const result = await discoverAndImport();
      if (result.imports.inserted.length) updateTag("api-sources");
      return result;
    }
    const existing = (await getApiSources()).map(({ url }) => url);
    const report = await runDiscovery({ ...discoverySettings(), existing });
    return { report };
  } catch {
    return { error: "failed" };
  }
}

import { randomUUID } from "node:crypto";
import env from "@next/env";
import { discoverySettings, runDiscovery } from "../lib/cms-discovery/agent";
import { parseEnvCmsSources } from "../lib/features";

env.loadEnvConfig(process.cwd());
try {
  const settings = discoverySettings();
  const report = await runDiscovery({
    ...settings,
    model: process.argv.includes("--no-ai") ? undefined : settings.model,
    existing: parseEnvCmsSources().map((source) => source.url),
  });
  const proposals = report.results
    .filter(({ eligible }) => eligible)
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

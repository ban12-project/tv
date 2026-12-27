import { isStepCount, type LanguageModel, ToolLoopAgent, tool } from "ai";
import { z } from "zod";
import { getTextModel, textProviderOptions } from "../ai/providers";
import {
  type Candidate,
  discover,
  key,
  type Strategy,
  strategies,
} from "./catalog";
import { createReader, publicUrl, type Read } from "./http";
import { type Measurement, probe } from "./probe";

const maxSources = 6;
const maxSearches = 2;

export function discoverySettings() {
  const raw = process.env.CMS_DISCOVERY_CATALOGS?.trim();
  const catalogs = raw
    ? z.array(z.string()).min(1).max(4).parse(JSON.parse(raw))
    : [];
  for (const value of catalogs) publicUrl(value);
  const model = getTextModel();
  const host = process.env.HOST_URL || process.env.NEXT_PUBLIC_HOST_URL;
  const origin = host ? new URL(host).origin : undefined;
  return { catalogs, model, origin };
}

export async function runDiscovery({
  existing,
  catalogs = [],
  model,
  origin,
  signal = AbortSignal.timeout(55_000),
  read = createReader(signal, origin),
}: {
  existing: string[];
  catalogs?: string[];
  model?: LanguageModel;
  origin?: string;
  signal?: AbortSignal;
  read?: Read;
}) {
  const known = new Set(existing.map(key));
  const visited = new Set<string>();
  const candidates = new Map<string, Candidate>();
  const tried = new Set<string>();
  const measurements: Measurement[] = [];
  const searches = new Set<Strategy>();
  let failedCatalogs = 0;
  const skipped = new Set<string>();
  const canSearch = () => searches.size < (catalogs.length ? 1 : maxSearches);
  const pending = () =>
    [...candidates.values()].filter((c) => !tried.has(c.url));
  const done = () =>
    signal.aborted ||
    tried.size >= maxSources ||
    (!canSearch() && !pending().length);

  async function search(strategy: Strategy) {
    if (!canSearch() || searches.has(strategy) || signal.aborted) return;
    searches.add(strategy);
    try {
      const { found, failed } = await discover(
        read,
        catalogs,
        strategy,
        visited,
      );
      failedCatalogs += failed;
      for (const candidate of found) {
        const id = key(candidate.url);
        if (known.has(id)) {
          skipped.add(id);
        } else if (!candidates.has(id)) candidates.set(id, candidate);
      }
    } catch {
      failedCatalogs++;
    }
  }

  async function measure(order: "listed" | "newest") {
    if (done()) return [];
    const queue = pending();
    if (order === "newest") queue.reverse();
    const batch = queue.slice(0, Math.min(2, maxSources - tried.size));
    for (const item of batch) tried.add(item.url);
    const results = await Promise.all(batch.map((item) => probe(item, read)));
    measurements.push(...results);
    return results.map((m) => ({
      score: m.score,
      eligible: m.eligible,
      risk: m.content.risk,
      error: m.error,
    }));
  }

  const status = () => ({
    searches: [...searches],
    canSearch: canSearch(),
    remaining: pending().length,
    budget: maxSources - tried.size,
    failedCatalogs,
    usable: measurements.filter((m) => m.eligible).length,
  });
  let mode: "agent" | "fallback" | "rules" = model ? "agent" : "rules";
  if (model) {
    // Only numerical summaries and enums enter model context, never remote
    // text, catalog URLs, titles, signed links or operator configuration.
    const agent = new ToolLoopAgent({
      model,
      instructions: `Discover diverse MacCMS sources. Use search first. Measure a batch before broadening your search. If candidates fail, repeat, broaden with an unused search order and prioritize the new results. Use the budget. Stop when exhausted. Never make up measurements. ${catalogs.length ? "A single configured directory search is available." : "Up to two public GitHub searches are available."}`,
      tools: {
        search: tool({
          description:
            "Read published catalogs, ordered by relevance, recent updates or stars. Each order can be used once.",
          inputSchema: z.object({ strategy: z.enum(strategies) }),
          execute: async ({ strategy }) => {
            await search(strategy);
            return status();
          },
        }),
        measure: tool({
          description:
            "Evaluate up to two untested sources. listed takes the front, newest takes the latest additions.",
          inputSchema: z.object({ order: z.enum(["listed", "newest"]) }),
          execute: async ({ order }) => ({
            results: await measure(order),
            ...status(),
          }),
        }),
      },
      providerOptions: textProviderOptions,
      maxRetries: 0,
      maxOutputTokens: 512,
      toolCallConcurrency: 1,
      stopWhen: [isStepCount(5), done],
      prepareStep: () => ({
        toolChoice: pending().length
          ? canSearch()
            ? "required"
            : { type: "tool", toolName: "measure" }
          : { type: "tool", toolName: "search" },
      }),
    });
    try {
      await agent.generate({
        prompt: "Find and evaluate new sources.",
        abortSignal: signal,
      });
    } catch {
      mode = "fallback";
    }
    if (!done()) mode = "fallback";
  }
  // Deterministic coverage even without credentials, after a provider error
  // or when the model ends without calling tools. Budgets are shared.
  while (!done()) {
    if (pending().length) await measure("listed");
    else {
      const next = strategies.find((s) => !searches.has(s));
      if (!next) break;
      await search(next);
    }
  }

  return {
    measuredAt: new Date().toISOString(),
    mode,
    timedOut: signal.aborted,
    discovered: candidates.size,
    skippedExisting: skipped.size,
    failedCatalogs,
    results: measurements.sort(
      (a, b) =>
        Number(b.eligible) - Number(a.eligible) ||
        b.score - a.score ||
        a.url.localeCompare(b.url),
    ),
  };
}

export type DiscoveryReport = Awaited<ReturnType<typeof runDiscovery>>;

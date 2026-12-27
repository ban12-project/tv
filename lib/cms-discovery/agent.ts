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
import { endpointDigest } from "./import-protocol";
import { type Measurement, probe } from "./probe";
import { discoverWeb } from "./search";

export const defaultSources = 6;
export const discoveryTimeout = 55_000;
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
  return {
    catalogs,
    model,
    origin,
    webSearch: process.env.CMS_DISCOVERY_WEB_SEARCH === "1",
    searxng: process.env.CMS_DISCOVERY_SEARXNG_URL?.trim(),
  };
}

export async function runDiscovery({
  existing,
  existingDigests,
  comparisons,
  catalogs = [],
  model,
  origin,
  webSearch,
  searxng,
  maxSources = defaultSources,
  signal = AbortSignal.timeout(discoveryTimeout),
  read = createReader(signal, origin),
}: {
  existing: string[];
  existingDigests?: Set<string>;
  comparisons?: Map<string, Set<string>>;
  catalogs?: string[];
  model?: LanguageModel;
  origin?: string;
  webSearch?: boolean;
  searxng?: string;
  maxSources?: number;
  signal?: AbortSignal;
  read?: Read;
}) {
  const known = new Set(existing.map(key));
  const visited = new Set<string>();
  const candidates = new Map<string, Candidate>();
  const tried = new Set<string>();
  const measurements: Measurement[] = [];
  const samples = new Map<string, string>();
  const searches = new Set<Strategy>();
  let failedCatalogs = 0;
  const failedEngines: string[] = [];
  const webFound = new Set<string>();
  const useWeb = !catalogs.length && !!((webSearch && model) || searxng);
  const skipped = new Set<string>();
  const canSearch = () => searches.size < (catalogs.length ? 1 : maxSearches);
  const pending = () =>
    [...candidates.values()].filter((c) => !tried.has(c.url));
  const done = () =>
    signal.aborted ||
    tried.size >= maxSources ||
    (!canSearch() && !pending().length);
  // The CLI can extend deterministic measurement without extra model calls.
  const agentDone = () => done() || tried.size >= defaultSources;

  async function search(strategy: Strategy) {
    if (!canSearch() || searches.has(strategy) || signal.aborted) return;
    searches.add(strategy);
    const [publication, web] = await Promise.all([
      discover(read, catalogs, strategy, visited).catch(() => ({
        found: [],
        failed: 1,
      })),
      useWeb && searches.size === 1
        ? discoverWeb(read, signal, webSearch ? model : undefined, searxng)
        : undefined,
    ]);
    failedCatalogs += publication.failed + (web?.failed ?? 0);
    if (web) failedEngines.push(...web.failedEngines);
    const feeds = [publication.found, web?.found ?? []];
    // Give web leads a share of even the smallest default measurement budget.
    const length = Math.max(...feeds.map((f) => f.length));
    for (let i = 0; i < length; i++) {
      for (const feed of feeds) {
        const candidate = feed[i];
        if (!candidate) continue;
        const id = key(candidate.url);
        if (known.has(id) || existingDigests?.has(endpointDigest(id))) {
          skipped.add(id);
        } else {
          if (feed === web?.found) webFound.add(id);
          if (!candidates.has(id)) candidates.set(id, candidate);
        }
      }
    }
  }

  async function measure(order: "listed" | "newest") {
    if (done()) return [];
    const queue = pending();
    if (order === "newest") queue.reverse();
    const batch = queue.slice(0, Math.min(2, maxSources - tried.size));
    for (const item of batch) tried.add(item.url);
    const results = await Promise.all(
      batch.map((item) =>
        probe(item, read, (id) => samples.set(item.url, id), comparisons),
      ),
    );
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
    budget: Math.max(0, Math.min(maxSources, defaultSources) - tried.size),
    failedCatalogs,
    usable: measurements.filter((m) => m.eligible).length,
  });
  let mode: "agent" | "fallback" | "rules" = model ? "agent" : "rules";
  if (model) {
    // Only numerical summaries and enums enter model context, never remote
    // text, catalog URLs, titles, signed links or operator configuration.
    const agent = new ToolLoopAgent({
      model,
      instructions: `Discover diverse MacCMS sources. Use search first. Measure a listed batch before broadening your search. If candidates fail, repeat, broaden with an unused search order and prioritize the new results. Use the budget. Stop when exhausted. Never make up measurements. ${catalogs.length ? "A single configured directory search is available." : "Up to two public GitHub searches are available."} ${useWeb ? "The first search also includes web results." : ""}`,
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
      stopWhen: [isStepCount(5), agentDone],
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
    if (!agentDone()) mode = "fallback";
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

  const leaders = new Map<string, string>();
  const startup = (item: Measurement) =>
    (item.error === null ? item.playback.startupMs : null) ??
    Number.MAX_SAFE_INTEGER;
  return {
    measuredAt: new Date().toISOString(),
    mode,
    timedOut: signal.aborted,
    discovered: candidates.size,
    webDiscovered: useWeb ? webFound.size : null,
    failedEngines,
    skippedExisting: skipped.size,
    failedCatalogs,
    results: measurements
      .sort(
        (a, b) =>
          Number(b.eligible) - Number(a.eligible) ||
          b.score - a.score ||
          startup(a) - startup(b) ||
          a.url.localeCompare(b.url),
      )
      .map((item) => {
        const sample = samples.get(item.url);
        const mirrorOf = sample && leaders.get(sample);
        if (sample && !mirrorOf) leaders.set(sample, item.url);
        return { ...item, mirrorOf: mirrorOf ?? null };
      }),
  };
}

export type DiscoveryReport = Awaited<ReturnType<typeof runDiscovery>>;

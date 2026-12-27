import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpenAI } from "@ai-sdk/openai";
import { parseEpisodes } from "../adapters/util";
import { runDiscovery } from "./agent";
import { extract, recheckEndpoints } from "./catalog";
import {
  createReader,
  ProbeError,
  publicAddress,
  publicUrl,
  type Read,
  vettedAddresses,
} from "./http";
import { measurePlayback } from "./playback";
import { probe } from "./probe";
import { discoverWeb } from "./search";

const url = "https://studio.fixture.org/api.php/provide/vod/";
const candidate = { url, origin: "feed.fixture.org" };
const catalog = "https://feed.fixture.org/catalog.json";
const playlist = "https://cdn.fixture.org/master.m3u8?token=secret";
const video = {
  vod_id: "123",
  vod_name: "Sample",
  vod_play_url: `Main$${playlist}`,
  type_name: "电影",
  vod_year: "2024",
  vod_pic: "",
};
const detail = { code: 1, total: "5319", pagecount: 1, list: [video] };
const ts = Buffer.alloc(564);
for (const offset of [0, 188, 376]) ts[offset] = 0x47;
function data(url: string, body: unknown, cors = true) {
  return {
    url,
    body: Buffer.isBuffer(body)
      ? body
      : Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
    cors,
  };
}
const read: Read = async (address, kind) => {
  if (kind === "catalog")
    return data(address, [{ api: url }, { api: url.slice(0, -1) }]);
  if (kind === "api") return data(address, detail);
  if (kind === "playlist" && address === playlist)
    return data(
      address,
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000\nsub/media.m3u8",
    );
  if (address === "https://cdn.fixture.org/sub/media.m3u8")
    return data(address, "#EXTM3U\n#EXTINF:6,\nchunk.ts");
  if (address === "https://cdn.fixture.org/sub/chunk.ts")
    return data(address, ts);
  throw new Error("unexpected request");
};

test("published endpoint parsing rejects credentials, queries and non-API links", () => {
  const text = [
    url,
    url.replaceAll("/", "\\/"),
    url.slice(0, -1),
    `${url}?token=x`,
    `${url}admin`,
    url.replace("studio", "pw@studio"),
    url.replace("studio.fixture.org", "127.0.0.1"),
    "https://unrelated.org",
  ].join("\n");
  const parsed = extract(text, "feed");
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].url, url.slice(0, -1));
  assert.equal(extract(`${url}?token=x`, "feed").length, 0);
  assert.equal(extract(`${url}at/xml`, "feed").length, 0);
  assert.equal(extract(`${url}at/json\n${url}`, "feed").length, 1);
  assert.equal(extract(`${url}at/json`, "feed")[0].url, `${url}at/json`);
});

test("Fake-IP fallback is opt-in and only pins validated public answers", async () => {
  const addresses = (...ips: string[]) =>
    ips.map((address) => ({ address, family: 4 }));
  const fake = addresses("198.18.0.1", "198.19.255.254");
  const safe = addresses("1.1.1.1");
  let calls = 0;
  const resolve = async () => {
    calls++;
    return safe;
  };
  await assert.rejects(vettedAddresses(fake), ProbeError);
  assert.equal(await vettedAddresses(safe, resolve), safe);
  for (const other of ["10.0.0.1", "1.1.1.1", "127.0.0.1", "198.20.0.1"]) {
    await assert.rejects(
      vettedAddresses([...fake, ...addresses(other)], resolve),
      ProbeError,
    );
  }
  assert.equal(calls, 0);
  assert.equal(await vettedAddresses(fake, resolve), safe);
  assert.equal(calls, 1);
  for (const unsafe of [
    [],
    fake,
    addresses("bad"),
    addresses("1.1.1.1", "169.254.169.254"),
  ]) {
    await assert.rejects(
      vettedAddresses(fake, async () => unsafe),
      ProbeError,
    );
  }
  await assert.rejects(
    vettedAddresses(fake, async () => {
      throw new Error("DNS unavailable");
    }),
    /DNS unavailable/,
  );
});

test("public address policy rejects local, metadata, reserved, mapped and transition addresses", async () => {
  for (const ip of [
    "0.0.0.0",
    "127.0.0.1",
    "10.2.2.1",
    "169.254.169.254",
    "100.64.0.1",
    "172.17.1.1",
    "192.168.1.10",
    "198.18.0.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "64:ff9b::a00:1",
    "2002:0a00:0001::",
    "2001:db8::1",
  ])
    assert.equal(publicAddress(ip), false, ip);
  for (const ip of ["1.1.1.1", "2606:4700:4700::1111"])
    assert.equal(publicAddress(ip), true);
  for (const bad of [
    "http://fixture.org",
    "file:///etc/hosts",
    "https://localhost",
    "https://0x7f000001",
    "https://[::1]",
    "https://foo:pw@fixture.org",
    "https://fixture.org:444",
  ])
    assert.throws(() => publicUrl(bad));
  const request = createReader(AbortSignal.abort());
  await assert.rejects(request(url, "api"), { name: "AbortError" });
  await assert.rejects(
    createReader(new AbortController().signal)(url, "github"),
    ProbeError,
  );
});

test("signed playlist parameters survive the actual player parser and relative variants", async () => {
  assert.deepEqual(
    parseEpisodes(`HD$${playlist}#2$https://cdn.fixture.org/2.m3u8`).map(
      (e) => e.url,
    ),
    [playlist, "https://cdn.fixture.org/2.m3u8"],
  );
  const report = await probe(candidate, read);
  assert.equal(report.error, null);
  assert.equal(report.eligible, true);
  assert.equal(report.playback.corsPassed, 1);
  assert.ok(report.playback.kbps && report.playback.startupMs);
  assert.equal(report.catalog.reportedTotal, 5319);
  assert.doesNotMatch(JSON.stringify(report), /secret|Sample|cdn\.fixture/);
});

test("recheck accepts only a bounded set of published, parameter-free HTTPS endpoints", () => {
  const results = [{ url, score: 100, origin: "ignored", eligible: true }];
  assert.deepEqual(recheckEndpoints({ results }), [url]);
  for (const value of [
    [],
    Array(81).fill(results[0]),
    [{ url: catalog }],
    [{ url: `${url}?token=secret` }],
    [{ url: "https://127.0.0.1/api.php/provide/vod/" }],
  ])
    assert.throws(() => recheckEndpoints({ results: value }));
});

test("category, title and tags exclude unsafe rows before any media request", async () => {
  for (const [category, name, tag, expected] of [
    ["成人影片", "Sample", "", "detected"],
    ["电影", "成 人 专 区", "", "detected"],
    ["电影", "Sample", "R１８", "suspected"],
    ["伦理片", "Sample", "", "suspected"],
    ["", "Sample", "", "unknown"],
  ]) {
    let media = 0;
    const report = await probe(candidate, async (address, kind) => {
      if (kind !== "api") media++;
      return data(address, {
        ...detail,
        class: [{ type_name: category }],
        list: [{ ...video, type_name: "", vod_name: name, vod_tag: tag }],
      });
    });
    assert.equal(report.content.risk, expected);
    assert.equal(report.eligible, false);
    assert.equal(media, 0);
  }
});

test("a flagged middle-page item does not disqualify the normal first page", async () => {
  const result = await probe(candidate, async (address, kind) => {
    if (kind !== "api") return read(address, kind);
    const middle = new URL(address).searchParams.get("pg") === "51";
    return data(address, {
      ...detail,
      pagecount: "100",
      list: middle
        ? [
            {
              ...video,
              vod_id: 456,
              vod_name: "Second",
              vod_year: 2020,
              type_name: "成人片",
              vod_play_url: "Main$https://excluded.fixture.org/skipped.m3u8",
            },
          ]
        : [video],
    });
  });
  assert.equal(result.error, null);
  assert.equal(result.catalog.reviewed, 2);
  assert.equal(result.catalog.excluded, 1);
  assert.equal(result.catalog.sampled, 1);
  assert.equal(result.catalog.uniqueTitles, 1);
  assert.equal(result.catalog.years, 1);
  assert.equal(result.content.risk, "detected");
  assert.equal(result.playback.attempted, 1);
  assert.equal(result.eligible, true);
});

test("mixed sources retain only ordinary categories, ignoring excluded streams and mismatched IDs", async () => {
  const opened: string[] = [];
  const result = await probe(candidate, async (address, kind) => {
    if (kind !== "api") {
      opened.push(address);
      return read(address, kind);
    }
    const listing = address.includes("ac=list");
    const hidden = {
      ...video,
      vod_play_url: "Main$https://excluded.fixture.org/skip.m3u8",
    };
    return data(address, {
      ...detail,
      class: listing
        ? [
            { type_id: 1, type_name: "电影" },
            { type_id: "2", type_name: "伦理片" },
            { type_id: 3, type_name: "剧情片", type_pid: 2 },
            { type_id: 4, type_name: "其他" },
          ]
        : undefined,
      list: [
        { ...video, type_id: 1 },
        { ...hidden, vod_id: 2, type_id: 2 },
        { ...hidden, vod_id: 3, type_id: "3" },
        { ...hidden, vod_id: 4, type_id: 4, type_name: "其他" },
        { ...hidden, vod_id: 5, type_id: 1, vod_tag: "R-18" },
        {
          ...hidden,
          vod_id: 6,
          type_id: 1,
          vod_name: listing ? "成人专区" : "Renamed",
        },
        { ...hidden, vod_id: 7, type_id: 2, vod_play_url: null },
      ],
    });
  });
  assert.equal(result.error, null);
  assert.equal(result.content.risk, "detected");
  assert.equal(result.catalog.excludedCategories, 3);
  assert.equal(result.catalog.excluded, 6);
  assert.equal(result.catalog.reviewed, 7);
  assert.equal(result.catalog.sampled, 1);
  assert.equal(result.catalog.hlsTitles, 1);
  assert.equal(result.catalog.categories, 1);
  assert.equal(result.eligible, true);
  assert.equal(result.playback.attempted, 1);
  assert.ok(
    opened.length > 0 &&
      opened.every((u) => new URL(u).hostname === "cdn.fixture.org"),
  );
  assert.doesNotMatch(
    JSON.stringify(result),
    /Renamed|fixture.org\/skip|secret/,
  );
});

test("invalid, partial, incompatible or CORS-blocked catalogs cannot be selected", async () => {
  for (const mode of [
    "html",
    "empty",
    "partial",
    "unmapped",
    "malformed",
    "cors",
  ]) {
    const report = await probe(candidate, async (address, kind) => {
      if (kind !== "api")
        return { ...(await read(address, kind)), cors: mode !== "cors" };
      if (mode === "partial" && address.includes("ac=list")) throw new Error();
      if (mode === "unmapped")
        return data(address, { ...detail, list: [{ ...video, type_id: 1 }] });
      if (mode === "malformed")
        return data(address, {
          ...detail,
          list: [{ ...video, vod_play_url: null }],
        });
      if (mode === "empty") return data(address, { ...detail, list: [] });
      return data(address, mode === "html" ? "<html>" : detail);
    });
    assert.equal(report.eligible, false, mode);
    if (mode === "partial" || mode === "unmapped") {
      assert.equal(report.content.risk, "unknown");
      assert.equal(report.error, null);
      assert.equal(report.playback.attempted, 0);
    }
    if (mode === "cors") {
      assert.equal(report.error, null);
      assert.equal(report.playback.successful, 1);
    }
  }
});

test("playlist validation rejects empty, encrypted, nested private URLs and fake media", async () => {
  const result = await measurePlayback(
    async (address) => {
      if (address.endsWith("empty"))
        return data(address, "#EXTM3U\n#EXT-X-ENDLIST");
      if (address.endsWith("encrypted"))
        return data(
          address,
          "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128\n#EXTINF:2,\nx.ts",
        );
      if (address.endsWith("private"))
        return data(address, "#EXTM3U\n#EXTINF:2,\nhttps://127.0.0.1/seg.ts");
      if (address.endsWith("bad"))
        return data(address, "#EXTM3U\n#EXTINF:2,\nx.ts");
      return data(address, "<html>200 OK</html>");
    },
    ["empty", "encrypted", "private", "bad"].map(
      (v) => `https://cdn.fixture.org/${v}`,
    ),
  );
  assert.deepEqual(result.failures, [
    "invalid",
    "unsupported",
    "blocked",
    "invalid",
  ]);
  assert.equal(result.startupMs, null);
});

test("AI SDK 7 calls search then measure through Responses, with no untrusted text in prompts", async () => {
  const calls: string[] = [];
  const model = createOpenAI({
    apiKey: "fixture",
    baseURL: "https://model.fixture.org",
    fetch: async (_req, options) => {
      calls.push(String(options?.body));
      const first = calls.length === 1;
      return Response.json({
        output: [
          {
            id: `fc_${calls.length}`,
            call_id: `call_${calls.length}`,
            type: "function_call",
            name: first ? "search" : "measure",
            arguments: JSON.stringify(
              first ? { strategy: "relevance" } : { order: "listed" },
            ),
          },
        ],
      });
    },
  }).responses("gpt-6.1-terra");
  const report = await runDiscovery({
    existing: [],
    catalogs: [catalog],
    model,
    read,
  });
  assert.equal(report.mode, "agent");
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(calls[0]).store, false);
  assert.doesNotMatch(calls.join(""), /fixture\.org|secret|Sample/);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].eligible, true);
});

test("failed models fall back to bounded GitHub discovery, deduping existing sources and isolating failures", async () => {
  const model = createOpenAI({
    apiKey: "fixture",
    baseURL: "https://model.fixture.org",
    fetch: async () => new Response(null, { status: 503 }),
  }).responses("gpt-6.1-terra");
  const starts: string[] = [];
  const report = await runDiscovery({
    existing: [url],
    model,
    read: async (address, kind) => {
      if (address.startsWith("https://api.github.com/search/"))
        return data(address, { items: [{ full_name: "org/feed" }] });
      if (kind === "github")
        return data(address, [
          url.slice(0, -1),
          ...Array.from({ length: 9 }, (_, i) =>
            url.replace("studio", `studio${i}`),
          ),
        ]);
      if (kind === "api" && address.includes("ac=list")) starts.push(address);
      if (address.includes("studio0")) throw new ProbeError("blocked");
      return read(address, kind);
    },
  });
  assert.equal(report.mode, "fallback");
  assert.equal(report.skippedExisting, 1);
  assert.equal(starts.length, 6);
  assert.equal(report.results.length, 6);
  assert.equal(report.results.at(-1)?.error, "blocked");
  assert.equal(report.results[0].eligible, true);
});

test("fragmented MP4 requires an initialization map and checks its CORS too", async () => {
  const samples = await measurePlayback(
    async (address, kind) => {
      if (kind === "playlist")
        return data(
          address,
          '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:3,\nmain.m4s',
        );
      const init = address.endsWith("/init.mp4");
      const bytes = Buffer.alloc(96);
      bytes.write(init ? "ftyp" : "moof", 4);
      return data(address, bytes, !init);
    },
    [playlist],
  );
  assert.equal(samples.successful, 1);
  assert.equal(samples.corsPassed, 0);
});

test("cancelled runs and pre-existing URLs avoid unnecessary requests", async () => {
  const existing = [url.replace("studio", "STUDIO")];
  let calls = 0;
  const stub: Read = async (address, kind) => {
    calls++;
    return read(address, kind);
  };
  const cancelled = await runDiscovery({
    existing,
    read: stub,
    signal: AbortSignal.abort(),
  });
  assert.equal(cancelled.timedOut, true);
  const report = await runDiscovery({
    existing,
    read: stub,
    catalogs: [url, url.slice(0, -1)],
  });
  assert.equal(report.skippedExisting, 1);
  assert.equal(report.results.length, 0);
  assert.equal(calls, 0);
});

test("web search reads retrieved sources only, ignores generated links and cannot follow arbitrary schemes", async () => {
  const calls: string[] = [];
  const model = createOpenAI({
    apiKey: "fixture",
    baseURL: "https://model.fixture.org",
    fetch: async (_request, options) => {
      calls.push(String(options?.body));
      return Response.json({
        output: [
          {
            id: "ws_1",
            type: "web_search_call",
            status: "completed",
            action: {
              type: "search",
              query: "MacCMS",
              sources: [
                catalog,
                catalog,
                "https://127.0.0.1/",
                "file:///tmp",
                `${url}?token=x`,
              ].map((url) => ({ type: "url", url })),
            },
          },
          {
            id: "msg_1",
            type: "message",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: url.replace("studio", "made-up"),
                annotations: [],
              },
            ],
          },
        ],
      });
    },
  }).responses("gpt-6.1-terra");
  const fetched: string[] = [];
  const result = await discoverWeb(
    async (u, kind) => {
      fetched.push(u);
      return read(u, kind);
    },
    new AbortController().signal,
    model,
  );
  assert.equal(result.failed, 0);
  assert.deepEqual(fetched, [catalog]);
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0]);
  assert.equal(body.max_tool_calls, 1);
  assert.equal(body.store, false);
  assert.match(calls[0], /api\.php\/provide\/vod/);
  assert.equal(result.found.length, 1);
  assert.equal(result.found[0].origin, "OpenAI · feed.fixture.org");
  assert.doesNotMatch(JSON.stringify(result), /made-up|token/);
});

test("SearXNG merges public search results when GitHub fails and never searches configured catalogs", async () => {
  const searxng = "https://search.fixture.org";
  const requests: string[] = [];
  const searchRead: Read = async (u, kind) => {
    if (kind === "github") throw new ProbeError("http");
    if (u.startsWith(searxng)) {
      requests.push(u);
      return data(u, {
        results: [
          { url, engines: ["bing", "baidu", "untrusted"] },
          { url: catalog, engines: ["google"] },
          {
            url: "http://url/?q=opaque",
            content: url.replace("studio", "snippet"),
            engines: ["google"],
          },
          {
            url: "https://unrelated.fixture.org/",
            title: "Unrelated search result",
          },
          { url: "http://not-https.org/" },
          { url: "https://user:pw@secret.org" },
        ],
        unresponsive_engines: [
          ["baidu", "untrusted"],
          ["untrusted", "details"],
        ],
      });
    }
    return read(u, kind);
  };
  const report = await runDiscovery({
    existing: [],
    searxng,
    read: searchRead,
  });
  assert.equal(requests.length, 1);
  const request = new URL(requests[0]);
  assert.equal(request.pathname, "/search");
  assert.equal(request.searchParams.get("engines"), "google,bing,baidu");
  assert.equal(request.searchParams.get("format"), "json");
  assert.match(
    request.searchParams.get("q") ?? "",
    /\/api\.php\/provide\/vod\//,
  );
  assert.equal(report.webDiscovered, 2);
  assert.deepEqual(report.failedEngines, ["baidu"]);
  assert.equal(report.results.length, 2);
  assert.equal(report.results[0].eligible, true);
  assert.doesNotMatch(JSON.stringify(report), /untrusted/);
  const custom = await runDiscovery({
    existing: [],
    catalogs: [url],
    searxng,
    read: searchRead,
  });
  assert.equal(custom.webDiscovered, null);
  assert.equal(requests.length, 1);
});

test("matching sample IDs, titles and streams mark mirrors while retaining per-domain speed", async () => {
  const sources = [
    url,
    url.replace("studio", "mirror"),
    url.replace("studio", "different"),
  ];
  const report = await runDiscovery({
    existing: [],
    catalogs: sources,
    read: async (address, kind) => {
      if (kind !== "api") return read(address, kind);
      return data(address, {
        ...detail,
        list: Array.from({ length: 5 }, (_, i) => ({
          ...video,
          vod_id: i + 1,
          vod_name: `title${i}`,
          vod_play_url:
            address.includes("different") && i === 1 ? "" : video.vod_play_url,
        })),
      });
    },
  });
  assert.equal(report.results.filter((r) => r.eligible).length, 3);
  const mirrors = report.results.filter((r) => r.mirrorOf);
  assert.equal(mirrors.length, 1);
  assert.equal(new Set([mirrors[0].url, mirrors[0].mirrorOf]).size, 2);
  assert.deepEqual(
    new Set([mirrors[0].url, mirrors[0].mirrorOf]),
    new Set(sources.slice(0, 2)),
  );
  assert.doesNotMatch(JSON.stringify(report), /title0|secret|cdn\.fixture/);
});

test("web documents share a four-host cap, tolerate a failed provider and skip unrelated links", async () => {
  const model = createOpenAI({
    apiKey: "fixture",
    baseURL: "https://model.fixture.org",
    fetch: async () => new Response(null, { status: 403 }),
  }).responses("gpt-6.1-terra");
  const pages: string[] = [];
  const result = await discoverWeb(
    async (address, kind) => {
      assert.equal(kind, "catalog");
      if (new URL(address).hostname === "search.fixture.org")
        return data(address, {
          results: [
            { url: "https://offtopic.fixture.org/", title: "no feeds here" },
            { url: "https://host0.fixture.org/readme", title: "MacCMS" },
            ...Array.from({ length: 10 }, (_, i) => ({
              url: `https://host${i}.fixture.org/doc`,
              title: "MacCMS",
            })),
          ],
        });
      pages.push(new URL(address).hostname);
      return data(address, url);
    },
    new AbortController().signal,
    model,
    "https://search.fixture.org",
  );
  assert.deepEqual(result.failedEngines, ["OpenAI"]);
  assert.equal(result.failed, 1);
  assert.equal(result.found.length, 1);
  assert.equal(pages.length, 4);
  assert.equal(new Set(pages).size, 4);
  assert.ok(!pages.includes("offtopic.fixture.org"));
});

test("extended measurement reuses the same bounded worker pool and honors odd limits", async () => {
  let active = 0;
  let peak = 0;
  const report = await runDiscovery({
    existing: [],
    catalogs: [catalog],
    maxSources: 9,
    read: async (u, kind) => {
      if (kind === "catalog")
        return data(
          u,
          Array.from({ length: 15 }, (_, i) =>
            url.replace("studio", `host${i}`),
          ),
        );
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      const result = await read(u, kind);
      active--;
      return result;
    },
  });
  assert.equal(peak, 2);
  assert.equal(report.discovered, 15);
  assert.equal(report.results.length, 9);
  assert.equal(report.results.filter((r) => r.mirrorOf).length, 0);
});

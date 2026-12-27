import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { runDiscovery } from "./agent";
import { importMeasuredSources, passesAutoImport } from "./auto-import";
import type { Read } from "./http";
import { createImportClient, type ImportReceipt } from "./import-client";
import {
  authorizeImport,
  endpointDigest,
  maxImportBatch,
  parseImportRequest,
} from "./import-protocol";
import { discoverySummary } from "./summary";

const site = "https://tv.fixture.org";
const token = "3a".repeat(32);
const feed = (name: string) =>
  `https://${name}.fixture.org/api.php/provide/vod/`;
const first = feed("first");
const second = feed("second");
const alias = feed("alias");
const segment = Buffer.alloc(564);
for (const offset of [0, 188, 376]) segment[offset] = 0x47;

const read: Read = async (url, kind) => {
  const { hostname, pathname, searchParams } = new URL(url);
  const source = hostname.split(".")[0];
  assert.doesNotMatch(pathname, /excluded/);
  if (kind === "playlist")
    return {
      url,
      body: Buffer.from("#EXTM3U\n#EXTINF:6,\nchunk.ts"),
      cors: true,
    };
  if (kind === "media")
    return { url, body: segment, cors: !pathname.includes("/cors/3/") };
  assert.equal(kind, "api");
  if (
    source === "offline" ||
    (source === "partial" && searchParams.get("ac") === "list")
  )
    throw new Error("unavailable");

  const name = source === "alias" || source === "rolling" ? "first" : source;
  const list = Array.from({ length: name === "tiny" ? 4 : 6 }, (_, i) => {
    const id = source === "rolling" ? i + 2 : i + 1;
    return {
      vod_id: id,
      type_id: 1,
      type_name: "电影",
      vod_name: `Sample ${id}`,
      vod_play_url: `HD$https://cdn.fixture.org/${name}/${id - 1}/master.m3u8`,
    };
  });
  list.push({
    vod_id: 99,
    type_id: 2,
    type_name: "成人影片",
    vod_name: "Excluded",
    vod_play_url: "HD$https://cdn.fixture.org/excluded/index.m3u8",
  });
  const body = Buffer.from(
    JSON.stringify({
      code: 1,
      class: [
        { type_id: 1, type_name: "电影" },
        { type_id: 2, type_name: "成人影片" },
      ],
      list,
    }),
  );
  return { url, body, cors: true };
};

async function measure(...catalogs: string[]) {
  const comparisons = new Map<string, Set<string>>();
  const report = await runDiscovery({
    catalogs,
    existing: [],
    maxSources: catalogs.length,
    comparisons,
    read,
  });
  return { comparisons, report, read, existing: [] as string[] };
}

test("only complete 3/3 samples with five retained rows qualify, including mixed catalogs", async () => {
  const measured = await measure(
    first,
    feed("cors"),
    feed("tiny"),
    feed("partial"),
    feed("offline"),
  );
  const rows = measured.report.results.filter(passesAutoImport);
  assert.deepEqual(
    rows.map((row) => row.url),
    [first],
  );
  assert.equal(rows[0].content.risk, "detected");
  assert.equal(measured.comparisons.get(first)?.size, 6);
  const summary = await importMeasuredSources({
    ...measured,
    insert: async (batch, existing) => {
      assert.deepEqual(existing, []);
      assert.equal(batch.length, 1);
      const { id, ...source } = batch[0];
      assert.match(id, /^[a-f0-9-]{36}$/);
      assert.deepEqual(source, {
        url: first,
        name: "first.fixture.org",
        type: "json",
      });
      return [first];
    },
  });
  assert.equal(summary.failed, false);
  assert.deepEqual(summary.inserted, [first]);
  assert.equal(summary.rejected.length, 4);
  assert.doesNotMatch(
    JSON.stringify([measured.report, summary]),
    /cdn\.fixture|Sample |[a-f0-9]{64}/,
  );
});

test("known digests skip probe work across /at/json and slash variants", async () => {
  const report = await runDiscovery({
    existing: [],
    existingDigests: new Set([endpointDigest(`${first}at/json/`)]),
    catalogs: [first, first.slice(0, -1)],
    read: async () => assert.fail("already known"),
  });
  assert.equal(report.skippedExisting, 1);
  assert.deepEqual(report.results, []);
});

test("import skips same host, rolling aliases and same-run mirrors in score order", async () => {
  const measured = await measure(first, alias, second);
  const urls = [
    feed("rolling"),
    feed("offline"),
    second.replace("/api.php", "/alt/api.php"),
  ];
  let requests = 0;
  const summary = await importMeasuredSources({
    ...measured,
    existing: urls,
    read: async (url, kind) => {
      requests++;
      assert.equal(kind, "api");
      return read(url, kind);
    },
    insert: async () => assert.fail("no new sources"),
  });
  assert.equal(requests, urls.length);
  assert.equal(summary.failed, false);
  assert.equal(summary.comparisonFailures, 1);
  assert.deepEqual(
    new Set(summary.duplicates),
    new Set([first, alias, second]),
  );
  const result = await importMeasuredSources({
    ...measured,
    insert: async (rows) => rows.map((row) => row.url),
  });
  const mirrors = measured.report.results.filter((row) => row.url !== second);
  assert.deepEqual(new Set(result.inserted), new Set([mirrors[0].url, second]));
  assert.deepEqual(result.duplicates, [mirrors[1].url]);
});

test("missing evidence, wholesale comparison failure and write conflicts cannot claim a successful import", async () => {
  const measured = await measure(second);
  const never = async () => assert.fail("unsafe write");
  const unknown = await importMeasuredSources({
    ...measured,
    comparisons: new Map(),
    insert: never,
  });
  assert.deepEqual(unknown.rejected, [second]);
  const outage = await importMeasuredSources({
    ...measured,
    existing: [feed("offline")],
    insert: never,
  });
  assert.equal(outage.failed, true);
  assert.equal(outage.comparisonFailures, 1);
  for (const insert of [
    async () => [],
    async () => {
      throw new Error("db");
    },
  ]) {
    const summary = await importMeasuredSources({
      ...measured,
      existing: [first],
      insert,
    });
    assert.equal(summary.failed, true);
    assert.deepEqual(summary.inserted, []);
  }
});

test("the CLI needs its own token, and can only submit bounded lists of clean endpoints", async () => {
  const digest = createHash("sha256").update(token).digest("hex");
  const request = (key: string) =>
    new Request(site, { headers: { Authorization: `Bearer ${key}` } });
  assert.equal(authorizeImport(request(token), undefined), 404);
  assert.equal(authorizeImport(request(token), "invalid"), 404);
  assert.equal(authorizeImport(new Request(site), digest), 401);
  assert.equal(authorizeImport(request(digest), digest), 401);
  assert.equal(authorizeImport(request(token), digest), 200);
  const parse = (body: unknown, type = "application/json") =>
    parseImportRequest(
      new Request(site, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": type },
      }),
    );
  assert.deepEqual(await parse({ urls: [first, second] }), [first, second]);
  assert.equal(await parse({ urls: [first] }, "text/plain"), null);
  for (const invalid of [
    { urls: [] },
    { urls: [first], score: 100 },
    { urls: [first], origin: site },
    { urls: Array(maxImportBatch + 1).fill(first) },
    { urls: [`${first}?secret=abc`] },
    { urls: ["https://localhost/api.php/provide/vod/"] },
    { urls: ["https://127.0.0.1/api.php/provide/vod/"] },
    { urls: [`${site}/admin`] },
    { urls: ["x".repeat(33000)] },
  ])
    assert.equal(await parse(invalid), null);
});

test("CLI sends endpoints only, avoids mirrors, and retains earlier receipts on failure", async () => {
  for (const address of [
    "http://tv.fixture.org",
    `${site}/path`,
    `${site}?id=1`,
  ])
    assert.throws(() => createImportClient(address, token));
  assert.throws(() => createImportClient(site, "short"));
  const { report } = await measure(
    first,
    alias,
    feed("cors"),
    ...Array.from({ length: maxImportBatch }, (_, i) => feed(`new${i}`)),
  );
  const submitted: string[][] = [];
  const client = createImportClient(site, token, async (input, init) => {
    assert.equal(String(input), `${site}/api/cms/import`);
    assert.equal(init?.redirect, "error");
    assert.equal(
      new Headers(init?.headers).get("Authorization"),
      `Bearer ${token}`,
    );
    if (init?.method === "GET")
      return Response.json({ known: [endpointDigest(second)] });
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(Object.keys(body), ["urls"]);
    submitted.push(body.urls);
    if (submitted.length > 1) return new Response(null, { status: 429 });
    return Response.json({
      inserted: body.urls,
      duplicates: [],
      rejected: [],
      comparisonFailures: 0,
      failed: false,
      measured: body.urls.length,
      skippedExisting: 0,
      timedOut: false,
    });
  });
  assert.deepEqual(await client.known(), new Set([endpointDigest(second)]));
  const receipts: ImportReceipt[] = [];
  await assert.rejects(client.submit(report, receipts), /unavailable/);
  assert.deepEqual(
    submitted.map((batch) => batch.length),
    [maxImportBatch, 1],
  );
  assert.equal(
    submitted.flat().filter((url) => url === first || url === alias).length,
    1,
  );
  assert.ok(!submitted.flat().includes(feed("cors")));
  assert.deepEqual(
    receipts.map((receipt) => receipt.inserted),
    [submitted[0]],
  );
  assert.ok(!JSON.stringify(receipts).includes(token));
});

test("CLI verifies newly inserted endpoints against a fresh production inventory", async () => {
  const { report } = await measure(first);
  for (const visible of [true, false]) {
    const calls: string[] = [];
    const client = createImportClient(site, token, async (_input, init) => {
      calls.push(init?.method ?? "");
      if (init?.method === "GET")
        return Response.json({
          known: visible ? [endpointDigest(`${first}at/json`)] : [],
        });
      return Response.json({
        inserted: [first],
        duplicates: [],
        rejected: [],
        comparisonFailures: 0,
        failed: false,
        measured: 1,
        skippedExisting: 0,
        timedOut: false,
      });
    });
    const receipts: ImportReceipt[] = [];
    const result = client.submit(report, receipts);
    if (visible) assert.equal(await result, 1);
    else await assert.rejects(result, /missing from inventory/);
    assert.deepEqual(calls, ["POST", "GET"]);
    assert.deepEqual(receipts[0].inserted, [first]);
  }
});

test("public run summary reports measurements and partial failures without disclosing sources", async () => {
  const { report } = await measure(first, feed("offline"));
  const dry = discoverySummary(report);
  assert.equal(dry.imports, null);
  assert.equal(dry.measured, 2);
  assert.equal(dry.eligible, 1);
  assert.equal(dry.passed, 1);
  assert.equal(dry.excludedEntries, 1);
  assert.ok(dry.medianStartupMs && dry.medianKbps);
  const firstBatch = {
    inserted: [first],
    duplicates: [alias],
    rejected: [second],
    comparisonFailures: 2,
    failed: false,
    measured: 3,
    skippedExisting: 1,
    timedOut: false,
  };
  const summary = discoverySummary(report, {
    failed: true,
    verified: 1,
    batches: [
      firstBatch,
      {
        ...firstBatch,
        inserted: [],
        duplicates: [],
        measured: 1,
        timedOut: true,
      },
    ],
  });
  assert.equal(summary.timedOut, true);
  assert.deepEqual(summary.imports, {
    measured: 4,
    skippedExisting: 2,
    duplicates: 1,
    rejected: 2,
    comparisonFailures: 4,
    inserted: 1,
    verified: 1,
    failed: true,
  });
  assert.doesNotMatch(
    JSON.stringify(summary),
    /fixture|https|Sample|m3u8|proposals|results/,
  );
});

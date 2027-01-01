import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createReader, fetchPublicCms } from "./http";

test("runner credentials only reach the GitHub API for trusted catalog searches", async (t) => {
  const previous = process.env.CMS_DISCOVERY_GITHUB_TOKEN;
  process.env.CMS_DISCOVERY_GITHUB_TOKEN = "mock-read-token";
  const headers: (string | undefined)[] = [];
  const mock = t.mock.method(
    https,
    "get",
    (
      _url: URL,
      options: { headers: Record<string, string> },
      respond: (value: PassThrough) => void,
    ) => {
      headers.push(options.headers.Authorization);
      const body = Object.assign(new PassThrough(), {
        statusCode: 200,
        headers: {},
      });
      respond(body);
      body.end("{}");
      return new EventEmitter();
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.CMS_DISCOVERY_GITHUB_TOKEN;
    else process.env.CMS_DISCOVERY_GITHUB_TOKEN = previous;
  });
  const read = createReader(AbortSignal.timeout(1000));
  await read("https://api.github.com/search/repositories", "github");
  await read(
    "https://raw.githubusercontent.com/team/feed/HEAD/README.md",
    "github",
  );
  await read("https://api.github.com/catalog", "catalog");
  await read("https://cms.fixture.org/api.php/provide/vod/", "api");
  assert.deepEqual(headers, [
    "Bearer mock-read-token",
    undefined,
    undefined,
    undefined,
  ]);
});

test("registered endpoints stay bounded, validate redirect targets and stream before EOF", async (t) => {
  const site = "https://feed.fixture.org";
  const stream = new PassThrough();
  const calls: string[] = [];
  const mock = t.mock.method(
    https,
    "get",
    (url: URL, _: unknown, respond: (value: PassThrough) => void) => {
      calls.push(url.href);
      const redirect = url.pathname === "/redirect";
      const body = url.pathname === "/stream" ? stream : new PassThrough();
      respond(
        Object.assign(body, {
          statusCode: redirect ? 302 : 200,
          headers: redirect ? { location: "https://127.0.0.1/hidden" } : {},
        }),
      );
      if (!redirect && body !== stream) body.end(Buffer.alloc(2 * 1024 * 1024));
      return new EventEmitter();
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    stream.destroy();
  });
  await assert.rejects(fetchPublicCms(`${site}/redirect`), { code: "blocked" });
  assert.deepEqual(calls, [`${site}/redirect`]);
  const oversized = await fetchPublicCms(`${site}/large`);
  await assert.rejects(oversized.text(), { code: "oversize" });
  const read = createReader(AbortSignal.timeout(1000));
  assert.equal((await read(`${site}/segment`, "media")).body.length, 65536);
  const response = await fetchPublicCms(`${site}/stream`);
  const reader = response.body?.getReader();
  assert.ok(reader);
  stream.write("first");
  assert.equal((await reader.read()).value?.toString(), "first");
  stream.end("second");
  assert.equal((await reader.read()).value?.toString(), "second");
  assert.equal((await reader.read()).done, true);
});

test("catalog and playback probes keep the deployment identity private", async (t) => {
  const host = "https://feed.fixture.org";
  const site = "https://tv.fixture.org";
  const sent: Record<string, string>[] = [];
  const mock = t.mock.method(
    https,
    "get",
    (
      url: URL,
      options: { headers: Record<string, string> },
      respond: (value: PassThrough) => void,
    ) => {
      sent.push(options.headers);
      const body = Object.assign(new PassThrough(), {
        statusCode: 200,
        headers: {
          "access-control-allow-origin":
            url.pathname === "/restricted" ? site : options.headers.Origin,
        },
      });
      respond(body);
      body.end("fixture");
      return new EventEmitter();
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  const read = createReader(AbortSignal.timeout(5000));
  await read(host, "api");
  assert.equal((await read(host, "playlist")).cors, true);
  assert.equal((await read(`${host}/restricted`, "media")).cors, false);
  assert.deepEqual(
    sent.map((h) => h.Origin),
    [undefined, "https://example.invalid", "https://example.invalid"],
  );
  assert.equal(sent[2].Range, "bytes=0-65535");

  assert.doesNotMatch(JSON.stringify(sent), /echeng|tv\.fixture|referer/i);
});

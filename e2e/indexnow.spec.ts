import { expect, test } from "@playwright/test";
import { getIndexNowConfig, notifyIndexNow } from "@/lib/indexnow";

const episode = "/watch/source-1/1002/2";
const origin = "https://tv.example.com";
const fixtureKey = "indexnow-fixture-123";

// Only the Playwright worker uses this fake origin and fetch implementation.
test.describe("IndexNow", () => {
  const env = process.env;
  const originalFetch = globalThis.fetch;
  let calls: Request[];
  let status: number;

  test.beforeEach(() => {
    process.env = {
      ...env,
      ACCESS_MODE: "public",
      HOST_URL: origin,
      INDEXNOW_KEY: fixtureKey,
    };
    calls = [];
    status = 200;
    globalThis.fetch = async (input, options) => {
      calls.push(new Request(input, options));
      if (status === 0) throw new Error("Network failure");
      return new Response(null, { status });
    };
  });

  test.afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = env;
  });

  test("submits each localized URL once with a root-level key file", async () => {
    expect(await notifyIndexNow([episode, episode])).toBe(true);
    expect(calls).toHaveLength(1);
    const [request] = calls;
    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://www.bing.com/indexnow");
    expect(request.redirect).toBe("error");
    expect(await request.json()).toEqual({
      host: "tv.example.com",
      key: fixtureKey,
      keyLocation: `${origin}/indexnow-key.txt`,
      urlList: [
        `${origin}/en${episode}`,
        `${origin}/zh${episode}`,
        `${origin}/en/watch/source-1/1002`,
        `${origin}/zh/watch/source-1/1002`,
      ],
    });
  });

  test("leaves unaccepted notifications pending", async () => {
    for (status of [202, 204, 301, 400, 403, 422, 429, 500, 0]) {
      expect(await notifyIndexNow([episode])).toBe(status === 202);
    }
  });

  test("disables the key and submission for private or invalid sites", async () => {
    const publicEnv = process.env;
    for (const change of [
      { ACCESS_MODE: "private" },
      { INDEXNOW_KEY: "" },
      { CATALOG_SYNC_SECRET: fixtureKey },
      { INDEXNOW_KEY: "short" },
      { INDEXNOW_KEY: "not valid" },
      { HOST_URL: "http://tv.example.com" },
      { HOST_URL: "https://127.0.0.1" },
      { HOST_URL: "https://user@tv.example.com" },
      { HOST_URL: "https://tv.example.com/path" },
    ]) {
      process.env = { ...publicEnv, ...change };
      expect(getIndexNowConfig()).toBeNull();
      expect(await notifyIndexNow([episode])).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  test("rejects malformed and oversized batches without partial delivery", async () => {
    const oversized = Array.from(
      { length: 5_001 },
      (_, i) => `/watch/source/1/${i + 1}`,
    );
    for (const paths of [
      [],
      [episode, "https://other.example.com/"],
      ["/watch/../1/1"],
      ["/watch/test/1/0"],
      [`${episode}?q=search`],
      oversized,
    ]) {
      expect(await notifyIndexNow(paths)).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });
});

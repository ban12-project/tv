import { expect, test } from "@playwright/test";
import { MacCMSAdapter } from "@/lib/adapters/mac-cms-adapter";
import { episodeCatalog } from "@/lib/episode-catalog";

const isPublic = process.env.ACCESS_MODE === "public";
test.use({ userAgent: "bingbot" });

test("robots and sitemap respect the deployment access mode", async ({
  request,
  baseURL,
}) => {
  const robots = await request.get("/robots.txt");
  const sitemap = await request.get("/sitemap.xml");
  expect(robots.status()).toBe(200);
  expect(sitemap.status()).toBe(200);
  const rules = await robots.text();
  const xml = await sitemap.text();
  expect(rules).not.toMatch(/^Host:/im);
  if (!isPublic) {
    expect(rules).toMatch(/^Disallow: \/$/m);
    expect(rules).not.toContain("Sitemap:");
    expect(xml).not.toContain("<loc>");
    return;
  }

  expect(rules).not.toMatch(/^Disallow: \/$/m);
  expect(rules).toContain("Disallow: /api/");
  expect(rules).toContain("Allow: /api/poster?");
  expect(rules).toContain(`Sitemap: ${baseURL}/sitemap.xml`);
  const locations = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
    (match) => match[1],
  );
  const paths = [
    "",
    "/watch/fixture/1001",
    "/watch/fixture/1002",
    "/watch/fixture/1001/1",
    "/watch/fixture/1002/1",
    "/watch/fixture/1002/2",
  ];
  expect(locations.sort()).toEqual(
    paths
      .flatMap((path) =>
        ["en", "zh"].map((lang) => `${baseURL}/${lang}${path}`),
      )
      .sort(),
  );
  expect(xml).not.toContain(".m3u8");
  expect(xml).not.toContain("api.php");
});

test("public watch aliases have a stable destination and localized canonical", async ({
  request,
  baseURL,
}) => {
  for (const path of ["/watch/fixture/1002", "/watch/fixture/1002/1"]) {
    const alias = await request.get(`${path}?t=90&from=test`, {
      maxRedirects: 0,
      headers: { "Accept-Language": "zh" },
    });
    if (!isPublic) {
      expect(alias.headers().location).toContain("/sign-in");
      expect(alias.headers().link ?? "").not.toContain('rel="canonical"');
      continue;
    }
    expect(alias.status()).toBe(308);
    expect(new URL(alias.headers().location, baseURL).href).toBe(
      `${baseURL}/en${path}?t=90&from=test`,
    );
    for (const lang of ["en", "zh"]) {
      const r = await request.get(`/${lang}${path}?t=12`, {
        maxRedirects: 0,
        headers: { "User-Agent": "Googlebot" },
      });
      expect(r.status()).toBe(200);
      expect(r.headers().link).toContain(
        `<${baseURL}/${lang}${path}>; rel="canonical"`,
      );
      const html = await r.text();
      expect(html).toContain(
        `rel="canonical" href="${baseURL}/${lang}${path}"`,
      );
      expect(html).not.toContain('\\"href\\":\\"/watch/');
    }
  }
});

test("malformed watch paths return a real 404 before CMS fallback", async ({
  request,
}) => {
  test.skip(!isPublic);
  for (const path of [
    "/watch/bad1b:o1000,id/1002/1",
    "/zh/watch/bad%3Aid/1002/1",
    "/en/watch/fixture/1002,1001",
    "/watch/fixture/1002/01",
  ]) {
    const r = await request.get(path, { maxRedirects: 0 });
    expect(r.status()).toBe(404);
    expect(r.headers().link ?? "").not.toContain('rel="canonical"');
  }
});

test("episode metadata is present in the initial HTML", async ({
  request,
  baseURL,
}) => {
  test.skip(!isPublic);
  for (const lang of ["zh", "en"]) {
    for (const ep of [1, 2]) {
      const path = `/${lang}/watch/fixture/1002/${ep}`;
      const response = await request.get(path, {
        maxRedirects: 0,
        headers: { "User-Agent": ep === 1 ? "Googlebot" : "bingbot" },
      });
      expect(response.status()).toBe(200);
      const html = await response.text();
      const poster = html.match(
        /<meta property="og:image" content="([^"]+)"/,
      )?.[1];
      expect(response.headers()["referrer-policy"]).toBe("same-origin");
      expect(poster).toContain(`${baseURL}/api/poster?src=`);
      expect(html.match(/<video\b/g)).toHaveLength(1);
      expect(html.match(/<video\b[^>]* poster="([^"]+)"/)?.[1]).toBe(poster);
      expect(html).toContain(
        `<meta property="og:video:image" content="${poster}"`,
      );
      expect(html).toContain(
        `<meta property="og:video" content="${baseURL}/${lang}/player/fixture/1002/${ep}"`,
      );
      expect(html).not.toMatch(/<meta [^>]*\.m3u8|<a [^>]*href="[^"]+\.m3u8/);
      const label = lang === "zh" ? `第 ${ep} 集` : `Episode ${ep}`;
      const title = `ECheng Dispatch · ${label}`;
      expect(html).toContain(`"@type":"TVEpisode"`);
      expect(html).toContain(`"episodeNumber":${ep}`);
      expect(html).toContain(`<title>${title}`);
      expect(html).toContain(`<meta name="description" content="${title}`);
      expect(html).toContain(`<link rel="canonical" href="${baseURL}${path}"`);
      expect(html).not.toContain('name="robots" content="noindex');
    }
  }
});

test("invalid episode numbers never index as the first episode", async ({
  request,
}) => {
  test.skip(!isPublic);
  const fallback = await request.get("/en/watch/removed-source/1002/1");
  const missing = await fallback.text();
  expect(missing).toContain('name="robots" content="noindex');
  expect(missing).not.toContain('property="og:video');
  for (const ep of ["0", "01", "1junk", "3"]) {
    const response = await request.get(`/en/watch/fixture/1002/${ep}`);
    if (response.status() !== 404) {
      expect(response.status()).toBe(200);
      expect(await response.text()).toContain('name="robots" content="noindex');
    }
  }
});

test("database deployments list only episodes from matching recommendations", async ({
  baseURL,
}) => {
  test.skip(!isPublic);
  const port =
    process.env.E2E_FIXTURE_PORT ?? Number(new URL(baseURL ?? "").port) + 1000;
  const adapter = new MacCMSAdapter(
    `http://127.0.0.1:${port}/api.php/provide/vod/`,
  );
  const sources = [
    { id: "fixture", adapter },
    { id: "other", adapter },
  ];
  const offline = {
    id: "offline",
    adapter: {
      async getEpisodeCounts() {
        throw new Error("Fixture unavailable");
      },
    },
  };
  expect(await episodeCatalog([offline])).toEqual([]);
  expect(await episodeCatalog([offline, sources[0]])).toHaveLength(2);
  const series = { sourceId: "fixture", videoId: "1002" };
  expect(await episodeCatalog(sources, [])).toEqual([]);
  expect(
    await episodeCatalog(sources, [
      series,
      series,
      { sourceId: null, videoId: "1001" },
      { sourceId: "fixture", videoId: "1001,1002" },
      { sourceId: "fixture", videoId: "9999" },
    ]),
  ).toEqual([
    { path: "/watch/fixture/1002", title: "ECheng Dispatch", count: 2 },
  ]);
});

test("links in the HTML lead from the home page to every episode", async ({
  request,
}) => {
  test.skip(!isPublic);
  for (const lang of ["en", "zh"]) {
    const home = await (await request.get(`/${lang}`)).text();
    const series = `/${lang}/watch/fixture/1002`;
    expect(home).toContain(`href="${series}"`);
    const details = await (await request.get(series)).text();
    expect(details).toContain(`href="${series}/1"`);
    expect(details).toContain(`href="${series}/2"`);
    const first = await (await request.get(`${series}/1`)).text();
    expect(first).toContain(`href="${series}/2"`);
    expect(first).toContain(`href="${series}"`);
    const search = await (await request.get(`/${lang}?q=dispatch`)).text();
    expect(search).toContain('name="robots" content="noindex, follow"');
    expect(home).not.toContain('name="robots" content="noindex');
  }
});

test("private deployments keep titles, players and video maps closed", async ({
  request,
}) => {
  for (const path of [
    "/video-sitemap.xml",
    "/video-sitemap.xml?part=0",
    "/video-sitemap.xml?part=-1",
  ]) {
    // The public fixture also lacks a verified thumbnail host and a database.
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(404);
    expect(await response.text()).not.toContain("fixture");
  }
  if (isPublic) return;
  for (const path of ["/en/watch/fixture/1002", "/zh/player/fixture/1002/1"]) {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.headers().location).toContain("/sign-in");
    expect(await response.text()).not.toContain("ECheng Dispatch");
  }
});

test("localized title pages have canonical metadata, cast and crawlable episode links", async ({
  request,
  baseURL,
}) => {
  test.skip(!isPublic);
  for (const lang of ["zh", "en"]) {
    const path = `/${lang}/watch/fixture/1002`;
    const html = await (await request.get(path)).text();
    for (const value of [
      `rel="canonical" href="${baseURL}${path}"`,
      `"@type":"TVSeries"`,
      `"numberOfEpisodes":2`,
      "2026",
      "Fixture Bureau",
      "Agent One",
      "Agent Two",
      "A fixture series for route coverage.",
      `href="${path}/2"`,
    ]) {
      expect(html).toContain(value);
    }
    expect(html).not.toContain(".m3u8");
    expect(html).toContain('property="og:type" content="website"');
    expect(html).not.toMatch(/<video\b|property="og:video/);
  }
  const movie = await (await request.get("/en/watch/fixture/1001")).text();
  expect(movie).toContain('"@type":"Movie"');
  expect(movie).toContain('href="/en/watch/fixture/1001/1"');
  expect(movie).toContain('property="og:type" content="website"');
  for (const path of [
    "/en/watch/removed/1002",
    "/zh/watch/fixture/1001,1002",
    "/en/player/fixture/1002/3",
  ]) {
    const r = await request.get(path);
    const html = await r.text();
    expect(html).not.toContain(".m3u8");
    if (r.status() !== 404)
      expect(html).toContain('name="robots" content="noindex');
  }
});

test("title navigation fits mobile and desktop and the separate player selects the requested episode", async ({
  page,
}) => {
  test.skip(!isPublic);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 850 });
    await page.goto("/zh/watch/fixture/1002");
    await expect(
      page.getByRole("heading", { name: "ECheng Dispatch" }),
    ).toBeVisible();
    await expect(
      page.locator('a[href="/zh/watch/fixture/1002/2"]'),
    ).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  const watch = "/en/watch/fixture/1002/2";
  const embed = "/en/player/fixture/1002/2";
  const media = page.waitForRequest(/\/media\/dispatch-2\.m3u8/);
  await page.goto(watch);
  const request = await media;
  expect(new URL(request.url()).hostname).toBe("127.0.0.1");
  expect(await request.headerValue("referer")).toBeFalsy();
  const poster = await page
    .locator('meta[property="og:video:image"]')
    .getAttribute("content");
  expect(poster).toContain("/api/poster?src=");
  // A signed link reaches URL validation, which must block the loopback fixture.
  expect((await page.request.get(poster!)).status()).toBe(404);
  expect((await page.request.get(`${poster}x`)).status()).toBe(403);
  await expect(page.locator("video")).toHaveAttribute("poster", poster!);
  await expect(page.locator('meta[property="og:video"]')).toHaveAttribute(
    "content",
    new URL(embed, page.url()).href,
  );

  const player = await page.goto(embed);
  expect(player?.status()).toBe(200);
  await expect(page.locator("video")).toHaveAttribute("poster", poster!);
  await expect(page.locator("link[rel=canonical]")).toHaveAttribute(
    "href",
    /\/en\/watch\/fixture\/1002\/2$/,
  );
  const html = await player?.text();
  expect(html).toContain("dispatch-2.m3u8");
  expect(html).not.toContain("dispatch-1.m3u8");
});

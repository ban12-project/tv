import { expect, test } from "@playwright/test";
import { posterUrl } from "@/lib/poster";

test("poster URLs preserve signed queries and exclude credentials and unsafe schemes", () => {
  const expected = "https://images.example.org/cover.jpg?t=a%2Bb&size=1";
  for (const prefix of ["https:", "http:", ""]) {
    expect(
      posterUrl(`${prefix}//images.example.org/cover.jpg?t=a%2Bb&size=1#err`),
    ).toBe(expected);
  }
  for (const src of [
    "data:text/html,test",
    "javascript:void(0)",
    "/internal",
    "https://user:password@images.example.org/",
  ]) {
    expect(posterUrl(src)).toBe("");
  }
});

test.describe("direct poster requests", () => {
  test.skip(process.env.ACCESS_MODE !== "public", "public pages required");
  // Only the local poster server uses an ephemeral self-signed certificate.
  test.use({ ignoreHTTPSErrors: true });

  for (const path of [
    "/en?q=bullet",
    "/zh/watch/fixture/1002",
    "/en/watch/fixture/1002/1",
    "/zh/player/fixture/1002/1",
  ]) {
    test(`${path} hides the site from the image host`, async ({ page }) => {
      const poster = page.waitForResponse(
        /^https:\/\/127\.0\.0\.1:\d+\/poster\.svg$/,
      );
      const document = await page.goto(path);
      expect(document?.headers()["referrer-policy"]).toBe("same-origin");
      const response = await poster;
      expect(response.ok()).toBe(true);
      expect(response.request().resourceType()).toBe("image");
      expect(response.headers()["x-saw-origin"]).toBe("false");
      expect(response.headers()["x-saw-referer"]).toBe("false");
      if (path.endsWith("/1")) {
        await expect(page.locator("video")).toHaveAttribute(
          "poster",
          response.url(),
        );
      } else {
        const image = page.locator('img[src$="/poster.svg"]').first();
        await expect(image).toHaveAttribute("src", response.url());
        await expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
        await expect
          .poll(() =>
            image.evaluate((img: HTMLImageElement) => img.naturalWidth),
          )
          .toBeGreaterThan(0);
      }
    });
  }
});

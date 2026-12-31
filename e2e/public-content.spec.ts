import { expect, test } from "@playwright/test";

const accessMode = process.env.ACCESS_MODE === "public" ? "public" : "private";
const isPublic = accessMode === "public";

test.describe("public content", () => {
  test.skip(!isPublic, "public content routes require ACCESS_MODE=public");

  test("searches fixture content and syncs the query URL", async ({ page }) => {
    await page.goto("/en");

    const search = page.locator('input[name="query"]:not([readonly])');
    await expect(search).toBeFocused({ timeout: 10000 });
    await search.fill("bullet");

    await expect(page).toHaveURL(/\/en\?q=bullet$/);
    await expect(page.getByRole("link", { name: /Bullet Train/ })).toBeVisible();
  });

  test("recovers search input entered during a concurrent ViewTransition preparation window", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      type StartViewTransitionArg =
        | (() => Promise<void> | void)
        | { update?: () => Promise<void> | void; types?: string[] };
      type BlackoutWindow = Window & {
        __inVtBlackout?: boolean;
        __vtBlackoutTriggered?: boolean;
        __releaseVtBlackout?: () => void;
      };
      const win = window as BlackoutWindow;
      const doc = document as Document & {
        startViewTransition?: (arg?: StartViewTransitionArg) => unknown;
      };
      const orig = doc.startViewTransition?.bind(doc);
      if (!orig) return;

      doc.startViewTransition = (arg?: StartViewTransitionArg) => {
        const updateFn = typeof arg === "function" ? arg : arg?.update;
        const focused = document.activeElement?.getAttribute?.("name");
        if (focused === "query" && updateFn && !win.__vtBlackoutTriggered) {
          win.__vtBlackoutTriggered = true;
          win.__inVtBlackout = true;
          const delayedUpdate = async () => {
            await new Promise<void>((resolve) => {
              const timer = window.setTimeout(resolve, 2000);
              win.__releaseVtBlackout = () => {
                window.clearTimeout(timer);
                resolve();
              };
            });
            win.__inVtBlackout = false;
            return updateFn();
          };
          return orig(
            typeof arg === "function"
              ? delayedUpdate
              : { ...arg, update: delayedUpdate },
          );
        }
        return orig(arg);
      };
    });

    await page.route("**/_next/static/chunks/*.js", async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      if (
        (body.includes("SearchDialog") || body.includes("color-scheme")) &&
        !body.includes("animate-caret-cycle")
      ) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await route.fulfill({ response, body });
    });

    await page.goto("/en", { waitUntil: "domcontentloaded" });

    const search = page.locator('input[name="query"]:not([readonly])');
    await expect(search).toBeFocused({ timeout: 10000 });
    await expect
      .poll(() =>
        page.evaluate(() =>
          Boolean(
            (window as Window & { __inVtBlackout?: boolean }).__inVtBlackout,
          ),
        ),
      )
      .toBe(true);

    await search.fill("bullet");
    await page.evaluate(() => {
      (
        window as Window & { __releaseVtBlackout?: () => void }
      ).__releaseVtBlackout?.();
    });

    await expect(page).toHaveURL(/\/en\?q=bullet$/);
    await expect(page.getByRole("link", { name: /Bullet Train/ })).toBeVisible();
  });

  test("renders initial results from the query string", async ({ page }) => {
    await page.goto("/en?q=bullet");

    await expect(page.locator('input[name="query"]:not([readonly])')).toHaveValue(
      "bullet",
    );
    await expect(page.getByRole("link", { name: /Bullet Train/ })).toBeVisible();
  });

  test("a slower preferred feed wins duplicate results and preserves explicit choices", async ({ page }) => {
    await page.goto("/en?q=priority");
    const preferred = page.locator('a[href="/en/watch/preferred/2002/1"]');
    const fallback = page.locator('a[href="/en/watch/fixture/2001/1"]');
    await expect(preferred).toBeVisible();
    await expect(fallback).toHaveCount(0);
    await page.goto("/en");
    await page.locator('input[name="query"]:not([readonly])').fill("priority");
    await expect(preferred).toBeVisible();
    await expect(fallback).toHaveCount(0);
    await page.goto("/en/watch/fixture/2001/1");
    const primary = page.getByRole("button", { name: /Preferred CMS/ });
    await expect(primary).toBeVisible();
    await expect(page).toHaveURL(/watch\/fixture\/2001\/1$/);
    const alternatives = page.getByRole("button", { name: /Preferred CMS|Fixture CMS/ });
    await expect(alternatives.first()).toHaveText(/Preferred CMS/);
    await primary.click();
    await expect(page).toHaveURL(/watch\/preferred\/2002\/1$/);
  });

  test("source names and episode counts fit inside narrow buttons", async ({
    page,
  }) => {
    // Three 128px columns with two 8px gaps and 8px page gutters.
    await page.setViewportSize({ width: 416, height: 844 });
    await page.goto("/en/watch/fixture/2001/1");
    const source = page.getByRole("button", { name: /Preferred CMS 1 Logs/ });
    await expect(source).toBeVisible();
    const fits = await source.evaluate((button) => {
      const bounds = button.getBoundingClientRect();
      const content = document.createRange();
      content.selectNodeContents(button);
      const text = content.getBoundingClientRect();
      return (
        text.left >= bounds.left &&
        text.right <= bounds.right &&
        text.top >= bounds.top &&
        text.bottom <= bounds.bottom
      );
    });
    expect(fits).toBe(true);
  });

  test("opens a watch page from search results", async ({ page }) => {
    await page.goto("/en?q=bullet");

    await page.getByRole("link", { name: /Bullet Train/ }).click();

    await expect(page).toHaveURL(/\/en\/watch\/fixture\/1001\/1$/);
    await expect(
      page.getByRole("heading", { name: "Bullet Train" }),
    ).toBeVisible();
    await expect(page.getByRole("tab", { name: "Frequency List" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Fixture CMS/ })).toBeVisible();
  });

  test("preserves Chinese routes across episode changes and history", async ({
    page,
  }) => {
    await page.goto("/zh?q=dispatch");
    await page.getByRole("link", { name: /ECheng Dispatch/ }).click();
    await expect(page).toHaveURL(/\/zh\/watch\/fixture\/1002\/1$/);
    await page.locator('a[href="/zh/watch/fixture/1002/2"]').click();
    await expect(page).toHaveURL(/\/zh\/watch\/fixture\/1002\/2$/);
    await expect(
      page.getByRole("heading", { name: "ECheng Dispatch" }),
    ).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/zh\/watch\/fixture\/1002\/1$/);
    await page.goForward();
    await expect(page).toHaveURL(/\/zh\/watch\/fixture\/1002\/2$/);
  });
});

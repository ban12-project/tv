import { defineConfig, devices } from "@playwright/test";
import nextEnv from "@next/env";

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

const accessMode = process.env.ACCESS_MODE === "public" ? "public" : "private";
const production = process.env.E2E_SERVER_MODE === "production";
const port = Number.parseInt(
  process.env.E2E_PORT ?? (accessMode === "public" ? "3101" : "3100"),
  10,
);
const fixturePort = Number.parseInt(
  process.env.E2E_FIXTURE_PORT ?? `${port + 1000}`,
  10,
);
const baseURL = `http://localhost:${port}`;
const fixtureBaseURL = `http://127.0.0.1:${fixturePort}`;
const appEnv = {
  ACCESS_MODE: accessMode,
  E2E_BUILD: production ? "" : "1",
  SUPABASE_ENDPOINT: "",
  SUPABASE_ANON_KEY: "",
  BETTER_AUTH_URL: baseURL,
  CMS_PREFERRED_SOURCE_IDS: "preferred",
  MAC_CMS_SOURCES: JSON.stringify([
    {
      id: "fixture",
      name: "Fixture CMS",
      type: "json",
      url: `${fixtureBaseURL}/api.php/provide/vod/`,
    },
    {
      id: "preferred",
      name: "Preferred CMS",
      type: "json",
      url: `${fixtureBaseURL}/preferred`,
    },
  ]),
  NEXT_PUBLIC_HOST_URL: baseURL,
  ...(process.env.E2E_RUNTIME_SERVICES === "fixture"
    ? {
        SUPABASE_ENDPOINT: fixtureBaseURL,
        SUPABASE_ANON_KEY: "fixture-key",
      }
    : {}),
  ...(accessMode === "public"
    ? {
        BETTER_AUTH_SECRET: "",
        DATABASE_URL: "",
        NEXT_PUBLIC_AUTH_ENABLED: "",
      }
    : {
        NEXT_PUBLIC_AUTH_ENABLED: "1",
      }),
};

export default defineConfig({
  testDir: "./e2e",
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? [["html"], ["github"]] : "html",
  webServer: [
    {
      command: `node e2e/fixtures/mac-cms-server.mjs`,
      env: {
        E2E_FIXTURE_PORT: `${fixturePort}`,
      },
      url: fixtureBaseURL,
      reuseExistingServer: false,
    },
    {
      command: production
        ? "node scripts/start-e2e-production.mjs"
        : `node node_modules/next/dist/bin/next build && node node_modules/next/dist/bin/next start -p ${port}`,
      timeout: 240_000,
      env: appEnv,
      url: baseURL,
      reuseExistingServer: false,
    },
  ],
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});

# 鹅城 TV (Bullet TV)

**ECheng TV** (English: **Bullet TV**) is a streaming web application built with **advanced web technologies**. It features a unified **Aggregated Search (聚合搜索)** across multiple MAC CMS sources with real-time stream processing, leveraging **Next.js [Cache Components](https://nextjs.org/docs/app/getting-started/cache-components)** for extreme performance.

[![E2E](https://github.com/ban12-project/tv/actions/workflows/e2e.yml/badge.svg?branch=main)](https://github.com/ban12-project/tv/actions/workflows/e2e.yml) ![Next.js 16](https://img.shields.io/badge/Next.js-16-black) ![Tailwind CSS 4](https://img.shields.io/badge/Tailwind_CSS-4-38B2AC) ![TypeScript](https://img.shields.io/badge/TypeScript-5-blue) ![Drizzle ORM](https://img.shields.io/badge/Drizzle_ORM-0.45-C5F74F) ![Better Auth](https://img.shields.io/badge/Better_Auth-1.0-orange)

## Features

- **Framework**: Next.js 16 (App Router) & React 19 (featuring [Cache Components](https://nextjs.org/docs/app/getting-started/cache-components))
- **Styling**: Tailwind CSS 4 with a custom premium design system
- **Authentication**: Optional Better Auth passkey mode with allowlist upgrades
- **Database**: Optional PostgreSQL on Neon, managed with Drizzle ORM
- **Internationalization**: Full i18n support with a humorous twist (English/Chinese)
- **Streaming**: One-stop **Aggregated Search (聚合搜索)** across multiple providers with real-time stream processing & HLS playback integration

## One-Click Deploy

Deploy your own instance of ECheng TV to your favorite platform.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/ban12-project/tv)

[![Deploy to Netlify](https://www.netlify.com/img/deploy/button.svg)](https://app.netlify.com/start/deploy?repository=https://github.com/ban12-project/tv)

## Development

Use Node.js **26.15.1 LTS** (pinned in `.node-version`) and pnpm **12.30.1**.
With fnm, run `fnm install` and `fnm use` in this checkout. Install pnpm
explicitly (`npm install --global pnpm@12.30.1`); Node 26 does not bundle Corepack.
CI reads `.node-version`; update the Docker image version alongside it.


1. **Clone the repository:**
   ```bash
   git clone https://github.com/ban12-project/tv.git
   cd tv
   ```

2. **Install dependencies:**
   ```bash
   pnpm install
   ```

3. **Environment Setup:**
   ```bash
   cp .env.example .env
   ```
   Fill in the environment variables for the feature set you want.

   **Minimal mode (no database):**
   - `MAC_CMS_SOURCES`: JSON array of MAC CMS sources. Example:
     ```bash
     MAC_CMS_SOURCES='[{"id":"sample","name":"Sample CMS","url":"https://example.com/api.php/provide/vod/","type":"json"}]'
     ```
   - In this mode, search and playback are public. Login, allowlist, recommendations, watch history, chatbot, and `/verify-cms` are hidden or return 404.

   **Full database/auth mode:**
   - `NEXT_PUBLIC_AUTH_ENABLED` set to any non-empty value at build time
   - `DATABASE_URL` (Neon PostgreSQL)
   - `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`
   - Enables passkey login, allowlist management, `/verify-cms`, recommendations, watch history, and DB-backed CMS sources.
   - By default, auth-enabled deployments are private to preserve existing behavior.

   **Public mode with optional login:**
   - Configure full database/auth mode.
   - Set `ACCESS_MODE=public`.
   - Search and playback stay public. Logged-in registered users get watch history, recommendations, chatbot, and CMS admin controls.

   **Search indexing:**
   - Set `HOST_URL` or `NEXT_PUBLIC_HOST_URL` to the public origin for canonical URLs and localized sitemap entries.
   - The running server checks the access mode for `/robots.txt` and `/sitemap.xml`. Private mode disallows crawling and returns an empty sitemap.
   - Before the first catalog sync, public mode lists both home pages and each available episode of the 20 most recent recommendations. Without a database, it uses the first 20 titles from each configured CMS feed. Neither mode uses watch history.
   - The home page links to up to 20 localized detail pages at `/{lang}/watch/{sourceId}/{id}`. Each title links to its episodes and each episode links back. Search results still open playback directly. Search results with a nonempty `q` are marked `noindex, follow`.
   - Public watch URLs use explicit language prefixes. Older unprefixed watch links permanently redirect to the default language and retain their query parameters. The canonical response header and HTML omit playback parameters. The optional Douban ranking loads when its menu opens.
   - After changing access mode, verify both endpoints on the public domain before submitting the sitemap.

   **Optional feature flags:**
   - Douban Top 250: `SUPABASE_ENDPOINT` and `SUPABASE_ANON_KEY`
   - Chatbot: `TV_OPENAI_API_KEY`, `CF_AIG_TOKEN`, and `CLOUDFLARE_ACCOUNT_ID` plus full database/auth mode

4. **Database Setup (only for full database/auth mode):**
   ```bash
   pnpm db:push
   ```

5. **Start Development Server:**
   ```bash
   pnpm dev
   ```

## Preferred playback sources

Set `CMS_PREFERRED_SOURCE_IDS` to a comma-separated list of source IDs, highest
priority first. The same setting works with database and environment sources.
The Docker workflow takes its default from the repository variable of the same
name. Use only public IDs here. A runtime setting overrides that default.

Search keeps one playable result per title, year and type. A preferred match
replaces a fallback even when it arrives later. Alternatives in the player
follow the same order. Direct links, watch history and manual selections keep
the selected source. Unknown IDs are ignored.

## Poster and playback privacy

Pages send `Referrer-Policy: same-origin` so external requests omit the page
referrer. Browsers load covers through signed `/api/poster` URLs. The server
fetches public HTTPS images only, checks each redirect and accepts JPEG, PNG,
WebP, GIF or AVIF up to 4 MiB. It does not retry blocked URLs in the browser.
Public deployments allow shared caches to store posters for seven days.

Set `POSTER_PROXY_SECRET` to the same private random value on all replicas
(generate it with `openssl rand -hex 32`). The fallback is `BETTER_AUTH_SECRET`
or a random per-process key. With a per-process key, previously issued poster
links stop working after a restart and cannot be shared between instances.

Playback stays direct. A media host still sees the viewer's IP and can
receive the site's `Origin` on cross-origin playback requests.

## MacCMS source discovery

Run `pnpm --silent cms:discover` to print a JSON report. The CLI reads the
project's environment files and skips URLs in `MAC_CMS_SOURCES`. Imports are
off by default. Use `--dry-run` for a read-only discovery with any configuration.
For environment-only deployments, review the `proposals` array before appending
approved entries to `MAC_CMS_SOURCES`. The CLI never edits environment files.

- Put a project key with Responses write access in `TV_OPENAI_API_KEY` in
  `.env.local` or your server secret store. Discovery and chat use GPT-6.1 Terra
  directly through OpenAI Responses with storage disabled. The previous router's
  `OPENAI_API_KEY` is no longer used. Chat still needs Cloudflare embeddings.
- The AI SDK 7 agent chooses catalog search order and which batch to sample next.
  The planner receives counts, scores and status codes only. `--no-ai` or an
  absent key disables both the planner and OpenAI web search. A model failure
  falls back to the same bounded probes.
- By default the agent searches public GitHub READMEs for published HTTPS
  `/api.php/provide/vod/` and `/api.php/provide/vod/at/json` URLs. Both forms
  share one probe slot per base endpoint. Only use feeds you have permission
  to access. Credentials, query strings and fragments disqualify API endpoints.
- Set `CMS_DISCOVERY_WEB_SEARCH=1` to add one billable OpenAI web search for
  published MacCMS directories. The search uses a fixed query. Only retrieved
  source links are considered. Generated text is ignored.
- Set `CMS_DISCOVERY_SEARXNG_URL` to the public HTTPS base URL of your
  [SearXNG instance](https://docs.searxng.org/dev/search_api.html) with JSON
  enabled to also query Google, Bing and Baidu. This works with `--no-ai`.
  Search snippets must contain a complete URL to contribute a direct endpoint.
  The two search providers share a limit of four additional web documents.
  `webDiscovered` counts new candidates matched by search, including overlap
  with GitHub. Check `failedEngines` for partial outages.
- To use your own sources exclusively, set `CMS_DISCOVERY_CATALOGS` to a JSON
  array of 1–4 HTTPS catalogs (plain text, Markdown or JSON) or direct endpoints.
  This replaces both GitHub and web searches.
- To compare identical candidates, save a CLI report and run
  `pnpm --silent cms:discover --recheck=previous.json > current.json`.
  Rechecking validates and retests up to 80 endpoints from `results`, including
  previously configured sources. It ignores old scores, skips search and the
  model, and leaves the source configuration untouched.
- For database mode, set `CMS_DISCOVERY_ENABLED=1` to let registered users run
  discovery from `/zh/verify-cms` or `/en/verify-cms`. This skips the current
  database URLs. The selection button fills the existing form for manual review.
  Check rights and content before saving or enabling automatic imports.
- The panel and default CLI run allow five planner steps, two GitHub searches,
  six new sources and 55 seconds. Two sources can be measured concurrently.
  For larger samples, run `pnpm --silent cms:discover --limit=80`. The CLI
  accepts 1–80 probes and allows 55 seconds per six sources, rounding up.
  Additional probes use the same rules without extra planner calls.
  The panel permits one start per minute per server instance. Use provider
  spending limits for deployments with multiple instances.
- Catalog, API, redirect and media hosts must resolve to public addresses.
  For a local Fake-IP proxy, set `CMS_DISCOVERY_DOH=1` in `.env.local`.
  Only when every system answer belongs to `198.18.0.0/15`, the probe sends
  the hostname to [Google Public DNS](https://developers.google.com/speed/public-dns/docs/doh/json)
  over HTTPS and connects to validated public IPv4 addresses. Mixed or private
  answers stay blocked. System DNS and proxy settings remain unchanged.

The risk badge describes the original feed. Probes check categories, titles
and tags on the first and middle pages before requesting media. Adult and
suspected categories, their descendants and flagged entries are excluded.
Mixed feeds remain eligible through recognizable mainstream categories.
Incomplete samples and feeds without retained entries cannot be selected.
Metadata can be inaccurate, so review the source before adding it.

`catalog.reportedTotal` includes everything the source reports. `reviewed` counts
distinct detail rows, `excluded` counts filtered rows, and `sampled` counts
retained rows. Title diversity, HLS coverage, mirror detection and playback
use the retained sample. The MacCMS adapter applies the same filters to search,
streaming search, details and future catalog syncs. It caches per-source
category trees for up to five minutes. Existing database entries are unchanged.

For up to three distinct HLS URLs, the probe reads playlists up to 1 MiB each
and at most 64 KiB of the first media segment. It checks TS or fragmented MP4
signatures and reports median elapsed time and effective throughput in kbps
from the server. These estimates exclude
client buffering and decoding. Encrypted and byte-range playlists are marked
unsupported. The CLI and server send `https://example.invalid` as the HLS
probe origin. This tests wildcard and reflected CORS responses without sending
the deployment domain. Site-specific allowlists can give different results
during real playback. Only compatible
feeds with at least one successful cross-origin playback probe can be selected.
Eligible feeds with identical sampled IDs, titles and playback URLs (at least
five entries) are flagged as possible mirrors in `mirrorOf`. The CLI keeps
their separate measurements and proposes only the highest-ranked one.
The 100-point score weights playback success and startup (50), HLS coverage
(15), sampled diversity (25), reported size (5) and API latency (5).
Run `pnpm test:cms` for the offline discovery and provider tests.

### Automatic imports

Set `CMS_DISCOVERY_AUTO_IMPORT=1` on a database-backed site with authentication,
`CMS_DISCOVERY_ENABLED=1` and a public HTTPS `HOST_URL` or
`NEXT_PUBLIC_HOST_URL`. Each scan from the registered user's discovery panel
then adds qualifying sources and refreshes the source list. Imports preserve
existing IDs and preferred sources. Episode backfills and public sitemap
selection are independent of source registration.

To let a local CLI scan import into that site, generate a dedicated random
token with `openssl rand -hex 32`. Store it as `CMS_IMPORT_TOKEN` in private
local configuration alongside `CMS_IMPORT_ORIGIN` (the exact HTTPS site origin)
and `CMS_DISCOVERY_AUTO_IMPORT=1`. Set only its SHA-256 verifier on the server
as `CMS_IMPORT_TOKEN_SHA256`. Compute the verifier with
`printf '%s' "$CMS_IMPORT_TOKEN" | openssl dgst -sha256 -r | cut -d' ' -f1`
in a shell with that variable set. The Docker workflow accepts the two enable
flags and the verifier as repository variables. Never pass the token or a
database password as a build argument. Unset the verifier to disable remote
CLI submissions while retaining the panel.

- The CLI checks a digest inventory of registered endpoints before probing.
  It submits only passing HTTPS endpoint URLs to `/api/cms/import` in batches
  of up to six. The server repeats the checks using the same test origin.
  A remote submission cannot supply scores, change search settings or call the model.
- A complete, compatible sample needs at least five retained rows with playback
  data. All three distinct HLS probes must pass media and CORS checks. This
  measures startup only. A source can still lack keyword search or have mislabeled
  items. The same content filters apply when the site reads the source.
- Existing hosts and mirrors with at least five matching ID, title and playback
  URL triples are skipped. Comparisons use current first pages, so changing
  catalogs and unreachable hosts can hide mirrors. The report counts failed
  comparisons. If all comparable sources are unavailable, the write stops.
  A concurrent change to the source list can also require another run.
- Inspect `imports.batches` for additions, duplicates, rejected endpoints and
  timeouts. After an insert the CLI checks the site inventory again and reports
  the confirmed count in `imports.verified`. Exit code 1 indicates missing
  measurements, a configuration error or an incomplete import. An automatic
  scan containing only known sources is
  a successful no-op. Both `--dry-run` and `--recheck` skip the import API.
  `--no-ai` only disables the model and OpenAI web search.

### Weekly MacCMS discovery

[Weekly MacCMS discovery](.github/workflows/cms-discovery.yml) runs on
`main` every Monday at 04:37 Asia/Shanghai (Sunday 20:37 UTC). Each scheduled
run searches GitHub and runs the configured OpenAI planner and web search.
It probes up to 80 new candidates and submits the qualifying endpoints to the
production import API above. The existing hourly catalog sync runs separately.

1. Enable automatic imports on the site. Set repository variables
   `CMS_DISCOVERY_ENABLED=1`, `CMS_DISCOVERY_AUTO_IMPORT=1` and
   `NEXT_PUBLIC_HOST_URL` to the site's HTTPS origin.
2. Create the GitHub Actions environment `cms-discovery`, restrict it to the
   `main` branch, and add environment secrets `TV_OPENAI_API_KEY` and
   `CMS_IMPORT_TOKEN`. The site verifies the dedicated client token.
   Keep database credentials out of this environment.
3. For a manual run, select **Actions → Weekly MacCMS discovery → Run workflow**.
   It defaults to a dry run without inventory access. Clear the checkbox for
   the scheduled scan's import behavior. Both modes can incur OpenAI charges.

The run summary uses `--summary` to report aggregate counts, median startup
time and throughput across eligible sources. It omits source addresses and
media links. The job fails on a scan timeout, incomplete import or missing
readback. A successful run can add zero sources. Disable this workflow in
Actions to pause weekly scans without changing the site's import settings.

## Manual Deployment

### Build
To create a production build:

```bash
pnpm build
```

### Deploy
You can host this application on any platform that supports Next.js, including Vercel, Netlify, and Docker.

### Incremental episode discovery

Use this feature only on a public deployment with a database. The app continues to serve the original sitemap without a scheduled job. Private mode returns no sitemap entries, verification key or sync endpoint.

1. Apply the catalog schema using the database workflow appropriate for the installation. For a database managed by migrations, run `pnpm db:check` and `pnpm db:migrate` with the target configuration. Migration 0015 records the existing feedback table idempotently and 0016 adds the episode and cursor tables. On a database managed with `db:push`, review the schema diff before applying it.
2. Set the public HTTPS origin in `HOST_URL` and set `ACCESS_MODE=public`. Configure `CATALOG_SYNC_SECRET` on the server with a new random value of at least 32 characters. Do not reuse a public verification key.
3. The job adds the latest 20 recommendations and retains prior discoveries. To expand beyond those recommendations, put approved CMS source IDs in `CATALOG_SOURCE_IDS`, separated by commas. Each run refreshes page one and processes at most one older page per selected source (20 titles per page), with up to three sources running concurrently. Removing an ID from the setting stops backfill. Previously published entries remain until retired. Removing the source or observing fewer valid episodes on a refreshed title retires the affected entries. Missing or empty feeds do not delete titles.
4. To notify Bing, set a distinct `INDEXNOW_KEY` on the production server (8–128 letters, digits or hyphens). This value is public at `/indexnow-key.txt`. Verify the endpoint on the canonical host. Each run sends up to four batches of 2,000 pending episode paths plus distinct title pages in both languages, at most 8,000 URLs per request. HTTP 200 or 202 acknowledges a batch. Changed entries with newer revisions and failed batches stay queued. HTTP 202 can still require ownership verification.
5. Set the repository secret `CATALOG_SYNC_SECRET` to the same private value as the server and the repository variable `CATALOG_SYNC_ORIGIN` to the HTTPS origin without a trailing slash. The **Sync public catalog** workflow is scheduled for minute 17 of each hour and can run manually on main. It calls the authenticated endpoint with `?phase=catalog` and then `?phase=videos`, even if a feed fails. The first result reports failures by stage. An unavailable page gets one retry and retains its cursor on failure. An external scheduler may instead POST to `/api/catalog/sync` with the secret in the Bearer authorization header. Avoid overlapping jobs. Inspect non-2xx responses for failed feeds or a pending delivery retry.

After the first successful import, the submitted `/sitemap.xml` becomes a sitemap index. It links to `?part=home` and stable numeric parts of 10,000 episode IDs (up to 40,000 localized URLs per file including the detail page for each first episode). The database stores the episode path, title, source and revision data. It stores neither stream URLs nor visitor history. Only changed episodes update their timestamp and the corresponding shard's last modification time. No separate search console submission is necessary for each shard.

### Video discovery for Google and Bing

The [Google video sitemap extension](https://developers.google.com/search/docs/crawling-indexing/sitemaps/video-sitemaps) is also [supported by Bing](https://www.bing.com/webmasters/help/?topicid=350cfabf). It supplements the incremental sitemap. The episode remains the landing page. Its separate `/{lang}/player/{sourceId}/{id}/{ep}` URL serves the same player for that episode. Private deployments keep the title behind the session check and disable the standalone player and video sitemap.

1. Apply migration `0017_video_sitemap` to the public catalog database. Set the site's canonical HTTPS origin and keep the hourly catalog sync enabled.
2. Check that the poster CDN allows anonymous crawler access, including its robots rules, firewall and hotlink policy. Set `VIDEO_SITEMAP_IMAGE_HOSTS` to comma-separated, exact, trusted public CDN hostnames under operator control. Avoid private networks, redirects and signed URLs. Leaving this unset disables enrichment and the video sitemap without affecting the regular sitemap.
3. Run **Sync public catalog**. Each video sync selects up to 200 titles, prioritizing new and changed episodes. It fetches up to 12 titles per source request, checks four covers concurrently and stops starting work after 35 seconds. Remaining titles stay due. A title needs a synopsis, HLS episode URLs and a successful anonymous HTTPS image response from an approved host. The server checks the response status and image type without following redirects. It stores one synopsis, poster URL, episode count and optional duration per title. It does not copy media into the sitemap. Only single-video titles with an unambiguous hours/minutes/seconds duration in the 1–28,800 second range include duration.
4. Check the sync result's `videos` counters and `/robots.txt`. When eligible rows exist, robots advertises `/video-sitemap.xml` alongside `/sitemap.xml`. Video parts cover 500 episode IDs each and contain both locales. Empty or disabled maps return 404. Titles are rechecked after catalog changes or seven days, unsuccessful checks after a day. To recheck recent exclusions after a correction, enable `retry_rejected` on a manual run. Transient upstream failures preserve previously verified metadata without extending its lifetime. Records older than 14 days are excluded until refreshed.
5. Verify a real watch URL, player and thumbnail using the search engines' live inspection tools. A successful server-side image request cannot prove a crawler can fetch or play every upstream stream. Submit the video index to both consoles once verified.

The MacCMS adapter shares source-language descriptions and posters across the title, episode, player and sitemap. It prefers the cleaned synopsis and then the short blurb. For missing entries, `dictionaries/catalog.zh.json` contains editorial notes keyed by category, year and exact title, plus a match template for football and basketball titles with two teams and a valid date. For completed short series and mainland dramas, the adapter can describe the format, year and other explicit source fields when no synopsis is available. Only add information supported by the source. Leave unknown stories and results out.

Poster corrections require a matching Douban ID, exact title and original image URL. Repeated trailing `#err` markers on that URL are allowed. Compare the work and edition before adding a replacement from an approved provider. If a provider changes its URL, the new image takes precedence. All replacements still pass the same host and response checks during sync. The existing retry schedule picks up previously excluded titles without a migration.

### Docker deployment

For a self-hosted OpenShip edge that can reach Docker bridge addresses, `container-ip` allows a replacement to start while the previous container serves traffic. Verify bridge connectivity before switching. Enable the HTTP readiness check on `/robots.txt` with failure set to block a release. Check a complete home and watch response after deployment as well, since a successful probe alone cannot detect stalled page streaming. Recheck the upstream after a Docker network restart.

Build the standalone image with public variables for the client bundle:

```bash
docker build \
  --build-arg NEXT_PUBLIC_HOST_URL=https://tv.example.com \
  --build-arg NEXT_PUBLIC_AUTH_ENABLED=1 \
  -t echeng-tv .
```

Run the container with runtime secrets and feature flags from `.env`:

```bash
docker run --env-file .env -p 3000:3000 echeng-tv
```

For minimal public search and playback, set `MAC_CMS_SOURCES` in `.env`. For auth, recommendations, watch history, and CMS admin controls, build with `NEXT_PUBLIC_AUTH_ENABLED` set and also set `DATABASE_URL`, `BETTER_AUTH_SECRET`, and `BETTER_AUTH_URL`.

## Acknowledgments

Special thanks to **Google Gemini** for its indispensable assistance in the development of this project. Its agentic intelligence made the implementation of complex features a breeze.

## License

This project is licensed under the [MIT License](LICENSE).

## Framework migration (2026-11-03)

Next.js and its companion packages are pinned to 16.4.4; React/React DOM to
19.3.1, React types to 19.3.0, and the Babel React Compiler to stable 1.0.0.
Business dependencies retain their existing declared versions.

Migration references: [Next 16.4](https://nextjs.org/blog/next-16-4),
[16.4.4 fixes](https://github.com/vercel/next.js/releases/tag/v16.4.4),
[navigation](https://nextjs.org/blog/improving-navigation-experience-in-v0-with-nextjs-16-4),
and [bundle analysis](https://nextjs.org/blog/ship-less-javascript-with-ai).
The removed `experimental.viewTransition` option is no longer needed with
stable React View Transitions. Cache Components, Partial Prefetching, build
caching and the existing Rust Compiler opt-in remain enabled.

The chat interface is loaded on first opening. On desktop it stays mounted
once opened, preserving drafts and ongoing conversations when closed.
Existing cache lifetimes, invalidation tags and next-episode prefetching remain
unchanged; no additional speculative prefetching is enabled.

### Production navigation tests

`pnpm test:e2e:public` and `pnpm test:e2e:private` build and serve `.next-e2e`
instead of using the development server. Run them sequentially: they share
that output directory. `E2E_BUILD=1` enables the testing API only for this
isolated build; never set it for deployed builds. Normal builds remain
standalone and exclude the testing API. Public tests use the local CMS fixture
and disable external Douban requests. Private tests require a test database
and Better Auth secret; unauthenticated page checks alone do not validate
registered-user behavior.

The watch navigation test asserts that deferred content is absent while the
navigation lock is held and visible after release. This guards against tests
passing with an inactive lock.

Validation on Node 26.13.0: frozen-lockfile installation, Biome and TypeScript
checks passed. Public production E2E: 6 passed, 1 mode-specific skip, including
the navigation-lock assertion, Chinese episode changes and back/forward history.
The normal standalone build passed, its testing API is disabled, and both
`/en` and `/zh` returned HTTP 200 from the standalone server.
Private unauthenticated checks: 2 passed,
4 mode-specific skips, but database-backed behavior remains unverified because
DATABASE_URL is unavailable. English and Chinese homepages were inspected in
Chromium; the Next MCP compilation check returned no issues.

The 16.4 analyzer's before/after graphs show ChatWidget's synchronous dependency
closure falling from 897 to 62 modules; ChatInterface moves to an async edge.
This is a dependency-graph measure, not a whole-page byte or latency reduction.
Snapshots can be reproduced with `E2E_BUILD=1 pnpm exec next analyze --output
--snapshot NAME` and exported with `pnpm exec next analyze export --dist-dir
.next-e2e --snapshot NAME`. Do not run analysis alongside E2E builds in that
same directory. Docker verification requires Docker, which was not installed
in the migration environment. External Douban configuration also needs repair
(the configured endpoint did not resolve during development checks).

import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";

const port = Number.parseInt(process.env.E2E_FIXTURE_PORT ?? "4101", 10);

// Use a real cross-site image endpoint so header assertions reflect what
// arrived on the wire, including requests issued by the HTML preload scanner.
const pem = execFileSync("openssl", [
  "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
  "-subj", "/CN=127.0.0.1", "-keyout", "-", "-out", "-",
], { stdio: ["ignore", "pipe", "ignore"] });
const posters = createHttpsServer({ key: pem, cert: pem }, (request, response) => {
  response.writeHead(200, {
    "cache-control": "no-store",
    "content-type": "image/svg+xml",
    "x-saw-origin": String("origin" in request.headers),
    "x-saw-referer": String("referer" in request.headers),
  });
  response.end(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 360"><rect width="240" height="360" fill="#111"/><text x="120" y="180" fill="#fff" font-size="28" text-anchor="middle">E2E</text></svg>',
  );
});
posters.listen(0, "127.0.0.1");
await once(posters, "listening");
const posterUrl = `https://127.0.0.1:${posters.address().port}/poster.svg`;

const videos = [
  {
    vod_id: 1001,
    vod_name: "Bullet Train",
    type_name: "电影",
    vod_pic: posterUrl,
    vod_remarks: "Fixture",
    vod_year: "2022",
    vod_area: "US",
    vod_director: "David Leitch",
    vod_actor: "Brad Pitt,Joey King",
    vod_content: "Five assassins board the same train.",
    vod_play_from: "fixture",
    vod_play_url: `Main$//127.0.0.1:${port}/media/bullet-train.m3u8`,
    vod_time: "2026-01-01 00:00:00",
  },
  {
    vod_id: 1002,
    vod_name: "ECheng Dispatch",
    type_name: "电视剧",
    vod_pic: posterUrl,
    vod_remarks: "2 episodes",
    vod_year: "2026",
    vod_area: "CN",
    vod_director: "Fixture Bureau",
    vod_actor: "Agent One,Agent Two",
    vod_content: "A fixture series for route coverage.",
    vod_play_from: "fixture",
    vod_play_url: `Episode 1$//127.0.0.1:${port}/media/dispatch-1.m3u8#Episode 2$//127.0.0.1:${port}/media/dispatch-2.m3u8`,
    vod_time: "2026-01-01 00:00:00",
  },
];

function json(response, data) {
  response.writeHead(200, {
    "access-control-allow-origin": "*",
    "content-type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(data));
}

let rankingRequests = 0;
let stalledRanking = false;
const server = createServer((request, response) => {
  const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);

  if (url.pathname === "/") {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    response.end("ok");
    return;
  }

  if (url.pathname === "/ranking-requests") {
    json(response, { count: rankingRequests });
    return;
  }

  if (url.pathname === "/functions/v1/douban/top250") {
    rankingRequests++;
    const start = Number(url.searchParams.get("start"));
    if (start === 50 && !stalledRanking) {
      stalledRanking = true;
      // Simulate a stalled upstream. A client timeout must allow a retry.
      const timer = setTimeout(() => response.end(), 15000);
      response.on("close", () => clearTimeout(timer));
      return;
    }
    json(response, {
      count: 1,
      subject_collection_items: [
        {
          id: String(start),
          title: `Fixture rank ${start + 1}`,
          cover_url: posterUrl,
          rating: { value: 9.1 },
          card_subtitle: "Fixture",
        },
      ],
    });
    return;
  }

  if (url.pathname.startsWith("/media/")) {
    response.writeHead(200, {
      "access-control-allow-origin": "*",
      "content-type": "application/vnd.apple.mpegurl",
    });
    response.end("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-ENDLIST\n");
    return;
  }

  // A separate, multi-page feed keeps the existing search fixture stable.
  if (url.pathname === "/catalog") {
    const page = Number(url.searchParams.get("pg"));
    const limit = Number(url.searchParams.get("pagesize"));
    if (
      url.searchParams.get("ac") !== "detail" ||
      limit !== 20 ||
      !Number.isSafeInteger(page) ||
      page < 1
    ) {
      json(response, { code: 0, list: [] });
      return;
    }
    const total = 21;
    const start = (page - 1) * limit;
    const list = Array.from(
      { length: Math.max(0, Math.min(limit, total - start)) },
      (_, offset) => ({
        ...videos[1],
        vod_id: start + offset + 1,
      }),
    );
    json(response, {
      code: 1,
      page: String(page),
      pagecount: String(Math.ceil(total / limit)),
      total,
      limit,
      list,
    });
    return;
  }

  const preferred = url.pathname === "/preferred";
  if (!preferred && url.pathname !== "/api.php/provide/vod/") {
    response.writeHead(404);
    response.end("Not Found");
    return;
  }

  const ids = url.searchParams.get("ids");
  const query = url.searchParams.get("wd")?.toLowerCase().trim();
  if (preferred || query === "priority" || ids === "2001") {
    const match = query === "priority" || ids === (preferred ? "2002" : "2001");
    const list = match
      ? [{ ...videos[0], vod_id: preferred ? 2002 : 2001, vod_name: "Priority" }]
      : [];
    if (!preferred && query === "priority") {
      for (let i = 1; i <= 20; i++) {
        list.push({ ...videos[0], vod_id: 3000 + i, vod_name: `Priority ${i}` });
      }
    }
    const reply = () => json(response, {
      code: 1, page: 1, pagecount: 1, limit: 21, total: list.length, list,
    });
    if (preferred && query === "priority") setTimeout(reply, 400);
    else reply();
    return;
  }
  const list = videos.filter((video) => {
    if (ids) return ids.split(",").includes(String(video.vod_id));
    if (query) return video.vod_name.toLowerCase().includes(query);
    return true;
  });

  json(response, {
    code: 1,
    msg: "ok",
    page: 1,
    pagecount: 1,
    limit: 20,
    total: list.length,
    list,
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`MAC CMS fixture listening on http://127.0.0.1:${port}`);
});

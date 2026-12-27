import { errorCode, ProbeError, publicUrl, type Read } from "./http";

function elapsed(start: number) {
  return Math.max(1, Math.round(performance.now() - start));
}

async function sample(read: Read, url: string) {
  const start = performance.now();
  let cors = true;
  for (let depth = 0; depth < 3; depth++) {
    const playlist = await read(url, "playlist");
    cors &&= playlist.cors;
    const text = playlist.body.toString().trim();
    if (!/^#EXTM3U\s/.test(text)) throw new ProbeError("invalid");
    const variant = text.match(/^#EXT-X-STREAM-INF:.*\r?\n([^#\r\n]+)/m);
    if (variant) {
      url = publicUrl(variant[1].trim(), playlist.url).href;
      continue;
    }
    if (/^#EXT-X-(?:KEY:(?!METHOD=NONE)|BYTERANGE:)/m.test(text))
      throw new ProbeError("unsupported");
    const segment = text.match(/^#EXTINF:[^\n]*\n(?:#[^\n]*\n)*([^#\r\n]+)/m);
    if (!segment) throw new ProbeError("invalid");
    const playlistMs = elapsed(start);
    const init = text.match(/^#EXT-X-MAP:.*?URI="([^"]+)"/m);
    if (init) {
      const map = await read(publicUrl(init[1], playlist.url).href, "media");
      cors &&= map.cors;
      if (map.body.toString("ascii", 4, 8) !== "ftyp")
        throw new ProbeError("invalid");
    }
    const mediaStart = performance.now();
    const media = await read(
      publicUrl(segment[1].trim(), playlist.url).href,
      "media",
    );
    const { body } = media;
    // Reject HTML block pages, empty playlists and HTTP 200 error bodies.
    const ts =
      body.length >= 564 && [0, 188, 376].every((i) => body[i] === 0x47);
    const mp4 =
      init &&
      body.length >= 32 &&
      ["styp", "sidx", "moof"].includes(body.toString("ascii", 4, 8));
    if (!ts && !mp4) throw new ProbeError("invalid");
    return {
      playlistMs,
      startupMs: elapsed(start),
      kbps: Math.round((body.length * 8) / elapsed(mediaStart)),
      cors: cors && media.cors,
    };
  }
  throw new ProbeError("unsupported");
}

export function median(values: number[]) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  return Math.round(
    (values[Math.floor((values.length - 1) / 2)] +
      values[Math.floor(values.length / 2)]) /
      2,
  );
}

export async function measurePlayback(read: Read, urls: string[]) {
  const samples: Awaited<ReturnType<typeof sample>>[] = [];
  const failures: ReturnType<typeof errorCode>[] = [];
  for (const url of urls) {
    try {
      samples.push(await sample(read, url));
    } catch (error) {
      failures.push(errorCode(error));
    }
  }
  return {
    attempted: urls.length,
    successful: samples.length,
    corsPassed: samples.filter((s) => s.cors).length,
    playlistMs: median(samples.map((s) => s.playlistMs)),
    startupMs: median(samples.map((s) => s.startupMs)),
    kbps: median(samples.map((s) => s.kbps)),
    failures,
  };
}

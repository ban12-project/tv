import { lookup } from "node:dns";
import { get } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export class ProbeError extends Error {
  constructor(
    readonly code: "blocked" | "oversize" | "http" | "invalid" | "unsupported",
  ) {
    super(code);
  }
}

export function errorCode(
  error: unknown,
): ProbeError["code"] | "network" | "timeout" {
  if (error instanceof ProbeError) return error.code;
  if (
    error instanceof Error &&
    ["AbortError", "TimeoutError"].includes(error.name)
  )
    return "timeout";
  return "network";
}

export function publicUrl(value: string, base?: string) {
  if (!URL.canParse(value, base)) throw new ProbeError("invalid");
  const url = new URL(value, base);
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.href.length > 4096 ||
    isIP(url.hostname) ||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) ||
    /(?:^|\.)(?:localhost|local|internal|home|lan|invalid|test|example|example\.com|example\.org|example\.net)$/i.test(
      url.hostname,
    )
  ) {
    throw new ProbeError("blocked");
  }
  return url;
}

export function publicAddress(address: string) {
  const ip = ipaddr.parse(address);
  return (
    ip.range() === "unicast" &&
    (ip.kind() === "ipv4" || (ip.toByteArray()[0] & 0xe0) === 0x20)
  );
}

const limits = {
  github: 1024 * 1024,
  catalog: 1024 * 1024,
  api: 1536 * 1024,
  playlist: 256 * 1024,
  media: 64 * 1024,
};
type Resource = keyof typeof limits;
export type Read = (
  url: string,
  resource: Resource,
) => Promise<{
  body: Buffer;
  url: string;
  cors: boolean;
}>;

// Resolve at connection time. Hand only vetted addresses to this exact socket,
// keeping the original hostname for SNI and certificate verification.
function request(
  url: URL,
  kind: Resource,
  signal: AbortSignal,
  origin?: string,
) {
  const limit = limits[kind];
  const github = kind === "github";
  if (
    github &&
    !["https://api.github.com", "https://raw.githubusercontent.com"].includes(
      url.origin,
    )
  )
    throw new ProbeError("blocked");
  return new Promise<{ body: Buffer; redirect?: string; cors: boolean }>(
    (resolve, reject) => {
      const req = get(
        url,
        {
          agent: false,
          signal,
          headers: {
            "User-Agent": "EChengTV-Catalog/1.0",
            "Accept-Encoding": "identity",
            ...(kind === "media" && { Range: `bytes=0-${limit - 1}` }),
            ...(origin &&
              (kind === "media" || kind === "playlist") && { Origin: origin }),
          },
          // GitHub requests are restricted to fixed catalog paths and never redirected.
          lookup: github
            ? undefined
            : (host, options, callback) => {
                lookup(host, { all: true }, (error, addresses) => {
                  if (error) return callback(error, "", 0);
                  if (
                    !addresses.length ||
                    addresses.some(({ address }) => !publicAddress(address))
                  ) {
                    return callback(new ProbeError("blocked"), "", 0);
                  }
                  if (options.all) callback(null, addresses);
                  else
                    callback(null, addresses[0].address, addresses[0].family);
                });
              },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const allow = res.headers["access-control-allow-origin"];
          const cors =
            allow === "*" ||
            (!!origin && allow === origin) ||
            origin === url.origin;

          if (
            !github &&
            [301, 302, 303, 307, 308].includes(status) &&
            res.headers.location
          ) {
            resolve({
              redirect: res.headers.location,
              body: Buffer.alloc(0),
              cors,
            });
            res.destroy();
            return;
          }
          if (status !== 200 && !(kind === "media" && status === 206)) {
            reject(new ProbeError("http"));
            res.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("error", reject);
          res.on("data", (chunk: Buffer) => {
            if (kind === "media" && size + chunk.length >= limit) {
              chunks.push(chunk.subarray(0, limit - size));
              resolve({ body: Buffer.concat(chunks), cors });
              res.destroy();
            } else if (size + chunk.length > limit) {
              reject(new ProbeError("oversize"));
              res.destroy();
            } else {
              size += chunk.length;
              chunks.push(chunk);
            }
          });
          res.on("end", () => resolve({ body: Buffer.concat(chunks), cors }));
        },
      );
      req.on("error", reject);
    },
  );
}

export function createReader(runSignal: AbortSignal, origin?: string): Read {
  return async (value, kind) => {
    const signal = AbortSignal.any([runSignal, AbortSignal.timeout(4500)]);
    let url = publicUrl(value);
    let cors = true;
    for (let hop = 0; hop <= 2; hop++) {
      signal.throwIfAborted();
      const { redirect, ...result } = await request(url, kind, signal, origin);
      cors &&= result.cors;
      if (!redirect) return { body: result.body, cors, url: url.href };
      url = publicUrl(redirect, url.href);
    }
    throw new ProbeError("http");
  };
}

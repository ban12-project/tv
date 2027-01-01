import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { get } from "node:https";
import { isIP } from "node:net";
import { ReadableStream as NodeReadableStream } from "node:stream/web";
import ipaddr from "ipaddr.js";
import { z } from "zod";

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
  if (!isIP(address)) return false;
  const ip = ipaddr.parse(address);
  return (
    ip.range() === "unicast" &&
    (ip.kind() === "ipv4" || (ip.toByteArray()[0] & 0xe0) === 0x20)
  );
}

export async function vettedAddresses(
  system: LookupAddress[],
  fallback?: () => Promise<LookupAddress[]>,
) {
  if (!system.length) throw new ProbeError("blocked");
  const synthetic = system.every(
    ({ address }) => isIP(address) === 4 && /^198\.(18|19)\./.test(address),
  );
  const addresses = synthetic && fallback ? await fallback() : system;
  if (
    !addresses.length ||
    addresses.some(({ address }) => !publicAddress(address))
  )
    throw new ProbeError("blocked");
  return addresses;
}

const dnsAnswer = z.object({
  Status: z.literal(0),
  Answer: z.array(
    z.object({ type: z.number(), data: z.string(), TTL: z.number() }),
  ),
});

// Only the hostname goes to the fixed resolver. Pin positive A records for at
// most their TTL within this run, so each HLS request needn't pay for DoH.
function createFallback() {
  const cache = new Map<
    string,
    { addresses: LookupAddress[]; expires: number }
  >();
  return async (host: string, signal: AbortSignal) => {
    const cached = cache.get(host);
    if (cached && cached.expires > Date.now()) return cached.addresses;
    const url = new URL("https://dns.google/resolve");
    url.searchParams.set("name", host);
    url.searchParams.set("type", "A");
    const { body } = await readResource(url.href, "dns", signal);
    const result = dnsAnswer.parse(JSON.parse(body.toString()));
    const answers = result.Answer.filter((a) => a.type === 1);
    if (!answers.length || answers.some((a) => isIP(a.data) !== 4))
      throw new ProbeError("blocked");
    const addresses = answers.map(({ data }) => ({ address: data, family: 4 }));
    const ttl = Math.min(30, ...result.Answer.map((a) => a.TTL));
    cache.set(host, { addresses, expires: Date.now() + ttl * 1000 });
    return addresses;
  };
}

// Exercise CORS (including servers that echo Origin) without identifying the site.
const probeOrigin = "https://example.invalid";

const limits = {
  poster: 4 * 1024 * 1024,
  dns: 32 * 1024,
  github: 1024 * 1024,
  catalog: 1024 * 1024,
  api: 1536 * 1024,
  // Long VOD manifests can exceed 256 KiB when every segment URL is signed.
  playlist: 1024 * 1024,
  media: 64 * 1024,
};
type Resource = Exclude<keyof typeof limits, "dns">;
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
  kind: Resource | "dns",
  signal: AbortSignal,
  fallback?: ReturnType<typeof createFallback>,
) {
  const limit = limits[kind];
  const github = kind === "github";
  // Never attach the runner's read-only token to raw documents or feeds.
  const githubToken =
    github && url.origin === "https://api.github.com"
      ? process.env.CMS_DISCOVERY_GITHUB_TOKEN
      : undefined;
  const trusted = github || kind === "dns";
  if (kind === "dns" && url.origin !== "https://dns.google")
    throw new ProbeError("blocked");
  if (
    github &&
    !["https://api.github.com", "https://raw.githubusercontent.com"].includes(
      url.origin,
    )
  )
    throw new ProbeError("blocked");
  return new Promise<
    | { stream: IncomingMessage; cors: boolean }
    | { redirect: string; cors: boolean }
  >((resolve, reject) => {
    const req = get(
      url,
      {
        agent: false,
        signal,
        headers: {
          "User-Agent": "CatalogClient/1.0",
          "Accept-Encoding": "identity",
          ...(githubToken && { Authorization: `Bearer ${githubToken}` }),
          ...(kind === "media" && { Range: `bytes=0-${limit - 1}` }),
          ...((kind === "media" || kind === "playlist") && {
            Origin: probeOrigin,
          }),
        },
        // Fixed GitHub and resolver origins never follow redirects.
        lookup: trusted
          ? undefined
          : (host, options, callback) => {
              lookup(host, { all: true })
                .then((addresses) =>
                  vettedAddresses(
                    addresses,
                    fallback && (() => fallback(host, signal)),
                  ),
                )
                .then(
                  (addresses) => {
                    if (options.all) callback(null, addresses);
                    else
                      callback(null, addresses[0].address, addresses[0].family);
                  },
                  (error) => callback(error, "", 0),
                );
            },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const allow = res.headers["access-control-allow-origin"];
        const cors = allow === "*" || allow === probeOrigin;

        if (
          !trusted &&
          [301, 302, 303, 307, 308].includes(status) &&
          res.headers.location
        ) {
          resolve({
            redirect: res.headers.location,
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
        resolve({ stream: res, cors });
      },
    );
    req.on("error", reject);
  });
}

// Reuse the same DNS, redirect, timeout and size checks for discovery and
// playback catalog reads. Streaming searches can consume the first item early.
async function* bounded(stream: IncomingMessage, kind: keyof typeof limits) {
  const limit = limits[kind];
  let size = 0;
  for await (const chunk of stream) {
    if (kind === "media" && size + chunk.length >= limit) {
      yield chunk.subarray(0, limit - size) as Buffer;
      return;
    }
    size += chunk.length;
    if (size > limit) throw new ProbeError("oversize");
    yield chunk as Buffer;
  }
}

async function openResource(
  value: string,
  kind: keyof typeof limits,
  signal: AbortSignal,
  fallback?: ReturnType<typeof createFallback>,
) {
  let url = publicUrl(value);
  let cors = true;
  for (let hop = 0; hop <= 2; hop++) {
    signal.throwIfAborted();
    const result = await request(url, kind, signal, fallback);
    cors &&= result.cors;
    if ("stream" in result)
      return { chunks: bounded(result.stream, kind), cors, url: url.href };
    url = publicUrl(result.redirect, url.href);
  }
  throw new ProbeError("http");
}

async function readResource(...args: Parameters<typeof openResource>) {
  const { chunks, ...meta } = await openResource(...args);
  return { body: Buffer.concat(await Array.fromAsync(chunks)), ...meta };
}

function configuredFallback() {
  return process.env.CMS_DISCOVERY_DOH === "1" ? createFallback() : undefined;
}

export function createReader(runSignal: AbortSignal): Read {
  const fallback = configuredFallback();
  return (value, kind) =>
    readResource(
      value,
      kind,
      AbortSignal.any([runSignal, AbortSignal.timeout(4500)]),
      fallback,
    );
}

export async function fetchPublicCms(url: string, signal?: AbortSignal) {
  const { chunks } = await openResource(
    url,
    "api",
    signal ?? AbortSignal.timeout(5000),
    configuredFallback(),
  );
  return new Response(
    NodeReadableStream.from(chunks) as ReadableStream<Uint8Array>,
  );
}

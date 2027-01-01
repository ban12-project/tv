import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Separate route bundles in a single Node server must share the fallback key.
// Replicas should set the same POSTER_PROXY_SECRET at runtime.
const runtime = globalThis as typeof globalThis & { posterKey?: Buffer };

function signature(payload: string) {
  runtime.posterKey ??= randomBytes(32);
  const key =
    process.env.POSTER_PROXY_SECRET ||
    process.env.BETTER_AUTH_SECRET ||
    runtime.posterKey;
  return createHmac("sha256", key)
    .update("poster:v1:")
    .update(payload)
    .digest("base64url");
}

// Only call with server-sourced catalog data. Never sign a client URL parameter.
export function posterPath(source: string) {
  if (typeof source !== "string" || !source || source.length > 4096) return "";
  const url = URL.parse(source.trim().replace(/^(?:http:)?\/\//i, "https://"));
  if (url?.protocol !== "https:" || url.username || url.password) return "";
  url.hash = "";
  if (url.href.length > 4096) return "";
  const payload = Buffer.from(url.href).toString("base64url");
  return `/api/poster?src=${signature(payload)}.${payload}`;
}

export function posterUrl(source: string) {
  const path = posterPath(source);
  const host = process.env.HOST_URL || process.env.NEXT_PUBLIC_HOST_URL;
  return path && host ? new URL(path, host).href : path;
}

export function posterSource(token: string | null) {
  if (!token || token.length > 5506 || !/^[\w-]{43}\.[\w-]+$/.test(token))
    return null;
  const payload = token.slice(44);
  if (
    !timingSafeEqual(
      Buffer.from(token.slice(0, 43)),
      Buffer.from(signature(payload)),
    )
  )
    return null;
  return Buffer.from(payload, "base64url").toString();
}
